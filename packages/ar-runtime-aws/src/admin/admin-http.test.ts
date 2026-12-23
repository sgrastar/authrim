import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { fetchAwsAdminApi, isAwsAdminApiRoute } from '@authrim/ar-management/aws-admin-api';
import { fetchAwsAdminSignIn, isAwsAdminSignInRoute } from '@authrim/ar-auth/aws-admin-sign-in';
import type { AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminRuntime } from './admin-env';
import {
  fetchAwsAdminReadiness,
  fetchAwsAdminRequest,
  indexAwsAdminHosts,
  indexAwsPlatformAdminHost,
  parseViewerAddress,
} from './admin-http';

function echo(via: string) {
  return (request: Request) =>
    Response.json({ via, method: request.method, headers: Object.fromEntries(request.headers) });
}

/** Exact-match fakes of the two entry points; the real matchers have their own tests. */
const API = new Set(['GET /api/admin/users', 'POST /api/admin/logout']);
const SIGN_IN = new Set(['POST /api/admin/auth/passkey/options', 'GET /api/admin/auth/methods']);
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

const ADMIN = 'https://admin.example.test';
const adminEnv = { ADMIN_API_MODE: 'read_only' } as unknown as Env;
const tenantEnv = { DEFAULT_TENANT_ID: 'tenant-a' } as unknown as Env;

/** An in-memory fixed-window store with the RateLimitStore contract (resetAt in epoch seconds). */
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

function adminTenant() {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
    assertReady: vi.fn(async () => {}),
    rateLimit: memoryRateLimit(),
    env: vi.fn(() => adminEnv),
    isSetupClosed: vi.fn(async () => true),
    close: vi.fn(async () => {}),
  };
  return {
    tenantId: 'tenant-a',
    origin: 'https://a.example.test',
    env: tenantEnv,
    admin,
    assertReady: vi.fn(async () => {}),
  } satisfies AwsTenantRuntime;
}

function call(path: string, init: RequestInit = {}, tenant = adminTenant()) {
  return fetchAwsAdminRequest(new Request(`${ADMIN}${path}`, init), tenant, '203.0.113.8');
}

function delegated(): number {
  return (
    vi.mocked(fetchAwsAdminApi).mock.calls.length + vi.mocked(fetchAwsAdminSignIn).mock.calls.length
  );
}

beforeEach(() => {
  vi.mocked(isAwsAdminApiRoute).mockReset().mockImplementation(fakeMatcher(API));
  vi.mocked(isAwsAdminSignInRoute).mockReset().mockImplementation(fakeMatcher(SIGN_IN));
  vi.mocked(fetchAwsAdminApi).mockReset().mockImplementation(echo('api'));
  vi.mocked(fetchAwsAdminSignIn).mockReset().mockImplementation(echo('sign-in'));
});

