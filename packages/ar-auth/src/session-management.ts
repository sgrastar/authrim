/**
 * ITP-Compliant Session Management API
 *
 * Provides session token issuance and verification for handling ITP (Intelligent Tracking Prevention)
 * restrictions in Safari and other privacy-focused browsers.
 *
 * Endpoints:
 * - POST /auth/session/token - Issue short-lived single-use token
 * - POST /auth/session/verify - Verify token and create RP session
 * - GET /session/status - Check session validity
 * - POST /session/refresh - Extend session expiration (Active TTL)
 */

import { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { Env, Session } from '@authrim/ar-lib-core';
import {
  createDerivedSession,
  generateCheckSessionIframeHtml,
  getSessionStoreBySessionId,
  readTenantSessionSettingsStrict,
  sessionExtensionPolicyFromSettings,
  sessionExtensionPolicyOfData,
  getSessionClientMetadata,
  isShardedSessionId,
  getChallengeStoreByChallengeId,
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  loadTenantLoginFlowCompletion,
  resolvePostLoginRedirectUrl,
  resolveRegistrationCompletionRedirectUrl,
  resolveAccountDataContextFromHono,
  createPIIContextFromHono,
  CanonicalRuntimeUserStore,
  getTenantIdFromContext,
  getLogger,
  getSessionCookieSameSite,
  getBrowserStateCookieSameSite,
  generateBrowserState,
  BROWSER_STATE_COOKIE_NAME,
  isAccountLifecycleUnavailable,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { resolveSessionTtl } from './session-ttl';

function normalizeSessionOrigin(value: string | undefined | null): string | null {
  if (!value) {
    return null;
  }

  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

/** Core cannot say whether the account may keep its session: a temporary failure (503). */
function lifecycleUnavailable(c: Context<{ Bindings: Env }>) {
  return c.json(
    {
      error: 'temporarily_unavailable',
      error_description: 'The account state is temporarily unavailable',
    },
    503
  );
}

/**
 * Issue a short-lived session token (5 minute TTL, single-use)
 * POST /auth/session/token
 *
 * This token can be used to establish a session on an RP domain,
 * bypassing ITP restrictions on third-party cookies.
 */
export async function issueSessionTokenHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('SESSION-MGMT');

  try {
    // Get session from cookie
    const sessionId = getCookie(c, 'authrim_session');

    if (!sessionId) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'No active session found',
        },
        401
      );
    }

    // Verify session exists in SessionStore (sharded)
    if (!isShardedSessionId(sessionId)) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Session has expired or is invalid',
        },
        401
      );
    }

    const { stub: sessionStore } = getSessionStoreBySessionId(
      c.env,
      sessionId,
      getTenantIdFromContext(c)
    );
    const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;

    if (!session) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Session has expired or is invalid',
        },
        401
      );
    }

    // Generate short-lived token
    const token = crypto.randomUUID();
    const requestOriginHeader = c.req.header('Origin');
    const requestOrigin = normalizeSessionOrigin(requestOriginHeader);

    if (requestOriginHeader && !requestOrigin) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid Origin header',
        },
        400
      );
    }

    // Store token in ChallengeStore DO with 5 minute TTL (RPC)
    // This provides atomic single-use guarantee (prevents race conditions)
    // Use token-based sharding for consistent shard routing between issue and verify
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      token,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `session_token:${token}`,
      tenantId: getTenantIdFromContext(c),
      type: 'session_token',
      userId: session.userId,
      challenge: token,
      ttl: 5 * 60, // 5 minutes
      metadata: {
        sessionId: session.id,
        ...(requestOrigin ? { rpOrigin: requestOrigin } : {}),
      },
    });

    return c.json({
      token,
      expires_in: 300, // 5 minutes in seconds
    });
  } catch (error) {
    log.error('Issue session token error', { action: 'issue_token' }, error as Error);
    if (isAccountLifecycleUnavailable(error)) return lifecycleUnavailable(c);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to issue session token',
      },
      500
    );
  }
}

/**
 * Verify session token and create RP session
 * POST /auth/session/verify
 *
 * Validates a single-use token and creates a new session for the RP domain.
 */
