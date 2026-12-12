import { archiveColdTransferSetting } from '@authrim/ar-lib-core/services/log-iceberg-cold-read';
import {
  coldSweepScopeKeyRange,
  parseColdSweepJobConfig,
  parseColdSweepJobResult,
  type ColdSweepJobResult,
} from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
import { ensureDatabaseAdapter, type DatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import {
  ColdReaper,
  allSnapshotsDescendFrom,
  type ColdObjectPort,
  type IcebergCatalogPort,
} from '@authrim/ar-lib-logging/iceberg';
import { coldArchiveTouched, resolveColdArchiveConfig } from './log-archive-cold-compaction';
import { openColdArchive } from './log-archive-cold-open';
import { COLD_SWEEP_PLANNED_BATCH_BARRIER_MS, NO_SNAPSHOT } from './log-archive-cold-sweep';

const HOUR_MS = 3_600_000;
/** The reaper stops starting new work after this long (the run's lease is longer). */
export const COLD_REAPER_RUN_BUDGET_MS = 3 * 60 * 1000;
/** Objects deleted per run at most; a larger backlog continues next run. */
export const COLD_REAPER_MAX_DELETES_PER_RUN = 500;
/** An unreachable object must be this old before it may be deleted. */
export const COLD_REAPER_GRACE_MS = HOUR_MS;
export const COLD_SNAPSHOT_RETENTION_DEFAULT_HOURS = 24;
export const COLD_SNAPSHOT_RETENTION_MIN_HOURS = 1;
export const COLD_SNAPSHOT_RETENTION_MAX_HOURS = 24 * 90;
const RETENTION_KV_KEY = 'log_archive_cold_snapshot_retention_hours';

/** Why the reaper has nothing to do, or null when it applies. */
export async function coldReaperSkipReason(env: Env): Promise<string | null> {
  if (!coldArchiveTouched(env)) return 'cold_not_configured';
  // Deleting is irreversible: it stays off until the cold transfer is switched on (its own flag).
  // Fresh: a switch turned off in the console must stop this at the next run, not a cache TTL later.
  if ((await archiveColdTransferSetting(env, { fresh: true })).selected !== 'on')
    return 'cold_transfer_disabled';
  if (!env.DB_ADMIN) return 'admin_database_missing';
  if (!env.LOG_ARCHIVE_COLD) return 'cold_bucket_binding_missing';
  if (!env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN) return 'cold_catalog_credentials_missing';
  return null;
}

function parseHours(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const hours = Number(value);
  return Number.isFinite(hours) ? hours : undefined;
}

/**
 * How long a replaced snapshot (and with it the files only it names) is kept: the KV setting
 * `log_archive_cold_snapshot_retention_hours`, else `AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS`,
 * else 24 hours. A value that is not a number is ignored; one outside 1 hour to 90 days is clamped
 * (a very short retention would drop what a restore or an in-flight reader still needs).
 */
export async function resolveColdSnapshotRetentionHours(env: Env): Promise<number> {
  let hours: number | undefined;
  try {
    hours = parseHours(await env.SETTINGS?.get(RETENTION_KV_KEY));
  } catch {
    hours = undefined;
  }
  hours ??= parseHours(env.AUTHRIM_LOG_ARCHIVE_COLD_SNAPSHOT_RETENTION_HOURS);
  hours ??= COLD_SNAPSHOT_RETENTION_DEFAULT_HOURS;
  return Math.min(
    COLD_SNAPSHOT_RETENTION_MAX_HOURS,
    Math.max(COLD_SNAPSHOT_RETENTION_MIN_HOURS, hours)
  );
}

/**
 * The cold bucket as the reaper sees it: paths are `s3://<bucket>/<key>` under the table. Keys are
 * taken from the path verbatim (no URL normalisation: `a?b` or `a/../b` must stay what they are
 * when they are checked against the live set and when they are deleted).
 */
export function coldBucketPort(
  bucket: Pick<R2Bucket, 'list' | 'head' | 'delete'>,
  location: string
): ColdObjectPort {
  const root = `${location.replace(/\/$/, '')}/`;
  const keyRoot = root.replace(/^s3:\/\/[^/]+\//, '');
  const safeKey = (key: string): boolean =>
    key.startsWith(keyRoot) &&
    !/[?#%]/.test(key) &&
    !key
      .slice(keyRoot.length)
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..');
  const keyOf = (path: string): string => {
    if (!path.startsWith(root)) throw new Error('Cold object outside the table');
    const key = path.slice(root.length - keyRoot.length);
    if (!safeKey(key)) throw new Error('Cold object key not allowed');
    return key;
  };
  const host = new URL(location).hostname;
  return {
    async list(_prefix, cursor) {
      const page = await bucket.list({ prefix: keyRoot, cursor, limit: 1000 });
      return {
        // A key that is not a plain path under the table is not an Iceberg artifact: left alone.
        objects: page.objects
          .filter((object) => safeKey(object.key))
          .map((object) => ({
            path: `s3://${host}/${object.key}`,
            uploadedMs: object.uploaded.getTime(),
          })),
        ...(page.truncated ? { cursor: page.cursor } : {}),
      };
    },
    async head(path) {
      const object = await bucket.head(keyOf(path));
      return object ? { uploadedMs: object.uploaded.getTime() } : null;
    },
    async delete(path) {
      await bucket.delete(keyOf(path));
    },
  };
}

interface SweepAnchor {
  id: string;
  completed_snapshot_id: string;
}

/**
 * Expires cold snapshots past the retention and deletes the objects nothing names any more; then
 * records, for each finished erasure sweep, that its snapshot is the oldest the table still holds
 * (everything from before it, which may have held the erased subject, is physically gone).
 */
export async function runColdArchiveReaper(
  env: Env,
  options: { assertLease: () => Promise<void>; now?: () => number }
): Promise<Record<string, unknown>> {
  const skipped = await coldReaperSkipReason(env);
  if (skipped) return { skipped };
  const config = resolveColdArchiveConfig(env);
  if (!config) return { skipped: 'cold_not_configured' };
  const now = options.now ?? Date.now;
  const retentionHours = await resolveColdSnapshotRetentionHours(env);
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-archive-cold-reaper');
  const archive = await openColdArchive(env, config);
  const reaper = new ColdReaper({
    catalog: archive.catalog,
    store: archive.store,
    objects: coldBucketPort(env.LOG_ARCHIVE_COLD!, archive.location),
    fence: { assertFence: options.assertLease },
    tableLocation: archive.location,
    now,
  });
  return reapColdArchive({
    admin,
    reaper,
    catalog: archive.catalog,
    coldTableUuid: config.tableUuid,
    assertLease: options.assertLease,
    now,
    retentionHours,
  });
}

export interface ColdReapDeps {
  admin: DatabaseAdapter;
  reaper: Pick<ColdReaper, 'expire' | 'reclaim'>;
  catalog: IcebergCatalogPort;
  coldTableUuid: string;
  assertLease: () => Promise<void>;
  now: () => number;
  retentionHours: number;
}

/** The clean-up itself, on an opened cold table. */
export async function reapColdArchive(deps: ColdReapDeps): Promise<Record<string, unknown>> {
  const { admin, reaper, catalog, now } = deps;
  const startedAt = now();
  const summary: Record<string, unknown> = {
    retention_hours: deps.retentionHours,
    grace_minutes: COLD_REAPER_GRACE_MS / 60_000,
  };

  // A finished erasure sweep's own snapshot stays (with the path from it to the current one) until
  // the sweep is reclaimed: it is the proof that everything older is gone. So does the newest
  // reclaim watermark, which later runs use to tell whether the table was restored.
  const erasureRange = coldSweepScopeKeyRange(deps.coldTableUuid, 'erasure');
  const rawJobs = await admin.query<{
    id: string;
    status: string;
    config: string | null;
    result: string | null;
  }>(
    `SELECT id,status,config,result FROM admin_jobs
     WHERE job_type='log_archive_cold_sweep' AND scope_key>=? AND scope_key<?
     ORDER BY created_at,id`,
    [erasureRange.lower, erasureRange.upper],
    { consistencyClass: 'primary_required' }
  );
  const waiting: SweepAnchor[] = [];
  let watermark: { reclaimed_snapshot_id: string; reclaimed_sequence: number } | null = null;
  for (const job of rawJobs) {
    const cfg = parseColdSweepJobConfig(job.config);
    if (!cfg || cfg.cold_table_uuid !== deps.coldTableUuid || cfg.kind !== 'erasure') continue;
    const res = parseColdSweepJobResult(job.result);
    if (
      job.status === 'completed' &&
      res.reclaimed_snapshot_id === null &&
      res.completed_snapshot_id !== null &&
      waiting.length < 1024
    ) {
      waiting.push({ id: job.id, completed_snapshot_id: res.completed_snapshot_id });
    }
    if (res.reclaimed_snapshot_id !== null && res.reclaimed_snapshot_id !== NO_SNAPSHOT) {
      const seq = res.reclaimed_sequence ?? -1;
      if (!watermark || seq > watermark.reclaimed_sequence) {
        watermark = { reclaimed_snapshot_id: res.reclaimed_snapshot_id, reclaimed_sequence: seq };
      }
    }
  }
  const table = await catalog.loadTable();
  const present = new Set((table.metadata.snapshots ?? []).map((s) => String(s['snapshot-id'])));
  const waitingIds = [...new Set(waiting.map((row) => row.completed_snapshot_id))].filter((id) =>
    present.has(id)
  );
  // The watermark is only kept while no sweep waits: it is older than a waiting sweep's snapshot
  // and still names the rows that sweep erased, so it must go before that sweep can be reclaimed.
  // While a sweep waits, its own snapshot (kept with the path to the current one) takes the
  // watermark's place for restore detection.
  const protectedIds =
    watermark && waitingIds.length === 0 && present.has(watermark.reclaimed_snapshot_id)
      ? [watermark.reclaimed_snapshot_id]
      : [];
  summary.snapshots_expired = await reaper.expire({
    olderThanMs: startedAt - deps.retentionHours * HOUR_MS,
    protectedSnapshotIds: protectedIds,
    pathAnchorIds: waitingIds,
  });

  // A transfer batch still planned may yet be retried on the objects it staged: they look
  // unreachable until it commits. Nothing is deleted while one is recent.
  const pending = await admin.queryOne(
    `SELECT 1 AS pending FROM log_object_catalog WHERE object_kind='cold_batch' AND cold_table_uuid=? AND status='planned' AND updated_at>? LIMIT 1`,
    [deps.coldTableUuid, startedAt - COLD_SWEEP_PLANNED_BATCH_BARRIER_MS],
    { consistencyClass: 'primary_required' }
  );
  if (pending) return { ...summary, reclaim_status: 'deferred_transfer_batch_planned' };

  const reclaim = await reaper.reclaim({
    graceMs: COLD_REAPER_GRACE_MS,
    maxDeletes: COLD_REAPER_MAX_DELETES_PER_RUN,
    deadline: startedAt + COLD_REAPER_RUN_BUDGET_MS,
    operationId: await operationDigest(deps.coldTableUuid, startedAt),
  });
  Object.assign(summary, {
    reclaim_status: reclaim.status,
    objects_deleted: reclaim.deleted,
    objects_too_young: reclaim.tooYoung,
    objects_not_absent: reclaim.notAbsent,
  });
  if (reclaim.status !== 'clean') return summary;

  // Clean: no unreachable object is left. A sweep whose snapshot is now the oldest (or, for a table
  // that had no snapshot, a table still without one) is reclaimed. The watermark recorded is the
  // snapshot current now: it stays in the table, so a later restore to an older state shows.
  await deps.assertLease();
  const after = await catalog.loadTable();
  const metadata = after.metadata;
  const head =
    metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0
      ? undefined
      : String(metadata['current-snapshot-id']);
  let reclaimed = 0;
  for (const row of waiting) {
    const none = row.completed_snapshot_id === NO_SNAPSHOT;
    if (none ? head !== undefined : !allSnapshotsDescendFrom(metadata, row.completed_snapshot_id))
      continue;
    const latest = await admin.queryOne<{ status: string; result: string | null }>(
      `SELECT status,result FROM admin_jobs WHERE id=? AND job_type='log_archive_cold_sweep'`,
      [row.id],
      { consistencyClass: 'primary_required' }
    );
    if (!latest || latest.status !== 'completed') continue;
    const latestRes = parseColdSweepJobResult(latest.result);
    if (
      latestRes.completed_snapshot_id !== row.completed_snapshot_id ||
      latestRes.reclaimed_snapshot_id !== null
    )
      continue;
    const nextResult: ColdSweepJobResult = {
      completed_snapshot_id: latestRes.completed_snapshot_id,
      reclaimed_snapshot_id: none ? NO_SNAPSHOT : (head ?? null),
      reclaimed_sequence: Number(metadata['last-sequence-number']),
      removed_rows: latestRes.removed_rows,
    };
    const updated = await admin.execute(
      `UPDATE admin_jobs SET result=?,
         updated_at=(CAST(strftime('%s','now') AS INTEGER)*1000)
       WHERE id=? AND job_type='log_archive_cold_sweep' AND status='completed' AND (result=? OR (? IS NULL AND result IS NULL))`,
      [JSON.stringify(nextResult), row.id, latest.result, latest.result]
    );
    if (updated.rowsAffected > 0) reclaimed++;
  }
  summary.erasure_sweeps_reclaimed = reclaimed;
  return summary;
}

async function operationDigest(tableUuid: string, startedAt: number): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`cold-reaper:${tableUuid}:${startedAt}:${crypto.randomUUID()}`)
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
