/**
 * The browser-origin check on POST /logout as the app wires it: behind the AWS ingress the
 * browser's own origin must be the login UI's, the issuer's (the confirmation page posts back) or
 * a registered app's, with the login UI on the issuer host or on its own host. Without the
 * ingress nothing is added: the route keeps relying on its double-submit confirmation token.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context, Next } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const m = vi.hoisted(() => ({
  loginOrigin: vi.fn<() => Promise<string>>(),
  handler: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  getTenantSettingsDocument: vi.fn(async () => null),
  resolveTenantLoginOrigin: m.loginOrigin,
  resolveAuthCorePersistenceAdapterFromEnv: vi.fn(async () => ({
    query: async () => [
      { redirect_uris: '["https://rp.example.test/callback"]', registry_origin: null },
    ],
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn(),
    close: vi.fn(),
  })),
  requestContextMiddleware: vi.fn(() => async (context: Context, next: Next) => {
    context.set('tenantId', 'default');
    await next();
  }),
}));

vi.mock('../logout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../logout')>()),
  frontChannelLogoutHandler: m.handler,
}));

import app from '../index';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const RP = 'https://rp.example.test';
const PRESENTED = 'x-authrim-presented-origin';

const ingressEnv = {
  ISSUER_URL: ISSUER,
  ALLOWED_ORIGINS: ISSUER,
  AUTH_RUNTIME_PORTS: {},
  OIDC_PROTOCOL_SURFACE: { version: 2 },
} as unknown as Env;
const cloudflareEnv = { ISSUER_URL: ISSUER, ALLOWED_ORIGINS: ISSUER } as unknown as Env;

const execution = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

function send(method: string, headers: Record<string, string>, env: Env) {
  return app.fetch(
    new Request(`${ISSUER}/logout`, {
      method,
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      ...(method === 'POST' ? { body: 'confirmation_token=x' } : {}),
    }),
    env,
    execution
  );
}

function presented(origin: string) {
  return { [PRESENTED]: JSON.stringify({ kind: 'present', origin, source: 'origin' }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.handler.mockImplementation((c: { text: (body: string) => Response }) => c.text('handled'));
});

describe('POST /logout without the ingress (Cloudflare)', () => {
  it('adds no origin check: a foreign or absent Origin reaches the handler', async () => {
    const cases: Record<string, string>[] = [{ Origin: 'https://evil.example.test' }, {}];
    for (const headers of cases) {
      const response = await send('POST', headers, cloudflareEnv);
      expect(await response.text()).toBe('handled');
    }
    expect(m.loginOrigin).not.toHaveBeenCalled();
  });
});

describe.each([
  ['a separate login host', LOGIN],
  ['a login UI on the issuer host', ISSUER],
])('POST /logout behind the ingress, with %s', (_name, loginOrigin) => {
  beforeEach(() => {
    m.loginOrigin.mockResolvedValue(loginOrigin);
  });

  it('accepts the login UI, the issuer (its confirmation page) and a registered app', async () => {
    for (const origin of [loginOrigin, ISSUER, RP]) {
      const response = await send('POST', { Origin: ISSUER, ...presented(origin) }, ingressEnv);
      expect(await response.text(), origin).toBe('handled');
    }
    expect(m.handler).toHaveBeenCalledTimes(3);
  });

  it('refuses a foreign or an absent browser origin with 403 before the handler', async () => {
    for (const headers of [
      { Origin: ISSUER, ...presented('https://evil.example.test') },
      { Origin: ISSUER },
    ]) {
      expect((await send('POST', headers, ingressEnv)).status).toBe(403);
    }
    expect(m.handler).not.toHaveBeenCalled();
  });

  it('lets the GET navigation from an app through (it only shows the confirmation page)', async () => {
    const response = await send('GET', {}, ingressEnv);
    expect(await response.text()).toBe('handled');
    expect(m.loginOrigin).not.toHaveBeenCalled();
  });
});