export async function verifySessionTokenHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('SESSION-MGMT');

  try {
    const body = await c.req.json<{
      token: string;
      rp_origin?: string;
    }>();

    const { token, rp_origin } = body;

    if (!token) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Token is required',
        },
        400
      );
    }

    // Consume token from ChallengeStore DO (atomic operation, RPC)
    // This prevents race conditions and ensures single-use
    // Use token-based sharding - must match the shard used during token issuance
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      token,
      getTenantIdFromContext(c)
    );

    let sessionId: string;
    let userId: string;
    let issuedRpOrigin: string | undefined;
    try {
      const challengeData = (await challengeStore.consumeChallengeRpc({
        id: `session_token:${token}`,
        tenantId: getTenantIdFromContext(c),
        type: 'session_token',
        challenge: token,
      })) as {
        challenge: string;
        userId: string;
        metadata?: {
          sessionId: string;
          rpOrigin?: string;
        };
      };
      userId = challengeData.userId;
      sessionId = challengeData.metadata?.sessionId || '';
      issuedRpOrigin = challengeData.metadata?.rpOrigin;
    } catch {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Token not found, expired, or already used',
        },
        401
      );
    }

    // Verify the original session still exists (sharded)
    if (!isShardedSessionId(sessionId)) {
      return c.json(
        {
          error: 'session_expired',
          error_description: 'Original session has expired',
        },
        401
      );
    }

    const { stub: sessionStore } = getSessionStoreBySessionId(
      c.env,
      sessionId,
      getTenantIdFromContext(c)
    );
    const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;

    if (!session) {
      return c.json(
        {
          error: 'session_expired',
          error_description: 'Original session has expired',
        },
        401
      );
    }

    // The RP must receive its own session, never the original OP session credential.
    const normalizedRpOrigin = normalizeSessionOrigin(rp_origin);

    if (!normalizedRpOrigin) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'rp_origin must be an http(s) origin',
        },
        400
      );
    }

    const normalizedIssuedRpOrigin = normalizeSessionOrigin(issuedRpOrigin);
    if (normalizedIssuedRpOrigin && normalizedRpOrigin !== normalizedIssuedRpOrigin) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'rp_origin does not match the session token origin',
        },
        400
      );
    }

    // Create new session linked to the same user via RPC. It carries the source session's bound
    // exactly (exact mode, never raised): an epoch that reached it refuses the child (§4.8).
    try {
      const rpSessionTtl = await resolveSessionTtl(c.env, getTenantIdFromContext(c), 'default');
      const derived = await createDerivedSession(sessionStore, {
        sessionId: crypto.randomUUID(), // Generate new session ID
        userId: session.userId,
        ttlSeconds: rpSessionTtl.seconds,
        data: {
          ...getSessionClientMetadata(c.req.raw),
          rpOrigin: normalizedRpOrigin,
          parentSessionId: session.id,
        },
        tenantId: getTenantIdFromContext(c),
        boundAtMs: session.revocationBoundAtMs,
        source: 'session',
      });
      if (derived.outcome === 'unavailable') return lifecycleUnavailable(c);
      if (derived.outcome === 'refused') {
        return c.json(
          {
            error: 'session_expired',
            error_description: 'Original session is no longer valid',
          },
          401
        );
      }
      const newSession = derived.session;
      if (newSession.id === session.id) throw new Error('RP session reused OP session');
      return c.json({
        session_id: newSession.id,
        user_id: session.userId,
        expires_at: newSession.expiresAt,
        verified: true,
      });
    } catch (error) {
      if (isAccountLifecycleUnavailable(error)) return lifecycleUnavailable(c);
      log.warn('Failed to create RP session', { action: 'create_rp_session' });
      return c.json(
        { error: 'server_error', error_description: 'Failed to create RP session' },
        500
      );
    }
  } catch (error) {
    log.error('Verify session token error', { action: 'verify_token' }, error as Error);
    if (isAccountLifecycleUnavailable(error)) return lifecycleUnavailable(c);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to verify session token',
      },
      500
    );
  }
}

/**
 * Check session status
 * GET /session/status
 *
 * Validates session from cookie and returns status.
 * Alternative to iframe-based session checking for ITP compatibility.
 */
