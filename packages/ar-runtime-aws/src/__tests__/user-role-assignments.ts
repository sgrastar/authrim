// What an administrator does with end-user roles and groups, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: reading the groups, the roles and the
// role rules, giving a user a role and taking it away, with what the token endpoint's own reader
// then puts in a token. Its own SQL runs on both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { getAccessTokenRBACClaims, type Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { loadAdminAuditDetail } from '../../../ar-management/src/admin-shared';

const TENANT = 'default';
const OTHER_TENANT = 'other-tenant';

const FIRST_ADMIN = 'first-admin';

/** An entry of the end-user audit log, as the runtime's audit writer stores it. */
export interface UserAuditEvent {
  tenantId: string;
  userId: string;
  action: string;
  resource: string;
  resourceId: string;
  metadata: Record<string, unknown>;
}

export interface UserRoleAssignmentsContext {
  /** Sends a request as the signed-in administrator. */
  send(
    path: string,
    init?: { method?: string; body?: unknown }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Creates an active user and answers its ID. */
  createUser(): Promise<string>;
  /** The Core database as its owner. */
  core: DatabaseAdapter;
  /** Every entry given to the end-user audit writer so far. */
  auditEvents: readonly UserAuditEvent[];
  /** The Admin API's own Env, to read an admin audit record's metadata (its list leaves it out). */
  adminEnv(): Env;
}

/** The role names a token issued to the user now carries, by the token endpoint's reader. */
export async function tokenRolesOf(core: DatabaseAdapter, userId: string): Promise<string[]> {
  const claims = await getAccessTokenRBACClaims({ metadata: core, account: core }, userId, {
    tenantId: TENANT,
    claimsConfig: 'roles',
  });
  return claims.authrim_roles ?? [];
}

export function testUserRoleAssignments(context: () => UserRoleAssignmentsContext): void {
  const seconds = () => Math.floor(Date.now() / 1000);

  async function answer(
    status: number,
    path: string,
    init?: { method?: string; body?: unknown }
  ): Promise<Record<string, unknown>> {
    const response = await context().send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }
  const ok = (path: string) => answer(200, path);

  async function role(
    options: { tenantId?: string; name?: string; assignable?: number } = {}
  ): Promise<{ id: string; name: string }> {
    const id = randomUUID();
    const name = options.name ?? `role-${id}`;
    await context().core.execute(
      `INSERT INTO roles (id, tenant_id, name, permissions_json, is_assignable, created_at, updated_at)
       VALUES (?, ?, ?, '["report:read"]', ?, ?, ?)`,
      [id, options.tenantId ?? TENANT, name, options.assignable ?? 1, seconds(), seconds()]
    );
    return { id, name };
  }
  async function group(tenantId = TENANT): Promise<{ id: string; key: string }> {
    const id = randomUUID();
    const key = `group-${id}`;
    await context().core.execute(
      `INSERT INTO "groups" (id, tenant_id, group_key, display_name, created_at, updated_at)
       VALUES (?, ?, ?, 'A group', ?, ?)`,
      [id, tenantId, key, seconds(), seconds()]
    );
    return { id, key };
  }
  const join = (groupId: string, userId: string) =>
    context().core.execute(
      `INSERT INTO group_memberships
         (id, tenant_id, group_id, subject_id, assignment_source, source_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'manual', '', ?, ?)`,
      [randomUUID(), TENANT, groupId, userId, seconds(), seconds()]
    );
  const giveToGroup = (groupId: string, roleId: string) =>
    context().core.execute(
      `INSERT INTO group_role_assignments (id, tenant_id, group_id, role_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [randomUUID(), TENANT, groupId, roleId, seconds(), seconds()]
    );
  /** An account that is no longer active, as a suspension leaves it in Core. */
  const suspend = (userId: string) =>
    context().core.execute(
      `UPDATE identity_accounts SET lifecycle_state = 'suspended' WHERE tenant_id = ? AND user_id = ?`,
      [TENANT, userId]
    );

  async function assign(userId: string, body: Record<string, unknown>): Promise<string> {
    const { assignment } = await answer(201, `/api/admin/users/${userId}/roles`, {
      method: 'POST',
      body,
    });
    return (assignment as { id: string }).id;
  }
  const remove = (userId: string, assignmentId: string) =>
    context().send(`/api/admin/users/${userId}/roles/${assignmentId}`, { method: 'DELETE' });

  const tokenRoles = (userId: string) => tokenRolesOf(context().core, userId);

  it('gives a user a role and takes it away, in the lists and in what a token carries', async () => {
    const userId = await context().createUser();
    const given = await role();
    const expiresAt = seconds() + 3600;
    expect(await tokenRoles(userId)).not.toContain(given.name);

    const id = await assign(userId, { role_id: given.id, expires_at: expiresAt });
    expect(await ok(`/api/admin/users/${userId}/roles`)).toMatchObject({
      roles: expect.arrayContaining([
        expect.objectContaining({
          id,
          role_id: given.id,
          role_name: given.name,
          scope: 'global',
          expires_at: expiresAt,
          assigned_by: expect.any(String) as string,
        }),
      ]) as unknown,
    });
    expect(await ok(`/api/admin/roles/${given.id}/assignments`)).toMatchObject({
      role_id: given.id,
      assignments: [
        {
          assignment_id: id,
          user_id: userId,
          user_email: expect.stringContaining('@') as string,
          expires_at: expiresAt,
        },
      ],
      pagination: { total: 1 },
    });
    expect(await ok(`/api/admin/roles/${given.id}`)).toMatchObject({
      role: { id: given.id, assignment_count: 1, effective_permissions: ['report:read'] },
    });
    expect(await tokenRoles(userId)).toContain(given.name);

    expect((await remove(userId, id)).status).toBe(200);
    const { roles } = await ok(`/api/admin/users/${userId}/roles`);
    expect((roles as Array<{ id: string }>).map((entry) => entry.id)).not.toContain(id);
    expect(await ok(`/api/admin/roles/${given.id}/assignments`)).toMatchObject({
      assignments: [],
      pagination: { total: 0 },
    });
    expect(await tokenRoles(userId)).not.toContain(given.name);
    expect((await remove(userId, id)).status).toBe(404);
  });

  it('records who gave a role and who took it away', async () => {
    const userId = await context().createUser();
    const given = await role();
    const id = await assign(userId, { role_id: given.id });
    expect((await remove(userId, id)).status).toBe(200);
    const reach = {
      role_id: given.id,
      role_name: given.name,
      scope: 'global',
      scope_target: '',
      expires_at: null,
    };

    // The admin audit log, as the audit page lists it, and the metadata its encrypted store holds.
    const { items } = await ok('/api/admin/admin-audit-log?limit=100');
    const records = (items as Array<Record<string, unknown>>).filter(
      (item) => item.resource_id === id
    );
    expect(records).toEqual([
      expect.objectContaining({
        action: 'role_assignment.created',
        resource_type: 'role_assignment',
        admin_user_id: FIRST_ADMIN,
        result: 'success',
      }),
    ]);
    const detail = await loadAdminAuditDetail(
      { env: context().adminEnv() } as Parameters<typeof loadAdminAuditDetail>[0],
      TENANT,
      String(records[0]?.id)
    );
    expect(detail?.metadata).toMatchObject({ ...reach, user_id: userId });

    // The end-user log: the user's own history says an administrator gave the role, not which. The
    // removal is recorded here alone, under the administrator. The writer drops user IDs from the
    // metadata.
    expect(context().auditEvents.filter((event) => event.resourceId === id)).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        userId,
        action: 'role_assignment.created',
        resource: 'role_assignment',
        metadata: { ...reach, actor_type: 'admin', result: 'success' },
      }),
      expect.objectContaining({
        tenantId: TENANT,
        userId: FIRST_ADMIN,
        action: 'role_assignment.removed',
        resource: 'role_assignment',
      }),
    ]);
  });

  it('lists a suspended holder with its contact and takes the role from it', async () => {
    const [active, suspended] = [await context().createUser(), await context().createUser()];
    const given = await role();
    await assign(active, { role_id: given.id });
    const id = await assign(suspended, { role_id: given.id });
    await suspend(suspended);

    const { assignments } = await ok(`/api/admin/roles/${given.id}/assignments`);
    expect(assignments).toHaveLength(2);
    expect(assignments).toContainEqual(
      expect.objectContaining({
        user_id: suspended,
        user_email: expect.stringContaining('@') as string,
      })
    );
    expect((await remove(suspended, id)).status).toBe(200);
    expect(await ok(`/api/admin/roles/${given.id}/assignments`)).toMatchObject({
      assignments: [{ user_id: active }],
    });
  });

  it('refuses a role twice, an unassignable role, a bad scope and an unknown role', async () => {
    const userId = await context().createUser();
    const given = await role();
    const locked = await role({ assignable: 0 });
    const path = `/api/admin/users/${userId}/roles`;
    await assign(userId, { role_id: given.id });
    for (const [status, body] of [
      [409, { role_id: given.id }],
      [403, { role_id: locked.id }],
      [400, { role_id: given.id, scope: 'group', scope_target: `group:${randomUUID()}` }],
      [400, { role_id: given.id, scope: 'tenant', scope_target: OTHER_TENANT }],
      [400, {}],
      [404, { role_id: randomUUID() }],
    ] as const)
      await answer(status, path, { method: 'POST', body });
  });

  it('gives a role within one group of the tenant', async () => {
    const userId = await context().createUser();
    const given = await role();
    const within = await group();
    const target = { scope: 'group', scope_target: `group:${within.id}` };
    const id = await assign(userId, { role_id: given.id, ...target });
    expect(await ok(`/api/admin/users/${userId}/roles`)).toMatchObject({
      roles: expect.arrayContaining([expect.objectContaining({ id, ...target })]) as unknown,
    });
    expect((await remove(userId, id)).status).toBe(200);
  });

  it('neither shows nor removes a role given in another tenant', async () => {
    const userId = await context().createUser();
    const foreign = await role({ tenantId: OTHER_TENANT });
    const foreignGroup = await group(OTHER_TENANT);
    const id = randomUUID();
    await context().core.execute(
      `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, OTHER_TENANT, userId, foreign.id, seconds(), seconds()]
    );

