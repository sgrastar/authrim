import type { Context } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { authenticateAdminSessionForTenant } from '../../middleware/admin-auth';
import {
  ApprovalRequestRepository,
  type StepUpRequestRow,
} from '../../repositories/admin/admin-approval-request';
import { AdminSecondFactorRepository } from '../../repositories/admin/admin-second-factor';
import { d1Binding } from '../../repositories/__tests__/helpers/two-connection-stores';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import type { Env } from '../../types/env';
import {
  adminStepUpL3RoleApplies,
  buildAdminStepUpApprovalRequest,
  classifyAdminStepUpApprover,
  decidedAdminStepUpApprovalsJson,
  evaluateAdminStepUpApprover,
  explainAdminStepUpApprover,
  findEligibleAdminStepUpApprovers,
  listAdminStepUpTenantTopAdmins,
  readAdminStepUpApproval,
  resolveAdminStepUpL3Policy,
  usedAdminStepUpApprovalsJson,
  type AdminStepUpApproverCandidate,
  type AdminStepUpL3Policy,
  type ClassifyAdminStepUpApproverInput,
} from '../admin-step-up-approval';

const NOW = 1_800_000_000_000;
const TENANT = 'tenant-a';
const DEFAULTS = resolveAdminStepUpL3Policy({});
const policy = (changes: Partial<AdminStepUpL3Policy> = {}): AdminStepUpL3Policy => ({
  ...DEFAULTS,
  ...changes,
});

describe('resolveAdminStepUpL3Policy', () => {
  it('uses the secure defaults for missing and unreadable values', () => {
    const expected: AdminStepUpL3Policy = {
      appliesToRoles: 'all',
      includeTopRank: false,
      approverRank: 'higher_only',
      approverScope: 'tenant',
      requestTtlSeconds: 3600,
      useWindowSeconds: 900,
      maxOpenRequests: 3,
    };
    expect(resolveAdminStepUpL3Policy({})).toEqual(expected);
    expect(
      resolveAdminStepUpL3Policy({
        'security.admin_step_up_l3_applies_to_roles': 'ar_support',
        'security.admin_step_up_l3_include_top_rank': 'true',
        'security.admin_step_up_l3_approver_rank': 'anyone',
        'security.admin_step_up_l3_approver_scope': 7,
        'security.admin_step_up_l3_request_ttl_seconds': 86401,
        'security.admin_step_up_l3_approval_use_window_seconds': 59,
        'security.admin_step_up_l3_max_open_requests': 1.5,
      })
    ).toEqual(expected);
  });

  it('reads valid values', () => {
    expect(
      resolveAdminStepUpL3Policy({
        'security.admin_step_up_l3_applies_to_roles': ['ar_support'],
        'security.admin_step_up_l3_include_top_rank': true,
        'security.admin_step_up_l3_approver_rank': 'peers_allowed',
        'security.admin_step_up_l3_approver_scope': 'operator_groups',
        'security.admin_step_up_l3_request_ttl_seconds': 300,
        'security.admin_step_up_l3_approval_use_window_seconds': 3600,
        'security.admin_step_up_l3_max_open_requests': 20,
      })
    ).toEqual({
      appliesToRoles: new Set(['ar_support']),
      includeTopRank: true,
      approverRank: 'peers_allowed',
      approverScope: 'operator_groups',
      requestTtlSeconds: 300,
      useWindowSeconds: 3600,
      maxOpenRequests: 20,
    });
  });

  it('applies to the listed roles, to all with *, and to nobody with an empty list', () => {
    const applies = (roles: unknown) =>
      adminStepUpL3RoleApplies(
        ['ar_support'],
        resolveAdminStepUpL3Policy({ 'security.admin_step_up_l3_applies_to_roles': roles })
      );
    expect(applies(['ar_support'])).toBe(true);
    expect(applies(['ar_viewer'])).toBe(false);
    expect(applies(['ar_viewer', '*'])).toBe(true);
    expect(applies([])).toBe(false);
    expect(applies(undefined)).toBe(true);
  });
});

