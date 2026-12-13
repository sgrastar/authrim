/**
 * Admin Role Repository
 *
 * Repository for Admin role data stored in DB_ADMIN.
 * Handles role definitions and role assignments for Admin RBAC.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { dbFlag } from '../../utils/db-row-values';
import { requireTenantId } from '../tenant';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';
import { guardClause, type AdminWriteGuard } from './write-guard';
import type {
  AdminRole,
  AdminRoleCreateInput,
  AdminRoleUpdateInput,
  AdminRoleType,
  AdminRoleAssignment,
  AdminRoleAssignmentCreateInput,
  AdminRoleAssignmentScopeType,
  AdminEffectiveRoleAssignment,
} from '../../types/admin-user';
import { ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS } from './admin-group';

/**
 * Admin role entity (extends BaseEntity for repository compatibility)
 */
interface AdminRoleEntity extends BaseEntity {
  tenant_id: string;
  name: string;
  display_name: string | null;
  description: string | null;
  permissions_json: string;
  hierarchy_level: number;
  role_type: AdminRoleType;
  is_system: boolean;
  inherits_from: string | null;
}

/**
 * Admin role assignment entity
 */
interface AdminRoleAssignmentEntity extends BaseEntity {
  tenant_id: string;
  admin_user_id: string;
  admin_role_id: string;
  scope_type: AdminRoleAssignmentScopeType;
  scope_id: string | null;
  expires_at: number | null;
  assigned_by: string | null;
}

export interface AdminRoleAssignmentWithUser extends AdminRoleAssignment {
  user: {
    id: string;
    email: string;
    name: string | null;
    status: string;
    is_active: boolean;
  } | null;
}

/**
 * Admin Role Repository
 */
/** A conditional role update found the role changed since the caller read it. */
export class AdminRoleChangedError extends Error {
  constructor() {
    super('admin_role_changed');
    this.name = 'AdminRoleChangedError';
  }
}

