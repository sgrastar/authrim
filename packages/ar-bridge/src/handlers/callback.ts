import { generateAuthCode } from '../utils/direct-auth-code';
import { clientStateOf, requestScopeOf } from '../utils/state';
import { mapOIDCInboundUserInfo } from '../services/inbound-mapping';
/**
 * External IdP Callback Handler
 * GET/POST /auth/external/:provider/callback - Handle OAuth callback
 *
 * Most OAuth providers use GET with query parameters.
 * Apple Sign In uses POST with response_mode=form_post when name/email scope is requested.
 */

import {
  applyExternalSignupInvitation,
  externalSignupInvitationRequirement,
  releaseExternalSignupInvitation,
} from '../services/signup-invitation';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as jose from 'jose';
import type { ChallengeStore, Env } from '@authrim/ar-lib-core';
import {
  resolveAuthCorePersistenceAdapterFromEnv,
  scheduleSignInAttemptFailureRecord,
  type SignInAttemptReasonCode,
  getSessionStoreForNewSession,
  readAccountSession,
  getUIConfig,
  buildIssuerUrl,
  getDefaultTenantId,
  getTenantIdFromContext,
  getExternalCallbackRelayOrigin,
  createDiagnosticLoggerFromContext,
  getDiagnosticSessionId,
  DIAGNOSTIC_FLOW_ID_HEADER,
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  createPIIContextFromHono,
  CanonicalRuntimeUserStore,
  resolveAccountDataContextByIdentifier,
  // Challenge Store for auth_code generation
  getChallengeStoreByChallengeId,
  readExternalProviderReauthPolicy,
  // Event System
  publishEvent,
  AUTH_EVENTS,
  type AuthEventData,
  // Logger
  getLogger,
  createLogger,
  registerExternalProviderSession,
  // Audit Log
  // Errors
  AR_ERROR_CODES,
  createErrorResponse,
  safeFetchJson,
} from '@authrim/ar-lib-core';
import { externalSignInMayCreateAccount, isLiteExternalFlow } from '../services/lite-start';
import { externalSessionProfile, loadExternalSignUpPolicy } from '../services/external-email-check';
import {
  consumeAuthState,
  getAuthStateCookieName,
  isPendingAuthState,
  matchesAuthStateCookie,
  MAX_AUTH_STATE_LENGTH,
  startOriginOf,
} from '../utils/state';
import { addressedHost, isLoginUiOrigin, isLoginUiProxied } from '../utils/browser-origin';
import {
  boundedRelayParams,
  CALLBACK_RELAY_PARAM,
  keepRelayedCallback,
  relayedCallbackUrl,
  takeRelayedCallback,
} from '../services/callback-relay';
import { providerHttp, type ProviderHttp } from '../services/provider-http';
import { getProviderByIdOrSlug } from '../services/provider-store';
import {
  assertExternalProviderUsageAllowed,
  externalProviderUsageKey,
} from '../services/external-usage-gate';
import { OIDCRPClient } from '../clients/oidc-client';
import { Fapi2Client } from '../clients/fapi2-client';
import { completeExternalIdpJIT, handleIdentity } from '../services/identity-stitching';
import { accountPageLinkResultUrl, recordSocialAccountActivity } from '../services/link-intent';
import { decrypt, encrypt, getEncryptionKeyOrUndefined } from '../utils/crypto';
import {
  ExternalIdPError,
  ExternalIdPErrorCode,
  type ExternalIdpAuthState,
  type HandleIdentityPendingResult,
  type HandleIdentityReadyResult,
  type TokenResponse,
  type UserInfo,
  type UpstreamProvider,
} from '../types';
import {
  GITHUB_USER_EMAILS_ENDPOINT,
  type GitHubEmail,
  type GitHubProviderQuirks,
} from '../providers/github';
import { type FacebookProviderQuirks, generateAppSecretProof } from '../providers/facebook';
import { type TwitterProviderQuirks } from '../providers/twitter';
import { isAppleProvider, type AppleProviderQuirks } from '../providers/apple';
import { generateAppleClientSecret, parseAppleUserData } from '../utils/apple-jwt';
import {
  UserInfoSubjectMismatchError,
  assertUserInfoSubjectMatches,
} from '../utils/userinfo-validation';
import {
  isFapi2Provider,
  loadFapi2ProviderConfig,
  type Fapi2ProviderConfig,
  validateFapi2ProviderMetadata,
} from '../services/fapi2-provider';

/**
 * Extract callback parameters from GET query string or POST form body
 * Apple Sign In uses POST with form_post response mode
 */
async function getCallbackParams(c: Context<{ Bindings: Env }>): Promise<{
  code: string | undefined;
  idToken: string | undefined;
  state: string | undefined;
  error: string | undefined;
  errorDescription: string | undefined;
  issuer: string | undefined;
  responseJwt: string | undefined;
  tenantId: string;
  user: string | undefined; // Apple-specific: user data JSON
}> {
  // Try GET parameters first (standard OAuth)
  const tenantId = getTenantIdFromContext(c);
  let code = c.req.query('code');
  let idToken = c.req.query('id_token');
  let state = c.req.query('state');
  let error = c.req.query('error');
  let errorDescription = c.req.query('error_description');
  let issuer = c.req.query('iss');
  let responseJwt = c.req.query('response');
  let user = c.req.query('user');

  // If POST request (Apple form_post), try to get from body
  if (c.req.method === 'POST') {
    try {
      const body = await c.req.parseBody();
      // POST body takes precedence over query params for OAuth response
      code = (body.code as string) || code;
      idToken = (body.id_token as string) || idToken;
      state = (body.state as string) || state;
      error = (body.error as string) || error;
      errorDescription = (body.error_description as string) || errorDescription;
      issuer = (body.iss as string) || issuer;
      responseJwt = (body.response as string) || responseJwt;
      // Apple-specific: user data is only in POST body
      user = (body.user as string) || user;
    } catch {
      // Body parsing failed, fall back to query params
    }
  }

  return { code, idToken, state, error, errorDescription, issuer, responseJwt, tenantId, user };
}

type CallbackParams = Awaited<ReturnType<typeof getCallbackParams>>;

/** The state an answer carries, itself or inside its (unverified) signed response. */
function answeredState(params: { state?: string; responseJwt?: string }): string | undefined {
  if (params.state || !params.responseJwt) return params.state;
  try {
    return extractUnverifiedJarmState(params.responseJwt);
  } catch {
    return undefined;
  }
}

/**
 * The other host the provider's answer names as the one its sign-in started on (utils/state.ts),
 * for a browser that is not there yet; null when the answer is handled where it is. Read from the
 * request alone: the caller checks that the state is one this server stored.
 *
 * One hop only: an answer that arrived on the login UI's host, on the named host, or with the
 * state's cookie is where it belongs.
 */
export async function callbackStartedElsewhere(
  c: Context<{ Bindings: Env }>
): Promise<string | null> {
  if (isLoginUiProxied(c)) return null;
  const state = answeredState(await getCallbackParams(c));
  const origin = state ? startOriginOf(state) : undefined;
  if (!state || !origin || new URL(origin).host === addressedHost(c)) return null;
  const cookie = getCookie(c, await getAuthStateCookieName(state));
  return matchesAuthStateCookie(state, cookie) ? null : origin;
}

/** Whether the login UI may still be sent answers on `origin`: it may be withdrawn after a start. */
function mayPassOnTo(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  origin: string
): Promise<boolean> {
  return isLoginUiOrigin(createAuthContextFromHono(c, tenantId).coreAdapter, tenantId, origin);
}

/**
 * Passes the browser on to the same callback on `origin`, where its sign-in started and its
 * cookies are; nothing is consumed and the provider is not asked here. A form post goes by the
 * relay below. Null when no sign-in is waiting under that state, or when that host is no longer
 * the login UI's: the answer is then refused here.
 */
