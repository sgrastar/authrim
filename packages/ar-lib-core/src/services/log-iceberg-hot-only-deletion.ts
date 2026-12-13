/**
 * Deletion duties of the hot-only log store (`AUTHRIM_LOG_ARCHIVE_HOT_ONLY`).
 *
 * Hot-only keeps its encrypted records in the Admin database and nowhere else: no export, no
 * Catalog, no retry objects. Everything the remote archive deletes in its table is therefore a
 * database row here, and these duties delete it without any remote step:
 *
 * - expiry: a record whose `expires_at` has passed (by the database clock) is deleted. A record
 *   with no expiry (`expires_at` NULL, the admin audit log) is kept; no retention is invented.
 * - tenant purge: a deleted tenant's records are deleted, driven by one request row per tenant.
 *
 * Both write what the remote archive's local step writes (log-iceberg-retention.ts
 * `localExpired`): the record row is deleted and its event receipt turns `erased` in the same
 * batch, so a late retry of the same event cannot write it again. Subject erasure lives with the
 * remote erasure (log-iceberg-subject-erasure.ts). Every statement is portable to PostgreSQL.
 */
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { ensureDatabaseAdapter } from '../db';
import { logIcebergDbNow } from './log-iceberg-lease';
import { logIcebergDigest, logIcebergEventReceiptId } from './log-iceberg-store';
import {
  assertLogIcebergActivated,
  resolveLogIcebergConfig,
  type LogIcebergConfig,
} from './log-iceberg-config';
import { logIcebergMutationScope, type LogIcebergRuntimeEnv } from './log-iceberg-runtime';
import {
  isTenantBackupMutationDeferred,
  runTenantBackupCoveredEffect,
} from './tenant-portability/covered-mutation';

/** `admin_jobs.job_type` of a hot-only tenant purge request (one row per tenant). */
export const LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE = 'log_iceberg_hot_only_purge';
/** Records one deletion batch removes. */
const PAGE = 32;
/** Tenants one expiry run visits, and purge requests one purge run reads. */
const TENANTS = 8;
/** Batches one tenant gets in one run, so a large tenant cannot take the whole minute. */
const PAGES_PER_TENANT = 4;

export interface LogIcebergHotOnlyDeletionPorts {
  admin: DatabaseAdapter;
  /**
   * Runs one tenant's deletion under its tenant backup mutation permit, as every remote archive
   * deletion does: a tenant backup can capture these rows.
   */
  cover<T>(tenantId: string, run: () => Promise<T>): Promise<T>;
}
export interface LogIcebergHotOnlyDeletionResult {
  removed: number;
  /** Tenants whose deletion failed this run; they are tried again next run. */
  failed: number;
  /** Tenants a tenant backup asked to wait (not a failure); they are tried again next run. */
  deferred: number;
  /** Nothing of this duty was left when the run ended. */
  complete: boolean;
}

function assertHotOnly(config: LogIcebergConfig): void {
  if (!config.hotOnly) throw new Error('log_iceberg_hot_only_required');
}

interface HotRecord {
  id: string;
  tenant_id: string;
  source_dataset: string;
  payload_hmac: string | null;
  expires_at: number | string | null;
}

/** node-pg returns BIGINT as a string. */
function expiry(value: HotRecord['expires_at']): number | null {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error('log_iceberg_hot_only_record_invalid');
  return number;
}

/**
 * The erased receipts and the delete of one tenant's records, for one atomic batch. `where` is
 * re-checked by the delete itself (an expiry, or nothing for a purge).
 */
