// Every route the real Admin API app registers, against the AWS profiles: deny by default. Under
// `m1_settings` the only change a request can reach is saving the platform environment banner;
// under `m0` none but signing out. A route added to the app later is refused unless a profile
// names it, and this sweep lists it if one does by accident.
import { describe, expect, it } from 'vitest';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core';
import { app } from '../index';
import { AWS_ADMIN_API_PROFILES, isAwsAdminApiRoute } from '../aws-admin-api';

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const READS = new Set(['GET', 'HEAD']);

/** A registered path with each parameter (`:name`, `:name{re}`) and wildcard filled in. */
function concrete(path: string): string {
  return path
    .replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?\??/gu, (_all, name: string) =>
      name === 'category' ? 'environment-banner' : `${name}-1`
    )
    .replace(/\*/gu, 'any');
}

function registered(methods: ReadonlySet<string>) {
  return [
    ...new Set(
      app.routes
        .filter((route) => methods.has(route.method))
        .map((route) => `${route.method} ${concrete(route.path)}`)
    ),
  ].sort();
}

function reachable(entries: readonly string[], profile: keyof typeof AWS_ADMIN_API_PROFILES) {
  return entries.filter((entry) => {
    const space = entry.indexOf(' ');
    return isAwsAdminApiRoute(entry.slice(0, space), entry.slice(space + 1), profile);
  });
}