describe('AWS admin request routing', () => {
  it('delegates an Admin API route with the admin Env and the configured profile', async () => {
    const tenant = adminTenant();
    const response = await call('/api/admin/users', {}, tenant);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ via: 'api' });
    const [request, env, execution, profile] = vi.mocked(fetchAwsAdminApi).mock.calls[0];
    expect(env).toBe(adminEnv);
    expect(env).not.toBe(tenantEnv);
    expect(profile).toBe('m0');
    expect(typeof execution.waitUntil).toBe('function');
    expect(new URL(request.url).pathname).toBe('/api/admin/users');
    expect(vi.mocked(isAwsAdminApiRoute)).toHaveBeenCalledWith('GET', '/api/admin/users', 'm0');
    expect(tenant.admin.assertReady).toHaveBeenCalled();
    // The tenant's own readiness includes the SAML login checks; admin requests do not use it.
    expect(tenant.assertReady).not.toHaveBeenCalled();
  });

  it('delegates a sign-in route with the admin Env', async () => {
    const response = await call('/api/admin/auth/passkey/options', {
      method: 'POST',
      headers: { origin: ADMIN },
    });
    expect(await response.json()).toMatchObject({ via: 'sign-in' });
    expect(vi.mocked(fetchAwsAdminSignIn).mock.calls[0][1]).toBe(adminEnv);
    expect(fetchAwsAdminApi).not.toHaveBeenCalled();
  });

  it('passes a preflight from the console to the entry point that owns the path', async () => {
    const response = await call('/api/admin/logout', {
      method: 'OPTIONS',
      headers: { origin: ADMIN, 'access-control-request-method': 'POST' },
    });
    expect(await response.json()).toMatchObject({ via: 'api', method: 'OPTIONS' });
  });

  it.each([
    ['GET', '/health/ready'],
    ['GET', '/saml/idp/metadata'],
    ['GET', '/api/auth/health'],
    ['GET', '/login'],
    ['GET', '/token'],
    ['POST', '/api/admin/users'],
    ['GET', '/api/admin/clients'],
    ['OPTIONS', '/api/admin/clients'],
  ])('answers %s %s with 404 on the admin host', async (method, path) => {
    const response = await call(path, { method, headers: { origin: ADMIN } });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(delegated()).toBe(0);
  });

  it.each([
    '/api/admin/%75sers',
    '/api/admin/users/',
    '/API/admin/users',
    '/api/Admin/users',
    '//api/admin/users',
    '/api//admin/users',
    '/api/admin/users%2e',
    '/api/admin%2Fusers',
  ])('hands the raw path %s to the matchers unchanged and does not delegate it', async (path) => {
    const response = await call(path);
    expect(response.status).toBe(404);
    expect(vi.mocked(isAwsAdminApiRoute)).toHaveBeenCalledWith('GET', path, 'm0');
    expect(delegated()).toBe(0);
  });

  describe('Origin', () => {
    it('lets a GET without Origin through', async () => {
      expect((await call('/api/admin/users')).status).toBe(200);
    });

    it('lets the console origin through', async () => {
      expect((await call('/api/admin/users', { headers: { origin: ADMIN } })).status).toBe(200);
      expect(
        (await call('/api/admin/logout', { method: 'POST', headers: { origin: ADMIN } })).status
      ).toBe(200);
    });

    it.each([
      'https://a.example.test',
      'https://evil.example.test',
      'http://admin.example.test',
      'https://admin.example.test:8443',
      'https://ADMIN.example.test',
      'https://admin.example.test/',
      'null',
    ])('refuses the Origin %s', async (origin) => {
      for (const [path, method] of [
        ['/api/admin/users', 'GET'],
        ['/api/admin/logout', 'POST'],
        ['/api/admin/logout', 'OPTIONS'],
      ]) {
        const response = await call(path, { method, headers: { origin } });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'access_denied' });
      }
      expect(delegated()).toBe(0);
    });

    it.each([
      ['POST', '/api/admin/logout'],
      ['POST', '/api/admin/auth/passkey/options'],
      ['OPTIONS', '/api/admin/users'],
    ])('requires Origin on %s %s', async (method, path) => {
      expect((await call(path, { method })).status).toBe(403);
      expect(delegated()).toBe(0);
    });
  });

  it.each(['Bearer token', 'bearer token', 'BEARER token', 'Basic dXNlcjpwYXNz', 'DPoP token', ''])(
    'refuses Authorization %j with 401',
    async (authorization) => {
      const response = await call('/api/admin/users', { headers: { authorization } });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_token' });
      expect(delegated()).toBe(0);
    }
  );

  it('drops trust, mode and forwarding headers and keeps the console headers', async () => {
    const response = await call('/api/admin/users', {
      headers: {
        'cf-connecting-ip': '198.51.100.99',
        'true-client-ip': '198.51.100.99',
        'x-real-ip': '198.51.100.99',
        'x-forwarded-for': '198.51.100.99',
        'x-forwarded-host': 'b.example.test',
        'x-forwarded-proto': 'http',
        forwarded: 'for=198.51.100.99',
        'x-authrim-ui-proxy': 'login-ui',
        'x-authrim-browser-origin': 'https://b.example.test',
        'x-authrim-forwarded-host': 'b.example.test',
        'x-authrim-admin-ui-api-mode': 'cross-site-proxy-bff',
        'x-authrim-forwarded-origin': 'https://b.example.test',
        cookie: 'authrim_admin_session=s1',
        'x-tenant-id': 'tenant-a',
        'idempotency-key': 'k1',
        accept: 'application/json',
      },
    });
    const { headers } = await response.json<{ headers: Record<string, string> }>();
    for (const header of [
      'cf-connecting-ip',
      'true-client-ip',
      'x-real-ip',
      'x-forwarded-host',
      'forwarded',
      'x-authrim-ui-proxy',
      'x-authrim-browser-origin',
      'x-authrim-forwarded-host',
      'x-authrim-admin-ui-api-mode',
      'x-authrim-forwarded-origin',
    ]) {
      expect(headers).not.toHaveProperty(header);
    }
    expect(headers['x-forwarded-for']).toBe('203.0.113.8');
    expect(headers['x-forwarded-proto']).toBe('https');
    expect(headers).toMatchObject({
      cookie: 'authrim_admin_session=s1',
      'x-tenant-id': 'tenant-a',
      'idempotency-key': 'k1',
      accept: 'application/json',
    });
  });

  it.each([
    [{ 'x-tenant-id': 'tenant-b' }],
    [{ host: 'a.example.test' }],
    [{ host: 'admin.example.test:8443' }],
  ])('answers 404 for the untrusted request headers %j', async (headers) => {
    expect((await call('/api/admin/users', { headers })).status).toBe(404);
    expect(delegated()).toBe(0);
  });

  it.each([undefined, '', 'not-an-ip'])('needs the gateway source IP (%j)', async (sourceIp) => {
    const response = await fetchAwsAdminRequest(
      new Request(`${ADMIN}/api/admin/users`),
      adminTenant(),
      sourceIp
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
    expect(delegated()).toBe(0);
  });

  it('answers 503 without details when the admin Env cannot be built', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.admin.env).mockImplementation(() => {
      throw new Error('postgres://owner:secret@db.internal/admin');
    });
    const response = await call('/api/admin/users', {}, tenant);
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ error: 'temporarily_unavailable' });
    expect(body).not.toContain('secret');
    expect(delegated()).toBe(0);
  });

  it('is served while the tenant SAML readiness fails', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.assertReady).mockRejectedValue(new Error('aws_login_flow_feature_disabled'));
    expect((await call('/api/admin/users', {}, tenant)).status).toBe(200);
  });

  it('answers 503 when the admin side is not ready or the entry point throws', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.admin.assertReady).mockRejectedValueOnce(new Error('database_offline'));
    expect((await call('/api/admin/users', {}, tenant)).status).toBe(503);
    expect(tenant.admin.env).not.toHaveBeenCalled();
    vi.mocked(fetchAwsAdminApi).mockRejectedValueOnce(new Error('private database error'));
    const response = await call('/api/admin/users', {}, tenant);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private');
  });

  it('awaits background work and fails the request when it fails', async () => {
    let completed = false;
    vi.mocked(fetchAwsAdminApi).mockImplementationOnce((_request, _env, execution) => {
      execution.waitUntil(
        new Promise<void>((resolve) =>
          setTimeout(() => {
            completed = true;
            resolve();
          }, 1)
        )
      );
      return new Response('ok');
    });
    expect((await call('/api/admin/users')).status).toBe(200);
    expect(completed).toBe(true);
    vi.mocked(fetchAwsAdminApi).mockImplementationOnce((_request, _env, execution) => {
      execution.waitUntil(Promise.reject(new Error('private write error')));
      return new Response('ok');
    });
    expect((await call('/api/admin/users')).status).toBe(503);
  });
});

