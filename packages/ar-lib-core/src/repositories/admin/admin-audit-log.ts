/**
 * Admin Audit Log Repository
 *
 * Repository for Admin audit log data stored in DB_ADMIN.
 * Provides complete audit trail for Admin operations.
 */

import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg/schema';
import type { LogIcebergRuntimeEnv } from '../../services/log-iceberg-runtime';
import {
  emitLogIcebergRow,
  prepareLogIcebergRowWrite,
  type LogIcebergRowWrite,
} from '../../services/log-iceberg-emitter';
import { resolveLogIcebergConfig } from '../../services/log-iceberg-config';
import {
  adminAuditReceiptStatement,
  confirmAdminAuditReceipt,
} from '../../services/admin-audit-receipts';
import { logIcebergDetailReference } from '../../services/log-iceberg-row-codec';
import { adminAuditDefaultViewConditions } from '../../services/account-lifecycle/audit-visibility';
import { requireTenantId } from '../tenant';
import {
  BaseRepository,
  type BaseEntity,
  type PaginationOptions,
  type PaginationResult,
  generateId,
  getCurrentTimestamp,
} from '../base';
import type {
  AdminAuditLogEntry,
  AdminAuditLogCreateInput,
  AdminAuditLogSeverity,
  AdminAuditLogResult,
} from '../../types/admin-user';

/**
 * Admin audit log entity (extends BaseEntity for repository compatibility)
 */
interface AdminAuditLogEntity extends BaseEntity {
  tenant_id: string;
  event_kind?: 'audit';
  admin_user_id: string | null;
  admin_email: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  result: AdminAuditLogResult;
  error_code: string | null;
  error_message: string | null;
  severity: AdminAuditLogSeverity;
  ip_address: string | null;
  user_agent: string | null;
  request_id: string | null;
  session_id: string | null;
  before_json: string | null;
  after_json: string | null;
  metadata_json: string | null;
  detail_object_catalog_id: string | null;
  detail_artifact_id?: string | null;
}

export interface AdminAuditLogEntryWithDetailReference {
  entry: AdminAuditLogEntry;
  detailObjectCatalogId: string | null;
  detailArtifactId: string | null;
}

/**
 * Admin audit log filter options
 */
export interface AdminAuditLogFilterOptions {
  tenant_id?: string;
  admin_user_id?: string;
  /** One value, or several (any of them). */
  action?: string | readonly string[];
  action_prefix?: string;
  resource_type?: string;
  resource_id?: string;
  result?: AdminAuditLogResult | readonly AdminAuditLogResult[];
  severity?: AdminAuditLogSeverity | readonly AdminAuditLogSeverity[];
  ip_address?: string;
  from_timestamp?: number;
  to_timestamp?: number;
  /**
   * Also the account lifecycle protocol's own records (intents, a deletion's finalize), which a
   * view leaves out by default (audit-visibility.ts). For investigations.
   */
  include_internal?: boolean;
}

/**
 * Admin Audit Log Repository
 */
export class AdminAuditLogRepository extends BaseRepository<AdminAuditLogEntity> {
  constructor(
    adapter: DatabaseAdapter,
    private readonly logEnv?: LogIcebergRuntimeEnv
  ) {
    super(adapter, {
      tableName: 'admin_audit_log',
      primaryKey: 'id',
      softDelete: false, // Audit logs are never soft deleted
      allowedFields: [
        'tenant_id',
        'event_kind',
        'admin_user_id',
        'admin_email',
        'action',
        'resource_type',
        'resource_id',
        'result',
        'error_code',
        'error_message',
        'severity',
        'ip_address',
        'user_agent',
        'request_id',
        'session_id',
        'before_json',
        'after_json',
        'metadata_json',
        'detail_object_catalog_id',
      ],
    });
  }

  /**
   * Create a new audit log entry
   *
   * @param input - Audit log creation input
   * @returns Created audit log entry
   */
  async createAuditLog(input: AdminAuditLogCreateInput): Promise<AdminAuditLogEntry> {
    if (!this.logEnv) throw new Error('log_iceberg_admin_writer_configuration_required');
    const { entry, write } = this.auditLogWrite(input);
    const written = await emitLogIcebergRow(this.logEnv, write);
    if (entry.before_json !== null || entry.after_json !== null || entry.metadata_json !== null)
      entry.detail_object_catalog_id = await logIcebergDetailReference({
        tenantKey: written.tenant_key,
        sourceDataset: written.source_dataset,
        eventId: written.event_id,
      });

    return this.entityToAuditLog(entry);
  }

