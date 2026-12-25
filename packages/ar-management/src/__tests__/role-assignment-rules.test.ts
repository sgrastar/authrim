import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adapter: {
    queryOne: vi.fn(),
    query: vi.fn(),
    execute: vi.fn(),
  },
  evaluate: vi.fn(),
  testRule: vi.fn(),
  getSecret: vi.fn(),
  hashDomain: vi.fn(),
  logger: { error: vi.fn() },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getLogger: vi.fn(() => ({ module: vi.fn(() => mocks.logger) })),
    createRuleEvaluator: vi.fn(() => ({ evaluate: mocks.evaluate })),
    testRuleAgainstContext: mocks.testRule,
    getEmailDomainHashSecret: mocks.getSecret,
    generateEmailDomainHash: mocks.hashDomain,
  };
});

vi.mock('../routes/settings/tenant-resolver', () => ({
  resolveSettingsTenantId: vi.fn(() => 'tenant-a'),
  resolveSettingsCoreAdapter: vi.fn(() => mocks.adapter),
}));

import {
  createRoleAssignmentRule,
  deleteRoleAssignmentRule,
  evaluateRoleAssignmentRules,
  getRoleAssignmentRule,
  listRoleAssignmentRules,
  testRoleAssignmentRule,
  updateRoleAssignmentRule,
} from '../routes/settings/role-assignment-rules';

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rar_rule1',
    tenant_id: 'tenant-a',
    name: 'Engineering users',
    description: null,
    role_id: 'role-engineer',
    scope_type: 'global',
    scope_target: '',
    conditions_json: JSON.stringify({ field: 'provider_id', operator: 'eq', value: 'corp' }),
    actions_json: JSON.stringify([{ type: 'assign_role', role_id: 'role-engineer' }]),
    priority: 10,
    is_active: 1,
    stop_processing: 0,
    valid_from: null,
    valid_until: null,
    created_by: null,
    created_at: 100,
    updated_at: 100,
    ...overrides,
  };
}

function context(
  options: {
    body?: unknown;
    id?: string;
    query?: Record<string, string | undefined>;
    cacheDelete?: ReturnType<typeof vi.fn>;
    adminAuth?: Record<string, unknown>;
  } = {}
) {
  const cacheDelete = options.cacheDelete ?? vi.fn().mockResolvedValue(undefined);
  const query = options.query ?? {};
  return {
    req: {
      json: vi.fn().mockResolvedValue(options.body ?? {}),
      param: vi.fn((name: string) => (name === 'id' ? (options.id ?? 'rar_rule1') : undefined)),
      query: vi.fn((name: string) => query[name]),
    },
    env: { SETTINGS: { delete: cacheDelete } },
    get: vi.fn((key: string) =>
      key === 'adminAuth'
        ? (options.adminAuth ?? {
            hierarchyLevel: 100,
            maxGrantTier: 3,
            permissions: ['admin:roles:write'],
          })
        : undefined
    ),
    json: vi.fn((value: unknown, status = 200) => Response.json(value, { status })),
  } as never;
}

const validInput = {
  name: 'Engineering users',
  role_id: 'role-engineer',
  condition: { field: 'provider_id', operator: 'eq', value: 'corp' },
  actions: [{ type: 'assign_role', role_id: 'role-engineer' }],
};