export async function sessionStatusHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('SESSION-MGMT');

  try {
    const includeParam = new URL(c.req.raw.url).searchParams.get('include');
    const includeProfile = includeParam
      ? includeParam
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .includes('profile')
      : true;

    // Get session from cookie
    const sessionId = getCookie(c, 'authrim_session');

    if (!sessionId) {
      return c.json(
        {
          active: false,
          error: 'no_session',
        },
        200
      );
    }

    // Check session in SessionStore (sharded)
    if (!isShardedSessionId(sessionId)) {
      return c.json(
        {
          active: false,
          error: 'session_expired',
        },
        200
      );
    }

    const { stub: sessionStore } = getSessionStoreBySessionId(
      c.env,
      sessionId,
      getTenantIdFromContext(c)
    );
    const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;

    if (!session) {
      return c.json(
        {
          active: false,
          error: 'session_expired',
        },
        200
      );
    }

    // Check if session is expired
    if (session.expiresAt <= Date.now()) {
      return c.json(
        {
          active: false,
          error: 'session_expired',
        },
        200
      );
    }

    // Where a signed-in person who opens the sign-in page goes: the tenant's sign-in Flow's own
    // destination, else the tenant's. Resolved here, with the checks the sign-in's own is, and
    // only when asked for (`include=post_login`).
    const includeDestination = (includeParam ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .includes('post_login');
    let postLoginRedirect: string | undefined;
    if (includeDestination) {
      try {
        const tenantId = getTenantIdFromContext(c);
        const completion = await loadTenantLoginFlowCompletion(
          createAuthContextFromHono(c, tenantId).coreAdapter,
          tenantId
        );
        postLoginRedirect = completion
          ? (await resolveRegistrationCompletionRedirectUrl(c.env, tenantId, completion))
              .redirectUrl
          : (await resolvePostLoginRedirectUrl(c.env, tenantId)).redirectUrl;
      } catch {
        log.warn('Failed to resolve the post sign-in destination', {
          action: 'resolve_post_login',
        });
      }
    }

    // Fetch user email from the canonical runtime user store.
    let userEmail: string | undefined;
    let userName: string | undefined;

    if (includeProfile) {
      try {
        const tenantId = getTenantIdFromContext(c);
        await resolveAccountDataContextFromHono(c, session.userId);
        const authCtx = createAccountAuthContextFromHono(c, tenantId);
        const piiCtx = createPIIContextFromHono(c, tenantId);
        const runtimeUsers = new CanonicalRuntimeUserStore({
          coreAdapter: authCtx.coreAdapter,
          piiAdapter: piiCtx.defaultPiiAdapter,
          tenantId,
        });
        const user = await runtimeUsers.findById(session.userId);

        if (user) {
          userEmail = user.email ?? undefined;
          userName = user.name ?? undefined;
        }
      } catch (error) {
        log.warn('Failed to fetch user profile for session status', {
          action: 'fetch_user_profile',
        });
      }
    }

    return c.json({
      active: true,
      session_id: session.id,
      user_id: session.userId,
      email: userEmail,
      name: userName,
      expires_at: session.expiresAt,
      created_at: session.createdAt,
      auth_time:
        typeof session.data?.authTime === 'number'
          ? session.data.authTime
          : Math.floor(session.createdAt / 1000),
      ...(typeof session.data?.acr === 'string' && { acr: session.data.acr }),
      ...(Array.isArray(session.data?.amr) && { amr: session.data.amr }),
      ...(postLoginRedirect && { post_login_redirect: postLoginRedirect }),
    });
  } catch (error) {
    log.error('Session status error', { action: 'status' }, error as Error);
    if (isAccountLifecycleUnavailable(error)) return lifecycleUnavailable(c);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to check session status',
      },
      500
    );
  }
}

/**
 * Refresh session (Active TTL)
 * POST /session/refresh
 *
 * Extends session expiration time to implement Active TTL.
 * The session is extended each time the user is active.
 */