  /**
   * The same record as createAuditLog, prepared for the caller's own atomic batch instead of
   * written: the audit receipt, then the encrypted record's statements (guarded on that receipt).
   * Each statement must write exactly one row (`expectedRowsAffected: 1`), so a restore hold,
   * erasure or guard that would skip the record fails the whole batch rather than committing the
   * caller's change without it. Scheduled log store mode only: no Control call, no service binding.
   * `confirm` reads the receipt back after the batch committed.
   */
  async prepareAuditLog(input: AdminAuditLogCreateInput): Promise<{
    id: string;
    statements: PreparedStatement[];
    confirm: () => Promise<void>;
  }> {
    if (!this.logEnv) throw new Error('log_iceberg_admin_writer_configuration_required');
    if (this.logEnv.LOG_ARCHIVE_WRITER) throw new Error('admin_audit_prepare_writer_unsupported');
    // D1 compares rowsAffected only after its batch has committed: the check would report the
    // failure without undoing the caller's change. PostgreSQL checks inside the transaction.
    if (this.adapter.getType() !== 'postgres')
      throw new Error('admin_audit_prepare_engine_unsupported');
    if (resolveLogIcebergConfig(this.logEnv).mode !== 'scheduled')
      throw new Error('admin_audit_prepare_requires_scheduled_log_store');
    const { entry, write } = this.auditLogWrite(input);
    const tenantId = entry.tenant_id;
    const prepared = await prepareLogIcebergRowWrite(
      this.logEnv,
      this.adapter,
      write,
      (record) => ({
        where:
          "EXISTS(SELECT 1 FROM admin_audit_log WHERE id=? AND tenant_id=? AND event_kind='receipt' AND receipt_hmac=?)",
        params: [record.event_id, tenantId, record.payload_hmac],
      }),
      { requireRecordWritten: true }
    );
    const adapter = this.adapter;
    return {
      id: entry.id,
      statements: [
        { ...adminAuditReceiptStatement(prepared.record, tenantId), expectedRowsAffected: 1 },
        ...prepared.statements,
      ],
      confirm: () => confirmAdminAuditReceipt(adapter, prepared.record, tenantId),
    };
  }

  /**
   * One audit record committed on its own, with its receipt row (the index a reconciler reads by
   * ID), confirmed before this returns; any failure throws (fail closed). PostgreSQL: one batch
   * (prepareAuditLog). An engine that checks row counts only after its batch commits (D1): the
   * record through the log store first, then its receipt, read back. A receipt without a record
   * cannot happen; a record without its receipt (the receipt insert failed) is reported as a
   * failure, so the caller never acts on it.
   */
  async commitAuditLogWithReceipt(input: AdminAuditLogCreateInput): Promise<string> {
    return (await this.commitAuditLogWithReceiptReporting(input)).id;
  }

  /**
   * commitAuditLogWithReceipt, telling how the record under the ID came to be there: `written`
   * (this input's content, refused otherwise: PostgreSQL's batch and the log store both reject
   * other content under an ID they hold) or `existing` (a record an earlier commit under the same
   * ID left before its receipt was kept and its receipt recovered: its content is not known to be
   * this input's).
   */
  async commitAuditLogWithReceiptReporting(
    input: AdminAuditLogCreateInput
  ): Promise<{ id: string; stored: 'written' | 'existing' }> {
    if (this.adapter.getType() === 'postgres') {
      const prepared = await this.prepareAuditLog(input);
      await this.adapter.batch([...prepared.statements]);
      await prepared.confirm();
      return { id: prepared.id, stored: 'written' };
    }
    if (!this.logEnv) throw new Error('log_iceberg_admin_writer_configuration_required');
    const { entry, write } = this.auditLogWrite(input);
    // A record stored by an earlier attempt that failed before its receipt: the receipt is
    // recovered from that record (its own HMAC and time), never written again with new content
    // (which the log store would refuse as a collision under the same ID).
    if (input.id !== undefined && (await this.recoverReceipt(entry.id, entry.tenant_id)))
      return { id: entry.id, stored: 'existing' };
    const record = await emitLogIcebergRow(this.logEnv, write);
    const receipt = adminAuditReceiptStatement(record, entry.tenant_id);
    await this.adapter.execute(receipt.sql, receipt.params);
    await confirmAdminAuditReceipt(this.adapter, record, entry.tenant_id);
    return { id: entry.id, stored: 'written' };
  }

