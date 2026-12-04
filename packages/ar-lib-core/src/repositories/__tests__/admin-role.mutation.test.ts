/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter } from '../../db/adapter';
import { renderPortableMigrationSql } from '../../migrations/sql-portability';
import {
  AdminRoleAssignmentRepository,
  AdminRoleChangedError,
  AdminRoleRepository,
} from '../admin/admin-role';
import { AdminGroupRepository } from '../admin/admin-group';
import { sqliteAdapter } from './sqlite-core-schema';

const ADMIN_MIGRATIONS = new URL('../../../../../migrations/admin/d1/', import.meta.url);
const TENANT = 'tenant-a';
const NOW = 1_800_000_000_000;

function adminSchema(): { db: DatabaseSync; adapter: DatabaseAdapter } {
  const fixture = sqliteAdapter('admin');
  fixture.db.exec(
    renderPortableMigrationSql(
      readMigrationSource(ADMIN_MIGRATIONS, '012_admin_groups.sql'),
      'sqlite'
    )
  );
  return fixture;
}

function addAdmin(db: DatabaseSync, id: string, extra: { active?: number; name?: string } = {}) {
  db.prepare(
    `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
  ).run(id, TENANT, `${id}@example.test`, extra.name ?? null, extra.active ?? 1, NOW, NOW);
}

describe('AdminRoleRepository (real admin schema)', () => {
  let db: DatabaseSync;
  let roles: AdminRoleRepository;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const fixture = adminSchema();
    db = fixture.db;
    roles = new AdminRoleRepository(fixture.adapter);
  });
  afterEach(() => vi.useRealTimers());

  const create = (name: string, over: Record<string, unknown> = {}) =>
    roles.createRole({
      tenant_id: TENANT,
      name,
      permissions: ['a:read', 'b:read'],
      ...over,
    });

  it('creates a role with defaults and persists exactly what it returns', async () => {
    const role = await create('basic');
    expect(role).toEqual({
      id: role.id,
      tenant_id: TENANT,
      name: 'basic',
      display_name: null,
      description: null,
      permissions: ['a:read', 'b:read'],
      hierarchy_level: 0,
      role_type: 'custom',
      is_system: false,
      inherits_from: null,
      created_at: NOW,
      updated_at: NOW,
    });
    expect(await roles.getRole(role.id)).toEqual(role);
    expect(db.prepare('SELECT is_system FROM admin_roles WHERE id = ?').get(role.id)).toEqual({
      is_system: 0,
    });
  });

  it('reports is_system as a boolean for seeded system roles and updated roles', async () => {
    expect((await roles.getRole('role_ar_viewer'))?.is_system).toBe(true);
    const role = await create('plain');
    expect((await roles.updateRole(role.id, { description: 'd' }))?.is_system).toBe(false);
  });

  it('keeps supplied optional fields and never creates a system role', async () => {
    const parent = await create('parent');
    const role = await create('full', {
      display_name: 'Full',
      description: 'desc',
      hierarchy_level: 7,
      role_type: 'builtin',
      inherits_from: parent.id,
      is_system: true,
    });
    expect(role).toMatchObject({
      display_name: 'Full',
      description: 'desc',
      hierarchy_level: 7,
      role_type: 'builtin',
      inherits_from: parent.id,
      is_system: false,
    });
  });

  it('requires a tenant id', async () => {
    await expect(roles.createRole({ name: 'x', permissions: [] })).rejects.toThrow();
  });

  it('returns null when updating or reading a missing role', async () => {
    expect(await roles.updateRole('missing', { description: 'x' })).toBeNull();
    expect(await roles.getRole('missing')).toBeNull();
  });

  it('updates only the supplied fields and stamps updated_at', async () => {
    const role = await create('upd', { display_name: 'A', description: 'B' });
    vi.setSystemTime(NOW + 5000);
    const updated = await roles.updateRole(role.id, {
      display_name: 'A2',
      description: null,
      permissions: ['z:write'],
      hierarchy_level: 9,
      inherits_from: 'role_ar_viewer',
    });
    expect(updated).toEqual({
      ...role,
      display_name: 'A2',
      description: null,
      permissions: ['z:write'],
      hierarchy_level: 9,
      inherits_from: 'role_ar_viewer',
      updated_at: NOW + 5000,
    });

    const partial = await roles.updateRole(role.id, { display_name: 'A3' });
    expect(partial).toMatchObject({
      display_name: 'A3',
      permissions: ['z:write'],
      hierarchy_level: 9,
      inherits_from: 'role_ar_viewer',
    });
  });

  it('returns the role untouched when there is nothing to update', async () => {
    const role = await create('noop');
    vi.setSystemTime(NOW + 9000);
    expect(await roles.updateRole(role.id, {})).toEqual(role);
  });

  it('refuses to update a system role', async () => {
    await expect(roles.updateRole('role_ar_viewer', { description: 'x' })).rejects.toThrow(
      'Cannot update system role'
    );
  });

  it('checks the expected permissions (order and duplicates ignored)', async () => {
    const role = await create('exp', { hierarchy_level: 3, inherits_from: 'role_ar_viewer' });
    const expected = {
      permissions: ['b:read', 'a:read', 'a:read'],
      hierarchy_level: 3,
      inherits_from: 'role_ar_viewer',
    };
    const updated = await roles.updateRole(role.id, { description: 'ok' }, { expected });
    expect(updated?.description).toBe('ok');

    for (const bad of [
      { ...expected, permissions: ['a:read'] },
      { ...expected, permissions: ['a:read', 'b:read', 'c:read'] },
      { ...expected, hierarchy_level: 4 },
      { ...expected, inherits_from: null },
      { ...expected, inherits_from: 'other' },
    ]) {
      await expect(
        roles.updateRole(role.id, { description: 'no' }, { expected: bad })
      ).rejects.toBeInstanceOf(AdminRoleChangedError);
    }
    expect((await roles.getRole(role.id))?.description).toBe('ok');
    expect(new AdminRoleChangedError().message).toBe('admin_role_changed');
    expect(new AdminRoleChangedError().name).toBe('AdminRoleChangedError');
  });

  it('treats undefined and null inherits_from alike in the expectation', async () => {
    const role = await create('exp-null');
    const updated = await roles.updateRole(
      role.id,
      { description: 'ok' },
      {
        expected: {
          permissions: ['a:read', 'b:read'],
          hierarchy_level: 0,
          inherits_from: undefined as never,
        },
      }
    );
    expect(updated?.description).toBe('ok');
  });

  it('fails the conditional write when the role changes between read and write', async () => {
    const role = await create('race');
    const expected = { permissions: ['a:read', 'b:read'], hierarchy_level: 0, inherits_from: null };
    // Simulate a concurrent change after the read: the write itself affects no row.
    const original = (roles as any).adapter.execute.bind((roles as any).adapter);
    (roles as any).adapter.execute = async (sql: string, params: unknown[]) => {
      db.prepare('UPDATE admin_roles SET hierarchy_level = 50 WHERE id = ?').run(role.id);
      return original(sql, params);
    };
    await expect(
      roles.updateRole(role.id, { description: 'x' }, { expected })
    ).rejects.toBeInstanceOf(AdminRoleChangedError);
    expect((await roles.getRole(role.id))?.description).toBeNull();
  });

  it('does not require the guard when no expectation is given', async () => {
    const role = await create('free');
    db.prepare('UPDATE admin_roles SET hierarchy_level = 50 WHERE id = ?').run(role.id);
    expect((await roles.updateRole(role.id, { description: 'x' }))?.hierarchy_level).toBe(50);
  });

  it('deletes only custom roles', async () => {
    const role = await create('del');
    expect(await roles.deleteRole(role.id)).toBe(true);
    expect(await roles.getRole(role.id)).toBeNull();
    expect(await roles.deleteRole(role.id)).toBe(false);

    await expect(roles.deleteRole('role_ar_viewer')).rejects.toThrow(
      'Cannot delete system or builtin role'
    );
    await expect(roles.deleteRole('role_storage_destination_viewer')).rejects.toThrow(
      'Cannot delete system or builtin role'
    );
    const builtin = await create('b', { role_type: 'builtin' });
    await expect(roles.deleteRole(builtin.id)).rejects.toThrow(
      'Cannot delete system or builtin role'
    );
  });

  it('finds by tenant and name', async () => {
    const role = await create('find');
    expect(await roles.findByName(TENANT, 'find')).toEqual(role);
    expect(await roles.findByName('other', 'find')).toBeNull();
    expect(await roles.findByName(TENANT, 'nope')).toBeNull();
  });

  it('lists a tenant roles by level then name', async () => {
    await create('b', { hierarchy_level: 5 });
    await create('a', { hierarchy_level: 5 });
    await create('c', { hierarchy_level: 9 });
    await roles.createRole({ tenant_id: 'other', name: 'zz', permissions: [] });
    const list = await roles.getRolesByTenant(TENANT);
    expect(list.map((r) => r.name)).toEqual(['c', 'a', 'b']);
  });

  it('lists the system roles of the default tenant, highest first', async () => {
    const list = await roles.getSystemRoles();
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((r) => r.is_system && r.tenant_id === 'default')).toBe(true);
    const levels = list.map((r) => r.hierarchy_level);
    expect(levels).toEqual([...levels].sort((a, b) => b - a));
    expect(list[0].id).toBe('role_ar_super_admin');
    await create('custom-sys');
    expect((await roles.getSystemRoles()).map((r) => r.name)).not.toContain('custom-sys');
  });

  it('falls back to no permissions when the stored JSON is broken', async () => {
    const role = await create('broken');
    db.prepare("UPDATE admin_roles SET permissions_json = '{oops' WHERE id = ?").run(role.id);
    expect((await roles.getRole(role.id))?.permissions).toEqual([]);
    expect((await roles.findByName(TENANT, 'broken'))?.permissions).toEqual([]);
  });

  it('reads a null hierarchy level as 0 and is_system as boolean', async () => {
    const role = await create('lvl');
    db.prepare('UPDATE admin_roles SET hierarchy_level = NULL, is_system = NULL WHERE id = ?').run(
      role.id
    );
    const found = await roles.findByName(TENANT, 'lvl');
    expect(found?.hierarchy_level).toBe(0);
    expect(found?.is_system).toBe(false);
  });

  it('resolves inherited permissions once, without cycles', async () => {
    const root = await create('root', { permissions: ['r:1', 'shared'] });
    const mid = await create('mid', { permissions: ['m:1', 'shared'], inherits_from: root.id });
    const leaf = await create('leaf', { permissions: ['l:1'], inherits_from: mid.id });
    expect((await roles.getEffectivePermissions(leaf.id)).sort()).toEqual([
      'l:1',
      'm:1',
      'r:1',
      'shared',
    ]);
    expect(await roles.getEffectivePermissions('missing')).toEqual([]);

    db.prepare('UPDATE admin_roles SET inherits_from = ? WHERE id = ?').run(leaf.id, root.id);
    expect((await roles.getEffectivePermissions(leaf.id)).sort()).toEqual([
      'l:1',
      'm:1',
      'r:1',
      'shared',
    ]);
    expect(await roles.getEffectivePermissions(root.id, new Set([root.id]))).toEqual([]);
  });
});

describe('AdminRoleAssignmentRepository (real admin schema)', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let roles: AdminRoleRepository;
  let repo: AdminRoleAssignmentRepository;
  let low: string;
  let high: string;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    ({ db, adapter } = adminSchema());
    roles = new AdminRoleRepository(adapter);
    repo = new AdminRoleAssignmentRepository(adapter, TENANT);
    addAdmin(db, 'u1', { name: 'User One' });
    addAdmin(db, 'u2', { active: 0 });
    low = (
      await roles.createRole({
        tenant_id: TENANT,
        name: 'low',
        permissions: ['l:1'],
        hierarchy_level: 1,
      })
    ).id;
    high = (
      await roles.createRole({
        tenant_id: TENANT,
        name: 'high',
        permissions: ['h:1', 'l:1'],
        hierarchy_level: 9,
      })
    ).id;
  });
  afterEach(() => vi.useRealTimers());

  const assign = (roleId: string, over: Record<string, unknown> = {}) =>
    repo.assignRole({
      tenant_id: TENANT,
      admin_user_id: 'u1',
      admin_role_id: roleId,
      ...over,
    });

  it('assigns with defaults and with explicit values', async () => {
    const a = await assign(low);
    expect(a).toEqual({
      id: a.id,
      tenant_id: TENANT,
      admin_user_id: 'u1',
      admin_role_id: low,
      scope_type: 'tenant',
      scope_id: null,
      expires_at: null,
      assigned_by: null,
      created_at: NOW,
    });
    expect(await repo.getAssignment(a.id)).toEqual(a);

    const b = await assign(high, {
      scope_type: 'org',
      scope_id: 'org-1',
      expires_at: NOW + 1000,
      assigned_by: 'u2',
    });
    expect(b).toMatchObject({
      scope_type: 'org',
      scope_id: 'org-1',
      expires_at: NOW + 1000,
      assigned_by: 'u2',
    });
    expect(await repo.getAssignment(b.id)).toEqual(b);
    await expect(repo.assignRole({ admin_user_id: 'u1', admin_role_id: low })).rejects.toThrow();
  });

  it('scopes getAssignment to the repository tenant', async () => {
    const a = await assign(low);
    const other = new AdminRoleAssignmentRepository(adapter, 'other');
    expect(await other.getAssignment(a.id)).toBeNull();
    expect(await repo.getAssignment('missing')).toBeNull();
  });

  it('removes by user, role, scope and guard', async () => {
    const a = await assign(low);
    const o = await assign(low, { scope_type: 'org', scope_id: 'org-1' });
    const o2 = await assign(low, { scope_type: 'org', scope_id: 'org-2' });

    expect(await repo.removeAssignment('u1', low, 'org', 'org-1')).toBe(true);
    expect(await repo.getAssignment(o.id)).toBeNull();
    expect(await repo.getAssignment(o2.id)).not.toBeNull();

    // Guard that is false removes nothing, one that is true removes the row
    expect(
      await repo.removeAssignment('u1', low, 'org', undefined, { sql: '1 = 0', params: [] })
    ).toBe(false);
    expect(await repo.getAssignment(o2.id)).not.toBeNull();
    expect(
      await repo.removeAssignment('u1', low, 'org', undefined, { sql: '? = 1', params: [1] })
    ).toBe(true);
    expect(await repo.getAssignment(o2.id)).toBeNull();

    expect(await repo.removeAssignment('u1', high)).toBe(false);
    expect(await repo.removeAssignment('other', low)).toBe(false);
    expect(await repo.removeAssignment('u1', low)).toBe(true);
    expect(await repo.getAssignment(a.id)).toBeNull();

    // scope_id given without scope type still narrows
    const s = await assign(low, { scope_type: 'org', scope_id: 'x' });
    expect(await repo.removeAssignment('u1', low, undefined, 'y')).toBe(false);
    expect(await repo.removeAssignment('u1', low, undefined, 'x')).toBe(true);
    expect(await repo.getAssignment(s.id)).toBeNull();
  });

  it('removes by id inside the tenant, honouring a guard', async () => {
    const a = await assign(low);
    const other = new AdminRoleAssignmentRepository(adapter, 'other');
    expect(await other.removeAssignmentById(a.id)).toBe(false);
    expect(await repo.removeAssignmentById(a.id, { sql: '1 = 0', params: [] })).toBe(false);
    expect(await repo.removeAssignmentById(a.id, { sql: '? = ?', params: [2, 2] })).toBe(true);
    expect(await repo.removeAssignmentById(a.id)).toBe(false);
  });

  describe('assignmentExists', () => {
    const exists = (over: Record<string, unknown>) =>
      repo.assignmentExists({
        adminUserId: 'u1',
        adminRoleId: low,
        scopeType: 'tenant',
        scopeId: null,
        ...over,
      } as never);

    it('matches tenant scope with or without an id', async () => {
      expect(await exists({})).toBe(false);
      await assign(low);
      expect(await exists({})).toBe(true);
      // A tenant-wide assignment (null scope id) also covers a specific tenant id
      expect(await exists({ scopeId: TENANT })).toBe(true);
      expect(await exists({ adminRoleId: high })).toBe(false);
      expect(await exists({ adminUserId: 'u2' })).toBe(false);
      expect(await exists({ scopeType: 'org', scopeId: null })).toBe(false);
    });

    it('does not treat another tenant id as the same tenant scope', async () => {
      await assign(low, { scope_id: 'tenant-b' });
      expect(await exists({ scopeId: TENANT })).toBe(false);
      expect(await exists({ scopeId: 'tenant-b' })).toBe(true);
      // null target only matches null rows
      expect(await exists({ scopeId: null })).toBe(false);
    });

    it('matches org scope by exact id', async () => {
      await assign(low, { scope_type: 'org', scope_id: 'org-1' });
      expect(await exists({ scopeType: 'org', scopeId: 'org-1' })).toBe(true);
      expect(await exists({ scopeType: 'org', scopeId: 'org-2' })).toBe(false);
      expect(await exists({ scopeType: 'org', scopeId: null })).toBe(false);
    });

    it('excludes the assignment being edited', async () => {
      const a = await assign(low);
      expect(await exists({ excludeAssignmentId: a.id })).toBe(false);
      expect(await exists({ excludeAssignmentId: 'another' })).toBe(true);
    });

    it('stays inside the repository tenant', async () => {
      await assign(low);
      const other = new AdminRoleAssignmentRepository(adapter, 'other');
      expect(
        await other.assignmentExists({
          adminUserId: 'u1',
          adminRoleId: low,
          scopeType: 'tenant',
          scopeId: null,
        })
      ).toBe(false);
    });
  });

  describe('updateAssignment', () => {
    it('updates scope and expiry', async () => {
      const a = await assign(low);
      const updated = await repo.updateAssignment(a.id, {
        scope_type: 'org',
        scope_id: 'org-9',
        expires_at: NOW + 50,
      });
      expect(updated).toEqual({ ...a, scope_type: 'org', scope_id: 'org-9', expires_at: NOW + 50 });
      const cleared = await repo.updateAssignment(a.id, { expires_at: null, scope_id: null });
      expect(cleared).toMatchObject({ expires_at: null, scope_id: null, scope_type: 'org' });
    });

    it('returns the assignment unchanged when there is nothing to update', async () => {
      const a = await assign(low);
      expect(await repo.updateAssignment(a.id, {})).toEqual(a);
      expect(await repo.updateAssignment('missing', {})).toBeNull();
    });

    it('applies a guard in the same statement', async () => {
      const a = await assign(low);
      expect(
        await repo.updateAssignment(a.id, { expires_at: 5 }, { sql: '1 = 0', params: [] })
      ).toBeNull();
      expect((await repo.getAssignment(a.id))?.expires_at).toBeNull();
      expect(
        await repo.updateAssignment(a.id, { expires_at: 5 }, { sql: '? = 1', params: [1] })
      ).toMatchObject({ expires_at: 5 });
    });

    it('stays inside the repository tenant', async () => {
      const a = await assign(low);
      const other = new AdminRoleAssignmentRepository(adapter, 'other');
      expect(await other.updateAssignment(a.id, { expires_at: 7 })).toBeNull();
      expect((await repo.getAssignment(a.id))?.expires_at).toBeNull();
    });
  });

  describe('reading assignments', () => {
    it('lists a user own assignments with role detail, highest role first, hiding expired', async () => {
      const aLow = await assign(low);
      const aHigh = await assign(high, { expires_at: NOW + 10 });
      await assign(high, { scope_type: 'org', scope_id: 'o', expires_at: NOW - 1 });
      await assign(low, { admin_user_id: 'u2' });

      const list = await repo.getAssignmentsByUser('u1');
      expect(list.map((x) => x.id)).toEqual([aHigh.id, aLow.id]);
      expect(list[0]).toEqual({
        ...aHigh,
        role: {
          id: high,
          tenant_id: TENANT,
          name: 'high',
          display_name: null,
          description: null,
          permissions: ['h:1', 'l:1'],
          hierarchy_level: 9,
          role_type: 'custom',
          is_system: false,
          inherits_from: null,
          created_at: NOW,
          updated_at: NOW,
        },
      });
      expect(list[0]).not.toHaveProperty('source');

      expect(await repo.getAssignmentsByUser('u1', true)).toHaveLength(3);
      // Exactly at expiry the assignment no longer counts
      vi.setSystemTime(NOW + 10);
      expect((await repo.getAssignmentsByUser('u1')).map((x) => x.id)).toEqual([aLow.id]);
    });

    it('falls back for broken role JSON and null levels', async () => {
      await assign(low);
      db.prepare(
        "UPDATE admin_roles SET permissions_json = 'x', hierarchy_level = NULL WHERE id = ?"
      ).run(low);
      const [row] = await repo.getAssignmentsByUser('u1');
      expect(row.role.permissions).toEqual([]);
      expect(row.role.hierarchy_level).toBe(0);
    });

    it('is limited to the repository tenant', async () => {
      await assign(low);
      const other = new AdminRoleAssignmentRepository(adapter, 'other');
      expect(await other.getAssignmentsByUser('u1')).toEqual([]);
      expect(await other.getAssignmentsByRole(low)).toEqual([]);
      expect(await other.getUsersByRole(low)).toEqual([]);
      expect(await other.hasRole('u1', 'low')).toBe(false);
    });

    it('reads effective assignments including those a group gives', async () => {
      const own = await assign(low);
      const groups = new AdminGroupRepository(adapter, TENANT);
      const group = await groups.create({ groupKey: 'g', displayName: 'Group G', createdBy: null });
      await groups.addGrant({
        groupId: group!.id,
        roleId: high,
        expiresAt: null,
        assignedBy: null,
        expectedRevision: 1,
      });
      await groups.addMember({
        groupId: group!.id,
        adminUserId: 'u1',
        addedBy: null,
        expectedRevision: 2,
      });

      const list = await repo.getEffectiveAssignmentsByUser('u1');
      expect(list.map((x) => [x.source, x.admin_role_id])).toEqual([
        ['group', high],
        ['direct', low],
      ]);
      expect(list[0]).toMatchObject({
        admin_group_id: group!.id,
        admin_group_name: 'Group G',
        scope_type: 'tenant',
      });
      expect(list[1]).toMatchObject({ id: own.id, admin_group_id: null, admin_group_name: null });
      expect([...(await repo.getPermissionsByUser('u1'))].sort()).toEqual(['h:1', 'l:1']);
      expect(await repo.getUsersByRole(high)).toEqual(['u1']);
      expect(await repo.hasRole('u1', 'high')).toBe(true);
    });

    it('lists assignments of a role with the user summary, newest first', async () => {
      const first = await assign(low);
      vi.setSystemTime(NOW + 100);
      const second = await assign(low, { admin_user_id: 'u2' });
      vi.setSystemTime(NOW + 200);
      db.exec('PRAGMA foreign_keys = OFF');
      const orphan = await assign(low, {
        admin_user_id: 'ghost',
        scope_type: 'org',
        scope_id: 'o',
      });
      const expired = await assign(low, {
        admin_user_id: 'u1',
        scope_type: 'org',
        scope_id: 'x',
        expires_at: NOW + 150,
      });

      const list = await repo.getAssignmentsByRole(low);
      expect(list.map((x) => x.id)).toEqual([orphan.id, second.id, first.id]);
      expect(list[2].user).toEqual({
        id: 'u1',
        email: 'u1@example.test',
        name: 'User One',
        status: 'active',
        is_active: true,
      });
      expect(list[1].user).toMatchObject({ id: 'u2', is_active: false, name: null });
      expect(list[0].user).toBeNull();
      expect(list[0]).toMatchObject({ scope_type: 'org', scope_id: 'o' });

      const all = await repo.getAssignmentsByRole(low, true);
      expect(all.map((x) => x.id)).toContain(expired.id);
      expect(await repo.getAssignmentsByRole(high)).toEqual([]);
    });
  });

  describe('role membership', () => {
    it('lists distinct users of a role that are still current', async () => {
      await assign(low);
      await assign(low, { scope_type: 'org', scope_id: 'o' });
      await assign(low, { admin_user_id: 'u2', expires_at: NOW + 5 });
      expect((await repo.getUsersByRole(low)).sort()).toEqual(['u1', 'u2']);
      vi.setSystemTime(NOW + 5);
      expect(await repo.getUsersByRole(low)).toEqual(['u1']);
      expect(await repo.getUsersByRole(high)).toEqual([]);
    });

    it('checks a role by name, ignoring expired ones', async () => {
      expect(await repo.hasRole('u1', 'low')).toBe(false);
      await assign(low, { expires_at: NOW + 5 });
      expect(await repo.hasRole('u1', 'low')).toBe(true);
      expect(await repo.hasRole('u1', 'high')).toBe(false);
      expect(await repo.hasRole('u2', 'low')).toBe(false);
      vi.setSystemTime(NOW + 5);
      expect(await repo.hasRole('u1', 'low')).toBe(false);
    });

    it('aggregates no permissions for a user without roles', async () => {
      expect([...(await repo.getPermissionsByUser('u2'))]).toEqual([]);
    });
  });

  it('deletes all assignments of a user or a role and counts them', async () => {
    await assign(low);
    await assign(high);
    await assign(low, { admin_user_id: 'u2' });
    expect(await repo.deleteAllByUser('u1')).toBe(2);
    expect(await repo.deleteAllByUser('u1')).toBe(0);
    expect(await repo.deleteAllByRole(low)).toBe(1);
    expect(await repo.deleteAllByRole(low)).toBe(0);

    await assign(low);
    const other = new AdminRoleAssignmentRepository(adapter, 'other');
    expect(await other.deleteAllByUser('u1')).toBe(0);
    expect(await other.deleteAllByRole(low)).toBe(0);
    expect(await repo.deleteAllByRole(low)).toBe(1);
  });
});