export async function refreshSessionHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('SESSION-MGMT');

  try {
    // Get session from cookie or body
    let sessionId = getCookie(c, 'authrim_session');
    const fromCookie = Boolean(sessionId);

    // Get extension duration (default: 1 hour)
    let extendSeconds = 3600; // Default: 1 hour

    if (!sessionId) {
      const body = await c.req.json<{ session_id?: string; extend_seconds?: number }>();
      sessionId = body.session_id;
      extendSeconds = body.extend_seconds || 3600;
    } else {
      // If we have sessionId from cookie, still try to get extend_seconds from body
      try {
        const body = await c.req.json<{ extend_seconds?: number }>();
        extendSeconds = body.extend_seconds || 3600;
      } catch {
        // Body is optional if session_id comes from cookie
        extendSeconds = 3600;
      }
    }

    if (!sessionId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Session ID is required',
        },
        400
      );
    }

    // Validate extension duration (max 24 hours)
    if (extendSeconds > 86400 || extendSeconds < 0) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Extension duration must be between 0 and 86400 seconds',
        },
        400
      );
    }

    // Extend session in SessionStore (sharded)
    if (!isShardedSessionId(sessionId)) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Session has expired or is invalid',
        },
        401
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const { stub: sessionStore } = getSessionStoreBySessionId(c.env, sessionId, tenantId);
    // session.refresh_default turns extension off; session.max_ttl bounds it from creation. A
    // session made under a session profile keeps the rules it was made with.
    const current = (await sessionStore.getSessionRpc(sessionId)) as Session | null;
    if (!current) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Session not found or has expired',
        },
        404
      );
    }
    // A session made under a named profile keeps that profile's rules; one made under Default
    // (or before profiles) follows the tenant's rules as they are now, so turning extension off
    // for the tenant still stops it.
    const kept =
      typeof current.data?.session_profile_id === 'string'
        ? sessionExtensionPolicyOfData(current.data)
        : null;
    let extension = kept;
    if (!extension) {
      // Read strictly: settings that cannot be read do not fall back to the defaults (which
      // allow extension) for a tenant that may have turned it off.
      try {
        extension = sessionExtensionPolicyFromSettings(
          c.env,
          await readTenantSessionSettingsStrict(c.env, tenantId)
        );
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Session settings are unavailable.',
          },
          503
        );
      }
    }
    if (!extension.enabled) {
      return c.json(
        {
          error: 'access_denied',
          error_description: 'Session extension is disabled',
        },
        403
      );
    }

    const session = (await sessionStore.extendSessionRpc(
      sessionId,
      extendSeconds,
      extension.maxLifetimeMs
    )) as Session | null;

    if (!session) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Session not found or has expired',
        },
        404
      );
    }

    // A session the browser's cookie names: its cookies last as long as the session now does.
    if (fromCookie) {
      const maxAge = Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000));
      // Secure as at sign-in: SameSite=None needs it, and browsers take it on http://localhost.
      const secure = true;
      setCookie(c, 'authrim_session', session.id, {
        path: '/',
        httpOnly: true,
        secure,
        sameSite: getSessionCookieSameSite(c.env),
        maxAge,
      });
      setCookie(c, BROWSER_STATE_COOKIE_NAME, await generateBrowserState(session.id), {
        path: '/',
        secure,
        sameSite: getBrowserStateCookieSameSite(c.env),
        maxAge,
      });
    }

    return c.json({
      session_id: session.id,
      user_id: session.userId,
      expires_at: session.expiresAt,
      extended_by: extendSeconds,
      message: 'Session extended successfully',
    });
  } catch (error) {
    log.error('Refresh session error', { action: 'refresh' }, error as Error);
    if (isAccountLifecycleUnavailable(error)) return lifecycleUnavailable(c);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to refresh session',
      },
      500
    );
  }
}

/**
 * OIDC Session Management - Check Session Iframe
 * GET /session/check
 *
 * Returns an HTML page that can be loaded in an iframe by the RP
 * to monitor session state changes using postMessage.
 *
 * Security: Uses nonce-based CSP instead of 'unsafe-inline' to prevent XSS attacks.
 *
 * https://openid.net/specs/openid-connect-session-1_0.html#OPiframe
 */
export async function checkSessionIframeHandler(c: Context<{ Bindings: Env }>) {
  const issuerUrl = getRequestIssuer(c);

  // Generate a cryptographically secure nonce for CSP
  // This prevents XSS attacks while allowing our inline script to execute
  const nonce = crypto.randomUUID();

  const html = generateCheckSessionIframeHtml(issuerUrl, nonce);

  // Set appropriate headers for iframe embedding
  // Note: We need to allow framing for this specific endpoint
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // Allow framing from any origin (RPs need to embed this)
      'X-Frame-Options': 'ALLOWALL',
      // Nonce-based CSP for inline script security (no 'unsafe-inline')
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors *;`,
      'X-Content-Type-Options': 'nosniff',
      // Cache must be disabled - each response has a unique nonce
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    },
  });
}
