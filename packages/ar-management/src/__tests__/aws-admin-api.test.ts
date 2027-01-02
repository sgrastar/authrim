import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../index', () => ({ default: { fetch: vi.fn() } }));
import { fetchAwsAdminApi, isAwsAdminApiRoute } from '../aws-admin-api';
import * as implementation from '../aws-admin-api';
import type * as PublicTypes from '../aws-admin-api.public';
import worker from '../index';
import type { Env } from '@authrim/ar-lib-core';

// Compile-time: the package's `types` export must describe the implementation. A consumer
// type-checks against the declarations only.
const declared: typeof PublicTypes = implementation;
void declared;

const env = {} as Env;
const execution = {} as ExecutionContext;
/** What the app is given: a copy of the Env that also names the profile's routes. */
const appEnv: unknown = expect.objectContaining({
  ADMIN_API_SURFACE: expect.anything() as unknown,
});

function request(method: string, path: string): Request {
  return new Request(`https://admin.example.test${path}`, { method });
}

async function expectRefused(method: string, path: string): Promise<void> {
  const response = await fetchAwsAdminApi(request(method, path), env, execution);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'not_found' });
  expect(worker.fetch).not.toHaveBeenCalled();
}

const M0_ROUTES: ReadonlyArray<[string, string]> = [
  ['GET', '/api/admin/me/session'],
  ['GET', '/api/admin/me/api-surface'],
  ['GET', '/api/admin/me/onboarding'],
  ['POST', '/api/admin/logout'],
  ['GET', '/api/admin/tenants'],
  ['GET', '/api/admin/notices'],
  ['GET', '/api/admin/users'],
  ['GET', '/api/admin/users/0f8a2c6e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'],
  ['GET', '/api/admin/users/user-1/profile'],
  ['GET', '/api/admin/users/user-1/activity-log'],
  ['GET', '/api/admin/users/user-1/groups'],
  ['GET', '/api/admin/users/user-1/roles'],
  ['GET', '/api/admin/users/user-1/effective-permissions'],
  ['GET', '/api/admin/sessions'],
  ['GET', '/api/admin/roles'],
  ['GET', '/api/admin/groups/group_1'],
  ['GET', '/api/admin/tenants/default/info'],
  ['GET', '/api/admin/platform/settings/environment-banner'],
  ['GET', '/api/admin/admins'],
];

describe('AWS Admin API M0 surface', () => {
  beforeEach(() => vi.mocked(worker.fetch).mockReset());

  it.each(M0_ROUTES)('delegates %s %s to the existing worker', async (method, path) => {
    expect(isAwsAdminApiRoute(method, path)).toBe(true);
    const sent = request(method, path);
    await fetchAwsAdminApi(sent, env, execution);
    expect(worker.fetch).toHaveBeenCalledWith(sent, appEnv, execution);
  });

  it('keeps the query string out of the match', async () => {
    const sent = request('GET', '/api/admin/sessions?user_id=user-1&status=active');
    await fetchAwsAdminApi(sent, env, execution);
    expect(worker.fetch).toHaveBeenCalledWith(sent, appEnv, execution);
  });

  it.each([
    // Writes on M0 paths
    ['POST', '/api/admin/users'],
    ['PUT', '/api/admin/users/user-1'],
    ['DELETE', '/api/admin/users/user-1'],
    ['DELETE', '/api/admin/users/user-1/sessions'],
    ['POST', '/api/admin/users/user-1/roles'],
    ['POST', '/api/admin/users/user-1/suspend'],
    ['POST', '/api/admin/notices/n-1/dismiss'],
    ['PATCH', '/api/admin/platform/settings/environment-banner'],
    ['PATCH', '/api/admin/admins/admin-1'],
    ['POST', '/api/admin/tenants'],
    ['GET', '/api/admin/logout'],
    // Other writes
    ['POST', '/api/admin/ip-allowlist'],
    ['DELETE', '/api/admin/ip-allowlist/entry-1'],
    ['POST', '/api/admin/clients'],
    ['POST', '/api/admin/signing-keys/rotate'],
    ['PUT', '/api/admin/me/onboarding/item-1'],
    // Passkey sign-in belongs to ar-auth, not this app
    ['POST', '/api/admin/auth/passkey/options'],
    ['POST', '/api/admin/auth/passkey/verify'],
    ['GET', '/api/admin/auth/methods'],
    // Reads outside M0
    ['GET', '/api/admin/clients'],
    ['GET', '/api/admin/admin-audit-log'],
    ['GET', '/api/admin/audit-log'],
    ['GET', '/api/admin/signing-keys/status'],
    ['GET', '/api/admin/ip-allowlist'],
    ['GET', '/api/admin/admins/admin-1'],
    ['GET', '/api/admin/admin-invitations'],
    ['GET', '/api/admin/admin-roles'],
    ['GET', '/api/admin/notices/n-1'],
    ['GET', '/api/admin/sessions/s-1'],
    ['GET', '/api/admin/groups'],
    ['GET', '/api/admin/groups/g-1/members'],
    ['GET', '/api/admin/roles/r-1'],
    ['GET', '/api/admin/users/user-1/legal-holds'],
    ['GET', '/api/admin/users/user-1/assurance'],
    ['GET', '/api/admin/tenants/default/settings/oauth'],
    ['GET', '/api/admin/platform/settings/infrastructure'],
    ['GET', '/api/admin/screens'],
    ['GET', '/api/account/devices'],
    ['GET', '/api/replication-backups'],
    ['GET', '/'],
    ['HEAD', '/api/admin/users'],
  ])('answers %s %s with 404 before the worker runs', async (method, path) => {
    expect(isAwsAdminApiRoute(method, path)).toBe(false);
    await expectRefused(method, path);
  });

  it.each([
    // Percent-encoding (the app decodes before routing; the entry does not)
    '/api/admin/%75sers',
    '/api/admin%2Fusers',
    '/api/admin/users/user-1%2Fprofile',
    '/api/admin/users/%2e%2e',
    '/api/admin/users/a%2Fb',
    '/api/admin/users/user%201',
    '/api/admin/users/..%2Fclients',
    // Double slashes
    '//api/admin/users',
    '/api//admin/users',
    '/api/admin//users',
    '/api/admin/users//user-1',
    '/api/admin/users/user-1//profile',
    // Trailing slashes
    '/api/admin/users/',
    '/api/admin/me/session/',
    '/api/admin/users/user-1/',
    '/api/admin/users/user-1/profile/',
    // Case
    '/API/admin/users',
    '/api/Admin/users',
    '/api/admin/Users',
    '/api/admin/users/user-1/Profile',
    '/api/admin/platform/settings/Environment-Banner',
    // Extra segments
    '/api/admin/users/user-1/profile/extra',
    '/api/admin/tenants/default/info/extra',
    '/api/admin/users/user-1/sessions',
  ])('does not widen the allowlist with the variant %s', async (path) => {
    expect(isAwsAdminApiRoute('GET', path)).toBe(false);
    await expectRefused('GET', path);
  });

  it('takes the pathname as the URL parser serialises it', async () => {
    // Dot segments are resolved by the URL itself, before either the entry or the app sees it.
    const sent = request('GET', '/api/admin/clients/../users');
    expect(new URL(sent.url).pathname).toBe('/api/admin/users');
    await fetchAwsAdminApi(sent, env, execution);
    expect(worker.fetch).toHaveBeenCalledWith(sent, appEnv, execution);
  });

  it('refuses a POST to the logout path in another case', async () => {
    await expectRefused('POST', '/api/admin/Logout');
  });

  it('matches the method case-insensitively, as the precedent does', () => {
    expect(isAwsAdminApiRoute('get', '/api/admin/users')).toBe(true);
    expect(isAwsAdminApiRoute('post', '/api/admin/users')).toBe(false);
  });
});

