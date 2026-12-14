import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { LambdaEvent } from 'hono/aws-lambda';
import type { AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminRuntime } from '../admin/admin-env';
import { createLazyAwsSamlLambdaHandler } from './lazy-lambda-handler';

// The two admin entry points are faked; admin-http.test.ts covers the routing in between.
vi.mock('@authrim/ar-management/aws-admin-api', () => ({
  isAwsAdminApiRoute: (method: string, path: string) =>
    method === 'GET' && path === '/api/admin/users',
  fetchAwsAdminApi: async () => Response.json({ via: 'api' }),
}));
vi.mock('@authrim/ar-auth/aws-admin-sign-in', () => ({
  isAwsAdminSignInRoute: () => false,
  fetchAwsAdminSignIn: async () => Response.json({ via: 'sign-in' }),
}));

const ADMIN_HOST = 'admin.example.test';

function gatewayEvent(host = 'tenant-a.example.test', rawPath = '/health/ready'): LambdaEvent {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString: '',
    headers: { host },
    body: null,
    isBase64Encoded: false,
    requestContext: {
      domainName: host,
      http: { method: 'GET', sourceIp: '203.0.113.8' },
    },
  } as unknown as LambdaEvent;
}
const adminEvent = () => gatewayEvent(ADMIN_HOST, '/api/admin/users');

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

function adminTenant(adminReady: () => Promise<void> = async () => undefined) {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0', mode: 'read_only', origin: `https://${ADMIN_HOST}` },
    assertReady: vi.fn(adminReady),
    rateLimit: { check: vi.fn() },
    env: vi.fn(() => ({}) as Env),
    isSetupClosed: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
  };
  return { ...tenant(), admin };
}

/** The structured stderr lines this module wrote, parsed. */
function captureLog() {
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return {
    lines: () =>
      write.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('authrim.aws_startup_tenant_readiness_failure'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    restore: () => write.mockRestore(),
  };
}

describe('lazy AWS SAML Lambda handler', () => {
  it('loads once for concurrent invocations and closes its tenant resources', async () => {
    const closeTenants = vi.fn(async () => undefined);
    const loadTenants = vi.fn(async () => ({ tenants: [tenant()], close: closeTenants }));
    const runtime = createLazyAwsSamlLambdaHandler({ loadTenants });
    const responses = await Promise.all([
      runtime.handler(gatewayEvent()),
      runtime.handler(gatewayEvent()),
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(loadTenants).toHaveBeenCalledTimes(1);
    await runtime.close();
    expect(closeTenants).toHaveBeenCalledTimes(1);
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(503);
  });

  it('fails closed on loader error and retries a later invocation', async () => {
    const loadTenants = vi
      .fn()
      .mockRejectedValueOnce(new Error('private_connector_detail'))
      .mockResolvedValue({ tenants: [tenant()], close: async () => undefined });
    const runtime = createLazyAwsSamlLambdaHandler({ loadTenants });
    const rejected = await runtime.handler(gatewayEvent());
    expect(rejected.statusCode).toBe(503);
    expect(rejected.body).not.toContain('private_connector_detail');
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(200);
    expect(loadTenants).toHaveBeenCalledTimes(2);
    await runtime.close();
  });

  it('closes resources when the loaded tenant inventory is invalid', async () => {
    const closeTenants = vi.fn(async () => undefined);
    const runtime = createLazyAwsSamlLambdaHandler({
      loadTenants: async () => ({ tenants: [], close: closeTenants }),
    });
    const response = await runtime.handler(gatewayEvent());
    expect(response.statusCode).toBe(503);
    expect(closeTenants).toHaveBeenCalledOnce();
    await runtime.close();
  });
});

describe('cold start readiness of tenants with and without an Admin API', () => {
  it('fails initialization when a tenant without an Admin API is not ready', async () => {
    const log = captureLog();
    const closeTenants = vi.fn(async () => undefined);
    const notReady = tenant();
    vi.mocked(notReady.assertReady).mockRejectedValue(new Error('saml_idp_not_ready'));
    const loadTenants = vi.fn(async () => ({ tenants: [notReady], close: closeTenants }));
    const runtime = createLazyAwsSamlLambdaHandler({ loadTenants });
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(503);
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(503);
    // Each failed initialization closes its resources and the next invocation loads again.
    expect(loadTenants).toHaveBeenCalledTimes(2);
    expect(closeTenants).toHaveBeenCalledTimes(2);
    expect(log.lines()).toEqual([]);
    log.restore();
    await runtime.close();
  });

  it("serves the console when only the tenant's own readiness fails, and logs it once", async () => {
    const log = captureLog();
    const withAdmin = adminTenant();
    let samlReady = false;
    vi.mocked(withAdmin.assertReady).mockImplementation(async () => {
      if (!samlReady) throw new Error('saml_idp_runtime_provider_unavailable');
    });
    const loadTenants = vi.fn(async () => ({ tenants: [withAdmin], close: async () => {} }));
    const runtime = createLazyAwsSamlLambdaHandler({ loadTenants });

    const admin = await runtime.handler(adminEvent());
    expect(admin.statusCode).toBe(200);
    expect(JSON.parse(admin.body)).toEqual({ via: 'api' });
    // Tenant requests stay closed: http-runtime checks the tenant's readiness per request.
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(503);
    expect(log.lines()).toEqual([
      expect.objectContaining({
        level: 'ERROR',
        tenantId: 'tenant-a',
        errorName: 'Error',
        errorCode: 'saml_idp_runtime_provider_unavailable',
      }),
    ]);

    // Recovery without a restart: the next tenant request passes its own check.
    samlReady = true;
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(200);
    expect(loadTenants).toHaveBeenCalledOnce();
    expect(log.lines()).toHaveLength(1);
    log.restore();
    await runtime.close();
  });

  it('logs only a named error code, never a free-form message', async () => {
    const log = captureLog();
    const withAdmin = adminTenant();
    vi.mocked(withAdmin.assertReady).mockRejectedValue(new Error('SELECT secret FROM private'));
    const runtime = createLazyAwsSamlLambdaHandler({
      loadTenants: async () => ({ tenants: [withAdmin], close: async () => {} }),
    });
    expect((await runtime.handler(adminEvent())).statusCode).toBe(200);
    const [line] = log.lines();
    expect(line).not.toHaveProperty('errorCode');
    expect(JSON.stringify(line)).not.toContain('private');
    log.restore();
    await runtime.close();
  });

  it('fails initialization when the admin readiness of a tenant with an Admin API fails', async () => {
    const log = captureLog();
    const closeTenants = vi.fn(async () => undefined);
    const withAdmin = adminTenant(async () => {
      throw new Error('aws_runtime_schema_incomplete');
    });
    const loadTenants = vi.fn(async () => ({ tenants: [withAdmin], close: closeTenants }));
    const runtime = createLazyAwsSamlLambdaHandler({ loadTenants });
    expect((await runtime.handler(adminEvent())).statusCode).toBe(503);
    expect((await runtime.handler(gatewayEvent())).statusCode).toBe(503);
    expect(loadTenants).toHaveBeenCalledTimes(2);
    expect(closeTenants).toHaveBeenCalledTimes(2);
    expect(log.lines()).toEqual([]);
    log.restore();
    await runtime.close();
  });
});
