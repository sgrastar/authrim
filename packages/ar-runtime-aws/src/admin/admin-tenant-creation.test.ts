import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { fetchAwsAdminApi, isAwsAdminApiRoute } from '@authrim/ar-management/aws-admin-api';
import type { AwsAdminDatabases } from './admin-env';
import { createAwsFreshAdminEnv, type CreateAwsFreshAdminEnvInput } from './admin-fresh-env';
import { fetchAwsAdminRequest, type AwsAdminHost } from './admin-http';
import { createAwsSamlRuntime } from '../http-runtime';
import { createAwsSingleStoreTenantProvisioning } from '../control/local-tenant-provisioning';
import {
  createAwsTenantRuntimeProvisioner,
  tenantSubdomainOriginOf,
} from './admin-tenant-provisioner';
import { AWS_ROUTE_INVENTORY } from '../ingress/route-inventory';
import { AWS_RUNTIME_STAGE, isServedAtStage } from '../stage';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';

vi.mock('@authrim/ar-management/aws-admin-api', () => ({
  isAwsAdminApiRoute: vi.fn(),
  fetchAwsAdminApi: vi.fn(),
}));

const ADMIN_ORIGIN = 'https://console.example.test';
const ISSUER_ORIGIN = 'https://id.example.test';
const LOGIN_ORIGIN = 'https://login.example.test';
const VERIFY_SECRET = 'V'.repeat(43);
const PROXY_SECRET = 'P'.repeat(43);
const TOKEN_FAMILY_ID = 'TokenFamilyIdFixture00';
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
const KEYRING = JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } });

const EXPECTED_TENANTS_KEYS = [
  'BASE_DOMAIN',
  'NAKED_DOMAIN_AS_ISSUER',
  'PRIMARY_TENANT_ID',
  'PLATFORM_TDB_DEFAULT',
  'PLATFORM_TDB_PII_DEFAULT',
  'TENANT_RUNTIME_REGISTRY',
  'TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWK',
  'TENANT_RUNTIME_PROVISIONER',
  'KEY_RUNTIME_PORTS',
  'MAPPING_HASH_KEY_PROVISIONER',
  'EMAIL_DOMAIN_HASH_SECRETS',
  'SIGNING_KEY_ADMIN',
] as const;

