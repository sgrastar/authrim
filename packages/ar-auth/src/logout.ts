/**
 * Logout Functionality
 *
 * Implements OpenID Connect logout mechanisms:
 * - Front-channel logout (GET /logout) with Backchannel Logout notification
 * - Back-channel logout (POST /logout/backchannel) - RFC 8725
 *
 * Front-channel: Browser-initiated logout with redirect
 * Back-channel: Server-to-server logout notification
 *
 * Phase A-6: Added Backchannel Logout sender integration
 * - Sends logout notifications to all RPs that have tokens for the session
 * - Uses waitUntil() for non-blocking sends
 * - Configurable via the Settings API (session.* logout settings)
 *
 * @see https://openid.net/specs/openid-connect-rpinitiated-1_0.html
 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html
 */

import { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { Env, Session } from '@authrim/ar-lib-core';
import {
  timingSafeEqual,
  verifyClientSecretHash,
  validateIdTokenHint,
  getIssuedIDTokenKeys,
  importIssuedTokenKey,
  validatePostLogoutRedirectUri,
  validateLogoutParameters,
  getSessionStoreBySessionId,
  revokeGuestResumeForSession,
  GUEST_RESUME_COOKIE,
  recordHybridUserSessionRevocationEpoch,
  isShardedSessionId,
  createAuthContextFromHono,
  getTenantIdFromContext,
  resolveLogoutTargetsFromSessionClientStore,
  resolveSessionIdFromOidcSidStore,
  resolveLegacyLogoutTargetsFromOidcSidStore,
  resolveLogoutIssuerWithRetry,
  reportLogoutNotSent,
  reportIncompleteLogouts,
  reportLogoutTargetsUnavailable,
  type LogoutIncomplete,
  purgeEndedSessionsFromSessionClientStore,
  sendBackchannelLogoutFanout,
  sendLogoutWebhookFanout,
  resolveLogoutConfig,
  resolveLogoutWebhookConfig,
  DEFAULT_LOGOUT_CONFIG,
  DEFAULT_LOGOUT_WEBHOOK_CONFIG,
  buildFrontchannelLogoutIframes,
  generateFrontchannelLogoutHtml,
  BROWSER_STATE_COOKIE_NAME,
  // Native SSO device_secret revocation
  isNativeSSOEnabled,
  DEFAULT_DEVICE_SECRET_LOGOUT_SCOPE,
  normalizeDeviceSecretLogoutScope,
  type RevokeDeviceSecretsForLogoutScopeResult,
  // Event System
  publishEvent,
  USER_EVENTS,
  SESSION_EVENTS,
  type SessionEventData,
  type UserEventData,
  // Logging
  getLogger,
  createLogger,
  // Audit Log
  createAuditLog,
  // Cookie Configuration
  getSessionCookieSameSite,
  getBrowserStateCookieSameSite,
  resolvePresentedTokenAccount,
  tokenSubjectAccountSource,
  surfaceRefusal,
  RuntimePortUnavailableError,
  getUIConfig,
  buildUIUrl,
  type UIConfig,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import {
  mergeDeviceSecretLogoutResults,
  revokeSessionDeviceSecrets,
} from './logout-device-secrets';
import type {
  LogoutConfig,
  LogoutWebhookConfig,
  SessionClientWithWebhook,
  SessionClientWithDetails,
} from '@authrim/ar-lib-core';
import { importJWK, jwtVerify } from 'jose';
import type { JSONWebKeySet, CryptoKey, JWTPayload } from 'jose';

/**
 * OIDC Back-Channel Logout Token events claim structure
 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken
 */
interface BackchannelLogoutEvents {
  'http://schemas.openid.net/event/backchannel-logout': Record<string, never>;
}

const LOGOUT_CONFIRMATION_COOKIE_NAME = 'authrim_logout_confirmation';
const LOGOUT_CONFIRMATION_TTL_SECONDS = 300;

/**
 * The answer to a logout that could not revoke a session's credentials or confirm session
 * invalidation: cookies are kept so the caller can retry. Null for any other error.
 */
function signOutUnavailableResponse(
  c: Context<{ Bindings: Env }>,
  error: unknown
): Response | null {
  if (!(error instanceof Error)) return null;
  if (error.message === 'guest_resume_revocation_failed') {
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Guest sign-out could not be completed',
      },
      503
    );
  }
  if (
    error.message === 'device_secret_revocation_failed' ||
    error.message === 'session_invalidation_failed'
  ) {
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'Sign-out could not be completed' },
      503
    );
  }
  return null;
}

/**
 * The answer to a logout whose session store could not tell which session a hint names or which
 * apps a session has been signed in to, on a runtime with ports: nothing has been ended and the
 * cookies are kept, so the same logout can be sent again.
 */
function logoutStoreUnavailableResponse(c: Context<{ Bindings: Env }>, code: string): Response {
  return c.json({ error: 'temporarily_unavailable', error_description: code }, 503, {
    'Cache-Control': 'no-store',
  });
}

/** The refusal code of a store failure: the missing port's name, else `fallback`. */
function storeFailureCode(error: unknown, fallback: string): string {
  return error instanceof RuntimePortUnavailableError ? error.code : fallback;
}

/**
 * The login UI of a runtime with ports, where the pages after a logout are served (its signed-out
 * and error pages); null elsewhere, or when it is not configured or cannot be read. Such a runtime
 * may serve the login UI on a host of its own, where the issuer's `/logged-out` would not reach it.
 */
async function portRuntimeLoginUi(env: Env, tenantId: string): Promise<UIConfig | null> {
  if (!env.AUTH_RUNTIME_PORTS) return null;
  try {
    return await getUIConfig(env, tenantId);
  } catch {
    return null;
  }
}

function escapeLogoutHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The page a confirmed logout answers with: it moves on to `redirectUrl` at once (a meta refresh,
 * which needs no script), with a link for a browser that does not follow it. The refresh takes
 * the rest of its content as the URL, so the escaped URL needs no quoting.
 */
export function renderLogoutContinuationPage(redirectUrl: string): string {
  const url = escapeLogoutHtml(redirectUrl);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="0;url=${url}"><title>Signed out</title></head>
<body>
  <main>
    <h1>Signed out</h1>
    <p><a href="${url}">Continue</a></p>
  </main>
</body>
</html>`;
}

function renderLogoutConfirmationForm(
  confirmationToken: string,
  params: {
    idTokenHint?: string;
    postLogoutRedirectUri?: string;
    state?: string;
    logoutScope?: string;
  }
): string {
  const hidden = (name: string, value: string | undefined) =>
    value ? `<input type="hidden" name="${name}" value="${escapeLogoutHtml(value)}">` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Confirm logout</title></head>
<body>
  <main>
    <h1>Confirm logout</h1>
    <p>Continue to sign out of this browser session.</p>
    <form method="post" action="/logout">
      <input type="hidden" name="confirmation_token" value="${escapeLogoutHtml(confirmationToken)}">
      ${hidden('id_token_hint', params.idTokenHint)}
      ${hidden('post_logout_redirect_uri', params.postLogoutRedirectUri)}
      ${hidden('state', params.state)}
      ${hidden('logout_scope', params.logoutScope)}
      <button type="submit">Log out</button>
    </form>
  </main>
</body>
</html>`;
}