describe('classifyAdminStepUpApprover', () => {
  const input = (
    candidate: Partial<AdminStepUpApproverCandidate> = {},
    rest: Partial<Omit<ClassifyAdminStepUpApproverInput, 'candidate'>> = {}
  ): ClassifyAdminStepUpApproverInput => ({
    operatorId: 'operator',
    operatorLevel: 40,
    operatorGroupIds: [],
    tenantTop: 80,
    policy: policy(),
    ...rest,
    candidate: {
      adminUserId: 'approver',
      level: 60,
      tenantScoped: true,
      groupIds: [],
      canApprove: true,
      hasAllowedSecondFactor: true,
      ...candidate,
    },
  });
  const peers = { policy: policy({ approverRank: 'peers_allowed' }) };
  const groups = { policy: policy({ approverScope: 'operator_groups' }) };

  it.each([
    ['a higher rank is an escalation', input(), 'escalation'],
    ['an equal rank is refused by default', input({ level: 40 }), null],
    ['an equal rank is a peer when peers may approve', input({ level: 40 }, peers), 'peer'],
    ['a lower rank never approves, peers allowed or not', input({ level: 39 }, peers), null],
    ['at the tenant top a peer may approve', input({ level: 80 }, { operatorLevel: 80 }), 'peer'],
    ['at the tenant top a lower rank may not', input({ level: 79 }, { operatorLevel: 80 }), null],
    // A platform operator ranks with the tenant's top, not above it
    ['a global operator is capped', input({ level: 80 }, { operatorLevel: 100 }), 'peer'],
    // ... and an approver above the top is no escalation for an operator at it
    ['a global approver is capped', input({ level: 100 }, { operatorLevel: 80 }), 'peer'],
    ['the group range needs a shared group', input({ groupIds: ['g2'] }, groups), null],
    [
      'a shared group is in range',
      input({ groupIds: ['g2', 'g1'] }, { ...groups, operatorGroupIds: ['g1'] }),
      'escalation',
    ],
    ['the tenant top is always in range', input({ level: 80 }, groups), 'escalation'],
    ['not the operator', input({ adminUserId: 'operator', level: 80 }), null],
    ['not without the permission', input({ canApprove: false }), null],
    ['not without a second factor', input({ hasAllowedSecondFactor: false }), null],
    ['not a platform-only admin', input({ level: 100, tenantScoped: false }), null],
  ])('%s', (_label, given, expected) => {
    expect(classifyAdminStepUpApprover(given)).toBe(expected);
  });

  it.each([
    ['self', input({ adminUserId: 'operator' })],
    ['scope', input({ tenantScoped: false })],
    ['scope', input({}, groups)],
    ['permission', input({ canApprove: false })],
    ['rank', input({ level: 40 })],
    ['second_factor', input({ hasAllowedSecondFactor: false })],
  ])('names the reason: %s', (refusal, given) => {
    expect(explainAdminStepUpApprover(given)).toEqual({ form: null, refusal });
  });
});