describe('the AWS Admin API profiles against every registered route', () => {
  const writes = registered(WRITES);

  it('sweeps the whole app', () => {
    expect(writes.length).toBeGreaterThan(300);
    expect(writes).toContain('PATCH /api/admin/platform/settings/environment-banner');
  });

  it('reaches no write under m0 but signing out', () => {
    expect(reachable(writes, 'm0')).toEqual(['POST /api/admin/logout']);
  });

  it('reaches no write under m1_settings but signing out and saving the environment banner', () => {
    expect(reachable(writes, 'm1_settings')).toEqual([
      'PATCH /api/admin/platform/settings/environment-banner',
      'POST /api/admin/logout',
    ]);
  });

  it('reaches the reads of m0 under m1_settings, plus the admin audit list (not its detail)', () => {
    const reads = registered(READS);
    expect(reachable(reads, 'm1_settings')).toEqual(
      [...reachable(reads, 'm0'), 'GET /api/admin/admin-audit-log'].sort()
    );
    expect(reads).toContain('GET /api/admin/admin-audit-log/id-1');
    expect(reachable(reads, 'm1_settings')).not.toContain('GET /api/admin/admin-audit-log/id-1');
  });

  // The whole reachable surface of `m2_admin`, pinned: a route that joins it later shows up here.
  it('reaches exactly these writes under m2_admin', () => {
    expect(reachable(writes, 'm2_admin')).toMatchInlineSnapshot(`
      [
        "DELETE /api/admin/admin-groups/id-1",
        "DELETE /api/admin/admin-groups/id-1/members/adminUserId-1",
        "DELETE /api/admin/admin-groups/id-1/role-grants/grantId-1",
        "DELETE /api/admin/admin-roles/id-1",
        "DELETE /api/admin/admin-roles/id-1/assignments/assignmentId-1",
        "DELETE /api/admin/admins/id-1",
        "DELETE /api/admin/admins/id-1/role-assignments/assignmentId-1",
        "DELETE /api/admin/admins/id-1/roles/roleId-1",
        "DELETE /api/admin/ip-allowlist/id-1",
        "DELETE /api/admin/me/onboarding/item_id-1",
        "DELETE /api/admin/me/passkeys/id-1",
        "DELETE /api/admin/me/second-factors/id-1",
        "PATCH /api/admin/admin-groups/id-1",
        "PATCH /api/admin/admin-groups/id-1/role-grants/grantId-1",
        "PATCH /api/admin/admin-roles/id-1",
        "PATCH /api/admin/admin-roles/id-1/assignments/assignmentId-1",
        "PATCH /api/admin/admins/id-1",
        "PATCH /api/admin/ip-allowlist/id-1",
        "PATCH /api/admin/me/passkeys/id-1",
        "PATCH /api/admin/platform/settings/environment-banner",
        "POST /api/admin/admin-groups",
        "POST /api/admin/admin-groups/id-1/role-grants",
        "POST /api/admin/admin-roles",
        "POST /api/admin/admin-roles/id-1/assignments",
        "POST /api/admin/admins/id-1/activate",
        "POST /api/admin/admins/id-1/roles",
        "POST /api/admin/admins/id-1/suspend",
        "POST /api/admin/admins/id-1/unlock",
        "POST /api/admin/approvals/requestId-1/cancel",
        "POST /api/admin/approvals/requestId-1/steps/approvalId-1/approve",
        "POST /api/admin/approvals/requestId-1/steps/approvalId-1/deny",
        "POST /api/admin/ip-allowlist",
        "POST /api/admin/ip-allowlist/check",
        "POST /api/admin/ip-allowlist/id-1/disable",
        "POST /api/admin/ip-allowlist/id-1/enable",
        "POST /api/admin/logout",
        "POST /api/admin/me/passkeys/complete",
        "POST /api/admin/me/passkeys/options",
        "POST /api/admin/me/reauth/passkey/options",
        "POST /api/admin/me/reauth/passkey/verify",
        "POST /api/admin/me/reauth/second-factor/options",
        "POST /api/admin/me/reauth/second-factor/verify",
        "POST /api/admin/me/second-factors/webauthn/options",
        "POST /api/admin/me/second-factors/webauthn/verify",
        "POST /api/admin/me/step-up/approvals",
        "POST /api/admin/me/step-up/approvals/requestId-1/cancel",
        "POST /api/admin/me/step-up/receipts",
        "POST /api/admin/notices/id-1/dismiss",
        "POST /api/admin/notices/id-1/resolve",
        "PUT /api/admin/admin-groups/id-1/members/adminUserId-1",
        "PUT /api/admin/me/onboarding/item_id-1",
      ]
    `);
  });

  it('reaches exactly these reads under m2_admin beyond those of m1_settings', () => {
    const reads = registered(READS);
    const before = new Set(reachable(reads, 'm1_settings'));
    expect(reachable(reads, 'm2_admin').filter((entry) => !before.has(entry)))
      .toMatchInlineSnapshot(`
        [
          "GET /api/admin/admin-groups",
          "GET /api/admin/admin-groups/id-1",
          "GET /api/admin/admin-groups/id-1/members",
          "GET /api/admin/admin-groups/id-1/role-grants",
          "GET /api/admin/admin-roles",
          "GET /api/admin/admin-roles/id-1",
          "GET /api/admin/admin-roles/id-1/assignments",
          "GET /api/admin/admin-roles/id-1/effective-permissions",
          "GET /api/admin/admin-roles/permissions/list",
          "GET /api/admin/admins/id-1",
          "GET /api/admin/approvals",
          "GET /api/admin/approvals/requestId-1",
          "GET /api/admin/ip-allowlist",
          "GET /api/admin/ip-allowlist/id-1",
          "GET /api/admin/me/passkeys",
          "GET /api/admin/me/second-factor-recovery",
          "GET /api/admin/me/second-factors",
          "GET /api/admin/me/step-up/approvals/requestId-1",
          "GET /api/admin/me/step-up/requirements",
          "GET /api/admin/notices/id-1",
        ]
      `);
    expect(reachable(reads, 'm2_admin')).toEqual(expect.arrayContaining([...before]));
  });

  // `m3_directory` is `m2_admin` plus the three directory writes, and nothing else.
  it('reaches under m3_directory the writes of m2_admin plus exactly the three directory writes', () => {
    expect(
      reachable(writes, 'm3_directory').filter(
        (entry) => !reachable(writes, 'm2_admin').includes(entry)
      )
    ).toEqual([
      'PATCH /api/admin/tenants/id-1',
      'POST /api/admin/clients/id-1/regenerate-secret',
      'PUT /api/admin/clients/id-1',
    ]);
    expect(reachable(writes, 'm3_directory')).toEqual(
      expect.arrayContaining(reachable(writes, 'm2_admin'))
    );
  });

  it('reaches the same reads under m3_directory as under m2_admin', () => {
    const reads = registered(READS);
    expect(reachable(reads, 'm3_directory')).toEqual(reachable(reads, 'm2_admin'));
  });

  // `m4_clients` is `m3_directory` plus the client create and delete, and nothing else.
  it('reaches under m4_clients the writes of m3_directory plus exactly the client create and delete', () => {
    expect(
      reachable(writes, 'm4_clients').filter(
        (entry) => !reachable(writes, 'm3_directory').includes(entry)
      )
    ).toEqual(['DELETE /api/admin/clients/id-1', 'POST /api/admin/clients']);
    expect(reachable(writes, 'm4_clients')).toEqual(
      expect.arrayContaining(reachable(writes, 'm3_directory'))
    );
  });

  it('reaches under m4_clients the reads of m3_directory plus exactly the client list and detail', () => {
    const reads = registered(READS);
    const before = new Set(reachable(reads, 'm3_directory'));
    expect(reachable(reads, 'm4_clients').filter((entry) => !before.has(entry))).toEqual([
      'GET /api/admin/clients',
      'GET /api/admin/clients/id-1',
    ]);
    expect(reachable(reads, 'm4_clients')).toEqual(expect.arrayContaining([...before]));
  });

  // `m5_users` is `m4_clients` plus user create/update/lifecycle/delete, creation operation state,
  // passkey enrolment links, ending a user's sign-ins and consents, the roles of a user, the
  // end-user groups, roles and role rules, and the invitations of administrators and of a tenant's
  // end users.
  it('reaches under m5_users the writes of m4_clients plus user lifecycle, enrolment link, session, consent, role, role rule, group and invitation writes', () => {
    expect(
      reachable(writes, 'm5_users').filter(
        (entry) => !reachable(writes, 'm4_clients').includes(entry)
      )
    ).toEqual([
      'DELETE /api/admin/admin-invitations/id-1',
      'DELETE /api/admin/groups/id-1',
      'DELETE /api/admin/groups/id-1/members/subjectId-1',
      'DELETE /api/admin/groups/id-1/roles/roleId-1',
      'DELETE /api/admin/role-assignment-rules/id-1',
      'DELETE /api/admin/roles/id-1',
      'DELETE /api/admin/tenants/id-1/invitations/inv_id-1',
      'DELETE /api/admin/users/id-1',
      'DELETE /api/admin/users/id-1/passkey-enrolment-links/current',
      'DELETE /api/admin/users/id-1/roles/assignmentId-1',
      'DELETE /api/admin/users/id-1/sessions',
      'DELETE /api/admin/users/userId-1/consents/clientId-1',
      'DELETE /api/admin/users/userId-1/refresh-tokens',
      'PATCH /api/admin/roles/id-1',
      'POST /api/admin/admin-invitations',
      'POST /api/admin/admin-invitations/id-1/resend',
      'POST /api/admin/groups',
      'POST /api/admin/groups/id-1/members',
      'POST /api/admin/groups/id-1/roles',
      'POST /api/admin/role-assignment-rules',
      'POST /api/admin/roles',
      'POST /api/admin/tenants/id-1/invitations',
      'POST /api/admin/users',
      'POST /api/admin/users/id-1/activate',
      'POST /api/admin/users/id-1/lock',
      'POST /api/admin/users/id-1/passkey-enrolment-links',
      'POST /api/admin/users/id-1/roles',
      'POST /api/admin/users/id-1/suspend',
      'POST /api/admin/users/userId-1/consent-records/statementId-1/withdraw',
      'PUT /api/admin/groups/id-1',
      'PUT /api/admin/role-assignment-rules/id-1',
      'PUT /api/admin/users/id-1',
    ]);
    expect(reachable(writes, 'm5_users')).toEqual(
      expect.arrayContaining(reachable(writes, 'm4_clients'))
    );
  });

  it('reaches under m5_users the reads of m4_clients plus invitations, end-user groups and roles, a creation operation, an enrolment link and consents', () => {
    const reads = registered(READS);
    const before = new Set(reachable(reads, 'm4_clients'));
    expect(reachable(reads, 'm5_users').filter((entry) => !before.has(entry))).toEqual([
      'GET /api/admin/admin-invitations',
      'GET /api/admin/groups',
      'GET /api/admin/groups/id-1/members',
      'GET /api/admin/groups/id-1/roles',
      'GET /api/admin/role-assignment-rules',
      'GET /api/admin/role-assignment-rules/id-1',
      'GET /api/admin/roles/id-1',
      'GET /api/admin/roles/id-1/assignments',
      'GET /api/admin/roles/id-1/group-assignments',
      'GET /api/admin/tenants/id-1/invitations',
      'GET /api/admin/users/id-1/passkey-enrolment-links/current',
      'GET /api/admin/users/operations/operationId-1',
      'GET /api/admin/users/userId-1/consent-records',
      'GET /api/admin/users/userId-1/consent-records/statementId-1/history',
      'GET /api/admin/users/userId-1/consents',
    ]);
    expect(reachable(reads, 'm5_users')).toEqual(expect.arrayContaining([...before]));
  });

  // `m6_tenants` is `m5_users` plus tenant creation, the service flow and screen pages, consent
  // statements, external identity providers, settings and profiles. Of the attribute mappings it
  // saves the sets, a connection's incoming mapping and the test users, and reaches the POSTs that
  // try one out, as it does those of the role rules. Settings are saved by category name, so the
  // sweep's stand-in category shows none.
  it('reaches under m6_tenants the writes of m5_users plus tenant creation, service flow, screen, consent statement, external provider, profile and attribute mapping writes, and trying a mapping or a role rule out', () => {
    expect(
      reachable(writes, 'm6_tenants').filter(
        (entry) => !reachable(writes, 'm5_users').includes(entry)
      )
    ).toEqual([
      'DELETE /api/admin/authentication-method-profiles/id-1',
      'DELETE /api/admin/consent-statements/id-1',
      'DELETE /api/admin/consent-statements/sid-1/versions/vid-1',
      'DELETE /api/admin/consent-statements/sid-1/versions/vid-1/localizations/lang-1',
      'DELETE /api/admin/external-providers/id-1',
      'DELETE /api/admin/identity-mapping/sets/id-1',
      'DELETE /api/admin/screens/id-1',
      'DELETE /api/admin/session-profiles/id-1',
      'PATCH /api/admin/flows/id-1',
      'PATCH /api/admin/flows/id-1/protection',
      'POST /api/admin/authentication-method-profiles',
      'POST /api/admin/consent-statements',
      'POST /api/admin/consent-statements/sid-1/versions',
      'POST /api/admin/consent-statements/sid-1/versions/vid-1/activate',
      'POST /api/admin/external-providers',
      'POST /api/admin/external-providers/id-1/register',
      'POST /api/admin/flows',
      'POST /api/admin/flows/id-1/publish',
      'POST /api/admin/identity-mapping/explain',
      'POST /api/admin/identity-mapping/inbound/idp/id-1/preview',
      'POST /api/admin/identity-mapping/inbound/op/id-1/preview',
      'POST /api/admin/identity-mapping/preview-effective',
      'POST /api/admin/identity-mapping/preview/csv',
      'POST /api/admin/identity-mapping/preview/oidc',
      'POST /api/admin/identity-mapping/preview/saml',
      'POST /api/admin/identity-mapping/sets',
      'POST /api/admin/identity-mapping/sets/id-1/preview-change',
      'POST /api/admin/role-assignment-rules/evaluate',
      'POST /api/admin/role-assignment-rules/id-1/test',
      'POST /api/admin/screens',
      'POST /api/admin/session-profiles',
      'POST /api/admin/signing-keys/emergency-rotate',
      'POST /api/admin/signing-keys/rotate',
      'POST /api/admin/tenants',
      'POST /api/admin/tenants/id-1/provisioning/retry',
      'PUT /api/admin/authentication-method-profiles/id-1',
      'PUT /api/admin/clients/id-1/service-flow',
      'PUT /api/admin/consent-statements/id-1',
      'PUT /api/admin/consent-statements/sid-1/versions/vid-1',
      'PUT /api/admin/consent-statements/sid-1/versions/vid-1/localizations/lang-1',
      'PUT /api/admin/external-providers/id-1',
      'PUT /api/admin/flow-assignments',
      'PUT /api/admin/identity-mapping/inbound/idp/id-1',
      'PUT /api/admin/identity-mapping/inbound/op/id-1',
      'PUT /api/admin/identity-mapping/sets/id-1',
      'PUT /api/admin/identity-mapping/test-users',
      'PUT /api/admin/screens/id-1',
      'PUT /api/admin/session-profiles/id-1',
    ]);
    expect(reachable(writes, 'm6_tenants')).toEqual(
      expect.arrayContaining(reachable(writes, 'm5_users'))
    );
  });

  // Every category of the settings catalogue, so one added later is refused until a list names it.
  it('saves under m6_tenants the settings categories named for each scope, and no other', () => {
    const saved = (prefix: string) =>
      Object.keys(ALL_CATEGORY_META)
        .filter((category) =>
          isAwsAdminApiRoute('PATCH', `${prefix}/settings/${category}`, 'm6_tenants')
        )
        .sort();
    expect(saved('/api/admin/tenants/tenant-1')).toEqual([
      'account-lifecycle',
      'assurance',
      'authentication-methods',
      'check',
      'credential-enrolment',
      'feature-flags',
      'federation',
      'groups',
      'institution',
      'login-entry',
      'login-ui',
      'oauth',
      'rate-limit',
      'security',
      'self-service',
      'session',
      'tenant-discovery-ui',
      'tokens',
    ]);
    expect(saved('/api/admin/clients/client-1')).toEqual(['login-ui', 'oauth', 'security']);
    expect(saved('/api/admin/platform')).toEqual([
      'admin-invitations',
      'authentication-methods',
      'environment-banner',
      'feature-flags',
      'login-entry',
      'machine-access',
      'profiles',
      'security',
      'session',
      'tenant-discovery-ui',
    ]);
  });

  it('reaches under m6_tenants the reads of m5_users plus tenants, service flows, screens, external providers, attribute mappings, settings and what those pages choose from', () => {
    const reads = registered(READS);
    const before = new Set(reachable(reads, 'm5_users'));
    expect(reachable(reads, 'm6_tenants').filter((entry) => !before.has(entry))).toEqual([
      'GET /api/admin/authentication-method-profiles',
      'GET /api/admin/authentication-method-profiles/id-1',
      'GET /api/admin/clients/clientId-1/settings',
      'GET /api/admin/clients/clientId-1/settings/environment-banner',
      'GET /api/admin/clients/id-1/service-flow',
      'GET /api/admin/consent-statements',
      'GET /api/admin/consent-statements/id-1',
      'GET /api/admin/consent-statements/sid-1/versions',
      'GET /api/admin/consent-statements/sid-1/versions/vid-1/localizations',
      'GET /api/admin/consent-statements/usage',
      'GET /api/admin/custom-claims',
      'GET /api/admin/external-providers',
      'GET /api/admin/external-providers/id-1',
      'GET /api/admin/flow-assignments',
      'GET /api/admin/flows/id-1',
      'GET /api/admin/identity-mapping/attribute-fields',
      'GET /api/admin/identity-mapping/attribute-groups',
      'GET /api/admin/identity-mapping/catalogs',
      'GET /api/admin/identity-mapping/destination-profiles',
      'GET /api/admin/identity-mapping/effective',
      'GET /api/admin/identity-mapping/external-schemas',
      'GET /api/admin/identity-mapping/failures',
      'GET /api/admin/identity-mapping/history',
      'GET /api/admin/identity-mapping/inbound/idp/id-1',
      'GET /api/admin/identity-mapping/inbound/op/id-1',
      'GET /api/admin/identity-mapping/protocol-schemas',
      'GET /api/admin/identity-mapping/schema-readiness',
      'GET /api/admin/identity-mapping/sets',
      'GET /api/admin/identity-mapping/sets/compare',
      'GET /api/admin/identity-mapping/sets/id-1',
      'GET /api/admin/identity-mapping/source-profiles',
      'GET /api/admin/identity-mapping/templates',
      'GET /api/admin/identity-mapping/test-users',
      'GET /api/admin/identity-mapping/usage',
      'GET /api/admin/screens',
      'GET /api/admin/screens/id-1',
      'GET /api/admin/screens/id-1/responses',
      'GET /api/admin/session-profiles',
      'GET /api/admin/session-profiles/id-1',
      'GET /api/admin/signing-keys/status',
      'GET /api/admin/tenant-flow-presets',
      'GET /api/admin/tenants/id-1',
      'GET /api/admin/tenants/id-1/provisioning',
      'GET /api/admin/tenants/tenantId-1/settings/environment-banner',
    ]);
    expect(reachable(reads, 'm6_tenants')).toEqual(expect.arrayContaining([...before]));
  });
});