describe('admin sign-in rate limit', () => {
  function signIn(tenant: ReturnType<typeof adminTenant>, sourceIp = '203.0.113.8') {
    return fetchAwsAdminRequest(
      new Request(`${ADMIN}/api/admin/auth/passkey/options`, {
        method: 'POST',
        headers: { origin: ADMIN },
      }),
      tenant,
      sourceIp
    );
  }

  it('serves 20 sign-in POSTs per source IP a minute and answers 429 after', async () => {
    const tenant = adminTenant();
    for (let index = 0; index < 20; index += 1) {
      expect((await signIn(tenant)).status).toBe(200);
    }
    const refused = await signIn(tenant);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'rate_limit_exceeded' });
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    // Not delegated: no challenge is written, no admin Env is built for it.
    expect(fetchAwsAdminSignIn).toHaveBeenCalledTimes(20);
    expect(tenant.admin.env).toHaveBeenCalledTimes(20);
    const input = vi.mocked(tenant.admin.rateLimit.check).mock.calls[0][0];
    expect(input).toEqual({
      tenantId: 'tenant-a',
      key: 'aws-admin-sign-in:ip:203.0.113.8',
      windowSeconds: 60,
      maxRequests: 20,
    });
  });

  it('counts each source IP separately', async () => {
    const tenant = adminTenant();
    for (let index = 0; index < 21; index += 1) await signIn(tenant, '203.0.113.8');
    expect((await signIn(tenant, '203.0.113.8')).status).toBe(429);
    expect((await signIn(tenant, '2001:db8::1')).status).toBe(200);
  });

  it('answers 503 and does not delegate when the limiter fails', async () => {
    const tenant = adminTenant();
    vi.mocked(tenant.admin.rateLimit.check).mockRejectedValueOnce(new Error('pool_exhausted'));
    expect((await signIn(tenant)).status).toBe(503);
    expect(delegated()).toBe(0);
  });

  it('does not limit GET routes or refused requests', async () => {
    const tenant = adminTenant();
    expect((await call('/api/admin/auth/methods', {}, tenant)).status).toBe(200);
    expect((await call('/api/admin/users', {}, tenant)).status).toBe(200);
    expect((await call('/api/admin/auth/passkey/options', { method: 'POST' }, tenant)).status).toBe(
      403
    );
    expect(tenant.admin.rateLimit.check).not.toHaveBeenCalled();
  });
});

