import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { LambdaEvent } from 'hono/aws-lambda';
import { fetchAwsPasskeyIdpAuth } from '@authrim/ar-auth/aws-passkey-idp';
import { fetchAwsAdminApi } from '@authrim/ar-management/aws-admin-api';
import { fetchAwsAdminSignIn } from '@authrim/ar-auth/aws-admin-sign-in';
import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { fetchAwsDiscovery } from '@authrim/ar-discovery/aws-discovery';
import {
  createAwsSamlRuntime,
  type AwsFreshReadiness,
  type AwsTenantRuntime,
} from './http-runtime';
import { keepSqlState } from './logging/diagnostics';
import { withAwsRequestLog } from './logging/request-log';
import type { AwsHostLayout } from './ingress/host-map';
import type { AwsAdminRuntime } from './admin/admin-env';

vi.mock('@authrim/ar-management/aws-admin-api', () => ({
  isAwsAdminApiRoute: (method: string, path: string) =>
    method === 'GET' && path === '/api/admin/users',
  fetchAwsAdminApi: vi.fn(() => new Response('admin-api')),
}));
vi.mock('@authrim/ar-auth/aws-admin-sign-in', () => ({
  isAwsAdminSignInRoute: (method: string, path: string) =>
    method === 'GET' && path === '/api/admin/auth/methods',
  fetchAwsAdminSignIn: vi.fn(() => new Response('admin-sign-in')),
}));
vi.mock(
  '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer')
      >();
    return { ...original, runSamlDrCoveredOperation: vi.fn(original.runSamlDrCoveredOperation) };
  }
);

vi.mock('@authrim/ar-auth/aws-passkey-idp', () => ({
  isAwsPasskeyIdpAuthRoute: (method: string, path: string) =>
    method === 'GET' && path === '/api/auth/health',
  fetchAwsPasskeyIdpAuth: vi.fn((request: Request) => {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return Response.json(headers);
  }),
}));

function gatewayEvent(sourceIp = '203.0.113.8'): LambdaEvent {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/api/auth/health',
    rawQueryString: '',
    headers: {
      host: 'a.example.test',
      'cf-connecting-ip': '198.51.100.99',
      'x-forwarded-for': '198.51.100.99',
      'x-real-ip': '198.51.100.99',
      'true-client-ip': '198.51.100.99',
      'x-forwarded-host': 'b.example.test',
      'x-forwarded-proto': 'http',
      forwarded: 'for=198.51.100.99',
      'x-authrim-ui-proxy': 'login-ui',
      'x-authrim-browser-origin': 'https://b.example.test',
      'x-authrim-forwarded-host': 'b.example.test',
    },
    body: null,
    isBase64Encoded: false,
    requestContext: { domainName: 'a.example.test', http: { method: 'GET', sourceIp } },
  } as unknown as LambdaEvent;
}

function tenant(): AwsTenantRuntime {
  return {
    tenantId: 'tenant-a',
    origin: 'https://a.example.test',
    env: {
      DEFAULT_TENANT_ID: 'tenant-a',
      ISSUER_URL: 'https://a.example.test',
      SAML_RUNTIME_PORTS: {},
      AUTH_RUNTIME_PORTS: {},
      RUNTIME_DATA_PORTS: {},
      AUDIT_RUNTIME_PORTS: {},
      EVENT_RUNTIME_PORTS: {},
    } as Env,
    assertReady: vi.fn(async () => {}),
  };
}

