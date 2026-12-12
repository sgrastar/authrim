import type { DatabaseAdapter } from '../../db/adapter';
import {
  TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS,
  TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS,
} from '../../types/settings/tenant-backup';
import { TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS } from './mutation-admission';
import type {
  TenantBackupExportNoticeRequest,
  TenantBackupExportNoticeResponse,
} from './export-notice-contract';

export type {
  TenantBackupExportNoticeRequest,
  TenantBackupExportNoticeResponse,
} from './export-notice-contract';
export { TENANT_BACKUP_EXPORT_NOTICE_PENDING } from './export-notice-contract';

export const TENANT_BACKUP_EXPORT_NOTICE_CLOCK_SLACK_MS = 1_000;
export const TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT = 32;

function invalid(): never {
  throw new Error('invalid_backup_export_notice_request');
}

export function controlExportNoticeBoundaryId(
  environmentId: string,
  tenantId: string,
  operationId: string
): string {
  return `notice:${environmentId}:${tenantId}:${operationId}`;
}

/** Exact request shape; Control calls this before it touches storage. */
export function parseTenantBackupExportNoticeRequest(
  value: unknown
): TenantBackupExportNoticeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const body = value as Record<string, unknown>;
  const arm = body.action === 'arm';
  if (
    (body.action !== 'arm' && body.action !== 'clear') ||
    Object.keys(body).length !== (arm ? 5 : 3) ||
    typeof body.tenantId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(body.tenantId) ||
    typeof body.operationId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(body.operationId) ||
    (arm &&
      (!TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS.includes(body.ttlMs as number) ||
        !TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS.includes(body.maxWaitMs as number)))
  )
    invalid();
  return arm
    ? {
        action: 'arm',
        tenantId: body.tenantId,
        operationId: body.operationId,
        ttlMs: body.ttlMs as number,
        maxWaitMs: body.maxWaitMs as number,
      }
    : {
        action: 'clear',
        tenantId: body.tenantId,
        operationId: body.operationId,
      };
}

function validate(now: number, ...ids: string[]): void {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > Number.MAX_SAFE_INTEGER - 3_600_000 ||
    ids.some((id) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(id))
  )
    throw new Error('backup_export_notice_input');
}

