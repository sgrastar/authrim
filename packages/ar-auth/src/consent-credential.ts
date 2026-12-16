/**
 * The consent screen (/auth/consent) for an end user's identity credential (phase 1C, C11).
 *
 * GET shows what the wallet would be given, read again from the issuer each time (the challenge
 * holds only the keyed digest of the claim set the user was first sent here for). The values are
 * shown only when they still digest to what the challenge holds; otherwise the user is told the
 * details changed and goes back to the wallet.
 *
 * POST answers it. An approval prepares the claims once more and compares the digest again: only
 * what was shown can be approved. It then hands the approval (a new consent id and the digest) to
 * /authorize through the confirmation challenge, which checks it a last time before the code is
 * written. A denial, or the single button of a refusal, ends at the wallet with `access_denied`.
 */
import type { Context } from 'hono';
import {
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  createPIIContextFromHono,
  getChallengeStoreByChallengeId,
  getConsentUserInfo,
  getLogger,
  getSessionCookieSameSite,
  getTenantIdFromContext,
  resolveAccountDataContextFromHono,
  type ConsentCredentialClaim,
  type ConsentCredentialRefusal,
  type Env,
  type ExtendedConsentScreenData,
} from '@authrim/ar-lib-core';
import type { AuthChallengeStoreRpc } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import {
  CONSENT_CONFIRMATION_COOKIE_NAME,
  buildAuthorizeContinuationUrl,
  createAuthorizationRequestContinuation,
} from './authorization-continuation';
import {
  changedConsentDocument,
  createConsentConfirmationChallenge,
  type SessionBoundConsentChallenge,
} from './consent';
import {
  prepareCredentialConsent,
  readCredentialConsentBlock,
  writeCredentialConsentAudit,
  type CredentialConsentBlock,
  type PreparedCredentialConsent,
} from './credential-consent-shared';

function invalidChallenge(c: Context<{ Bindings: Env }>): Response {
  return c.json(
    { error: 'invalid_request', error_description: 'Invalid or expired challenge' },
    400
  );
}

