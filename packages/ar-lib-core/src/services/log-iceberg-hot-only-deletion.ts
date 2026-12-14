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
 * - re-verification: completed tenant purges are visited again in rotation, for good, and any
 *   record found behind one is deleted (`reverifyLogIcebergHotOnlyTenantPurges`).
 *
 * What a `completed` tenant purge guarantees: when the pass that completed it ran, no committed
 * record of the tenant was left (the pass scanned an empty store after the write fence grace); the
 * request row is the tenant's permanent write fence, so every guarded INSERT that starts after it
 * committed writes nothing; and a record of a writer that was mid-commit when the fence committed
 * (PostgreSQL can make such a commit visible later than any grace, log-iceberg-lease.ts
 * `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`) is deleted by a later re-verification visit. Completion is
 * therefore not the last look: the state stays `completed`, and re-verification keeps looking.
 *
 * Both write what the remote archive's local step writes (log-iceberg-retention.ts
 * `localExpired`): the record row is deleted and its event receipt turns `erased` in the same
 * batch, so a late retry of the same event cannot write it again. Subject erasure lives with the
 * remote erasure (log-iceberg-subject-erasure.ts). Every statement is portable to PostgreSQL.
 *
 * What a database role running these duties writes (no runtime profile grants it yet; a future
 * maintenance job's grants): `log_iceberg_records` INSERT, UPDATE (state) and DELETE (the erased
 * receipts and the record deletes); `admin_jobs` INSERT and UPDATE (cursor_json, updated_at) for
 * expiry's cursor row, and UPDATE (status, purge_state, updated_at) for the purge requests (the
 * re-verification touches updated_at only); SELECT on both.
 */
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { ensureDatabaseAdapter } from '../db';
import { createLogger } from '../utils/logger';
import { logIcebergDbNow, logIcebergWriteFenceGraceMs } from './log-iceberg-lease';
import {
  LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE,
  logIcebergDigest,
  logIcebergEventReceiptId,
} from './log-iceberg-store';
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

export { LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE };
/**
 * `admin_jobs.job_type` of the one row that holds hot-only expiry's rotating tenant cursor
 * (`cursor_json` `{"after":"<tenant id>"}`, tenant `platform`). Never claimed as a job.
 */
export const LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE = 'log_iceberg_hot_only_expiry_cursor';
const EXPIRY_CURSOR_ID = LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE;
/** Records one deletion batch removes. */
const PAGE = 32;
/** Tenants one expiry run visits, and purge requests one purge run reads. */
const TENANTS = 8;
/** Batches one tenant gets in one run, so a large tenant cannot take the whole minute. */
const PAGES_PER_TENANT = 4;
/**
 * The most completed write fences (tenant purges here, subject erasures in
 * log-iceberg-subject-erasure.ts) one re-verification run visits: the least recently verified
 * first, each at most once, until the run's deadline. The run reads them once at its start, so a
 * fence it touches (moved to the back) is not visited again in the same run.
 */
export const LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES = 64;
/** The named log event of a record found and deleted behind a completed write fence. */
export const LOG_ICEBERG_HOT_ONLY_STRAGGLER_EVENT = 'log_iceberg_hot_only_straggler_removed';

