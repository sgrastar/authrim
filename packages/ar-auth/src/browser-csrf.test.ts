// CSRF protection of the sign-in's browser routes: unchanged where the request's own Origin is the
// browser's (Cloudflare), and the ingress's presented-origin evidence against the tenant's login
// origin behind the AWS public host, with the login UI on the issuer host or on its own host.
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const m = vi.hoisted(() => ({ loginOrigin: vi.fn<() => Promise<string>>() }));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveTenantLoginOrigin: m.loginOrigin,
  getTenantIdFromContext: () => 'tenant-1',
}));

import { browserCsrfProtection, hasIngressOriginEvidence } from './browser-csrf';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const RP = 'https://rp.example.test';
const PRESENTED = 'x-authrim-presented-origin';

const ingressEnv = {
  ISSUER_URL: ISSUER,
  ALLOWED_ORIGINS: `${ISSUER},${LOGIN}`,
  AUTH_RUNTIME_PORTS: {},
  OIDC_PROTOCOL_SURFACE: { version: 2 },
} as unknown as Env;
const cloudflareEnv = { ISSUER_URL: ISSUER, ALLOWED_ORIGINS: ISSUER } as unknown as Env;

function appWith(options: Parameters<typeof browserCsrfProtection>[0] = {}) {
  const handler = vi.fn((c: { text: (body: string) => Response }) => c.text('handled'));
  const app = new Hono<{ Bindings: Env }>();
  app.use('/api/*', browserCsrfProtection(options));
  app.all('/api/x', handler as never);
  return { app, handler };
}

function presented(origin: string, source: 'origin' | 'referer' = 'origin') {
  return { [PRESENTED]: JSON.stringify({ kind: 'present', origin, source }) };
}

const post = (app: Hono<{ Bindings: Env }>, headers: Record<string, string>, env: Env) =>
  app.request(`${ISSUER}/api/x`, { method: 'POST', headers }, env);

beforeEach(() => {
  m.loginOrigin.mockReset();
});

describe('hasIngressOriginEvidence', () => {
  it('holds only with the auth ports and a declared surface together', () => {
    expect(hasIngressOriginEvidence(ingressEnv)).toBe(true);
    expect(hasIngressOriginEvidence(cloudflareEnv)).toBe(false);
    expect(hasIngressOriginEvidence({ AUTH_RUNTIME_PORTS: {} } as unknown as Env)).toBe(false);
    expect(hasIngressOriginEvidence({ OIDC_PROTOCOL_SURFACE: {} } as unknown as Env)).toBe(false);
  });
});

describe('without the ingress (Cloudflare)', () => {
  it("checks the request's own Origin and ignores a client-sent presented origin", async () => {
    const { app, handler } = appWith();
    expect((await post(app, { Origin: ISSUER }, cloudflareEnv)).status).toBe(200);
    expect(
      (
        await post(
          app,
          { Origin: 'https://evil.example.test', ...presented(ISSUER) },
          cloudflareEnv
        )
      ).status
    ).toBe(403);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(m.loginOrigin).not.toHaveBeenCalled();
  });

  it('accepts a registered client origin where the route allows one', async () => {
    const { app } = appWith({ additionalOrigin: async (_c, origin) => origin === RP });
    expect((await post(app, { Origin: RP }, cloudflareEnv)).status).toBe(200);
  });
});

describe.each([
  ['a separate login host', LOGIN],
  ['a login UI on the issuer host', ISSUER],
])('behind the ingress, with %s', (_name, loginOrigin) => {
  beforeEach(() => {
    m.loginOrigin.mockResolvedValue(loginOrigin);
  });

  it('accepts the login origin from the evidence, whatever the rebuilt Origin says', async () => {
    const { app, handler } = appWith();
    for (const source of ['origin', 'referer'] as const) {
      const response = await post(
        app,
        { Origin: ISSUER, ...presented(loginOrigin, source) },
        ingressEnv
      );
      expect(response.status, source).toBe(200);
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('refuses a foreign, the console or an absent browser origin with 403', async () => {
    const { app, handler } = appWith();
    const others = ['https://evil.example.test', 'https://admin.example.test'];
    if (loginOrigin !== ISSUER) others.push(ISSUER);
    for (const origin of others) {
      // The rebuilt Origin is the issuer's: it never stands in for the browser's.
      expect(
        (await post(app, { Origin: loginOrigin, ...presented(origin) }, ingressEnv)).status
      ).toBe(403);
    }
    expect((await post(app, { Origin: loginOrigin }, ingressEnv)).status).toBe(403);
    expect((await post(app, { [PRESENTED]: 'not json' }, ingressEnv)).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('accepts the issuer origin where the route is called from pages on the issuer host', async () => {
    const { app } = appWith({ issuerOrigin: true });
    expect((await post(app, presented(ISSUER), ingressEnv)).status).toBe(200);
    expect((await post(app, presented(loginOrigin), ingressEnv)).status).toBe(200);
    expect((await post(app, presented('https://evil.example.test'), ingressEnv)).status).toBe(403);
    // The rebuilt Origin alone is not the browser's.
    expect((await post(app, { Origin: ISSUER }, ingressEnv)).status).toBe(403);
  });

  it("accepts a registered client's origin where the route allows one", async () => {
    const { app } = appWith({ additionalOrigin: async (_c, origin) => origin === RP });
    expect((await post(app, presented(RP), ingressEnv)).status).toBe(200);
    expect((await post(app, presented('https://evil.example.test'), ingressEnv)).status).toBe(403);
  });

  it('lets safe methods through without resolving the login origin', async () => {
    const { app } = appWith();
    const response = await app.request(`${ISSUER}/api/x`, {}, ingressEnv);
    expect(response.status).toBe(200);
    expect(m.loginOrigin).not.toHaveBeenCalled();
  });
});

describe('behind the ingress, without a resolvable login origin', () => {
  it('answers 503 before the handler', async () => {
    m.loginOrigin.mockRejectedValue(new Error('tenant_login_origin_unavailable'));
    const { app, handler } = appWith();
    const response = await post(app, presented(LOGIN), ingressEnv);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'login_origin_unavailable',
    });
    expect(handler).not.toHaveBeenCalled();
  });
});