describe('admin request failure diagnostics', () => {
  function logged(write: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
    return write.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
  }

  it('logs the stage and a safe error identifier, never the message of an arbitrary error', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const tenant = adminTenant();
      vi.mocked(tenant.admin.env).mockImplementation(() => {
        throw new Error('postgres://owner:secret@db.internal/admin');
      });
      expect((await call('/api/admin/users', {}, tenant)).status).toBe(503);
      expect(String(write.mock.calls[0][0])).not.toContain('secret');
      expect(String(write.mock.calls[0][0])).not.toContain('postgres');
      expect(logged(write)[0]).toMatchObject({
        level: 'ERROR',
        event: 'authrim.aws_admin_request_failure',
        stage: 'env',
        tenantId: 'tenant-a',
        errorName: 'Error',
      });
      expect(logged(write)[0]).not.toHaveProperty('errorCode');

      write.mockClear();
      vi.mocked(tenant.admin.assertReady).mockRejectedValueOnce(
        new Error('aws_snapshot_not_ready')
      );
      await call('/api/admin/users', {}, tenant);
      expect(logged(write)[0]).toMatchObject({
        stage: 'ready',
        errorCode: 'aws_snapshot_not_ready',
      });

      write.mockClear();
      vi.mocked(tenant.admin.assertReady).mockRejectedValueOnce(
        Object.assign(new Error('sorry, too many clients already'), { code: '53300' })
      );
      await call('/api/admin/users', {}, tenant);
      expect(logged(write)[0]).toMatchObject({ stage: 'ready', sqlState: '53300' });
      expect(String(write.mock.calls[0][0])).not.toContain('too many clients');

      write.mockClear();
      vi.mocked(tenant.admin.env).mockImplementation(() => adminEnv);
      vi.mocked(fetchAwsAdminApi).mockRejectedValueOnce(
        new TypeError('Cannot read x of undefined')
      );
      await call('/api/admin/users', {}, tenant);
      expect(logged(write)[0]).toMatchObject({ stage: 'handler', errorName: 'TypeError' });
      expect(logged(write)[0]).not.toHaveProperty('errorCode');

      write.mockClear();
      vi.mocked(fetchAwsAdminApi).mockImplementationOnce((_request, _env, execution) => {
        execution.waitUntil(Promise.reject(new Error('audit_write_failed')));
        return new Response('ok');
      });
      await call('/api/admin/users', {}, tenant);
      expect(logged(write)[0]).toMatchObject({
        stage: 'background',
        errorCode: 'audit_write_failed',
      });
    } finally {
      write.mockRestore();
    }
  });
});