async function passCallbackOn(
  c: Context<{ Bindings: Env }>,
  origin: string,
  providerIdOrSlug: string
): Promise<Response | null> {
  if (c.req.method === 'POST') return relayCallbackToCanonicalOrigin(c, origin, providerIdOrSlug);
  const params = await getCallbackParams(c);
  const state = answeredState(params);
  const provider = await getProviderByIdOrSlug(c.env, providerIdOrSlug, params.tenantId);
  if (!state || !provider) return null;
  if (!(await isPendingAuthState(c.env, params.tenantId, provider.id, state))) return null;
  if (!(await mayPassOnTo(c, params.tenantId, origin))) return null;
  const target = `${origin}/auth/external/${encodeURIComponent(providerIdOrSlug)}/callback`;
  return c.newResponse(null, 302, {
    Location: `${target}${new URL(c.req.url).search}`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
}

/**
 * The callback on the platform issuer host for a tenant whose sign-ins start on its primary
 * custom domain (services/callback-relay.ts): a provider's form post is kept for the sign-in it
 * answers, which must still be waiting for it, and the browser goes on to the same callback on
 * the custom domain, where its cookies are. Nothing else is done here.
 */
async function relayCallbackToCanonicalOrigin(
  c: Context<{ Bindings: Env }>,
  canonicalOrigin: string,
  providerIdOrSlug: string
): Promise<Response> {
  const log = getLogger(c).module('CALLBACK');
  try {
    const params = await getCallbackParams(c);
    const kept = boundedRelayParams({
      code: params.code,
      idToken: params.idToken,
      state: params.state,
      error: params.error,
      errorDescription: params.errorDescription,
      issuer: params.issuer,
      responseJwt: params.responseJwt,
      user: params.user,
    });
    if (!kept) return redirectWithError(c, 'invalid_request', 'Invalid provider response');
    const state = answeredState(kept);
    if (!state) return redirectWithError(c, 'invalid_request', 'Missing state');
    const provider = await getProviderByIdOrSlug(c.env, providerIdOrSlug, params.tenantId);
    if (!provider) return redirectWithError(c, 'unknown_provider', 'Provider not found');
    if (!(await isPendingAuthState(c.env, params.tenantId, provider.id, state))) {
      return redirectWithError(c, 'invalid_state', 'State validation failed or expired');
    }
    // The state, found stored, may name a login UI host apart from the canonical one.
    const startedOn = startOriginOf(state);
    if (startedOn && !(await mayPassOnTo(c, params.tenantId, startedOn))) {
      return redirectWithError(c, 'invalid_state', 'State is not bound to this browser');
    }
    const handle = await keepRelayedCallback(c.env, {
      tenantId: params.tenantId,
      providerKey: providerIdOrSlug,
      state,
      params: kept,
    });
    if (!handle) {
      return redirectWithError(c, 'invalid_state', 'The provider response was already received');
    }
    return c.newResponse(null, 303, {
      Location: relayedCallbackUrl(providerIdOrSlug, startedOn ?? canonicalOrigin, handle),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
  } catch (error) {
    log.warn('Failed to relay the provider response to the custom domain', {
      errorName: error instanceof Error ? error.name : 'Unknown',
    });
    return redirectWithError(c, 'server_error', 'The sign-in could not be completed');
  }
}

/**
 * The answer the browser brings to the callback: a relayed one taken by its handle (only by the
 * browser that started the sign-in), or the query / form body's own. Null for a handle that names
 * no answer for this browser.
 */
async function readCallbackParams(
  c: Context<{ Bindings: Env }>,
  providerIdOrSlug: string
): Promise<CallbackParams | null> {
  const handle = c.req.method === 'GET' ? c.req.query(CALLBACK_RELAY_PARAM) : undefined;
  if (handle === undefined) return getCallbackParams(c);
  const tenantId = getTenantIdFromContext(c);
  const relayed = await takeRelayedCallback(c, {
    tenantId,
    providerKey: providerIdOrSlug,
    handle,
  });
  if (!relayed) return null;
  return {
    code: relayed.code,
    idToken: relayed.idToken,
    state: relayed.state,
    error: relayed.error,
    errorDescription: relayed.errorDescription,
    issuer: relayed.issuer,
    responseJwt: relayed.responseJwt,
    tenantId,
    user: relayed.user,
  };
}

/**
 * Hybrid responses use fragment encoding by default. Fragments are never sent
 * to the server, so the browser relays an allowlisted set of parameters in a
 * same-origin POST. No fragment value is interpolated into this HTML.
 */
export function createHybridFragmentRelayResponse(): Response {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Completing sign-in</title></head>
<body><p>Completing sign-in…</p><script nonce="${nonce}">
(() => {
  const source = new URLSearchParams(location.hash.slice(1));
  const form = document.createElement('form');
  form.method = 'post';
  form.action = location.pathname + location.search;
  for (const name of ['code', 'id_token', 'state', 'error', 'error_description']) {
    const value = source.get(name);
    if (value === null) continue;
    const input = document.createElement('input');
    input.type = 'hidden'; input.name = name; input.value = value;
    form.append(input);
  }
  history.replaceState(null, '', location.pathname + location.search);
  document.body.append(form);
  form.submit();
})();
</script></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'none'; img-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

type ProvisioningChallengeStore = Pick<
  ChallengeStore,
  'storeChallengeRpc' | 'getChallengeRpc' | 'consumeChallengeRpc'
>;

/** Keep the concrete RPC contract when crossing the legacy sharding helper's untyped stub. */
async function getProvisioningChallengeStore(
  env: Env,
  challengeId: string,
  tenantId: string
): Promise<ProvisioningChallengeStore> {
  return (await getChallengeStoreByChallengeId(
    env,
    challengeId,
    tenantId
  )) as ProvisioningChallengeStore;
}

/**
 * Generate authorization code for Direct Auth token exchange
 * TTL: 60 seconds, single-use
 */

/** Leeway between Authrim's clock and a provider's (OIDC Core's usual skew allowance). */
const REAUTH_CLOCK_SKEW_SECONDS = 60;

/**
 * Whether the provider showed a new login made after Authrim asked it for one (prompt=login,
 * max_age=0): the validated ID token's auth_time, or, where the tenant accepts that for this
 * provider, the request alone. Returns the proof's time: when Authrim asked (its own clock), so a
 * re-authentication asked for later, which a held-back answer would otherwise complete, is not.
 * Throws otherwise.
 */
export async function provenUpstreamReauthentication(
  env: Env,
  input: {
    tenantId: string;
    provider: UpstreamProvider;
    requestedAt: number;
    idTokenValidated: boolean;
    idTokenAuthTime?: number;
  }
): Promise<number> {
  const notProven = (message: string) =>
    new ExternalIdPError(ExternalIdPErrorCode.REAUTH_NOT_PROVEN, message);
  if (!input.idTokenValidated) throw notProven('No validated ID token dates the new login');
  const policy = await readExternalProviderReauthPolicy(env, input.tenantId, {
    providerId: input.provider.id,
    ids: [input.provider.id, input.provider.slug ?? ''].filter(Boolean),
  }).catch(() => {
    throw notProven('Re-authentication settings are unavailable');
  });
  if (!policy.reauthEnabled) throw notProven('This provider cannot be used to re-authenticate');
  if (input.idTokenAuthTime !== undefined) {
    if (input.idTokenAuthTime + REAUTH_CLOCK_SKEW_SECONDS < Math.floor(input.requestedAt / 1000)) {
      throw notProven('The provider answered with a login made before it was asked for one');
    }
    return input.requestedAt;
  }
  if (!policy.acceptWithoutAuthTime) throw notProven('The provider did not date the new login');
  return input.requestedAt;
}

async function completeExternalAuthentication(
  c: Context<{ Bindings: Env }>,
  input: {
    authState: ExternalIdpAuthState;
    provider: UpstreamProvider;
    userInfo: UserInfo;
    upstreamIdToken?: string;
    /** The acr of the upstream ID token, as validated (not from userinfo). */
    upstreamAcr?: string;
    /** When a new login the provider was asked for was verified (milliseconds, Authrim's clock). */
    reauthProvenAt?: number;
    result: HandleIdentityReadyResult;
  }
): Promise<Response> {
  const { authState, provider, userInfo, result } = input;
  const account = await resolveAccountDataContextByIdentifier(c.env, {
    tenantId: authState.tenantId,
    indexKind: 'external_subject',
    identifier: { issuer: provider.id, subject: userInfo.sub },
    expectedAccountId: `account:${result.userId}`,
  });
  (c as unknown as { set(key: string, value: unknown): void }).set('accountDataContext', account);
  // The use the start reserved goes to the account this sign-in created, before any session or
  // code is issued so its first tokens carry the invitation's role.
  if (result.isNewUser && authState.inviteId && authState.inviteReservationId) {
    await applyExternalSignupInvitation(c.env, getLogger(c).module('CALLBACK'), {
      inviteId: authState.inviteId,
      inviteReservationId: authState.inviteReservationId,
      tenantId: authState.tenantId,
      userId: result.userId,
      accountCoreAdapter: createAccountAuthContextFromHono(c, authState.tenantId).coreAdapter,
    });
  }
  publishEvent(c, {
    type: AUTH_EVENTS.EXTERNAL_IDP_SUCCEEDED,
    tenantId: authState.tenantId,
    data: {
      userId: result.userId,
      method: 'external_idp',
      clientId: provider.id,
    } satisfies Omit<AuthEventData, 'sessionId'>,
  }).catch((eventError: unknown) => {
    getLogger(c)
      .module('CALLBACK')
      .error('Failed to publish auth.external_idp.succeeded', {}, eventError as Error);
  });

  const codeChallenge = authState.codeChallenge;
  if (!codeChallenge) {
    throw new ExternalIdPError(
      ExternalIdPErrorCode.CALLBACK_FAILED,
      'Missing code_challenge in auth state'
    );
  }
  const clientId = authState.clientId;
  if (!clientId) {
    throw new ExternalIdPError(
      ExternalIdPErrorCode.CALLBACK_FAILED,
      'Missing client_id in auth state'
    );
  }

  const tenantId = authState.tenantId;
  if (authState.enableSso !== false) {
    // The external identity was resolved above and attached as accountDataContext.
    // SSO session creation must read the canonical runtime user from that same
    // account-scoped core database; the metadata core database only contains
    // tenant-level clients and provider configuration.
    const authCtx = createAccountAuthContextFromHono(c, tenantId);
    const piiCtx = createPIIContextFromHono(c, tenantId);
    const runtimeUsers = new CanonicalRuntimeUserStore({
      coreAdapter: authCtx.coreAdapter,
      piiAdapter: piiCtx.defaultPiiAdapter,
      tenantId,
    });
    const runtimeUser = await runtimeUsers.findById(result.userId);
    if (!runtimeUser) {
      scheduleExternalSignInFailure(c, authState, result.userId, 'account_unavailable');
      return createErrorResponse(c, AR_ERROR_CODES.USER_INACTIVE);
    }

    // session.default_ttl (external IdP sign-in has no lifetime setting of its own), as the
    // Flow's session profile sets it; and the Flow's method profile takes this provider.
    const flowSession = await externalSessionProfile(c.env, {
      tenantId,
      interactionId: authState.attemptInteractionId,
      challengeId: authState.flowChallengeId,
      provider,
      isNewUser: result.isNewUser === true,
    });
    if (!flowSession.allowed) {
      scheduleExternalSignInFailure(c, authState, result.userId, 'method_disabled');
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
    const sessionTTL = flowSession.profiled.ttl.seconds;
    const encryptionKey = getEncryptionKeyOrUndefined(c.env);
    const upstreamIdTokenEncrypted =
      input.upstreamIdToken && encryptionKey
        ? await encrypt(input.upstreamIdToken, encryptionKey)
        : undefined;
    await sessionStore.createSessionRpc(
      sessionId,
      result.userId,
      sessionTTL,
      {
        email: userInfo.email || null,
        name: userInfo.name || null,
        amr: ['external_idp'],
        acr: 'urn:mace:incommon:iap:bronze',
        client_id: clientId,
        external_idp: provider.id,
        external_provider_id: provider.id,
        external_provider_sub: userInfo.sub,
        external_provider_sid: typeof userInfo.sid === 'string' ? userInfo.sid : undefined,
        upstream_id_token_encrypted: upstreamIdTokenEncrypted,
        // The upstream acr, for the AAL assurance takes the login for (upstream_acr_mappings).
        ...(input.upstreamAcr ? { upstream_acr: input.upstreamAcr } : {}),
        // No proof time (proven_at): the IdP's auth_time is in its own clock, so this login is
        // never taken as the result of a step-up. It completes a re-authentication only when the
        // IdP was asked for a new login and showed one (reauth_proven_at, Authrim's clock).
        ...(input.reauthProvenAt !== undefined
          ? { reauth_proven_amr: ['external_idp'], reauth_proven_at: input.reauthProvenAt }
          : {}),
        // The Flow interaction it was made in (see ar-auth login-runtime-flow).
        ...(flowSession.interactionId ? { runtime_interaction_id: flowSession.interactionId } : {}),
        ...flowSession.profiled.snapshot,
      },
      tenantId,
      { kind: 'unchanged', path: 'bridge:callback' }
    );
    const externalSessionIndex = recordExternalProviderSession(c.env, {
      tenantId,
      sessionId,
      userId: result.userId,
      providerId: provider.id,
      providerSub: userInfo.sub,
      providerSid: typeof userInfo.sid === 'string' ? userInfo.sid : undefined,
      expiresAt: Date.now() + sessionTTL * 1000,
    });
    try {
      c.executionCtx.waitUntil(externalSessionIndex);
    } catch {
      void externalSessionIndex;
    }

    const issuerUrl = buildIssuerUrl(c.env, tenantId);
    setCookie(c, 'authrim_session', sessionId, {
      path: '/',
      httpOnly: true,
      secure: issuerUrl.startsWith('https://'),
      sameSite: 'Lax',
      maxAge: sessionTTL,
    });

    const handoffToken = crypto.randomUUID();
    const handoffStore = await getChallengeStoreByChallengeId(c.env, handoffToken, tenantId);
    await handoffStore.storeChallengeRpc({
      id: `handoff:${handoffToken}`,
      tenantId,
      type: 'handoff',
      userId: result.userId,
      challenge: sessionId,
      ttl: 30,
      metadata: {
        client_id: clientId,
        ...(requestScopeOf(authState.state) !== undefined
          ? { scope: requestScopeOf(authState.state) }
          : {}),
        state: clientStateOf(authState.state) ?? authState.state,
        provider_id: provider.id,
        provider_slug: provider.slug ?? provider.id,
        ...(authState.attemptInteractionId
          ? { attempt_interaction_id: authState.attemptInteractionId }
          : {}),
        ...(authState.flowChallengeId
          ? { authorization_challenge_id: authState.flowChallengeId }
          : {}),
        aud: 'handoff',
        created_at: Date.now(),
        // A sign-in's artifact names its provider, so that redeeming it checks the tenant's
        // switches again: the sign-in one, or for an account this sign-in created or finished
        // creating, either (it was a sign-up). A re-authentication has its own switch.
        ...(input.reauthProvenAt === undefined && authState.reauthRequestedAt === undefined
          ? {
              external_provider_usage_key: externalProviderUsageKey(provider),
              ...(result.isNewUser || result.finishedAccountCreation === true
                ? { external_provider_usage: 'signup' }
                : {}),
            }
          : {}),
      },
    });
    const redirectUrl = new URL(authState.redirectUri);
    redirectUrl.searchParams.set('handoff_token', handoffToken);
    redirectUrl.searchParams.set('state', clientStateOf(authState.state) ?? authState.state);
    return c.newResponse(null, 302, {
      Location: redirectUrl.toString(),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
  }

  const authCode = await generateAuthCode(c.env, tenantId, result.userId, codeChallenge, {
    method: 'external_idp',
    ...(requestScopeOf(authState.state) !== undefined
      ? { scope: requestScopeOf(authState.state) }
      : {}),
    provider: provider.id,
    provider_id: provider.id,
    provider_slug: provider.slug ?? provider.id,
    client_id: clientId,
    is_new_user: result.isNewUser,
    stitched_from_existing: result.stitchedFromExisting,
    // The Flow interaction the sign-in ran in (checked at the start to answer the same request):
    // the session follows its profiles and is recorded as made in it. A new account is a sign-up.
    ...(authState.attemptInteractionId
      ? { attempt_interaction_id: authState.attemptInteractionId }
      : {}),
    ...(result.isNewUser ? { usage: 'signup' } : {}),
    // The session made from this code keeps the upstream acr, as the SSO path does.
    ...(input.upstreamAcr ? { upstream_acr: input.upstreamAcr } : {}),
    ...(input.reauthProvenAt !== undefined
      ? { reauth_proven_amr: ['external_idp'], reauth_proven_at: input.reauthProvenAt }
      : {}),
  });
  const redirectUrl = new URL(authState.redirectUri);
  redirectUrl.searchParams.set('code', authCode);
  const clientState = clientStateOf(authState.state);
  if (clientState) redirectUrl.searchParams.set('state', clientState);
  return c.newResponse(null, 302, {
    Location: redirectUrl.toString(),
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
}

const EXTERNAL_PROVISIONING_TTL_SECONDS = 5 * 60;
const EXTERNAL_PROVISIONING_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const SAFE_CONTINUATION_TENANT = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

interface ExternalIdpProvisioningContinuation {
  schemaVersion: 1;
  authState: ExternalIdpAuthState;
  providerId: string;
  userInfo: UserInfo;
  upstreamIdToken?: string;
  upstreamAcr?: string;
  result: HandleIdentityPendingResult;
}

/** The tenant turned the provider's sign-in or sign-up off, or its switches cannot be read. */
function isUsageGateError(error: unknown): error is ExternalIdPError {
  return (
    error instanceof ExternalIdPError &&
    (error.code === ExternalIdPErrorCode.LOGIN_DISABLED ||
      error.code === ExternalIdPErrorCode.SIGNUP_DISABLED ||
      error.code === ExternalIdPErrorCode.SETTINGS_UNAVAILABLE)
  );
}

function randomContinuationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

async function continuationDigest(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function continuationCookieName(digest: string): string {
  return `authrim_external_provisioning_${digest.slice(0, 24)}`;
}

async function beginExternalIdpProvisioningContinuation(
  c: Context<{ Bindings: Env }>,
  continuation: Omit<ExternalIdpProvisioningContinuation, 'schemaVersion'>
): Promise<Response> {
  const encryptionKey = getEncryptionKeyOrUndefined(c.env);
  if (!encryptionKey) throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
  const token = randomContinuationToken();
  const digest = await continuationDigest(token);
  const id = `external_idp_provisioning:${digest}`;
  const payload = JSON.stringify({ schemaVersion: 1, ...continuation });
  if (new TextEncoder().encode(payload).byteLength > 48 * 1024) {
    throw new Error('external_idp_provisioning_continuation_too_large');
  }
  const store = await getProvisioningChallengeStore(c.env, id, continuation.authState.tenantId);
  await store.storeChallengeRpc({
    id,
    tenantId: continuation.authState.tenantId,
    type: 'external_idp_provisioning_resume',
    userId: continuation.result.userId,
    challenge: digest,
    ttl: EXTERNAL_PROVISIONING_TTL_SECONDS,
    metadata: { schema_version: 1, encrypted_payload: await encrypt(payload, encryptionKey) },
  });
  const issuerUrl = buildIssuerUrl(c.env, continuation.authState.tenantId);
  setCookie(c, continuationCookieName(digest), digest, {
    path: '/',
    httpOnly: true,
    secure: issuerUrl.startsWith('https://'),
    sameSite: 'Lax',
    maxAge: EXTERNAL_PROVISIONING_TTL_SECONDS,
  });
  const redirect = new URL(continuation.authState.redirectUri);
  redirect.searchParams.set('provisioning_token', token);
  redirect.searchParams.set('provisioning_tenant', continuation.authState.tenantId);
  redirect.searchParams.set('state', continuation.authState.state);
  return c.newResponse(null, 302, {
    Location: redirect.toString(),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
}

function parseContinuation(value: string): ExternalIdpProvisioningContinuation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('external_idp_provisioning_continuation_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('external_idp_provisioning_continuation_invalid');
  }
  const continuation = parsed as Partial<ExternalIdpProvisioningContinuation>;
  const authState = continuation.authState as Partial<ExternalIdpAuthState> | undefined;
  const result = continuation.result as Partial<HandleIdentityPendingResult> | undefined;
  const userInfo = continuation.userInfo as Partial<UserInfo> | undefined;
  const boundedString = (candidate: unknown, maximumLength = 2048): candidate is string =>
    typeof candidate === 'string' && candidate.length > 0 && candidate.length <= maximumLength;
  if (
    continuation.schemaVersion !== 1 ||
    !authState ||
    !result ||
    !userInfo ||
    result.status !== 'pending' ||
    result.isNewUser !== true ||
    result.stitchedFromExisting !== false ||
    !boundedString(authState.id, 256) ||
    !boundedString(authState.tenantId, 256) ||
    !SAFE_CONTINUATION_TENANT.test(authState.tenantId) ||
    !boundedString(authState.providerId, 256) ||
    !boundedString(authState.state, MAX_AUTH_STATE_LENGTH) ||
    !boundedString(authState.redirectUri, 4096) ||
    !boundedString(authState.clientId, 256) ||
    !boundedString(authState.codeChallenge, 2048) ||
    !Number.isSafeInteger(authState.expiresAt) ||
    !Number.isSafeInteger(authState.createdAt) ||
    !boundedString(continuation.providerId, 256) ||
    continuation.providerId !== authState.providerId ||
    !boundedString(userInfo.sub) ||
    !boundedString(result.userId, 256) ||
    !boundedString(result.accountId, 256) ||
    !boundedString(result.operationId, 256) ||
    !boundedString(result.providerId, 256) ||
    !boundedString(result.providerUserId) ||
    result.accountId !== `account:${result.userId}` ||
    continuation.providerId !== result.providerId ||
    userInfo.sub !== result.providerUserId ||
    (continuation.upstreamAcr !== undefined && !boundedString(continuation.upstreamAcr, 1024)) ||
    (authState.inviteId !== undefined && !boundedString(authState.inviteId, 256)) ||
    (authState.inviteReservationId !== undefined &&
      !boundedString(authState.inviteReservationId, 256))
  ) {
    throw new Error('external_idp_provisioning_continuation_invalid');
  }
  return continuation as ExternalIdpProvisioningContinuation;
}

async function loadExternalIdpContinuation(
  c: Context<{ Bindings: Env }>,
  token: string,
  tenantId: string
): Promise<{
  digest: string;
  id: string;
  challengeStore: ProvisioningChallengeStore;
  continuation: ExternalIdpProvisioningContinuation;
}> {
  if (!EXTERNAL_PROVISIONING_TOKEN.test(token) || !SAFE_CONTINUATION_TENANT.test(tenantId)) {
    throw new Error('external_idp_provisioning_token_invalid');
  }
  const digest = await continuationDigest(token);
  if (!matchesAuthStateCookie(digest, getCookie(c, continuationCookieName(digest)))) {
    throw new Error('external_idp_provisioning_browser_binding_failed');
  }
  const id = `external_idp_provisioning:${digest}`;
  const challengeStore = await getProvisioningChallengeStore(c.env, id, tenantId);
  const challenge = await challengeStore.getChallengeRpc(id);
  const encryptedPayload = challenge?.metadata?.encrypted_payload;
  if (
    !challenge ||
    challenge.type !== 'external_idp_provisioning_resume' ||
    challenge.tenantId !== tenantId ||
    challenge.challenge !== digest ||
    challenge.consumed ||
    challenge.expiresAt <= Date.now() ||
    typeof encryptedPayload !== 'string'
  ) {
    throw new Error('external_idp_provisioning_token_invalid');
  }
  const encryptionKey = getEncryptionKeyOrUndefined(c.env);
  if (!encryptionKey) throw new Error('external_idp_provisioning_key_unavailable');
  const continuation = parseContinuation(await decrypt(encryptedPayload, encryptionKey));
  if (
    continuation.authState.tenantId !== tenantId ||
    continuation.result.userId !== challenge.userId
  ) {
    throw new Error('external_idp_provisioning_continuation_invalid');
  }
  return { digest, id, challengeStore, continuation };
}

export async function handleExternalProvisioningStatus(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  try {
    const encodedBody = await c.req.text();
    if (new TextEncoder().encode(encodedBody).byteLength > 4096) {
      throw new Error('external_idp_provisioning_request_too_large');
    }
    const body = JSON.parse(encodedBody) as unknown;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, 'provisioning_token') ||
      !Object.hasOwn(body, 'tenant_id') ||
      typeof (body as Record<string, unknown>).provisioning_token !== 'string' ||
      typeof (body as Record<string, unknown>).tenant_id !== 'string'
    ) {
      throw new Error('external_idp_provisioning_token_invalid');
    }
    const request = body as { provisioning_token: string; tenant_id: string };
    const loaded = await loadExternalIdpContinuation(
      c,
      request.provisioning_token,
      request.tenant_id
    );
    const provisioner = c.env.EXTERNAL_IDP_ACCOUNT_PROVISIONER;
    if (!provisioner) throw new Error('external_idp_account_provisioner_unavailable');
    rememberSdkReturn(c, loaded.continuation.authState);
    const expected = loaded.continuation.result;
    const status = await provisioner.getExternalIdpAccountProvisioningStatus({
      schemaVersion: 1,
      tenantId: loaded.continuation.authState.tenantId,
      operationId: expected.operationId,
      flow: 'external_idp',
    });
    if (
      status.operationId !== expected.operationId ||
      status.accountId !== expected.accountId ||
      status.userId !== expected.userId
    ) {
      throw new Error('external_idp_provisioning_status_mismatch');
    }
    if (status.status === 'failed') {
      const consumed = await loaded.challengeStore.consumeChallengeRpc({
        id: loaded.id,
        tenantId: loaded.continuation.authState.tenantId,
        type: 'external_idp_provisioning_resume',
        challenge: loaded.digest,
      });
      // Only the successful durable challenge consumer may schedule this terminal failure.
      // A crash after consumption can still lose a best-effort record; this is dedupe, not delivery.
      if (consumed.userId === expected.userId) {
        scheduleExternalSignInFailure(
          c,
          loaded.continuation.authState,
          expected.userId,
          'provisioning_failed'
        );
      }
      deleteCookie(c, continuationCookieName(loaded.digest), { path: '/' });
    }
    return c.json(
      status.status === 'ready'
        ? {
            status: 'ready',
            resume_url: `/auth/external/provisioning/resume?token=${encodeURIComponent(request.provisioning_token)}&tenant=${encodeURIComponent(request.tenant_id)}`,
          }
        : status.status === 'failed'
          ? { status: 'failed' }
          : { status: 'pending', retry_after_ms: 500 },
      status.status === 'ready' ? 200 : status.status === 'failed' ? 409 : 202,
      { 'Cache-Control': 'no-store' }
    );
  } catch {
    return c.json({ error: 'invalid_or_expired_provisioning_continuation' }, 400, {
      'Cache-Control': 'no-store',
    });
  }
}

export async function handleExternalProvisioningResume(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  let attempt: { state: ExternalIdpAuthState; userId: string } | null = null;
  try {
    const token = c.req.query('token');
    const tenantId = c.req.query('tenant');
    if (!token || !tenantId) throw new Error('external_idp_provisioning_token_invalid');
    const loaded = await loadExternalIdpContinuation(c, token, tenantId);
    if (isLiteExternalFlow(loaded.continuation.authState.flowId)) {
      LITE_ERROR_RETURNS.set(c, loaded.continuation.authState.redirectUri);
    }
    const expected = loaded.continuation.result;
    const provisioner = c.env.EXTERNAL_IDP_ACCOUNT_PROVISIONER;
    if (!provisioner) throw new Error('external_idp_account_provisioner_unavailable');
    const status = await provisioner.getExternalIdpAccountProvisioningStatus({
      schemaVersion: 1,
      tenantId,
      operationId: expected.operationId,
      flow: 'external_idp',
    });
    if (
      status.status === 'failed' &&
      status.operationId === expected.operationId &&
      status.accountId === expected.accountId &&
      status.userId === expected.userId
    ) {
      scheduleExternalSignInFailure(
        c,
        loaded.continuation.authState,
        expected.userId,
        'provisioning_failed'
      );
    }
    if (
      status.status !== 'ready' ||
      status.operationId !== expected.operationId ||
      status.accountId !== expected.accountId ||
      status.userId !== expected.userId
    ) {
      throw new Error('external_idp_provisioning_not_ready');
    }
    // Pending/not-ready, bad bindings and replayed continuations never reach this boundary.
    attempt = { state: loaded.continuation.authState, userId: expected.userId };
    const provider = await getProviderByIdOrSlug(c.env, loaded.continuation.providerId, tenantId);
    if (!provider || provider.id !== expected.providerId) {
      throw new Error('external_idp_provisioning_provider_mismatch');
    }
    // The tenant may have turned the provider's sign-up off since the account was provisioned:
    // decided before its identity is activated and a session is made. Finishing the account is
    // its creation, which only the sign-up switch decides (a sign-up-only provider finishes it).
    await assertExternalProviderUsageAllowed(c.env, tenantId, provider, 'signup');
    // Finishing the account is still its creation: a tenant in lite mode lets only a sign-in begun
    // at a lite start do it (one provisioned before the switch is not finished here).
    if (
      !(await externalSignInMayCreateAccount(
        c.env,
        tenantId,
        loaded.continuation.authState.flowId,
        loaded.continuation.authState.attemptInteractionId
      ))
    ) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED,
        'Automatic account creation is not available for this sign-in.',
        { providerName: provider.name }
      );
    }
    const completed = await completeExternalIdpJIT(c.env, {
      tenantId,
      userId: expected.userId,
      providerId: expected.providerId,
      providerUserId: expected.providerUserId,
    });
    const consumed = await loaded.challengeStore
      .consumeChallengeRpc({
        id: loaded.id,
        tenantId,
        type: 'external_idp_provisioning_resume',
        challenge: loaded.digest,
      })
      .catch((error: unknown) => {
        // A concurrent resume may have consumed it after this request loaded the challenge.
        // That losing request is a replay, not another failed sign-in.
        attempt = null;
        throw error;
      });
    if (consumed.userId !== expected.userId) {
      attempt = null;
      throw new Error('external_idp_provisioning_consume_mismatch');
    }
    deleteCookie(c, continuationCookieName(loaded.digest), { path: '/' });
    return await completeExternalAuthentication(c, {
      authState: loaded.continuation.authState,
      provider,
      userInfo: loaded.continuation.userInfo,
      upstreamIdToken: loaded.continuation.upstreamIdToken,
      upstreamAcr: loaded.continuation.upstreamAcr,
      result: {
        status: 'ready',
        userId: expected.userId,
        isNewUser: true,
        linkedIdentityId: completed.linkedIdentityId,
        stitchedFromExisting: false,
        roles_assigned: completed.roles_assigned,
        groups_joined: completed.groups_joined,
      },
    });
  } catch (error) {
    if (attempt) {
      scheduleExternalSignInFailure(
        c,
        attempt.state,
        attempt.userId,
        error instanceof ExternalIdPError
          ? externalSignInAttemptReason(error)
          : 'service_unavailable'
      );
    }
    if (isUsageGateError(error)) {
      return redirectWithError(c, error.code, 'Authentication failed. Please try again.');
    }
    return redirectWithError(
      c,
      ExternalIdPErrorCode.CALLBACK_FAILED,
      'Authentication could not be resumed. Please try again.'
    );
  }
}

/** Best-effort dedupe across callback and verified provisioning continuation retries. */
function scheduleExternalSignInFailure(
  c: Context<{ Bindings: Env }>,
  state: ExternalIdpAuthState,
  userId: string | null,
  reasonCode: SignInAttemptReasonCode
): void {
  // A link is not a sign-in; an interaction from query/body is never accepted here.
  if (state.userId || !state.attemptInteractionId) return;
  scheduleSignInAttemptFailureRecord(
    {
      waitUntil: (promise) => c.executionCtx.waitUntil(promise),
      core: () =>
        resolveAuthCorePersistenceAdapterFromEnv(c.env, 'bridge-sign-in-attempt', {
          tenantId: state.tenantId,
        }),
      env: c.env,
      onError: (error) =>
        getLogger(c)
          .module('CALLBACK')
          .warn('Failed to record a failed sign-in attempt', {
            errorType: error instanceof Error ? error.name : 'unknown',
          }),
    },
    {
      tenantId: state.tenantId,
      interactionId: state.attemptInteractionId,
      method: 'external_idp',
      reasonCode,
      userId,
      dedupeKey: state.id,
    }
  );
}

/** Why a failed external provider sign-in failed, in the attempt records' closed vocabulary. */
function externalSignInAttemptReason(error: unknown): SignInAttemptReasonCode {
  const code = error instanceof ExternalIdPError ? error.code : null;
  switch (code) {
    case ExternalIdPErrorCode.ACCOUNT_EXISTS_LINK_REQUIRED:
    case ExternalIdPErrorCode.NO_ACCOUNT_FOUND:
      return 'account_not_linked';
    case ExternalIdPErrorCode.EMAIL_NOT_VERIFIED:
    case ExternalIdPErrorCode.LOCAL_EMAIL_NOT_VERIFIED:
      return 'email_not_verified';
    case ExternalIdPErrorCode.JIT_PROVISIONING_DISABLED:
    case ExternalIdPErrorCode.SIGNUP_DISABLED:
      return 'signup_disabled';
    case ExternalIdPErrorCode.LOGIN_DISABLED:
      return 'method_disabled';
    case ExternalIdPErrorCode.PROVIDER_ERROR:
      return 'upstream_error';
    case ExternalIdPErrorCode.ACR_VALUES_NOT_SATISFIED:
    case ExternalIdPErrorCode.REAUTH_NOT_PROVEN:
      return 'assurance_not_met';
    case ExternalIdPErrorCode.POLICY_ACCESS_DENIED:
    case ExternalIdPErrorCode.POLICY_INTERACTION_REQUIRED:
    case ExternalIdPErrorCode.POLICY_LOGIN_REQUIRED:
    case ExternalIdPErrorCode.REQUIRED_CUSTOM_CLAIMS_MISSING:
      return 'policy_denied';
    case ExternalIdPErrorCode.ACCOUNT_CREATION_FAILED:
    case ExternalIdPErrorCode.INVITATION_EMAIL_MISMATCH:
      return 'provisioning_failed';
    case ExternalIdPErrorCode.SETTINGS_UNAVAILABLE:
    case ExternalIdPErrorCode.TOKEN_REVOCATION_FAILED:
      return 'service_unavailable';
    default:
      // The same test the response below makes: an unmet acr is an assurance failure.
      return error instanceof Error && error.message.includes('acr')
        ? 'assurance_not_met'
        : 'verification_failed';
  }
}

/**
 * Handle OAuth callback from external IdP
 *
 * Query/Body Parameters:
 * - code: Authorization code from provider
 * - state: State parameter for CSRF validation
 * - error: Error code (if authorization failed)
 * - error_description: Error description
 * - user: (Apple only) JSON with user name, only on first authorization
 */
export async function handleExternalCallback(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('CALLBACK');
  const providerIdOrSlug = c.req.param('provider');
  if (!providerIdOrSlug) return redirectWithError(c, 'invalid_request', 'Missing provider');
  const relayOrigin = getExternalCallbackRelayOrigin(c);
  if (relayOrigin) return relayCallbackToCanonicalOrigin(c, relayOrigin, providerIdOrSlug);
  const startedOn = await callbackStartedElsewhere(c);
  if (startedOn) {
    try {
      const passedOn = await passCallbackOn(c, startedOn, providerIdOrSlug);
      if (passedOn) return passedOn;
    } catch (failure) {
      log.warn('Failed to pass the provider response on to the host its sign-in started on', {
        errorName: failure instanceof Error ? failure.name : 'Unknown',
      });
      return redirectWithError(c, 'server_error', 'The sign-in could not be completed');
    }
  }
  const callbackParams = await readCallbackParams(c, providerIdOrSlug);
  if (!callbackParams) {
    return redirectWithError(
      c,
      'invalid_state',
      'The provider response is not available to this browser'
    );
  }
  let { code, state, error, errorDescription, issuer } = callbackParams;
  const { idToken, responseJwt, tenantId, user } = callbackParams;
  let diagnosticLogger: Awaited<ReturnType<typeof createDiagnosticLoggerFromContext>> = null;
  let diagnosticSessionId: string | undefined;
  let diagnosticFlowId: string | undefined;
  let fapi2Flow = false;
  let fapi2Stage:
    | 'authorization-response'
    | 'provider-metadata'
    | 'token-response'
    | 'id-token'
    | 'resource-response' = 'authorization-response';
  // Declared outside the try block for failure event and diagnostic correlation.
  let provider: UpstreamProvider | null = null;
  // Set once the state shows this is a link from the account page, whose outcome returns there.
  let link: { tenantId: string; userId: string; sessionId?: string } | null = null;
  // The invitation use this sign-in's start reserved, until it is handed to the account the
  // sign-in creates. Every other ending (a provider error, a failed exchange, an existing
  // account, any failure) gives it back below, so an abandoned start does not hold it.
  let unsettledInvitation: {
    inviteId: string;
    inviteReservationId: string;
    tenantId: string;
  } | null = null;
  // The Flow interaction the sign-in's start checked, once the state is consumed: a failed
  // sign-in (not a link) is recorded with it after the response.
  let attempt: ExternalIdpAuthState | null = null;
  // The account, once the identity resolved to one: a later failure carries its subject hash.
  let attemptUserId: string | null = null;
  const recordFailure = <T>(response: T, reasonCode: SignInAttemptReasonCode): T => {
    if (attempt && !link) scheduleExternalSignInFailure(c, attempt, attemptUserId, reasonCode);
    return response;
  };

  if (c.req.method === 'GET' && !code && !state && !error && !responseJwt) {
    return createHybridFragmentRelayResponse();
  }

  try {
    // 1. Get provider configuration first (by slug or ID)
    provider = await getProviderByIdOrSlug(c.env, providerIdOrSlug, tenantId);
    if (!provider) {
      return redirectWithError(c, 'unknown_provider', 'Provider not found');
    }

    diagnosticLogger = await createDiagnosticLoggerFromContext(c, {
      tenantId,
      clientId: provider.clientId,
    }).catch(() => null);
    diagnosticSessionId = getDiagnosticSessionId(c);
    fapi2Flow = isFapi2Provider(provider);

    if (responseJwt && !state) {
      try {
        state = extractUnverifiedJarmState(responseJwt);
      } catch {
        await logCallbackRejection(log, diagnosticLogger, {
          diagnosticSessionId,
          validationError: 'malformed_jarm',
          fapi2: fapi2Flow,
        });
        return redirectWithError(c, 'invalid_request', 'Invalid JARM response');
      }
    }

    if (!state) {
      await logCallbackRejection(log, diagnosticLogger, {
        diagnosticSessionId,
        validationError: 'missing_state',
        fapi2: fapi2Flow,
      });
      return redirectWithError(c, 'invalid_request', 'Missing state');
    }

    const stateCookieName = await getAuthStateCookieName(state);
    if (!matchesAuthStateCookie(state, getCookie(c, stateCookieName))) {
      await logCallbackRejection(log, diagnosticLogger, {
        diagnosticSessionId,
        validationError: 'browser_state_binding_failed',
        fapi2: fapi2Flow,
      });
      return redirectWithError(c, 'invalid_state', 'State is not bound to this browser');
    }
    deleteCookie(c, stateCookieName, { path: '/auth/external/' });

    // 2. Validate state and get stored data
    const authState = await consumeAuthState(c.env, tenantId, state);
    if (authState?.inviteId && authState.inviteReservationId) {
      unsettledInvitation = {
        inviteId: authState.inviteId,
        inviteReservationId: authState.inviteReservationId,
        tenantId: authState.tenantId,
      };
    }
    if (!authState) {
      await logCallbackRejection(log, diagnosticLogger, {
        diagnosticSessionId,
        validationError: 'invalid_or_expired_state',
        fapi2: fapi2Flow,
      });
      return redirectWithError(c, 'invalid_state', 'State validation failed or expired');
    }
    rememberSdkReturn(c, authState);
    if (authState.attemptInteractionId) {
      attempt = authState;
    }
    // A sign-in begun at a lite start reports its failures to its lite callback page (which
    // clears the start for its transaction), not to the sign-in page.
    if (isLiteExternalFlow(authState.flowId)) LITE_ERROR_RETURNS.set(c, authState.redirectUri);

    // Verify the provider ID matches (authState always stores the actual ID)
    if (authState.providerId !== provider.id) {
      await logCallbackRejection(log, diagnosticLogger, {
        diagnosticSessionId,
        validationError: 'provider_mismatch',
        fapi2: fapi2Flow,
      });
      return recordFailure(
        redirectWithError(c, 'invalid_state', 'Provider mismatch'),
        'challenge_mismatch'
      );
    }
    if (authState.userId) {
      link = {
        tenantId: authState.tenantId,
        userId: authState.userId,
        sessionId: authState.sessionId,
      };
    }

    // 2b. The tenant may have turned this provider's sign-in and sign-up off since the sign-in
    // started. Before the code is exchanged and before any account, session or artifact is made.
    // Which of the two the sign-in is decides its own switch once it is known (identity
    // resolution: an existing account needs sign-in, a new one sign-up). A link and a
    // re-authentication have their own switches.
    if (!link && authState.reauthRequestedAt === undefined) {
      await assertExternalProviderUsageAllowed(
        c.env,
        authState.tenantId,
        provider,
        'login_or_signup'
      );
    }

    const flowId = authState.flowId;
    diagnosticFlowId = flowId;
    if (flowId) {
      c.header(DIAGNOSTIC_FLOW_ID_HEADER, flowId);
    }

    // 3. Get client secret (Apple requires dynamic JWT generation)
    let clientSecret: string;
    if (isAppleProvider(provider)) {
      // Apple: Generate JWT client_secret from private key
      const quirks = provider.providerQuirks as unknown as AppleProviderQuirks;
      const encryptionKey = getEncryptionKeyOrUndefined(c.env);
      if (!encryptionKey) {
        throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
      }
      const privateKey = await decrypt(quirks.privateKeyEncrypted, encryptionKey);
      clientSecret = await generateAppleClientSecret(
        quirks.teamId,
        provider.clientId,
        quirks.keyId,
        privateKey,
        quirks.clientSecretTtl || 2592000 // Default 30 days
      );
    } else {
      // Standard: Decrypt stored client secret
      clientSecret = await decryptClientSecret(c.env, provider.clientSecretEncrypted);
    }

    // 4. Build callback URL (use slug if available, same as in start)
    const providerIdentifier = provider.slug || provider.id;
    const callbackTenantId = authState.tenantId || tenantId;
    const callbackUri = `${buildIssuerUrl(c.env, callbackTenantId)}/auth/external/${providerIdentifier}/callback`;
    const http = providerHttp(c.env, provider);
    const client = OIDCRPClient.fromProvider(provider, callbackUri, clientSecret, undefined, http);

    const fapi2Enabled = fapi2Flow;
    let fapi2Config: Fapi2ProviderConfig | undefined;
    let fapi2Client: Fapi2Client | undefined;
    let fapi2Metadata: Awaited<ReturnType<OIDCRPClient['discover']>> | undefined;
    if (fapi2Enabled) {
      fapi2Stage = 'provider-metadata';
      const encryptionKey = getEncryptionKeyOrUndefined(c.env);
      if (!encryptionKey) throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
      fapi2Config = await loadFapi2ProviderConfig(provider, encryptionKey);
      fapi2Metadata = await client.discover();
      validateFapi2ProviderMetadata(fapi2Metadata, fapi2Config.profile, fapi2Config);
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'fapi2-provider-metadata-validation',
          tokenType: 'provider_metadata',
          result: 'pass',
          details: { issuer_valid: true, profile: fapi2Config?.profile },
        })
      );
      fapi2Client = new Fapi2Client({
        issuer: fapi2Metadata.issuer,
        clientId: provider.clientId,
        redirectUri: callbackUri,
        clientAssertionPrivateJwk: fapi2Config.clientAssertionPrivateJwk,
        dpopPrivateJwk: fapi2Config.dpopPrivateJwk,
        http,
      });
      fapi2Stage = 'authorization-response';
      if (fapi2Config.jarm) {
        if (!responseJwt) {
          throw new ExternalIdPError(
            ExternalIdPErrorCode.CALLBACK_FAILED,
            'Missing JARM authorization response'
          );
        }
        if (!fapi2Metadata.jwks_uri) {
          throw new Error('FAPI2 JARM provider metadata has no jwks_uri');
        }
        const jwks = await safeFetchJson<jose.JSONWebKeySet>(fapi2Metadata.jwks_uri, {
          ...http,
          timeoutMs: 5_000,
          maxResponseSize: 256 * 1024,
        });
        const jarm = await fapi2Client.validateJarmResponse({
          responseJwt,
          jwks,
          expectedState: state,
          signingAlgorithm: fapi2Config.authorizationSignedResponseAlg,
        });
        code = jarm.code;
        state = jarm.state;
        issuer = jarm.iss;
        error = jarm.error;
        errorDescription = jarm.error_description;
      } else if (responseJwt) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Unexpected JARM authorization response'
        );
      }
      if (!provider.issuer || issuer !== provider.issuer) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          issuer ? 'FAPI2 authorization response issuer mismatch' : 'Missing FAPI2 issuer parameter'
        );
      }
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'fapi2-authorization-response-validation',
          tokenType: fapi2Config?.jarm ? 'jarm' : 'authorization_response',
          result: 'pass',
          details: {
            issuer_valid: true,
            state_valid: true,
            signature_valid: fapi2Config?.jarm ? true : undefined,
          },
        })
      );
    }

    // Provider errors are processed only after state binding and, for JARM,
    // signature/issuer/audience validation have completed.
    if (error) {
      log.error('External IdP returned error', { error });
      if (link) {
        return redirectToLinkResult(c, link.tenantId, {
          linked: false,
          reason: error === 'access_denied' ? 'cancelled' : 'failed',
        });
      }
      return recordFailure(redirectWithError(c, error, errorDescription), 'upstream_error');
    }
    if (!code) {
      if (link) return redirectToLinkResult(c, link.tenantId, { linked: false, reason: 'failed' });
      return recordFailure(
        redirectWithError(c, 'invalid_request', 'Missing code'),
        'upstream_error'
      );
    }

    // 4b. Log authorization response (OIDF conformance)
    if (diagnosticLogger) {
      await diagnosticLogger.logAuthDecision({
        diagnosticSessionId,
        flowId,
        decision: 'allow',
        reason: 'authorization_response',
        flow: 'external_idp',
        context: {
          provider: provider.slug ?? provider.id,
          client_id: provider.clientId,
          authrim_client_id: authState.clientId,
          redirect_uri: callbackUri,
          state_present: true,
          code_present: true,
          state_bound_to_browser: true,
        },
      });
    }

    // 5. Exchange code for tokens
    if (!authState.codeVerifier) {
      throw new ExternalIdPError(
        ExternalIdPErrorCode.CALLBACK_FAILED,
        'Missing code_verifier in auth state'
      );
    }

    const responseType =
      provider.providerQuirks?.responseType === 'code id_token' ? 'code id_token' : 'code';
    let authorizationIdTokenClaims: UserInfo | undefined;
    if (responseType === 'code id_token') {
      if (!idToken) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Missing authorization response ID token for Hybrid Flow'
        );
      }
      if (!authState.nonce) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Missing nonce for Hybrid Flow ID token validation'
        );
      }
      authorizationIdTokenClaims = await client.validateIdToken(
        idToken,
        {
          nonce: authState.nonce,
          code,
          requireCodeHash: true,
          // A re-authentication dates its new login itself, from the token-endpoint ID token.
          maxAge: authState.reauthRequestedAt === undefined ? authState.maxAge : undefined,
          acrValues: authState.acrValues,
        },
        diagnosticLogger ? { logger: diagnosticLogger, flowId, diagnosticSessionId } : undefined
      );
    }

    let tokens: TokenResponse;
    let requestContext;
    let fapi2IdTokenSigningAlgorithms: string[] | undefined;
    if (fapi2Enabled && fapi2Config) {
      fapi2Stage = 'token-response';
      const metadata = fapi2Metadata ?? (await client.discover());
      validateFapi2ProviderMetadata(metadata, fapi2Config.profile, fapi2Config);
      fapi2IdTokenSigningAlgorithms = metadata.id_token_signing_alg_values_supported;
      if (!fapi2Client) throw new Error('FAPI2 client was not initialized');
      tokens = await fapi2Client.exchangeCode({
        tokenEndpoint: metadata.token_endpoint,
        code,
        codeVerifier: authState.codeVerifier,
      });
      requestContext = {
        tokenEndpoint: metadata.token_endpoint,
        authMethod: 'private_key_jwt',
        authHeaderPresent: false,
      };
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'fapi2-token-response-validation',
          tokenType: 'token_response',
          result: 'pass',
          details: {
            access_token_present: true,
            token_type_valid: tokens.token_type.toLowerCase() === 'dpop',
            expires_in_present: tokens.expires_in !== undefined,
          },
        })
      );
    } else {
      ({ tokens, requestContext } = await client.exchangeCode(code, authState.codeVerifier));
    }

    if (diagnosticLogger) {
      await diagnosticLogger.logTokenValidation({
        diagnosticSessionId,
        flowId,
        step: 'token-request',
        tokenType: 'authorization_code',
        result: 'pass',
        details: {
          token_endpoint: requestContext.tokenEndpoint,
          auth_method: requestContext.authMethod,
          auth_header_present: requestContext.authHeaderPresent,
          grant_type: 'authorization_code',
          redirect_uri: callbackUri,
          client_id: provider.clientId,
          authorization_code_present: true,
          code_verifier_present: true,
        },
      });

      await diagnosticLogger.logTokenValidation({
        diagnosticSessionId,
        flowId,
        step: 'token-response',
        tokenType: 'token',
        token: tokens.access_token,
        result: 'pass',
        details: {
          token_endpoint: requestContext.tokenEndpoint,
          token_type: tokens.token_type,
          expires_in: tokens.expires_in,
          scope: tokens.scope,
          access_token: tokens.access_token,
          id_token: tokens.id_token,
          refresh_token: tokens.refresh_token,
        },
      });
    }

    // 6. Validate ID token and/or fetch user info
    let userInfo;
    // The acr of the validated ID token, kept apart from userinfo data merged in below.
    let upstreamAcr: string | undefined;
    let idTokenSub: string | undefined;
    // The ID token's own auth_time (not userinfo's, merged in below), when one was validated.
    let idTokenValidated = false;
    let idTokenAuthTime: number | undefined;
    const diagnostics = diagnosticLogger
      ? {
          logger: diagnosticLogger,
          flowId,
          diagnosticSessionId,
        }
      : undefined;
    // An OpenID Connect provider is believed through its ID Token (validated against the nonce
    // this sign-in sent): its UserInfo alone never names the person. A FAPI plain OAuth profile
    // has no ID Token by design and reads its resource instead.
    if (
      provider.providerType === 'oidc' &&
      !(fapi2Enabled && fapi2Config?.profile === 'plain_oauth')
    ) {
      if (!tokens.id_token) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Missing ID token from OpenID Connect provider'
        );
      }
      if (!authState.nonce) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Missing nonce for ID token validation'
        );
      }
    }
    if (provider.providerType === 'oidc' && tokens.id_token && authState.nonce) {
      if (fapi2Enabled) fapi2Stage = 'id-token';
      // Use the new options-based signature for comprehensive OIDC validation
      userInfo = await client.validateIdToken(
        tokens.id_token,
        {
          nonce: authState.nonce,
          accessToken: tokens.access_token, // For at_hash validation if present
          // For auth_time validation if max_age was requested. A re-authentication dates the new
          // login itself below (against when it asked), so a provider without auth_time can be
          // accepted where the tenant allows it.
          maxAge: authState.reauthRequestedAt === undefined ? authState.maxAge : undefined,
          acrValues: authState.acrValues, // For acr validation if acr_values was requested
          requireExactAudience: fapi2Enabled,
          expectedSigningAlgorithms: fapi2IdTokenSigningAlgorithms,
        },
        diagnostics
      );
      idTokenSub = userInfo.sub;
      idTokenValidated = true;
      idTokenAuthTime =
        typeof userInfo.auth_time === 'number' && Number.isFinite(userInfo.auth_time)
          ? userInfo.auth_time
          : undefined;
      // An acr longer than the continuation accepts is not kept (nor used for assurance).
      upstreamAcr =
        typeof userInfo.acr === 'string' && userInfo.acr && userInfo.acr.length <= 1024
          ? userInfo.acr
          : undefined;
      if (
        authorizationIdTokenClaims &&
        (authorizationIdTokenClaims.iss !== userInfo.iss ||
          authorizationIdTokenClaims.sub !== userInfo.sub)
      ) {
        throw new ExternalIdPError(
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Hybrid Flow ID token issuer or subject mismatch'
        );
      }

      // Optionally fetch userinfo even when id_token is present
      // Enable this for OIDC RP certification testing or when userinfo has additional claims
      if (fapi2Client && fapi2Config?.resourceUrl) {
        fapi2Stage = 'resource-response';
        const resourceData = await fapi2Client.fetchResource({
          resourceUrl: fapi2Config.resourceUrl,
          accessToken: tokens.access_token,
        });
        // The resource names no other person than the validated ID Token: a subject of another
        // type is as much a mismatch as another value.
        if (idTokenSub && resourceData.sub !== undefined) {
          if (typeof resourceData.sub !== 'string') throw new UserInfoSubjectMismatchError();
          assertUserInfoSubjectMatches(idTokenSub, resourceData.sub);
        }
        await recordCallbackDiagnostic(log, () =>
          diagnosticLogger?.logTokenValidation({
            diagnosticSessionId,
            flowId,
            step: 'fapi2-resource-response-validation',
            tokenType: 'resource_response',
            result: 'pass',
            details: {
              dpop_authorization_scheme_accepted: true,
              subject_consistent:
                !idTokenSub || resourceData.sub === undefined || resourceData.sub === idTokenSub,
            },
          })
        );
        userInfo = { ...userInfo, ...resourceData, sub: userInfo.sub };
      } else if (provider.alwaysFetchUserinfo && !fapi2Client) {
        try {
          const {
            userInfo: userinfoData,
            endpoint,
            signedResponse,
          } = await client.fetchUserInfoWithMeta(tokens.access_token);
          if (diagnosticLogger) {
            await diagnosticLogger.logTokenValidation({
              diagnosticSessionId,
              flowId,
              step: 'userinfo-request',
              tokenType: 'access_token',
              token: tokens.access_token,
              result: 'pass',
              details: {
                endpoint,
              },
            });
            await diagnosticLogger.logTokenValidation({
              diagnosticSessionId,
              flowId,
              step: 'userinfo-response',
              tokenType: 'access_token',
              token: tokens.access_token,
              result: 'pass',
              details: {
                endpoint,
                claims: userinfoData,
                signed_response: signedResponse,
              },
            });
          }
          if (idTokenSub && userinfoData.sub && userinfoData.sub !== idTokenSub) {
            if (diagnosticLogger) {
              await diagnosticLogger.logTokenValidation({
                diagnosticSessionId,
                flowId,
                step: 'userinfo-mismatch',
                tokenType: 'id_token',
                result: 'fail',
                errorMessage: 'Userinfo sub claim does not match ID token sub',
                details: {
                  expected_sub: idTokenSub,
                  actual_sub: userinfoData.sub,
                },
              });
            }
            assertUserInfoSubjectMatches(idTokenSub, userinfoData.sub);
          }
          // Merge userinfo data (userinfo may have additional claims not in id_token)
          userInfo = { ...userInfo, ...userinfoData };
        } catch (error) {
          if (error instanceof UserInfoSubjectMismatchError) throw error;
          // Userinfo fetch failure is not fatal - we already have claims from id_token
          log.warn('Userinfo fetch failed, using id_token claims only');
        }
      }
    } else if (fapi2Client && fapi2Config?.resourceUrl) {
      fapi2Stage = 'resource-response';
      const resourceData = await fapi2Client.fetchResource({
        resourceUrl: fapi2Config.resourceUrl,
        accessToken: tokens.access_token,
      });
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'fapi2-resource-response-validation',
          tokenType: 'resource_response',
          result: 'pass',
          details: { dpop_authorization_scheme_accepted: true },
        })
      );
      // Plain OAuth resource responses commonly use an ecosystem-specific
      // account identifier. attributeMapping normalizes it to `sub` below.
      userInfo = resourceData as UserInfo;
    } else {
      const {
        userInfo: userinfoData,
        endpoint,
        signedResponse,
      } = await client.fetchUserInfoWithMeta(tokens.access_token);
      if (diagnosticLogger) {
        await diagnosticLogger.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'userinfo-request',
          tokenType: 'access_token',
          token: tokens.access_token,
          result: 'pass',
          details: {
            endpoint,
          },
        });
        await diagnosticLogger.logTokenValidation({
          diagnosticSessionId,
          flowId,
          step: 'userinfo-response',
          tokenType: 'access_token',
          token: tokens.access_token,
          result: 'pass',
          details: {
            endpoint,
            claims: userinfoData,
            signed_response: signedResponse,
          },
        });
      }
      userInfo = userinfoData;
    }

    // 6.2. Apple-specific: Parse user data from POST body (first authorization only)
    // Apple returns name info in a JSON 'user' parameter, not in the ID token
    // Note: 'user' is extracted by getCallbackParams() from POST body for form_post mode
    if (isAppleProvider(provider)) {
      const appleUserData = parseAppleUserData(user);
      if (appleUserData) {
        // Merge Apple user data (name only provided on first auth)
        if (appleUserData.name) userInfo.name = appleUserData.name;
        if (appleUserData.given_name) userInfo.given_name = appleUserData.given_name;
        if (appleUserData.family_name) userInfo.family_name = appleUserData.family_name;
        // Note: email from ID token is more reliable than from user param
      }
    }

    // 6.3. GitHub-specific: Fetch primary email from /user/emails if needed
    // GitHub's /user endpoint may not return email if it's set to private
    if (isGitHubProvider(provider) && !userInfo.email) {
      const quirks = provider.providerQuirks as GitHubProviderQuirks | undefined;
      const fetchPrimaryEmail = quirks?.fetchPrimaryEmail !== false; // Default: true

      if (fetchPrimaryEmail) {
        const emailInfo = await fetchGitHubPrimaryEmail(
          tokens.access_token,
          quirks?.allowUnverifiedEmail || false,
          http
        );
        if (emailInfo) {
          userInfo.email = emailInfo.email;
          userInfo.email_verified = emailInfo.verified;
        }
      }
    }

    // 6.4. Facebook-specific: Re-fetch with app_secret_proof if enabled
    if (isFacebookProvider(provider) && provider.providerType === 'oauth2') {
      const quirks = provider.providerQuirks as FacebookProviderQuirks | undefined;
      if (quirks?.useAppSecretProof) {
        const facebookUserInfo = await fetchFacebookUserInfo(
          tokens.access_token,
          clientSecret,
          quirks,
          http
        );
        if (facebookUserInfo) {
          userInfo = { ...userInfo, ...facebookUserInfo };
        }
      }
    }

    // 6.5. Twitter-specific: Re-fetch with user.fields if configured
    if (isTwitterProvider(provider) && provider.providerType === 'oauth2') {
      const quirks = provider.providerQuirks as TwitterProviderQuirks | undefined;
      if (quirks?.userFields) {
        const twitterUserInfo = await fetchTwitterUserInfo(
          tokens.access_token,
          quirks.userFields,
          quirks.expansions,
          http
        );
        if (twitterUserInfo) {
          userInfo = { ...userInfo, ...twitterUserInfo };
        }
      }
    }

    // 6.5. Normalize userinfo using attributeMapping (important for OAuth2 providers)
    // OAuth2 providers like GitHub may use different claim names (e.g., "id" instead of "sub")
    const upstreamClaims = userInfo;
    const inbound = await mapOIDCInboundUserInfo(c.env, authState.tenantId, provider, userInfo);
    userInfo = inbound?.userInfo ?? normalizeUserInfo(userInfo, provider.attributeMapping);

    // The subject must be a non-empty string (an integer is taken as its text): an object or
    // another type names no account, nor does a number too large to have been read exactly.
    const mappedSub: unknown = userInfo.sub;
    if (typeof mappedSub === 'number' && Number.isSafeInteger(mappedSub)) {
      userInfo = { ...userInfo, sub: String(mappedSub) };
    }
    if (typeof userInfo.sub !== 'string' || userInfo.sub.trim() === '') {
      if (link) return redirectToLinkResult(c, link.tenantId, { linked: false, reason: 'failed' });
      return recordFailure(
        redirectWithError(
          c,
          ExternalIdPErrorCode.CALLBACK_FAILED,
          'Provider did not return a user identifier. Check attributeMapping configuration.'
        ),
        'upstream_error'
      );
    }

    // 7a. A link attaches the identity to the account that asked for it, while that session still
    // stands, and signs no one in.
    if (link) {
      const session = link.sessionId
        ? await readAccountSession(c.env, link.tenantId, link.sessionId)
        : null;
      // The browser that brings the answer back, when it sends its session (a provider's
      // cross-site form post carries no Lax cookie; its state cookie binds it to the browser that
      // started): still the session that asked for the link, of the same user. A browser signed
      // in as someone else since never attaches the account to the first one.
      const browserSessionId = c.req
        .header('Cookie')
        ?.match(/(?:^|;\s*)authrim_session=([^;]+)/)?.[1];
      let sameBrowserSession = true;
      if (browserSessionId !== undefined) {
        let decoded: string | null = null;
        try {
          decoded = decodeURIComponent(browserSessionId);
        } catch {
          decoded = null;
        }
        const current = decoded
          ? await readAccountSession(c.env, link.tenantId, decoded).catch(() => null)
          : null;
        sameBrowserSession =
          current !== null &&
          current.sessionId === link.sessionId &&
          current.userId === link.userId;
      }
      if (!session || session.userId !== link.userId || !sameBrowserSession) {
        return redirectToLinkResult(c, link.tenantId, {
          linked: false,
          reason: 'session_expired',
        });
      }
      const linked = await handleIdentity(c.env, {
        provider,
        userInfo,
        upstreamClaims: inbound ? upstreamClaims : undefined,
        tokens,
        linkingUserId: link.userId,
        tenantId: link.tenantId,
      });
      if (linked.status !== 'ready' || linked.userId !== link.userId || !linked.linkedIdentityId) {
        throw new Error('external_idp_link_not_completed');
      }
      await recordSocialAccountActivity(c, link.userId, 'account.social_account.linked', {
        linkedIdentityId: linked.linkedIdentityId,
        providerId: provider.id,
      });
      return redirectToLinkResult(c, link.tenantId, { linked: true });
    }

    // 7. A re-authentication needs the provider to show a new login made after it asked.
    const reauthProvenAt =
      authState.reauthRequestedAt === undefined
        ? undefined
        : await provenUpstreamReauthentication(c.env, {
            tenantId: authState.tenantId,
            provider,
            requestedAt: authState.reauthRequestedAt,
            idTokenValidated,
            idTokenAuthTime,
          });

    // 8. Handle identity stitching or account creation. An invitation the sign-in started from
    // goes only to an account created here: one it names an email for is created only for that
    // email, and a sign-in that finds an existing account gives the reserved use back.
    const signupInvitation =
      authState.inviteId && authState.inviteReservationId
        ? { inviteId: authState.inviteId, inviteReservationId: authState.inviteReservationId }
        : null;
    const invitation = signupInvitation
      ? await externalSignupInvitationRequirement(c.env, {
          tenantId: authState.tenantId,
          inviteId: signupInvitation.inviteId,
        })
      : null;
    // A tenant in lite mode creates an account only for a sign-in begun at a lite start.
    const accountCreationAllowed = await externalSignInMayCreateAccount(
      c.env,
      authState.tenantId,
      authState.flowId,
      authState.attemptInteractionId
    );
    // The sign-up policy an account made here is held to (the registration Flow the start named,
    // else the tenant's own), read only where an account would be made. A link (an account already
    // signed in) makes none.
    const attemptInteractionId = authState.attemptInteractionId;
    const loadSignUpPolicy = authState.userId
      ? undefined
      : () => loadExternalSignUpPolicy(c.env, authState.tenantId, attemptInteractionId);
    const result = await handleIdentity(c.env, {
      provider,
      userInfo,
      tokens,
      mappedCustomClaims: inbound?.customClaims,
      upstreamClaims: inbound ? upstreamClaims : undefined,
      linkingUserId: authState.userId,
      tenantId: authState.tenantId,
      ...(invitation ? { invitation } : {}),
      ...(accountCreationAllowed ? {} : { accountCreationAllowed: false }),
      ...(loadSignUpPolicy ? { loadSignUpPolicy } : {}),
      // A re-authentication has its own switch (checked at the start).
      ...(authState.reauthRequestedAt === undefined ? {} : { reauthentication: true }),
    });
    // Created here (now or once provisioning finishes): the use goes to that account.
    if (result.isNewUser) unsettledInvitation = null;
    if (typeof result.userId === 'string' && result.userId) attemptUserId = result.userId;

    if (result.status === 'pending') {
      return await beginExternalIdpProvisioningContinuation(c, {
        authState,
        providerId: provider.id,
        userInfo,
        upstreamIdToken: tokens.id_token,
        upstreamAcr,
        result,
      });
    }
    return await completeExternalAuthentication(c, {
      authState,
      provider,
      userInfo,
      upstreamIdToken: tokens.id_token,
      upstreamAcr,
      reauthProvenAt,
      result,
    });
  } catch (error) {
    log.error('Callback error', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorCode:
        error instanceof ExternalIdPError
          ? error.code
          : fapi2Flow
            ? classifyFapi2CallbackError(error) || ExternalIdPErrorCode.CALLBACK_FAILED
            : error instanceof Error
              ? classifyExternalCallbackFailure(error)
              : ExternalIdPErrorCode.CALLBACK_FAILED,
    });

    if (diagnosticLogger && fapi2Flow) {
      const validationError = classifyFapi2CallbackError(error);
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logTokenValidation({
          diagnosticSessionId,
          flowId: diagnosticFlowId,
          step: `fapi2-${fapi2Stage}-validation`,
          tokenType: fapi2Stage.replaceAll('-', '_'),
          result: 'fail',
          errorMessage: validationError,
          details: { validation_error: validationError },
        })
      );
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logAuthDecision({
          diagnosticSessionId,
          flowId: diagnosticFlowId,
          decision: 'deny',
          reason: 'fapi2_callback_rejected',
          flow: 'fapi2',
          context: {
            validation_stage: fapi2Stage,
            validation_error: validationError,
          },
        })
      );
    }

    if (diagnosticLogger && !fapi2Flow) {
      const validationError =
        error instanceof ExternalIdPError
          ? error.code
          : error instanceof Error
            ? classifyExternalCallbackFailure(error)
            : ExternalIdPErrorCode.CALLBACK_FAILED;
      await recordCallbackDiagnostic(log, () =>
        diagnosticLogger?.logAuthDecision({
          diagnosticSessionId,
          flowId: diagnosticFlowId,
          decision: 'deny',
          reason: 'external_idp_callback_rejected',
          flow: 'external_idp',
          context: {
            validation_stage: 'callback',
            validation_error: validationError,
          },
        })
      );
    }

    recordFailure(undefined, externalSignInAttemptReason(error));

    // Determine error code for event
    let errorCode: string = ExternalIdPErrorCode.CALLBACK_FAILED;
    if (error instanceof ExternalIdPError) {
      errorCode = error.code;
    } else if (error instanceof Error && error.message.includes('acr')) {
      errorCode = ExternalIdPErrorCode.ACR_VALUES_NOT_SATISFIED;
    }
    if (c.env.ENABLE_CONFORMANCE_MODE === 'true') {
      c.header('X-Authrim-Diagnostic-Callback-Error', errorCode);
      c.header(
        'X-Authrim-Diagnostic-Callback-Error-Name',
        error instanceof Error ? error.name : 'UnknownError'
      );
    }

    // Publish authentication failure event (non-blocking)
    // SECURITY: Use validated provider.id, fallback to 'invalid_provider' to prevent log injection
    publishEvent(c, {
      type: AUTH_EVENTS.EXTERNAL_IDP_FAILED,
      tenantId,
      data: {
        method: 'external_idp',
        clientId: provider?.id || 'invalid_provider',
        errorCode,
      } satisfies AuthEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish auth.external_idp.failed', {}, err as Error);
    });

    if (link) {
      return redirectToLinkResult(c, link.tenantId, {
        linked: false,
        reason:
          error instanceof ExternalIdPError &&
          error.code === ExternalIdPErrorCode.ACCOUNT_ALREADY_LINKED
            ? 'already_linked'
            : error instanceof ExternalIdPError &&
                error.code === ExternalIdPErrorCode.EMAIL_NOT_VERIFIED
              ? 'email_not_verified'
              : 'failed',
      });
    }

    // Handle specific ExternalIdPError with appropriate error codes
    // SECURITY: Do not expose internal error details in redirect URL
    if (error instanceof ExternalIdPError) {
      return redirectWithError(c, error.code, 'Authentication failed. Please try again.');
    }

    // Handle generic errors
    if (error instanceof Error) {
      // Check for specific OIDC validation errors
      if (error.message.includes('acr')) {
        // ACR validation failed - the authentication level doesn't meet requirements
        return redirectWithError(
          c,
          ExternalIdPErrorCode.ACR_VALUES_NOT_SATISFIED,
          'The authentication level does not meet the required security level. Please try again with a stronger authentication method.'
        );
      }

      log.error('Unexpected error in callback', {});
      return redirectWithError(
        c,
        ExternalIdPErrorCode.CALLBACK_FAILED,
        'An error occurred during authentication. Please try again.'
      );
    }

    return redirectWithError(
      c,
      ExternalIdPErrorCode.CALLBACK_FAILED,
      'Authentication failed. Please try again.'
    );
  } finally {
    if (unsettledInvitation) {
      await releaseExternalSignupInvitation(c.env, log, unsettledInvitation);
    }
    if (diagnosticLogger) {
      await diagnosticLogger.cleanup().catch((cleanupError: unknown) => {
        log.warn('Failed to flush callback diagnostic logs', {
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
    }
  }
}

async function recordCallbackDiagnostic(
  log: ReturnType<ReturnType<typeof getLogger>['module']>,
  write: () => Promise<void> | undefined
): Promise<void> {
  try {
    await write();
  } catch (error) {
    log.warn('Failed to record callback diagnostic event', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function logCallbackRejection(
  log: ReturnType<ReturnType<typeof getLogger>['module']>,
  diagnosticLogger: Awaited<ReturnType<typeof createDiagnosticLoggerFromContext>>,
  options: {
    diagnosticSessionId?: string;
    flowId?: string;
    validationError: string;
    fapi2: boolean;
  }
): Promise<void> {
  if (!diagnosticLogger) return;
  if (options.fapi2) {
    await recordCallbackDiagnostic(log, () =>
      diagnosticLogger.logTokenValidation({
        diagnosticSessionId: options.diagnosticSessionId,
        flowId: options.flowId,
        step: 'fapi2-authorization-response-validation',
        tokenType: 'authorization_response',
        result: 'fail',
        errorMessage: options.validationError,
        details: { validation_error: options.validationError },
      })
    );
  }
  await recordCallbackDiagnostic(log, () =>
    diagnosticLogger.logAuthDecision({
      diagnosticSessionId: options.diagnosticSessionId,
      flowId: options.flowId,
      decision: 'deny',
      reason: options.fapi2 ? 'fapi2_callback_rejected' : 'authorization_response_rejected',
      flow: options.fapi2 ? 'fapi2' : 'external_idp',
      context: {
        validation_stage: 'authorization-response',
        validation_error: options.validationError,
      },
    })
  );
}

export function classifyFapi2CallbackError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const exact = new Map<string, string>([
    ['Malformed JARM response', 'malformed_jarm'],
    ['Missing JARM authorization response', 'missing_jarm_response'],
    ['Unexpected JARM authorization response', 'unexpected_jarm_response'],
    ['FAPI2 authorization response issuer mismatch', 'issuer_mismatch'],
    ['Missing FAPI2 issuer parameter', 'missing_issuer'],
    ['JARM response audience must contain only the client_id', 'audience_mismatch'],
    ['JARM response state mismatch', 'state_mismatch'],
    ['JARM response missing iss', 'missing_issuer'],
    ['JARM response missing state', 'missing_state'],
    ['JARM response has invalid code', 'invalid_code'],
    ['JARM response has invalid error', 'invalid_error'],
    ['JARM response contains neither code nor error', 'missing_code_or_error'],
    ['Token response missing access_token', 'missing_access_token'],
    ['Token response token_type must be DPoP', 'invalid_token_type'],
    ['Token response has invalid expires_in', 'invalid_expires_in'],
  ]);
  const known = exact.get(message);
  if (known) return known;

  const joseError = error as { code?: unknown; claim?: unknown; reason?: unknown };
  const code = typeof joseError?.code === 'string' ? joseError.code : '';
  const claim = typeof joseError?.claim === 'string' ? joseError.claim : '';
  const reason = typeof joseError?.reason === 'string' ? joseError.reason : '';
  const missing = reason.toLowerCase().includes('missing');
  if (code === 'ERR_JOSE_ALG_NOT_ALLOWED') return 'unexpected_signing_algorithm';
  if (code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') return 'invalid_signature';
  if (code === 'ERR_JWKS_NO_MATCHING_KEY') return 'signing_key_not_found';
  if (code === 'ERR_JWS_INVALID' || code === 'ERR_JWT_INVALID') return 'malformed_jwt';
  if (code === 'ERR_JWT_EXPIRED') return 'expired_expiration';
  if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
    if (claim === 'iss') return missing ? 'missing_issuer' : 'issuer_mismatch';
    if (claim === 'aud') return missing ? 'missing_audience' : 'audience_mismatch';
    if (claim === 'exp') return missing ? 'missing_expiration' : 'invalid_expiration';
    if (claim === 'nonce') return missing ? 'missing_nonce' : 'nonce_mismatch';
    return missing ? 'missing_required_claim' : 'claim_validation_failed';
  }
  if (message.includes('nonce'))
    return message.includes('missing') ? 'missing_nonce' : 'nonce_mismatch';
  if (message.includes('audience')) return 'audience_mismatch';
  if (message.includes('issuer')) return 'issuer_mismatch';
  if (message.includes('signature')) return 'invalid_signature';
  return 'fapi2_validation_failed';
}

function classifyExternalCallbackFailure(error: Error): string {
  const message = error.message.toLowerCase();
  const patterns: Array<[RegExp, string]> = [
    [
      /account[_ -]?provision(?:er|ing)|external[_ -]?idp[_ -]?account[_ -]?provisioning/u,
      'account_provisioning',
    ],
    [/foreign[_ -]?key|constraint|referential/u, 'database_constraint'],
    [/database|d1|sqlite|sql/u, 'database_error'],
    [/userinfo/u, 'userinfo_processing'],
    [/token|authorization[_ -]?code/u, 'token_processing'],
    [/identity|linked[_ -]?identity/u, 'identity_processing'],
    [/email/u, 'email_processing'],
  ];
  return patterns.find(([pattern]) => pattern.test(message))?.[1] ?? 'callback_processing';
}

export function extractUnverifiedJarmState(responseJwt: string): string | undefined {
  try {
    const unverified = jose.decodeJwt(responseJwt);
    return typeof unverified.state === 'string' ? unverified.state : undefined;
  } catch {
    throw new Error('Malformed JARM response');
  }
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Redirect with error parameters
 * Uses UI config if available, falls back to issuer URL
 */
/** Back to the account page with a link's outcome. */
async function redirectToLinkResult(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  outcome: Parameters<typeof accountPageLinkResultUrl>[2]
): Promise<Response> {
  return c.newResponse(null, 302, {
    Location: await accountPageLinkResultUrl(c.env, tenantId, outcome),
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
}

/**
 * The lite callback page a request's errors go to: set once the request has the stored state of
 * a sign-in begun at a lite start (its return, which the start made: the lite `/callback` of its
 * transaction and grant).
 */
const LITE_ERROR_RETURNS = new WeakMap<Context, string>();
const SDK_ERROR_RETURNS = new WeakMap<Context, { uri: string; state: string }>();
function rememberSdkReturn(c: Context, authState: ExternalIdpAuthState): void {
  const state = clientStateOf(authState.state);
  if (state) SDK_ERROR_RETURNS.set(c, { uri: authState.redirectUri, state });
}

async function redirectWithError(
  c: Context<{ Bindings: Env }>,
  error: string,
  description?: string
): Promise<Response> {
  const liteReturn = LITE_ERROR_RETURNS.get(c);
  if (liteReturn) {
    const url = new URL(liteReturn);
    url.searchParams.set('error', error);
    return c.newResponse(null, 302, {
      Location: url.toString(),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
  }
  const sdkReturn = SDK_ERROR_RETURNS.get(c);
  if (sdkReturn) {
    const url = new URL(sdkReturn.uri);
    url.searchParams.set('error', error);
    url.searchParams.set('state', sdkReturn.state);
    if (description) url.searchParams.set('error_description', description);
    return c.newResponse(null, 302, {
      Location: url.toString(),
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
  }
  const tenantId = getTenantIdFromContext(c);
  const uiConfig = await getUIConfig(c.env, tenantId);

  let baseUrl: string;
  if (uiConfig?.baseUrl) {
    baseUrl = uiConfig.baseUrl;
  } else {
    // Fallback to issuer URL
    baseUrl = buildIssuerUrl(c.env, tenantId);
  }

  const loginPath = uiConfig?.paths?.login || '/login';
  const redirectUrl = new URL(loginPath, baseUrl);
  redirectUrl.searchParams.set('error', error);
  if (description) {
    redirectUrl.searchParams.set('error_description', description);
  }
  // Add tenant_hint for UI branding (UX only)
  if (tenantId && tenantId !== getDefaultTenantId(c.env)) {
    redirectUrl.searchParams.set('tenant_hint', tenantId);
  }

  return c.newResponse(null, 302, {
    Location: redirectUrl.toString(),
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
}

interface ExternalProviderSessionRecord {
  userId: string;
  tenantId: string;
  sessionId: string;
  providerId: string;
  providerSub: string;
  providerSid?: string;
  expiresAt: number;
}

/**
 * Record the external-provider reverse lookup in a claim-digest-scoped DO.
 */
async function recordExternalProviderSession(
  env: Env,
  options: ExternalProviderSessionRecord
): Promise<void> {
  // Only upstream logout reads the index, and a runtime that revokes sessions through a port
  // keeps none.
  if (env.AUTH_RUNTIME_PORTS?.sessionRevocation) return;
  try {
    await registerExternalProviderSession(env, {
      tenantId: options.tenantId,
      providerId: options.providerId,
      providerSub: options.providerSub,
      providerSid: options.providerSid,
      sessionId: options.sessionId,
      userId: options.userId,
      expiresAtMs: options.expiresAt,
    });
  } catch {
    createLogger().module('CALLBACK').warn('Failed to record external-provider session index');
  }
}

/**
 * Decrypt client secret
 * Requires RP_TOKEN_ENCRYPTION_KEY to be configured
 */
async function decryptClientSecret(env: Env, encrypted: string): Promise<string> {
  const encryptionKey = getEncryptionKeyOrUndefined(env);

  if (!encryptionKey) {
    throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
  }

  return decrypt(encrypted, encryptionKey);
}

/**
 * Normalize userinfo using provider's attributeMapping
 *
 * This is critical for OAuth2 providers that don't follow OIDC conventions:
 * - GitHub uses "id" (number) instead of "sub" (string)
 * - Twitter uses "data.id" (nested)
 * - Facebook uses "id" instead of "sub"
 *
 * The attributeMapping allows mapping provider-specific claims to standard OIDC claims.
 *
 * Example attributeMapping for GitHub:
 * {
 *   "sub": "id",
 *   "name": "name",
 *   "email": "email",
 *   "picture": "avatar_url"
 * }
 *
 * @param userInfo - Raw userinfo from provider
 * @param attributeMapping - Mapping from OIDC claim names to provider claim names
 * @returns Normalized userinfo with standard claim names
 */
function normalizeUserInfo(userInfo: UserInfo, attributeMapping: Record<string, string>): UserInfo {
  // If no mapping provided, return as-is (assume OIDC-compliant provider)
  if (!attributeMapping || Object.keys(attributeMapping).length === 0) {
    return userInfo;
  }

  const normalized: UserInfo = { ...userInfo };

  // Apply attribute mapping
  for (const [targetClaim, sourcePath] of Object.entries(attributeMapping)) {
    const value = getNestedValue(userInfo, sourcePath);
    if (value !== undefined) {
      // Convert numbers to strings for sub (required for OIDC compatibility)
      if (targetClaim === 'sub' && typeof value === 'number' && Number.isSafeInteger(value)) {
        (normalized as Record<string, unknown>)[targetClaim] = String(value);
      } else {
        (normalized as Record<string, unknown>)[targetClaim] = value;
      }
    }
  }

  return normalized;
}

/**
 * Get a nested value from an object using dot notation
 * e.g., getNestedValue(obj, "data.user.id") returns obj.data.user.id
 */
function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;

  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}

// =============================================================================
// URL Host Checking Helper
// =============================================================================

/**
 * Safely check if a URL's host matches expected hosts
 * This prevents URL substring attacks like "evil.com/api.github.com"
 *
 * @param url - The URL string to check
 * @param allowedHosts - Array of allowed hostnames (exact match or subdomain)
 * @returns true if the URL's host matches one of the allowed hosts
 */
function urlHostMatches(url: string | undefined, allowedHosts: string[]): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return allowedHosts.some((allowed) => {
      const normalizedAllowed = allowed.toLowerCase();
      // Exact match or subdomain match (e.g., "api.github.com" matches "github.com")
      return host === normalizedAllowed || host.endsWith('.' + normalizedAllowed);
    });
  } catch {
    return false;
  }
}

// =============================================================================
// GitHub-specific helpers
// =============================================================================

/**
 * Check if a provider is GitHub (by checking endpoints or name)
 */
function isGitHubProvider(provider: UpstreamProvider): boolean {
  // Check by userinfo endpoint - must be github.com domain
  if (urlHostMatches(provider.userinfoEndpoint, ['api.github.com', 'github.com'])) {
    return true;
  }
  // Check by authorization endpoint - must be github.com domain
  if (urlHostMatches(provider.authorizationEndpoint, ['github.com'])) {
    return true;
  }
  // Check by name (case insensitive)
  if (provider.name.toLowerCase().includes('github')) {
    return true;
  }
  return false;
}

/**
 * Fetch primary verified email from GitHub /user/emails API
 *
 * GitHub's /user endpoint may not return email if:
 * - User has set their email to private
 * - User has no public email
 *
 * The /user/emails endpoint returns all user emails with verification status.
 * Requires `user:email` scope.
 *
 * @param accessToken - GitHub access token
 * @param allowUnverified - Whether to accept unverified emails (not recommended)
 * @param http - How the request reaches the provider
 * @returns Primary email info or null if not found
 */
async function fetchGitHubPrimaryEmail(
  accessToken: string,
  allowUnverified: boolean = false,
  http?: ProviderHttp
): Promise<{ email: string; verified: boolean } | null> {
  try {
    const emails = await safeFetchJson<GitHubEmail[]>(GITHUB_USER_EMAILS_ENDPOINT, {
      ...http,
      timeoutMs: 5000,
      maxResponseSize: 64 * 1024,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });

    // Find primary email
    const primaryEmail = emails.find((e) => e.primary);

    if (!primaryEmail) {
      const log = createLogger().module('CALLBACK');
      log.warn('GitHub: No primary email found');
      return null;
    }

    // Check if email is verified (security requirement)
    if (!primaryEmail.verified && !allowUnverified) {
      const log = createLogger().module('CALLBACK');
      log.warn('GitHub: Primary email is not verified');
      return null;
    }

    return {
      email: primaryEmail.email,
      verified: primaryEmail.verified,
    };
  } catch (error) {
    const log = createLogger().module('CALLBACK');
    log.error('Failed to fetch GitHub emails', {}, error as Error);
    return null;
  }
}

// =============================================================================
// Facebook-specific helpers
// =============================================================================

/**
 * Check if a provider is Facebook
 */
function isFacebookProvider(provider: UpstreamProvider): boolean {
  // Check by authorization endpoint - must be facebook.com domain
  if (urlHostMatches(provider.authorizationEndpoint, ['facebook.com', 'www.facebook.com'])) {
    return true;
  }
  // Check by token endpoint - must be graph.facebook.com domain
  if (urlHostMatches(provider.tokenEndpoint, ['graph.facebook.com'])) {
    return true;
  }
  // Check by name (case insensitive)
  if (provider.name.toLowerCase().includes('facebook')) {
    return true;
  }
  return false;
}

/**
 * Fetch user info from Facebook Graph API with app_secret_proof
 *
 * @param accessToken - Facebook access token
 * @param appSecret - Facebook app secret (for app_secret_proof)
 * @param quirks - Facebook provider quirks
 * @param http - How the request reaches the provider
 * @returns User info or null if failed
 */
async function fetchFacebookUserInfo(
  accessToken: string,
  appSecret: string,
  quirks: FacebookProviderQuirks,
  http?: ProviderHttp
): Promise<Record<string, unknown> | null> {
  try {
    const apiVersion = quirks.apiVersion || 'v20.0';
    const fields = quirks.fields?.join(',') || 'id,name,email,picture.type(large)';

    const url = new URL(`https://graph.facebook.com/${apiVersion}/me`);
    url.searchParams.set('fields', fields);
    url.searchParams.set('access_token', accessToken);

    // The caller re-fetches only for a provider that asks for the app secret proof.
    url.searchParams.set('appsecret_proof', await generateAppSecretProof(accessToken, appSecret));

    const data = await safeFetchJson<Record<string, unknown>>(url.toString(), {
      ...http,
      timeoutMs: 5000,
      maxResponseSize: 64 * 1024,
    });
    return data;
  } catch (error) {
    const log = createLogger().module('CALLBACK');
    log.error('Failed to fetch Facebook user info', {}, error as Error);
    return null;
  }
}

// =============================================================================
// Twitter-specific helpers
// =============================================================================

/**
 * Check if a provider is Twitter/X
 */
function isTwitterProvider(provider: UpstreamProvider): boolean {
  // Check by authorization endpoint - must be twitter.com or x.com domain
  if (urlHostMatches(provider.authorizationEndpoint, ['twitter.com', 'x.com'])) {
    return true;
  }
  // Check by token endpoint - must be api.twitter.com or api.x.com domain
  if (urlHostMatches(provider.tokenEndpoint, ['api.twitter.com', 'api.x.com'])) {
    return true;
  }
  // Check by name (case insensitive)
  const name = provider.name.toLowerCase();
  if (name.includes('twitter') || name === 'x') {
    return true;
  }
  return false;
}

/**
 * Fetch user info from Twitter API v2 with user.fields
 *
 * @param accessToken - Twitter access token
 * @param userFields - The `user.fields` the provider is configured to ask for
 * @param expansions - The `expansions` to ask for, if any
 * @param http - How the request reaches the provider
 * @returns User info or null if failed
 */
async function fetchTwitterUserInfo(
  accessToken: string,
  userFields: string,
  expansions?: string,
  http?: ProviderHttp
): Promise<Record<string, unknown> | null> {
  try {
    const url = new URL('https://api.twitter.com/2/users/me');
    url.searchParams.set('user.fields', userFields);
    if (expansions) {
      url.searchParams.set('expansions', expansions);
    }

    const data = await safeFetchJson<Record<string, unknown>>(url.toString(), {
      ...http,
      timeoutMs: 5000,
      maxResponseSize: 64 * 1024,
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    return data;
  } catch (error) {
    const log = createLogger().module('CALLBACK');
    log.error('Failed to fetch Twitter user info', {}, error as Error);
    return null;
  }
}
