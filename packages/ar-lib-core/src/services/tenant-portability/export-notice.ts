import type { DatabaseAdapter } from '../../db/adapter';
import {
  TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS,
  TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS,
} from '../../types/settings/tenant-backup';
import { TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS } from './mutation-admission';

/**
 * Backup export notice. Before an export admits its snapshot boundary it writes a notice for the
 * tenant; Control then refuses background permits (cron work) for the tenant, and background
 * environment-scope permits while any notice exists, so the permits background work keeps open
 * almost all the time drain before the boundary. Permits of user requests never look at notices.
 */

/** The export step's "not yet": background permits opened before the notice are still open. */
export const TENANT_BACKUP_EXPORT_NOTICE_PENDING = 'backup_export_notice_pending';

/**
 * Permits are stamped with the clock of the Control invocation that admitted them. One opened by
 * another invocation just before the notice may carry a slightly later time; count it too.
 */
export const TENANT_BACKUP_EXPORT_NOTICE_CLOCK_SLACK_MS = 1_000;

/**
 * How long a notice row is kept after its operation last armed it. The row holds the fixed origin
 * of the notice's life, so it must outlive every pause between two arms of an operation that is
 * still trying: the scheduler retries a waiting export within a minute (operation-store's
 * `MIN(60000, ...)` back-off), and the export and the background work it pauses run in the
 * same management cron, so an export that has not armed for a day pauses nothing either.
 */
export const TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Rows one arm or clear removes at most, so the sweep stays a bounded part of the call. */
export const TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT = 32;

export type TenantBackupExportNoticeRequest =
  | {
      action: 'arm';
      tenantId: string;
      operationId: string;
      /** How long the notice lasts unless the export renews it. */
      ttlMs: number;
      /** How long the export waits, from its first notice, for background permits to finish. */
      maxWaitMs: number;
    }
  | { action: 'clear'; tenantId: string; operationId: string };

/** `ready`: the export may admit its boundary now. A cleared notice answers `ready: true`. */
export interface TenantBackupExportNoticeResponse {
  ready: boolean;
}

function invalid(): never {
  throw new Error('invalid_backup_export_notice_request');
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

  /**
   * Write or renew the notice, then report whether the export may admit its boundary: no permit
   * opened up to the start of the unbroken notice is still open, or `maxWaitMs` has passed since
   * the operation's first notice (it then admits as it would without a notice).
   *
   * The first notice of the operation (`created_at`) is a fixed origin. The wait is measured from
   * it, and the notice is never renewed past it plus `maxWaitMs + ttlMs`: an export whose boundary
   * keeps failing cannot hold background work back for longer, and background work resumes.
   * Every arm records `renewed_at`, also past that life, so the row (and with it the origin)
   * stays while the operation keeps trying; rows nobody armed for a day are swept here.
   */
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
    // A notice that expired in between starts a new unbroken notice: background permits may have
    // opened while it was gone, so the drain (not the wait) is measured from the renewal. Once the
    // notice's life is over only `renewed_at` moves.
    const notice = await this.database.queryOne<{ created_at: number; armed_at: number }>(
      `INSERT INTO tenant_backup_export_notices(environment_id,tenant_id,operation_id,created_at,armed_at,expires_at,renewed_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(environment_id,tenant_id,operation_id) DO UPDATE SET
         armed_at=CASE WHEN excluded.armed_at>=tenant_backup_export_notices.created_at+?
             THEN tenant_backup_export_notices.armed_at
           WHEN tenant_backup_export_notices.expires_at<=excluded.armed_at
             THEN excluded.armed_at ELSE tenant_backup_export_notices.armed_at END,
         expires_at=CASE WHEN excluded.armed_at>=tenant_backup_export_notices.created_at+?
             THEN tenant_backup_export_notices.expires_at
           ELSE MIN(MAX(tenant_backup_export_notices.expires_at,excluded.expires_at),
             tenant_backup_export_notices.created_at+?) END,
         renewed_at=MAX(tenant_backup_export_notices.renewed_at,excluded.renewed_at)
       RETURNING created_at,armed_at`,
      [
        this.environmentId,
        input.tenantId,
        input.operationId,
        input.now,
        input.now,
        input.now + input.ttlMs,
        input.now,
        lifeMs,
        lifeMs,
        lifeMs,
      ]
    );
    await this.sweep(input.now);
    if (!notice) throw new Error('backup_export_notice_unavailable');
    if (input.now - Number(notice.created_at) >= input.maxWaitMs) return true;
    // The same permits the boundary hold waits for, limited to those opened before the notice:
    // later background permits are refused, so what opened later belongs to user requests.
    const pending = await this.database.queryOne<{ pending: number }>(
      `SELECT 1 AS pending FROM tenant_backup_mutation_permits
       WHERE ((environment_id=? AND (tenant_id=? OR scope='environment'))
         OR (?!='legacy' AND environment_id='legacy'))
       AND completed_at IS NULL AND created_at<=?
       ${this.strictIncompletePermits ? '' : 'AND created_at>?'}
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
    await this.database.execute(
      `DELETE FROM tenant_backup_export_notices WHERE environment_id=? AND tenant_id=? AND operation_id=?`,
      [this.environmentId, input.tenantId, input.operationId]
    );
    await this.sweep(input.now);
  }

  /** Bounded: a few rows per call, oldest first. Only expired rows, so no notice is cut short. */
  private async sweep(now: number): Promise<void> {
    await this.database.execute(
      `DELETE FROM tenant_backup_export_notices WHERE rowid IN (
         SELECT rowid FROM tenant_backup_export_notices
         WHERE environment_id=? AND renewed_at<=? AND expires_at<=?
         ORDER BY renewed_at LIMIT ?)`,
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

/**
 * Pinned to one export operation. Null when the Control binding has no notice RPC: the export
 * then admits its boundary as it did before notices existed.
 */
export function createTenantBackupExportNoticeClient(
  binding: TenantBackupExportNoticeBinding | undefined,
  scope: { tenantId: string; operationId: string }
): { arm(ttlMs: number, maxWaitMs: number): Promise<boolean>; clear(): Promise<void> } | null {
  if (!binding || typeof binding.tenantBackupExportNotice !== 'function') return null;
  const pinned = { tenantId: scope.tenantId, operationId: scope.operationId };
  // Call through the binding each time: a service-binding stub resolves methods by name.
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
