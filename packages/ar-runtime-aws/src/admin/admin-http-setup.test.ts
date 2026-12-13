// The `m0_setup` route profile on the admin host: the three setup-token routes, behind the same
// outer checks as sign-in, their own rate limit and the per-request closure check.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { fetchAwsAdminApi, isAwsAdminApiRoute } from '@authrim/ar-management/aws-admin-api';
import { fetchAwsAdminSignIn, isAwsAdminSignInRoute } from '@authrim/ar-auth/aws-admin-sign-in';
import { fetchAwsAdminSetup, isAwsAdminSetupRoute } from '@authrim/ar-auth/aws-admin-setup';
import type { AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminApiRouteProfile } from './admin-api-config';
import type { AwsAdminRuntime } from './admin-env';
import { fetchAwsAdminRequest } from './admin-http';

function echo(via: string) {
  return (request: Request) =>
    Response.json({ via, method: request.method, headers: Object.fromEntries(request.headers) });
}

const API = new Set(['GET /api/admin/users']);
const SIGN_IN = new Set(['POST /api/admin/auth/passkey/options']);
const SETUP_ROUTES = [
  '/api/admin/setup-token/verify',
  '/api/admin/setup-token/passkey/options',
  '/api/admin/setup-token/passkey/complete',
];
const SETUP = new Set(SETUP_ROUTES.map((path) => `POST ${path}`));
function fakeMatcher(routes: Set<string>) {
  return (method: string, path: string) =>
    method === 'OPTIONS'
      ? [...routes].some((route) => route.slice(route.indexOf(' ') + 1) === path)
      : routes.has(`${method} ${path}`);
}
vi.mock('@authrim/ar-management/aws-admin-api', () => ({
  isAwsAdminApiRoute: vi.fn(),
  fetchAwsAdminApi: vi.fn(),
}));
vi.mock('@authrim/ar-auth/aws-admin-sign-in', () => ({
  isAwsAdminSignInRoute: vi.fn(),
  fetchAwsAdminSignIn: vi.fn(),
}));
vi.mock('@authrim/ar-auth/aws-admin-setup', () => ({
  isAwsAdminSetupRoute: vi.fn(),
  fetchAwsAdminSetup: vi.fn(),
}));

const ADMIN = 'https://admin.example.test';
const adminEnv = {
  ADMIN_API_MODE: 'read_only',
  ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'enabled',
} as unknown as Env;

function memoryRateLimit() {
  const counts = new Map<string, number>();
  return {
    check: vi.fn(
      async (input: {
        tenantId?: string;
        key: string;
        maxRequests: number;
        windowSeconds: number;
      }) => {
        const key = `${input.tenantId ?? 'global'}\n${input.key}`;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return {
          allowed: count <= input.maxRequests,
          remaining: Math.max(0, input.maxRequests - count),
          resetAt: Math.floor(Date.now() / 1000) + input.windowSeconds,
        };
      }
    ),
  };
}

function adminTenant(profile: AwsAdminApiRouteProfile = 'm0_setup', closed = false) {
  const admin: AwsAdminRuntime = {
    config: { profile, mode: 'read_only', origin: ADMIN },
    assertReady: vi.fn(async () => {}),
    rateLimit: memoryRateLimit(),
    env: vi.fn(() => adminEnv),
    isSetupClosed: vi.fn(async () => closed),
    close: vi.fn(async () => {}),
  };
  return {
    tenantId: 'tenant-a',
    origin: 'https://a.example.test',
    env: { DEFAULT_TENANT_ID: 'tenant-a' } as unknown as Env,
    admin,
    assertReady: vi.fn(async () => {}),
  } satisfies AwsTenantRuntime;
}

function post(path: string, headers: Record<string, string> = { origin: ADMIN }) {
  return { method: 'POST', headers, body: '{}' };
}

function call(
  path: string,
  init: RequestInit = post(path),
  tenant = adminTenant(),
  sourceIp: string | undefined = '203.0.113.8'
) {
  return fetchAwsAdminRequest(new Request(`${ADMIN}${path}`, init), tenant, sourceIp);
}

function delegated(): number {
  return (
    vi.mocked(fetchAwsAdminApi).mock.calls.length +
    vi.mocked(fetchAwsAdminSignIn).mock.calls.length +
    vi.mocked(fetchAwsAdminSetup).mock.calls.length
  );
}