function deletionStatements(
  dbNow: string,
  tenantId: string,
  rows: readonly HotRecord[],
  where = ''
): PreparedStatement[] {
  const statements: PreparedStatement[] = rows.map((row) => ({
    sql: `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,expires_at,payload_hmac,created_at)
      VALUES(?,'event_receipt',?,?,?,'erased',${dbNow},CAST(? AS BIGINT),?,${dbNow})
      ON CONFLICT(id) DO UPDATE SET state=CASE WHEN log_iceberg_records.record_kind='event_receipt' AND log_iceberg_records.tenant_id=excluded.tenant_id AND log_iceberg_records.source_dataset=excluded.source_dataset AND log_iceberg_records.payload_hmac=excluded.payload_hmac AND (log_iceberg_records.expires_at=excluded.expires_at OR (log_iceberg_records.expires_at IS NULL AND excluded.expires_at IS NULL)) THEN 'erased' ELSE NULL END`,
    params: [
      logIcebergEventReceiptId(row.id),
      tenantId,
      row.source_dataset,
      row.id,
      expiry(row.expires_at),
      row.payload_hmac,
    ],
  }));
  statements.push({
    sql: `DELETE FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? AND id IN(${rows.map(() => '?').join(',')})${where}`,
    params: [tenantId, ...rows.map((row) => row.id)],
  });
  return statements;
}

const RECORD_COLUMNS = 'id,tenant_id,source_dataset,payload_hmac,expires_at';

/**
 * Deletes expired records: up to `TENANTS` tenants that have one, `PAGES_PER_TENANT` batches of
 * `PAGE` each. A tenant whose permit is refused is counted in `failed` and does not stop the rest.
 */
