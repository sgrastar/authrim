/**
 * /authorize for an END USER's identity credential request (phase 1C, C10).
 *
 * A wallet (attestation-authenticated PAR) asking for exactly `authrim_identity_credential`. The
 * request goes through the ordinary session, single sign-on, `max_age`, assurance and login
 * pipeline of `authorize.ts` unchanged; this handler takes over once the signed-in user (`sub`)
 * is known. It never skips the user's consent: no trusted-client rule, no skip-consent setting and
 * no earlier approval applies to a credential.
 *
 * Passes (each failure ends with a redirect to the wallet, or the refusal screen):
 *  1. no confirmed credential consent: prepare the consent through `VC_ISSUER` (eligibility, the
 *     claims and the keyed digest of the claim set) and send the user to the consent screen with a
 *     challenge that holds the digest, never a value;
 *  2. back from the screen: prepare it again; a different digest means the user sees the new
 *     values (another round); an equal one is what was shown;
 *  3. the pushed request is consumed last, then the approval is audited, then the code is stored
 *     with the digest the user consented to.
 */

import type { Context } from 'hono';
import {
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  IDENTITY_CREDENTIAL_SCOPE,
  MDL_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_SCOPE,
  buildAuthCodeShardInstanceName,
  buildDOInstanceName,
  createAuthContextFromHono,
  createLogger,
  createShardedAuthCode,
  generateSecureRandomString,
  getAuthCodeShardIndex,
  getChallengeStoreByChallengeId,
  getPARRequestStoreByUri,
  getShardCount,
  parsePARRequestUri,
  resolveEffectiveSettings,
  type Env,
} from '@authrim/ar-lib-core';
import type { AuthChallengeStoreRpc } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import {
  CREDENTIAL_CONSENT_PROTOCOL,
  END_USER_CREDENTIAL_VALIDITY_DAYS,
  MAX_CREDENTIAL_CONSENT_ROUNDS,
  prepareCredentialConsent,
  readConfirmedCredentialConsent,
  writeCredentialConsentAudit,
  type CredentialConsentBlock,
  type PreparedCredentialConsent,
} from './credential-consent-shared';

const log = createLogger().module('END-USER-CREDENTIAL-AUTHORIZE');

/**
 * How recent the end user's sign-in must be when the identity credential is asked for, unless the
 * request carries a smaller `max_age` of its own (owner decision O1). The credential lives a year
 * and is the product's identity artifact: an old browser session is not enough. One place to change.
 */
export const END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS = 15 * 60;

/** The `max_age` an identity request is judged by: its own when smaller, else the default. */
export function effectiveEndUserCredentialMaxAge(requested: string | undefined): string {
  const own = requested !== undefined && /^\d+$/u.test(requested) ? Number(requested) : undefined;
  return String(
    own !== undefined && own < END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS
      ? own
      : END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS
  );
}

/**
 * The earliest sign-in (milliseconds) a login challenge for an identity request accepts: the
 * effective `max_age` back from now, or only a sign-in made after the challenge when the request
 * asks for a fresh one (`prompt=login`, `max_age=0`). Set on the login challenge so the Login UI
 * cannot complete it with an old browser session.
 */
export function endUserCredentialSignInFloorMs(
  effectiveMaxAge: string,
  promptLogin: boolean,
  nowMs: number
): number {
  const seconds = Number(effectiveMaxAge);
  return promptLogin || seconds === 0 ? nowMs : nowMs - seconds * 1000;
}

/**
 * Whether the sign-in is recent enough for the effective `max_age`. For `max_age=0` (a fresh
 * sign-in, enforced by the challenge that asked for it) the default window applies here.
 */
export function endUserCredentialAuthTimeIsFresh(
  authTimeSeconds: number,
  requestedMaxAge: string | undefined,
  nowMs: number
): boolean {
  const effective = Number(effectiveEndUserCredentialMaxAge(requestedMaxAge));
  const window = effective === 0 ? END_USER_CREDENTIAL_DEFAULT_MAX_AGE_SECONDS : effective;
  return Math.floor(nowMs / 1000) - authTimeSeconds <= window;
}