/**
 * Extended JWT Payload for Logout Token with events claim
 */
interface LogoutTokenPayload extends JWTPayload {
  events?: BackchannelLogoutEvents;
}

// ===== Module-level Logger for Helper Functions =====
const moduleLogger = createLogger().module('LOGOUT');

/**
 * The tenant's back-channel, front-channel and session management settings (`session.*`, as the
 * Settings API resolves them). When they cannot be read, the code defaults apply.
 */
async function getLogoutConfig(env: Env, tenantId: string): Promise<LogoutConfig> {
  try {
    return await resolveLogoutConfig(env, tenantId);
  } catch (error) {
    moduleLogger.warn('Logout settings could not be read', {
      error: error instanceof Error ? error.message : String(error),
    });
    return DEFAULT_LOGOUT_CONFIG;
  }
}

/**
 * The tenant's logout webhook settings; null when they cannot be read (not the same as off: the
 * apps with a webhook are then not told, and that is recorded).
 */
async function getLogoutWebhookConfig(
  env: Env,
  tenantId: string
): Promise<LogoutWebhookConfig | null> {
  try {
    return await resolveLogoutWebhookConfig(env, tenantId);
  } catch (error) {
    moduleLogger.warn('Logout webhook settings could not be read', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Front-channel Logout
 * GET/POST /logout
 *
 * GET renders a CSRF-protected confirmation form. POST validates the double-submit confirmation
 * token, invalidates the user's session, and redirects to the post-logout URI.
 *
 * Per OIDC RP-Initiated Logout 1.0:
 * - Ambient browser credentials on a cross-site GET are not sufficient to invalidate a session
 * - A confirmed POST invalidates the session (if it exists)
 * - Redirect to post_logout_redirect_uri only if validation passes
 * - Otherwise redirect to default /logged-out page
 *
 * Query Parameters:
 * - id_token_hint: ID token issued to the RP
 * - post_logout_redirect_uri: Where to redirect after logout
 * - state: Opaque value to maintain state
 */
export async function frontChannelLogoutHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('LOGOUT');
  const issuer = getRequestIssuer(c);
  try {
    const browserSessionId = getCookie(c, 'authrim_session');
    let idTokenHint: string | undefined;
    let postLogoutRedirectUri: string | undefined;
    let state: string | undefined;
    let requestedLogoutScope: string | undefined;

    // With nothing to end, the browser goes straight to the signed-out page: the login UI's own on a
    // runtime with ports (see portRuntimeLoginUi), else the issuer's.
    const loggedOutRedirect = async () => {
      const loginUi = await portRuntimeLoginUi(c.env, getTenantIdFromContext(c));
      return c.redirect(loginUi ? buildUIUrl(loginUi, 'loggedOut') : `${issuer}/logged-out`, 302);
    };

    const showLogoutConfirmation = () => {
      const confirmationToken = crypto.randomUUID();
      setCookie(c, LOGOUT_CONFIRMATION_COOKIE_NAME, confirmationToken, {
        path: '/logout',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        maxAge: LOGOUT_CONFIRMATION_TTL_SECONDS,
      });
      return c.body(
        renderLogoutConfirmationForm(confirmationToken, {
          idTokenHint,
          postLogoutRedirectUri,
          state,
          logoutScope: requestedLogoutScope,
        }),
        200,
        {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; form-action 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
        }
      );
    };

    if (c.req.method === 'POST') {
      const body = await c.req.parseBody();
      const bodyString = (name: string) =>
        typeof body[name] === 'string' ? body[name] : undefined;
      const confirmationToken = bodyString('confirmation_token');
      idTokenHint = bodyString('id_token_hint');
      postLogoutRedirectUri = bodyString('post_logout_redirect_uri');
      state = bodyString('state');
      requestedLogoutScope = bodyString('logout_scope');

      // OIDC RP-Initiated Logout also permits POST. A direct RP POST starts the
      // same confirmation interaction; only the follow-up POST carrying the
      // double-submit token may mutate ambient browser session state.
      if (!confirmationToken) {
        if (!browserSessionId && !idTokenHint) {
          return loggedOutRedirect();
        }
        return showLogoutConfirmation();
      }

      const confirmationCookie = getCookie(c, LOGOUT_CONFIRMATION_COOKIE_NAME);
      if (!confirmationCookie || !timingSafeEqual(confirmationToken, confirmationCookie)) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Logout confirmation is missing or expired',
          },
          400
        );
      }
    } else {
      idTokenHint = c.req.query('id_token_hint');
      postLogoutRedirectUri = c.req.query('post_logout_redirect_uri');
      state = c.req.query('state');
      requestedLogoutScope = c.req.query('logout_scope');

      if (!browserSessionId && !idTokenHint) {
        return loggedOutRedirect();
      }

      return showLogoutConfirmation();
    }

    const logoutScope = normalizeDeviceSecretLogoutScope(requestedLogoutScope);

    let userId: string | undefined;
    let clientId: string | undefined;
    let sid: string | undefined;

    // The key that signed the id_token_hint: any algorithm Authrim signs ID tokens with, the key
    // its kid names in the tenant's OIDC JWKS.
    const getPublicKey = async (): Promise<CryptoKey> => {
      if (!idTokenHint) throw new Error('Key verification failed');
      const keys = await getIssuedIDTokenKeys(c.env, getTenantIdFromContext(c));
      return (await importIssuedTokenKey(keys, idTokenHint)).key;
    };

    // ========================================
    // Step 1: Validate id_token_hint for session identification
    // ========================================
    // We validate the signature BEFORE using sid for session deletion
    // to prevent attackers from crafting fake tokens to log out other users
    let idTokenValid = false;
    if (idTokenHint) {
      const idTokenResult = await validateIdTokenHint(idTokenHint, getPublicKey, issuer, {
        required: false,
        allowExpired: true, // Allow expired tokens for logout
      });

      if (idTokenResult.valid) {
        // The user the hint names, for the account-wide parts of the logout (a global device
        // revocation, say): its sealed account reference when an identity mapping chose its sub,
        // else its sub when it shows that is the user's id. A hint that shows neither (its sub may
        // be a mapped identifier equal to another user's id) names no one; the logout still ends
        // the sessions it can find.
        const hintAccount = await resolvePresentedTokenAccount(
          c.env,
          getTenantIdFromContext(c),
          idTokenResult.payload ?? {}
        );
        if (hintAccount.ok) {
          userId = hintAccount.userId;
        } else {
          log.warn('id_token_hint does not name an account', { reason: hintAccount.reason });
        }
        clientId = idTokenResult.clientId;
        sid = idTokenResult.sid;
        idTokenValid = true;
      } else {
        log.warn('id_token_hint validation failed', { error: idTokenResult.error });
      }
    }

    // ========================================
    // Step 2: Invalidate sessions and prepare backchannel logout
    // ========================================
    // Per OIDC spec, when user visits logout endpoint, they intend to log out.
    // We delete sessions from:
    // 1. Cookie (always - this is the browser's session)
    // 2. sid from validated id_token_hint (if valid - for server-to-server logout)
    const sessionId = browserSessionId;
    const deletedSessions: string[] = [];

    // Get context for repository access
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    let deviceSecretLogoutResult: RevokeDeviceSecretsForLogoutScopeResult | undefined;

    // Collect all data needed for logout **before** deleting the session.
    // Session deletion cascades to session_clients via FK, so we need the client
    // lists upfront to send backchannel/frontchannel/webhook notifications.
    type SessionNotificationTarget = {
      sessionId: string;
      userId: string;
      backchannelClients: SessionClientWithDetails[];
      frontchannelClients: SessionClientWithDetails[];
      webhookClients: SessionClientWithWebhook[];
    };
    const sessionsToNotify: SessionNotificationTarget[] = [];
    // Sessions whose clients could not be read: they are not told, and their records are kept.
    const targetReadFailed = new Set<string>();
    // A runtime with ports: the sessions whose apps were read before any session was ended.
    const portRuntime = Boolean(c.env.AUTH_RUNTIME_PORTS);
    const prefetchedTargets = new Set<string>();

    const collectSessionData = async (sessId: string, fallbackUserId?: string) => {
      // Avoid duplicate work if the same session is encountered twice
      if (prefetchedTargets.has(sessId) || sessionsToNotify.some((s) => s.sessionId === sessId)) {
        return;
      }

      try {
        // Try to get user_id from D1 session (may not exist since sessions are in Durable Objects)
        const effectiveUserId = fallbackUserId || '';

        const storeTargets = await resolveLogoutTargetsFromSessionClientStore(
          c.env,
          tenantId,
          sessId,
          authCtx.repositories.sessionClient,
          issuer
        ).catch((error) => {
          log.warn('Failed to load logout clients from SessionClientStore', {
            sessionId: sessId,
            error: (error as Error).message,
            action: 'Logout',
          });
          targetReadFailed.add(sessId);
          return null;
        });
        const targetClients = storeTargets ?? {
          backchannelClients: [],
          frontchannelClients: [],
          webhookClients: [],
        };
        const { backchannelClients, frontchannelClients, webhookClients } = targetClients;

        // Only add if we have clients to notify
        if (
          backchannelClients.length > 0 ||
          frontchannelClients.length > 0 ||
          webhookClients.length > 0
        ) {
          log.info('Collected logout clients for session', {
            backchannelCount: backchannelClients.length,
            frontchannelCount: frontchannelClients.length,
            webhookCount: webhookClients.length,
            sessionId: sessId,
          });
          sessionsToNotify.push({
            sessionId: sessId,
            userId: effectiveUserId,
            backchannelClients,
            frontchannelClients,
            webhookClients,
          });
        } else {
          log.debug('No logout clients found for session', { sessionId: sessId });
        }
      } catch (error) {
        targetReadFailed.add(sessId);
        log.warn('Failed to load session data', {
          sessionId: sessId,
          error: (error as Error).message,
        });
      }
    };

    // Delete session from cookie if present (only sharded format)
    log.info('Processing logout', {
      cookieSession: sessionId?.substring(0, 30) || 'none',
      sid: sid?.substring(0, 30) || 'none',
      idTokenValid,
    });

    // Resolve the RP-specific OIDC sid to the internal OP session key. The two
    // identifiers deliberately occupy different namespaces.
    let hintedSessionId: string | null = null;
    if (portRuntime && idTokenValid && sid && !isShardedSessionId(sid)) {
      // With ports the alias is the only way from the hint to its session: when it cannot be read
      // the logout stops here, before anything is ended, rather than leaving that session signed
      // in while the browser is told it signed out. An alias not found is a session already gone.
      try {
        hintedSessionId = await resolveSessionIdFromOidcSidStore(c.env, tenantId, sid);
      } catch (error) {
        log.warn('Failed to resolve OIDC sid alias', {
          error: (error as Error).message,
          action: 'Logout',
        });
        return logoutStoreUnavailableResponse(
          c,
          storeFailureCode(error, 'oidc_sid_alias_unavailable')
        );
      }
    } else if (idTokenValid && sid) {
      hintedSessionId = isShardedSessionId(sid)
        ? sid // Compatibility for ID tokens issued before RP-specific sid derivation.
        : await resolveSessionIdFromOidcSidStore(c.env, tenantId, sid).catch((error) => {
            log.warn('Failed to resolve OIDC sid alias', {
              error: (error as Error).message,
              action: 'Logout',
            });
            return null;
          });
    }

    // Native SSO device secrets of a session the logout ends are revoked before the session ends:
    // the session names their user (and so, where accounts are routed, their database), and a
    // failure keeps the session, so that the logout can be retried instead of leaving the secrets
    // usable. The id_token_hint's client narrows only the session the hint is for.
    // A runtime whose declared surface does not mount Native SSO never issued a device secret:
    // there is nothing to revoke, and its setting is not read.
    const nativeSSOEnabled =
      surfaceRefusal(c.env, 'native_sso') === null && (await isNativeSSOEnabled(c.env));

    // With ports the apps of every session this logout may end are read first, and a failure to
    // read them stops the logout before anything is ended: their records must not be removed
    // without anyone knowing which apps the user had signed in to.
    if (portRuntime) {
      for (const target of [sessionId, hintedSessionId]) {
        if (!target || !isShardedSessionId(target) || prefetchedTargets.has(target)) continue;
        try {
          const targets = await resolveLogoutTargetsFromSessionClientStore(
            c.env,
            tenantId,
            target,
            authCtx.repositories.sessionClient,
            issuer
          );
          prefetchedTargets.add(target);
          const { backchannelClients, frontchannelClients, webhookClients } = targets ?? {
            backchannelClients: [],
            frontchannelClients: [],
            webhookClients: [],
          };
          if (
            backchannelClients.length > 0 ||
            frontchannelClients.length > 0 ||
            webhookClients.length > 0
          ) {
            sessionsToNotify.push({
              sessionId: target,
              userId: userId ?? '',
              backchannelClients,
              frontchannelClients,
              webhookClients,
            });
          }
        } catch (error) {
          log.warn('Failed to load logout clients', {
            error: (error as Error).message,
            action: 'Logout',
          });
          return logoutStoreUnavailableResponse(
            c,
            storeFailureCode(error, 'logout_targets_unavailable')
          );
        }
      }
    }

    const revokeEndingSessionDeviceSecrets = async (
      endingSessionId: string,
      session: Session | null
    ): Promise<void> => {
      // A session already gone has nothing of its own left to revoke: a hint alone (perhaps old)
      // must not widen a revocation to the user's newer devices.
      if (!nativeSSOEnabled || !session) return;
      const result = await revokeSessionDeviceSecrets(c, {
        tenantId,
        issuer,
        sessionId: endingSessionId,
        userId: session.userId || userId,
        clientId: endingSessionId === hintedSessionId ? clientId : undefined,
        scope: logoutScope,
        reason: 'logout',
        callerAuthMode: 'session',
      }).catch((error: unknown) => {
        log.error('Failed to revoke device secrets', {}, error as Error);
        throw new Error('device_secret_revocation_failed');
      });
      deviceSecretLogoutResult = mergeDeviceSecretLogoutResults(deviceSecretLogoutResult, result);
      if (result.revokedDeviceSecrets > 0 || result.revokedInstallations > 0) {
        log.info('Revoked device secrets', {
          revokedCount: result.revokedDeviceSecrets,
          revokedInstallations: result.revokedInstallations,
          logoutScope: result.scope,
          trustGroupId: result.trustGroupId,
          targetClientId: result.clientId,
          action: 'NativeSSO',
        });
      }
    };

    if (sessionId && isShardedSessionId(sessionId)) {
      try {
        // Collect session info before deletion (pass userId from id_token_hint as fallback)
        await collectSessionData(sessionId, userId);

        const { stub: sessionStore } = getSessionStoreBySessionId(c.env, sessionId, tenantId);
        const cookieSession = (await sessionStore.getSessionRpc(sessionId).catch(() => {
          throw new Error('guest_resume_revocation_failed');
        })) as Session | null;
        await revokeGuestResumeForSession(c, cookieSession);
        await revokeEndingSessionDeviceSecrets(sessionId, cookieSession);
        const deleted = await sessionStore
          .invalidateSessionRpc(sessionId)
          .catch((error: unknown) => {
            throw new Error('session_invalidation_failed', { cause: error });
          });

        if (deleted) {
          deletedSessions.push(sessionId);
          log.info('Cookie session deleted', { sessionId: sessionId.substring(0, 30) });
        } else {
          log.warn('Failed to delete cookie session', { sessionId });
        }
      } catch (error) {
        const unavailable = signOutUnavailableResponse(c, error);
        if (unavailable) return unavailable;
        log.warn('Failed to route to session store', {
          sessionId,
          error: (error as Error).message,
        });
      }
    }

    // Before the SID namespace migration, code-flow associations were stored in
    // a DO named directly from the RP-specific sid and did not retain the raw OP
    // session key. A validated hint can still recover the exact RP notification
    // target without treating that sid as an internal session identifier.
    if (idTokenValid && sid && clientId && !hintedSessionId) {
      const legacyTargets = await resolveLegacyLogoutTargetsFromOidcSidStore(
        c.env,
        tenantId,
        sid,
        clientId,
        authCtx.repositories.sessionClient
      ).catch((error) => {
        log.warn('Failed to load legacy OIDC sid logout target', {
          error: (error as Error).message,
          action: 'Logout',
        });
        return null;
      });
      if (legacyTargets) {
        const { backchannelClients, frontchannelClients, webhookClients } = legacyTargets;
        if (
          backchannelClients.length > 0 ||
          frontchannelClients.length > 0 ||
          webhookClients.length > 0
        ) {
          sessionsToNotify.push({
            sessionId: `legacy-oidc-sid:${sid}`,
            userId: userId ?? '',
            backchannelClients,
            frontchannelClients,
            webhookClients,
          });
        }
      }
    }

    // Also delete session by the resolved sid from id_token_hint (only if signature was verified)
    // This ensures logout works even when called without browser cookies
    // Security: We only trust sid from verified tokens to prevent DoS attacks
    if (
      idTokenValid &&
      hintedSessionId &&
      hintedSessionId !== sessionId &&
      !deletedSessions.includes(hintedSessionId) &&
      isShardedSessionId(hintedSessionId)
    ) {
      try {
        // Collect session info before deletion (pass userId from id_token_hint as fallback)
        if (!sessionsToNotify.some((s) => s.sessionId === hintedSessionId)) {
          log.info('Collecting session data for sid', { sid: sid?.substring(0, 30) });
          await collectSessionData(hintedSessionId, userId);
        }

        const { stub: sessionStore } = getSessionStoreBySessionId(c.env, hintedSessionId, tenantId);
        const hintedSession = (await sessionStore.getSessionRpc(hintedSessionId).catch(() => {
          throw new Error('guest_resume_revocation_failed');
        })) as Session | null;
        await revokeGuestResumeForSession(c, hintedSession);
        await revokeEndingSessionDeviceSecrets(hintedSessionId, hintedSession);
        const deleted = await sessionStore
          .invalidateSessionRpc(hintedSessionId)
          .catch((error: unknown) => {
            throw new Error('session_invalidation_failed', { cause: error });
          });

        if (deleted) {
          deletedSessions.push(hintedSessionId);
          log.info('Session from sid deleted', { sid: sid?.substring(0, 30) });
        } else {
          // Session might not exist or already deleted - this is OK
          log.debug('Session from id_token_hint not found or already deleted', { sid });
        }
      } catch (error) {
        const unavailable = signOutUnavailableResponse(c, error);
        if (unavailable) return unavailable;
        log.warn('Failed to route to session store for sid', {
          sid,
          error: (error as Error).message,
        });
      }
    }

    log.info('After processing logout', {
      deletedSessionsCount: deletedSessions.length,
      sessionsToNotifyCount: sessionsToNotify.length,
    });

    // ========================================
    // Step 2.4.1: Publish user.logout and session.user.destroyed events
    // ========================================
    // Publish events for each deleted session (non-blocking)
    for (const deletedSessionId of deletedSessions) {
      const sessionInfo = sessionsToNotify.find((s) => s.sessionId === deletedSessionId);
      const effectiveUserId = sessionInfo?.userId || userId || '';

      // Publish user.logout event
      publishEvent(c, {
        type: USER_EVENTS.LOGOUT,
        tenantId,
        data: {
          sessionId: deletedSessionId,
          userId: effectiveUserId,
          reason: 'logout',
        } satisfies UserEventData,
      }).catch((err) => {
        log.error('Failed to publish user.logout event', { action: 'Event' }, err as Error);
      });

      // Publish session.user.destroyed event
      publishEvent(c, {
        type: SESSION_EVENTS.USER_DESTROYED,
        tenantId,
        data: {
          sessionId: deletedSessionId,
          userId: effectiveUserId,
          reason: 'logout',
        } satisfies SessionEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish session.user.destroyed event',
          { action: 'Event' },
          err as Error
        );
      });

      // Write audit log for user logout (non-blocking)
      const ipAddress =
        c.req.header('CF-Connecting-IP') ||
        c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
        c.req.header('X-Real-IP') ||
        'unknown';
      const userAgent = c.req.header('User-Agent') || 'unknown';

      // Schedule audit log with waitUntil to ensure it completes after response
      const auditPromise = createAuditLog(c.env, {
        tenantId,
        userId: effectiveUserId,
        action: 'user.logout',
        resource: 'session',
        resourceId: deletedSessionId,
        ipAddress,
        userAgent,
        metadata: JSON.stringify({
          client_id: clientId,
          reason: 'frontchannel_logout',
          logout_scope: logoutScope,
          device_secret_revocation: deviceSecretLogoutResult
            ? {
                scope: deviceSecretLogoutResult.scope,
                revoked_device_secrets: deviceSecretLogoutResult.revokedDeviceSecrets,
                revoked_installations: deviceSecretLogoutResult.revokedInstallations,
                matched_installations: deviceSecretLogoutResult.matchedInstallations,
                caller_auth_mode: deviceSecretLogoutResult.callerAuthMode,
                target_client_id: deviceSecretLogoutResult.clientId,
                trust_group_id: deviceSecretLogoutResult.trustGroupId,
              }
            : undefined,
        }),
        severity: 'info',
      }).catch((err) => {
        log.error('Failed to create audit log for logout', { action: 'audit_log' }, err as Error);
      });
      c.executionCtx?.waitUntil(auditPromise);
    }

    // A runtime whose declared surface does not mount logout propagation sends no back-channel
    // logout token, front-channel page or logout webhook: each needs a call to the app that the
    // runtime cannot make. The sessions still end (a user is never kept signed in for it). Each app
    // registered for one of them that was therefore not told is recorded as an unsent notice is
    // (the failure list and the audit log) and counted in the log; the ended sessions' records are
    // then removed, as nothing later reads them.
    const propagationRefusal = surfaceRefusal(c.env, 'logout_propagation');
    if (propagationRefusal && c.executionCtx) {
      const unsent = sessionsToNotify.map((session) => ({
        ...session,
        // A front-channel app is not told either: recorded with the back-channel ones.
        backchannelClients: [...session.backchannelClients, ...session.frontchannelClients],
      }));
      const ended = [...deletedSessions];
      c.executionCtx.waitUntil(
        (async () => {
          try {
            const summary = await reportLogoutNotSent(c.env, {
              tenantId,
              trigger: 'user_logout',
              sessions: unsent,
              backchannelEnabled: true,
              webhookEnabled: true,
              reason: propagationRefusal,
              log,
            });
            if (summary.clients > 0) {
              log.warn('Logout propagation not sent', {
                code: propagationRefusal,
                metric: 'logout_propagation_not_sent',
                sessionCount: summary.sessions,
                clientCount: summary.clients,
              });
            }
          } catch (error) {
            log.error('Failed to record unsent logout propagation', {}, error as Error);
          }
          if (ended.length > 0) {
            await purgeEndedSessionsFromSessionClientStore(c.env, tenantId, ended);
          }
        })()
      );
    }

    // ========================================
    // Step 2.5: Send Backchannel Logout notifications (async)
    // ========================================
    // Use waitUntil() to send notifications without blocking the response
    // Get logout config for both backchannel and frontchannel
    const logoutConfig = propagationRefusal
      ? DEFAULT_LOGOUT_CONFIG
      : await getLogoutConfig(c.env, getTenantIdFromContext(c));

    // The logout tokens and webhooks carry the tenant's canonical issuer, not one made from the
    // host this request came in on. The lookup starts here (tried again a few times if it fails)
    // and the sending, after the response, waits for it. When it still fails there is no other
    // issuer to sign with: nothing is sent, and the apps not told are recorded (see below).
    const logoutIssuer =
      !propagationRefusal && deletedSessions.length > 0 && c.executionCtx
        ? resolveLogoutIssuerWithRetry(c.env, tenantId, { log })
        : null;

    // The notices below read nothing more from the SessionClientStore (the targets were collected
    // before the sessions ended); the ended sessions' records are removed once they have finished.
    const logoutFanouts: Promise<unknown>[] = [];
    // What the notices could not send before sending (no signing key, unreadable settings, ...).
    const incompleteNotices: LogoutIncomplete[] = [];
    const onIncomplete = (incomplete: LogoutIncomplete) => incompleteNotices.push(incomplete);
    // Read once for the webhook notice and for the report of what was not sent.
    const logoutWebhookConfig = logoutIssuer ? getLogoutWebhookConfig(c.env, tenantId) : null;

    if (logoutIssuer && c.executionCtx) {
      const backchannelFanout = (async () => {
        // The retry budget counts from when this work starts: loading keys uses it too.
        const startedAt = Date.now();
        const tokenIssuer = await logoutIssuer;
        if (!tokenIssuer) return;
        await sendBackchannelLogoutFanout(c.env, {
          tenantId,
          issuer: tokenIssuer,
          sessions: sessionsToNotify,
          config: logoutConfig.backchannel,
          startedAt,
          log,
          onIncomplete,
          // A final failure with on_failure 'error' (alert) is written to the audit log.
          onAlert: async (details) => {
            await createAuditLog(c.env, {
              tenantId,
              userId: details.userId,
              action: 'backchannel_logout.failed',
              resource: 'session',
              resourceId: details.sessionId,
              // Sent from the server after the response: no client request applies.
              ipAddress: '',
              userAgent: '',
              metadata: JSON.stringify({
                client_id: details.clientId,
                attempts: details.attempts,
              }),
              severity: 'warning',
            });
          },
        });
      })();
      logoutFanouts.push(backchannelFanout);
      c.executionCtx.waitUntil(backchannelFanout);
    }

    // ========================================
    // Step 2.6: Send Simple Logout Webhook notifications (async)
    // ========================================
    // Use waitUntil() to send webhook notifications without blocking the response
    // This is an Authrim extension for clients that don't support OIDC Back-Channel Logout
    if (logoutIssuer && c.executionCtx) {
      const webhookFanout = (async () => {
        const webhookConfig = await logoutWebhookConfig;
        const webhookIssuer = await logoutIssuer;
        if (!webhookIssuer) return;
        if (!webhookConfig) {
          // Not known whether the webhook is on: the apps with a webhook are not told.
          onIncomplete({
            kind: 'webhook',
            sessionIds: sessionsToNotify
              .filter((session) => session.webhookClients.length > 0)
              .map((session) => session.sessionId),
            reason: 'webhook_settings_unavailable',
          });
          return;
        }
        await sendLogoutWebhookFanout(c.env, {
          issuer: webhookIssuer,
          sessions: sessionsToNotify,
          config: webhookConfig,
          log,
          onIncomplete,
        });
      })();
      logoutFanouts.push(webhookFanout);
      c.executionCtx.waitUntil(webhookFanout);
    }

    // ========================================
    // Step 2.7: Remove the ended sessions from the SessionClientStore (async)
    // ========================================
    // Only after both notices have finished (with their retries): a removal before them would
    // leave a later read of the targets with nothing. A failed removal does not touch the notices'
    // results; the store's expiry removes what it leaves. A session whose notice did not get as
    // far as sending (no issuer, no signing key, unreadable settings or clients, the sending
    // broke off) is not removed: its records stay until they expire. The apps that were not told
    // are made visible to the admin (the failure list and the audit log).
    if (logoutIssuer && c.executionCtx) {
      c.executionCtx.waitUntil(
        (async () => {
          // Sessions whose apps could not be looked up were not told either: counted for the admin.
          await reportLogoutTargetsUnavailable(c.env, {
            tenantId,
            trigger: 'user_logout',
            sessionCount: targetReadFailed.size,
            log,
          });
          if (!(await logoutIssuer)) {
            const webhookConfig = await logoutWebhookConfig;
            await reportLogoutNotSent(c.env, {
              tenantId,
              trigger: 'user_logout',
              sessions: sessionsToNotify,
              backchannelEnabled: logoutConfig.backchannel.enabled,
              // Settings that cannot be read: report the webhook apps too.
              webhookEnabled: webhookConfig ? webhookConfig.enabled : true,
              log,
            });
            return;
          }
          await Promise.allSettled(logoutFanouts);
          if (incompleteNotices.length > 0) {
            await reportIncompleteLogouts(c.env, {
              tenantId,
              trigger: 'user_logout',
              sessions: sessionsToNotify,
              incomplete: incompleteNotices,
              log,
            });
          }
          const kept = new Set<string>([
            ...targetReadFailed,
            ...incompleteNotices.flatMap((incomplete) => incomplete.sessionIds),
          ]);
          const removable = deletedSessions.filter((sessionId) => !kept.has(sessionId));
          if (removable.length > 0) {
            await purgeEndedSessionsFromSessionClientStore(c.env, tenantId, removable);
          }
        })()
      );
    }

    // Step 3: Clear session cookies immediately (both session and browser state)
    // SameSite must match the original cookie setting for proper deletion
    setCookie(c, GUEST_RESUME_COOKIE, '', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 0,
    });
    setCookie(c, 'authrim_session', '', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: 0,
    });
    setCookie(c, BROWSER_STATE_COOKIE_NAME, '', {
      path: '/',
      secure: true,
      sameSite: getBrowserStateCookieSameSite(c.env),
      maxAge: 0,
    });
    setCookie(c, LOGOUT_CONFIRMATION_COOKIE_NAME, '', {
      path: '/logout',
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      maxAge: 0,
    });

    // ========================================
    // Step 4: Validate parameters for redirect
    // ========================================
    // Even if validation fails, user is already logged out.
    // Validation only determines WHERE to redirect.

    // Track validation state and error reason
    let canRedirectToRequestedUri = true;
    let validationError: string | undefined;

    // Step 4a: Validate parameter combination
    // If post_logout_redirect_uri is provided, id_token_hint is required
    const paramValidation = validateLogoutParameters(postLogoutRedirectUri, idTokenHint, true);
    if (!paramValidation.valid) {
      log.warn('Logout parameter validation failed', { error: paramValidation.error });
      canRedirectToRequestedUri = false;
      validationError = 'id_token_hint_required';
    }

    // Step 4b: Check if id_token_hint was valid (already validated in Step 1)
    // Only treat invalid id_token_hint as an error when post_logout_redirect_uri is provided,
    // since we need to validate the redirect URI against the client's registered URIs.
    // Without post_logout_redirect_uri, invalid id_token_hint just means we can't use sid from it.
    if (canRedirectToRequestedUri && postLogoutRedirectUri && idTokenHint && !idTokenValid) {
      canRedirectToRequestedUri = false;
      validationError = 'invalid_id_token_hint';
    }

    // Step 4c: Validate post_logout_redirect_uri if provided
    if (canRedirectToRequestedUri && postLogoutRedirectUri) {
      if (!clientId) {
        log.warn('Cannot validate post_logout_redirect_uri without valid id_token_hint');
        canRedirectToRequestedUri = false;
        validationError = 'invalid_id_token_hint';
      } else {
        // Get client configuration via Repository (reuse authCtx from Step 2)
        const client = await authCtx.repositories.client.findByClientId(clientId);

        if (!client) {
          log.warn('Client not found for logout', { clientId });
          canRedirectToRequestedUri = false;
          validationError = 'invalid_client';
        } else {
          // Per OIDC RP-Initiated Logout 1.0, only post_logout_redirect_uris should be used
          let registeredUris: string[] = [];
          if (client.post_logout_redirect_uris) {
            registeredUris =
              typeof client.post_logout_redirect_uris === 'string'
                ? JSON.parse(client.post_logout_redirect_uris)
                : client.post_logout_redirect_uris;
          }

          if (registeredUris.length === 0) {
            log.warn('No post_logout_redirect_uris registered for client', { clientId });
            canRedirectToRequestedUri = false;
            validationError = 'unregistered_post_logout_redirect_uri';
          } else {
            const uriValidation = validatePostLogoutRedirectUri(
              postLogoutRedirectUri,
              registeredUris
            );
            if (!uriValidation.valid) {
              log.warn('post_logout_redirect_uri validation failed', {
                error: uriValidation.error,
              });
              canRedirectToRequestedUri = false;
              validationError = 'unregistered_post_logout_redirect_uri';
            }
          }
        }
      }
    }

    // Log the logout event
    log.info('User logged out', {
      userId: userId || 'unknown',
      clientId: clientId || 'unknown',
      cookieSessionId: sessionId || 'none',
      sidFromToken: sid || 'none',
      deletedSessionsCount: deletedSessions.length,
      idTokenValid,
      validationError: validationError || 'none',
    });

    // ========================================
    // Step 5: Build redirect URL
    // ========================================
    let redirectUrl: string;
    // Where the issuer's signed-out and error pages would send the browser on, without the hop
    // through them (on a runtime with ports; see portRuntimeLoginUi).
    const loginUi =
      canRedirectToRequestedUri && postLogoutRedirectUri
        ? null
        : await portRuntimeLoginUi(c.env, tenantId);

    if (canRedirectToRequestedUri && postLogoutRedirectUri) {
      // Validation passed - redirect to requested URI
      redirectUrl = postLogoutRedirectUri;
      if (state) {
        const url = new URL(redirectUrl);
        url.searchParams.set('state', state);
        redirectUrl = url.toString();
      }
    } else if (validationError) {
      // Validation failed - redirect to error page
      // Per OIDC spec, OP SHOULD display an error page when validation fails
      if (loginUi) {
        redirectUrl = buildUIUrl(loginUi, 'error', { error: validationError });
      } else {
        const errorUrl = new URL(`${issuer}/logout-error`);
        errorUrl.searchParams.set('error', validationError);
        redirectUrl = errorUrl.toString();
      }
    } else {
      // No URI requested and no error - redirect to default logout success page
      redirectUrl = loginUi ? buildUIUrl(loginUi, 'loggedOut') : `${issuer}/logged-out`;
    }

    // ========================================
    // Step 5.5: Check for Frontchannel Logout
    // ========================================
    // If any RP has frontchannel_logout_uri, show a page with iframes
    // before redirecting to post_logout_redirect_uri
    // Note: We check sessionsToNotify instead of deletedSessions because
    // session may not exist in Durable Object (expired) but we still have
    // client registrations to notify.
    if (!propagationRefusal && logoutConfig.frontchannel.enabled && sessionsToNotify.length > 0) {
      // Collect all frontchannel logout clients from sessions
      const frontchannelClients = [];
      for (const { frontchannelClients: clients } of sessionsToNotify) {
        frontchannelClients.push(...clients);
      }

      if (frontchannelClients.length > 0) {
        log.info('Showing iframe page for frontchannel clients', {
          clientCount: frontchannelClients.length,
          action: 'FrontchannelLogout',
        });

        // Log client details for debugging
        for (const client of frontchannelClients) {
          log.debug('Frontchannel client', {
            clientId: client.client_id,
            uri: client.frontchannel_logout_uri,
            sessionRequired: client.frontchannel_logout_session_required,
            action: 'FrontchannelLogout',
          });
        }

        // Build iframe configurations
        const iframes = buildFrontchannelLogoutIframes(frontchannelClients, issuer);

        // Log generated iframe URLs for debugging
        for (const iframe of iframes) {
          log.debug('Iframe URL', { logoutUri: iframe.logoutUri, action: 'FrontchannelLogout' });
        }

        // Generate HTML page with iframes
        const html = generateFrontchannelLogoutHtml(
          iframes,
          logoutConfig.frontchannel,
          redirectUrl,
          undefined // state already included in redirectUrl
        );

        // Return HTML response with Set-Cookie headers to clear session and browser state
        // SameSite is determined dynamically based on origin configuration
        const sessionSameSite = getSessionCookieSameSite(c.env);
        const browserStateSameSite = getBrowserStateCookieSameSite(c.env);
        const responseHeaders = new Headers({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; frame-src https:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
        });
        // Clear both cookies - need append() for multiple Set-Cookie headers
        responseHeaders.append(
          'Set-Cookie',
          `authrim_session=; Path=/; HttpOnly; Secure; SameSite=${sessionSameSite}; Max-Age=0`
        );
        responseHeaders.append(
          'Set-Cookie',
          `${BROWSER_STATE_COOKIE_NAME}=; Path=/; Secure; SameSite=${browserStateSameSite}; Max-Age=0`
        );
        responseHeaders.append(
          'Set-Cookie',
          `${LOGOUT_CONFIRMATION_COOKIE_NAME}=; Path=/logout; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
        );
        return new Response(html, {
          status: 200,
          headers: responseHeaders,
        });
      }
    }

    // Step 6: Send the browser on to the post-logout URI (no frontchannel clients)
    // This answers the confirmation form's POST, and browsers apply that page's form-action
    // ('self') to the redirects that follow a form submission: a 302 to the RP (or to a logged-out
    // or error page served from another origin) would be aborted. A same-origin page that moves
    // on by itself ends the form submission here, as the frontchannel page above does.
    // The response is built by hand: Set-Cookie headers set via setCookie() are not carried over
    // to a Response made here, so the cookies are cleared explicitly below.
    // SameSite is determined dynamically based on origin configuration
    const sessionSameSiteRedirect = getSessionCookieSameSite(c.env);
    const browserStateSameSiteRedirect = getBrowserStateCookieSameSite(c.env);
    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    headers.append(
      'Set-Cookie',
      `${GUEST_RESUME_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
    );
    headers.append(
      'Set-Cookie',
      `authrim_session=; Path=/; HttpOnly; Secure; SameSite=${sessionSameSiteRedirect}; Max-Age=0`
    );
    headers.append(
      'Set-Cookie',
      `${BROWSER_STATE_COOKIE_NAME}=; Path=/; Secure; SameSite=${browserStateSameSiteRedirect}; Max-Age=0`
    );
    headers.append(
      'Set-Cookie',
      `${LOGOUT_CONFIRMATION_COOKIE_NAME}=; Path=/logout; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
    );

    return new Response(renderLogoutContinuationPage(redirectUrl), {
      status: 200,
      headers,
    });
  } catch (error) {
    log.error('Front-channel logout error', {}, error as Error);
    // Even on error, try to clear session cookies
    setCookie(c, GUEST_RESUME_COOKIE, '', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 0,
    });
    setCookie(c, 'authrim_session', '', {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: 0,
    });
    setCookie(c, BROWSER_STATE_COOKIE_NAME, '', {
      path: '/',
      secure: true,
      sameSite: getBrowserStateCookieSameSite(c.env),
      maxAge: 0,
    });
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to process logout request',
      },
      500
    );
  }
}

/**
 * Back-channel Logout
 * POST /logout/backchannel
 *
 * Handles server-to-server logout notifications per RFC 8725.
 * Allows an RP to notify the OP that a user has logged out.
 *
 * Request Body (application/x-www-form-urlencoded):
 * - logout_token: JWT containing logout claims
 *
 * Logout Token Claims:
 * - iss: Issuer identifier
 * - sub: Subject identifier (user ID)
 * - aud: Client ID
 * - iat: Issued at
 * - jti: Unique identifier
 * - events: { "http://schemas.openid.net/event/backchannel-logout": {} }
 * - sid: Session ID (optional)
 */
export async function backChannelLogoutHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('LOGOUT');
  const issuer = getRequestIssuer(c);
  try {
    // Parse form data
    const body = await c.req.parseBody();
    const logoutToken = body['logout_token'];

    if (!logoutToken || typeof logoutToken !== 'string') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'logout_token is required',
        },
        400
      );
    }

    // Validate client authentication (currently HTTP Basic only)
    // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
    const authHeader = c.req.header('Authorization');
    let clientId: string | undefined;

    if (!authHeader) {
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Client authentication is required',
        },
        401
      );
    }

    if (!authHeader.startsWith('Basic ')) {
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Unsupported client authentication method',
        },
        401
      );
    }

    if (authHeader.startsWith('Basic ')) {
      // HTTP Basic Authentication
      let id: string;
      let secret: string;

      try {
        const credentials = atob(authHeader.substring(6));
        const colonIndex = credentials.indexOf(':');

        if (colonIndex === -1) {
          return c.json(
            {
              error: 'invalid_client',
              error_description: 'Invalid Authorization header format: missing colon separator',
            },
            401
          );
        }

        // RFC 7617 Section 2: The user-id and password are URL-decoded after Base64 decoding
        id = decodeURIComponent(credentials.substring(0, colonIndex));
        secret = decodeURIComponent(credentials.substring(colonIndex + 1));
      } catch {
        return c.json(
          {
            error: 'invalid_client',
            error_description: 'Invalid Authorization header format',
          },
          401
        );
      }

      // Verify client credentials via Repository
      const tenantId = getTenantIdFromContext(c);
      const authCtx = createAuthContextFromHono(c, tenantId);
      const client = await authCtx.repositories.client.findByClientId(id);

      // Verify client secret against stored SHA-256 hash. A wallet client is authenticated by its
      // attestation, which this endpoint does not verify: a secret recorded for it is no proof.
      if (
        !client ||
        (client.token_endpoint_auth_method as string) === 'attest_jwt_client_auth' ||
        !client.client_secret_hash ||
        !(await verifyClientSecretHash(secret, client.client_secret_hash))
      ) {
        return c.json(
          {
            error: 'invalid_client',
            error_description: 'Invalid client credentials',
          },
          401
        );
      }

      clientId = id;
    }

    // Verify logout token
    let logoutClaims: LogoutTokenPayload;
    try {
      // Get signing key from KeyManager
      const tenantId = getTenantIdFromContext(c);
      const keyManagerId = c.env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
      const keyManager = c.env.KEY_MANAGER.get(keyManagerId);

      const keys = await keyManager.getAllPublicKeysRpc();

      if (!keys || keys.length === 0) {
        throw new Error('No keys in JWKS');
      }

      const jwks = { keys } as JSONWebKeySet;

      // Extract kid from logout token header and find matching key
      let key;
      try {
        const headerPart = logoutToken.split('.')[0];
        const header = JSON.parse(atob(headerPart.replace(/-/g, '+').replace(/_/g, '/')));
        const targetKid = header.kid;

        if (targetKid) {
          key = jwks.keys.find((k) => k.kid === targetKid);
          if (!key) {
            // SECURITY: Do not expose kid value in error to prevent key enumeration
            throw new Error('Key verification failed');
          }
        } else {
          key = jwks.keys[0];
        }
      } catch {
        // If we can't parse the header, fall back to first key
        key = jwks.keys[0];
      }

      if (!key) {
        throw new Error('No keys in JWKS');
      }

      const publicKey = await importJWK(key);

      // Verify JWT
      const { payload } = await jwtVerify(logoutToken, publicKey, {
        issuer,
        algorithms: ['RS256'],
      });

      logoutClaims = payload;
    } catch (error) {
      log.error('Logout token validation error', {}, error as Error);
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid logout_token',
        },
        400
      );
    }

    // Validate logout token claims
    if (!logoutClaims.sub) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'logout_token must contain sub claim',
        },
        400
      );
    }

    // Validate events claim
    const events = logoutClaims.events;
    if (!events || !events['http://schemas.openid.net/event/backchannel-logout']) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'logout_token must contain backchannel-logout event',
        },
        400
      );
    }

    // Validate that nonce is not present (per spec)
    if (logoutClaims.nonce) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'logout_token must not contain nonce claim',
        },
        400
      );
    }

    // The logout token's sub is the one the app's ID tokens carry, which an identity mapping may
    // have chosen (and which may equal another user's id); a logout token has no sealed account
    // reference. So the user is the one whose session its sid names, and a token without a sid
    // must show its sub is the user's id to end every session of that user.
    let userId: string | undefined;
    const sessionId = logoutClaims.sid as string | undefined;
    if (!sessionId) {
      if (tokenSubjectAccountSource(logoutClaims) !== 'sub') {
        log.warn('Back-channel logout token without sid does not name an account', {
          action: 'BackchannelLogout',
        });
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'logout_token must contain sid claim',
          },
          400
        );
      }
      userId = logoutClaims.sub;
    }
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    let deviceSecretLogoutResult: RevokeDeviceSecretsForLogoutScopeResult | undefined;

    // Invalidate sessions
    // With sharded SessionStore, we can only delete sessions by specific sessionId
    let sessionDeleted = false;
    if (sessionId && isShardedSessionId(sessionId)) {
      // Invalidate specific session using sharded routing via RPC
      try {
        const { stub: sessionStore } = getSessionStoreBySessionId(c.env, sessionId, tenantId);
        const session = (await sessionStore.getSessionRpc(sessionId).catch(() => {
          throw new Error('guest_resume_revocation_failed');
        })) as Session | null;
        await revokeGuestResumeForSession(c, session);
        userId = session?.userId;
        // The session's Native SSO device secrets, revoked before it ends (see the RP-initiated
        // logout above): a failure keeps the session for the RP's retry.
        if (session && (await isNativeSSOEnabled(c.env))) {
          deviceSecretLogoutResult = await revokeSessionDeviceSecrets(c, {
            tenantId,
            issuer,
            sessionId,
            userId,
            clientId,
            scope: DEFAULT_DEVICE_SECRET_LOGOUT_SCOPE,
            reason: 'logout',
            callerAuthMode: 'backchannel',
          }).catch((error: unknown) => {
            log.error(
              'Failed to revoke device secrets',
              { action: 'BackchannelLogout' },
              error as Error
            );
            throw new Error('device_secret_revocation_failed');
          });
          if (
            deviceSecretLogoutResult.revokedDeviceSecrets > 0 ||
            deviceSecretLogoutResult.revokedInstallations > 0
          ) {
            log.info('Revoked device secrets', {
              revokedCount: deviceSecretLogoutResult.revokedDeviceSecrets,
              revokedInstallations: deviceSecretLogoutResult.revokedInstallations,
              logoutScope: deviceSecretLogoutResult.scope,
              trustGroupId: deviceSecretLogoutResult.trustGroupId,
              targetClientId: deviceSecretLogoutResult.clientId,
              sessionId,
              action: 'BackchannelLogout',
            });
          }
        }
        const deleted = await sessionStore
          .invalidateSessionRpc(sessionId)
          .catch((error: unknown) => {
            throw new Error('session_invalidation_failed', { cause: error });
          });

        if (deleted) {
          sessionDeleted = true;
        } else {
          log.warn('Failed to delete session', { sessionId, action: 'BackchannelLogout' });
        }
      } catch (error) {
        const unavailable = signOutUnavailableResponse(c, error);
        if (unavailable) return unavailable;
        log.warn('Failed to route to session store for back-channel logout', {
          sessionId,
          error: (error as Error).message,
          action: 'BackchannelLogout',
        });
      }
    } else if (sessionId) {
      // Legacy non-sharded session ID - cannot route
      log.warn('Cannot delete legacy session format', { sessionId, action: 'BackchannelLogout' });
    } else {
      // A subject-only logout cannot locate every shard, so advance the user's
      // revocation epoch. SessionStore checks this epoch on active-session reads.
      await recordHybridUserSessionRevocationEpoch(
        c.env,
        authCtx.coreAdapter,
        tenantId,
        userId as string
      );
      sessionDeleted = true;
      log.info('Invalidated all user sessions by revocation epoch', {
        userId,
        action: 'BackchannelLogout',
      });
    }

    // Publish events for backchannel logout (non-blocking)
    if (sessionDeleted && sessionId) {
      const tenantIdForEvent = getTenantIdFromContext(c);

      // Publish user.logout event
      publishEvent(c, {
        type: USER_EVENTS.LOGOUT,
        tenantId: tenantIdForEvent,
        data: {
          sessionId,
          userId: userId ?? '',
          reason: 'logout',
        } satisfies UserEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish user.logout event (backchannel)',
          { action: 'Event' },
          err as Error
        );
      });

      // Publish session.user.destroyed event
      publishEvent(c, {
        type: SESSION_EVENTS.USER_DESTROYED,
        tenantId: tenantIdForEvent,
        data: {
          sessionId,
          userId: userId ?? '',
          reason: 'logout',
        } satisfies SessionEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish session.user.destroyed event (backchannel)',
          { action: 'Event' },
          err as Error
        );
      });

      // Write audit log for backchannel logout (non-blocking)
      const ipAddress =
        c.req.header('CF-Connecting-IP') ||
        c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
        c.req.header('X-Real-IP') ||
        'unknown';
      const userAgent = c.req.header('User-Agent') || 'unknown';

      // Schedule audit log with waitUntil to ensure it completes after response
      const auditPromise = createAuditLog(c.env, {
        tenantId: tenantIdForEvent,
        userId: userId ?? '',
        action: 'user.logout',
        resource: 'session',
        resourceId: sessionId,
        ipAddress,
        userAgent,
        metadata: JSON.stringify({
          client_id: clientId,
          reason: 'backchannel_logout',
          logout_scope: DEFAULT_DEVICE_SECRET_LOGOUT_SCOPE,
          device_secret_revocation: deviceSecretLogoutResult
            ? {
                scope: deviceSecretLogoutResult.scope,
                revoked_device_secrets: deviceSecretLogoutResult.revokedDeviceSecrets,
                revoked_installations: deviceSecretLogoutResult.revokedInstallations,
                matched_installations: deviceSecretLogoutResult.matchedInstallations,
                caller_auth_mode: deviceSecretLogoutResult.callerAuthMode,
                target_client_id: deviceSecretLogoutResult.clientId,
                trust_group_id: deviceSecretLogoutResult.trustGroupId,
              }
            : undefined,
        }),
        severity: 'info',
      }).catch((err) => {
        log.error(
          'Failed to create audit log for backchannel logout',
          { action: 'audit_log' },
          err as Error
        );
      });
      c.executionCtx?.waitUntil(auditPromise);
    }

    // Log the logout event
    log.info('Back-channel logout completed', {
      userId,
      sessionId: sessionId || 'all',
      clientId: clientId || 'unknown',
      action: 'BackchannelLogout',
    });

    // Return 200 OK (no content)
    return c.body(null, 200);
  } catch (error) {
    log.error('Back-channel logout error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to process logout request',
      },
      500
    );
  }
}
