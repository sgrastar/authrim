// A fresh environment through the Lambda entry: zero tenants only with a platform admin host,
// the console host (and its readiness) served, every other host refused as an unknown host is.
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { LambdaEvent } from 'hono/aws-lambda';
import { createAwsSamlRuntime, type AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminRuntime } from '../admin/admin-env';
import { createLazyAwsSamlLambdaHandler } from './lazy-lambda-handler';
import {
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
} from '../__tests__/fresh-tenant-fixture';

// The entry points are faked; admin-fresh-http.integration.test.ts runs the real ones.
vi.mock('@authrim/ar-management/aws-admin-api', () => ({
  isAwsAdminApiRoute: (method: string, path: string) =>
    method === 'GET' && path === '/api/admin/me/session',
  fetchAwsAdminApi: async () => Response.json({ via: 'api' }),
}));
vi.mock('@authrim/ar-auth/aws-admin-sign-in', () => ({
  isAwsAdminSignInRoute: (method: string, path: string) =>
    method === 'POST' && path === '/api/admin/auth/passkey/options',
  fetchAwsAdminSignIn: async () => Response.json({ via: 'sign-in' }),
}));
vi.mock('@authrim/ar-auth/aws-admin-setup', () => ({
  isAwsAdminSetupRoute: (method: string, path: string) =>
    method === 'POST' && path === '/api/admin/setup-token/verify',
  fetchAwsAdminSetup: async () => Response.json({ via: 'setup' }),
}));

const ADMIN_HOST = 'admin.example.test';
const VERIFY = 'V'.repeat(43);

function event(
  host: string,
  rawPath: string,
  options: { method?: string; headers?: Record<string, string>; viaCloudFront?: boolean } = {}
): LambdaEvent {
  const method = options.method ?? 'GET';
  // The console host is reached through CloudFront: the origin-verify header and viewer address.
  const hop =
    options.viaCloudFront === false
      ? {}
      : { 'x-authrim-origin-verify': VERIFY, 'cloudfront-viewer-address': '198.51.100.10:46532' };
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString: '',
    headers: {
      host,
      ...hop,
      ...(method === 'GET'
        ? {}
        : { origin: `https://${host}`, 'content-type': 'application/json' }),
      ...options.headers,
    },
    body: method === 'GET' ? null : '{}',
    isBase64Encoded: false,
    requestContext: { domainName: host, http: { method, sourceIp: '203.0.113.8' } },
  } as unknown as LambdaEvent;
}

function platformAdmin(
  options: { ready?: () => Promise<void>; setupClosed?: boolean; tenantId?: string } = {}
) {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0_setup', mode: 'read_only', origin: `https://${ADMIN_HOST}` },
    assertReady: vi.fn(options.ready ?? (async () => undefined)),
    rateLimit: {
      check: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: Date.now() / 1000 })),
    },
    env: vi.fn(() => ({}) as Env),
    isSetupClosed: vi.fn(async () => options.setupClosed ?? false),
    close: vi.fn(async () => undefined),
  };
  return {
    tenantId: options.tenantId ?? 'default',
    admin,
    ingress: { originVerifySecret: VERIFY },
  };
}

function tenant(): AwsTenantRuntime {
  return {
    tenantId: 'tenant-a',
    origin: 'https://tenant-a.example.test',
    env: {
      DEFAULT_TENANT_ID: 'tenant-a',
      ISSUER_URL: 'https://tenant-a.example.test',
      SAML_RUNTIME_PORTS: {},
      AUTH_RUNTIME_PORTS: {},
      RUNTIME_DATA_PORTS: {},
      AUDIT_RUNTIME_PORTS: {},
      EVENT_RUNTIME_PORTS: {},
    } as Env,
    assertReady: vi.fn(async () => undefined),
  };
}

async function body(response: unknown) {
  const value = response as { statusCode: number; body: string };
  return { status: value.statusCode, body: JSON.parse(value.body) as Record<string, unknown> };
}