describe('AWS trusted runtime ingress', () => {
  it.each(['disabled', 'external'] as const)(
    'does not serve embedded login or admin assets for %s login',
    async (mode) => {
      const configured = tenant();
      configured.ui = {
        components: { loginUi: false, adminUi: false },
        ui: {
          login:
            mode === 'external'
              ? {
                  mode,
                  baseUrl: 'https://login.example.test',
                  clientId: 'custom-login',
                  paths: { login: '/sign-in', reauth: '/reauth' },
                }
              : { mode },
          admin: { mode: 'external', baseUrl: 'https://admin.example.test' },
        },
      };
      const { app } = createAwsSamlRuntime({ tenants: [configured] });
      for (const path of ['/login', '/reauth', '/admin', '/sign-in']) {
        expect((await app.request(`https://a.example.test${path}`)).status).toBe(404);
      }
      expect(configured.assertReady).not.toHaveBeenCalled();
      expect((await app.request('https://a.example.test/health/ready')).status).toBe(200);
      if (mode === 'disabled')
        expect((await app.request('https://a.example.test/api/auth/health')).status).toBe(404);
    }
  );
  it('requires explicit adapters and matching issuer identity', () => {
    const missing = tenant();
    delete missing.env.RUNTIME_DATA_PORTS;
    expect(() => createAwsSamlRuntime({ tenants: [missing] })).toThrow(
      'aws_runtime_ports_required'
    );
    const mismatch = tenant();
    mismatch.env.ISSUER_URL = 'https://b.example.test';
    expect(() => createAwsSamlRuntime({ tenants: [mismatch] })).toThrow(
      'aws_tenant_environment_conflict'
    );
  });

  it('checks readiness before reporting ready and fails closed on unavailable data', async () => {
    const configured = tenant();
    const { app } = createAwsSamlRuntime({ tenants: [configured] });
    expect((await app.request('https://a.example.test/health/ready')).status).toBe(200);
    vi.mocked(configured.assertReady).mockRejectedValueOnce(new Error('database_offline'));
    const response = await app.request('https://a.example.test/health/ready');
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('database_offline');
  });

  it.each([
    ['https://unknown.example.test/health/ready', {}],
    ['http://a.example.test/health/ready', {}],
    ['https://a.example.test/health/ready', { 'x-tenant-id': 'tenant-b' }],
    ['https://a.example.test/health/ready', { host: 'b.example.test' }],
    ['https://a.example.test/api/admin/users', {}],
    ['https://a.example.test/saml/sp/acs', {}],
    ['https://a.example.test/saml/idp/slo', {}],
    ['https://a.example.test/token', {}],
  ])('rejects unsupported or untrusted request %s %j', async (url, headers) => {
    const configured = tenant();
    const { app } = createAwsSamlRuntime({ tenants: [configured] });
    expect((await app.request(url, { headers })).status).toBe(404);
    expect(configured.assertReady).not.toHaveBeenCalled();
  });

  it('lets the SAML sign-in cancel through to the IdP, past the readiness check', async () => {
    const configured = tenant();
    const { app } = createAwsSamlRuntime({ tenants: [configured] });
    const response = await app.request(
      'https://a.example.test/saml/idp/login-cancel?interaction_id=i&token=t'
    );
    // Past the route gate (outside API Gateway it stops at the ingress check, not a 404).
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
    expect(configured.assertReady).toHaveBeenCalled();
  });

  it('ignores forwarded host headers for tenant selection', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [tenant()] });
    expect(
      (
        await app.request('https://unknown.example.test/health/ready', {
          headers: { 'x-forwarded-host': 'a.example.test' },
        })
      ).status
    ).toBe(404);
  });

  it('replaces browser-supplied IP/proxy headers using the API Gateway integration context', async () => {
    const { handler } = createAwsSamlRuntime({ tenants: [tenant()] });
    const response = await handler(gatewayEvent());
    expect(response.statusCode).toBe(200);
    const headers = JSON.parse(response.body) as Record<string, string>;
    expect(headers['x-forwarded-for']).toBe('203.0.113.8');
    expect(headers['x-forwarded-proto']).toBe('https');
    for (const header of [
      'cf-connecting-ip',
      'x-real-ip',
      'true-client-ip',
      'x-forwarded-host',
      'forwarded',
      'x-authrim-ui-proxy',
      'x-authrim-browser-origin',
      'x-authrim-forwarded-host',
    ]) {
      expect(headers).not.toHaveProperty(header);
    }
  });

  it('drops a client-sent presented origin and login UI assertion, in any case or repeated', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [tenant()] });
    const headers = new Headers();
    headers.append(
      'X-Authrim-Presented-Origin',
      '{"kind":"present","origin":"https://a.example.test"}'
    );
    headers.append('x-authrim-presented-origin', '{"kind":"present","origin":"https://evil.test"}');
    headers.append('X-AUTHRIM-LOGIN-UI-ASSERTION', 'forged');
    const response = await app.request(
      'https://a.example.test/api/auth/health',
      { headers },
      { requestContext: { http: { sourceIp: '203.0.113.8' } } }
    );
    expect(response.status).toBe(200);
    const seen = await response.json<Record<string, string>>();
    expect(seen).not.toHaveProperty('x-authrim-presented-origin');
    expect(seen).not.toHaveProperty('x-authrim-login-ui-assertion');
    expect(seen['x-forwarded-for']).toBe('203.0.113.8');
  });

  it.each(['', 'not-an-ip', '203.0.113.8, 198.51.100.99'])(
    'rejects invalid gateway IP %s',
    async (ip) => {
      const { handler } = createAwsSamlRuntime({ tenants: [tenant()] });
      expect((await handler(gatewayEvent(ip))).statusCode).toBe(400);
    }
  );

  it('requires Gateway domain provenance instead of falling back to a supplied Host', async () => {
    const { handler } = createAwsSamlRuntime({ tenants: [tenant()] });
    const event = gatewayEvent();
    Reflect.deleteProperty(event.requestContext, 'domainName');
    expect((await handler(event)).statusCode).toBe(400);
  });

  it('does not trust headers when invoking the app outside the Gateway adapter', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [tenant()] });
    expect(
      (
        await app.request('https://a.example.test/api/auth/health', {
          headers: { 'x-forwarded-for': '203.0.113.8' },
        })
      ).status
    ).toBe(400);
  });

  it('awaits background writes, including work queued by other writes', async () => {
    let completed = false;
    vi.mocked(fetchAwsPasskeyIdpAuth).mockImplementationOnce((_request, _env, execution) => {
      execution.waitUntil(
        Promise.resolve().then(() => {
          execution.waitUntil(
            new Promise<void>((resolve) =>
              setTimeout(() => {
                completed = true;
                resolve();
              }, 1)
            )
          );
        })
      );
      return new Response('accepted');
    });
    const { handler } = createAwsSamlRuntime({ tenants: [tenant()] });
    expect((await handler(gatewayEvent())).statusCode).toBe(200);
    expect(completed).toBe(true);
  });

  it('fails the invocation when a background durable write fails', async () => {
    vi.mocked(fetchAwsPasskeyIdpAuth).mockImplementationOnce(async (_request, _env, execution) => {
      execution.waitUntil(Promise.reject(new Error('private database error')));
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      return new Response('accepted');
    });
    const { handler } = createAwsSamlRuntime({ tenants: [tenant()] });
    const response = await handler(gatewayEvent());
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private database');
  });
});