describe('role assignment rules settings API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter.queryOne.mockResolvedValue(null);
    // The tenant's roles (grant tier), read by the delegation check of a rule's roles.
    mocks.adapter.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
      sql.includes('FROM roles')
        ? [
            { id: 'role-engineer', grant_tier: 1, is_assignable: 1 },
            { id: 'role-new', grant_tier: 1, is_assignable: 1 },
            { id: 'role-admin', grant_tier: 3, is_assignable: 1 },
            { id: 'role-fixed', grant_tier: 1, is_assignable: 0 },
            { id: 'role-wild', grant_tier: 1, is_assignable: 1, permissions_json: '["*"]' },
          ].filter((role) => params.includes(role.id))
        : []
    );
    mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.getSecret.mockResolvedValue('domain-hash-secret');
    mocks.hashDomain.mockResolvedValue('hashed-domain');
    mocks.testRule.mockReturnValue({ matched: true, actions: validInput.actions });
    mocks.evaluate.mockResolvedValue({
      matched_rules: ['rar_rule1'],
      roles_to_assign: ['role-engineer'],
      groups_to_join: [],
      attributes_to_set: { department: 'engineering' },
      denied: false,
    });
  });

  describe('create', () => {
    it.each([
      [{ ...validInput, name: '' }, 'name is required'],
      [{ ...validInput, role_id: ' ' }, 'role_id is required'],
      [{ ...validInput, condition: undefined }, 'condition is required'],
      [{ ...validInput, actions: [] }, 'actions is required'],
      [{ ...validInput, actions: null }, 'actions is required'],
    ])('rejects invalid rule input %#', async (body, message) => {
      const response = await createRoleAssignmentRule(context({ body }));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: 'invalid_request',
        error_description: expect.stringContaining(message),
      });
      expect(mocks.adapter.queryOne).not.toHaveBeenCalled();
    });

    it('rejects duplicate names within the tenant', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce({ id: 'existing' });

      const response = await createRoleAssignmentRule(context({ body: validInput }));

      expect(response.status).toBe(409);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('creates a tenant-scoped active rule with safe defaults', async () => {
      const cacheDelete = vi.fn().mockResolvedValue(undefined);
      const c = context({ body: validInput, cacheDelete });
      const response = await createRoleAssignmentRule(c);
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(201);
      expect(body).toMatchObject({
        tenant_id: 'tenant-a',
        name: 'Engineering users',
        scope_type: 'global',
        scope_target: '',
        priority: 0,
        is_active: true,
        stop_processing: false,
      });
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO role_assignment_rules'),
        expect.arrayContaining(['tenant-a', 'Engineering users', 'role-engineer'])
      );
      expect(cacheDelete).toHaveBeenCalledWith('role_assignment_rules_cache:tenant-a');
    });

    it('preserves explicit optional policy fields and tolerates cache invalidation failure', async () => {
      const cacheDelete = vi.fn().mockRejectedValue(new Error('KV unavailable'));
      const body = {
        ...validInput,
        description: 'Corporate engineering access',
        scope_type: 'group',
        scope_target: 'group:grp-1',
        priority: 20,
        is_active: false,
        stop_processing: true,
        valid_from: 100,
        valid_until: 200,
      };

      const response = await createRoleAssignmentRule(context({ body, cacheDelete }));

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({
        description: 'Corporate engineering access',
        scope_type: 'group',
        scope_target: 'group:grp-1',
        priority: 20,
        is_active: false,
        stop_processing: true,
        valid_from: 100,
        valid_until: 200,
      });
    });

    it('refuses a removed or malformed scope on the rule and on its role actions', async () => {
      for (const [body, field] of [
        [{ ...validInput, scope_type: 'org', scope_target: 'org:o1' }, 'scope_type'],
        [{ ...validInput, scope_type: 'group', scope_target: 'grp-1' }, 'group:<group id>'],
        [
          {
            ...validInput,
            actions: [{ type: 'assign_role', role_id: 'role-engineer', scope_type: 'org' }],
          },
          'actions[0]: scope_type',
        ],
      ] as const) {
        const response = await createRoleAssignmentRule(context({ body }));
        expect(response.status).toBe(400);
        const error = await response.json<{ error_description: string }>();
        expect(error.error_description).toContain(field);
      }
      mocks.adapter.queryOne.mockResolvedValue(row());
      const response = await updateRoleAssignmentRule(
        context({ body: { scope_type: 'org', scope_target: 'org:o1' } })
      );
      expect(response.status).toBe(400);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('refuses a rule granting a role above the administrator grant ceiling', async () => {
      const adminAuth = { hierarchyLevel: 80, maxGrantTier: 2, permissions: ['admin:roles:write'] };
      // Through the rule's own role and through one of its actions.
      for (const body of [
        { ...validInput, role_id: 'role-admin' },
        { ...validInput, actions: [{ type: 'assign_role', role_id: 'role-admin' }] },
      ]) {
        const response = await createRoleAssignmentRule(context({ body, adminAuth }));
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: 'role_delegation_denied' });
      }
      // Without the role-grant permission, even a role within the ceiling.
      const response = await createRoleAssignmentRule(
        context({ body: validInput, adminAuth: { ...adminAuth, permissions: [] } })
      );
      expect(response.status).toBe(403);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('refuses a rule granting a tier-1 role holding * (below its wildcard grant tier)', async () => {
      const adminAuth = { maxGrantTier: 3, permissions: ['admin:roles:write'] };
      for (const body of [
        { ...validInput, role_id: 'role-wild' },
        { ...validInput, actions: [{ type: 'assign_role', role_id: 'role-wild' }] },
      ]) {
        const response = await createRoleAssignmentRule(context({ body, adminAuth }));
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({
          error: 'role_grant_tier_below_wildcard',
        });
      }
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('refuses a rule joining a group the administrator may not add members to', async () => {
      const adminAuth = { maxGrantTier: 1, permissions: ['admin:roles:write'] };
      const body = { ...validInput, actions: [{ type: 'join_group', group_id: 'grp-1' }] };
      // The group is the tenant's and carries a tier 2 role.
      mocks.adapter.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM "groups"') ? { id: 'grp-1' } : null
      );
      const roles = mocks.adapter.query.getMockImplementation()!;
      mocks.adapter.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
        sql.includes('group_role_assignments')
          ? [{ kind: 'role', grant_tier: 2 }]
          : ((await roles(sql, params)) as unknown[])
      );
      const refused = await createRoleAssignmentRule(context({ body, adminAuth }));
      expect(refused.status).toBe(403);
      await expect(refused.json()).resolves.toMatchObject({ error: 'role_delegation_denied' });
      expect(mocks.adapter.execute).not.toHaveBeenCalled();

      // A group of another tenant (or none): refused before anything is written.
      mocks.adapter.queryOne.mockResolvedValue(null);
      const unknown = await createRoleAssignmentRule(context({ body, adminAuth }));
      expect(unknown.status).toBe(400);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('creates a rule whose roles are within the administrator grant ceiling', async () => {
      const response = await createRoleAssignmentRule(
        context({
          body: validInput,
          adminAuth: { hierarchyLevel: 80, maxGrantTier: 1, permissions: ['admin:roles:write'] },
        })
      );
      expect(response.status).toBe(201);
    });

    it('refuses a role that cannot be assigned, as a direct grant does', async () => {
      const response = await createRoleAssignmentRule(
        context({ body: { ...validInput, role_id: 'role-fixed' } })
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: 'role_not_assignable' });
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('refuses a role that is not the tenant role', async () => {
      const response = await createRoleAssignmentRule(
        context({ body: { ...validInput, role_id: 'role-elsewhere' } })
      );
      expect(response.status).toBe(400);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('returns a stable server error when persistence fails', async () => {
      mocks.adapter.queryOne.mockRejectedValueOnce(new Error('D1 unavailable'));

      const response = await createRoleAssignmentRule(context({ body: validInput }));

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({ error: 'server_error' });
      expect(mocks.logger.error).toHaveBeenCalledWith('Create error', {}, expect.any(Error));
    });
  });

  describe('read', () => {
    it('lists active rules with bounded pagination and converts stored JSON', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce({ count: 1 });
      mocks.adapter.query.mockResolvedValueOnce([
        row({
          description: 'Description',
          stop_processing: 1,
          valid_from: 100,
          valid_until: 200,
          created_by: 'admin-1',
        }),
      ]);

      const response = await listRoleAssignmentRules(
        context({ query: { limit: '500', offset: '10', is_active: 'true' } })
      );
      const body = (await response.json()) as { rules: Array<Record<string, unknown>> };

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ total: 1, limit: 100, offset: 10 });
      expect(body.rules[0]).toMatchObject({
        description: 'Description',
        stop_processing: true,
        valid_from: 100,
        valid_until: 200,
        created_by: 'admin-1',
        condition: expect.any(Object),
        actions: expect.any(Array),
      });
      expect(mocks.adapter.query).toHaveBeenCalledWith(
        expect.stringContaining('AND is_active = ?'),
        ['tenant-a', 1, 100, 10]
      );
    });

    it('uses defaults and treats a missing count as zero', async () => {
      const response = await listRoleAssignmentRules(context());

      await expect(response.json()).resolves.toMatchObject({ total: 0, limit: 50, offset: 0 });
    });

    it('maps is_active=false to the inactive database flag', async () => {
      await listRoleAssignmentRules(context({ query: { is_active: 'false' } }));

      expect(mocks.adapter.queryOne).toHaveBeenCalledWith(expect.any(String), ['tenant-a', 0]);
    });

    it('returns server_error when listing fails', async () => {
      mocks.adapter.queryOne.mockRejectedValueOnce(new Error('query failed'));
      const response = await listRoleAssignmentRules(context());
      expect(response.status).toBe(500);
    });

    it('returns a tenant-scoped rule and omits nullable optional fields', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row());
      const response = await getRoleAssignmentRule(context());
      await expect(response.json()).resolves.toMatchObject({
        id: 'rar_rule1',
        tenant_id: 'tenant-a',
      });
      expect(mocks.adapter.queryOne).toHaveBeenCalledWith(
        expect.stringContaining('tenant_id = ?'),
        ['rar_rule1', 'tenant-a']
      );
    });

    it('returns not_found rather than leaking another tenant rule', async () => {
      const response = await getRoleAssignmentRule(context({ id: 'rar_other' }));
      expect(response.status).toBe(404);
    });

    it('returns server_error when a single-rule lookup fails', async () => {
      mocks.adapter.queryOne.mockRejectedValueOnce(new Error('query failed'));
      const response = await getRoleAssignmentRule(context());
      expect(response.status).toBe(500);
    });
  });

  describe('update and delete', () => {
    it('returns not_found for an update outside the tenant', async () => {
      const response = await updateRoleAssignmentRule(context({ body: { name: 'New' } }));
      expect(response.status).toBe(404);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('returns the existing contract when no fields change', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row());
      const response = await updateRoleAssignmentRule(context({ body: {} }));
      expect(response.status).toBe(200);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('updates every supported policy field and invalidates its tenant cache', async () => {
      mocks.adapter.queryOne
        .mockResolvedValueOnce(row())
        .mockResolvedValueOnce(row({ name: 'Updated', is_active: 0, stop_processing: 1 }));
      const cacheDelete = vi.fn().mockResolvedValue(undefined);
      const c = context({
        cacheDelete,
        body: {
          name: 'Updated',
          description: 'Updated description',
          role_id: 'role-new',
          scope_type: 'group',
          scope_target: 'group:grp-2',
          condition: { field: 'email_verified', operator: 'eq', value: true },
          actions: [{ type: 'assign_role', role_id: 'role-new' }],
          priority: 50,
          is_active: false,
          stop_processing: true,
          valid_from: 300,
          valid_until: 400,
        },
      });

      const response = await updateRoleAssignmentRule(c);

      expect(response.status).toBe(200);
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('name = ?'),
        expect.arrayContaining(['Updated', 'role-new', 50, 0, 1, 'rar_rule1', 'tenant-a'])
      );
      expect(cacheDelete).toHaveBeenCalledWith('role_assignment_rules_cache:tenant-a');
    });

    it('tolerates update cache failure after durable persistence', async () => {
      mocks.adapter.queryOne.mockResolvedValue(row());
      const response = await updateRoleAssignmentRule(
        context({ body: { name: 'Updated' }, cacheDelete: vi.fn().mockRejectedValue('KV down') })
      );
      expect(response.status).toBe(200);
    });

    it('refuses re-enabling or changing a rule whose role is above the ceiling', async () => {
      const adminAuth = { hierarchyLevel: 80, maxGrantTier: 2, permissions: ['admin:roles:write'] };
      mocks.adapter.queryOne.mockResolvedValue(
        row({
          role_id: 'role-admin',
          actions_json: JSON.stringify([{ type: 'assign_role', role_id: 'role-admin' }]),
          is_active: 0,
        })
      );
      for (const body of [{ is_active: true }, { name: 'Renamed', is_active: true }]) {
        const response = await updateRoleAssignmentRule(context({ body, adminAuth }));
        expect(response.status).toBe(403);
      }
      // A rule left disabled grants nothing: changing it is not a grant.
      const disabled = await updateRoleAssignmentRule(
        context({ body: { name: 'Renamed' }, adminAuth })
      );
      expect(disabled.status).toBe(200);
      // Replacing the role with one within the ceiling and enabling it is allowed.
      const within = await updateRoleAssignmentRule(
        context({
          body: {
            role_id: 'role-new',
            actions: [{ type: 'assign_role', role_id: 'role-new' }],
            is_active: true,
          },
          adminAuth,
        })
      );
      expect(within.status).toBe(200);
      expect(mocks.adapter.execute).toHaveBeenCalledTimes(2);
    });

    it('answers 409 when the rule changed between its check and its write', async () => {
      mocks.adapter.queryOne.mockResolvedValue(row());
      // The conditional write finds no row in the state that was read.
      mocks.adapter.execute.mockResolvedValueOnce({ success: true, rowsAffected: 0 });
      const response = await updateRoleAssignmentRule(context({ body: { name: 'Updated' } }));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: 'conflict' });
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('AND updated_at = ?'),
        expect.arrayContaining(['Updated', 'rar_rule1', 'tenant-a', 100])
      );
    });

    it('returns server_error for update failures', async () => {
      mocks.adapter.queryOne.mockRejectedValueOnce(new Error('query failed'));
      const response = await updateRoleAssignmentRule(context({ body: { name: 'Updated' } }));
      expect(response.status).toBe(500);
    });

    it('returns not_found when no tenant-scoped row is deleted', async () => {
      mocks.adapter.execute.mockResolvedValueOnce({ rowsAffected: 0 });
      const response = await deleteRoleAssignmentRule(context());
      expect(response.status).toBe(404);
    });

    it('deletes a rule and tolerates cache invalidation failure', async () => {
      const response = await deleteRoleAssignmentRule(
        context({ cacheDelete: vi.fn().mockRejectedValue(new Error('KV unavailable')) })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
    });

    it('returns server_error for delete failures', async () => {
      mocks.adapter.execute.mockRejectedValueOnce(new Error('delete failed'));
      const response = await deleteRoleAssignmentRule(context());
      expect(response.status).toBe(500);
    });
  });

  describe('the state and the revision of a rule', () => {
    it('answers whether a rule is on from the stored flag, also when it is a string', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row({ is_active: 0 }));
      const off = await getRoleAssignmentRule(context());
      await expect(off.json()).resolves.toMatchObject({ is_active: false });

      // PostgreSQL answers BIGINT columns as strings.
      mocks.adapter.queryOne.mockResolvedValueOnce(row({ is_active: '1', stop_processing: '1' }));
      const on = await getRoleAssignmentRule(context());
      await expect(on.json()).resolves.toMatchObject({ is_active: true, stop_processing: true });
    });

    it('reads and writes the role rules only, not the provisioning rules of the table', async () => {
      mocks.adapter.queryOne.mockResolvedValue(row());
      mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });

      await listRoleAssignmentRules(context());
      await getRoleAssignmentRule(context());
      await updateRoleAssignmentRule(context({ body: { priority: 1 } }));
      await deleteRoleAssignmentRule(context());
      await testRoleAssignmentRule(context({ body: { context: {} } }));

      const statements = [
        ...mocks.adapter.queryOne.mock.calls,
        ...mocks.adapter.query.mock.calls,
        ...mocks.adapter.execute.mock.calls,
      ]
        .map((call) => String(call[0]))
        .filter((sql) => sql.includes('role_assignment_rules'));
      // list (count, rows), get, update (read, write), delete, test.
      expect(statements).toHaveLength(7);
      for (const sql of statements) expect(sql).toContain("rule_kind = 'rbac'");
    });

    it('refuses a change made on an older copy of the rule, writing nothing', async () => {
      mocks.adapter.queryOne.mockResolvedValue(row({ updated_at: 120 }));
      const response = await updateRoleAssignmentRule(
        context({ body: { name: 'Updated', expected_updated_at: 100 } })
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: 'conflict',
        reason: 'version_conflict',
      });
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('applies a change made on the stored revision, and moves the revision forward', async () => {
      const now = Math.floor(Date.now() / 1000);
      // Written a moment ago, within the same second (or ahead of this clock).
      mocks.adapter.queryOne.mockResolvedValue(row({ updated_at: String(now + 5) }));
      mocks.adapter.execute.mockResolvedValueOnce({ success: true, rowsAffected: 1 });
      const response = await updateRoleAssignmentRule(
        context({ body: { priority: 3, expected_updated_at: now + 5 } })
      );
      expect(response.status).toBe(200);
      // The answer is the rule as this request wrote it, with the revision of its own write.
      await expect(response.json()).resolves.toMatchObject({ priority: 3, updated_at: now + 6 });
      expect(mocks.adapter.queryOne).toHaveBeenCalledTimes(1);
      const params = mocks.adapter.execute.mock.calls[0][1] as unknown[];
      // SET priority, updated_at ... WHERE id, tenant_id, updated_at (as read).
      expect(params).toEqual([3, now + 6, 'rar_rule1', 'tenant-a', String(now + 5)]);
    });

    it('refuses an expected revision that is not a timestamp', async () => {
      for (const expected of ['abc', -1, 1.5, {}]) {
        const response = await updateRoleAssignmentRule(
          context({ body: { name: 'Updated', expected_updated_at: expected } })
        );
        expect(response.status).toBe(400);
      }
      const removed = await deleteRoleAssignmentRule(
        context({ query: { expected_updated_at: 'abc' } })
      );
      expect(removed.status).toBe(400);
      expect(mocks.adapter.execute).not.toHaveBeenCalled();
    });

    it('deletes only the revision that was read', async () => {
      mocks.adapter.execute.mockResolvedValueOnce({ success: true, rowsAffected: 0 });
      // The rule is still there: it was changed, not deleted.
      mocks.adapter.queryOne.mockResolvedValueOnce({ id: 'rar_rule1' });
      const changed = await deleteRoleAssignmentRule(
        context({ query: { expected_updated_at: '100' } })
      );
      expect(changed.status).toBe(409);
      expect(mocks.adapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('AND updated_at = ?'),
        ['rar_rule1', 'tenant-a', 100]
      );

      mocks.adapter.execute.mockResolvedValueOnce({ success: true, rowsAffected: 0 });
      mocks.adapter.queryOne.mockResolvedValueOnce(null);
      const gone = await deleteRoleAssignmentRule(
        context({ query: { expected_updated_at: '100' } })
      );
      expect(gone.status).toBe(404);
    });
  });

  describe('evaluation', () => {
    it('returns not_found when testing a rule outside the tenant', async () => {
      const response = await testRoleAssignmentRule(context({ body: { context: {} } }));
      expect(response.status).toBe(404);
      expect(mocks.testRule).not.toHaveBeenCalled();
    });

    it('hashes a valid email domain and passes normalized context to the evaluator', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row());
      const response = await testRoleAssignmentRule(
        context({
          body: {
            context: {
              email: 'person@example.com',
              email_verified: true,
              provider_id: 'corp',
              idp_claims: { department: 'engineering' },
              user_type: 'employee',
            },
          },
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.hashDomain).toHaveBeenCalledWith('person@example.com', 'domain-hash-secret');
      expect(mocks.testRule).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'rar_rule1' }),
        expect.objectContaining({
          email_domain_hash: 'hashed-domain',
          email_verified: true,
          provider_id: 'corp',
          idp_claims: { department: 'engineering' },
          user_type: 'employee',
          tenant_id: 'tenant-a',
        })
      );
    });

    it('uses privacy-safe defaults and continues when the hash secret is unavailable', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row());
      mocks.getSecret.mockRejectedValueOnce(new Error('missing secret'));

      const response = await testRoleAssignmentRule(
        context({ body: { context: { email: 'person@example.com' } } })
      );

      expect(response.status).toBe(200);
      expect(mocks.testRule).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          email_domain_hash: undefined,
          email_verified: false,
          idp_claims: {},
          provider_id: '',
        })
      );
    });

    it('does not hash malformed email identifiers', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(row());
      await testRoleAssignmentRule(context({ body: { context: { email: 'not-an-email' } } }));
      expect(mocks.getSecret).not.toHaveBeenCalled();
    });

    it('returns server_error when single-rule evaluation fails', async () => {
      mocks.adapter.queryOne.mockRejectedValueOnce(new Error('query failed'));
      const response = await testRoleAssignmentRule(context({ body: { context: {} } }));
      expect(response.status).toBe(500);
    });

    it('maps aggregate evaluation results without losing deny information', async () => {
      mocks.evaluate.mockResolvedValueOnce({
        matched_rules: ['deny-rule'],
        roles_to_assign: [],
        groups_to_join: [],
        attributes_to_set: {},
        denied: true,
        deny_code: 'account_blocked',
        deny_description: 'Account is blocked by policy',
      });
      const response = await evaluateRoleAssignmentRules(
        context({ body: { context: { email_verified: true } } })
      );

      await expect(response.json()).resolves.toEqual({
        matched_rules: ['deny-rule'],
        final_roles: [],
        final_groups: [],
        attributes_to_set: {},
        denied: true,
        deny_code: 'account_blocked',
        deny_description: 'Account is blocked by policy',
      });
    });

    it('hashes email for aggregate evaluation and applies missing-field defaults', async () => {
      await evaluateRoleAssignmentRules(
        context({ body: { context: { email: 'person@example.com' } } })
      );
      expect(mocks.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          email_domain_hash: 'hashed-domain',
          email_verified: false,
          idp_claims: {},
          provider_id: '',
          tenant_id: 'tenant-a',
        })
      );
    });

    it('continues aggregate evaluation without a domain hash when secret lookup fails', async () => {
      mocks.getSecret.mockRejectedValueOnce(new Error('missing secret'));
      const response = await evaluateRoleAssignmentRules(
        context({ body: { context: { email: 'person@example.com' } } })
      );
      expect(response.status).toBe(200);
      expect(mocks.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({ email_domain_hash: undefined })
      );
    });

    it('returns server_error when aggregate evaluation fails', async () => {
      mocks.evaluate.mockRejectedValueOnce(new Error('evaluation failed'));
      const response = await evaluateRoleAssignmentRules(context({ body: { context: {} } }));
      expect(response.status).toBe(500);
    });
  });
});
