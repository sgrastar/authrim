/**
 * Direct Auth logout on a runtime with ports and no refresh store: `revoke_tokens` is refused
 * before anything changes (the session is kept), a plain logout ends the session through the
 * sessions port, and no Native SSO setting is read where the surface does not mount it. With a
 * refresh family port, `revoke_tokens` ends the user's families before the session, and a failure
 * keeps the session.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env, OidcProtocolSurface } from '@authrim/ar-lib-core';

const m = vi.hoisted(() => ({
  createAuditLog: vi.fn(async () => undefined),
  isNativeSSOEnabled: vi.fn(async () => true),
  listRefreshTokenFamiliesByUser: vi.fn(async () => []),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  ...m,
}));

import { directLogoutHandler } from '../direct-auth';

const ISSUER = 'https://id.example.test';
const SESSION = 'g1:apac:0:session_directAAAAAAAAAAAAAAAAAA';

const SURFACE: OidcProtocolSurface = {
  version: 2,
  endpoints: [
    'discovery',
    'jwks',
    'webfinger',
    'authorization',
    'token',
    'userinfo',
    'end_session',
  ],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['none'],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: [],
};

const sessionStore = {
  getSessionRpc: vi.fn(),
  invalidateSessionRpc: vi.fn(),
};

const refreshTokens = {
  forFamily: vi.fn(),
  revokeUserFamilies: vi.fn(),
  pruneExpired: vi.fn(),
};
let withRefreshPort = false;

function env(): Env {
  return {
    ISSUER_URL: ISSUER,
    AUTH_RUNTIME_PORTS: {
      sessions: { newSessionId: vi.fn(), forSession: vi.fn(() => sessionStore) },
      ...(withRefreshPort ? { refreshTokens } : {}),
    },
    OIDC_PROTOCOL_SURFACE: SURFACE,
  } as unknown as Env;
}

async function logout(body: Record<string, unknown>) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('tenantId' as never, 'default' as never);
    await next();
  });
  app.post('/api/v1/auth/direct/logout', directLogoutHandler);
  const pending: Promise<unknown>[] = [];
  const response = await app.request(
    `${ISSUER}/api/v1/auth/direct/logout`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `authrim_session=${SESSION}` },
      body: JSON.stringify(body),
    },
    env(),
    {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    }
  );
  await Promise.all(pending);
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  withRefreshPort = false;
  refreshTokens.revokeUserFamilies.mockResolvedValue({ revoked: 2 });
  sessionStore.getSessionRpc.mockResolvedValue({
    id: SESSION,
    userId: 'user-1',
    tenantId: 'default',
    data: {},
  });
  sessionStore.invalidateSessionRpc.mockResolvedValue(true);
});

describe('Direct Auth logout on a runtime with ports', () => {
  it('refuses revoke_tokens with 400 before anything changes', async () => {
    const response = await logout({ client_id: 'app-1', revoke_tokens: true });
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      error_description: 'refresh_token_revocation_unavailable',
    });
    expect(sessionStore.getSessionRpc).not.toHaveBeenCalled();
    expect(sessionStore.invalidateSessionRpc).not.toHaveBeenCalled();
    expect(m.listRefreshTokenFamiliesByUser).not.toHaveBeenCalled();
    // The session cookie is kept.
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('ends the session through the sessions port without revoke_tokens', async () => {
    for (const body of [{}, { revoke_tokens: false }]) {
      vi.clearAllMocks();
      const response = await logout(body);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: true,
        message: 'Logged out successfully',
      });
      expect(sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(SESSION);
      expect(response.headers.getSetCookie().join('\n')).toMatch(/authrim_session=;/u);
      // The surface mounts no Native SSO: its setting is not read.
      expect(m.isNativeSSOEnabled).not.toHaveBeenCalled();
      expect(m.createAuditLog).toHaveBeenCalledTimes(1);
    }
  });
});

describe('Direct Auth logout with a refresh family port', () => {
  beforeEach(() => {
    withRefreshPort = true;
  });

  it('revokes every family of the user before ending the session', async () => {
    const response = await logout({ client_id: 'app-1', revoke_tokens: true });
    expect(response.status).toBe(200);
    expect(refreshTokens.revokeUserFamilies).toHaveBeenCalledWith({
      tenantId: 'default',
      userId: 'user-1',
      reason: 'direct_auth_revoke_tokens',
    });
    expect(refreshTokens.revokeUserFamilies.mock.invocationCallOrder[0]).toBeLessThan(
      sessionStore.invalidateSessionRpc.mock.invocationCallOrder[0]
    );
    expect(sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(SESSION);
    expect(refreshTokens.forFamily).not.toHaveBeenCalled();
    expect(m.listRefreshTokenFamiliesByUser).not.toHaveBeenCalled();
  });

  it('keeps the session and answers 503 when the families cannot be revoked', async () => {
    refreshTokens.revokeUserFamilies.mockRejectedValue(
      new Error('refresh_family_store_unavailable')
    );
    const response = await logout({ client_id: 'app-1', revoke_tokens: true });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'logout_unavailable' });
    expect(sessionStore.invalidateSessionRpc).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('revokes nothing on a logout that does not ask for it', async () => {
    const response = await logout({ client_id: 'app-1' });
    expect(response.status).toBe(200);
    expect(refreshTokens.revokeUserFamilies).not.toHaveBeenCalled();
  });
});