describe('finding approvers in the real admin schema', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let sequence = 0;

  const addAdmin = (
    id: string,
    home = TENANT,
    factor: 'hardware' | 'totp' | 'none' = 'hardware'
  ) => {
    db.prepare(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', 1, 1)`
    ).run(id, home, `${id}@example.test`);
    if (factor === 'none') return;
    db.prepare(
      `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status,
         credential_id, public_key, totp_secret_encrypted, secret_key_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, 1)`
    ).run(
      `cred-${id}`,
      home,
      id,
      factor === 'totp' ? 'second_factor_totp' : 'second_factor_webauthn',
      factor === 'totp' ? null : `cred-${id}`,
      factor === 'totp' ? null : 'cGs=',
      factor === 'totp' ? 'secret' : null,
      factor === 'totp' ? 1 : null
    );
  };
  const addRole = (
    id: string,
    level: number,
    permissions: string[],
    inheritsFrom: string | null = null,
    tenantId = TENANT
  ) =>
    db
      .prepare(
        `INSERT INTO admin_roles (id, tenant_id, name, permissions_json, hierarchy_level,
           role_type, is_system, created_at, updated_at, inherits_from)
         VALUES (?, ?, ?, ?, ?, 'custom', 0, 1, 1, ?)`
      )
      .run(id, tenantId, id, JSON.stringify(permissions), level, inheritsFrom);
  const assign = (
    adminUserId: string,
    roleId: string,
    options: { scope?: 'tenant' | 'global'; scopeId?: string | null; expiresAt?: number } = {}
  ) => {
    const scope = options.scope ?? 'tenant';
    sequence += 1;
    db.prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id,
         scope_type, scope_id, expires_at, created_at)
       VALUES (?, (SELECT tenant_id FROM admin_users WHERE id = ?), ?, ?, ?, ?, ?, 1)`
    ).run(
      `ra-${sequence}`,
      adminUserId,
      adminUserId,
      roleId,
      scope,
      scope === 'global' ? null : options.scopeId === undefined ? TENANT : options.scopeId,
      options.expiresAt ?? null
    );
  };
  const addGroup = (id: string, members: string[], tenantId = TENANT) => {
    db.prepare(
      `INSERT INTO admin_groups (id, tenant_id, group_key, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 1)`
    ).run(id, tenantId, id, id);
    for (const member of members) {
      db.prepare(
        `INSERT INTO admin_group_members (id, tenant_id, admin_group_id, admin_user_id, created_at)
         VALUES (?, ?, ?, ?, 1)`
      ).run(`${id}-${member}`, tenantId, id, member);
    }
  };
  const lookup = (operatorId: string, changes: Partial<AdminStepUpL3Policy> = {}) => ({
    targetTenantId: TENANT,
    operator: { userId: operatorId },
    policy: policy(changes),
    allowedKinds: undefined as unknown,
    now: NOW,
  });
  const find = async (operatorId: string, changes: Partial<AdminStepUpL3Policy> = {}) =>
    findEligibleAdminStepUpApprovers(adapter, lookup(operatorId, changes));
  const ids = (result: { approvers: Array<{ adminUserId: string }> }) =>
    result.approvers.map((entry) => entry.adminUserId).sort();

  beforeEach(() => {
    ({ db, adapter } = sqliteAdapter('admin'));
    db.exec('PRAGMA foreign_keys = ON');
    // A lead approves too, below the tenant admin (80); support is 40 and may not approve
    addRole('lead', 60, ['admin:approvals:approve']);
    addAdmin('operator');
    assign('operator', 'role_ar_support');
    addAdmin('boss');
    assign('boss', 'role_ar_tenant_admin');
  });

  const addLead = (id: string, home = TENANT) => {
    addAdmin(id, home);
    assign(id, 'role_ar_viewer');
    assign(id, 'lead');
  };

  it('finds the higher-ranked admins who may approve, with the ranks', async () => {
    addLead('lead-1');
    addAdmin('support-2');
    assign('support-2', 'role_ar_support');
    expect(await find('operator')).toEqual({
      approvers: [
        { adminUserId: 'boss', form: 'escalation' },
        { adminUserId: 'lead-1', form: 'escalation' },
      ],
      awaitingFactor: [],
      tenantTop: 80,
      operatorRank: 40,
      operatorIsTop: false,
      operatorRoles: ['ar_support'],
      truncated: false,
    });
  });

  it('gives the roles the operator holds in the target tenant only', async () => {
    addLead('lead-1');
    // Assigned for another tenant, or expired: not a role here.
    assign('lead-1', 'role_ar_support', { scopeId: 'tenant-b' });
    assign('operator', 'role_ar_tenant_admin', { expiresAt: NOW });
    expect((await find('lead-1')).operatorRoles.sort()).toEqual(['ar_viewer', 'lead']);
    expect((await find('operator')).operatorRoles).toEqual(['ar_support']);

    // A platform admin's global role counts everywhere.
    addAdmin('platform', 'default');
    assign('platform', 'role_ar_super_admin', { scope: 'global' });
    expect((await find('platform')).operatorRoles).toEqual(['ar_super_admin']);

    // Nobody here: no roles, so a list of roles never applies while `*` does.
    addAdmin('elsewhere', 'tenant-b');
    const none = (await find('elsewhere')).operatorRoles;
    expect(none).toEqual([]);
    expect(
      adminStepUpL3RoleApplies(none, policy({ appliesToRoles: new Set(['ar_support']) }))
    ).toBe(false);
    expect(adminStepUpL3RoleApplies(none, policy())).toBe(true);
  });

  it('offers a peer only where peers may approve, or at the tenant top', async () => {
    addLead('lead-1');
    addLead('lead-2');
    addAdmin('boss-2');
    assign('boss-2', 'role_ar_tenant_admin');

    expect(ids(await find('lead-1'))).toEqual(['boss', 'boss-2']);
    expect((await find('lead-1', { approverRank: 'peers_allowed' })).approvers).toContainEqual({
      adminUserId: 'lead-2',
      form: 'peer',
    });
    expect(await find('boss')).toMatchObject({
      approvers: [{ adminUserId: 'boss-2', form: 'peer' }],
      operatorIsTop: true,
    });
  });

  it.each([
    ['inactive', "UPDATE admin_users SET is_active = 0 WHERE id = 'boss'"],
    ['suspended', "UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'"],
    ['locked', "UPDATE admin_users SET status = 'locked' WHERE id = 'boss'"],
    [
      'without a second factor',
      "UPDATE admin_credentials SET status = 'revoked', revoked_at = 2 WHERE admin_user_id = 'boss'",
    ],
    [
      'whose assignment expired',
      `UPDATE admin_role_assignments SET expires_at = ${NOW} WHERE admin_user_id = 'boss'`,
    ],
    [
      'assigned for another tenant only',
      "UPDATE admin_role_assignments SET scope_id = 'tenant-b' WHERE admin_user_id = 'boss'",
    ],
  ])('leaves out an admin %s', async (_label, sql) => {
    expect(ids(await find('operator'))).toEqual(['boss']);
    db.exec(sql);
    expect(ids(await find('operator'))).toEqual([]);
    expect(
      await evaluateAdminStepUpApprover(adapter, { ...lookup('operator'), approverId: 'boss' })
    ).toMatchObject({ form: null });
  });

  it('counts a legacy tenant assignment without a scope in its own tenant', async () => {
    db.exec("UPDATE admin_role_assignments SET scope_id = NULL WHERE admin_user_id = 'boss'");
    expect(ids(await find('operator'))).toEqual(['boss']);
    expect(
      (
        await findEligibleAdminStepUpApprovers(adapter, {
          ...lookup('operator'),
          targetTenantId: 'tenant-b',
        })
      ).approvers
    ).toEqual([]);
  });

  it('accepts a code app only where the tenant allows it', async () => {
    addAdmin('boss-totp', TENANT, 'totp');
    assign('boss-totp', 'role_ar_tenant_admin');
    expect(ids(await find('operator'))).toEqual(['boss']);
    expect(
      ids(
        await findEligibleAdminStepUpApprovers(adapter, {
          ...lookup('operator'),
          allowedKinds: ['hardware', 'totp'],
        })
      )
    ).toEqual(['boss', 'boss-totp']);
  });

  it('takes the approve permission through role inheritance and group grants', async () => {
    addRole('deputy', 50, [], 'lead');
    addAdmin('deputy-1');
    assign('deputy-1', 'role_ar_viewer');
    assign('deputy-1', 'deputy');
    // The role comes through a group
    addAdmin('grouped');
    addGroup('g-admins', ['grouped']);
    db.prepare(
      `INSERT INTO admin_group_role_grants (id, tenant_id, admin_group_id, admin_role_id,
         scope_type, scope_id, created_at, updated_at)
       VALUES ('grant-1', ?, 'g-admins', 'role_ar_tenant_admin', 'tenant', ?, 1, 1)`
    ).run(TENANT, TENANT);
    expect(ids(await find('operator'))).toEqual(['boss', 'deputy-1', 'grouped']);
  });

  it('leaves out an admin with no role that may sign in, for the tenant top as well', async () => {
    addRole('chief', 95, ['admin:approvals:approve']);
    addAdmin('never-signs-in');
    assign('never-signs-in', 'chief');
    expect(await find('operator')).toMatchObject({
      approvers: [{ adminUserId: 'boss' }],
      tenantTop: 80,
    });
  });

  it('keeps platform-only admins out: neither approvers nor the tenant top', async () => {
    addAdmin('platform', 'default');
    assign('platform', 'role_ar_super_admin', { scope: 'global' });
    expect(await find('operator')).toMatchObject({
      approvers: [{ adminUserId: 'boss' }],
      tenantTop: 80,
    });
    // As the operator, a platform admin ranks with the tenant's top
    expect(await find('platform')).toEqual({
      approvers: [{ adminUserId: 'boss', form: 'peer' }],
      awaitingFactor: [],
      tenantTop: 80,
      operatorRank: 80,
      operatorIsTop: true,
      operatorRoles: ['ar_super_admin'],
      truncated: false,
    });
  });

  it('ranks among all candidates, and finds no approver, in a tenant with no admin of its own', async () => {
    addAdmin('platform', 'default');
    assign('platform', 'role_ar_super_admin', { scope: 'global' });
    addAdmin('platform-2', 'default');
    assign('platform-2', 'role_ar_super_admin', { scope: 'global' });
    expect(
      await findEligibleAdminStepUpApprovers(adapter, {
        ...lookup('platform'),
        targetTenantId: 'tenant-empty',
      })
    ).toMatchObject({ approvers: [], tenantTop: 100, operatorRank: 100, operatorIsTop: true });
  });

  it('ignores a tenant assignment held by an admin of another tenant who cannot reach this one', async () => {
    addAdmin('outsider', 'tenant-b');
    assign('outsider', 'role_ar_tenant_admin', { scopeId: TENANT });
    expect(ids(await find('operator'))).toEqual(['boss']);
    // With a platform-wide role as well, session authentication lets them in
    assign('outsider', 'role_ar_viewer', { scope: 'global' });
    expect(ids(await find('operator'))).toEqual(['boss', 'outsider']);
  });

  it('names apart the admins who only lack an active second factor of an allowed kind', async () => {
    addAdmin('totp-lead', TENANT, 'totp');
    assign('totp-lead', 'lead');
    assign('totp-lead', 'role_ar_viewer');
    addAdmin('bare-admin', TENANT, 'none');
    assign('bare-admin', 'role_ar_tenant_admin');
    // Something else is missing as well: the permission, the rank, the sign-in, the assignment.
    addAdmin('bare-peer', TENANT, 'none');
    assign('bare-peer', 'role_ar_support');
    addAdmin('bare-suspended', TENANT, 'none');
    assign('bare-suspended', 'role_ar_tenant_admin');
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'bare-suspended'`);
    addAdmin('bare-expired', TENANT, 'none');
    assign('bare-expired', 'role_ar_tenant_admin', { expiresAt: NOW });

    const result = await find('operator');
    expect(ids(result)).toEqual(['boss']);
    expect(result.awaitingFactor).toHaveLength(2);
    expect(result.awaitingFactor).toEqual(
      expect.arrayContaining([
        { adminUserId: 'bare-admin', form: 'escalation' },
        { adminUserId: 'totp-lead', form: 'escalation' },
      ])
    );
    // They still may not approve.
    expect(
      await evaluateAdminStepUpApprover(adapter, {
        ...lookup('operator'),
        approverId: 'bare-admin',
      })
    ).toMatchObject({ form: null, refusal: 'second_factor' });

    // Out of the group range counts as missing something else; the tenant top is always in it.
    expect((await find('operator', { approverScope: 'operator_groups' })).awaitingFactor).toEqual([
      { adminUserId: 'bare-admin', form: 'escalation' },
    ]);

    // Whichever kinds are allowed, an approver moves between the lists and is never dropped.
    const narrowed = await findEligibleAdminStepUpApprovers(adapter, {
      ...lookup('operator'),
      allowedKinds: ['hardware'],
    });
    const allowedNow = await findEligibleAdminStepUpApprovers(adapter, {
      ...lookup('operator'),
      allowedKinds: ['hardware', 'totp'],
    });
    expect(ids(narrowed)).toEqual(['boss']);
    expect(ids(allowedNow)).toEqual(['boss', 'totp-lead']);
    for (const outcome of [narrowed, allowedNow]) {
      expect(
        [...outcome.approvers, ...outcome.awaitingFactor].map((entry) => entry.adminUserId).sort()
      ).toEqual(['bare-admin', 'boss', 'totp-lead']);
    }
  });

  it('limits the range to shared groups, except for the tenant top', async () => {
    addLead('lead-in');
    addLead('lead-out');
    addGroup('g1', ['operator', 'lead-in']);
    addGroup('g2', ['lead-out']);
    expect(ids(await find('operator', { approverScope: 'operator_groups' }))).toEqual([
      'boss',
      'lead-in',
    ]);
  });

  it('never takes an operator with no standing in the tenant for its top', async () => {
    db.exec('DELETE FROM admin_role_assignments');
    expect(await find('operator')).toEqual({
      approvers: [],
      awaitingFactor: [],
      tenantTop: 0,
      operatorRank: 0,
      operatorIsTop: false,
      operatorRoles: [],
      truncated: false,
    });
  });

  it('says when there are more than 500 assignments and still ranks exactly', async () => {
    db.exec('BEGIN');
    for (let index = 0; index < 501; index += 1) {
      const id = `bulk-${String(index).padStart(3, '0')}`;
      addAdmin(id, TENANT, 'none');
      assign(id, 'role_ar_tenant_admin');
    }
    // Tenant role and higher platform role: the tenant role is past the limit
    addAdmin('both', 'default');
    assign('both', 'role_ar_super_admin', { scope: 'global' });
    assign('both', 'role_ar_viewer');
    addLead('lead-late');
    db.exec('COMMIT');

    const result = await find('operator');
    expect(result).toMatchObject({
      tenantTop: 100,
      operatorRank: 40,
      operatorIsTop: false,
      truncated: true,
    });
    expect(ids(result)).not.toContain('lead-late');
    // One known admin is judged exactly, wherever their rows are
    expect(
      await evaluateAdminStepUpApprover(adapter, { ...lookup('operator'), approverId: 'lead-late' })
    ).toEqual({ form: 'escalation', refusal: null, approverRank: 60, operatorRank: 40 });
  });

  it('lists the admins of the tenant top, counted as the top itself is', async () => {
    const top = (targetTenantId = TENANT, limit = 20) =>
      listAdminStepUpTenantTopAdmins(adapter, { targetTenantId, now: NOW, limit });
    addLead('lead-1');
    addAdmin('boss-2', TENANT, 'none');
    assign('boss-2', 'role_ar_tenant_admin');
    addAdmin('boss-expired');
    assign('boss-expired', 'role_ar_tenant_admin', { expiresAt: NOW });
    addAdmin('boss-suspended');
    assign('boss-suspended', 'role_ar_tenant_admin');
    db.exec("UPDATE admin_users SET status = 'suspended' WHERE id = 'boss-suspended'");
    // The same level as the top, but no role that may sign in
    addRole('chief', 80, ['admin:approvals:approve']);
    addAdmin('never-signs-in');
    assign('never-signs-in', 'chief');
    addAdmin('outsider', 'tenant-b');
    assign('outsider', 'role_ar_tenant_admin', { scopeId: TENANT });
    // Ranks above the top and at it, from the platform only
    addAdmin('platform', 'default');
    assign('platform', 'role_ar_super_admin', { scope: 'global' });
    addAdmin('platform-80', 'default');
    assign('platform-80', 'role_ar_tenant_admin', { scope: 'global' });

    expect(await top()).toEqual(['boss', 'boss-2']);
    expect(await top(TENANT, 1)).toEqual(['boss']);
    // With no admin of its own, a tenant's top is the platform's
    expect(await top('tenant-empty')).toEqual(['platform']);
    db.exec('DELETE FROM admin_role_assignments');
    expect(await top()).toEqual([]);
  });

  it('gives the reason one admin may not approve', async () => {
    addLead('lead-1');
    addAdmin('support-2');
    assign('support-2', 'role_ar_support');
    addAdmin('boss-no-key', TENANT, 'none');
    assign('boss-no-key', 'role_ar_tenant_admin');
    const reason = async (
      approverId: string,
      operatorId = 'operator',
      changes: Partial<AdminStepUpL3Policy> = {}
    ) =>
      (await evaluateAdminStepUpApprover(adapter, { ...lookup(operatorId, changes), approverId }))
        .refusal;
    expect(await reason('operator')).toBe('self');
    expect(await reason('nobody')).toBe('scope');
    expect(await reason('support-2')).toBe('permission');
    expect(await reason('lead-1', 'boss')).toBe('rank');
    expect(await reason('lead-1', 'operator', { approverScope: 'operator_groups' })).toBe('scope');
    expect(await reason('boss-no-key')).toBe('second_factor');
    expect(await reason('boss')).toBeNull();
  });

  it('agrees with session authentication on the level and the permission', async () => {
    addRole('deputy', 50, [], 'lead');
    addRole('expired-top', 99, ['*']);
    addAdmin('mixed', 'default');
    assign('mixed', 'role_ar_viewer', { scope: 'global' });
    assign('mixed', 'role_ar_tenant_admin');
    addAdmin('deputy-1');
    assign('deputy-1', 'role_ar_viewer');
    assign('deputy-1', 'deputy');
    assign('deputy-1', 'expired-top', { expiresAt: 1 });
    const context = {
      env: { DB_ADMIN: d1Binding(db) } as unknown as Env,
    } as unknown as Context<{ Bindings: Env }>;

    for (const id of ['operator', 'boss', 'mixed', 'deputy-1']) {
      db.prepare(
        `INSERT INTO admin_sessions (id, tenant_id, admin_user_id, created_at, expires_at)
         VALUES (?, (SELECT tenant_id FROM admin_users WHERE id = ?), ?, 1, ?)`
      ).run(`session-${id}`, id, id, Date.now() + 600_000);
      const auth = await authenticateAdminSessionForTenant(
        context,
        `session-${id}`,
        undefined,
        TENANT
      );
      expect(auth).not.toBeNull();
      const verdict = await evaluateAdminStepUpApprover(adapter, {
        ...lookup('nobody'),
        approverId: id,
      });
      expect(verdict.approverRank).toBe(auth?.hierarchyLevel);
      expect(verdict.refusal === null).toBe(
        (auth?.permissions ?? []).some((entry) => entry === 'admin:approvals:approve')
      );
    }
  });

  it('reads active factor kinds for more admins than one statement binds', async () => {
    const many = Array.from({ length: 205 }, (_, index) => `many-${index}`);
    for (const id of many) addAdmin(id, TENANT, id === 'many-204' ? 'totp' : 'hardware');
    db.exec(
      "UPDATE admin_credentials SET status = 'revoked', revoked_at = 2 WHERE id = 'cred-many-0'"
    );
    const kinds = await new AdminSecondFactorRepository(adapter).listActiveKindsByUsers([
      ...many,
      'many-1',
    ]);
    expect(kinds.size).toBe(204);
    expect(kinds.has('many-0')).toBe(false);
    expect(kinds.get('many-1')).toEqual(['webauthn_credential']);
    expect(kinds.get('many-204')).toEqual(['totp']);
  });
});