describe('createAwsSamlRuntime with a platform admin host', () => {
  it('accepts zero tenants only together with a platform admin host', () => {
    expect(() => createAwsSamlRuntime({ tenants: [] })).toThrow('aws_tenant_inventory_required');
    expect(() =>
      createAwsSamlRuntime({ tenants: [], platformAdmin: platformAdmin() })
    ).not.toThrow();
    expect(() =>
      createAwsSamlRuntime({ tenants: [tenant()], platformAdmin: platformAdmin() })
    ).toThrow('aws_tenant_inventory_invalid');
  });

  it('refuses a platform admin host of another tenant or without an HTTPS origin', () => {
    expect(() =>
      createAwsSamlRuntime({ tenants: [], platformAdmin: platformAdmin({ tenantId: 'tenant-a' }) })
    ).toThrow('aws_tenant_inventory_invalid');
    const plain = platformAdmin();
    (plain.admin as { config: unknown }).config = {
      ...plain.admin.config,
      origin: 'http://admin.example.test',
    };
    expect(() => createAwsSamlRuntime({ tenants: [], platformAdmin: plain })).toThrow(
      'aws_tenant_inventory_invalid'
    );
  });
});

describe('fresh environment through the lazy Lambda handler', () => {
  function handler(platform = platformAdmin()) {
    const close = vi.fn(async () => undefined);
    const lambda = createLazyAwsSamlLambdaHandler({
      loadTenants: async () => ({ tenants: [], platformAdmin: platform, close }),
    });
    return { lambda, close, platform };
  }

  it('requires the admin readiness at startup and closes what it loaded when it fails', async () => {
    const { lambda, close, platform } = handler(
      platformAdmin({
        ready: async () => {
          throw new Error('aws_fresh_admin_schema_not_ready');
        },
      })
    );
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/health/ready')))).toEqual({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    });
    expect(platform.admin.assertReady).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('serves the console host: readiness, the Admin API, sign-in and setup', async () => {
    const { lambda, platform } = handler();
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/health/ready')))).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/api/admin/me/session')))).toEqual({
      status: 200,
      body: { via: 'api' },
    });
    expect(
      await body(
        await lambda.handler(
          event(ADMIN_HOST, '/api/admin/auth/passkey/options', { method: 'POST' })
        )
      )
    ).toEqual({ status: 200, body: { via: 'sign-in' } });
    expect(
      await body(
        await lambda.handler(event(ADMIN_HOST, '/api/admin/setup-token/verify', { method: 'POST' }))
      )
    ).toEqual({ status: 200, body: { via: 'setup' } });
    // The platform tenant's id is accepted; any other is refused.
    expect(
      (
        await body(
          await lambda.handler(
            event(ADMIN_HOST, '/api/admin/me/session', { headers: { 'x-tenant-id': 'default' } })
          )
        )
      ).status
    ).toBe(200);
    for (const path of ['/api/admin/me/session', '/health/ready'])
      expect(
        await body(
          await lambda.handler(event(ADMIN_HOST, path, { headers: { 'x-tenant-id': 'tenant-a' } }))
        )
      ).toEqual({ status: 404, body: { error: 'not_found' } });
    // Readiness is asked again on each readiness call.
    vi.mocked(platform.admin.assertReady).mockRejectedValueOnce(new Error('down'));
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/health/ready')))).toEqual({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    });
  });

  it('refuses every other host as an unknown host, and unknown console paths', async () => {
    const { lambda } = handler();
    for (const [host, path] of [
      ['tenant-a.example.test', '/health/ready'],
      ['tenant-a.example.test', '/saml/idp/metadata'],
      ['default.example.test', '/api/admin/me/session'],
      ['other.example.test', '/login'],
      [ADMIN_HOST, '/saml/idp/metadata'],
      [ADMIN_HOST, '/login'],
    ])
      expect(await body(await lambda.handler(event(host, path)))).toEqual({
        status: 404,
        body: { error: 'not_found' },
      });
  });

  it('refuses the console host reached without the CloudFront hop (straight to API Gateway)', async () => {
    const { lambda, platform } = handler();
    for (const path of ['/health/ready', '/api/admin/me/session'])
      expect(
        await body(await lambda.handler(event(ADMIN_HOST, path, { viaCloudFront: false })))
      ).toEqual({ status: 403, body: { error: 'untrusted_ingress' } });
    // A spoofed viewer address without the verify header changes nothing.
    expect(
      await body(
        await lambda.handler(
          event(ADMIN_HOST, '/api/admin/auth/passkey/options', {
            method: 'POST',
            viaCloudFront: false,
            headers: { 'cloudfront-viewer-address': '198.51.100.10:1' },
          })
        )
      )
    ).toEqual({ status: 403, body: { error: 'untrusted_ingress' } });
    expect(platform.admin.rateLimit.check).not.toHaveBeenCalled();
  });

  it('answers 404 on the setup routes once setup is closed', async () => {
    const { lambda } = handler(platformAdmin({ setupClosed: true }));
    expect(
      await body(
        await lambda.handler(event(ADMIN_HOST, '/api/admin/setup-token/verify', { method: 'POST' }))
      )
    ).toEqual({ status: 404, body: { error: 'not_found' } });
  });
});