export class AdminRoleRepository extends BaseRepository<AdminRoleEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'admin_roles',
      primaryKey: 'id',
      softDelete: false, // Roles don't use soft delete
      allowedFields: [
        'tenant_id',
        'name',
        'display_name',
        'description',
        'permissions_json',
        'hierarchy_level',
        'role_type',
        'is_system',
        'inherits_from',
      ],
    });
  }

  /**
   * Create a new Admin role
   *
   * @param input - Role creation input
   * @returns Created role
   */
  async createRole(input: AdminRoleCreateInput): Promise<AdminRole> {
    const id = generateId();
    const now = getCurrentTimestamp();

    const role: AdminRoleEntity = {
      id,
      tenant_id: requireTenantId(input.tenant_id, 'Repository create'),
      name: input.name,
      display_name: input.display_name ?? null,
      description: input.description ?? null,
      permissions_json: JSON.stringify(input.permissions),
      hierarchy_level: input.hierarchy_level ?? 0,
      role_type: input.role_type ?? 'custom',
      is_system: false, // User-created roles are never system roles
      inherits_from: input.inherits_from ?? null,
      created_at: now,
      updated_at: now,
    };

    const sql = `
      INSERT INTO admin_roles (
        id, tenant_id, name, display_name, description,
        permissions_json, hierarchy_level, role_type, is_system, inherits_from,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.adapter.execute(sql, [
      role.id,
      role.tenant_id,
      role.name,
      role.display_name,
      role.description,
      role.permissions_json,
      role.hierarchy_level,
      role.role_type,
      role.is_system ? 1 : 0,
      role.inherits_from,
      role.created_at,
      role.updated_at,
    ]);

    return this.entityToRole(role);
  }

  /**
   * Update an Admin role
   *
   * @param id - Role ID
   * @param input - Update input
   * @returns Updated role or null if not found or is system role
   */
  async updateRole(
    id: string,
    input: AdminRoleUpdateInput,
    options: {
      /**
       * What the caller judged the update against: written only while the role still grants
       * exactly this (else `AdminRoleChangedError`), so a decision such as "removes permissions
       * only" cannot be applied on top of a change made meanwhile.
       */
      expected?: Pick<AdminRole, 'permissions' | 'hierarchy_level' | 'inherits_from'>;
    } = {}
  ): Promise<AdminRole | null> {
    const existing = await this.findById(id);
    if (!existing) {
      return null;
    }
    const expected = options.expected;
    if (expected) {
      const current = this.entityToRole(existing);
      const same = (a: readonly string[], b: readonly string[]) =>
        JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());
      if (
        !same(current.permissions, expected.permissions) ||
        current.hierarchy_level !== expected.hierarchy_level ||
        (current.inherits_from ?? null) !== (expected.inherits_from ?? null)
      ) {
        throw new AdminRoleChangedError();
      }
    }

    // Prevent updating system roles
    if (existing.is_system) {
      throw new Error('Cannot update system role');
    }

    const updates: string[] = [];
    const values: unknown[] = [];

    if (input.display_name !== undefined) {
      updates.push('display_name = ?');
      values.push(input.display_name);
    }
    if (input.description !== undefined) {
      updates.push('description = ?');
      values.push(input.description);
    }
    if (input.permissions !== undefined) {
      updates.push('permissions_json = ?');
      values.push(JSON.stringify(input.permissions));
    }
    if (input.hierarchy_level !== undefined) {
      updates.push('hierarchy_level = ?');
      values.push(input.hierarchy_level);
    }
    if (input.inherits_from !== undefined) {
      updates.push('inherits_from = ?');
      values.push(input.inherits_from);
    }

    if (updates.length === 0) {
      return this.entityToRole(existing);
    }

    updates.push('updated_at = ?');
    values.push(getCurrentTimestamp());
    values.push(id);

    let sql = `UPDATE admin_roles SET ${updates.join(', ')} WHERE id = ?`;
    if (expected) {
      // The row read above, unchanged until this write.
      // NULL matches NULL without `IS ?` (PostgreSQL cannot type a bare parameter there).
      sql +=
        ' AND permissions_json = ? AND hierarchy_level = ?' +
        ' AND ((CAST(? AS TEXT) IS NULL AND inherits_from IS NULL) OR inherits_from = ?)';
      values.push(
        existing.permissions_json,
        existing.hierarchy_level,
        existing.inherits_from,
        existing.inherits_from
      );
    }
    const result = await this.adapter.execute(sql, values);
    if (expected && result.rowsAffected === 0) {
      throw new AdminRoleChangedError();
    }

    const updated = await this.findById(id);
    return updated ? this.entityToRole(updated) : null;
  }

  /**
   * Delete an Admin role
   *
   * @param id - Role ID
   * @returns True if deleted, false if not found or is system role
   */
  async deleteRole(id: string): Promise<boolean> {
    const existing = await this.findById(id);
    if (!existing) {
      return false;
    }

    // Prevent deleting system/builtin roles
    if (existing.is_system || existing.role_type === 'builtin') {
      throw new Error('Cannot delete system or builtin role');
    }

    const result = await this.adapter.execute('DELETE FROM admin_roles WHERE id = ?', [id]);
    return result.rowsAffected > 0;
  }

  /**
   * Find role by name
   *
   * @param tenantId - Tenant ID
   * @param name - Role name
   * @returns Role or null
   */
  async findByName(tenantId: string, name: string): Promise<AdminRole | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      'SELECT * FROM admin_roles WHERE tenant_id = ? AND name = ?',
      [tenantId, name]
    );
    return row ? this.rowToRole(row) : null;
  }

  /**
   * Get all roles for a tenant
   *
   * @param tenantId - Tenant ID
   * @returns List of roles
   */
  async getRolesByTenant(tenantId: string): Promise<AdminRole[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      'SELECT * FROM admin_roles WHERE tenant_id = ? ORDER BY hierarchy_level DESC, name ASC',
      [tenantId]
    );
    return rows.map((row) => this.rowToRole(row));
  }

  /**
   * Get canonical system roles (available for all tenants)
   *
   * @returns List of system roles
   */
  async getSystemRoles(): Promise<AdminRole[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      "SELECT * FROM admin_roles WHERE tenant_id = 'default' AND is_system = 1 ORDER BY hierarchy_level DESC",
      []
    );
    return rows.map((row) => this.rowToRole(row));
  }

  /**
   * Get role by ID
   *
   * @param id - Role ID
   * @returns Role or null
   */
  async getRole(id: string): Promise<AdminRole | null> {
    const entity = await this.findById(id);
    return entity ? this.entityToRole(entity) : null;
  }

  /**
   * Map database row to entity
   */
  private rowToEntity(row: Record<string, unknown>): AdminRoleEntity {
    return {
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      name: row.name as string,
      display_name: row.display_name as string | null,
      description: row.description as string | null,
      permissions_json: row.permissions_json as string,
      hierarchy_level: (row.hierarchy_level as number) ?? 0,
      role_type: row.role_type as AdminRoleType,
      is_system: dbFlag(row.is_system),
      inherits_from: row.inherits_from as string | null,
      created_at: row.created_at as number,
      updated_at: row.updated_at as number,
    };
  }

  /**
   * Map database row to AdminRole
   */
  private rowToRole(row: Record<string, unknown>): AdminRole {
    return this.entityToRole(this.rowToEntity(row));
  }

  /**
   * Convert entity to AdminRole type
   */
  private entityToRole(entity: AdminRoleEntity): AdminRole {
    let permissions: string[];
    try {
      permissions = JSON.parse(entity.permissions_json);
    } catch {
      permissions = [];
    }

    return {
      id: entity.id,
      tenant_id: entity.tenant_id,
      name: entity.name,
      display_name: entity.display_name,
      description: entity.description,
      permissions,
      hierarchy_level: entity.hierarchy_level,
      role_type: entity.role_type,
      // findById returns the raw row, where SQLite hands back 0/1 instead of a boolean.
      is_system: dbFlag(entity.is_system),
      inherits_from: entity.inherits_from,
      created_at: entity.created_at,
      updated_at: entity.updated_at,
    };
  }

  /**
   * Get effective permissions for a role (including inherited permissions)
   * Resolves the inheritance chain recursively
   *
   * @param roleId - Role ID
   * @param visitedIds - Set of visited role IDs (to prevent circular references)
   * @returns Array of unique permissions
   */
  async getEffectivePermissions(
    roleId: string,
    visitedIds: Set<string> = new Set()
  ): Promise<string[]> {
    // Prevent circular references
    if (visitedIds.has(roleId)) {
      return [];
    }
    visitedIds.add(roleId);

    const role = await this.getRole(roleId);
    if (!role) {
      return [];
    }

    const permissions = new Set<string>(role.permissions);

    // If role has a parent, recursively get parent permissions
    if (role.inherits_from) {
      const parentPermissions = await this.getEffectivePermissions(role.inherits_from, visitedIds);
      for (const perm of parentPermissions) {
        permissions.add(perm);
      }
    }

    return Array.from(permissions);
  }
}

/**
 * Admin Role Assignment Repository
 */
export class AdminRoleAssignmentRepository extends BaseRepository<AdminRoleAssignmentEntity> {
  constructor(
    adapter: DatabaseAdapter,
    private readonly tenantId: string
  ) {
    super(adapter, {
      tableName: 'admin_role_assignments',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'tenant_id',
        'admin_user_id',
        'admin_role_id',
        'scope_type',
        'scope_id',
        'expires_at',
        'assigned_by',
      ],
    });
  }

  /**
   * Assign a role to an Admin user
   *
   * @param input - Assignment input
   * @returns Created assignment
   */
  async assignRole(input: AdminRoleAssignmentCreateInput): Promise<AdminRoleAssignment> {
    const id = generateId();
    const now = getCurrentTimestamp();

    const assignment: AdminRoleAssignmentEntity = {
      id,
      tenant_id: requireTenantId(input.tenant_id, 'Repository create'),
      admin_user_id: input.admin_user_id,
      admin_role_id: input.admin_role_id,
      scope_type: input.scope_type ?? 'tenant',
      scope_id: input.scope_id ?? null,
      expires_at: input.expires_at ?? null,
      assigned_by: input.assigned_by ?? null,
      created_at: now,
      updated_at: now,
    };

    const sql = `
      INSERT INTO admin_role_assignments (
        id, tenant_id, admin_user_id, admin_role_id,
        scope_type, scope_id, expires_at, assigned_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    await this.adapter.execute(sql, [
      assignment.id,
      assignment.tenant_id,
      assignment.admin_user_id,
      assignment.admin_role_id,
      assignment.scope_type,
      assignment.scope_id,
      assignment.expires_at,
      assignment.assigned_by,
      assignment.created_at,
    ]);

    return this.entityToAssignment(assignment);
  }

  /**
   * Remove a role assignment
   *
   * @param adminUserId - Admin user ID
   * @param adminRoleId - Admin role ID
   * @param scopeType - Scope type
   * @param scopeId - Scope ID (optional)
   * @param guard - A condition the database checks in the same statement; nothing is removed
   *   (and false is returned) when it no longer holds
   * @returns True if removed
   */
  async removeAssignment(
    adminUserId: string,
    adminRoleId: string,
    scopeType?: AdminRoleAssignmentScopeType,
    scopeId?: string,
    guard?: AdminWriteGuard
  ): Promise<boolean> {
    let sql =
      'DELETE FROM admin_role_assignments WHERE tenant_id = ? AND admin_user_id = ? AND admin_role_id = ?';
    const params: unknown[] = [this.tenantId, adminUserId, adminRoleId];

    if (scopeType) {
      sql += ' AND scope_type = ?';
      params.push(scopeType);
    }
    if (scopeId !== undefined) {
      sql += ' AND scope_id = ?';
      params.push(scopeId);
    }
    const condition = guardClause(guard);
    sql += condition.sql;
    params.push(...condition.params);

    const result = await this.adapter.execute(sql, params);
    return result.rowsAffected > 0;
  }

  /**
   * Get a role assignment by ID inside the repository tenant boundary.
   *
   * @param assignmentId - Assignment ID
   * @returns Role assignment or null
   */
  async getAssignment(assignmentId: string): Promise<AdminRoleAssignment | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      'SELECT * FROM admin_role_assignments WHERE tenant_id = ? AND id = ?',
      [this.tenantId, assignmentId]
    );
    return row ? this.rowToAssignment(row) : null;
  }

  /**
   * Remove a role assignment by ID inside the repository tenant boundary.
   *
   * @param assignmentId - Assignment ID
   * @param guard - A condition the database checks in the same statement; nothing is removed
   *   (and false is returned) when it no longer holds
   * @returns True if removed
   */
  async removeAssignmentById(assignmentId: string, guard?: AdminWriteGuard): Promise<boolean> {
    const condition = guardClause(guard);
    const result = await this.adapter.execute(
      `DELETE FROM admin_role_assignments WHERE tenant_id = ? AND id = ?${condition.sql}`,
      [this.tenantId, assignmentId, ...condition.params]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Check whether an equivalent role assignment already exists.
   */
  async assignmentExists(input: {
    adminUserId: string;
    adminRoleId: string;
    scopeType: AdminRoleAssignmentScopeType;
    scopeId: string | null;
    excludeAssignmentId?: string;
  }): Promise<boolean> {
    let sql = `
      SELECT id FROM admin_role_assignments
      WHERE tenant_id = ?
        AND admin_user_id = ?
        AND admin_role_id = ?
        AND scope_type = ?
    `;
    const params: unknown[] = [
      this.tenantId,
      input.adminUserId,
      input.adminRoleId,
      input.scopeType,
    ];

    if (input.scopeType === 'tenant' && input.scopeId !== null) {
      sql += ' AND (scope_id = ? OR scope_id IS NULL)';
      params.push(input.scopeId);
    } else if (input.scopeId === null) {
      sql += ' AND scope_id IS NULL';
    } else {
      sql += ' AND scope_id = ?';
      params.push(input.scopeId);
    }

    if (input.excludeAssignmentId) {
      sql += ' AND id != ?';
      params.push(input.excludeAssignmentId);
    }

    sql += ' LIMIT 1';

    const row = await this.adapter.queryOne<{ id: string }>(sql, params);
    return !!row;
  }

  /**
   * Update an assignment's scope binding or expiration.
   *
   * @param assignmentId - Assignment ID
   * @param input - Assignment updates
   * @param guard - A condition the database checks in the same statement; nothing is updated
   *   (and null is returned) when it no longer holds
   * @returns Updated assignment or null
   */
  async updateAssignment(
    assignmentId: string,
    input: {
      scope_type?: AdminRoleAssignmentScopeType;
      scope_id?: string | null;
      expires_at?: number | null;
    },
    guard?: AdminWriteGuard
  ): Promise<AdminRoleAssignment | null> {
    const updates: string[] = [];
    const values: unknown[] = [];

    if (input.scope_type !== undefined) {
      updates.push('scope_type = ?');
      values.push(input.scope_type);
    }
    if (input.scope_id !== undefined) {
      updates.push('scope_id = ?');
      values.push(input.scope_id);
    }
    if (input.expires_at !== undefined) {
      updates.push('expires_at = ?');
      values.push(input.expires_at);
    }

    if (updates.length === 0) {
      return this.getAssignment(assignmentId);
    }

    const condition = guardClause(guard);
    values.push(this.tenantId, assignmentId, ...condition.params);

    const result = await this.adapter.execute(
      `UPDATE admin_role_assignments SET ${updates.join(', ')} WHERE tenant_id = ? AND id = ?${condition.sql}`,
      values
    );
    if (guard && result.rowsAffected === 0) {
      return null;
    }

    return this.getAssignment(assignmentId);
  }

  /**
   * Get the roles assigned to an Admin user themselves (the assignments that can be edited one by
   * one). What their admin groups give is not among them: see `getEffectiveAssignmentsByUser`.
   *
   * @param adminUserId - Admin user ID
   * @param includeExpired - Include expired assignments (default: false)
   * @returns List of role assignments with role details
   */
  async getAssignmentsByUser(
    adminUserId: string,
    includeExpired: boolean = false
  ): Promise<Array<AdminRoleAssignment & { role: AdminRole }>> {
    return this.readAssignmentsByUser('admin_role_assignments', adminUserId, includeExpired);
  }

  /**
   * Every role an Admin user holds: their own assignments and the ones their admin groups give
   * (`source` says which, and a group's names it). This is what authorization reads.
   */
  async getEffectiveAssignmentsByUser(
    adminUserId: string,
    includeExpired: boolean = false
  ): Promise<Array<AdminEffectiveRoleAssignment & { role: AdminRole }>> {
    return this.readAssignmentsByUser(
      ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS,
      adminUserId,
      includeExpired
    ) as Promise<Array<AdminEffectiveRoleAssignment & { role: AdminRole }>>;
  }

  private async readAssignmentsByUser(
    source: 'admin_role_assignments' | typeof ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS,
    adminUserId: string,
    includeExpired: boolean
  ): Promise<Array<AdminRoleAssignment & { role: AdminRole }>> {
    const now = getCurrentTimestamp();
    const effective = source === ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS;

    let sql = `
      SELECT
        ra.*,
        ${effective ? 'grp.display_name as admin_group_name,' : ''}
        r.tenant_id as role_tenant_id,
        r.name as role_name,
        r.display_name as role_display_name,
        r.description as role_description,
        r.permissions_json,
        r.hierarchy_level,
        r.role_type,
        r.is_system,
        r.inherits_from,
        r.created_at as role_created_at,
        r.updated_at as role_updated_at
      FROM ${source} ra
      JOIN admin_roles r ON ra.admin_role_id = r.id
      ${effective ? 'LEFT JOIN admin_groups grp ON grp.id = ra.admin_group_id' : ''}
      WHERE ra.tenant_id = ? AND ra.admin_user_id = ?
    `;
    const params: unknown[] = [this.tenantId, adminUserId];

    if (!includeExpired) {
      sql += ' AND (ra.expires_at IS NULL OR ra.expires_at > ?)';
      params.push(now);
    }

    sql += ' ORDER BY r.hierarchy_level DESC';

    const rows = await this.adapter.query<Record<string, unknown>>(sql, params);

    return rows.map((row) => {
      let permissions: string[];
      try {
        permissions = JSON.parse(row.permissions_json as string);
      } catch {
        permissions = [];
      }

      return {
        id: row.id as string,
        tenant_id: row.tenant_id as string,
        admin_user_id: row.admin_user_id as string,
        admin_role_id: row.admin_role_id as string,
        scope_type: row.scope_type as AdminRoleAssignmentScopeType,
        scope_id: row.scope_id as string | null,
        expires_at: row.expires_at as number | null,
        assigned_by: row.assigned_by as string | null,
        created_at: row.created_at as number,
        ...(effective
          ? {
              source: row.source as 'direct' | 'group',
              admin_group_id: (row.admin_group_id as string | null) ?? null,
              admin_group_name: (row.admin_group_name as string | null) ?? null,
            }
          : {}),
        role: {
          id: row.admin_role_id as string,
          tenant_id: row.role_tenant_id as string,
          name: row.role_name as string,
          display_name: row.role_display_name as string | null,
          description: row.role_description as string | null,
          permissions,
          hierarchy_level: (row.hierarchy_level as number) ?? 0,
          role_type: row.role_type as AdminRoleType,
          is_system: dbFlag(row.is_system),
          inherits_from: row.inherits_from as string | null,
          created_at: row.role_created_at as number,
          updated_at: row.role_updated_at as number,
        },
      };
    });
  }

  /**
   * Get all Admin users assigned to a role with scope binding details.
   *
   * @param roleId - Role ID
   * @param includeExpired - Include expired assignments
   * @returns List of assignments with admin user summary
   */
  async getAssignmentsByRole(
    roleId: string,
    includeExpired: boolean = false
  ): Promise<AdminRoleAssignmentWithUser[]> {
    const now = getCurrentTimestamp();

    let sql = `
      SELECT
        ra.*,
        au.id as user_id,
        au.email as user_email,
        au.name as user_name,
        au.status as user_status,
        au.is_active as user_is_active
      FROM admin_role_assignments ra
      LEFT JOIN admin_users au
        ON au.tenant_id = ra.tenant_id
       AND au.id = ra.admin_user_id
      WHERE ra.tenant_id = ?
        AND ra.admin_role_id = ?
    `;
    const params: unknown[] = [this.tenantId, roleId];

    if (!includeExpired) {
      sql += ' AND (ra.expires_at IS NULL OR ra.expires_at > ?)';
      params.push(now);
    }

    sql += ' ORDER BY ra.created_at DESC';

    const rows = await this.adapter.query<Record<string, unknown>>(sql, params);
    return rows.map((row) => ({
      ...this.rowToAssignment(row),
      user: row.user_id
        ? {
            id: row.user_id as string,
            email: row.user_email as string,
            name: row.user_name as string | null,
            status: row.user_status as string,
            is_active: dbFlag(row.user_is_active),
          }
        : null,
    }));
  }

  /**
   * Get all permissions for an Admin user (aggregated from all assigned roles)
   *
   * @param adminUserId - Admin user ID
   * @returns Set of permission strings
   */
  async getPermissionsByUser(adminUserId: string): Promise<Set<string>> {
    const assignments = await this.getEffectiveAssignmentsByUser(adminUserId);
    const permissions = new Set<string>();

    for (const assignment of assignments) {
      for (const permission of assignment.role.permissions) {
        permissions.add(permission);
      }
    }

    return permissions;
  }

  /**
   * Get Admin users assigned to a role
   *
   * @param roleId - Role ID
   * @returns List of Admin user IDs
   */
  async getUsersByRole(roleId: string): Promise<string[]> {
    const now = getCurrentTimestamp();
    const rows = await this.adapter.query<{ admin_user_id: string }>(
      `SELECT DISTINCT admin_user_id FROM ${ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS}
       WHERE tenant_id = ? AND admin_role_id = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [this.tenantId, roleId, now]
    );
    return rows.map((row) => row.admin_user_id);
  }

  /**
   * Check if Admin user has a specific role
   *
   * @param adminUserId - Admin user ID
   * @param roleName - Role name to check
   * @returns True if user has the role
   */
  async hasRole(adminUserId: string, roleName: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT ra.id FROM ${ADMIN_EFFECTIVE_ROLE_ASSIGNMENTS} ra
       JOIN admin_roles r ON ra.admin_role_id = r.id
       WHERE ra.tenant_id = ? AND ra.admin_user_id = ? AND r.name = ?
         AND (ra.expires_at IS NULL OR ra.expires_at > ?)
       LIMIT 1`,
      [this.tenantId, adminUserId, roleName, now]
    );
    return row !== null;
  }

  /**
   * Delete all assignments for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @returns Number of deleted assignments
   */
  async deleteAllByUser(adminUserId: string): Promise<number> {
    const result = await this.adapter.execute(
      'DELETE FROM admin_role_assignments WHERE tenant_id = ? AND admin_user_id = ?',
      [this.tenantId, adminUserId]
    );
    return result.rowsAffected;
  }

  /**
   * Delete all assignments for a role
   *
   * @param roleId - Role ID
   * @returns Number of deleted assignments
   */
  async deleteAllByRole(roleId: string): Promise<number> {
    const result = await this.adapter.execute(
      'DELETE FROM admin_role_assignments WHERE tenant_id = ? AND admin_role_id = ?',
      [this.tenantId, roleId]
    );
    return result.rowsAffected;
  }

  /**
   * Convert entity to AdminRoleAssignment type
   */
  private entityToAssignment(entity: AdminRoleAssignmentEntity): AdminRoleAssignment {
    return {
      id: entity.id,
      tenant_id: entity.tenant_id,
      admin_user_id: entity.admin_user_id,
      admin_role_id: entity.admin_role_id,
      scope_type: entity.scope_type,
      scope_id: entity.scope_id,
      expires_at: entity.expires_at,
      assigned_by: entity.assigned_by,
      created_at: entity.created_at,
    };
  }

  private rowToAssignment(row: Record<string, unknown>): AdminRoleAssignment {
    return {
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      admin_user_id: row.admin_user_id as string,
      admin_role_id: row.admin_role_id as string,
      scope_type: row.scope_type as AdminRoleAssignmentScopeType,
      scope_id: row.scope_id as string | null,
      expires_at: row.expires_at as number | null,
      assigned_by: row.assigned_by as string | null,
      created_at: row.created_at as number,
    };
  }
}