let stderr: MockInstance<typeof process.stderr.write>;
beforeEach(() => {
  vi.mocked(isAwsAdminApiRoute).mockReset().mockImplementation(fakeMatcher(API));
  vi.mocked(isAwsAdminSignInRoute).mockReset().mockImplementation(fakeMatcher(SIGN_IN));
  vi.mocked(isAwsAdminSetupRoute).mockReset().mockImplementation(fakeMatcher(SETUP));
  vi.mocked(fetchAwsAdminApi).mockReset().mockImplementation(echo('api'));
  vi.mocked(fetchAwsAdminSignIn).mockReset().mockImplementation(echo('sign-in'));
  vi.mocked(fetchAwsAdminSetup).mockReset().mockImplementation(echo('setup'));
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => stderr.mockRestore());

describe('m0_setup routes on the admin host', () => {
  it.each(SETUP_ROUTES)('delegates POST %s to the setup entry with the admin Env', async (path) => {
    const tenant = adminTenant();
    const response = await call(path, post(path), tenant);
    expect(await response.json()).toMatchObject({ via: 'setup' });
    const [request, env, execution] = vi.mocked(fetchAwsAdminSetup).mock.calls[0];
    expect(env).toBe(adminEnv);
    expect(new URL(request.url).pathname).toBe(path);
    expect(typeof execution.waitUntil).toBe('function');
    expect(tenant.admin.isSetupClosed).toHaveBeenCalledTimes(1);
    expect(fetchAwsAdminSignIn).not.toHaveBeenCalled();
    expect(fetchAwsAdminApi).not.toHaveBeenCalled();
  });

  it('asks again on every request while setup is open', async () => {
    const tenant = adminTenant();
    for (const path of SETUP_ROUTES) await call(path, post(path), tenant);
    expect(tenant.admin.isSetupClosed).toHaveBeenCalledTimes(3);
  });

  it.each(SETUP_ROUTES)('answers 404 for POST %s once setup is closed', async (path) => {
    const tenant = adminTenant('m0_setup', true);
    const response = await call(path, post(path), tenant);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(delegated()).toBe(0);
  });

  it('answers 404 for a setup preflight once closed and passes it while open', async () => {
    const init = {
      method: 'OPTIONS',
      headers: { origin: ADMIN, 'access-control-request-method': 'POST' },
    };
    expect((await call(SETUP_ROUTES[0], init, adminTenant('m0_setup', true))).status).toBe(404);
    const open = await call(SETUP_ROUTES[0], init, adminTenant());
    expect(await open.json()).toMatchObject({ via: 'setup', method: 'OPTIONS' });
  });

  it('answers 503 without details when the closure check fails', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.admin.isSetupClosed).mockRejectedValueOnce(
      new Error('postgres://owner:secret@db.internal/admin')
    );
    const response = await call(SETUP_ROUTES[2], post(SETUP_ROUTES[2]), tenant);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('secret');
    expect(delegated()).toBe(0);
    const line = JSON.parse(String(stderr.mock.calls[0][0])) as Record<string, unknown>;
    expect(line).toMatchObject({ stage: 'setup_state', tenantId: 'tenant-a' });
    expect(line).not.toHaveProperty('errorCode');
  });

  it('does not ask before the admin side is ready', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.admin.assertReady).mockRejectedValueOnce(new Error('database_offline'));
    expect((await call(SETUP_ROUTES[0], post(SETUP_ROUTES[0]), tenant)).status).toBe(503);
    expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
  });

  it('serves the m0 Admin API and sign-in unchanged, without the closure check', async () => {
    const tenant = adminTenant('m0_setup', true);
    const api = await call('/api/admin/users', { headers: {} }, tenant);
    expect(await api.json()).toMatchObject({ via: 'api' });
    expect(vi.mocked(fetchAwsAdminApi).mock.calls[0][3]).toBe('m0');
    expect(vi.mocked(isAwsAdminApiRoute)).toHaveBeenCalledWith('GET', '/api/admin/users', 'm0');
    const signIn = await call('/api/admin/auth/passkey/options', undefined, tenant);
    expect(await signIn.json()).toMatchObject({ via: 'sign-in' });
    expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/api/admin/setup-token/generate'],
    ['GET', '/api/admin/setup-token/verify'],
    ['PUT', '/api/admin/setup-token/verify'],
    ['POST', '/api/admin/setup-token/verify/'],
    ['POST', '/api/admin/setup-token/%76erify'],
    ['POST', '/api/admin/invitations/redeem'],
  ])('answers 404 for %s %s', async (method, path) => {
    const tenant = adminTenant();
    const response = await call(path, { method, headers: { origin: ADMIN } }, tenant);
    expect(response.status).toBe(404);
    expect(delegated()).toBe(0);
    expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
  });

  describe('outer checks, before any database read', () => {
    it.each([
      ['no Origin', {}],
      ['another Origin', { origin: 'https://a.example.test' }],
      ['a null Origin', { origin: 'null' }],
    ])('refuses %s with 403', async (_label, headers) => {
      const tenant = adminTenant();
      const response = await call(SETUP_ROUTES[0], post(SETUP_ROUTES[0], headers), tenant);
      expect(response.status).toBe(403);
      expect(delegated()).toBe(0);
      expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
      expect(tenant.admin.rateLimit.check).not.toHaveBeenCalled();
    });

    it('refuses an Authorization header with 401', async () => {
      const tenant = adminTenant();
      const response = await call(
        SETUP_ROUTES[2],
        post(SETUP_ROUTES[2], { origin: ADMIN, authorization: 'Bearer x' }),
        tenant
      );
      expect(response.status).toBe(401);
      expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'not-an-ip'])('needs the gateway source IP (%j)', async (ip) => {
      const tenant = adminTenant();
      const response = await fetchAwsAdminRequest(
        new Request(`${ADMIN}${SETUP_ROUTES[0]}`, post(SETUP_ROUTES[0])),
        tenant,
        ip
      );
      expect(response.status).toBe(400);
      expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
    });

    it('refuses another host or tenant with 404', async () => {
      const variants: Array<Record<string, string>> = [
        { origin: ADMIN, 'x-tenant-id': 'tenant-b' },
        { origin: ADMIN, host: 'a.example.test' },
      ];
      for (const headers of variants) {
        const tenant = adminTenant();
        expect((await call(SETUP_ROUTES[0], post(SETUP_ROUTES[0], headers), tenant)).status).toBe(
          404
        );
        expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
      }
    });

    it('replaces forwarding headers with the gateway source IP (recorded as used_ip)', async () => {
      await call(
        SETUP_ROUTES[2],
        post(SETUP_ROUTES[2], {
          origin: ADMIN,
          'x-forwarded-for': '198.51.100.1',
          'cf-connecting-ip': '198.51.100.2',
          'x-authrim-ui-proxy': '1',
        })
      );
      const forwarded = new Headers(vi.mocked(fetchAwsAdminSetup).mock.calls[0][0].headers);
      expect(forwarded.get('x-forwarded-for')).toBe('203.0.113.8');
      expect(forwarded.has('cf-connecting-ip')).toBe(false);
      expect(forwarded.has('x-authrim-ui-proxy')).toBe(false);
    });
  });

  describe('setup rate limit', () => {
    it('serves 10 setup POSTs per source IP a minute under its own key, then 429', async () => {
      const tenant = adminTenant();
      for (let index = 0; index < 10; index += 1) {
        const path = SETUP_ROUTES[index % 3];
        expect((await call(path, post(path), tenant)).status).toBe(200);
      }
      const limited = await call(SETUP_ROUTES[0], post(SETUP_ROUTES[0]), tenant);
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: 'rate_limit_exceeded' });
      const retryAfter = Number(limited.headers.get('Retry-After'));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect(vi.mocked(fetchAwsAdminSetup)).toHaveBeenCalledTimes(10);
      expect(tenant.admin.isSetupClosed).toHaveBeenCalledTimes(10);
      expect(vi.mocked(tenant.admin.rateLimit.check).mock.calls[0][0]).toEqual({
        tenantId: 'tenant-a',
        key: 'aws-admin-setup:ip:203.0.113.8',
        windowSeconds: 60,
        maxRequests: 10,
      });
      // Sign-in keeps its own budget.
      const signIn = await call('/api/admin/auth/passkey/options', undefined, tenant);
      expect(signIn.status).toBe(200);
      expect(vi.mocked(tenant.admin.rateLimit.check).mock.calls.at(-1)?.[0].key).toBe(
        'aws-admin-sign-in:ip:203.0.113.8'
      );
    });

    it('answers 503 and does not delegate when the limiter fails', async () => {
      const tenant = adminTenant();
      vi.mocked(tenant.admin.rateLimit.check).mockRejectedValueOnce(new Error('boom'));
      expect((await call(SETUP_ROUTES[0], post(SETUP_ROUTES[0]), tenant)).status).toBe(503);
      expect(delegated()).toBe(0);
      expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
    });
  });
});

describe('m0 profile', () => {
  it.each(SETUP_ROUTES)('answers 404 for POST %s without the setup entry', async (path) => {
    const tenant = adminTenant('m0');
    const response = await call(path, post(path), tenant);
    expect(response.status).toBe(404);
    expect(isAwsAdminSetupRoute).not.toHaveBeenCalled();
    expect(delegated()).toBe(0);
    expect(tenant.admin.isSetupClosed).not.toHaveBeenCalled();
    expect(tenant.admin.rateLimit.check).not.toHaveBeenCalled();
  });
});