function stringOf(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** What the screen shows for a challenge and the issuer's present answer. */
function screenFor(
  block: CredentialConsentBlock,
  prepared: PreparedCredentialConsent | undefined
): { claims: ConsentCredentialClaim[]; refusal?: ConsentCredentialRefusal } {
  if (block.refusal) return { claims: [], refusal: block.refusal };
  if (!prepared) return { claims: [], refusal: 'unavailable' };
  switch (prepared.kind) {
    case 'ready':
      return { claims: prepared.claims };
    case 'refusal':
      return { claims: [], refusal: prepared.reason };
    case 'retry':
      return { claims: [], refusal: 'unavailable' };
    default:
      return { claims: [], refusal: 'not_eligible' };
  }
}

/** GET /auth/consent for an identity credential's challenge. */
export async function credentialConsentGet(
  c: Context<{ Bindings: Env }>,
  challengeId: string,
  challenge: SessionBoundConsentChallenge
): Promise<Response> {
  const metadata = challenge.metadata as Record<string, unknown> | undefined;
  const block = readCredentialConsentBlock(metadata?.credential);
  if (!block) return invalidChallenge(c);
  const tenantId = getTenantIdFromContext(c);
  await resolveAccountDataContextFromHono(c, challenge.userId);
  const account = createAccountAuthContextFromHono(c, tenantId);
  const user = await getConsentUserInfo(
    account.coreAdapter,
    challenge.userId,
    tenantId,
    createPIIContextFromHono(c, tenantId).defaultPiiAdapter
  );
  if (!user) {
    return c.json({ error: 'access_denied', error_description: 'Authentication required' }, 401);
  }

  // The values are shown only while they are what the challenge was made for.
  let prepared: PreparedCredentialConsent | undefined;
  let refusal: ConsentCredentialRefusal | undefined;
  if (!block.refusal) {
    prepared = await prepareCredentialConsent(c.env, tenantId, challenge.userId);
    if (
      prepared.kind === 'ready' &&
      (prepared.claimsDigest !== block.claims_digest ||
        prepared.claimsDigestKeyGeneration !== block.claims_digest_key_generation)
    ) {
      prepared = undefined;
      refusal = 'claims_changed';
    }
  }
  const shown = refusal ? { claims: [], refusal } : screenFor(block, prepared);

  const response: ExtendedConsentScreenData = {
    challenge_id: challengeId,
    protocol: 'credential',
    client: {
      client_id: block.wallet_client_id,
      client_name: block.wallet_label || block.wallet_client_id,
      is_trusted: false,
    },
    scopes: [],
    user,
    roles: [],
    acting_as: null,
    features: { acting_as_enabled: false, show_roles: false },
    credential_consent: {
      wallet_name: block.wallet_label || block.wallet_client_id,
      issuer: stringOf(metadata, 'issuer') ?? '',
      claims: shown.claims,
      validity_days: block.validity_days,
      ...(shown.refusal ? { refusal: shown.refusal } : {}),
    },
  };
  c.header('Cache-Control', 'no-store');
  return c.json(response);
}

/** The wallet's redirect with `access_denied`: the user said no, or had nothing to approve. */
function deniedRedirect(metadata: Record<string, unknown>): string | null {
  const redirectUri = stringOf(metadata, 'redirect_uri');
  if (!redirectUri) return null;
  const target = new URL(redirectUri);
  target.searchParams.set('error', 'access_denied');
  target.searchParams.set('error_description', 'The user did not consent to the credential');
  const state = stringOf(metadata, 'state');
  if (state) target.searchParams.set('state', state);
  const issuer = stringOf(metadata, 'issuer');
  if (issuer) target.searchParams.set('iss', issuer);
  return target.toString();
}

/** POST /auth/consent for an identity credential's challenge. */
export async function credentialConsentPost(
  c: Context<{ Bindings: Env }>,
  challengeId: string,
  challenge: SessionBoundConsentChallenge,
  answer: { approved: boolean }
): Promise<Response> {
  const log = getLogger(c).module('CONSENT');
  const metadata = challenge.metadata as Record<string, unknown> | undefined;
  const block = readCredentialConsentBlock(metadata?.credential);
  if (!block || !metadata) return invalidChallenge(c);
  const tenantId = getTenantIdFromContext(c);
  const sessionId = stringOf(metadata, 'session_id');
  if (!sessionId) return invalidChallenge(c);

  // A refusal has nothing to approve.
  if (answer.approved && block.refusal) return invalidChallenge(c);

  try {
    if (answer.approved) {
      // Only what was shown can be approved: prepared again, and the digest must be the one the
      // challenge (and so the screen) holds. A change leaves the challenge in place; the screen
      // reloads and says the details changed.
      const prepared = await prepareCredentialConsent(c.env, tenantId, challenge.userId);
      if (prepared.kind === 'retry') {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The credential is temporarily unavailable',
          },
          503
        );
      }
      if (
        prepared.kind !== 'ready' ||
        prepared.claimsDigest !== block.claims_digest ||
        prepared.claimsDigestKeyGeneration !== block.claims_digest_key_generation
      ) {
        return await changedConsentDocument(c, challenge, false);
      }
    }

    const store = (await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      tenantId
    )) as AuthChallengeStoreRpc;
    let consumed: { userId: string; metadata?: Record<string, unknown> };
    try {
      consumed = await store.consumeChallengeRpc({
        id: challengeId,
        tenantId,
        type: 'consent',
        challenge: challengeId,
      });
    } catch {
      return invalidChallenge(c);
    }
    const consumedMetadata = consumed.metadata ?? {};

    if (!answer.approved) {
      try {
        await writeCredentialConsentAudit(createAuthContextFromHono(c, tenantId).coreAdapter, {
          id: crypto.randomUUID(),
          tenantId,
          event: 'credential.consent.denied',
          userId: consumed.userId,
          walletClientId: block.wallet_client_id,
          payload: {
            configuration_id: block.configuration_id,
            round: block.round,
            ...(block.refusal ? { refusal: block.refusal } : {}),
          },
        });
      } catch (error) {
        // The denial stands whether or not its record could be written.
        log.warn('Credential consent denial could not be recorded', { action: 'deny' });
        void error;
      }
      const redirectUrl = deniedRedirect(consumedMetadata);
      if (!redirectUrl) return invalidChallenge(c);
      return c.json({ redirect_url: redirectUrl });
    }

    // Approved: a new consent id, handed to /authorize with the digest shown.
    const credentialConsent = {
      ...block,
      consent_id: crypto.randomUUID(),
    } as unknown as Record<string, unknown>;
    const confirmation = await createConsentConfirmationChallenge(
      c,
      tenantId,
      consumed.userId,
      sessionId,
      createAuthorizationRequestContinuation(consumedMetadata),
      consumedMetadata.confirmed_reauth,
      0,
      [],
      typeof consumedMetadata.source_challenge_id === 'string'
        ? consumedMetadata.source_challenge_id
        : undefined,
      credentialConsent
    );
    const redirectUrl = buildAuthorizeContinuationUrl(
      consumedMetadata,
      confirmation.id,
      c.env.ISSUER_URL || 'https://authrim.local',
      '_consent_confirmation_challenge'
    );
    const response = c.json({ redirect_url: redirectUrl });
    response.headers.append(
      'Set-Cookie',
      `${CONSENT_CONFIRMATION_COOKIE_NAME}=${encodeURIComponent(
        confirmation.browserBinding
      )}; Path=/authorize; HttpOnly; SameSite=${getSessionCookieSameSite(c.env)}; Secure; Max-Age=120`
    );
    return response;
  } catch (error) {
    log.error('Credential consent post error', { action: 'post_consent' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to process consent' }, 500);
  }
}
