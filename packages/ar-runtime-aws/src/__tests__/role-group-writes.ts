// What an administrator changes of the end-user roles and groups themselves, over the HTTP runtime
// of a fresh environment, for the SQLite and the PostgreSQL test of it: a role and a group made,
// changed and deleted, the members of a group and the roles it gives, with what the token
// endpoint's own reader then puts in a token. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadAdminAuditDetail } from '../../../ar-management/src/admin-shared';
import { tokenRolesOf, type UserRoleAssignmentsContext } from './user-role-assignments';

const TENANT = 'default';
const FIRST_ADMIN = 'first-admin';
const ROLES = '/api/admin/roles';
const GROUPS = '/api/admin/groups';

/** Many requests each, over real connections in the PostgreSQL test. */
const TIMEOUT_MS = 60_000;

type Json = Record<string, unknown>;

export function testRoleAndGroupWrites(context: () => UserRoleAssignmentsContext): void {
  const seconds = () => Math.floor(Date.now() / 1000);

  async function call(status: number, method: string, path: string, body?: unknown): Promise<Json> {
    const response = await context().send(path, { method, body });
    expect(response.status, `${method} ${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }
  const read = (path: string) => call(200, 'GET', path);
  const tokenRoles = (userId: string) => tokenRolesOf(context().core, userId);

  async function createRole(fields: Json = {}): Promise<{ id: string; name: string }> {
    const name = `r-${randomUUID()}`;
    const created = await call(201, 'POST', ROLES, {
      name,
      permissions: ['report:read'],
      ...fields,
    });
    return { id: created.role_id as string, name };
  }
  async function createGroup(fields: Json = {}): Promise<{ id: string; key: string }> {
    const key = `g-${randomUUID()}`;
    const { group } = await call(201, 'POST', GROUPS, {
      group_key: key,
      display_name: 'A group',
      ...fields,
    });
    return { id: (group as { id: string }).id, key };
  }
  const addMember = (groupId: string, userId: string, fields: Json = {}) =>
    call(201, 'POST', `${GROUPS}/${groupId}/members`, { subject_id: userId, ...fields });
  const giveRole = (groupId: string, roleId: string, fields: Json = {}) =>
    call(201, 'POST', `${GROUPS}/${groupId}/roles`, { role_id: roleId, ...fields });
  const members = async (groupId: string) =>
    (await read(`${GROUPS}/${groupId}/members`)).members as Json[];
  const groupRoles = async (groupId: string) =>
    (await read(`${GROUPS}/${groupId}/roles`)).roles as Json[];
  const suspend = (userId: string) =>
    call(200, 'POST', `/api/admin/users/${userId}/suspend`, { reason_code: 'security_incident' });

  /** The admin audit records of a resource, in no order, each with its stored metadata. */
  async function audited(resourceId: string): Promise<Array<{ action: unknown; metadata: Json }>> {
    const { items } = await read(
      `/api/admin/admin-audit-log?limit=100&resource_id=${encodeURIComponent(resourceId)}`
    );
    const records = [];
    for (const item of items as Json[]) {
      expect(item).toMatchObject({
        resource_id: resourceId,
        admin_user_id: FIRST_ADMIN,
        result: 'success',
      });
      const detail = await loadAdminAuditDetail(
        { env: context().adminEnv() } as Parameters<typeof loadAdminAuditDetail>[0],
        TENANT,
        String(item.id)
      );
      records.push({ action: item.action, metadata: detail?.metadata ?? {} });
    }
    return records;
  }
  async function expectAudited(resourceId: string, expected: Array<[string, Json]>) {
    const records = await audited(resourceId);
    expect(records.map(({ action }) => action).sort()).toEqual(
      expected.map(([action]) => action).sort()
    );
    for (const [action, metadata] of expected)
      expect(records).toContainEqual({
        action,
        metadata: expect.objectContaining(metadata) as Json,
      });
  }

  it(
    'creates a role, changes it and deletes it, each recorded',
    async () => {
      const { id, name } = await createRole({
        display_name: 'Reporter',
        description: 'Reads reports',
        grant_tier: 2,
      });
      expect(await read(`${ROLES}/${id}`)).toMatchObject({
        role: {
          id,
          name,
          display_name: 'Reporter',
          description: 'Reads reports',
          effective_permissions: ['report:read'],
          assignment_count: 0,
        },
      });

      expect(
        await call(200, 'PATCH', `${ROLES}/${id}`, {
          description: 'Reads and exports',
          permissions: ['report:read', 'report:export'],
          grant_tier: 1,
        })
      ).toMatchObject({ role_id: id, name, grant_tier: 1 });
      // The tier that was not sent is kept, and answered as a number.
      expect(await call(200, 'PATCH', `${ROLES}/${id}`, { description: 'Exports' })).toMatchObject({
        permissions: ['report:read', 'report:export'],
        grant_tier: 1,
      });
      expect(await read(`${ROLES}/${id}`)).toMatchObject({
        role: { description: 'Exports', effective_permissions: ['report:read', 'report:export'] },
      });

      await call(200, 'DELETE', `${ROLES}/${id}`);
      await call(404, 'GET', `${ROLES}/${id}`);
      await call(404, 'DELETE', `${ROLES}/${id}`);
      await expectAudited(id, [
        ['role.created', { name, permission_count: 1, grant_tier: 2 }],
        ['role.updated', { name, permissions_changed: true, grant_tier_changed: true }],
        ['role.updated', { name, permissions_changed: false, grant_tier_changed: false }],
        ['role.deleted', { name }],
      ]);
    },
    TIMEOUT_MS
  );

  it(
    'deletes a role only once no user and no group has it',
    async () => {
      const userId = await context().createUser();
      const { id } = await createRole();
      const group = await createGroup();
      const { assignment } = await call(201, 'POST', `/api/admin/users/${userId}/roles`, {
        role_id: id,
      });
      await giveRole(group.id, id);

      const inUse = { error: 'role_in_use' };
      expect(await call(409, 'DELETE', `${ROLES}/${id}`)).toMatchObject(inUse);
      await call(
        200,
        'DELETE',
        `/api/admin/users/${userId}/roles/${(assignment as { id: string }).id}`
      );
      expect(await call(409, 'DELETE', `${ROLES}/${id}`)).toMatchObject(inUse);
      await call(200, 'DELETE', `${GROUPS}/${group.id}/roles/${id}`);
      await call(200, 'DELETE', `${ROLES}/${id}`);
    },
    TIMEOUT_MS
  );

  it(
    'refuses a role it may not make, change or delete',
    async () => {
      const { id, name } = await createRole();
      const role = (fields: Json) => ({
        name: `r-${randomUUID()}`,
        permissions: ['a:b'],
        ...fields,
      });
      for (const body of [
        role({ name }),
        role({ name: 'ar_operator' }),
        role({ permissions: ['not a permission'] }),
        role({ grant_tier: 9 }),
      ])
        await call(400, 'POST', ROLES, body);
      // A wildcard needs a grant tier only some administrators may hand out.
      const wildcard = { error: 'wildcard_requires_grant_tier' };
      expect(await call(400, 'POST', ROLES, role({ permissions: ['*'] }))).toMatchObject(wildcard);
      expect(
        await call(400, 'PATCH', `${ROLES}/${id}`, { permissions: ['report:*'] })
      ).toMatchObject(wildcard);
      await call(404, 'PATCH', `${ROLES}/${randomUUID()}`, { description: 'None' });

      // Above every administrator's ceiling, and one the system owns.
      const [above, system] = [randomUUID(), randomUUID()];
      for (const [roleId, tier, isSystem] of [
        [above, 4, 0],
        [system, 1, 1],
      ])
        await context().core.execute(
          `INSERT INTO roles (id, tenant_id, name, permissions_json, grant_tier, is_system, created_at, updated_at)
         VALUES (?, ?, ?, '["report:read"]', ?, ?, ?, ?)`,
          [roleId, TENANT, `r-${String(roleId)}`, tier, isSystem, seconds(), seconds()]
        );
      const group = await createGroup();
      for (const roleId of [above, system]) {
        await call(403, 'PATCH', `${ROLES}/${roleId}`, { description: 'Changed' });
        await call(403, 'DELETE', `${ROLES}/${roleId}`);
      }
      await call(403, 'POST', `${GROUPS}/${group.id}/roles`, { role_id: above });
      expect(await groupRoles(group.id)).toEqual([]);
    },
    TIMEOUT_MS
  );

  it(
    'creates a group, changes it, moves it under a parent and deletes it, each recorded',
    async () => {
      const parent = await createGroup();
      const { id, key } = await createGroup({ description: 'First', metadata: { floor: 3 } });
      expect(await read(`${GROUPS}/${id}`)).toMatchObject({
        group: {
          group_key: key,
          description: 'First',
          metadata: { floor: 3 },
          parent_group_id: null,
          lifecycle_state: 'active',
          kind: 'static',
        },
      });

      expect(
        await call(200, 'PUT', `${GROUPS}/${id}`, {
          display_name: 'Renamed',
          description: null,
          metadata: { floor: 4 },
          parent_group_id: parent.id,
        })
      ).toMatchObject({
        group: { display_name: 'Renamed', description: null, parent_group_id: parent.id },
      });
      await call(200, 'PUT', `${GROUPS}/${id}`, { lifecycle_state: 'inactive' });
      expect(await read(`${GROUPS}/${id}`)).toMatchObject({
        group: {
          display_name: 'Renamed',
          metadata: { floor: 4 },
          lifecycle_state: 'inactive',
          parent_chain: [{ id: parent.id }],
        },
      });
      const child = await createGroup({ parent_group_id: id });

      expect(await call(409, 'DELETE', `${GROUPS}/${id}`)).toMatchObject({
        error: 'group_has_children',
      });
      for (const groupId of [child.id, id, parent.id]) {
        await call(200, 'DELETE', `${GROUPS}/${groupId}`);
        await call(404, 'GET', `${GROUPS}/${groupId}`);
      }
      await call(404, 'DELETE', `${GROUPS}/${id}`);
      await expectAudited(id, [
        ['group.created', { group_key: key, kind: 'static', parent_group_id: null }],
        ['group.updated', { group_key: key, display_name_changed: true, parent_changed: true }],
        ['group.updated', { group_key: key, parent_changed: false, lifecycle_state: 'inactive' }],
        ['group.deleted', { group_key: key, kind: 'static' }],
      ]);
    },
    TIMEOUT_MS
  );

  it(
    'refuses a group key twice, a loop, a parent it does not know and a bad field',
    async () => {
      const root = await createGroup();
      const child = await createGroup({ parent_group_id: root.id });
      const group = { group_key: `g-${randomUUID()}`, display_name: 'A group' };
      expect(await call(409, 'POST', GROUPS, { ...group, group_key: root.key })).toMatchObject({
        error: 'conflict',
      });
      await call(400, 'POST', GROUPS, { ...group, parent_group_id: randomUUID() });
      await call(400, 'POST', GROUPS, { ...group, kind: 'other' });
      await call(400, 'PUT', `${GROUPS}/${root.id}`, { parent_group_id: child.id });
      await call(400, 'PUT', `${GROUPS}/${root.id}`, { group_key: 'other' });
      await call(404, 'PUT', `${GROUPS}/${randomUUID()}`, { display_name: 'None' });
      expect(await read(`${GROUPS}/${root.id}`)).toMatchObject({
        group: { parent_group_id: null },
      });
    },
    TIMEOUT_MS
  );

  it(
    'adds a member and takes it out, with the role the group gives in its tokens',
    async () => {
      const userId = await context().createUser();
      const role = await createRole();
      const group = await createGroup();
      const expiresAt = seconds() + 3600;
      await giveRole(group.id, role.id);
      expect(await tokenRoles(userId)).not.toContain(role.name);

      expect(await addMember(group.id, userId, { expires_at: expiresAt })).toMatchObject({
        membership: {
          group_id: group.id,
          subject_id: userId,
          assignment_source: 'manual',
          starts_at: null,
          expires_at: expiresAt,
        },
      });
      expect(await members(group.id)).toEqual([
        expect.objectContaining({
          subject_id: userId,
          user_email: expect.stringContaining('@') as string,
          expires_at: expiresAt,
          lifecycle_state: 'active',
          effective: true,
        }),
      ]);
      // The standing to change the members of a group that gives a role.
      expect(await read(`${GROUPS}/${group.id}`)).toMatchObject({
        group: { member_count: 1, can_manage_membership: true, roles: [{ role_id: role.id }] },
      });
      expect(await tokenRoles(userId)).toContain(role.name);

      await call(200, 'DELETE', `${GROUPS}/${group.id}/members/${userId}`);
      // The row stays, no longer in force, as the shared list shows it.
      expect(await members(group.id)).toEqual([
        expect.objectContaining({
          subject_id: userId,
          lifecycle_state: 'revoked',
          effective: false,
        }),
      ]);
      expect(await read(`${GROUPS}/${group.id}`)).toMatchObject({ group: { member_count: 0 } });
      expect(await tokenRoles(userId)).not.toContain(role.name);

      // Added again, the same row counts again.
      await addMember(group.id, userId);
      expect(await members(group.id)).toEqual([
        expect.objectContaining({ subject_id: userId, expires_at: null, effective: true }),
      ]);
      expect(await tokenRoles(userId)).toContain(role.name);

      await expectAudited(group.id, [
        ['group.created', { group_key: group.key }],
        ['group.role_assigned', { role_id: role.id, role_name: role.name, scope_type: 'global' }],
        ['group.member_added', { subject_id: userId, expires_at: expiresAt }],
        ['group.member_removed', { subject_id: userId, other_sources_remain: false }],
        ['group.member_added', { subject_id: userId, expires_at: null }],
      ]);
    },
    TIMEOUT_MS
  );

  it(
    'takes a suspended user out of a group, and adds none',
    async () => {
      const userId = await context().createUser();
      const role = await createRole();
      const [joined, other] = [await createGroup(), await createGroup()];
      await giveRole(joined.id, role.id);
      await addMember(joined.id, userId);
      await suspend(userId);

      expect(
        await call(409, 'POST', `${GROUPS}/${other.id}/members`, { subject_id: userId })
      ).toMatchObject({ error: 'conflict' });
      expect(await members(other.id)).toEqual([]);
      expect(await members(joined.id)).toEqual([
        expect.objectContaining({ subject_id: userId, effective: true }),
      ]);

      await call(200, 'DELETE', `${GROUPS}/${joined.id}/members/${userId}`);
      expect(await members(joined.id)).toEqual([
        expect.objectContaining({ subject_id: userId, effective: false }),
      ]);
      // Activated again, the user does not get the role back.
      await call(200, 'POST', `/api/admin/users/${userId}/activate`, {
        reason_code: 'investigation_cleared',
      });
      expect(await tokenRoles(userId)).not.toContain(role.name);
    },
    TIMEOUT_MS
  );

  it(
    'gives a group a role and takes it away, in the lists and in the tokens of its members',
    async () => {
      const userId = await context().createUser();
      const role = await createRole();
      const parent = await createGroup();
      const group = await createGroup({ parent_group_id: parent.id });
      await addMember(group.id, userId);
      const expiresAt = seconds() + 3600;
      const scope = { scope_type: 'group', scope_target: `group:${group.id}` };

      // A member of a group is one of the groups above it too.
      expect(await giveRole(parent.id, role.id)).toMatchObject({
        assignment: {
          group_id: parent.id,
          role_id: role.id,
          role_name: role.name,
          expires_at: null,
        },
      });
      expect(await tokenRoles(userId)).toContain(role.name);
      // Given again, the same grant changes; with a scope it is another one.
      await giveRole(parent.id, role.id, { expires_at: expiresAt });
      await giveRole(parent.id, role.id, scope);
      const listed = await groupRoles(parent.id);
      expect(listed).toHaveLength(2);
      expect(listed).toContainEqual(
        expect.objectContaining({
          role_id: role.id,
          scope_type: 'global',
          expires_at: expiresAt,
          assigned_by: FIRST_ADMIN,
        })
      );
      expect(listed).toContainEqual(expect.objectContaining({ role_id: role.id, ...scope }));
      // The group is the scope of a grant: it cannot go first.
      expect(await call(409, 'DELETE', `${GROUPS}/${group.id}`)).toMatchObject({
        error: 'group_referenced_as_scope',
      });

      await call(
        200,
        'DELETE',
        `${GROUPS}/${parent.id}/roles/${role.id}?${new URLSearchParams(scope).toString()}`
      );
      expect(await tokenRoles(userId)).toContain(role.name);
      await call(200, 'DELETE', `${GROUPS}/${parent.id}/roles/${role.id}`);
      expect(await groupRoles(parent.id)).toEqual([]);
      expect(await tokenRoles(userId)).not.toContain(role.name);

      await expectAudited(parent.id, [
        ['group.created', { group_key: parent.key }],
        ['group.role_assigned', { role_id: role.id, scope_type: 'global', expires_at: null }],
        ['group.role_assigned', { role_id: role.id, scope_type: 'global', expires_at: expiresAt }],
        ['group.role_assigned', { role_id: role.id, ...scope }],
        ['group.role_removed', { role_id: role.id, ...scope }],
        ['group.role_removed', { role_id: role.id, scope_type: 'global' }],
      ]);
    },
    TIMEOUT_MS
  );

  it(
    'deletes a group with members, a role and a resource permission, and all it gave',
    async () => {
      const [active, suspended] = [await context().createUser(), await context().createUser()];
      const role = await createRole();
      const group = await createGroup();
      await giveRole(group.id, role.id);
      await addMember(group.id, active);
      await addMember(group.id, suspended);
      await suspend(suspended);
      await context().core.execute(
        `INSERT INTO resource_permissions
         (id, tenant_id, subject_type, subject_id, resource_type, resource_id, actions_json, created_at, updated_at)
       VALUES (?, ?, 'group', ?, 'document', 'd-1', '["read"]', ?, ?)`,
        [randomUUID(), TENANT, group.id, seconds(), seconds()]
      );
      expect(await tokenRoles(active)).toContain(role.name);

      await call(200, 'DELETE', `${GROUPS}/${group.id}`);
      await call(404, 'GET', `${GROUPS}/${group.id}`);
      expect(await tokenRoles(active)).not.toContain(role.name);
      for (const [table, column] of [
        ['group_memberships', 'group_id'],
        ['group_role_assignments', 'group_id'],
        ['resource_permissions', 'subject_id'],
      ])
        expect(
          await context().core.query(`SELECT id FROM ${table} WHERE ${column} = ?`, [group.id]),
          table
        ).toEqual([]);
      // Nothing holds the role any more.
      await call(200, 'DELETE', `${ROLES}/${role.id}`);
    },
    TIMEOUT_MS
  );

  it(
    'answers for a member, a group and a role it does not know',
    async () => {
      const userId = await context().createUser();
      const role = await createRole();
      const { id } = await createGroup();
      const unknown = randomUUID();
      await call(404, 'POST', `${GROUPS}/${unknown}/members`, { subject_id: userId });
      await call(404, 'POST', `${GROUPS}/${id}/members`, { subject_id: unknown });
      await call(400, 'POST', `${GROUPS}/${id}/members`, {});
      await call(404, 'DELETE', `${GROUPS}/${id}/members/${userId}`);
      await call(404, 'DELETE', `${GROUPS}/${id}/members/${unknown}`);
      await call(404, 'POST', `${GROUPS}/${unknown}/roles`, { role_id: role.id });
      await call(404, 'POST', `${GROUPS}/${id}/roles`, { role_id: unknown });
      await call(400, 'POST', `${GROUPS}/${id}/roles`, { role_id: role.id, scope_type: 'other' });
      await call(400, 'POST', `${GROUPS}/${id}/roles`, {
        role_id: role.id,
        scope_type: 'group',
        scope_target: `group:${unknown}`,
      });
      // Taking away a grant that is not there is done already.
      await call(200, 'DELETE', `${GROUPS}/${id}/roles/${role.id}`);
    },
    TIMEOUT_MS
  );
}
