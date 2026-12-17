/**
 * Direct Auth logout on a runtime with ports and no refresh store: `revoke_tokens` is refused
 * before anything changes (the session is kept), a plain logout ends the session through the
 * sessions port, and no Native SSO setting is read where the surface does not mount it.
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

function env(): Env {
  return {
    ISSUER_URL: ISSUER,
    AUTH_RUNTIME_PORTS: {
      sessions: { newSessionId: vi.fn(), forSession: vi.fn(() => sessionStore) },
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