  /**
   * Writes the missing receipt of an admin audit record the log store already holds (D1,
   * scheduled log store in this database). True when the record exists and its receipt now does.
   */
  private async recoverReceipt(id: string, tenantId: string): Promise<boolean> {
    const stored = await this.adapter.queryOne<{ payload_hmac: string; event_at: number | string }>(
      `SELECT payload_hmac, event_at FROM log_iceberg_records
        WHERE record_kind = 'record' AND tenant_id = ? AND source_dataset = 'admin.admin_audit_log'
          AND event_id = ?
        LIMIT 1`,
      [tenantId, id],
      { consistencyClass: 'primary_required' }
    );
    if (!stored) return false;
    const record = {
      event_id: id,
      source_dataset: 'admin.admin_audit_log',
      payload_hmac: stored.payload_hmac,
      event_at: Number(stored.event_at),
    } as LogArchiveRecord;
    const receipt = adminAuditReceiptStatement(record, tenantId);
    await this.adapter.execute(receipt.sql, receipt.params);
    await confirmAdminAuditReceipt(this.adapter, record, tenantId);
    return true;
  }

  /** The admin audit row and its log store write, exactly as stored. */
  private auditLogWrite(input: AdminAuditLogCreateInput): {
    entry: AdminAuditLogEntity;
    write: LogIcebergRowWrite;
  } {
    const id = input.id ?? generateId();
    const now = input.created_at ?? getCurrentTimestamp();
    if (input.detail_object_catalog_id)
      throw new Error('log_iceberg_external_detail_not_supported');

    const entry: AdminAuditLogEntity = {
      id,
      tenant_id: requireTenantId(input.tenant_id, 'Repository create'),
      admin_user_id: input.admin_user_id ?? null,
      admin_email: input.admin_email ?? null,
      action: input.action,
      resource_type: input.resource_type ?? null,
      resource_id: input.resource_id ?? null,
      result: input.result,
      error_code: input.error_code ?? null,
      error_message: input.error_message ?? null,
      severity: input.severity ?? 'info',
      ip_address: input.ip_address ?? null,
      user_agent: input.user_agent ?? null,
      request_id: input.request_id ?? null,
      session_id: input.session_id ?? null,
      before_json: input.before ? JSON.stringify(input.before) : null,
      after_json: input.after ? JSON.stringify(input.after) : null,
      metadata_json: input.metadata ? JSON.stringify(input.metadata) : null,
      detail_object_catalog_id: input.detail_object_catalog_id ?? null,
      created_at: now,
      updated_at: now,
    };

    const { updated_at: _updated, ...row } = entry;
    return {
      entry,
      write: {
        tenantId: entry.tenant_id,
        sourceDataset: 'admin.admin_audit_log',
        logType: 'admin_audit',
        row,
        eventAt: now,
        expiresAt: null,
        adminInlineMetadata: input.inline_metadata,
        overview: {
          action: entry.action,
          result: entry.result,
          severity: entry.severity,
          reason_code: entry.error_code,
          request_id: entry.request_id,
          subject_id: entry.admin_user_id,
          resource_id: entry.resource_id,
        },
      },
    };
  }

