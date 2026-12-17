/**
 * Role Assignment Store Implementation
 *
 * Manages role assignments with scope support (global, org, resource) in D1.
 * Part of RBAC Phase 1 implementation.
 */

import type { IStorageAdapter } from '../interfaces';
import type { ExecuteResult, PreparedStatement } from '../../db/adapter';
import {
  batchForLiveSubjects,
  LIVE_SUBJECT_EXISTS_SQL,
  SubjectRemovedError,
} from '../../services/account-lifecycle/live-subject-guard';

/** A storage adapter that can run one atomic batch on the account's Core database. */
type CoreBatchAdapter = IStorageAdapter & {
  batchCore(statements: PreparedStatement[]): Promise<ExecuteResult[]>;
};

function hasCoreBatch(adapter: IStorageAdapter): adapter is CoreBatchAdapter {
  return typeof (adapter as Partial<CoreBatchAdapter>).batchCore === 'function';
}
import type {
  RoleAssignment,
  RoleAssignmentRow,
  IRoleAssignmentStore,
  ScopeType,
} from '../interfaces';

/**
 * Convert D1 row to RoleAssignment entity
 */
function rowToRoleAssignment(row: RoleAssignmentRow): RoleAssignment {
  return {
    ...row,
    expires_at: row.expires_at ?? undefined,
    assigned_by: row.assigned_by ?? undefined,
    metadata_json: row.metadata_json ?? undefined,
  };
}

/**
 * RoleAssignmentStore implementation (D1-based)
 */
/**
 * Told after an assignment changed (created, updated, deleted) for a subject. Never throws into
 * the write: it queues an optional end-user credential re-evaluation (the daily re-check covers
 * a lost one). Other role writers (admin RBAC, identity mapping, JIT, invitations) do not call
 * it and rely on that re-check.
 */
export type RoleAssignmentChangeHook = (tenantId: string, subjectId: string) => Promise<void>;

export class RoleAssignmentStore implements IRoleAssignmentStore {
  constructor(
    private adapter: IStorageAdapter,
    private onChanged?: RoleAssignmentChangeHook
  ) {}

  async getRoleAssignment(tenantId: string, assignmentId: string): Promise<RoleAssignment | null> {
    const results = await this.adapter.query<RoleAssignmentRow>(
      'SELECT * FROM role_assignments WHERE tenant_id = ? AND id = ?',
      [tenantId, assignmentId]
    );
    return results[0] ? rowToRoleAssignment(results[0]) : null;
  }