describe('fresh environment with its tenant through the lazy Lambda handler', () => {
  const ISSUER_HOST = new URL(ISSUER).host;

  async function handler(phase?: 'bootstrapping' | 'prepared' | 'enabled') {
    const databases = await freshTenantDatabases();
    if (phase) await databases.prepare(phase);
    const fixture = freshTenantRuntime(databases);
    const core = {
      query: vi.spyOn(databases.coreEndUser, 'query'),
      queryOne: vi.spyOn(databases.coreEndUser, 'queryOne'),
    };
    const platform = platformAdmin({ setupClosed: true });
    const close = vi.fn(async () => undefined);
    const lambda = createLazyAwsSamlLambdaHandler({
      loadTenants: async () => ({
        tenants: [fixture.runtime],
        platformAdmin: platform,
        freshIngress: fixture.runtime.freshIngress,
        close,
      }),
    });
    return { lambda, databases, fixture, core, platform, close };
  }

  it('serves discovery and the sign-in endpoints on the issuer host of an enabled tenant, and 404 for other paths', async () => {
    const { lambda } = await handler('enabled');
    const discovery = await body(
      await lambda.handler(event(ISSUER_HOST, '/.well-known/openid-configuration'))
    );
    expect(discovery.status).toBe(200);
    expect(discovery.body.issuer).toBe(ISSUER);
    // The sign-in endpoints reach their handlers: a request without parameters is refused by the
    // endpoint itself, not by the router.
    const authorize = (await lambda.handler(event(ISSUER_HOST, '/authorize'))) as {
      statusCode: number;
      body: string;
    };
    expect(authorize.statusCode).toBe(400);
    expect(authorize.body).toContain('Invalid Authorization Request');
    expect(await body(await lambda.handler(event(ISSUER_HOST, '/userinfo')))).toEqual({
      status: 401,
      body: { error: 'invalid_request', error_description: 'Missing Authorization header' },
    });
    // The token endpoint takes POST only; the login UI is not served on the issuer host in this
    // layout; SAML, introspection, revocation and pushed requests are not served by this runtime.
    for (const path of ['/token', '/login', '/saml/idp/metadata', '/introspect', '/revoke', '/par'])
      expect(await body(await lambda.handler(event(ISSUER_HOST, path)))).toEqual({
        status: 404,
        body: { error: 'not_found' },
      });
    expect(await body(await lambda.handler(event(ISSUER_HOST, '/health/ready')))).toEqual({
      status: 200,
      body: { status: 'ready', admin: 'ready', tenant: 'ready' },
    });
  }, 60_000);

  it('starts and serves the console without waiting for the tenant, broken or not', async () => {
    const { lambda, fixture, core, databases } = await handler();
    // Nothing prepared: no phase row, no keys, no settings.
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/health/ready')))).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
    expect(core.query).not.toHaveBeenCalled();
    expect(core.queryOne).not.toHaveBeenCalled();
    expect(fixture.loginFlow).not.toHaveBeenCalled();
    expect(databases.kms.port.unwrapDataKey).not.toHaveBeenCalled();
    expect(await body(await lambda.handler(event(ADMIN_HOST, '/api/admin/me/session')))).toEqual({
      status: 200,
      body: { via: 'api' },
    });
    expect(
      await body(await lambda.handler(event(ISSUER_HOST, '/.well-known/openid-configuration')))
    ).toEqual({
      status: 503,
      body: { error: 'temporarily_unavailable', error_description: 'tenant_bootstrap_incomplete' },
    });
    // Enabled but broken (no signing keys): the tenant is unavailable, the console is not.
    const broken = await handler();
    await broken.databases.setPhase('enabled');
    expect(
      (await body(await broken.lambda.handler(event(ISSUER_HOST, '/.well-known/jwks.json')))).status
    ).toBe(503);
    expect(await body(await broken.lambda.handler(event(ADMIN_HOST, '/health/ready')))).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
    expect(await body(await broken.lambda.handler(event(ISSUER_HOST, '/health/ready')))).toEqual({
      status: 503,
      body: { status: 'unavailable', admin: 'ready', tenant: 'unavailable' },
    });
  }, 60_000);
});