export interface LogIcebergHotOnlyDeletionPorts {
  admin: DatabaseAdapter;
  /**
   * Runs one tenant's deletion under its tenant backup mutation permit, as every remote archive
   * deletion does: a tenant backup can capture these rows.
   */
  cover<T>(tenantId: string, run: () => Promise<T>): Promise<T>;
  /**
   * Test seam: the write fence grace (log-iceberg-lease.ts `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`) a
   * tenant purge waits after its request row before an empty pass may complete it. Absent: the
   * engine's own (`logIcebergWriteFenceGraceMs`, zero on D1/SQLite).
   */
  fenceGraceMs?: number;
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

/** The tenant after which the last expiry run stopped ('' when none). */
async function expiryCursor(admin: DatabaseAdapter): Promise<string> {
  const row = await admin.queryOne<{ cursor_json: string | null }>(
    `SELECT cursor_json FROM admin_jobs WHERE id=? AND job_type=?`,
    [EXPIRY_CURSOR_ID, LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE],
    { consistencyClass: 'primary_required' }
  );
  if (!row?.cursor_json) return '';
  try {
    const after = (JSON.parse(row.cursor_json) as { after?: unknown }).after;
    return typeof after === 'string' && after.length <= 256 ? after : '';
  } catch {
    return '';
  }
}

/**
 * Deletes expired records: up to `TENANTS` tenants that have one, `PAGES_PER_TENANT` batches of
 * `PAGE` each. A tenant whose permit is refused is counted in `failed` and does not stop the rest.
 * Tenants are visited in tenant ID order starting after the last one the previous run visited
 * (a durable cursor, wrapping round), so tenants that stay deferred, failing or over budget cannot
 * keep a later tenant from ever being visited.
 */
export async function expireLogIcebergHotOnlyRecords(
  config: LogIcebergConfig,
  ports: LogIcebergHotOnlyDeletionPorts,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult> {
  assertHotOnly(config);
  const dbNow = logIcebergDbNow(ports.admin);
  const expired = `record_kind='record' AND expires_at IS NOT NULL AND expires_at<=${dbNow}`;
  const after = await expiryCursor(ports.admin);
  const tenants = await ports.admin.query<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM log_iceberg_records WHERE ${expired} AND tenant_id>? ORDER BY tenant_id LIMIT ?`,
    [after, TENANTS + 1],
    { consistencyClass: 'primary_required' }
  );
  // Wrap round: the tenants up to the cursor come after those beyond it.
  if (after !== '' && tenants.length <= TENANTS)
    tenants.push(
      ...(await ports.admin.query<{ tenant_id: string }>(
        `SELECT DISTINCT tenant_id FROM log_iceberg_records WHERE ${expired} AND tenant_id<=? ORDER BY tenant_id LIMIT ?`,
        [after, TENANTS + 1 - tenants.length],
        { consistencyClass: 'primary_required' }
      ))
    );
  let removed = 0;
  let failed = 0;
  let deferred = 0;
  let complete = tenants.length <= TENANTS;
  let visited: string | undefined;
  for (const { tenant_id: tenantId } of tenants.slice(0, TENANTS)) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      complete = false;
      break;
    }
    visited = tenantId;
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
  // The next run starts after the last tenant this one visited.
  if (visited !== undefined && visited !== after)
    await ports.admin.execute(
      `INSERT INTO admin_jobs(id,tenant_id,job_type,status,steps_json,cursor_json,created_at,updated_at)
       VALUES(?,'platform',?,'completed','[]',?,${dbNow},${dbNow})
       ON CONFLICT(id) DO UPDATE SET cursor_json=excluded.cursor_json,updated_at=excluded.updated_at`,
      [
        EXPIRY_CURSOR_ID,
        LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE,
        JSON.stringify({ after: visited }),
      ]
    );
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
 * (its `updated_at`, touched on every visit: a deleted page, a refusal, or a pass that is not yet
 * allowed to complete), so a tenant that keeps failing does not hold up the others; one the
 * deadline cut off before its visit keeps its place and comes first next run.
 *
 * The request row is also the tenant's permanent write fence (log-iceberg-store.ts
 * `tenantPurgeFence`). An empty pass completes the request only when it starts at least the write
 * fence grace after the row's `created_at` (log-iceberg-lease.ts `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`):
 * a writer whose guarded INSERT ran before the row committed has committed or aborted by then, so
 * its record is normally seen and deleted. Until then the request stays `requested` and the next
 * run revisits it. A writer that was mid-commit when the fence committed can still become visible
 * after completion; `reverifyLogIcebergHotOnlyTenantPurges` deletes its record on a later run.
 */
export async function purgeLogIcebergHotOnlyTenants(
  config: LogIcebergConfig,
  ports: LogIcebergHotOnlyDeletionPorts,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyDeletionResult & { completed: number }> {
  assertHotOnly(config);
  const dbNow = logIcebergDbNow(ports.admin);
  const grace = ports.fenceGraceMs ?? logIcebergWriteFenceGraceMs(ports.admin);
  if (!Number.isSafeInteger(grace) || grace < 0) throw new Error('log_iceberg_fence_grace_invalid');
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
        // Judged before any scan, so the empty scan that completes comes after it.
        const settled =
          grace === 0 ||
          Boolean(
            await ports.admin.queryOne(
              `SELECT 1 AS settled FROM admin_jobs WHERE id=? AND job_type=? AND created_at<=${dbNow}-CAST(? AS BIGINT)`,
              [...params, grace],
              { consistencyClass: 'primary_required' }
            )
          );
        for (let page = 0; page < PAGES_PER_TENANT; page++) {
          const rows = await ports.admin.query<HotRecord>(
            `SELECT ${RECORD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? ORDER BY id LIMIT ?`,
            [request.tenant_id, PAGE],
            { consistencyClass: 'primary_required' }
          );
          if (rows.length === 0) {
            if (!settled) {
              await ports.admin.execute(touch.sql, params);
              return false;
            }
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

export interface LogIcebergHotOnlyReverificationResult {
  /** Completed fences whose re-verification pass found none left (moved to the back). */
  verified: number;
  /** Records found behind a completed fence and deleted. */
  stragglers: number;
  /** Fences whose visit failed this run; they move to the back and are tried again. */
  failed: number;
  /** Fences a tenant backup asked to wait (not a failure); they move to the back. */
  deferred: number;
}

/** Logs the named event of records deleted behind a completed fence (no subject, no content). */
export function logLogIcebergHotOnlyStragglers(
  fence: 'tenant_purge' | 'subject_erasure',
  tenantId: string,
  removed: number
): void {
  createLogger()
    .module('LOG-ARCHIVE-HOT-ONLY')
    .warn('Hot-only log records found behind a completed write fence were deleted', {
      event: LOG_ICEBERG_HOT_ONLY_STRAGGLER_EVENT,
      fence,
      tenantId,
      removed,
    });
}

/**
 * Re-verifies completed tenant purges, for good: each run visits, until its deadline, up to
 * `LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES` completed requests verified least recently (their
 * `updated_at`, the database clock), each once, deletes any record of the tenant found (a writer
 * that was mid-commit when the fence committed, see the module header) with the purge's own
 * batches, at most `PAGES_PER_TENANT` of `PAGE`, and then touches `updated_at`, which moves the
 * request to the back. Every visit does, one that used all its batches with records still left
 * included (it simply comes round again), and so do a failed or deferred visit, so no fence holds
 * up the others. The request stays `completed` throughout. Its own call (and deadline) in log
 * maintenance, after the requested purges, so neither starves the other.
 */
export async function reverifyLogIcebergHotOnlyTenantPurges(
  config: LogIcebergConfig,
  ports: LogIcebergHotOnlyDeletionPorts,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyReverificationResult> {
  assertHotOnly(config);
  const dbNow = logIcebergDbNow(ports.admin);
  const fences = await ports.admin.query<{ id: string; tenant_id: string }>(
    `SELECT id,tenant_id FROM admin_jobs WHERE job_type=? AND purge_state='completed'
     ORDER BY updated_at,id LIMIT ?`,
    [LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES],
    { consistencyClass: 'primary_required' }
  );
  const result: LogIcebergHotOnlyReverificationResult = {
    verified: 0,
    stragglers: 0,
    failed: 0,
    deferred: 0,
  };
  const touch = `UPDATE admin_jobs SET updated_at=${dbNow} WHERE id=? AND job_type=? AND purge_state='completed'`;
  for (const fence of fences) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) break;
    const params = [fence.id, LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE];
    let removed = 0;
    try {
      const clean = await ports.cover(fence.tenant_id, async () => {
        let empty = false;
        for (let page = 0; page < PAGES_PER_TENANT && !empty; page++) {
          const rows = await ports.admin.query<HotRecord>(
            `SELECT ${RECORD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? ORDER BY id LIMIT ?`,
            [fence.tenant_id, PAGE],
            { consistencyClass: 'primary_required' }
          );
          if (rows.length) {
            await ports.admin.batch(deletionStatements(dbNow, fence.tenant_id, rows));
            removed += rows.length;
          }
          empty = rows.length < PAGE;
        }
        // Every bounded visit moves the fence to the back, a full one included: two fences with
        // many stragglers each must not keep the front of the rotation for good.
        await ports.admin.execute(touch, params);
        return empty;
      });
      if (clean) result.verified++;
    } catch (error) {
      if (isTenantBackupMutationDeferred(error)) result.deferred++;
      else result.failed++;
      // Best effort: move the failing fence back so the next run verifies another one.
      await ports.admin.execute(touch, params).catch(() => undefined);
    } finally {
      if (removed) {
        result.stragglers += removed;
        logLogIcebergHotOnlyStragglers('tenant_purge', fence.tenant_id, removed);
      }
    }
  }
  return result;
}

/**
 * When the least recently re-verified completed hot-only write fence was last visited (epoch ms,
 * the database clock): the oldest `updated_at` among completed tenant purge requests and completed
 * hot-only subject erasures, null when there are none. A value that keeps falling behind says the
 * re-verification rotation is not keeping up. Database-local, Admin database.
 */
export async function readLogIcebergHotOnlyReverificationOldestAt(
  admin: Pick<DatabaseAdapter, 'queryOne'>
): Promise<number | null> {
  const purge = await admin.queryOne<{ oldest: unknown }>(
    `SELECT MIN(updated_at) AS oldest FROM admin_jobs WHERE job_type=? AND purge_state='completed'`,
    [LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE]
  );
  const erasure = await admin.queryOne<{ oldest: unknown }>(
    `SELECT MIN(updated_at) AS oldest FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND source_dataset='pii.pii_log' AND state='completed'`,
    []
  );
  // node-pg returns BIGINT as a string.
  const values = [purge?.oldest, erasure?.oldest]
    .filter((value) => value !== null && value !== undefined)
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value >= 0);
  return values.length ? Math.min(...values) : null;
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

/**
 * One maintenance step of the re-verification of completed hot-only tenant purges for a runtime
 * environment (`reverifyLogIcebergHotOnlyTenantPurges`). Run it on every maintenance tick.
 */
export function runLogIcebergHotOnlyTenantPurgeReverification(
  env: LogIcebergRuntimeEnv,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyReverificationResult> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  return reverifyLogIcebergHotOnlyTenantPurges(
    config,
    createLogIcebergHotOnlyDeletionPorts(env),
    options
  );
}