describe('the stored request', () => {
  let adapter: DatabaseAdapter;
  let repo: ApprovalRequestRepository;

  const build = (note?: string) =>
    buildAdminStepUpApprovalRequest({
      // A full binding is accepted structurally; its session must not reach the row.
      binding: {
        adminUserId: 'operator',
        sessionId: 'secret-session',
        homeTenantId: 'default',
        targetTenantId: TENANT,
        level: 'L3',
        operation: 'client.trust.activate',
        operationHash: 'hash-1',
        display: { client: 'App', enabled: true },
      } as Parameters<typeof buildAdminStepUpApprovalRequest>[0]['binding'],
      alsoCovers: ['tenant.backup.export'],
      operatorRank: 40,
      policy: DEFAULTS,
      note,
      now: NOW,
    });

  const store = async (note?: string): Promise<StepUpRequestRow> => {
    const { request, steps } = build(note);
    const prepared = repo.prepareApprovalRequest(request, steps);
    await adapter.batch([prepared.statement]);
    const row = await repo.getStepUpRequestByPublicId(prepared.request.public_request_id, TENANT);
    if (!row) throw new Error('request was not stored');
    return row;
  };
  const approve = (row: StepUpRequestRow): StepUpRequestRow => ({
    ...row,
    status: 'approved',
    decided_at: NOW + 1,
    approvals_json: decidedAdminStepUpApprovalsJson(row, {
      decision: 'approved',
      approverId: 'boss',
      form: 'escalation',
      approverRank: 80,
      operatorRank: 40,
      approverFactorId: 'factor-boss',
      now: NOW + 1,
    }) as string,
  });
  const editStep = (row: StepUpRequestRow, changes: Record<string, unknown>) => ({
    ...row,
    approvals_json: JSON.stringify([
      { ...(JSON.parse(row.approvals_json) as Array<Record<string, unknown>>)[0], ...changes },
    ]),
  });

  beforeEach(() => {
    ({ adapter } = sqliteAdapter('admin'));
    repo = new ApprovalRequestRepository(adapter);
  });

  it('stores the request with its pending step and reads it back, without the session', async () => {
    const row = await store('  please  ');
    expect(JSON.stringify(row)).not.toContain('secret-session');
    expect(readAdminStepUpApproval(row)).toEqual({
      requestId: row.id,
      publicRequestId: row.public_request_id,
      targetTenantId: TENANT,
      operation: 'client.trust.activate',
      operationHash: 'hash-1',
      alsoCovers: ['tenant.backup.export'],
      operatorId: 'operator',
      operatorHomeTenantId: 'default',
      operatorLevel: 40,
      display: { client: 'App', enabled: true },
      policy: { approverRank: 'higher_only', approverScope: 'tenant' },
      note: 'please',
      status: 'pending',
      stepId: expect.any(String) as string,
      approverId: null,
      approverLevel: null,
      form: null,
      method: null,
      approverFactorId: null,
      requestedAt: NOW,
      expiresAt: NOW + 3_600_000,
      decidedAt: null,
      usedAt: null,
    });
  });

  it('records an approval, then its use once', async () => {
    const approved = approve(await store());
    expect(readAdminStepUpApproval(approved)).toMatchObject({
      status: 'approved',
      approverId: 'boss',
      approverLevel: 80,
      form: 'escalation',
      method: 'admin_step_up_l2',
      approverFactorId: 'factor-boss',
      decidedAt: NOW + 1,
      usedAt: null,
    });
    const used = {
      ...approved,
      approvals_json: usedAdminStepUpApprovalsJson(approved, NOW + 2) as string,
    };
    expect(readAdminStepUpApproval(used)?.usedAt).toBe(NOW + 2);
    expect(usedAdminStepUpApprovalsJson(used, NOW + 3)).toBeNull();
  });

  it('claims no proof for a denial, and no use of one', async () => {
    const row = await store();
    const denied = {
      ...row,
      status: 'denied',
      decided_at: NOW + 1,
      approvals_json: decidedAdminStepUpApprovalsJson(row, {
        decision: 'denied',
        approverId: 'boss',
        form: 'escalation',
        approverRank: 80,
        operatorRank: 40,
        // Whatever is passed: a denial rests on no factor.
        approverFactorId: 'factor-boss',
        reasonNote: 'not today',
        now: NOW + 1,
      }) as string,
    };
    expect(readAdminStepUpApproval(denied)).toMatchObject({
      status: 'denied',
      approverId: 'boss',
      method: null,
      approverFactorId: null,
    });
    expect(usedAdminStepUpApprovalsJson(denied, NOW + 2)).toBeNull();
  });

  it('refuses to decide for the operator, or twice, and to use a pending request', async () => {
    const row = await store();
    const decision = {
      decision: 'approved',
      approverId: 'boss',
      form: 'escalation',
      approverRank: 80,
      operatorRank: 40,
      approverFactorId: 'factor-boss',
      now: NOW,
    } as const;
    expect(
      decidedAdminStepUpApprovalsJson(row, { ...decision, approverId: 'operator' })
    ).toBeNull();
    expect(decidedAdminStepUpApprovalsJson(approve(row), decision)).toBeNull();
    for (const approverFactorId of [null, '']) {
      expect(decidedAdminStepUpApprovalsJson(row, { ...decision, approverFactorId })).toBeNull();
    }
    expect(usedAdminStepUpApprovalsJson(row, NOW)).toBeNull();
  });

  it('refuses a row that is not a well-formed step-up request', async () => {
    const row = await store();
    const approved = approve(row);
    const scope = JSON.parse(row.scope_json) as Record<string, unknown>;
    const withScope = (changes: Record<string, unknown>) => ({
      ...row,
      scope_json: JSON.stringify({ ...scope, ...changes }),
    });
    const bad: StepUpRequestRow[] = [
      { ...row, request_surface: 'admin_audit_detail' },
      { ...row, policy_preset: 'support_case_default' },
      { ...row, requester_subject_type: 'end_user' },
      { ...row, requested_action: 'unknown.operation' },
      { ...row, requested_action: 'tenant.backup.export' },
      { ...row, reference_value: 'hash-2' },
      { ...row, tenant_id: 'tenant-b' },
      { ...row, scope_json: '{' },
      withScope({ resource_ids: ['hash-1', 'hash-2'] }),
      withScope({ attributes: undefined }),
      { ...row, approvals_json: '[]' },
      { ...row, approvals_json: 'null' },
      { ...row, approvals_json: `[${row.approvals_json.slice(1, -1)},{}]` },
      // The request and its step disagree
      { ...row, status: 'approved' },
      { ...row, status: 'partially_approved' },
      editStep(row, { subject_id: 'boss' }),
      editStep(row, { approver_factor_id: 'factor-boss' }),
      // An approval through another path, by the operator, or without its facts
      editStep(approved, { method: 'portal_confirm' }),
      editStep(approved, { method: null }),
      editStep(approved, { subject_id: 'operator' }),
      editStep(approved, { subject_id: null }),
      editStep(approved, { relation_type: 'guardian' }),
      editStep(approved, { relation_source: 'rebac_relation' }),
      editStep(approved, { approver_level: '80' }),
      editStep(approved, { approver_factor_id: 7 }),
      editStep(approved, { approver_factor_id: '' }),
      editStep(approved, { used_at: 'yesterday' }),
      { ...approved, decided_at: null },
    ];
    for (const entry of bad) expect(readAdminStepUpApproval(entry)).toBeNull();
  });

  it('says so when an approval names no factor, for its use to be refused and closed', async () => {
    const approved = editStep(approve(await store()), { approver_factor_id: undefined });
    expect(readAdminStepUpApproval(approved)).toMatchObject({
      status: 'approved',
      approverFactorId: null,
    });
  });

  it('still reads a request cancelled before or after its approval', async () => {
    const row = await store();
    await repo.cancelApprovalRequest(row.id, NOW + 5, {
      subject_type: 'admin_user',
      subject_id: 'operator',
      reason_code: null,
      reason_note: null,
    });
    const cancelled = await repo.getStepUpRequestByPublicId(row.public_request_id, TENANT);
    expect(readAdminStepUpApproval(cancelled as StepUpRequestRow)).toMatchObject({
      status: 'cancelled',
      approverId: null,
    });
  });
});