export async function expireLogIcebergHotOnlyRecords(
  config: LogIcebergConfig,
  ports: LogIcebergHotOnlyDeletionPorts,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult> {
  assertHotOnly(config);
  const dbNow = logIcebergDbNow(ports.admin);
  const expired = `record_kind='record' AND expires_at IS NOT NULL AND expires_at<=${dbNow}`;
  const tenants = await ports.admin.query<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM log_iceberg_records WHERE ${expired} ORDER BY tenant_id LIMIT ?`,
    [TENANTS + 1],
    { consistencyClass: 'primary_required' }
  );
  let removed = 0;
  let failed = 0;
  let deferred = 0;
  let complete = tenants.length <= TENANTS;
  for (const { tenant_id: tenantId } of tenants.slice(0, TENANTS)) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      complete = false;
      break;
    }
    try {
      const left = await ports.cover(tenantId, async () => {
        for (let page = 0; page < PAGES_PER_TENANT; page++) {
          const rows = await ports.admin.query<HotRecord>(
            `SELECT ${RECORD_COLUMNS} FROM log_iceberg_records WHERE tenant_id=? AND ${expired} ORDER BY id LIMIT ?`,
            [tenantId, PAGE],
            { consistencyClass: 'primary_required' }
          );
          if (rows.length === 0) return false;
          await ports.admin.batch(
            deletionStatements(
              dbNow,
              tenantId,
              rows,
              ` AND expires_at IS NOT NULL AND expires_at<=${dbNow}`
            )
          );
          removed += rows.length;
          if (rows.length < PAGE) return false;
        }
        return true;
      });
      if (left) complete = false;
    } catch (error) {
      if (isTenantBackupMutationDeferred(error)) deferred++;
      else failed++;
      complete = false;
    }
  }
  return { removed, failed, deferred, complete };
}

function purgeRequestId(tenantId: string): Promise<string> {
  return logIcebergDigest(JSON.stringify([LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, tenantId]));
}

/**
 * Records that a deleted tenant's hot-only records must be purged (one `admin_jobs` row per
 * tenant, the request the remote archive keeps on its retention jobs). Idempotent: returns 1 when
 * this call made the request, 0 when it already existed (requested or done). The maintenance run
 * does the deletion; the caller does not wait for it.
 */
export async function requestLogIcebergHotOnlyTenantPurge(
  config: LogIcebergConfig,
  admin: Pick<DatabaseAdapter, 'execute' | 'getType'>,
  tenantId: string
): Promise<number> {
  assertHotOnly(config);
  if (!tenantId || tenantId.length > 256) throw new Error('log_iceberg_retention_scope_invalid');
  const dbNow = logIcebergDbNow(admin);
  const result = await admin.execute(
    `INSERT INTO admin_jobs(id,tenant_id,job_type,status,steps_json,purge_state,created_at,updated_at)
     VALUES(?,?,'${LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE}','pending','[]','requested',${dbNow},${dbNow})
     ON CONFLICT(id) DO NOTHING`,
    [await purgeRequestId(tenantId), tenantId]
  );
  return result.rowsAffected;
}

/**
 * Works through requested tenant purges: each deletes every record of its tenant in batches of
 * `PAGE`, and turns `completed` once none is left. A request that is still open moves to the back
 * (its `updated_at`), so a tenant that keeps failing does not hold up the others.
 */
export async function purgeLogIcebergHotOnlyTenants(
  config: LogIcebergConfig,
  ports: LogIcebergHotOnlyDeletionPorts,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult & { completed: number }> {
  assertHotOnly(config);
  const dbNow = logIcebergDbNow(ports.admin);
  const requests = await ports.admin.query<{ id: string; tenant_id: string }>(
    `SELECT id,tenant_id FROM admin_jobs WHERE job_type=? AND purge_state='requested'
     ORDER BY updated_at,id LIMIT ?`,
    [LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, TENANTS + 1],
    { consistencyClass: 'primary_required' }
  );
  let removed = 0;
  let failed = 0;
  let deferred = 0;
  let completed = 0;
  let complete = requests.length <= TENANTS;
  const touch = {
    sql: `UPDATE admin_jobs SET updated_at=${dbNow} WHERE id=? AND job_type=? AND purge_state='requested'`,
  };
  for (const request of requests.slice(0, TENANTS)) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      complete = false;
      break;
    }
    const params = [request.id, LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE];
    try {
      const done = await ports.cover(request.tenant_id, async () => {
        for (let page = 0; page < PAGES_PER_TENANT; page++) {
          const rows = await ports.admin.query<HotRecord>(
            `SELECT ${RECORD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? ORDER BY id LIMIT ?`,
            [request.tenant_id, PAGE],
            { consistencyClass: 'primary_required' }
          );
          if (rows.length === 0) {
            await ports.admin.execute(
              `UPDATE admin_jobs SET status='completed',purge_state='completed',updated_at=${dbNow}
               WHERE id=? AND job_type=? AND purge_state='requested'`,
              params
            );
            return true;
          }
          await ports.admin.batch([
            ...deletionStatements(dbNow, request.tenant_id, rows),
            { sql: touch.sql, params },
          ]);
          removed += rows.length;
        }
        return false;
      });
      if (done) completed++;
      else complete = false;
    } catch (error) {
      if (isTenantBackupMutationDeferred(error)) deferred++;
      else failed++;
      complete = false;
      // Best effort: move the failing request back so the next run starts with another tenant.
      await ports.admin.execute(touch.sql, params).catch(() => undefined);
    }
  }
  return { removed, failed, deferred, completed, complete };
}

/** The ports of a runtime environment: its Admin database and its Control admission permits. */
export function createLogIcebergHotOnlyDeletionPorts(
  env: LogIcebergRuntimeEnv
): LogIcebergHotOnlyDeletionPorts {
  if (!env.DB_ADMIN) throw new Error('log_iceberg_admin_database_unavailable');
  return {
    admin: ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-hot-only-deletion'),
    cover: (tenantId, run) =>
      runTenantBackupCoveredEffect(
        { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
        logIcebergMutationScope(env, tenantId),
        run
      ),
  };
}

/** One maintenance step of hot-only expiry for a runtime environment. */
export function runLogIcebergHotOnlyExpiry(
  env: LogIcebergRuntimeEnv,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  return expireLogIcebergHotOnlyRecords(config, createLogIcebergHotOnlyDeletionPorts(env), options);
}

/** One maintenance step of hot-only tenant purges for a runtime environment. */
export function runLogIcebergHotOnlyTenantPurge(
  env: LogIcebergRuntimeEnv,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult & { completed: number }> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  return purgeLogIcebergHotOnlyTenants(config, createLogIcebergHotOnlyDeletionPorts(env), options);
}