describe('AWS Admin API M0 preflight', () => {
  beforeEach(() => vi.mocked(worker.fetch).mockReset());

  it.each([
    '/api/admin/me/session',
    '/api/admin/logout',
    '/api/admin/users',
    '/api/admin/users/user-1',
    '/api/admin/users/user-1/effective-permissions',
    '/api/admin/tenants/default/info',
  ])('delegates OPTIONS %s to the existing CORS policy', async (path) => {
    const sent = new Request(`https://admin.example.test${path}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://console.example.test',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(isAwsAdminApiRoute('OPTIONS', path)).toBe(true);
    await fetchAwsAdminApi(sent, env, execution);
    expect(worker.fetch).toHaveBeenCalledWith(sent, appEnv, execution);
  });

  it.each([
    '/api/admin/clients',
    '/api/admin/ip-allowlist',
    '/api/admin/auth/passkey/options',
    '/api/admin/users/',
    '/api/admin/users/user-1/sessions',
    '/api/admin/%75sers',
  ])('keeps OPTIONS %s unavailable', async (path) => {
    expect(isAwsAdminApiRoute('OPTIONS', path)).toBe(false);
    await expectRefused('OPTIONS', path);
  });
});

describe('AWS Admin API M0 and the static routes beside its parameters', () => {
  it.each(['profile', 'activity-log', 'groups', 'roles', 'effective-permissions'])(
    'refuses /api/admin/users/operations/%s, which the app routes to the operation handler',
    (tail) => {
      expect(isAwsAdminApiRoute('GET', `/api/admin/users/operations/${tail}`)).toBe(false);
      expect(isAwsAdminApiRoute('OPTIONS', `/api/admin/users/operations/${tail}`)).toBe(false);
      expect(isAwsAdminApiRoute('GET', `/api/admin/users/operations-1/${tail}`)).toBe(true);
    }
  );

  it('refuses every two-segment path the app registers with a static segment under users', () => {
    // Read from the route table itself, so a static route added later fails here until the
    // profile's reserved list names it.
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const statics = new Set(
      [...source.matchAll(/'\/api\/admin\/users\/([a-z][a-z0-9-]*)\/[^']+'/gu)].map(
        (match) => match[1]
      )
    );
    expect(statics.has('operations')).toBe(true);
    for (const segment of statics)
      for (const tail of ['profile', 'activity-log', 'groups', 'roles', 'effective-permissions'])
        expect(isAwsAdminApiRoute('GET', `/api/admin/users/${segment}/${tail}`)).toBe(false);
  });
});

describe('AWS Admin API M1 (settings) surface', () => {
  beforeEach(() => vi.mocked(worker.fetch).mockReset());
  const SAVE: [string, string] = ['PATCH', '/api/admin/platform/settings/environment-banner'];

  const AUDIT_LIST: [string, string] = ['GET', '/api/admin/admin-audit-log'];
  it.each([...M0_ROUTES, SAVE, AUDIT_LIST])(
    'delegates %s %s to the existing worker',
    async (method, path) => {
      expect(isAwsAdminApiRoute(method, path, 'm1_settings')).toBe(true);
      const sent = request(method, path);
      await fetchAwsAdminApi(sent, env, execution, 'm1_settings');
      expect(worker.fetch).toHaveBeenCalledWith(sent, appEnv, execution);
    }
  );

  it('adds the save to M0 only under its own profile', async () => {
    expect(isAwsAdminApiRoute(...SAVE)).toBe(false);
    expect(isAwsAdminApiRoute(...SAVE, 'm0')).toBe(false);
    await expectRefused(...SAVE);
    expect(isAwsAdminApiRoute('OPTIONS', SAVE[1], 'm1_settings')).toBe(true);
  });

  it.each([
    ['PATCH', '/api/admin/platform/settings/infrastructure'],
    ['PATCH', '/api/admin/platform/settings/security'],
    ['PATCH', '/api/admin/platform/settings/Environment-Banner'],
    ['PATCH', '/api/admin/platform/settings/environment-banner/'],
    ['PATCH', '/api/admin/platform/settings/environment%2Dbanner'],
    ['PUT', '/api/admin/platform/settings/environment-banner'],
    ['POST', '/api/admin/platform/settings/environment-banner'],
    ['DELETE', '/api/admin/platform/settings/environment-banner'],
    ['PATCH', '/api/admin/tenants/default/settings/environment-banner'],
    ['PATCH', '/api/admin/tenants/default/settings/oauth'],
    ['POST', '/api/admin/settings/environment-banner/rollback'],
    ['POST', '/api/admin/setup-token/verify'],
    ['POST', '/api/admin/users'],
    ['PATCH', '/api/admin/admins/admin-1'],
    // The audit list's record detail writes its own sensitive-read record, best effort.
    ['GET', '/api/admin/admin-audit-log/audit-1'],
    ['GET', '/api/admin/admin-audit-log/stats/summary'],
  ])('answers %s %s with 404 before the worker runs', async (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm1_settings')).toBe(false);
    const response = await fetchAwsAdminApi(request(method, path), env, execution, 'm1_settings');
    expect(response.status).toBe(404);
    expect(worker.fetch).not.toHaveBeenCalled();
  });
});

describe('AWS Admin API M2 (admin) second-factor recovery read', () => {
  it('exposes reading own recovery status from m2_admin on, while keeping recovery writes closed', () => {
    for (const profile of ['m0', 'm1_settings'] as const)
      expect(isAwsAdminApiRoute('GET', '/api/admin/me/second-factor-recovery', profile)).toBe(
        false
      );
    for (const profile of ['m2_admin', 'm3_directory', 'm4_clients', 'm5_users'] as const) {
      expect(isAwsAdminApiRoute('GET', '/api/admin/me/second-factor-recovery', profile)).toBe(true);
      expect(
        isAwsAdminApiRoute('POST', '/api/admin/me/second-factor-recovery/complete', profile)
      ).toBe(false);
      expect(
        isAwsAdminApiRoute('POST', '/api/admin/me/second-factor-recovery/cancel', profile)
      ).toBe(false);
      expect(isAwsAdminApiRoute('GET', '/api/admin/admin-second-factor-recoveries', profile)).toBe(
        false
      );
    }
  });
});

describe('AWS Admin API and approval requests', () => {
  beforeEach(() => vi.mocked(worker.fetch).mockReset().mockResolvedValue(new Response('{}')));

  // The handlers behind these three refuse every surface but two-person approval by the served
  // list's presence (admin-approvals.ts), so none may reach the app without it.
  it.each(['approve', 'deny', 'cancel'])('says the API is served in part to %s', async (action) => {
    const path = `/api/admin/approvals/apr-1/${action === 'cancel' ? '' : 'steps/s-1/'}${action}`;
    for (const profile of [
      'm2_admin',
      'm3_directory',
      'm4_clients',
      'm5_users',
      'm6_tenants',
    ] as const) {
      await fetchAwsAdminApi(request('POST', path), env, execution, profile, {
        accountDirectoryEnv: { ACCOUNT_STORES: {} } as unknown as Env,
      });
      const [, given] = vi.mocked(worker.fetch).mock.lastCall as [Request, Env];
      expect(given.ADMIN_API_SURFACE).toBeDefined();
    }
    expect(worker.fetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    '/api/admin/approvals',
    '/api/admin/approvals/preview',
    '/api/admin/approvals/apr-1/steps/s-1/remind',
    '/api/admin/approvals/apr-1/steps/s-1/resend',
    '/api/admin/approvals/apr-1/steps/s-1/artifacts',
    '/api/admin/approvals/apr-1/grants/g-1/revoke',
    '/api/admin/approvals/apr-1/grants/g-1/subject-token',
  ])('serves no other approvals write: %s', (path) => {
    expect(isAwsAdminApiRoute('POST', path, 'm6_tenants')).toBe(false);
  });
});

describe('AWS Admin API M3 (directory) surface', () => {
  const DIRECTORY: ReadonlyArray<[string, string]> = [
    ['PATCH', '/api/admin/tenants/tenant-1'],
    ['PUT', '/api/admin/clients/client-1'],
    ['POST', '/api/admin/clients/client-1/regenerate-secret'],
  ];

  it.each(DIRECTORY)('reaches %s %s under m3_directory only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm3_directory')).toBe(true);
    expect(isAwsAdminApiRoute(method, path, 'm4_clients')).toBe(true);
    for (const profile of ['m0', 'm1_settings', 'm2_admin'] as const)
      expect(isAwsAdminApiRoute(method, path, profile)).toBe(false);
  });

  it.each([
    ['PUT', '/api/admin/clients/bulk'],
    ['DELETE', '/api/admin/clients/client-1'],
    ['POST', '/api/admin/clients'],
    ['PATCH', '/api/admin/clients/client-1'],
    ['PUT', '/api/admin/clients/client-1/service-flow'],
    ['PUT', '/api/admin/clients/client-1/'],
    ['POST', '/api/admin/clients/client-1/regenerate-secret/'],
    ['POST', '/api/admin/tenants'],
    ['DELETE', '/api/admin/tenants/tenant-1'],
    ['PUT', '/api/admin/tenants/tenant-1'],
    ['PATCH', '/api/admin/tenants/tenant-1/email-settings'],
    ['POST', '/api/admin/users'],
  ])('refuses %s %s under m3_directory', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm3_directory')).toBe(false);
  });
});

describe('AWS Admin API M4 (clients) surface', () => {
  const CLIENTS: ReadonlyArray<[string, string]> = [
    ['POST', '/api/admin/clients'],
    ['DELETE', '/api/admin/clients/client-1'],
    ['GET', '/api/admin/clients'],
    ['GET', '/api/admin/clients/client-1'],
  ];

  it.each(CLIENTS)('reaches %s %s under m4_clients only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm4_clients')).toBe(true);
    for (const profile of ['m0', 'm1_settings', 'm2_admin', 'm3_directory'] as const)
      expect(isAwsAdminApiRoute(method, path, profile)).toBe(false);
  });

  it.each([
    ['DELETE', '/api/admin/clients/bulk'],
    ['DELETE', '/api/admin/clients'],
    ['DELETE', '/api/admin/clients/client-1/'],
    ['POST', '/api/admin/clients/'],
    ['GET', '/api/admin/clients/'],
    ['GET', '/api/admin/clients/bulk'],
    ['GET', '/api/admin/clients/client-1/'],
    ['GET', '/api/admin/clients/client-1/usage'],
    ['GET', '/api/admin/clients/client-1/service-flow'],
    ['DELETE', '/api/admin/clients/client-1/service-flow'],
    ['POST', '/api/admin/tenants'],
    ['DELETE', '/api/admin/tenants/tenant-1'],
    ['POST', '/api/admin/users'],
  ])('refuses %s %s under m4_clients', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm4_clients')).toBe(false);
  });
});

describe('AWS Admin API M5 (users) surface', () => {
  const USERS: ReadonlyArray<[string, string]> = [
    ['POST', '/api/admin/users'],
    ['DELETE', '/api/admin/users/user-1'],
    ['GET', '/api/admin/users/operations/account-create-1'],
    ['PUT', '/api/admin/users/user-1'],
    ['POST', '/api/admin/users/user-1/suspend'],
    ['POST', '/api/admin/users/user-1/lock'],
    ['POST', '/api/admin/users/user-1/activate'],
    ['POST', '/api/admin/users/user-1/passkey-enrolment-links'],
    ['GET', '/api/admin/users/user-1/passkey-enrolment-links/current'],
    ['DELETE', '/api/admin/users/user-1/passkey-enrolment-links/current'],
    ['DELETE', '/api/admin/users/user-1/sessions'],
    ['DELETE', '/api/admin/users/user-1/refresh-tokens'],
    ['GET', '/api/admin/users/user-1/consents'],
    ['DELETE', '/api/admin/users/user-1/consents/client-1'],
    ['GET', '/api/admin/users/user-1/consent-records'],
    ['GET', '/api/admin/users/user-1/consent-records/statement-1/history'],
    ['POST', '/api/admin/users/user-1/consent-records/statement-1/withdraw'],
    ['POST', '/api/admin/users/user-1/roles'],
    ['DELETE', '/api/admin/users/user-1/roles/assignment-1'],
    ['POST', '/api/admin/groups'],
    ['PUT', '/api/admin/groups/group-1'],
    ['DELETE', '/api/admin/groups/group-1'],
    ['POST', '/api/admin/groups/group-1/members'],
    ['DELETE', '/api/admin/groups/group-1/members/user-1'],
    ['POST', '/api/admin/groups/group-1/roles'],
    ['DELETE', '/api/admin/groups/group-1/roles/role-1'],
    ['POST', '/api/admin/roles'],
    ['PATCH', '/api/admin/roles/role-1'],
    ['DELETE', '/api/admin/roles/role-1'],
    ['GET', '/api/admin/groups'],
    ['GET', '/api/admin/groups/group-1/members'],
    ['GET', '/api/admin/groups/group-1/roles'],
    ['GET', '/api/admin/roles/role_end_user'],
    ['GET', '/api/admin/roles/role_end_user/assignments'],
    ['GET', '/api/admin/roles/role_end_user/group-assignments'],
    ['GET', '/api/admin/role-assignment-rules'],
    ['POST', '/api/admin/role-assignment-rules'],
    ['PUT', '/api/admin/role-assignment-rules/rar_1'],
    ['DELETE', '/api/admin/role-assignment-rules/rar_1'],
    ['GET', '/api/admin/role-assignment-rules/rar_1'],
    ['GET', '/api/admin/admin-invitations'],
    ['POST', '/api/admin/admin-invitations'],
    ['POST', '/api/admin/admin-invitations/inv-1/resend'],
    ['DELETE', '/api/admin/admin-invitations/inv-1'],
    ['GET', '/api/admin/tenants/default/invitations'],
    ['POST', '/api/admin/tenants/default/invitations'],
    ['DELETE', '/api/admin/tenants/default/invitations/inv-1'],
  ];

  it.each(USERS)('reaches %s %s under m5_users only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm5_users')).toBe(true);
    for (const profile of ['m0', 'm1_settings', 'm2_admin', 'm3_directory', 'm4_clients'] as const)
      expect(isAwsAdminApiRoute(method, path, profile)).toBe(false);
  });

  it.each([
    ['DELETE', '/api/admin/users'],
    ['DELETE', '/api/admin/users/user-1/'],
    ['DELETE', '/api/admin/users/user-1/pii'],
    ['DELETE', '/api/admin/users/operations/sessions'],
    ['DELETE', '/api/admin/users/operations/refresh-tokens'],
    ['DELETE', '/api/admin/users/operations/consents/client-1'],
    // GET .../operations/consents is the operation named `consents`, in the app as here.
    ['GET', '/api/admin/users/operations/consent-records/statement-1/history'],
    ['POST', '/api/admin/users/operations/consent-records/statement-1/withdraw'],
    ['GET', '/api/admin/users/user-1/sessions'],
    ['DELETE', '/api/admin/users/user-1/sessions/'],
    ['DELETE', '/api/admin/users/user-1/sessions/session-1'],
    ['DELETE', '/api/admin/sessions/session-1'],
    ['GET', '/api/admin/users/user-1/refresh-tokens'],
    ['DELETE', '/api/admin/users/user-1/consents'],
    ['GET', '/api/admin/users/user-1/consents/client-1'],
    ['GET', '/api/admin/users/user-1/consent-records/statement-1'],
    ['DELETE', '/api/admin/users/user-1/consent-records/statement-1'],
    ['POST', '/api/admin/users/operations/roles'],
    ['DELETE', '/api/admin/users/operations/roles/assignment-1'],
    ['DELETE', '/api/admin/users/user-1/roles'],
    ['GET', '/api/admin/users/user-1/roles/assignment-1'],
    ['PUT', '/api/admin/users/user-1/roles/assignment-1'],
    ['PATCH', '/api/admin/groups/group-1'],
    ['DELETE', '/api/admin/groups'],
    ['DELETE', '/api/admin/groups/group-1/members'],
    ['PUT', '/api/admin/groups/group-1/members/user-1'],
    ['DELETE', '/api/admin/groups/group-1/roles'],
    ['DELETE', '/api/admin/groups/group%2D1'],
    ['PUT', '/api/admin/roles/role-1'],
    ['DELETE', '/api/admin/roles'],
    ['POST', '/api/admin/roles/role-1/assignments'],
    ['GET', '/api/admin/roles/role%2D1'],
    ['PATCH', '/api/admin/role-assignment-rules/rar_1'],
    ['DELETE', '/api/admin/role-assignment-rules'],
    ['PUT', '/api/admin/role-assignment-rules/rar%5F1'],
    // Trying a rule out needs the tenant's key: m6_tenants.
    ['POST', '/api/admin/role-assignment-rules/evaluate'],
    ['POST', '/api/admin/role-assignment-rules/rar_1/test'],
    ['GET', '/api/admin/service-groups'],
    ['POST', '/api/admin/service-groups'],
    ['GET', '/api/admin/resource-permissions'],
    ['POST', '/api/admin/users/user-1/anonymize'],
    ['POST', '/api/admin/users/user-1/unlock'],
    ['POST', '/api/admin/users/user-1/resume'],
    ['POST', '/api/admin/users/user-1/suspend/'],
    ['PUT', '/api/admin/users/user-1/'],
    ['PUT', '/api/admin/users'],
    ['PUT', '/api/admin/users/operations'],
    ['PUT', '/api/admin/users/user%2D1'],
    ['POST', '/api/admin/users/operations/suspend'],
    ['POST', '/api/admin/users/operations/lock'],
    ['POST', '/api/admin/users/operations/activate'],
    ['GET', '/api/admin/users/user-1/suspend'],
    ['GET', '/api/admin/users/user-1/passkey-enrolment-links'],
    ['PUT', '/api/admin/users/user-1/passkey-enrolment-links/current'],
    ['POST', '/api/admin/users/user-1/passkey-enrolment-links/current'],
    ['DELETE', '/api/admin/users/user-1/passkey-enrolment-links'],
    ['POST', '/api/admin/users/operations/passkey-enrolment-links'],
    ['PATCH', '/api/admin/users/user-1'],
    ['POST', '/api/admin/users/'],
    ['DELETE', '/api/admin/tenants/default/invitations'],
    ['GET', '/api/admin/tenants/default/invitations/inv-1'],
    ['POST', '/api/admin/tenants/default/invitations/inv-1/resend'],
    ['DELETE', '/api/admin/tenants/default/invitations/inv%2D1'],
    ['GET', '/api/admin/users/operations/'],
    ['GET', '/api/admin/users/operations/a/b'],
    ['DELETE', '/api/admin/users/operations/account-create-1'],
  ])('refuses %s %s under m5_users', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm5_users')).toBe(false);
  });
});

describe('AWS Admin API M5 requests', () => {
  const directoryEnv = { ACCOUNT_STORES: { byBindingRef: () => null } } as unknown as Env;

  beforeEach(() => vi.mocked(worker.fetch).mockReset().mockResolvedValue(new Response('{}')));

  function create(body: unknown): Request {
    return new Request('https://admin.example.test/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  async function refusal(body: unknown) {
    const response = await fetchAwsAdminApi(create(body), env, execution, 'm5_users', {
      accountDirectoryEnv: directoryEnv,
    });
    return { status: response.status, body: await response.json<Record<string, unknown>>() };
  }

  it.each([
    ['a value', { email: 'a@example.com', department: 'sales' }],
    ['an empty string (a delete of the field)', { email: 'a@example.com', department: '' }],
    ['null', { email: 'a@example.com', department: null }],
    ['a read-only key', { email: 'a@example.com', registration_state: 'active' }],
    ['a prototype key', JSON.parse('{"email":"a@example.com","__proto__":{"x":1}}')],
  ])('refuses a custom claim field key with %s before the handler', async (_label, body) => {
    expect(await refusal(body)).toEqual({
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'aws_admin_user_custom_fields_unsupported',
      },
    });
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['admin', 'admin'],
    ['m2m', 'm2m'],
    ['anonymous', 'anonymous'],
    ['null', null],
    ['an empty string', ''],
    ['a number', 1],
  ])('refuses user_type %s before the handler', async (_label, userType) => {
    expect(await refusal({ email: 'a@example.com', user_type: userType })).toEqual({
      status: 400,
      body: { error: 'invalid_request', error_description: 'aws_admin_user_type_unsupported' },
    });
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['without user_type', { email: 'a@example.com', name: 'A', phone_number: '+15550100' }],
    ['with user_type end_user', { email: 'a@example.com', user_type: 'end_user' }],
    ['that is not JSON (the handler refuses it)', '{not json'],
    ['that is not an object (the handler refuses it)', ['a@example.com']],
  ])('hands a create %s to the handler with the in-process directory', async (_label, body) => {
    const sent = create(body);
    await fetchAwsAdminApi(sent, env, execution, 'm5_users', { accountDirectoryEnv: directoryEnv });
    expect(worker.fetch).toHaveBeenCalledTimes(1);
    const [forwarded, requestEnv] = vi.mocked(worker.fetch).mock.calls[0] as [Request, Env];
    expect(forwarded).toBe(sent);
    expect(typeof requestEnv.ACCOUNT_DIRECTORY?.publishAccountDirectory).toBe('function');
    expect(typeof requestEnv.ACCOUNT_DIRECTORY?.removeAccountDirectory).toBe('function');
    // The shared Env is not changed: the binding is this request's own.
    expect(env.ACCOUNT_DIRECTORY).toBeUndefined();
  });

  it('builds a directory per request and refuses to serve without its Env', async () => {
    await fetchAwsAdminApi(
      request('DELETE', '/api/admin/users/user-1'),
      env,
      execution,
      'm5_users',
      { accountDirectoryEnv: directoryEnv }
    );
    await fetchAwsAdminApi(
      request('DELETE', '/api/admin/users/user-1'),
      env,
      execution,
      'm5_users',
      { accountDirectoryEnv: directoryEnv }
    );
    const [first, second] = vi
      .mocked(worker.fetch)
      .mock.calls.map((call) => call[1].ACCOUNT_DIRECTORY);
    expect(first).not.toBe(second);
    await expect(
      fetchAwsAdminApi(request('DELETE', '/api/admin/users/user-1'), env, execution, 'm5_users')
    ).rejects.toThrow('aws_admin_api_account_directory_unavailable');
  });

  it('passes other profiles through unchanged, with no directory', async () => {
    const sent = create({ email: 'a@example.com', department: 'x' });
    const response = await fetchAwsAdminApi(sent, env, execution, 'm4_clients');
    expect(response.status).toBe(404);
    const read = request('GET', '/api/admin/users');
    await fetchAwsAdminApi(read, env, execution, 'm4_clients');
    expect(worker.fetch).toHaveBeenCalledWith(read, appEnv, execution);
  });
});

describe('AWS Admin API M5 user update and lifecycle requests', () => {
  const directoryEnv = { ACCOUNT_STORES: { byBindingRef: () => null } } as unknown as Env;

  beforeEach(() => vi.mocked(worker.fetch).mockReset().mockResolvedValue(new Response('{}')));

  function send(method: string, path: string, body: unknown) {
    return fetchAwsAdminApi(
      new Request(`https://admin.example.test${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env,
      execution,
      'm5_users',
      { accountDirectoryEnv: directoryEnv }
    );
  }

  const update = (body: unknown) => send('PUT', '/api/admin/users/user-1', body);

  it.each([
    ['a custom claim field', { name: 'A', department: 'sales' }],
    ['a custom claim field set to null', { department: null }],
    ['a standard claim only a schema stores', { middle_name: 'B' }],
    ['an address part', { address_locality: 'Tokyo' }],
    ['a locale', { locale: 'ja' }],
    ['a prototype key', JSON.parse('{"name":"A","__proto__":{"x":1}}')],
  ])('refuses an update with %s before the handler', async (_label, body) => {
    const response = await update(body);
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'aws_admin_user_custom_fields_unsupported',
      },
    });
    expect(worker.fetch).not.toHaveBeenCalled();
  });

  it.each([['end_user'], ['admin'], [null]])(
    'refuses an update carrying user_type %s before the handler',
    async (userType) => {
      const response = await update({ name: 'A', user_type: userType });
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 400,
        body: { error: 'invalid_request', error_description: 'aws_admin_user_type_unsupported' },
      });
      expect(worker.fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['built-in fields and flags', { name: 'A', phone_number: '+15550100', email_verified: true }],
    ['the aliases', { display_name: 'A', picture_url: 'https://example.test/a.png' }],
    ['an e-mail (compared after authentication)', { email: 'a@example.com' }],
    ['registration_state (the handler refuses it)', { registration_state: 'registered' }],
    ['a body that is not JSON (the handler refuses it)', '{not json'],
    ['a body that is not an object (the handler refuses it)', ['name']],
  ])('hands an update with %s to the handler, with the restrictions on', async (_l, body) => {
    await update(body);
    expect(worker.fetch).toHaveBeenCalledTimes(1);
    const [, requestEnv] = vi.mocked(worker.fetch).mock.calls[0] as [Request, Env];
    expect(requestEnv.ADMIN_USER_UPDATE_RESTRICTIONS).toBe('aws_m5_users');
    // Background work a request starts hands over well inside the function's 30 s.
    const bound = requestEnv.REQUEST_BACKGROUND_DEADLINE_MS ?? 0;
    expect(bound).toBeGreaterThan(Date.now());
    expect(bound).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(env.REQUEST_BACKGROUND_DEADLINE_MS).toBeUndefined();
    // The shared Env is not changed.
    expect(env.ADMIN_USER_UPDATE_RESTRICTIONS).toBeUndefined();
  });

  it('applies the update refusals to the user update only, not to the other PUT routes', async () => {
    await send('PUT', '/api/admin/clients/client-1', { department: 'x', user_type: 'x' });
    expect(worker.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([['suspend'], ['lock'], ['activate']])(
    'drops reason_detail from a %s and says it was not stored',
    async (action) => {
      vi.mocked(worker.fetch).mockResolvedValue(
        Response.json({ user_id: 'user-1', status: 'x' }, { headers: { 'x-kept': '1' } })
      );
      const response = await send('POST', `/api/admin/users/user-1/${action}`, {
        reason_code: 'policy_violation',
        reason_detail: 'free text with user@example.com',
        duration_hours: 24,
      });
      const [forwarded] = vi.mocked(worker.fetch).mock.calls[0] as [Request, Env];
      expect(await forwarded.json()).toEqual({
        reason_code: 'policy_violation',
        duration_hours: 24,
      });
      expect(forwarded.headers.get('content-type')).toBe('application/json');
      expect(response.status).toBe(200);
      expect(response.headers.get('x-kept')).toBe('1');
      expect(await response.json()).toEqual({
        user_id: 'user-1',
        status: 'x',
        reason_detail_stored: false,
      });
    }
  );

  it('passes a refused transition and a body that is not JSON through unchanged', async () => {
    const refusedAnswer = Response.json({ error: 'lifecycle_conflict' }, { status: 409 });
    vi.mocked(worker.fetch).mockResolvedValueOnce(refusedAnswer);
    const refused = await send('POST', '/api/admin/users/user-1/suspend', {
      reason_code: 'x',
      reason_detail: 'y',
    });
    expect(refused).toBe(refusedAnswer);
    await send('POST', '/api/admin/users/user-1/lock', '{not json');
    const [forwarded] = vi.mocked(worker.fetch).mock.calls[1] as [Request, Env];
    expect(await forwarded.text()).toBe('{not json');
  });
});

describe('AWS Admin API M6 tenant creation and provisioning surface', () => {
  beforeEach(() => vi.mocked(worker.fetch).mockReset().mockResolvedValue(new Response('{}')));

  it.each([
    ['POST', '/api/admin/tenants'],
    ['GET', '/api/admin/tenant-flow-presets'],
    ['GET', '/api/admin/tenants/acme'],
    ['GET', '/api/admin/tenants/acme/provisioning'],
    ['POST', '/api/admin/tenants/acme/provisioning/retry'],
  ])('exposes %s %s under m6_tenants and refuses it under m5_users', async (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm5_users')).toBe(false);
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(true);
    const directoryEnv = { ACCOUNT_STORES: { byBindingRef: () => null } } as unknown as Env;
    await fetchAwsAdminApi(request(method, path), env, execution, 'm6_tenants', {
      accountDirectoryEnv: directoryEnv,
    });
    expect(worker.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('AWS Admin API M6 signing keys', () => {
  it.each([
    ['GET', '/api/admin/signing-keys/status'],
    ['POST', '/api/admin/signing-keys/rotate'],
    ['POST', '/api/admin/signing-keys/emergency-rotate'],
  ])('reaches %s %s under m6_tenants only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(true);
    expect(isAwsAdminApiRoute(method, path, 'm5_users')).toBe(false);
  });

  it.each([
    ['POST', '/api/admin/signing-keys/vc/kid-1/revoke'],
    ['GET', '/api/admin/signing-keys/rotate'],
    ['POST', '/api/admin/signing-keys/status'],
  ])('refuses %s %s under m6_tenants', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(false);
  });
});

describe('AWS Admin API M6 role assignment rule trials', () => {
  it.each([
    ['POST', '/api/admin/role-assignment-rules/evaluate'],
    ['POST', '/api/admin/role-assignment-rules/rar_1/test'],
  ])('reaches %s %s under m6_tenants only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(true);
    expect(isAwsAdminApiRoute(method, path, 'm5_users')).toBe(false);
  });

  it.each([
    ['POST', '/api/admin/role-assignment-rules/evaluate/test'],
    ['POST', '/api/admin/role-assignment-rules/rar_1'],
    ['GET', '/api/admin/role-assignment-rules/rar_1/test'],
  ])('refuses %s %s under m6_tenants', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(false);
  });
});

describe('AWS Admin API M6 service flow and screen surface', () => {
  const PAGES: ReadonlyArray<[string, string]> = [
    // Service flows
    ['GET', '/api/admin/flow-assignments'],
    ['PUT', '/api/admin/flow-assignments'],
    ['POST', '/api/admin/flows'],
    ['GET', '/api/admin/flows/flow-1'],
    ['PATCH', '/api/admin/flows/flow-1'],
    // A built-in flow id carries colons, sent as they are or as `%3A`
    ['GET', '/api/admin/flows/flow-passkey-login%3Atenant-1'],
    ['GET', '/api/admin/flows/flow-passkey-login:tenant-1'],
    ['PATCH', '/api/admin/flows/rp-service%3Atenant-1%3Aclient-1/protection'],
    ['POST', '/api/admin/flows/rp-service:tenant-1:client-1:registration/publish'],
    ['POST', '/api/admin/flows/flow-1/publish'],
    ['PATCH', '/api/admin/flows/flow-1/protection'],
    ['GET', '/api/admin/clients/client-1/service-flow'],
    ['PUT', '/api/admin/clients/client-1/service-flow'],
    // Screens
    ['GET', '/api/admin/screens'],
    ['POST', '/api/admin/screens'],
    ['GET', '/api/admin/screens/screen-1'],
    ['PUT', '/api/admin/screens/screen-1'],
    ['DELETE', '/api/admin/screens/screen-1'],
    // What the two pages choose from
    ['GET', '/api/admin/authentication-method-profiles'],
    ['GET', '/api/admin/authentication-method-profiles/default'],
    ['GET', '/api/admin/session-profiles'],
    ['GET', '/api/admin/session-profiles/default'],
    ['GET', '/api/admin/consent-statements'],
    ['GET', '/api/admin/consent-statements/usage'],
    ['GET', '/api/admin/consent-statements/statement-1'],
    ['GET', '/api/admin/consent-statements/statement-1/versions'],
    ['GET', '/api/admin/consent-statements/statement-1/versions/version-1/localizations'],
    ['POST', '/api/admin/consent-statements'],
    ['PUT', '/api/admin/consent-statements/statement-1'],
    ['DELETE', '/api/admin/consent-statements/statement-1'],
    ['POST', '/api/admin/consent-statements/statement-1/versions'],
    ['PUT', '/api/admin/consent-statements/statement-1/versions/version-1'],
    ['DELETE', '/api/admin/consent-statements/statement-1/versions/version-1'],
    ['POST', '/api/admin/consent-statements/statement-1/versions/version-1/activate'],
    ['PUT', '/api/admin/consent-statements/statement-1/versions/version-1/localizations/en-US'],
    ['DELETE', '/api/admin/consent-statements/statement-1/versions/version-1/localizations/en'],
    ['GET', '/api/admin/custom-claims'],
    // A screen's records
    ['GET', '/api/admin/screens/screen-1/responses'],
    // Profiles
    ...['authentication-method-profiles', 'session-profiles'].flatMap(
      (collection): Array<[string, string]> => [
        ['POST', `/api/admin/${collection}`],
        ['PUT', `/api/admin/${collection}/default`],
        ['DELETE', `/api/admin/${collection}/default`],
        ['PUT', `/api/admin/${collection}/profile-1`],
        ['DELETE', `/api/admin/${collection}/profile-1`],
      ]
    ),
    // Settings, read
    ['GET', '/api/admin/tenants/tenant-1/settings/rate-limit'],
    ['GET', '/api/admin/tenants/tenant-1/settings/login-ui'],
    ['GET', '/api/admin/tenants/tenant-1/settings/identity-mapping'],
    ['GET', '/api/admin/clients/client-1/settings'],
    ['GET', '/api/admin/clients/client-1/settings/oauth'],
    ['GET', '/api/admin/platform/settings/security'],
    // Settings, saved
    ...[
      'session',
      'oauth',
      'security',
      'tokens',
      'federation',
      'assurance',
      'rate-limit',
      'institution',
      'feature-flags',
      'check',
      'groups',
      'login-ui',
      'authentication-methods',
      'self-service',
      'login-entry',
      'tenant-discovery-ui',
      'account-lifecycle',
      'credential-enrolment',
    ].map((category): [string, string] => [
      'PATCH',
      `/api/admin/tenants/tenant-1/settings/${category}`,
    ]),
    ...['oauth', 'security', 'login-ui'].map((category): [string, string] => [
      'PATCH',
      `/api/admin/clients/client-1/settings/${category}`,
    ]),
    ...[
      'security',
      'admin-invitations',
      'machine-access',
      'feature-flags',
      'login-entry',
      'tenant-discovery-ui',
      'authentication-methods',
      'profiles',
      'session',
    ].map((category): [string, string] => ['PATCH', `/api/admin/platform/settings/${category}`]),
    // Attribute mappings: what is read, and what is tried out without saving
    ['GET', '/api/admin/identity-mapping/attribute-fields'],
    ['GET', '/api/admin/identity-mapping/attribute-groups'],
    ['GET', '/api/admin/identity-mapping/catalogs'],
    ['GET', '/api/admin/identity-mapping/destination-profiles'],
    ['GET', '/api/admin/identity-mapping/effective'],
    ['GET', '/api/admin/identity-mapping/external-schemas'],
    ['GET', '/api/admin/identity-mapping/failures'],
    ['GET', '/api/admin/identity-mapping/history'],
    ['GET', '/api/admin/identity-mapping/inbound/idp/item-1'],
    ['GET', '/api/admin/identity-mapping/inbound/op/item-1'],
    ['GET', '/api/admin/identity-mapping/protocol-schemas'],
    ['GET', '/api/admin/identity-mapping/schema-readiness'],
    ['GET', '/api/admin/identity-mapping/sets'],
    ['GET', '/api/admin/identity-mapping/sets/compare'],
    ['GET', '/api/admin/identity-mapping/sets/item-1'],
    ['GET', '/api/admin/identity-mapping/source-profiles'],
    ['GET', '/api/admin/identity-mapping/templates'],
    ['GET', '/api/admin/identity-mapping/test-users'],
    ['GET', '/api/admin/identity-mapping/usage'],
    ['POST', '/api/admin/identity-mapping/explain'],
    ['POST', '/api/admin/identity-mapping/inbound/idp/item-1/preview'],
    ['POST', '/api/admin/identity-mapping/inbound/op/item-1/preview'],
    ['POST', '/api/admin/identity-mapping/preview-effective'],
    ['POST', '/api/admin/identity-mapping/preview/csv'],
    ['POST', '/api/admin/identity-mapping/preview/oidc'],
    ['POST', '/api/admin/identity-mapping/preview/saml'],
    ['POST', '/api/admin/identity-mapping/sets/item-1/preview-change'],
    ['POST', '/api/admin/identity-mapping/sets'],
    ['PUT', '/api/admin/identity-mapping/sets/item-1'],
    ['DELETE', '/api/admin/identity-mapping/sets/item-1'],
    ['PUT', '/api/admin/identity-mapping/inbound/op/item-1'],
    ['PUT', '/api/admin/identity-mapping/inbound/idp/item-1'],
    ['PUT', '/api/admin/identity-mapping/test-users'],
  ];

  it.each(PAGES)('reaches %s %s under m6_tenants only', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(true);
    for (const profile of [
      'm0',
      'm1_settings',
      'm2_admin',
      'm3_directory',
      'm4_clients',
      'm5_users',
    ] as const)
      expect(isAwsAdminApiRoute(method, path, profile)).toBe(false);
  });

  it.each(PAGES)('refuses %s %s with a trailing slash', (method, path) => {
    expect(isAwsAdminApiRoute(method, `${path}/`, 'm6_tenants')).toBe(false);
  });

  it.each([
    // Flow routes neither page calls, and the static segments beside a flow id
    ['GET', '/api/admin/flows'],
    ['GET', '/api/admin/flows/node-types'],
    ['PATCH', '/api/admin/flows/node-types'],
    ['POST', '/api/admin/flows/import'],
    ['GET', '/api/admin/flows/import'],
    ['PATCH', '/api/admin/flows/import'],
    ['POST', '/api/admin/flows/import/publish'],
    ['PATCH', '/api/admin/flows/node-types/protection'],
    ['PUT', '/api/admin/flows/flow-1'],
    ['DELETE', '/api/admin/flows/flow-1'],
    ['POST', '/api/admin/flows/flow-1/copy'],
    ['POST', '/api/admin/flows/flow-1/validate'],
    ['POST', '/api/admin/flows/flow-1/compile'],
    ['GET', '/api/admin/flows/flow-1/versions'],
    ['GET', '/api/admin/flows/flow-1/export'],
    ['DELETE', '/api/admin/flow-assignments'],
    ['POST', '/api/admin/flow-assignments'],
    ['GET', '/api/admin/clients/bulk/service-flow'],
    ['PUT', '/api/admin/clients/bulk/service-flow'],
    ['DELETE', '/api/admin/clients/client-1/service-flow'],
    ['GET', '/api/admin/clients/client-1/usage'],
    // Encoded and unencoded characters outside the parameter set
    ['GET', '/api/admin/flows/flow%2D1'],
    ['GET', '/api/admin/flows/flow-passkey-login%3atenant-1'],
    ['GET', '/api/admin/flows/flow-passkey-login%3Atenant-1%2Fpublish'],
    ['GET', '/api/admin/flows/import%3Atenant-1/../x'],
    ['GET', '/api/admin/flows/:tenant-1'],
    ['GET', '/api/admin/flows/flow-1:'],
    ['GET', '/api/admin/flows/flow-1%3A%3Atenant-1'],
    ['GET', '/api/admin/clients/client%3A1/service-flow'],
    ['GET', '/api/admin/flows/node%2Dtypes'],
    ['PUT', '/api/admin/clients/client%2D1/service-flow'],
    ['DELETE', '/api/admin/screens/screen%2D1'],
    ['GET', '/api/admin/consent-statements/us%61ge'],
    // Screens
    ['PATCH', '/api/admin/screens/screen-1'],
    ['DELETE', '/api/admin/screens/screen-1/responses'],
    // The platform's own profiles
    ...['authentication-method-profiles', 'session-profiles'].flatMap(
      (collection): Array<[string, string]> => [
        ['GET', `/api/admin/platform/${collection}`],
        ['POST', `/api/admin/platform/${collection}`],
        ['PUT', `/api/admin/platform/${collection}/profile-1`],
        ['DELETE', `/api/admin/platform/${collection}/profile-1`],
        ['PUT', `/api/admin/${collection}/profile%2D1`],
      ]
    ),
    // Consent statements: the static segments beside an id, and what no page calls
    ['GET', '/api/admin/consent-statements/reference-audit'],
    ...['usage', 'reference-audit'].flatMap(
      (name): Array<[string, string]> => [
        ['PUT', `/api/admin/consent-statements/${name}`],
        ['DELETE', `/api/admin/consent-statements/${name}`],
        ['POST', `/api/admin/consent-statements/${name}/versions`],
        ['PUT', `/api/admin/consent-statements/${name}/versions/version-1`],
        ['DELETE', `/api/admin/consent-statements/${name}/versions/version-1`],
        ['POST', `/api/admin/consent-statements/${name}/versions/version-1/activate`],
        ['PUT', `/api/admin/consent-statements/${name}/versions/version-1/localizations/en`],
        ['DELETE', `/api/admin/consent-statements/${name}/versions/version-1/localizations/en`],
      ]
    ),
    ['PATCH', '/api/admin/consent-statements/statement-1'],
    ['PUT', '/api/admin/consent-statements/statement%2D1'],
    ['POST', '/api/admin/consent-statements/statement-1/versions/version-1/localizations'],
    ['GET', '/api/admin/consent-statements/usage/versions'],
    ['GET', '/api/admin/consent-statements/reference-audit/versions'],
    ['GET', '/api/admin/consent-statements/usage/versions/version-1/localizations'],
    ['GET', '/api/admin/consent-statements/statement-1/versions/version-1'],
    // Writes and further reads of what the pages choose from
    ['POST', '/api/admin/custom-claims'],
    ['GET', '/api/admin/custom-claims/claim-1'],
    ['GET', '/api/admin/custom-claims/presets'],
    // Settings categories that are not saved here, by scope
    ...[
      'tenant',
      'identity-mapping',
      'plugin',
      'dcr',
      'ciba',
      'device-flow',
      'dr-backup',
      'environment-banner',
      'login-ui-lite',
      'unknown',
      'Session',
      'login%2Dui',
      'sess%69on',
    ].map((category): [string, string] => [
      'PATCH',
      `/api/admin/tenants/tenant-1/settings/${category}`,
    ]),
    ...['client', 'device-flow', 'session', 'bulk', 'o%61uth'].map((category): [string, string] => [
      'PATCH',
      `/api/admin/clients/client-1/settings/${category}`,
    ]),
    ...[
      'tenant',
      'oauth',
      'tokens',
      'rate-limit',
      'log-storage',
      'identity-mapping',
      'tenant-backup',
      'tenant-capabilities',
      'cache',
      'bulk-apply',
      'legacy-import',
      'unknown',
      'secur%69ty',
    ].map((category): [string, string] => ['PATCH', `/api/admin/platform/settings/${category}`]),
    ['PATCH', '/api/admin/clients/client-1/settings'],
    ['PATCH', '/api/admin/clients/bulk/settings/oauth'],
    ['GET', '/api/admin/clients/bulk/settings'],
    ['GET', '/api/admin/tenants/tenant-1/settings'],
    ['GET', '/api/admin/tenants/tenant-1/settings/oa%75th'],
    ['PUT', '/api/admin/tenants/tenant-1/settings/oauth'],
    ['DELETE', '/api/admin/tenants/tenant-1/settings/oauth'],
    ['PUT', '/api/admin/platform/settings/security'],
    ['DELETE', '/api/admin/platform/settings/security'],
    ['GET', '/api/admin/platform/settings/legacy-import'],
    ['POST', '/api/admin/platform/settings/legacy-import'],
    // Settings history, comparison, rollback, bulk apply and metadata
    ['GET', '/api/admin/settings/oauth/history'],
    ['GET', '/api/admin/settings/oauth/history/1'],
    ['POST', '/api/admin/settings/oauth/rollback'],
    ['GET', '/api/admin/settings/oauth/current'],
    ['GET', '/api/admin/settings/oauth/compare'],
    ['POST', '/api/admin/settings/bulk-apply'],
    ['GET', '/api/admin/settings/meta'],
    ['GET', '/api/admin/settings/meta/oauth'],
    // Looks a host up before any provider names it
    ['POST', '/api/admin/external-providers/discover-oidc'],
    ['GET', '/api/admin/external-providers/discover-oidc'],
    // Attribute mappings: every write, the static segment beside a set's id, and what no page calls
    ['PUT', '/api/admin/identity-mapping/sets/compare'],
    ['DELETE', '/api/admin/identity-mapping/sets/compare'],
    ['PUT', '/api/admin/identity-mapping/sets/set%2D1'],
    ['PATCH', '/api/admin/identity-mapping/sets/set-1'],
    ['GET', '/api/admin/identity-mapping/sets/set%2D1'],
    ['GET', '/api/admin/identity-mapping/sets/comp%61re'],
    ['GET', '/api/admin/identity-mapping/sets/set-1/preview-change'],
    ['POST', '/api/admin/identity-mapping/sets/compare/preview-change'],
    ['PUT', '/api/admin/identity-mapping/inbound/sp/provider-1'],
    ['DELETE', '/api/admin/identity-mapping/inbound/op/provider-1'],
    ['GET', '/api/admin/identity-mapping/inbound/sp/provider-1'],
    ['POST', '/api/admin/identity-mapping/inbound/op/provider-1'],
    ['POST', '/api/admin/identity-mapping/test-users'],
    ['POST', '/api/admin/identity-mapping/history/entry-1/restore'],
    ['POST', '/api/admin/identity-mapping/catalogs'],
    ['POST', '/api/admin/identity-mapping/protocol-schemas'],
    ['POST', '/api/admin/identity-mapping/external-schemas'],
    ['POST', '/api/admin/identity-mapping/source-profiles'],
    ['POST', '/api/admin/identity-mapping/source-profiles/csv/parse'],
    ['PUT', '/api/admin/identity-mapping/source-profiles/profile-1'],
    ['POST', '/api/admin/identity-mapping/destination-profiles'],
    ['DELETE', '/api/admin/identity-mapping/destination-profiles/profile-1'],
    ['POST', '/api/admin/identity-mapping/attribute-groups'],
    ['POST', '/api/admin/identity-mapping/attribute-fields'],
    ['POST', '/api/admin/identity-mapping/templates'],
    ['GET', '/api/admin/identity-mapping/oidc-scopes'],
    ['POST', '/api/admin/identity-mapping/oidc-scopes'],
    ['GET', '/api/admin/identity-mapping/source-authority-contracts'],
    ['GET', '/api/admin/identity-mapping/review-tasks'],
    ['POST', '/api/admin/identity-mapping/operational-notifications'],
    ['POST', '/api/admin/identity-mapping/entitlements'],
    ['POST', '/api/admin/identity-mapping/provisioning-assignment-rules'],
    ['POST', '/api/admin/identity-mapping/lifecycle-signals'],
    ['GET', '/api/admin/platform/identity-mapping/tenants'],
    ['POST', '/api/admin/platform/identity-mapping/preview-default'],
    ['GET', '/api/admin/identifiers/hash-key'],
    ['POST', '/api/admin/identifiers/hash-key/rotate'],
  ])('refuses %s %s under m6_tenants', (method, path) => {
    expect(isAwsAdminApiRoute(method, path, 'm6_tenants')).toBe(false);
  });
});

describe('AWS Admin API served-route list', () => {
  const profiles = Object.keys(
    implementation.AWS_ADMIN_API_PROFILES
  ) as implementation.AwsAdminApiProfileName[];
  const options = { accountDirectoryEnv: { ACCOUNT_STORES: {} } as unknown as Env };

  beforeEach(() => vi.mocked(worker.fetch).mockReset());

  async function surfaceGivenToApp(
    profile: implementation.AwsAdminApiProfileName,
    shared: Env
  ): Promise<NonNullable<Env['ADMIN_API_SURFACE']>> {
    await fetchAwsAdminApi(
      request('GET', '/api/admin/me/api-surface'),
      shared,
      execution,
      profile,
      options
    );
    const given = vi.mocked(worker.fetch).mock.lastCall?.[1] as Env;
    expect(given).not.toBe(shared);
    return given.ADMIN_API_SURFACE as NonNullable<Env['ADMIN_API_SURFACE']>;
  }

  it.each(profiles)('serves the list wherever %s serves the session', (profile) => {
    expect(isAwsAdminApiRoute('GET', '/api/admin/me/session', profile)).toBe(true);
    expect(isAwsAdminApiRoute('GET', '/api/admin/me/api-surface', profile)).toBe(true);
  });

  it('gives the app the same Env object on every request of a read profile', async () => {
    // The app keeps caches keyed on the Env object; a new one per request would empty them.
    const shared = {} as Env;
    const given: unknown[] = [];
    for (let turn = 0; turn < 2; turn += 1) {
      await fetchAwsAdminApi(request('GET', '/api/admin/me/session'), shared, execution, 'm0');
      given.push(vi.mocked(worker.fetch).mock.lastCall?.[1]);
    }
    expect(given[0]).toBe(given[1]);
    expect(given[0]).not.toBe(shared);
  });

  it.each(profiles)("gives the app %s's own list and leaves the shared Env", async (profile) => {
    const shared = Object.freeze({}) as Env;
    const surface = await surfaceGivenToApp(profile, shared);
    const own = implementation.AWS_ADMIN_API_PROFILES[profile];
    expect(surface.exact).toEqual([...own.exact]);
    expect(surface.patterns).toEqual(
      own.patterns.map((route) => ({ methods: [route.method], path: route.path.source }))
    );
    expect(shared).toEqual({});
    // Derived once per profile.
    expect(await surfaceGivenToApp(profile, shared)).toBe(surface);
  });

  it.each(profiles)('lists only routes %s exposes', async (profile) => {
    const surface = await surfaceGivenToApp(profile, {} as Env);
    for (const entry of surface.exact) {
      const [method, path] = entry.split(' ');
      expect(isAwsAdminApiRoute(method, path, profile), entry).toBe(true);
    }
    for (const route of surface.patterns) {
      // A path of the pattern's shape: every parameter filled with one value.
      const path = route.path
        .replace(/^\^|\$$/gu, '')
        .replace(/\(\?![^()]*(?:\([^()]*\))?[^()]*\)/gu, '')
        // A flow id's optional colon-separated parts
        .replaceAll('(?:(?::|%3A)[A-Za-z0-9._~-]+)*', '')
        .replaceAll('[A-Za-z0-9._~-]+', 'id-1')
        .replaceAll('\\/', '/');
      expect(path).toMatch(new RegExp(route.path, 'u'));
      for (const method of route.methods) {
        expect(isAwsAdminApiRoute(method, path, profile), `${method} ${path}`).toBe(true);
      }
    }
  });
});
