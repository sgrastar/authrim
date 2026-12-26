// Every address the tenant info screen shows on this runtime (GET /api/admin/tenants/:id/info)
// against the host dispatch: an address offered to an operator must be one a public host answers.
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { adminTenantInfoHandler } from '../../../ar-management/src/admin-info';
import { isAwsAdminApiRoute } from '@authrim/ar-management/aws-admin-api';
import { AWS_ADMIN_API_ALLOWLISTS, type AwsAdminApiConfig } from '../admin/admin-api-config';
import { createAwsFreshAdminEnv } from '../admin/admin-fresh-env';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { AWS_RUNTIME_STAGE } from '../stage';
import { buildAwsHostMap, dispatchAwsRequest } from './host-map';
import { isServedLoginUiPath } from './route-inventory';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const CONSOLE = 'https://console.example.test';

function database(): DatabaseAdapter {
  return {
    getType: () => 'postgres',
    query: async () => [],
    queryOne: async (sql: string) =>
      sql.includes('FROM tenants') ? { id: 'any', name: 'Any Tenant' } : null,
    execute: async () => ({ rowsAffected: 0 }),
    batch: async () => undefined,
    close: async () => undefined,
  } as unknown as DatabaseAdapter;
}

const TENANTS = { profile: 'm6_tenants', mode: 'read_write' } as const;

async function tenantInfo(
  tenantId: string,
  loginUiOrigin: string,
  adminUiOrigin: string,
  adminApi: Pick<AwsAdminApiConfig, 'profile' | 'mode'> = TENANTS
) {
  const writesTenants = adminApi.profile === 'm6_tenants';
  const env = createAwsFreshAdminEnv({
    config: { ...adminApi, origin: adminUiOrigin },
    environmentName: 'aws-test',
    databases: {
      admin: database(),
      core: database(),
      pii: database(),
      control: database(),
      ...(writesTenants ? { lookup: database(), corePublication: database() } : {}),
    },
    state: {
      putKey: async () => undefined,
      getKey: async () => null,
      deleteKey: async () => false,
    },
    auth: {} as never,
    audit: { append: async () => undefined },
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    loggingCursorHmacSecret: 'c'.repeat(32),
    auditStore: { accessKeyId: 'AKIA', secretAccessKey: 's' } as never,
    issuerOrigin: ISSUER,
    loginUiOrigin,
    ...(writesTenants
      ? {
          tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
          tenantProvisioning: {
            tokenFamilyId: 'TokenFamilyIdFixture00',
            dataKeys: memoryKms().port,
          },
        }
      : {}),
  });
  const response = await adminTenantInfoHandler({
    req: { param: () => tenantId },
    env,
    json: (body: unknown, status = 200) => Response.json(body, { status }),
    get: (key: string) =>
      key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: [tenantId] } : undefined,
  } as unknown as Parameters<typeof adminTenantInfoHandler>[0]);
  expect(response.status).toBe(200);
  return response.json<Record<string, unknown>>();
}

/** Every https address in the answer, as `[field, url]`. */
function addresses(value: unknown, field = ''): [string, string][] {
  if (typeof value === 'string') return value.startsWith('https://') ? [[field, value]] : [];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    addresses(item, field ? `${field}.${key}` : key)
  );
}

describe('tenant info addresses on AWS', () => {
  it.each([
    ['three hosts', 'default', LOGIN, CONSOLE],
    ['the login UI and the console on one host', 'default', LOGIN, LOGIN],
    ['all roles on one host', 'default', ISSUER, ISSUER],
    ["a tenant's own subdomain", 'acme', LOGIN, CONSOLE],
    ["a tenant's own subdomain, all roles on one host", 'acme', ISSUER, ISSUER],
  ])('are all answered: %s', async (_name, tenantId, loginUiOrigin, adminUiOrigin) => {
    const hosts = new Map([
      // A tenant's subdomain answers as an issuer with the login UI's pages.
      ...buildAwsHostMap({
        issuerOrigin: 'https://acme.id.example.test',
        loginUiOrigin: 'https://acme.id.example.test',
        adminUiOrigin,
      }),
      ...buildAwsHostMap({ issuerOrigin: ISSUER, loginUiOrigin, adminUiOrigin }),
    ]);
    const answered = (field: string, value: string): boolean => {
      const url = new URL(value);
      const host = hosts.get(url.host);
      // An origin alone (issuer, API, UI base) names a host, not a path on it.
      if (!host || url.origin === value) return host !== undefined;
      const path = field.endsWith('.base') ? `${url.pathname}/` : url.pathname;
      const side = dispatchAwsRequest(host, 'GET', path, AWS_RUNTIME_STAGE);
      // The admin side then answers only what the profile's allowlist has; `base` is where its
      // paths begin.
      if (side === 'admin' && !field.endsWith('.base'))
        return isAwsAdminApiRoute('GET', path, AWS_ADMIN_API_ALLOWLISTS[TENANTS.profile]);
      return (
        side !== 'not_found' ||
        // The edge sends a login host's pages to the login UI, never to this dispatch.
        (host.roles.has('login') && isServedLoginUiPath(path, AWS_RUNTIME_STAGE))
      );
    };
    const info = await tenantInfo(tenantId, loginUiOrigin, adminUiOrigin);
    const found = addresses(info);
    expect(found.length).toBeGreaterThan(12);
    expect(found.filter(([field, url]) => !answered(field, url))).toEqual([]);
    // The Admin API is listed only where the tenant's issuer host is the console's too.
    expect(Object.keys(info.admin_api as object).length > 0).toBe(
      tenantId === 'default' && adminUiOrigin === ISSUER
    );
    expect(info).toMatchObject({ saml: {}, vc: {}, ciba: {}, scim: {}, oauth_extensions: {} });
    // A component whose endpoints are not served is not shown as available.
    expect(info.components).toMatchObject({ saml: false, vc: false, async: false });
    expect(Object.keys(info.well_known as object)).toHaveLength(4);
    expect(Object.keys(info.oidc as object)).toHaveLength(6);
  });

  it.each([
    { profile: 'm0', mode: 'read_only' },
    { profile: 'm0_setup', mode: 'read_only' },
    { profile: 'm6_tenants', mode: 'read_write' },
  ] as const)(
    'lists the Admin API addresses the profile in force answers: $profile',
    async (api) => {
      const all: Record<string, string> = {
        users: '/api/admin/users',
        clients: '/api/admin/clients',
        sessions: '/api/admin/sessions',
        audit_logs: '/api/admin/audit-logs',
        settings: '/api/admin/settings/meta',
        tenants: '/api/admin/tenants',
        custom_claims: '/api/admin/custom-claims',
        roles: '/api/admin/roles',
        webhooks: '/api/admin/webhooks',
      };
      const info = await tenantInfo('default', ISSUER, ISSUER, api);
      const allowed = Object.entries(all).filter(([, path]) =>
        isAwsAdminApiRoute('GET', path, AWS_ADMIN_API_ALLOWLISTS[api.profile])
      );
      expect(info.admin_api).toEqual(
        Object.fromEntries([
          ['base', `${ISSUER}/api/admin`],
          ...allowed.map(([name, path]) => [name, `${ISSUER}${path}`]),
        ])
      );
      expect(info.admin_api).not.toHaveProperty('webhooks');
      // The clients list comes with the profiles that manage clients.
      expect('clients' in (info.admin_api as object)).toBe(api.profile === 'm6_tenants');
    }
  );
});