describe('AWS admin host routing', () => {
  const adminEnv = { ADMIN_API_MODE: 'read_only' } as unknown as Env;
  const gateway = { requestContext: { http: { sourceIp: '203.0.113.8' } } };

  function withAdmin(): AwsTenantRuntime {
    const admin: AwsAdminRuntime = {
      config: { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' },
      assertReady: vi.fn(async () => {}),
      rateLimit: { check: vi.fn() },
      env: vi.fn(() => adminEnv),
      isSetupClosed: vi.fn(async () => true),
      close: vi.fn(async () => {}),
    };
    return { ...tenant(), admin };
  }

  function delegated(): number {
    return (
      vi.mocked(fetchAwsAdminApi).mock.calls.length +
      vi.mocked(fetchAwsAdminSignIn).mock.calls.length
    );
  }

  beforeEach(() => {
    vi.mocked(fetchAwsAdminApi).mockClear();
    vi.mocked(fetchAwsAdminSignIn).mockClear();
    vi.mocked(runSamlDrCoveredOperation).mockClear();
  });

  it('serves no admin host without adminApi', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [tenant()] });
    for (const url of [
      'https://admin.example.test/api/admin/users',
      'https://a.example.test/api/admin/users',
      'https://a.example.test/api/admin/auth/methods',
    ]) {
      expect((await app.request(url, {}, gateway)).status).toBe(404);
    }
    expect(delegated()).toBe(0);
  });

  it('delegates admin routes on the console host with the admin Env, outside the DR wrapper', async () => {
    const configured = withAdmin();
    const { app } = createAwsSamlRuntime({ tenants: [configured] });
    const api = await app.request('https://admin.example.test/api/admin/users', {}, gateway);
    expect(await api.text()).toBe('admin-api');
    const signIn = await app.request(
      'https://admin.example.test/api/admin/auth/methods',
      {},
      gateway
    );
    expect(await signIn.text()).toBe('admin-sign-in');
    expect(vi.mocked(fetchAwsAdminApi).mock.calls[0][1]).toBe(adminEnv);
    expect(vi.mocked(fetchAwsAdminApi).mock.calls[0][3]).toBe('m0');
    expect(vi.mocked(fetchAwsAdminSignIn).mock.calls[0][1]).toBe(adminEnv);
    expect(runSamlDrCoveredOperation).not.toHaveBeenCalled();
    // Tenant requests still run inside it.
    const tenantRoute = await app.request('https://a.example.test/api/auth/health', {}, gateway);
    expect(tenantRoute.status).toBe(200);
    expect(runSamlDrCoveredOperation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runSamlDrCoveredOperation).mock.calls[0][0]).toBe(configured.env);
  });

  it('drops a client-sent presented origin before the console routes', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [withAdmin()] });
    const headers = new Headers();
    headers.append('X-Authrim-Presented-Origin', '{"kind":"present","origin":"https://x.test"}');
    headers.append('x-authrim-presented-origin', '{"kind":"present","origin":"https://y.test"}');
    headers.append('x-authrim-login-ui-assertion', 'forged');
    await app.request('https://admin.example.test/api/admin/users', { headers }, gateway);
    await app.request('https://admin.example.test/api/admin/auth/methods', { headers }, gateway);
    for (const request of [
      vi.mocked(fetchAwsAdminApi).mock.calls[0][0],
      vi.mocked(fetchAwsAdminSignIn).mock.calls[0][0],
    ]) {
      expect(request.headers.get('x-authrim-presented-origin')).toBeNull();
      expect(request.headers.get('x-authrim-login-ui-assertion')).toBeNull();
    }
  });

  it('serves no tenant route on the console host and no admin route on the tenant host', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [withAdmin()] });
    for (const path of ['/health/ready', '/api/auth/health', '/saml/idp/metadata', '/login']) {
      expect((await app.request(`https://admin.example.test${path}`, {}, gateway)).status).toBe(
        404
      );
    }
    for (const path of ['/api/admin/users', '/api/admin/auth/methods']) {
      expect((await app.request(`https://a.example.test${path}`, {}, gateway)).status).toBe(404);
    }
    expect(delegated()).toBe(0);
  });

  it('matches the console host as the URL parser normalises it, and nothing looser', async () => {
    const { app } = createAwsSamlRuntime({ tenants: [withAdmin()] });
    // Host names are case-insensitive; the parser lower-cases them before the lookup.
    expect(
      (await app.request('https://ADMIN.Example.test/api/admin/users', {}, gateway)).status
    ).toBe(200);
    for (const url of [
      'https://admin.example.test:8443/api/admin/users',
      'https://admin.example.test./api/admin/users',
      'http://admin.example.test/api/admin/users',
      'https://x.admin.example.test/api/admin/users',
    ]) {
      expect((await app.request(url, {}, gateway)).status).toBe(404);
    }
    expect(
      (
        await app.request(
          'https://a.example.test/api/admin/users',
          { headers: { 'x-forwarded-host': 'admin.example.test' } },
          gateway
        )
      ).status
    ).toBe(404);
    expect(delegated()).toBe(1);
  });

  it('refuses a console origin on a tenant host', () => {
    const configured = withAdmin();
    const admin = configured.admin as AwsAdminRuntime;
    configured.admin = {
      ...admin,
      config: { ...admin.config, origin: 'https://a.example.test' },
    };
    expect(() => createAwsSamlRuntime({ tenants: [configured] })).toThrow(
      'aws_tenant_inventory_invalid'
    );
  });
});