function fakeDb(name: string) {
  return {
    name,
    getType: () => 'postgres',
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(async () => ({ rowsAffected: 1 })),
    batch: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as DatabaseAdapter & {
    name: string;
    queryOne: ReturnType<typeof vi.fn>;
    batch: ReturnType<typeof vi.fn>;
  };
}

function databases(): AwsAdminDatabases {
  return {
    admin: fakeDb('admin'),
    core: fakeDb('core-writer'),
    pii: fakeDb('pii-writer'),
    control: fakeDb('control'),
    lookup: fakeDb('lookup-writer'),
    corePublication: fakeDb('core-publication'),
  };
}

const auditStore = {
  accessKeyId: 'AKIA',
  secretAccessKey: 's',
} as unknown as NonNullable<CreateAwsFreshAdminEnvInput['auditStore']>;

function tenantsEnvInput(
  overrides: Partial<CreateAwsFreshAdminEnvInput> = {}
): CreateAwsFreshAdminEnvInput {
  return {
    config: { profile: 'm6_tenants', mode: 'read_write', origin: ADMIN_ORIGIN },
    environmentName: 'aws-test',
    databases: databases(),
    state: {
      putKey: async () => undefined,
      getKey: async () => null,
      deleteKey: async () => false,
    },
    auth: {} as never,
    audit: { append: async () => undefined },
    lookupReadKeys: [KEY],
    loggingCursorHmacSecret: 'c'.repeat(32),
    auditStore,
    tombstoneHmacKeyring: KEYRING,
    issuerOrigin: ISSUER_ORIGIN,
    loginUiOrigin: LOGIN_ORIGIN,
    tenantProvisioning: {
      tokenFamilyId: TOKEN_FAMILY_ID,
      dataKeys: memoryKms().port,
    },
    ...overrides,
  };
}

function freshTenantEnv(tenantId: string, origin: string): Env {
  return {
    DEFAULT_TENANT_ID: tenantId,
    ISSUER_URL: origin,
    AUTH_RUNTIME_PORTS: {},
    RUNTIME_DATA_PORTS: {},
    AUDIT_RUNTIME_PORTS: {},
    EVENT_RUNTIME_PORTS: {},
    KEY_RUNTIME_PORTS: {},
    OIDC_PROTOCOL_SURFACE: 'fresh',
  } as unknown as Env;
}

beforeEach(() => {
  vi.mocked(isAwsAdminApiRoute)
    .mockReset()
    .mockImplementation((method, path) => method === 'GET' && path === '/api/admin/clients');
  vi.mocked(fetchAwsAdminApi)
    .mockReset()
    .mockImplementation(async (request) =>
      Response.json({
        ok: true,
        tenantId: request.headers.get('x-tenant-id'),
      })
    );
});

describe('m6_tenants composition and single-store Control provisioning', () => {
  it('tells the tenant info read which login UI pages are served, as the route inventory has them', () => {
    const issuer = createAwsFreshAdminEnv(tenantsEnvInput()).TENANT_INFO_ISSUER;
    const pages = AWS_ROUTE_INVENTORY.filter((entry) => entry.role === 'login-ui');
    expect(new Set(pages.map((entry) => entry.aws))).toEqual(new Set(['supported', 'refused']));
    for (const entry of pages)
      expect(issuer?.servesLoginUiPath?.(entry.pattern.replace(/\*$/u, 'x')), entry.pattern).toBe(
        // A page that needs a query parameter is not served as the bare address the info lists.
        entry.aws === 'supported' &&
          isServedAtStage(entry.servedFrom, AWS_RUNTIME_STAGE) &&
          entry.requiredQueryParameter === undefined
      );
    // Not a login UI page at all.
    expect(issuer?.servesLoginUiPath?.('/authorize')).toBe(false);
  });

  it('exposes multi-tenant bindings on m6_tenants while keeping m5_users single-tenant', () => {
    const env = createAwsFreshAdminEnv(tenantsEnvInput()) as unknown as Record<string, unknown>;
    for (const key of EXPECTED_TENANTS_KEYS) expect(env[key]).toBeDefined();
    expect(env.BASE_DOMAIN).toBe('id.example.test');
    expect(env.NAKED_DOMAIN_AS_ISSUER).toBe('true');
    expect(env.PRIMARY_TENANT_ID).toBe('default');

    const issuer = env.TENANT_INFO_ISSUER as {
      issuerOriginOf(tenantId: string): string | undefined;
      loginOriginOf?(tenantId: string): string | undefined;
    };
    expect(issuer.issuerOriginOf('default')).toBe(ISSUER_ORIGIN);
    expect(issuer.issuerOriginOf('acme')).toBe('https://acme.id.example.test');
    expect(issuer.issuerOriginOf('../bad')).toBeUndefined();
    expect(issuer.loginOriginOf?.('default')).toBe(LOGIN_ORIGIN);
    expect(issuer.loginOriginOf?.('acme')).toBe('https://acme.id.example.test');

    // m5_users remains without BASE_DOMAIN so GET /api/admin/tenants reports single_tenant_mode.
    const usersEnv = createAwsFreshAdminEnv(
      tenantsEnvInput({
        config: { profile: 'm5_users', mode: 'read_write', origin: ADMIN_ORIGIN },
        tenantProvisioning: undefined,
      })
    );
    expect(usersEnv).not.toHaveProperty('BASE_DOMAIN');
    // No data keys there, so the tenants' key state cannot be opened.
    expect(usersEnv).not.toHaveProperty('KEY_RUNTIME_PORTS');
    expect(usersEnv).not.toHaveProperty('MAPPING_HASH_KEY_PROVISIONER');
    expect(usersEnv).not.toHaveProperty('EMAIL_DOMAIN_HASH_SECRETS');
    expect(usersEnv).not.toHaveProperty('SIGNING_KEY_ADMIN');
  });

  it('signs runtime registry snapshots with Ed25519 JWS verifiable against the exposed public JWK', async () => {
    const { control, verifyingPublicJwkJson } = createAwsSingleStoreTenantProvisioning({
      environmentId: 'aws-test',
    });
    const metadata = await control.getRuntimeRegistrySignerMetadata();
    expect(metadata.algorithm).toBe('EdDSA');

    const payloadJson = JSON.stringify({ tenantId: 'acme', snapshotVersion: 1 });
    const signed = await control.signRuntimeRegistryPayload({
      payload: new TextEncoder().encode(payloadJson),
    });
    const parts = signed.compactJws.split('.');
    expect(parts).toHaveLength(3);
    const decodeBase64Url = (segment: string): Uint8Array => {
      const padded = segment
        .replace(/-/gu, '+')
        .replace(/_/gu, '/')
        .padEnd(Math.ceil(segment.length / 4) * 4, '=');
      return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    };
    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as {
      alg: string;
      kid: string;
      typ: string;
    };
    expect(header).toEqual({
      alg: 'EdDSA',
      kid: metadata.keyId,
      typ: 'authrim-runtime-registry+jws',
    });
    const publicKey = createPublicKey({
      key: JSON.parse(verifyingPublicJwkJson) as JsonWebKey,
      format: 'jwk',
    });
    expect(
      verify(
        null,
        new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
        publicKey,
        decodeBase64Url(parts[2])
      )
    ).toBe(true);
  });

  it('refuses a tenant whose full hostname is longer than a DNS name may be', async () => {
    const label = 'a'.repeat(63);
    // 4 labels of 63 and their dots: 255 characters before the tenant's own label is added.
    const issuerHost = `${label}.${label}.${label}.${'b'.repeat(57)}.test`;
    const provisioner = createAwsTenantRuntimeProvisioner({
      issuerHost,
      tokenFamilyId: 'family',
      dataKeys: {} as never,
      adminAuditLogEnv: {},
      moveSettingsFence: async () => undefined,
    });
    const adapter = {} as unknown as DatabaseAdapter;
    expect(`acme.${issuerHost}`.length).toBeGreaterThan(253);
    await expect(
      provisioner.seedTenantRuntime?.({
        tenantId: 'acme',
        adminAdapter: adapter,
        coreAdapter: adapter,
        hasSelectedLoginFlow: true,
      } as never)
    ).rejects.toThrow('aws_tenant_provisioner_tenant_invalid');
    await expect(
      provisioner.activateTenantRuntime?.({
        tenantId: 'acme',
        adminAdapter: adapter,
        coreAdapter: adapter,
      } as never)
    ).rejects.toThrow('aws_tenant_provisioner_tenant_invalid');
  });

  it('moves the settings fence when a tenant’s row exists and before it is enabled', async () => {
    const moveSettingsFence = vi.fn(async (_admin: DatabaseAdapter) => undefined);
    const provisioner = createAwsTenantRuntimeProvisioner({
      issuerHost: 'id.example.test',
      tokenFamilyId: TOKEN_FAMILY_ID,
      dataKeys: memoryKms().port,
      adminAuditLogEnv: {},
      moveSettingsFence,
    });
    const admin = fakeDb('admin');
    const input = { tenantId: 'acme', adminAdapter: admin, coreAdapter: fakeDb('core'), nowMs: 1 };
    await provisioner.tenantRowCreated?.(input);
    expect(moveSettingsFence.mock.calls).toEqual([[admin]]);
    // A failure is the step's own, and nothing is enabled.
    moveSettingsFence.mockRejectedValue(new Error('connection refused'));
    await expect(provisioner.tenantRowCreated?.(input)).rejects.toThrow('connection refused');
    await expect(provisioner.activateTenantRuntime?.(input)).rejects.toThrow('connection refused');
    expect(moveSettingsFence).toHaveBeenCalledTimes(3);
    expect(admin.queryOne).not.toHaveBeenCalled();
    expect(admin.batch).not.toHaveBeenCalled();
  });

  it('computes canonical tenant subdomain origins', () => {
    expect(tenantSubdomainOriginOf(ISSUER_ORIGIN, 'default')).toBe(ISSUER_ORIGIN);
    expect(tenantSubdomainOriginOf(ISSUER_ORIGIN, 'acme')).toBe('https://acme.id.example.test');
    expect(tenantSubdomainOriginOf(ISSUER_ORIGIN, '-bad')).toBeUndefined();
  });

  it('blocks tenant_exclusive capacity requests with target: null on single-cluster AWS', async () => {
    const { control } = createAwsSingleStoreTenantProvisioning({
      environmentId: 'aws-test',
    });
    await control.registerTenantPlacementPolicy({
      tenantId: 'exclusive-t',
      isolationPolicy: 'tenant_exclusive',
      sourceOperationId: 'op-exclusive',
      idempotencyKey: 'idem-exclusive',
    });
    const capacity = await control.ensureTenantShardCapacity({
      tenantId: 'exclusive-t',
      dataRole: 'tenant_core/default',
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      idempotencyKey: 'idem-cap',
    });
    expect(capacity).toEqual({
      state: 'blocked',
      target: null,
      reasonCode: 'control_isolation_policy_unsupported',
      operation: null,
    });
  });
});

describe('multi-tenant X-Tenant-Id admin ingress and wildcard subdomain routing', () => {
  it('accepts X-Tenant-Id for non-default tenants only when multiTenant is enabled', async () => {
    const baseHost = (multiTenant: boolean): AwsAdminHost => ({
      tenantId: 'default',
      multiTenant,
      ingress: { originVerifySecret: VERIFY_SECRET },
      admin: {
        config: {
          profile: multiTenant ? 'm6_tenants' : 'm5_users',
          mode: 'read_write',
          origin: ADMIN_ORIGIN,
        },
        assertReady: async () => undefined,
        rateLimit: {
          check: async () => ({ allowed: true, remaining: 99, resetAt: Date.now() / 1000 + 60 }),
        },
        env: () => ({}) as never,
        isSetupClosed: async () => true,
        close: async () => undefined,
      },
    });

    const mkRequest = (tenantHeader: string) =>
      new Request(`${ADMIN_ORIGIN}/api/admin/clients`, {
        method: 'GET',
        headers: {
          'x-authrim-origin-verify': VERIFY_SECRET,
          'cloudfront-viewer-address': '198.51.100.10:44321',
          'x-tenant-id': tenantHeader,
        },
      });

    const rejected = await fetchAwsAdminRequest(mkRequest('acme'), baseHost(false), undefined);
    expect(rejected.status).toBe(404);

    const accepted = await fetchAwsAdminRequest(mkRequest('acme'), baseHost(true), undefined);
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toEqual({ ok: true, tenantId: 'acme' });

    const badShape = await fetchAwsAdminRequest(mkRequest('../evil'), baseHost(true), undefined);
    expect(badShape.status).toBe(404);
  });

  it('routes active <tenant>.<issuerHost> requests and returns 404 for unknown or reserved subdomains', async () => {
    const resolvedTenants: string[] = [];
    const { handler } = createAwsSamlRuntime({
      tenants: [
        {
          tenantId: 'default',
          origin: ISSUER_ORIGIN,
          fresh: true,
          assertReady: async () => undefined,
          env: freshTenantEnv('default', ISSUER_ORIGIN),
        },
      ],
      platformAdmin: {
        tenantId: 'default',
        multiTenant: true,
        ingress: { originVerifySecret: VERIFY_SECRET },
        admin: {
          config: { profile: 'm6_tenants', mode: 'read_write', origin: ADMIN_ORIGIN },
          assertReady: async () => undefined,
          rateLimit: {
            check: async () => ({ allowed: true, remaining: 99, resetAt: Date.now() / 1000 + 60 }),
          },
          env: () => ({}) as never,
          isSetupClosed: async () => true,
          close: async () => undefined,
        },
      },
      freshIngress: {
        layout: {
          issuerOrigin: ISSUER_ORIGIN,
          loginUiOrigin: LOGIN_ORIGIN,
          adminUiOrigin: ADMIN_ORIGIN,
        },
        loginUiProxySecret: PROXY_SECRET,
        resolveDynamicTenant: async (tenantId) => {
          resolvedTenants.push(tenantId);
          if (tenantId !== 'acme') return undefined;
          const origin = `https://${tenantId}.id.example.test`;
          return {
            tenantId,
            origin,
            fresh: true,
            layout: {
              issuerOrigin: origin,
              loginUiOrigin: origin,
              adminUiOrigin: ADMIN_ORIGIN,
            },
            assertReady: async () => undefined,
            env: freshTenantEnv(tenantId, origin),
          };
        },
      },
    });

    const invoke = (host: string, path: string) =>
      handler({
        version: '2.0',
        rawPath: path,
        rawQueryString: '',
        headers: {
          host,
          'x-authrim-origin-verify': VERIFY_SECRET,
          'cloudfront-viewer-address': '198.51.100.10:44321',
        },
        requestContext: {
          domainName: host,
          http: { method: 'GET', path, sourceIp: '203.0.113.10' },
        },
        isBase64Encoded: false,
      } as never);

    const activeReady = await invoke('acme.id.example.test', '/health/ready');
    expect(activeReady.statusCode).toBe(200);
    expect(JSON.parse(activeReady.body)).toEqual({ status: 'ready' });

    // Admin API paths on a tenant subdomain are never exposed.
    const adminOnSubdomain = await invoke('acme.id.example.test', '/api/admin/tenants');
    expect(adminOnSubdomain.statusCode).toBe(404);

    // Unknown tenant, reserved `default` subdomain, and multi-label subdomain all fail closed with 404.
    for (const badHost of [
      'unknown.id.example.test',
      'default.id.example.test',
      'nested.acme.id.example.test',
      'acme.evil.test',
    ]) {
      const response = await invoke(badHost, '/health/ready');
      expect(response.statusCode, badHost).toBe(404);
    }
    expect(resolvedTenants).toEqual(['acme', 'acme', 'unknown']);
  });
});