  /**
   * Get audit log entry by ID
   *
   * @param id - Audit log ID
   * @returns Audit log entry or null
   */
  async getAuditLog(id: string): Promise<AdminAuditLogEntry | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      'SELECT * FROM admin_audit_log WHERE id = ?',
      [id]
    );
    return row ? this.rowToAuditLog(row) : null;
  }

  async getAuditLogWithDetailReference(
    id: string
  ): Promise<AdminAuditLogEntryWithDetailReference | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM admin_audit_log WHERE id = ?`,
      [id]
    );
    if (!row) {
      return null;
    }
    return {
      entry: this.rowToAuditLog(row),
      detailObjectCatalogId:
        typeof row.detail_object_catalog_id === 'string' ? row.detail_object_catalog_id : null,
      detailArtifactId: null,
    };
  }

  /**
   * Search audit logs with filters
   *
   * @param filters - Filter options
   * @param options - Pagination options. `includeTotal: false` skips the COUNT query and returns
   *   total/totalPages 0 with hasNext false, for callers that page by cursor and never show a
   *   total (counting an archive read means reading its whole window).
   * @returns Paginated audit log entries
   */
  async searchAuditLogs(
    filters: AdminAuditLogFilterOptions,
    options?: PaginationOptions & { includeTotal?: boolean }
  ): Promise<PaginationResult<AdminAuditLogEntry>> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.tenant_id) {
      conditions.push('tenant_id = ?');
      params.push(filters.tenant_id);
    }
    if (filters.admin_user_id) {
      conditions.push('admin_user_id = ?');
      params.push(filters.admin_user_id);
    }
    const anyOf = (column: string, value: string | readonly string[] | undefined) => {
      const values = typeof value === 'string' ? [value] : [...(value ?? [])];
      if (values.length === 0 || (values.length === 1 && !values[0])) return;
      conditions.push(
        values.length === 1 ? `${column} = ?` : `${column} IN (${values.map(() => '?').join(', ')})`
      );
      params.push(...values);
    };
    anyOf('action', filters.action);
    if (filters.action_prefix) {
      conditions.push('action LIKE ?');
      params.push(`${filters.action_prefix}%`);
    }
    if (filters.resource_type) {
      conditions.push('resource_type = ?');
      params.push(filters.resource_type);
    }
    if (filters.resource_id) {
      conditions.push('resource_id = ?');
      params.push(filters.resource_id);
    }
    anyOf('result', filters.result);
    anyOf('severity', filters.severity);
    if (filters.ip_address) {
      conditions.push('ip_address = ?');
      params.push(filters.ip_address);
    }
    if (filters.from_timestamp) {
      conditions.push('created_at >= ?');
      params.push(filters.from_timestamp);
    }
    if (filters.to_timestamp) {
      conditions.push('created_at <= ?');
      params.push(filters.to_timestamp);
    }
    // In the WHERE of both the count and the page, so a total always counts the rows shown.
    if (!filters.include_internal) {
      const hidden = adminAuditDefaultViewConditions();
      conditions.push(...hidden.conditions);
      params.push(...hidden.params);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Pagination
    const page = Math.max(1, options?.page ?? 1);
    const limit = Math.min(100, Math.max(1, options?.limit ?? 20));
    const offset = (page - 1) * limit;

    // Count query
    const includeTotal = options?.includeTotal !== false;
    let total = 0;
    if (includeTotal) {
      const countSql = `SELECT COUNT(*) as count FROM admin_audit_log ${whereClause}`;
      const countResult = await this.adapter.queryOne<{ count: number }>(countSql, params);
      total = countResult?.count ?? 0;
    }

    // Data query (always order by created_at DESC for audit logs)
    const qualifiedWhereClause = whereClause
      ? `WHERE ${conditions.map((condition) => `aal.${condition}`).join(' AND ')}`
      : '';

    const dataSql = `
      SELECT aal.* FROM admin_audit_log aal
      ${qualifiedWhereClause}
      ORDER BY aal.created_at DESC
      LIMIT ? OFFSET ?
    `;
    const rows = await this.adapter.query<Record<string, unknown>>(dataSql, [
      ...params,
      limit,
      offset,
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      items: rows.map((row) => this.rowToAuditLog(row)),
      total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  /**
   * Get audit logs for a specific resource
   *
   * @param resourceType - Resource type
   * @param resourceId - Resource ID
   * @param limit - Maximum results
   * @returns List of audit log entries
   */
  async getAuditLogsByResource(
    resourceType: string,
    resourceId: string,
    limit: number = 50
  ): Promise<AdminAuditLogEntry[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_audit_log
       WHERE resource_type = ? AND resource_id = ?
       ORDER BY created_at DESC LIMIT ?`,
      [resourceType, resourceId, limit]
    );
    return rows.map((row) => this.rowToAuditLog(row));
  }

  /**
   * Get recent audit logs for an Admin user
   *
   * @param adminUserId - Admin user ID
   * @param limit - Maximum results
   * @returns List of audit log entries
   */
  async getRecentByUser(adminUserId: string, limit: number = 50): Promise<AdminAuditLogEntry[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_audit_log
       WHERE admin_user_id = ?
       ORDER BY created_at DESC LIMIT ?`,
      [adminUserId, limit]
    );
    return rows.map((row) => this.rowToAuditLog(row));
  }

  /**
   * Get failed actions (for security monitoring)
   *
   * @param tenantId - Tenant ID
   * @param since - Timestamp to start from
   * @param limit - Maximum results
   * @returns List of failed audit log entries
   */
  async getFailedActions(
    tenantId: string,
    since: number,
    limit: number = 100
  ): Promise<AdminAuditLogEntry[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_audit_log
       WHERE tenant_id = ? AND result = 'failure' AND created_at >= ?
       ORDER BY created_at DESC LIMIT ?`,
      [tenantId, since, limit]
    );
    return rows.map((row) => this.rowToAuditLog(row));
  }

  /**
   * Get high severity entries (for alerts)
   *
   * @param tenantId - Tenant ID
   * @param since - Timestamp to start from
   * @param severities - List of severities to include
   * @param limit - Maximum results
   * @returns List of audit log entries
   */
  async getHighSeverity(
    tenantId: string,
    since: number,
    severities: AdminAuditLogSeverity[] = ['error', 'critical'],
    limit: number = 100
  ): Promise<AdminAuditLogEntry[]> {
    const placeholders = severities.map(() => '?').join(', ');
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_audit_log
       WHERE tenant_id = ? AND severity IN (${placeholders}) AND created_at >= ?
       ORDER BY created_at DESC LIMIT ?`,
      [tenantId, ...severities, since, limit]
    );
    return rows.map((row) => this.rowToAuditLog(row));
  }

  /**
   * Get action counts by type (for analytics)
   *
   * @param tenantId - Tenant ID
   * @param since - Timestamp to start from
   * @returns Map of action to count
   */
  async getActionCounts(tenantId: string, since: number): Promise<Map<string, number>> {
    const rows = await this.adapter.query<{ action: string; count: number }>(
      `SELECT action, COUNT(*) as count FROM admin_audit_log
       WHERE tenant_id = ? AND created_at >= ?
       GROUP BY action ORDER BY count DESC`,
      [tenantId, since]
    );

    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.action, row.count);
    }
    return counts;
  }

  /**
   * Map database row to AdminAuditLogEntry
   */
  private rowToAuditLog(row: Record<string, unknown>): AdminAuditLogEntry {
    let before: Record<string, unknown> | null = null;
    let after: Record<string, unknown> | null = null;
    let metadata: Record<string, unknown> | null = null;

    if (row.before_json) {
      try {
        before = JSON.parse(row.before_json as string);
      } catch {
        before = null;
      }
    }
    if (row.after_json) {
      try {
        after = JSON.parse(row.after_json as string);
      } catch {
        after = null;
      }
    }
    if (row.metadata_json) {
      try {
        metadata = JSON.parse(row.metadata_json as string);
      } catch {
        metadata = null;
      }
    }

    return {
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      admin_user_id: row.admin_user_id as string | null,
      admin_email: row.admin_email as string | null,
      action: row.action as string,
      resource_type: row.resource_type as string | null,
      resource_id: row.resource_id as string | null,
      result: row.result as AdminAuditLogResult,
      error_code: row.error_code as string | null,
      error_message: row.error_message as string | null,
      severity: row.severity as AdminAuditLogSeverity,
      ip_address: row.ip_address as string | null,
      user_agent: row.user_agent as string | null,
      request_id: row.request_id as string | null,
      session_id: row.session_id as string | null,
      before,
      after,
      metadata,
      has_detail: !!row.detail_object_catalog_id,
      detail_artifact_id:
        typeof row.detail_artifact_id === 'string' ? row.detail_artifact_id : null,
      created_at: row.created_at as number,
    };
  }

  /**
   * Convert entity to AdminAuditLogEntry type
   */
  private entityToAuditLog(entity: AdminAuditLogEntity): AdminAuditLogEntry {
    let before: Record<string, unknown> | null = null;
    let after: Record<string, unknown> | null = null;
    let metadata: Record<string, unknown> | null = null;

    if (entity.before_json) {
      try {
        before = JSON.parse(entity.before_json);
      } catch {
        before = null;
      }
    }
    if (entity.after_json) {
      try {
        after = JSON.parse(entity.after_json);
      } catch {
        after = null;
      }
    }
    if (entity.metadata_json) {
      try {
        metadata = JSON.parse(entity.metadata_json);
      } catch {
        metadata = null;
      }
    }

    return {
      id: entity.id,
      tenant_id: entity.tenant_id,
      admin_user_id: entity.admin_user_id,
      admin_email: entity.admin_email,
      action: entity.action,
      resource_type: entity.resource_type,
      resource_id: entity.resource_id,
      result: entity.result,
      error_code: entity.error_code,
      error_message: entity.error_message,
      severity: entity.severity,
      ip_address: entity.ip_address,
      user_agent: entity.user_agent,
      request_id: entity.request_id,
      session_id: entity.session_id,
      before,
      after,
      metadata,
      has_detail: !!entity.detail_object_catalog_id,
      detail_artifact_id: entity.detail_artifact_id ?? null,
      created_at: entity.created_at,
    };
  }
}