vi.mock('@authrim/ar-discovery/aws-discovery', async (importOriginal) => {
  const original = await importOriginal<typeof import('@authrim/ar-discovery/aws-discovery')>();
  return {
    ...original,
    fetchAwsDiscovery: vi.fn((request: Request) => {
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return Response.json({ url: request.url, headers });
    }),
  };
});

describe('AWS fresh environment ingress', () => {
  const VERIFY = 'V'.repeat(43);
  const PROXY = 'P'.repeat(43);
  const ISSUER = 'https://id.example.test';
  const SEPARATE: AwsHostLayout = {
    issuerOrigin: ISSUER,
    loginUiOrigin: 'https://login.example.test',
    adminUiOrigin: 'https://admin.example.test',
  };
  const SHARED: AwsHostLayout = {
    issuerOrigin: ISSUER,
    loginUiOrigin: ISSUER,
    adminUiOrigin: ISSUER,
  };
  const HOP = {
    'x-authrim-origin-verify': VERIFY,
    'cloudfront-viewer-address': '198.51.100.7:4433',
  };

  function freshTenant(layout: AwsHostLayout = SEPARATE): AwsTenantRuntime {
    return {
      tenantId: 'default',
      origin: layout.issuerOrigin,
      fresh: true,
      env: {
        DEFAULT_TENANT_ID: 'default',
        ISSUER_URL: layout.issuerOrigin,
        AUTH_RUNTIME_PORTS: {},
        RUNTIME_DATA_PORTS: {},
        AUDIT_RUNTIME_PORTS: {},
        EVENT_RUNTIME_PORTS: {},
        KEY_RUNTIME_PORTS: {},
        OIDC_PROTOCOL_SURFACE: {},
      } as unknown as Env,
      assertReady: vi.fn(async () => {}),
    };
  }

  function platform(layout: AwsHostLayout = SEPARATE) {
    const admin: AwsAdminRuntime = {
      config: { profile: 'm0', mode: 'read_only', origin: layout.adminUiOrigin },
      assertReady: vi.fn(async () => {}),
      rateLimit: { check: vi.fn() },
      env: vi.fn(() => ({ ADMIN_API_MODE: 'read_only' }) as unknown as Env),
      isSetupClosed: vi.fn(async () => true),
      close: vi.fn(async () => {}),
    };
    return { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } };
  }

  function runtime(
    layout: AwsHostLayout = SEPARATE,
    options: { tenant?: AwsTenantRuntime; readiness?: AwsFreshReadiness } = {}
  ) {
    return createAwsSamlRuntime({
      tenants: [options.tenant ?? freshTenant(layout)],
      platformAdmin: platform(layout),
      freshIngress: {
        layout,
        loginUiProxySecret: PROXY,
        ...(options.readiness ? { readiness: options.readiness } : {}),
      },
    });
  }

  async function json(response: Response) {
    return response.json<{ url: string; headers: Record<string, string> }>();
  }

  beforeEach(() => {
    vi.mocked(fetchAwsDiscovery).mockClear();
    vi.mocked(fetchAwsAdminApi).mockClear();
    vi.mocked(runSamlDrCoveredOperation).mockClear();
  });

  it('reads the provenance header before any other header', async () => {
    const { app } = runtime();
    const read: string[] = [];
    // Record each header read through a wrapper around the real implementation.
    const realGet = Headers.prototype.get;
    const realHas = Headers.prototype.has;
    const spyGet = vi.spyOn(Headers.prototype, 'get').mockImplementation(function (
      this: Headers,
      name: string
    ) {
      read.push(name.toLowerCase());
      return realGet.call(this, name);
    });
    const spyHas = vi.spyOn(Headers.prototype, 'has').mockImplementation(function (
      this: Headers,
      name: string
    ) {
      read.push(name.toLowerCase());
      return realHas.call(this, name);
    });
    try {
      const refused = new Request(`${ISSUER}/.well-known/jwks.json`, {
        headers: { 'x-tenant-id': 'default', 'cloudfront-viewer-address': '198.51.100.7:1' },
      });
      read.length = 0;
      const response = await app.fetch(refused);
      expect(response.status).toBe(403);
      // No other request header; the second read is the refusal's own Cache-Control.
      expect(read).toEqual(['x-authrim-origin-verify', 'cache-control']);

      const accepted = new Request(`${ISSUER}/.well-known/jwks.json`, {
        headers: { ...HOP, 'x-tenant-id': 'other' },
      });
      read.length = 0;
      expect((await app.fetch(accepted)).status).toBe(200);
      expect(read[0]).toBe('x-authrim-origin-verify');
      expect(read.indexOf('cloudfront-viewer-address')).toBe(1);
      // The tenant selector is never consulted: it is removed, not compared.
      expect(read).not.toContain('x-tenant-id');
    } finally {
      spyGet.mockRestore();
      spyHas.mockRestore();
    }
  });

  it('refuses direct API Gateway access and a wrong secret with 403', async () => {
    const { app } = runtime();
    for (const headers of [
      { 'cloudfront-viewer-address': '198.51.100.7:4433' },
      { ...HOP, 'x-authrim-origin-verify': 'W'.repeat(43) },
      { ...HOP, 'x-authrim-origin-verify': VERIFY.slice(1) },
    ]) {
      const response = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers });
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
    }
    expect(fetchAwsDiscovery).not.toHaveBeenCalled();
  });

  it('refuses a missing or spoofed viewer address with 400, never falling back to forwarded headers', async () => {
    const { app } = runtime();
    for (const viewer of [
      undefined,
      '198.51.100.7',
      'evil',
      '198.51.100.7:1, 10.0.0.1:2',
      '[198.51.100.7]:1',
    ]) {
      const headers: Record<string, string> = {
        'x-authrim-origin-verify': VERIFY,
        'x-forwarded-for': '198.51.100.7',
      };
      if (viewer !== undefined) headers['cloudfront-viewer-address'] = viewer;
      const response = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers });
      expect(response.status, String(viewer)).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'untrusted_ingress' });
    }
    expect(fetchAwsDiscovery).not.toHaveBeenCalled();
  });

  it('never lets a client-sent internal header reach the tenant handler', async () => {
    const { app } = runtime();
    const spoofed = {
      'x-authrim-presented-origin': JSON.stringify({
        kind: 'present',
        origin: 'https://evil.example.test',
        source: 'origin',
      }),
      'x-authrim-browser-origin': 'https://evil.example.test',
      'x-authrim-ui-proxy': 'login-ui',
      'x-tenant-id': 'default',
      'x-authrim-mode': 'admin',
      'x-authrim-mode-test': '1',
      'x-authrim-login-ui-assertion': 'forged.value',
      'x-authrim-original-host': 'login.example.test',
      'x-forwarded-for': '192.0.2.1',
      'x-forwarded-host': 'login.example.test',
      'x-real-ip': '192.0.2.1',
      forwarded: 'for=192.0.2.1',
    };
    const response = await app.request(`${ISSUER}/.well-known/openid-configuration`, {
      headers: { ...HOP, ...spoofed, origin: 'https://rp.example.test' },
    });
    expect(response.status).toBe(200);
    const seen = await json(response);
    expect(seen.url).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(seen.headers['x-forwarded-for']).toBe('198.51.100.7');
    expect(seen.headers['x-forwarded-proto']).toBe('https');
    expect(JSON.parse(seen.headers['x-authrim-presented-origin'])).toEqual({
      kind: 'present',
      origin: 'https://rp.example.test',
      source: 'origin',
    });
    for (const name of [
      'x-authrim-browser-origin',
      'x-authrim-ui-proxy',
      'x-tenant-id',
      'x-authrim-mode',
      'x-authrim-mode-test',
      'x-authrim-login-ui-assertion',
      'x-authrim-original-host',
      'x-forwarded-host',
      'x-real-ip',
      'forwarded',
      'x-authrim-origin-verify',
      'cloudfront-viewer-address',
    ]) {
      expect(seen.headers[name], name).toBeUndefined();
    }
    // The tenant handler runs inside the DR covered operation with the tenant's Env.
    expect(runSamlDrCoveredOperation).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for an unknown path or host without touching a handler', async () => {
    const tenant = freshTenant();
    const { app } = runtime(SEPARATE, { tenant });
    for (const url of [
      `${ISSUER}/unknown`,
      `${ISSUER}/saml/idp/metadata`,
      `${ISSUER}/login`,
      `${ISSUER}/.well-known/jwks.json/extra`,
      'https://other.example.test/.well-known/jwks.json',
      'https://id.example.test.evil.test/.well-known/jwks.json',
      'https://id.example.test:8443/.well-known/jwks.json',
      'https://login.example.test/.well-known/jwks.json',
    ]) {
      const response = await app.request(url, { headers: HOP });
      expect(response.status, url).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(
      (
        await app.request(`${ISSUER}/.well-known/jwks.json`, {
          method: 'POST',
          headers: HOP,
        })
      ).status
    ).toBe(404);
    expect(tenant.assertReady).not.toHaveBeenCalled();
    expect(fetchAwsDiscovery).not.toHaveBeenCalled();
  });

  it('serves admin paths on the admin host only, enforcing X-Tenant-Id and stripping untrusted headers', async () => {
    const { app } = runtime();
    for (const host of [ISSUER, 'https://login.example.test']) {
      expect((await app.request(`${host}/api/admin/users`, { headers: HOP })).status).toBe(404);
    }
    expect(fetchAwsAdminApi).not.toHaveBeenCalled();
    // Another tenant's X-Tenant-Id is rejected on the platform console host (API and readiness).
    for (const path of ['/api/admin/users', '/health/ready']) {
      const wrongTenant = await app.request(`https://admin.example.test${path}`, {
        headers: { ...HOP, 'x-tenant-id': 'other', 'x-authrim-mode': 'x' },
      });
      expect(wrongTenant.status, path).toBe(404);
      expect(await wrongTenant.json()).toEqual({ error: 'not_found' });
    }
    expect(fetchAwsAdminApi).not.toHaveBeenCalled();
    // The platform tenant's X-Tenant-Id (`default`, sent by the admin console) reaches the Admin API.
    const response = await app.request('https://admin.example.test/api/admin/users', {
      headers: { ...HOP, 'x-tenant-id': 'default', 'x-authrim-mode': 'x' },
    });
    expect(await response.text()).toBe('admin-api');
    const delegatedRequest = vi.mocked(fetchAwsAdminApi).mock.calls[0][0];
    expect(delegatedRequest.headers.get('x-tenant-id')).toBe('default');
    expect(delegatedRequest.headers.has('x-authrim-mode')).toBe(false);
    expect(delegatedRequest.headers.get('x-forwarded-for')).toBe('198.51.100.7');
    expect(runSamlDrCoveredOperation).not.toHaveBeenCalled();
    // On the admin host, the tenant routes are not served.
    expect(
      (await app.request('https://admin.example.test/.well-known/jwks.json', { headers: HOP }))
        .status
    ).toBe(404);
  });

  it('serves both sides on a host that has every role', async () => {
    const { app } = runtime(SHARED);
    expect(await (await app.request(`${ISSUER}/api/admin/users`, { headers: HOP })).text()).toBe(
      'admin-api'
    );
    expect((await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP })).status).toBe(
      200
    );
  });

  it('answers readiness through the readiness hook on the issuer host and the console on its own host', async () => {
    const readiness = vi.fn<AwsFreshReadiness>(async () => Response.json({ status: 'hook' }));
    const { app } = runtime(SEPARATE, { readiness });
    const issuer = await app.request(`${ISSUER}/health/ready`, {
      headers: { ...HOP, 'x-tenant-id': 'other' },
    });
    expect(await issuer.json()).toEqual({ status: 'hook' });
    expect(readiness).toHaveBeenCalledTimes(1);
    const input = readiness.mock.calls[0][0];
    expect(input.host.origin).toBe(ISSUER);
    expect(input.request.headers.has('x-tenant-id')).toBe(false);
    const admin = await app.request('https://admin.example.test/health/ready', { headers: HOP });
    expect(await admin.json()).toEqual({ status: 'ready' });
    expect(readiness).toHaveBeenCalledTimes(1);
    expect(
      (await app.request(`${ISSUER}/health/ready`, { method: 'POST', headers: HOP })).status
    ).toBe(404);
  });

  it('answers readiness by default from the console where it shares the host, else from the tenant', async () => {
    const shared = runtime(SHARED);
    expect(
      await (await shared.app.request(`${ISSUER}/health/ready`, { headers: HOP })).json()
    ).toEqual({
      status: 'ready',
    });
    const tenant = freshTenant();
    vi.mocked(tenant.assertReady).mockRejectedValueOnce(new Error('down'));
    const separate = runtime(SEPARATE, { tenant });
    const response = await separate.app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('logs one line for each way a tenant request fails, with the SQLSTATE and no driver text', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const refused = Object.assign(new Error('too many clients at db.internal'), {
        code: '53300',
      });
      const tenant = freshTenant();
      tenant.phase = { read: vi.fn(async () => 'enabled' as const) };
      const { app } = runtime(SEPARATE, { tenant });
      const get = () => app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });

      vi.mocked(tenant.phase.read).mockRejectedValueOnce(refused);
      expect((await get()).status).toBe(503);
      vi.mocked(tenant.assertReady).mockRejectedValueOnce(
        keepSqlState(new Error('aws_tenant_settings_unavailable'), refused)
      );
      expect((await get()).status).toBe(503);
      vi.mocked(fetchAwsDiscovery).mockImplementationOnce(() => {
        throw refused;
      });
      expect((await get()).status).toBe(503);

      const text = write.mock.calls.map(([line]) => String(line));
      expect(text.join('')).not.toContain('db.internal');
      const lines = text.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => [line.event, line.stage, line.tenantId, line.sqlState])).toEqual(
        ['phase', 'ready', 'handler'].map((stage) => [
          'authrim.aws_tenant_request_failure',
          stage,
          'default',
          '53300',
        ])
      );
      expect(lines[1].errorCode).toBe('aws_tenant_settings_unavailable');
      write.mockClear();
      expect((await get()).status).toBe(200);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('writes one request line naming the side that answered, refusals included', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const handler = withAwsRequestLog(runtime().handler);
      const send = (host: string, rawPath: string, headers: Record<string, string> = HOP) =>
        handler({
          version: '2.0',
          routeKey: '$default',
          rawPath,
          rawQueryString: '',
          headers: { host, ...headers },
          body: null,
          isBase64Encoded: false,
          requestContext: {
            requestId: 'request-1',
            domainName: host,
            http: { method: 'GET', sourceIp: '203.0.113.8' },
          },
        } as unknown as LambdaEvent);
      await send('id.example.test', '/.well-known/jwks.json');
      await send('id.example.test', '/api/auth/tenant-status');
      await send('admin.example.test', '/api/admin/users');
      await send('id.example.test', '/alice');
      await send('id.example.test', '/.well-known/jwks.json', {});
      const lines = write.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('authrim.aws_request'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => [line.side, line.route, line.status])).toEqual([
        ['tenant', '/.well-known/jwks.json', 200],
        ['ui-public', '/api/auth/tenant-status', expect.any(Number)],
        // The faked Admin API has no route list, so its paths stay masked.
        ['admin', '/api/admin/:id', 200],
        ['none', '/:id', 404],
        ['none', '/.well-known/jwks.json', 403],
      ]);
      expect(lines.every((line) => line.requestId === 'request-1')).toBe(true);
    } finally {
      write.mockRestore();
    }
  });

  it('keeps every failure out of caches, delegated ones included, and leaves successes alone', async () => {
    const actual = await vi.importActual<typeof import('@authrim/ar-discovery/aws-discovery')>(
      '@authrim/ar-discovery/aws-discovery'
    );
    vi.mocked(fetchAwsDiscovery).mockImplementationOnce(actual.fetchAwsDiscovery);
    const tenant = freshTenant();
    tenant.env = {
      ...tenant.env,
      OIDC_PROTOCOL_SURFACE: {
        version: 2,
        endpoints: ['discovery', 'jwks'],
        grantTypes: [],
        responseTypes: [],
        responseModes: [],
        subjectTypes: ['public'],
        tokenEndpointAuthMethods: [],
        requestObjects: { byValue: false },
        logout: [],
        features: [],
      },
    };
    const readiness = vi.fn<AwsFreshReadiness>(async () =>
      Response.json({ status: 'not_ready' }, { status: 503 })
    );
    const { app } = runtime(SEPARATE, { tenant, readiness });
    // The discovery mount's own 404 for an endpoint the surface does not declare.
    const undeclared = await app.request(`${ISSUER}/.well-known/webfinger`, { headers: HOP });
    expect(undeclared.status).toBe(404);
    expect(undeclared.headers.get('cache-control')).toBe('no-store');
    expect(await undeclared.json()).toEqual({ error: 'not_found' });
    // A failing readiness answer.
    const notReady = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(notReady.status).toBe(503);
    expect(notReady.headers.get('cache-control')).toBe('no-store');
    expect(await notReady.json()).toEqual({ status: 'not_ready' });
    // An admin handler's failure.
    vi.mocked(fetchAwsAdminApi).mockImplementationOnce(
      () => new Response('denied', { status: 401, headers: { 'x-kept': '1' } })
    );
    const denied = await app.request('https://admin.example.test/api/admin/users', {
      headers: HOP,
    });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(denied.headers.get('x-kept')).toBe('1');
    expect(await denied.text()).toBe('denied');
    // A delegate's own Cache-Control on a failure, and a success, are left as they came.
    vi.mocked(fetchAwsDiscovery).mockImplementationOnce(
      () => new Response('gone', { status: 410, headers: { 'Cache-Control': 'max-age=60' } })
    );
    const own = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });
    expect(own.status).toBe(410);
    expect(own.headers.get('cache-control')).toBe('max-age=60');
    vi.mocked(fetchAwsDiscovery).mockImplementationOnce(() => new Response('served'));
    const served = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });
    expect(served.status).toBe(200);
    expect(served.headers.has('cache-control')).toBe(false);
  });

  it('awaits background work of a tenant route, and an early rejection is never unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.mocked(fetchAwsDiscovery).mockImplementationOnce(async (_request, _env, execution) => {
        execution.waitUntil(Promise.reject(new Error('private write failure')));
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        return new Response('served');
      });
      const { app } = runtime();
      const failed = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });
      expect(failed.status).toBe(503);
      expect(await failed.text()).not.toContain('private');

      let completed = false;
      vi.mocked(fetchAwsDiscovery).mockImplementationOnce((_request, _env, execution) => {
        execution.waitUntil(
          new Promise<void>((resolve) =>
            setTimeout(() => {
              completed = true;
              resolve();
            }, 5)
          )
        );
        return new Response('served');
      });
      const served = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });
      expect(await served.text()).toBe('served');
      expect(completed).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('accepts a platform admin with a fresh tenant and refuses every other mix', () => {
    expect(() => runtime()).not.toThrow();
    // A restored tenant is never served next to the platform admin.
    expect(() =>
      createAwsSamlRuntime({
        tenants: [tenant()],
        platformAdmin: platform(),
        freshIngress: { layout: SEPARATE, loginUiProxySecret: PROXY },
      })
    ).toThrow('aws_tenant_inventory_invalid');
    // A fresh tenant needs the platform admin, and the layout, and vice versa.
    expect(() =>
      createAwsSamlRuntime({
        tenants: [freshTenant()],
        freshIngress: { layout: SEPARATE, loginUiProxySecret: PROXY },
      })
    ).toThrow('aws_tenant_inventory_invalid');
    expect(() =>
      createAwsSamlRuntime({ tenants: [freshTenant()], platformAdmin: platform() })
    ).toThrow('aws_tenant_inventory_invalid');
    expect(() =>
      createAwsSamlRuntime({
        tenants: [],
        platformAdmin: platform(),
        freshIngress: { layout: SEPARATE, loginUiProxySecret: PROXY },
      })
    ).toThrow('aws_tenant_inventory_invalid');
    expect(() =>
      createAwsSamlRuntime({
        tenants: [freshTenant(), freshTenant()],
        platformAdmin: platform(),
        freshIngress: { layout: SEPARATE, loginUiProxySecret: PROXY },
      })
    ).toThrow('aws_tenant_inventory_invalid');
    expect(() =>
      createAwsSamlRuntime({
        tenants: [freshTenant()],
        platformAdmin: platform(),
        freshIngress: { layout: SEPARATE, loginUiProxySecret: 'short' },
      })
    ).toThrow('aws_tenant_inventory_invalid');
  });

  it('requires the fresh tenant ports and identity', () => {
    for (const port of [
      'AUTH_RUNTIME_PORTS',
      'RUNTIME_DATA_PORTS',
      'AUDIT_RUNTIME_PORTS',
      'EVENT_RUNTIME_PORTS',
      'KEY_RUNTIME_PORTS',
      'OIDC_PROTOCOL_SURFACE',
    ] as const) {
      const missing = freshTenant();
      delete (missing.env as unknown as Record<string, unknown>)[port];
      expect(() => runtime(SEPARATE, { tenant: missing }), port).toThrow(
        'aws_runtime_ports_required'
      );
    }
    const withSaml = freshTenant();
    withSaml.env.SAML_RUNTIME_PORTS = {} as Env['SAML_RUNTIME_PORTS'];
    expect(() => runtime(SEPARATE, { tenant: withSaml })).toThrow(
      'aws_tenant_environment_conflict'
    );
    const otherIssuer = freshTenant();
    otherIssuer.env.ISSUER_URL = 'https://login.example.test';
    expect(() => runtime(SEPARATE, { tenant: otherIssuer })).toThrow(
      'aws_tenant_environment_conflict'
    );
    const otherId = { ...freshTenant(), tenantId: 'tenant-a' };
    expect(() => runtime(SEPARATE, { tenant: otherId })).toThrow('aws_tenant_environment_conflict');
    expect(() =>
      createAwsSamlRuntime({
        tenants: [freshTenant()],
        platformAdmin: platform({ ...SEPARATE, adminUiOrigin: 'https://console.example.test' }),
        freshIngress: { layout: SEPARATE, loginUiProxySecret: PROXY },
      })
    ).toThrow('aws_tenant_environment_conflict');
  });

  it('answers the console and its readiness, and none of the issuer paths, on a host the login UI shares', async () => {
    const UI = 'https://ui.example.test';
    const readiness = vi.fn<AwsFreshReadiness>(async () => Response.json({ side: 'tenant' }));
    const { app } = runtime(
      { issuerOrigin: ISSUER, loginUiOrigin: UI, adminUiOrigin: UI },
      { readiness }
    );
    expect((await app.request(`${UI}/api/admin/users`, { headers: HOP })).status).toBe(200);
    expect(fetchAwsAdminApi).toHaveBeenCalledTimes(1);
    // The console's own readiness, not the tenant's.
    expect((await app.request(`${UI}/health/ready`, { headers: HOP })).status).toBe(200);
    expect(readiness).not.toHaveBeenCalled();
    for (const path of ['/.well-known/openid-configuration', '/.well-known/jwks.json', '/token']) {
      const response = await app.request(`${UI}${path}`, { headers: HOP });
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(fetchAwsDiscovery).not.toHaveBeenCalled();
    // The issuer host has no console.
    expect((await app.request(`${ISSUER}/api/admin/users`, { headers: HOP })).status).toBe(404);
    expect(await (await app.request(`${ISSUER}/health/ready`, { headers: HOP })).json()).toEqual({
      side: 'tenant',
    });
  });
});