    const { roles } = await ok(`/api/admin/users/${userId}/roles`);
    expect((roles as Array<{ id: string }>).map((entry) => entry.id)).not.toContain(id);
    expect(await tokenRoles(userId)).not.toContain(foreign.name);
    for (const path of [
      `/api/admin/roles/${foreign.id}`,
      `/api/admin/roles/${foreign.id}/assignments`,
      `/api/admin/roles/${foreign.id}/group-assignments`,
      `/api/admin/groups/${foreignGroup.id}/members`,
      `/api/admin/groups/${foreignGroup.id}/roles`,
    ])
      await answer(404, path);
    await answer(404, `/api/admin/users/${userId}/roles`, {
      method: 'POST',
      body: { role_id: foreign.id },
    });
    expect((await remove(userId, id)).status).toBe(404);
    expect(
      await context().core.query('SELECT id FROM role_assignments WHERE id = ?', [id])
    ).toEqual([{ id }]);
  });

  it('answers for ids it does not know as the shared handlers do', async () => {
    const unknown = randomUUID();
    const userId = await context().createUser();
    const given = await role();
    for (const path of [
      `/api/admin/groups/${unknown}/members`,
      `/api/admin/groups/${unknown}/roles`,
      `/api/admin/roles/${unknown}`,
      `/api/admin/roles/${unknown}/assignments`,
      `/api/admin/roles/${unknown}/group-assignments`,
      `/api/admin/role-assignment-rules/${unknown}`,
    ])
      await answer(404, path);
    expect((await remove(userId, unknown)).status).toBe(404);
    expect((await remove(unknown, unknown)).status).toBe(404);
    // The handler resolves the user's store before anything else, and does not map its refusal.
    await answer(500, `/api/admin/users/${unknown}/roles`, {
      method: 'POST',
      body: { role_id: given.id },
    });
  });

  it('lists the groups, the members of one with their contacts, and the roles it gives', async () => {
    const [active, suspended] = [await context().createUser(), await context().createUser()];
    const { id, key } = await group();
    const given = await role();
    await join(id, active);
    await join(id, suspended);
    await giveToGroup(id, given.id);
    await suspend(suspended);

    expect(await ok(`/api/admin/groups?q=${key}`)).toMatchObject({
      groups: [{ id, group_key: key, member_count: 2 }],
      pagination: { total: 1 },
    });
    const { members } = await ok(`/api/admin/groups/${id}/members`);
    expect(members).toHaveLength(2);
    for (const userId of [active, suspended])
      expect(members).toContainEqual(
        expect.objectContaining({
          subject_id: userId,
          user_email: expect.stringContaining('@') as string,
        })
      );
    expect(await ok(`/api/admin/groups/${id}/roles`)).toMatchObject({
      group_id: id,
      roles: [{ role_id: given.id, role_name: given.name }],
    });
    expect(await ok(`/api/admin/roles/${given.id}/group-assignments`)).toMatchObject({
      pagination: { total: 1 },
    });
    // Held through the group, not directly.
    expect(await tokenRoles(active)).toContain(given.name);
    expect(await ok(`/api/admin/roles/${given.id}/assignments`)).toMatchObject({ assignments: [] });
  });

  it('lists the role rules of the tenant and reads one', async () => {
    const given = await role();
    const [own, foreign] = [randomUUID(), randomUUID()];
    for (const [id, tenantId] of [
      [own, TENANT],
      [foreign, OTHER_TENANT],
    ])
      await context().core.execute(
        `INSERT INTO role_assignment_rules
           (id, tenant_id, name, role_id, conditions_json, actions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, '{}', '[]', ?, ?)`,
        [id, tenantId, `rule-${id}`, given.id, seconds(), seconds()]
      );
    const { rules } = await ok('/api/admin/role-assignment-rules?limit=100');
    expect(rules).toContainEqual(
      expect.objectContaining({ id: own, role_id: given.id, is_active: true })
    );
    expect((rules as Array<{ id: string }>).map((rule) => rule.id)).not.toContain(foreign);
    expect(await ok(`/api/admin/role-assignment-rules/${own}`)).toMatchObject({ id: own });
    await answer(404, `/api/admin/role-assignment-rules/${foreign}`);
  });
}