export interface EndUserCredentialAuthorizeInput {
  tenantId: string;
  clientId: string;
  /** The pushed request this authorization resumes (still unconsumed). */
  requestUri: string;
  redirectUri: string;
  state: string | undefined;
  responseType: string;
  responseMode: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  /** The wallet key the PAR bound the grant to. */
  dpopJkt: string | undefined;
  scope: string;
  resource: string | undefined;
  /** The issuer of this request (its URL). */
  issuer: string;
  pushedSignedRequest: boolean;
  /** The signed-in user (`sub`), the session that proved it and when (seconds). */
  userId: string;
  sessionId: string | undefined;
  /**
   * The grant bound of that session (A0 Tier 1), carried unchanged into the code. Absent for a
   * session without one: the code then has no bound and the token endpoint refuses it.
   */
  sessionGrantBound?: number;
  authTime: number | undefined;
  isGuestSession: boolean;
  /** The wallet type's name on the allowlist, shown on the consent screen. */
  walletLabel: string;
  /**
   * The authorization request as a consent challenge carries it (the same fields the ordinary
   * consent challenge holds: parameters, session binding, re-authentication evidence).
   */
  continuation: Record<string, unknown>;
  /** Back from the consent screen: who was confirmed and the block the approval carried. */
  confirmation: { userId: string | undefined; credential: unknown } | undefined;
  /** Sends the user to the consent screen for a stored challenge (or answers the UI is missing). */
  redirectToConsentUi(
    challengeId: string,
    challengeStore: { deleteChallengeRpc(id: string): Promise<{ deleted: boolean }> }
  ): Promise<Response>;
  requestId?: string;
}

/** An error answer to the wallet's redirect URI (the request's redirect was validated before). */
function walletError(
  c: Context<{ Bindings: Env }>,
  input: EndUserCredentialAuthorizeInput,
  error: string,
  description: string
): Response {
  const target = new URL(input.redirectUri);
  target.searchParams.set('error', error);
  target.searchParams.set('error_description', description);
  if (input.state) target.searchParams.set('state', input.state);
  target.searchParams.set('iss', input.issuer);
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  return c.redirect(target.toString(), 302);
}

/** The answer to a preparation that is not ready (or a refusal's screen). */
async function refuseOrRetry(
  c: Context<{ Bindings: Env }>,
  input: EndUserCredentialAuthorizeInput,
  prepared: Exclude<PreparedCredentialConsent, { kind: 'ready' }>,
  round: number
): Promise<Response> {
  if (prepared.kind === 'scope_unavailable') {
    return walletError(c, input, 'invalid_scope', 'Scope not allowed for this client');
  }
  if (prepared.kind === 'retry') {
    return walletError(
      c,
      input,
      'temporarily_unavailable',
      'The credential cannot be prepared right now'
    );
  }
  // Not eligible: the same consent screen, with a reason and one way back (E5).
  return storeChallengeAndRedirect(c, input, {
    ...baseBlock(input, round),
    refusal: prepared.reason,
  });
}

function resolveEndUserCredentialTarget(scope: string): {
  scope: typeof IDENTITY_CREDENTIAL_SCOPE | typeof MDL_CREDENTIAL_SCOPE;
  configurationId: string;
} | null {
  const normalized = scope.split(' ').filter(Boolean).join(' ');
  if (normalized === IDENTITY_CREDENTIAL_SCOPE) {
    return {
      scope: IDENTITY_CREDENTIAL_SCOPE,
      configurationId: IDENTITY_CREDENTIAL_CONFIGURATION_ID,
    };
  }
  if (normalized === MDL_CREDENTIAL_SCOPE) {
    return {
      scope: MDL_CREDENTIAL_SCOPE,
      configurationId: MDL_CREDENTIAL_CONFIGURATION_ID,
    };
  }
  return null;
}

function baseBlock(input: EndUserCredentialAuthorizeInput, round: number): CredentialConsentBlock {
  const target = resolveEndUserCredentialTarget(input.scope);
  return {
    configuration_id: target?.configurationId ?? IDENTITY_CREDENTIAL_CONFIGURATION_ID,
    wallet_client_id: input.clientId,
    wallet_label: input.walletLabel,
    round,
    validity_days: END_USER_CREDENTIAL_VALIDITY_DAYS,
  };
}

async function storeChallengeAndRedirect(
  c: Context<{ Bindings: Env }>,
  input: EndUserCredentialAuthorizeInput,
  credential: CredentialConsentBlock
): Promise<Response> {
  const challengeId = crypto.randomUUID();
  let challengeStore: AuthChallengeStoreRpc;
  try {
    challengeStore = (await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      input.tenantId
    )) as AuthChallengeStoreRpc;
    await challengeStore.storeChallengeRpc({
      id: challengeId,
      tenantId: input.tenantId,
      type: 'consent',
      userId: input.userId,
      challenge: challengeId,
      ttl: 600,
      metadata: {
        ...input.continuation,
        session_id: input.sessionId,
        sessionUserId: input.userId,
        authTime: input.authTime,
        protocol: CREDENTIAL_CONSENT_PROTOCOL,
        credential,
      },
    });
  } catch (error) {
    log.error('Credential consent challenge could not be stored', {}, error as Error);
    return walletError(c, input, 'server_error', 'The consent screen could not be prepared');
  }
  return input.redirectToConsentUi(challengeId, challengeStore);
}