/** Internal Control storage primitive. Callers authenticate the caller and hash the tenant. */
export class TenantBackupExportNotices {
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'queryOne' | 'execute'>,
    private readonly environmentId: string,
    /** Strict SAML DR admission never treats a permit's age as proof that its writer stopped. */
    private readonly strictIncompletePermits = false
  ) {
    validate(0, environmentId);
  }

  async arm(input: {
    tenantId: string;
    operationId: string;
    now: number;
    ttlMs: number;
    maxWaitMs: number;
  }): Promise<boolean> {
    validate(input.now, input.tenantId, input.operationId);
    if (
      !TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS.includes(input.ttlMs) ||
      !TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS.includes(input.maxWaitMs)
    )
      throw new Error('backup_export_notice_input');
    const lifeMs = input.maxWaitMs + input.ttlMs;
    const noticeBoundaryId = controlExportNoticeBoundaryId(
      this.environmentId,
      input.tenantId,
      input.operationId
    );
    const notice = await this.database.queryOne<{ created_at: number; armed_at: number }>(
      `INSERT INTO control_backup_boundaries (
         boundary_id, environment_id, tenant_id, boundary_kind, state,
         boundary_clock, operation_id, armed_at, expires_at, renewed_at, created_at, updated_at
       )
       VALUES (?, ?, ?, 'export_notice', 'active', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(boundary_id) DO UPDATE SET
         armed_at = CASE
           WHEN excluded.armed_at >= control_backup_boundaries.created_at + ?
             THEN control_backup_boundaries.armed_at
           WHEN control_backup_boundaries.expires_at <= excluded.armed_at
             THEN excluded.armed_at
           ELSE control_backup_boundaries.armed_at
         END,
         expires_at = CASE
           WHEN excluded.armed_at >= control_backup_boundaries.created_at + ?
             THEN control_backup_boundaries.expires_at
           ELSE CASE
             WHEN (
               CASE
                 WHEN control_backup_boundaries.expires_at >= excluded.expires_at
                   THEN control_backup_boundaries.expires_at
                 ELSE excluded.expires_at
               END
             ) <= control_backup_boundaries.created_at + ?
               THEN (
                 CASE
                   WHEN control_backup_boundaries.expires_at >= excluded.expires_at
                     THEN control_backup_boundaries.expires_at
                   ELSE excluded.expires_at
                 END
               )
             ELSE control_backup_boundaries.created_at + ?
           END
         END,
         renewed_at = CASE
           WHEN control_backup_boundaries.renewed_at >= excluded.renewed_at
             THEN control_backup_boundaries.renewed_at
           ELSE excluded.renewed_at
         END,
         updated_at = excluded.updated_at
       WHERE control_backup_boundaries.boundary_kind = 'export_notice'
         AND control_backup_boundaries.environment_id = excluded.environment_id
         AND control_backup_boundaries.tenant_id = excluded.tenant_id
         AND control_backup_boundaries.operation_id = excluded.operation_id
       RETURNING created_at, armed_at`,
      [
        noticeBoundaryId,
        this.environmentId,
        input.tenantId,
        input.now,
        input.operationId,
        input.now,
        input.now + input.ttlMs,
        input.now,
        input.now,
        input.now,
        lifeMs,
        lifeMs,
        lifeMs,
        lifeMs,
      ]
    );
    await this.sweep(input.now);
    if (!notice) throw new Error('backup_export_notice_unavailable');
    if (input.now - Number(notice.created_at) >= input.maxWaitMs) return true;
    const pending = await this.database.queryOne<{ pending: number }>(
      `SELECT 1 AS pending
         FROM control_backup_boundaries
        WHERE boundary_kind = 'mutation_permit'
          AND (
            (environment_id = ? AND (tenant_id = ? OR scope = 'environment'))
            OR (? != 'legacy' AND environment_id = 'legacy')
          )
          AND completed_at IS NULL
          AND created_at <= ?
          ${this.strictIncompletePermits ? '' : 'AND created_at > ?'}
        LIMIT 1`,
      [
        this.environmentId,
        input.tenantId,
        this.environmentId,
        Number(notice.armed_at) + TENANT_BACKUP_EXPORT_NOTICE_CLOCK_SLACK_MS,
        ...(this.strictIncompletePermits
          ? []
          : [input.now - TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS]),
      ]
    );
    return !pending;
  }

  /** Remove the operation's notice (absence is fine), and sweep rows nobody armed for a day. */
  async clear(input: { tenantId: string; operationId: string; now: number }): Promise<void> {
    validate(input.now, input.tenantId, input.operationId);
    const noticeBoundaryId = controlExportNoticeBoundaryId(
      this.environmentId,
      input.tenantId,
      input.operationId
    );
    await this.database.execute(
      `DELETE FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'export_notice'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?`,
      [noticeBoundaryId, this.environmentId, input.tenantId, input.operationId]
    );
    await this.sweep(input.now);
  }

  /** Bounded: a few rows per call, oldest first. Portable primary-key delete (no rowid). */
  private async sweep(now: number): Promise<void> {
    await this.database.execute(
      `DELETE FROM control_backup_boundaries
        WHERE boundary_kind = 'export_notice'
          AND boundary_id IN (
            SELECT boundary_id
              FROM control_backup_boundaries
             WHERE boundary_kind = 'export_notice'
               AND environment_id = ?
               AND renewed_at <= ?
               AND expires_at <= ?
             ORDER BY renewed_at, boundary_id
             LIMIT ?
          )`,
      [
        this.environmentId,
        now - TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS,
        now,
        TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT,
      ]
    );
  }
}

/** Control binding surface used by the export; absent on a Control that predates notices. */
export interface TenantBackupExportNoticeBinding {
  tenantBackupExportNotice?(
    request: TenantBackupExportNoticeRequest
  ): Promise<TenantBackupExportNoticeResponse>;
}

export function createTenantBackupExportNoticeClient(
  binding: TenantBackupExportNoticeBinding | undefined,
  scope: { tenantId: string; operationId: string }
): { arm(ttlMs: number, maxWaitMs: number): Promise<boolean>; clear(): Promise<void> } | null {
  if (!binding || typeof binding.tenantBackupExportNotice !== 'function') return null;
  const pinned = { tenantId: scope.tenantId, operationId: scope.operationId };
  const call = (request: TenantBackupExportNoticeRequest) => {
    if (!binding.tenantBackupExportNotice) throw new Error('backup_export_notice_rpc_invalid');
    return binding.tenantBackupExportNotice(request);
  };
  return {
    async arm(ttlMs, maxWaitMs) {
      const result = await call({ action: 'arm', ...pinned, ttlMs, maxWaitMs });
      if (!result || typeof result.ready !== 'boolean')
        throw new Error('backup_export_notice_rpc_invalid');
      return result.ready;
    },
    async clear() {
      await call({ action: 'clear', ...pinned });
    },
  };
}