  async createRoleAssignment(
    assignment: Omit<RoleAssignment, 'id' | 'created_at' | 'updated_at'>
  ): Promise<RoleAssignment> {
    const id = `ra_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = Math.floor(Date.now() / 1000); // UNIX seconds

    const newAssignment: RoleAssignment = {
      id,
      tenant_id: assignment.tenant_id,
      subject_id: assignment.subject_id,
      role_id: assignment.role_id,
      scope_type: assignment.scope_type,
      scope_target: assignment.scope_target,
      expires_at: assignment.expires_at,
      assigned_by: assignment.assigned_by,
      metadata_json: assignment.metadata_json,
      created_at: now,
      updated_at: now,
    };

    // K3: only for a live subject. The subject's Core row is locked first (S0) in the same
    // batch, so an accepted deletion either committed before (the S0 and the gated insert find
    // no live row) or waits until this batch has committed (and its removal deletes the row).
    // A storage adapter without an atomic batch cannot take that lock: refused (fail closed).
    if (!hasCoreBatch(this.adapter)) throw new Error('role_assignment_store_batch_unavailable');
    const adapter = this.adapter;
    const [inserted] = await batchForLiveSubjects(
      { batch: (statements) => adapter.batchCore(statements) },
      newAssignment.tenant_id,
      [newAssignment.subject_id],
      [
        {
          sql: `INSERT INTO role_assignments (
        id, tenant_id, subject_id, role_id, scope_type, scope_target,
        expires_at, assigned_by, metadata_json, created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, CAST(? AS BIGINT), ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT)
      WHERE ${LIVE_SUBJECT_EXISTS_SQL}`,
          params: [
            newAssignment.id,
            newAssignment.tenant_id,
            newAssignment.subject_id,
            newAssignment.role_id,
            newAssignment.scope_type,
            newAssignment.scope_target,
            newAssignment.expires_at ?? null,
            newAssignment.assigned_by ?? null,
            newAssignment.metadata_json ?? null,
            newAssignment.created_at,
            newAssignment.updated_at,
            newAssignment.tenant_id,
            newAssignment.subject_id,
          ],
        },
      ],
      { requireLive: true }
    );
    if (inserted?.rowsAffected !== 1) throw new SubjectRemovedError();

    await this.onChanged?.(newAssignment.tenant_id, newAssignment.subject_id);
    return newAssignment;
  }

  async updateRoleAssignment(
    tenantId: string,
    assignmentId: string,
    updates: Partial<RoleAssignment>
  ): Promise<RoleAssignment> {
    const existing = await this.getRoleAssignment(tenantId, assignmentId);
    if (!existing) {
      throw new Error(`Role assignment not found: ${assignmentId}`);
    }

    const now = Math.floor(Date.now() / 1000); // UNIX seconds
    const updated: RoleAssignment = {
      ...existing,
      scope_type: updates.scope_type ?? existing.scope_type,
      scope_target: updates.scope_target ?? existing.scope_target,
      expires_at: updates.expires_at ?? existing.expires_at,
      metadata_json: updates.metadata_json ?? existing.metadata_json,
      updated_at: now,
    };

    await this.adapter.execute(
      `UPDATE role_assignments SET
        scope_type = ?, scope_target = ?, expires_at = ?,
        metadata_json = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ?`,
      [
        updated.scope_type,
        updated.scope_target,
        updated.expires_at ?? null,
        updated.metadata_json ?? null,
        updated.updated_at,
        tenantId,
        assignmentId,
      ]
    );

    await this.onChanged?.(tenantId, existing.subject_id);
    return updated;
  }

  async deleteRoleAssignment(tenantId: string, assignmentId: string): Promise<void> {
    // The subject is read only when someone listens (the delete itself does not need it).
    const existing = this.onChanged
      ? await this.getRoleAssignment(tenantId, assignmentId).catch(() => null)
      : null;
    await this.adapter.execute('DELETE FROM role_assignments WHERE tenant_id = ? AND id = ?', [
      tenantId,
      assignmentId,
    ]);
    if (existing) await this.onChanged?.(tenantId, existing.subject_id);
  }

  // ==========================================================================
  // Assignment queries
  // ==========================================================================

  async listAssignmentsBySubject(
    tenantId: string,
    subjectId: string,
    options?: { scopeType?: ScopeType; scopeTarget?: string; includeExpired?: boolean }
  ): Promise<RoleAssignment[]> {
    const now = Math.floor(Date.now() / 1000); // UNIX seconds
    let sql = 'SELECT * FROM role_assignments WHERE tenant_id = ? AND subject_id = ?';
    const params: unknown[] = [tenantId, subjectId];

    if (options?.scopeType) {
      sql += ' AND scope_type = ?';
      params.push(options.scopeType);
    }

    if (options?.scopeTarget !== undefined) {
      sql += ' AND scope_target = ?';
      params.push(options.scopeTarget);
    }

    if (!options?.includeExpired) {
      sql += ' AND (expires_at IS NULL OR expires_at > ?)';
      params.push(now);
    }

    sql += ' ORDER BY created_at ASC';

    const results = await this.adapter.query<RoleAssignmentRow>(sql, params);
    return results.map(rowToRoleAssignment);
  }

  async listAssignmentsByRole(
    tenantId: string,
    roleId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<RoleAssignment[]> {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;

    const results = await this.adapter.query<RoleAssignmentRow>(
      `SELECT * FROM role_assignments WHERE tenant_id = ? AND role_id = ?
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [tenantId, roleId, limit, offset]
    );
    return results.map(rowToRoleAssignment);
  }

  async getEffectiveRoles(
    tenantId: string,
    subjectId: string,
    options?: { scopeType?: ScopeType; scopeTarget?: string }
  ): Promise<string[]> {
    const now = Math.floor(Date.now() / 1000); // UNIX seconds
    let sql = `
      SELECT DISTINCT r.name
      FROM role_assignments ra
      JOIN roles r ON ra.role_id = r.id
      WHERE ra.subject_id = ?
        AND ra.tenant_id = ?
        AND r.tenant_id = ?
        AND (ra.expires_at IS NULL OR ra.expires_at > ?)
    `;
    const params: unknown[] = [subjectId, tenantId, tenantId, now];

    if (options?.scopeType) {
      if (options.scopeType === 'global') {
        // For global scope, only include global assignments
        sql += ' AND ra.scope_type = ?';
        params.push('global');
      } else {
        // For org/resource scope, include both global and specific scope
        sql += ' AND (ra.scope_type = ? OR (ra.scope_type = ? AND ra.scope_target = ?))';
        params.push('global', options.scopeType, options.scopeTarget ?? '');
      }
    }

    sql += ' ORDER BY r.name ASC';

    const results = await this.adapter.query<{ name: string }>(sql, params);
    return results.map((r) => r.name);
  }

  async hasRole(
    tenantId: string,
    subjectId: string,
    roleName: string,
    options?: { scopeType?: ScopeType; scopeTarget?: string }
  ): Promise<boolean> {
    const now = Math.floor(Date.now() / 1000); // UNIX seconds
    let sql = `
      SELECT COUNT(*) as count
      FROM role_assignments ra
      JOIN roles r ON ra.role_id = r.id
      WHERE ra.subject_id = ?
        AND ra.tenant_id = ?
        AND r.tenant_id = ?
        AND r.name = ?
        AND (ra.expires_at IS NULL OR ra.expires_at > ?)
    `;
    const params: unknown[] = [subjectId, tenantId, tenantId, roleName, now];

    if (options?.scopeType) {
      if (options.scopeType === 'global') {
        sql += ' AND ra.scope_type = ?';
        params.push('global');
      } else {
        // Check both global and specific scope
        sql += ' AND (ra.scope_type = ? OR (ra.scope_type = ? AND ra.scope_target = ?))';
        params.push('global', options.scopeType, options.scopeTarget ?? '');
      }
    }

    const results = await this.adapter.query<{ count: number }>(sql, params);
    return (results[0]?.count ?? 0) > 0;
  }
}
