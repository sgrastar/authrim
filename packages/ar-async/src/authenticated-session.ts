import { getCookie } from 'hono/cookie';
import type { Context } from 'hono';
import type { Env, Session } from '@authrim/ar-lib-core';
import {
  CanonicalRuntimeUserStore,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  getSessionStoreBySessionId,
  isAccountLifecycleUnavailable,
  isShardedSessionId,
  resolveAccountDataContextFromHono,
} from '@authrim/ar-lib-core';

export interface AuthenticatedAsyncUser {
  userId: string;
  sub: string;
  email: string | null;
}

function getSessionIdFromRequest(c: Context<{ Bindings: Env }>): string | null {
  const cookieSession = getCookie(c, 'authrim_session');
  if (cookieSession) {
    return cookieSession;
  }

  const headerSession = c.req.header('X-Session-Id');
  if (headerSession) {
    return headerSession;
  }

  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }

  return null;
}

/**
 * The signed-in user of the request's browser session; null when there is none (sign in).
 * A Response (503 `temporarily_unavailable`) when Core cannot say whether the account may keep
 * its session: not signed out, and never treated as an anonymous (mock) request.
 */
export async function getAuthenticatedAsyncUser(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<AuthenticatedAsyncUser | null | Response> {
  try {
    const sessionId = getSessionIdFromRequest(c);
    if (!sessionId || !isShardedSessionId(sessionId)) {
      return null;
    }

    const { stub: sessionStore } = getSessionStoreBySessionId(c.env, sessionId, tenantId);
    const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;
    if (!session || session.expiresAt <= Date.now()) {
      return null;
    }

    // The user lives in its account databases, not the tenant metadata database. A user whose
    // account cannot be resolved (gone, not active, or unavailable) is not authenticated.
    await resolveAccountDataContextFromHono(c, session.userId);
    const authCtx = createAccountAuthContextFromHono(c, tenantId);
    const piiCtx = createPIIContextFromHono(c, tenantId);
    const runtimeUsers = new CanonicalRuntimeUserStore({
      coreAdapter: authCtx.coreAdapter,
      piiAdapter: piiCtx.defaultPiiAdapter,
      tenantId,
    });
    const user = await runtimeUsers.findById(session.userId, { includeInactive: true });
    if (!user || user.active !== 1) {
      return null;
    }

    return {
      userId: session.userId,
      sub: session.userId,
      email: user.email ?? null,
    };
  } catch (error) {
    if (isAccountLifecycleUnavailable(error)) {
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'The account state is temporarily unavailable',
        },
        503
      );
    }
    return null;
  }
}

export function cibaLoginHintMatchesAuthenticatedUser(
  loginHint: string | undefined,
  user: AuthenticatedAsyncUser
): boolean {
  if (!loginHint) {
    return true;
  }

  const normalized = loginHint.trim().toLowerCase();
  if (normalized.startsWith('sub:')) {
    return normalized.slice(4) === user.sub.toLowerCase();
  }

  if (normalized.includes('@')) {
    return user.email?.toLowerCase() === normalized;
  }

  return normalized === user.sub.toLowerCase() || normalized === user.userId.toLowerCase();
}

export function cibaRequestMatchesAuthenticatedUser(
  request: { resolved_subject_id?: string; login_hint?: string },
  user: AuthenticatedAsyncUser
): boolean {
  if (
    request.resolved_subject_id &&
    request.resolved_subject_id !== user.userId &&
    request.resolved_subject_id !== user.sub
  ) {
    return false;
  }
  return cibaLoginHintMatchesAuthenticatedUser(request.login_hint, user);
}