describe('admin host inventory', () => {
  function tenants(...list: AwsTenantRuntime[]) {
    return new Map(list.map((tenant) => [new URL(tenant.origin).host, tenant]));
  }

  it('indexes the console host only for tenants that set adminApi', () => {
    const withAdmin = adminTenant();
    const without = { ...adminTenant(), origin: 'https://b.example.test', admin: undefined };
    const hosts = indexAwsAdminHosts(tenants(withAdmin, without));
    expect([...hosts.keys()]).toEqual(['admin.example.test']);
    expect(hosts.get('admin.example.test')).toBe(withAdmin);
  });

  it('refuses a console host that is a tenant host, on any port', () => {
    const tenant = adminTenant();
    const other = { ...adminTenant(), origin: 'https://admin.example.test:8443', admin: undefined };
    expect(() => indexAwsAdminHosts(tenants(tenant, other))).toThrow(
      'aws_tenant_inventory_invalid'
    );
  });

  it('refuses two tenants with the same console host', () => {
    const first = adminTenant();
    const second = { ...adminTenant(), origin: 'https://b.example.test' };
    expect(() => indexAwsAdminHosts(tenants(first, second))).toThrow(
      'aws_tenant_inventory_invalid'
    );
  });
});

describe('admin ingress behind CloudFront (origin-verify and viewer address)', () => {
  const VERIFY = 'V'.repeat(43);
  function ingressTenant() {
    return { ...adminTenant(), ingress: { originVerifySecret: VERIFY } };
  }
  function signIn(
    tenant: ReturnType<typeof ingressTenant>,
    headers: Record<string, string>,
    sourceIp = '130.176.0.1'
  ) {
    return fetchAwsAdminRequest(
      new Request(`${ADMIN}/api/admin/auth/passkey/options`, {
        method: 'POST',
        headers: { origin: ADMIN, ...headers },
      }),
      tenant,
      sourceIp
    );
  }
  const viaCloudFront = (address = '198.51.100.10:46532') => ({
    'x-authrim-origin-verify': VERIFY,
    'cloudfront-viewer-address': address,
  });

  it('refuses a missing or wrong origin-verify header before any other processing', async () => {
    const cases: Record<string, string>[] = [
      {},
      { 'x-authrim-origin-verify': 'W'.repeat(43) },
      { 'x-authrim-origin-verify': VERIFY.slice(1) },
      { 'x-authrim-origin-verify': `${VERIFY}x` },
      // A viewer address alone (spoofed, straight to API Gateway) is not enough.
      { 'cloudfront-viewer-address': '198.51.100.10:46532' },
    ];
    for (const headers of cases) {
      const tenant = ingressTenant();
      const response = await signIn(tenant, headers);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
      expect(tenant.admin.rateLimit.check).not.toHaveBeenCalled();
      expect(tenant.admin.env).not.toHaveBeenCalled();
    }
    // Even an unknown host or path is refused by the hop check first (no provenance probing).
    const tenant = ingressTenant();
    const other = await fetchAwsAdminRequest(
      new Request('https://elsewhere.example.test/nothing'),
      tenant,
      '130.176.0.1'
    );
    expect(other.status).toBe(403);
    const ready = await fetchAwsAdminReadiness(new Request(`${ADMIN}/health/ready`), tenant);
    expect(ready.status).toBe(403);
    expect(tenant.admin.assertReady).not.toHaveBeenCalled();
    expect(delegated()).toBe(0);
  });

  it('uses the viewer address for the rate-limit key and x-forwarded-for, never the source IP', async () => {
    const tenant = ingressTenant();
    const response = await signIn(tenant, viaCloudFront());
    expect(response.status).toBe(200);
    expect(vi.mocked(tenant.admin.rateLimit.check).mock.calls[0][0].key).toBe(
      'aws-admin-sign-in:ip:198.51.100.10'
    );
    const seen = await response.json<{ headers: Record<string, string> }>();
    expect(seen.headers['x-forwarded-for']).toBe('198.51.100.10');
    // Both hop headers are stripped before the shared app sees the request.
    expect(seen.headers).not.toHaveProperty('x-authrim-origin-verify');
    expect(seen.headers).not.toHaveProperty('cloudfront-viewer-address');
    // IPv6 as CloudFront writes it (no brackets) and bracketed.
    const v6 = await signIn(tenant, viaCloudFront('2001:db8::1:46532'));
    expect((await v6.json<{ headers: Record<string, string> }>()).headers['x-forwarded-for']).toBe(
      '2001:db8::1'
    );
    expect(vi.mocked(tenant.admin.rateLimit.check).mock.calls[1][0].key).toBe(
      'aws-admin-sign-in:ip:2001:db8::1'
    );
    // Two administrators behind the same edge address keep separate budgets.
    for (let index = 0; index < 20; index += 1)
      await signIn(tenant, viaCloudFront('203.0.113.9:1000'));
    expect((await signIn(tenant, viaCloudFront('203.0.113.9:1000'))).status).toBe(429);
    expect((await signIn(tenant, viaCloudFront('203.0.113.10:1000'))).status).toBe(200);
  });

  it('refuses a missing or malformed viewer address with a valid verify header', async () => {
    for (const address of [
      undefined,
      '',
      '198.51.100.10',
      '198.51.100.10:0',
      '198.51.100.10:70000',
      '198.51.100.10:443, 203.0.113.1:443',
      '[198.51.100.10]:443',
      'example.test:443',
      '999.1.1.1:443',
    ]) {
      const tenant = ingressTenant();
      const headers: Record<string, string> = { 'x-authrim-origin-verify': VERIFY };
      if (address !== undefined) headers['cloudfront-viewer-address'] = address;
      const response = await signIn(tenant, headers, '203.0.113.8');
      expect(response.status, address).toBe(400);
      expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
      expect(tenant.admin.rateLimit.check).not.toHaveBeenCalled();
    }
    expect(delegated()).toBe(0);
  });

  it('parses the viewer address forms', () => {
    expect(parseViewerAddress('198.51.100.10:46532')).toBe('198.51.100.10');
    expect(parseViewerAddress('2001:db8::1:46532')).toBe('2001:db8::1');
    expect(parseViewerAddress('[2001:db8::1]:46532')).toBe('2001:db8::1');
    expect(parseViewerAddress('::ffff:198.51.100.10:443')).toBe('::ffff:198.51.100.10');
    expect(parseViewerAddress(null)).toBeUndefined();
    // Without a port the last group is taken as the port and the rest is not an address.
    expect(parseViewerAddress('2001:db8::1')).toBeUndefined();
  });

  it('a host without ingress keeps API Gateway source IP behaviour and ignores the hop headers', async () => {
    const tenant = adminTenant();
    const response = await fetchAwsAdminRequest(
      new Request(`${ADMIN}/api/admin/auth/passkey/options`, {
        method: 'POST',
        headers: { origin: ADMIN, 'cloudfront-viewer-address': '198.51.100.10:1' },
      }),
      tenant,
      '203.0.113.8'
    );
    expect(response.status).toBe(200);
    expect(vi.mocked(tenant.admin.rateLimit.check).mock.calls[0][0].key).toBe(
      'aws-admin-sign-in:ip:203.0.113.8'
    );
  });

  it('a platform admin host requires an ingress secret of the right shape', () => {
    const { admin } = adminTenant();
    expect(() => indexAwsPlatformAdminHost({ tenantId: 'default', admin })).toThrow(
      'aws_tenant_inventory_invalid'
    );
    expect(() =>
      indexAwsPlatformAdminHost({
        tenantId: 'default',
        admin,
        ingress: { originVerifySecret: 'short' },
      })
    ).toThrow('aws_tenant_inventory_invalid');
    expect(
      indexAwsPlatformAdminHost({
        tenantId: 'default',
        admin,
        ingress: { originVerifySecret: VERIFY },
      }).size
    ).toBe(1);
  });
});