/** A consent challenge for the claims just prepared. */
function consentBlock(
  input: EndUserCredentialAuthorizeInput,
  prepared: Extract<PreparedCredentialConsent, { kind: 'ready' }>,
  round: number
): CredentialConsentBlock {
  return {
    ...baseBlock(input, round),
    policy_revision: prepared.policyRevision,
    claims_digest: prepared.claimsDigest,
    claims_digest_key_generation: prepared.claimsDigestKeyGeneration,
  };
}

export async function handleEndUserCredentialAuthorize(
  c: Context<{ Bindings: Env }>,
  input: EndUserCredentialAuthorizeInput
): Promise<Response> {
  const { tenantId } = input;

  // 1. The request must be exactly what a wallet pushes: a code flow, PKCE S256, and the issuer as
  //    the only target. DPoP binding at PAR/authorize is optional (RFC 9449 §10 / FAPI 2.0 / HAIP
  //    1.0); when omitted, the token endpoint still requires DPoP. An anonymous (guest) session is
  //    never an identity.
  const target = resolveEndUserCredentialTarget(input.scope);
  if (
    input.responseType !== 'code' ||
    (input.responseMode !== undefined && input.responseMode !== 'query') ||
    input.codeChallengeMethod !== 'S256' ||
    !input.codeChallenge ||
    input.resource !== input.issuer ||
    !target
  ) {
    return walletError(c, input, 'invalid_request', 'This authorization request is not valid');
  }
  if (input.isGuestSession) {
    return walletError(
      c,
      input,
      'access_denied',
      'An anonymous session cannot receive this credential'
    );
  }
  if (input.authTime === undefined) {
    return walletError(c, input, 'login_required', 'A recent sign-in is required');
  }

  // The sign-in must be as recent as the request needs, on every path that got here (the login
  // challenge, a session, the return from consent): never trust that an earlier step checked.
  const maxAgeOfRequest =
    typeof input.continuation.max_age === 'string' ? input.continuation.max_age : undefined;
  if (!endUserCredentialAuthTimeIsFresh(input.authTime, maxAgeOfRequest, Date.now())) {
    return walletError(c, input, 'login_required', 'A recent sign-in is required');
  }

  const confirmed = input.confirmation
    ? readConfirmedCredentialConsent(input.confirmation.credential)
    : null;

  // 2. Prepare: eligibility, the values and the digest, from the service that holds the keyring.
  const prepared = await prepareCredentialConsent(c.env, tenantId, input.userId);

  // First pass, or no usable approval (the user starts at the screen).
  if (!confirmed) {
    if (prepared.kind !== 'ready') return refuseOrRetry(c, input, prepared, 1);
    return storeChallengeAndRedirect(c, input, consentBlock(input, prepared, 1));
  }

  // 3. Back from the screen. The approval must be this user's, for this wallet, for this request.
  if (
    input.confirmation?.userId !== input.userId ||
    confirmed.wallet_client_id !== input.clientId
  ) {
    return walletError(c, input, 'invalid_request', 'The consent does not match this request');
  }
  if (prepared.kind !== 'ready') return refuseOrRetry(c, input, prepared, confirmed.round);

  // What the user saw is what would be issued: the same keyed digest under the same key
  // generation, and a policy that is not older. Otherwise the user sees the new values.
  if (
    prepared.claimsDigest !== confirmed.claims_digest ||
    prepared.claimsDigestKeyGeneration !== confirmed.claims_digest_key_generation ||
    prepared.policyRevision < confirmed.policy_revision
  ) {
    if (confirmed.round >= MAX_CREDENTIAL_CONSENT_ROUNDS) {
      return walletError(
        c,
        input,
        'temporarily_unavailable',
        'The credential cannot be prepared right now'
      );
    }
    return storeChallengeAndRedirect(c, input, consentBlock(input, prepared, confirmed.round + 1));
  }

  // 4. One use of the pushed request, consumed last with everything else settled.
  let walletInstanceKeyThumbprint: string | undefined;
  try {
    const parsedPar = parsePARRequestUri(input.requestUri);
    const stub = parsedPar
      ? getPARRequestStoreByUri(c.env, input.requestUri, tenantId).stub
      : c.env.PAR_REQUEST_STORE.get(c.env.PAR_REQUEST_STORE.idFromName(input.clientId));
    const consumed = await stub.consumeRequestRpc({
      requestUri: input.requestUri,
      tenant_id: tenantId,
      client_id: input.clientId,
      expected_authorization_server: 'default',
    });
    const thumbprint = (consumed as { wallet_instance_key_thumbprint?: unknown } | undefined)
      ?.wallet_instance_key_thumbprint;
    if (typeof thumbprint === 'string' && thumbprint !== '')
      walletInstanceKeyThumbprint = thumbprint;
  } catch {
    return walletError(c, input, 'invalid_request', 'Invalid or expired request_uri');
  }
  if (!walletInstanceKeyThumbprint) {
    // Only a record written before the key was stored lacks it; the wallet starts again.
    return walletError(c, input, 'invalid_request', 'Invalid or expired request_uri');
  }

  // 5. The code, on the shard the token endpoint will look at.
  const randomCode = generateSecureRandomString(96);
  let code: string;
  let codeStoreName: string;
  try {
    const shardCount = await getShardCount(c.env);
    if (shardCount > 0) {
      const shardIndex = getAuthCodeShardIndex(input.userId, input.clientId, shardCount);
      code = createShardedAuthCode(shardIndex, randomCode);
      codeStoreName = buildAuthCodeShardInstanceName(shardIndex, tenantId);
    } else {
      code = randomCode;
      codeStoreName = buildDOInstanceName('auth-code', tenantId);
    }
  } catch (error) {
    log.error('Credential authorization code shard could not be chosen', {}, error as Error);
    return walletError(c, input, 'server_error', 'The authorization code could not be issued');
  }

  try {
    // Recorded before the code exists: a grant that cannot be traced is not issued.
    await writeCredentialConsentAudit(createAuthContextFromHono(c, tenantId).coreAdapter, {
      id: `${confirmed.consent_id}:granted`,
      tenantId,
      event: 'credential.consent.granted',
      userId: input.userId,
      walletClientId: input.clientId,
      requestId: input.requestId,
      configurationId: target.configurationId,
      payload: {
        consent_id: confirmed.consent_id,
        configuration_id: target.configurationId,
        claim_names: prepared.includedClaims,
        policy_revision: prepared.policyRevision,
        claims_digest_key_generation: prepared.claimsDigestKeyGeneration,
        round: confirmed.round,
      },
    });
    const oauthSettings = await resolveEffectiveSettings(c.env, 'oauth', {
      tenantId,
      clientId: input.clientId,
    });
    const ttl = oauthSettings['oauth.auth_code_ttl'];
    const maxCodes = oauthSettings['oauth.max_codes_per_user'];
    const store = c.env.AUTH_CODE_STORE.get(c.env.AUTH_CODE_STORE.idFromName(codeStoreName));
    await store.storeCodeRpc({
      code,
      tenantId,
      clientId: input.clientId,
      ttlSeconds: typeof ttl === 'number' ? ttl : undefined,
      maxCodesPerUser: typeof maxCodes === 'number' ? maxCodes : undefined,
      redirectUri: input.redirectUri,
      userId: input.userId,
      scope: target.scope,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      state: input.state,
      authTime: input.authTime,
      dpopJkt: input.dpopJkt,
      resource: input.resource,
      authorizationServer: 'default',
      subjectType: 'end_user',
      purpose: 'end_user_identity_credential',
      walletInstanceKeyThumbprint,
      // What the user consented to: the digest shown, under its key generation, at the policy
      // revision read now (never older than the one shown).
      claimsDigest: prepared.claimsDigest,
      claimsDigestKeyGeneration: prepared.claimsDigestKeyGeneration,
      policyRevision: prepared.policyRevision,
      consentId: confirmed.consent_id,
      ...(input.pushedSignedRequest ? { pushedSignedRequest: true } : {}),
      ...(input.sessionGrantBound !== undefined
        ? { bound: { kind: 'bound', ms: input.sessionGrantBound } }
        : {}),
    });
  } catch (error) {
    log.error('Credential authorization code could not be issued', {}, error as Error);
    return walletError(c, input, 'server_error', 'The authorization code could not be issued');
  }

  const callback = new URL(input.redirectUri);
  callback.searchParams.set('code', code);
  if (input.state) callback.searchParams.set('state', input.state);
  callback.searchParams.set('iss', input.issuer);
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  return c.redirect(callback.toString(), 302);
}
