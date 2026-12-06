import { ensureDatabaseAdapter, type DatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { COLD_TENANT_PURGE_DATASET } from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
import {
  ColdRowRewriter,
  logArchiveTenantBucket,
  type ColdDataFile,
  type ColdDropRule,
} from '@authrim/ar-lib-logging/iceberg';
import { coldArchiveTouched, resolveColdArchiveConfig } from './log-archive-cold-compaction';
import { openColdArchive } from './log-archive-cold-open';

/** No new file is read or rewritten after this long, so the rest of the run keeps its time. */
export const COLD_SWEEP_RUN_BUDGET_MS = 3 * 60 * 1000;
/** Rewrites (each one a commit) per run at most. */
export const COLD_SWEEP_MAX_REWRITES_PER_RUN = 16;
/** Erasure sweeps advanced per run. */
const MAX_ERASURE_SWEEPS_PER_RUN = 8;
/** An expiry cycle starts at most this often once the previous one has reached the end. */
export const COLD_EXPIRY_CYCLE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The resume point is saved at least every this many files looked at. */
const SAVE_EVERY_FILES = 16;
/** Pending hits are rewritten after this many clean files were looked at behind them. */
const FLUSH_AFTER_CLEAN_FILES = 8;
/** Time kept at the end of a run for the rewrite of the hits found so far. */
const REWRITE_TIME_RESERVE_MS = 40_000;
/**
 * A transfer batch still `planned` this recently may yet commit (its request may be in flight or
 * unresolved), so no erasure is declared complete meanwhile. A batch pin lives 24 hours.
 */
export const COLD_SWEEP_PLANNED_BATCH_BARRIER_MS = 25 * 60 * 60 * 1000;
/** Limits of one rewrite: the compactor's set bounds (files, rows, input bytes). */
const MAX_FILES_PER_REWRITE = 8;
const MAX_ROWS_PER_REWRITE = 40_000;
const MAX_BYTES_PER_REWRITE = 5 * 1024 * 1024;
const PRIMARY = { consistencyClass: 'primary_required' } as const;
const DB_NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000)";
const SWEEP_COLUMNS =
  'id,kind,tenant_key,source_dataset,subject_id,denied_at,state,pass_started_at,cursor_day,cursor_bucket,cursor_path,cursor_snapshot,cursor_partition_hash,completed_snapshot_id,removed_rows,updated_at';

/**
 * Why the cold clean-up has nothing to do, or null when it applies. It needs the cold archive
 * only: unlike the transfer it does not depend on the hot catalog or on the transfer flag, since
 * rows may be in the cold table whatever the flag says now.
 */
export function coldSweepSkipReason(env: Env): string | null {
  if (!coldArchiveTouched(env)) return 'cold_not_configured';
  if (!env.LOG_ARCHIVE_COLD) return 'cold_binding_missing';
  if (!env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN) return 'cold_catalog_credentials_missing';
  if (!env.DB_ADMIN) return 'admin_database_missing';
  return null;
}

/** The database clock (the deny time of an erasure is read from the same clock). */
export async function readColdSweepClock(env: Env): Promise<number> {
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-archive-cold-sweep');
  const clock = await admin.queryOne<{ now: number }>(`SELECT ${DB_NOW} AS now`, [], PRIMARY);
  const value = Number(clock?.now);
  if (!Number.isSafeInteger(value)) throw new Error('log_archive_cold_sweep_clock_invalid');
  return value;
}

/** Recorded as the finishing snapshot of a sweep that ran on a table without any. */
export const NO_SNAPSHOT = 'none';

interface Cursor {
  day: number;
  bucket: number;
  path: string;
}

interface SweepRow {
  id: string;
  kind: 'expiry' | 'erasure';
  tenant_key: string | null;
  source_dataset: string | null;
  subject_id: string | null;
  denied_at: number | null;
  state: 'pending' | 'sweeping' | 'completed';
  pass_started_at: number | null;
  cursor_day: number;
  cursor_bucket: number;
  cursor_path: string;
  cursor_snapshot: string | null;
  /** Fingerprint of the cursor partition's files when the cursor was saved (null: look again). */
  cursor_partition_hash: string | null;
  completed_snapshot_id: string | null;
  removed_rows: number;
  updated_at: number;
}

/** What one pass over the table did. */
interface PassResult {
  /** Every file after the cursor was looked at: the pass is over. */
  reachedEnd: boolean;
  cursor: Cursor;
  /** Cold snapshot the cursor refers to (the last one this pass saw or committed). */
  snapshot: string | undefined;
  /** Rows removed by this call, in total. */
  removedRows: number;
  /** Of those, the rows not yet added to the sweep's own counter (the caller saves them). */
  unsavedRows: number;
}

export interface ColdSweepRunOptions {
  assertLease: () => Promise<void>;
  now?: () => number;
  /**
   * Database clock taken BEFORE the transfer of the same run: an erasure pass counts only if the
   * run that began it started after the deny, and that run includes the transfer.
   */
  runStartedAt?: number;
}

/**
 * Removes expired rows and erased subjects from the cold table, by rewriting the files that hold
 * them. Runs inside the same maintenance lease as the hot -> cold transfer (they share one task),
 * so a transfer can never be committing while a sweep decides it is finished.
 */
export async function runColdArchiveSweeps(
  env: Env,
  options: ColdSweepRunOptions
): Promise<Record<string, unknown>> {
  const skipped = coldSweepSkipReason(env);
  if (skipped) return { skipped };
  const now = options.now ?? Date.now;
  const coldConfig = resolveColdArchiveConfig(env);
  if (!coldConfig) return { skipped: 'cold_not_configured' };
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-archive-cold-sweep');
  const runStartedAt = options.runStartedAt ?? (await readColdSweepClock(env));

  const archive = await openColdArchive(env, coldConfig);
  const rewriter = new ColdRowRewriter({
    catalog: archive.catalog,
    store: archive.store,
    fence: { assertFence: options.assertLease },
    tableLocation: archive.location,
  });
  return sweepColdArchive({
    admin,
    rewriter,
    coldTableUuid: coldConfig.tableUuid,
    assertLease: options.assertLease,
    now,
    runStartedAt,
  });
}

export interface ColdSweepDeps {
  admin: DatabaseAdapter;
  rewriter: ColdRowRewriter;
  coldTableUuid: string;
  assertLease: () => Promise<void>;
  now: () => number;
  /** Database clock at the start of the run (before the transfer). */
  runStartedAt: number;
}

interface Hit {
  file: ColdDataFile;
  count: number;
}

function compareFiles(a: ColdDataFile, b: ColdDataFile): number {
  return (
    a.dayStartMs - b.dayStartMs ||
    a.bucket - b.bucket ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
}

function after(file: ColdDataFile, cursor: Cursor): boolean {
  return (
    file.dayStartMs > cursor.day ||
    (file.dayStartMs === cursor.day &&
      (file.bucket > cursor.bucket || (file.bucket === cursor.bucket && file.path > cursor.path)))
  );
}

/** Fingerprint of the files of one partition: changes when files are replaced or added. */
function partitionHash(files: readonly ColdDataFile[], at: Cursor): string {
  const paths = files
    .filter((f) => f.dayStartMs === at.day && f.bucket === at.bucket)
    .map((f) => f.path)
    .sort();
  let h = 2166136261;
  for (const ch of paths.join('\n')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `${paths.length}:${h}`;
}

/** The clean-up itself, on an opened cold table. */
export async function sweepColdArchive(deps: ColdSweepDeps): Promise<Record<string, unknown>> {
  const { admin, rewriter, now, runStartedAt, assertLease } = deps;
  const deadline = now() + COLD_SWEEP_RUN_BUDGET_MS;
  const budget = { rewrites: 0 };
  const summary = {
    erasureSweeps: 0,
    erasureCompleted: 0,
    erasureHeldByTransfer: 0,
    erasureReopened: 0,
    // Deleted tenants whose rows are not yet gone from the cold table (swept and reclaimed).
    tenantPurgesOpen: 0,
    expiryRan: false,
    expiryCycleCompleted: false,
    removedRows: 0,
    rewrites: 0,
  };

  async function pass(
    row: SweepRow,
    rule: ColdDropRule,
    candidate: (file: ColdDataFile) => boolean
  ): Promise<PassResult> {
    const head = await rewriter.list();
    let snapshot = head.snapshotId;
    // The saved snapshot anchors the cursor: when it is no longer in the table's history (a restore)
    // everything is looked at again. When the files of the cursor's partition differ from what was
    // scanned (a compaction), that partition is looked at again from its first file.
    let start: Cursor = { day: row.cursor_day, bucket: row.cursor_bucket, path: row.cursor_path };
    if (row.cursor_day >= 0) {
      const anchored =
        row.cursor_snapshot !== null &&
        (row.cursor_snapshot === head.snapshotId ||
          (await rewriter.lineage()).ancestors.has(row.cursor_snapshot));
      if (!anchored) start = { day: -1, bucket: -1, path: '' };
      else if (row.cursor_partition_hash !== partitionHash(head.files, start))
        start = { ...start, path: '' };
    }
    // Set once a rewrite was attempted: foreign commits may then sit between what was scanned and
    // the files now there, so the cursor carries no fingerprint and its partition is read again.
    let trusted = true;
    let removed = 0;
    let unsaved = 0;
    let sinceSave = 0;
    const ordered = head.files.filter((f) => candidate(f) && after(f, start)).sort(compareFiles);
    let hits: Hit[] = [];
    let hitRows = 0;
    let hitBytes = 0;
    let scansSinceHit = 0;
    // The last file before the first unflushed hit: everything up to it is settled.
    let settled: Cursor = start;
    const scanDeadline = deadline - REWRITE_TIME_RESERVE_MS;
    const stop = (reachedEnd: boolean): PassResult => ({
      reachedEnd,
      cursor: settled,
      snapshot,
      removedRows: removed,
      unsavedRows: unsaved,
    });
    const save = async () => {
      await saveProgress(
        admin,
        row.id,
        row.pass_started_at,
        settled,
        snapshot,
        trusted ? partitionHash(head.files, settled) : null,
        unsaved
      );
      unsaved = 0;
      sinceSave = 0;
    };
    const cursorOf = (file: ColdDataFile): Cursor => ({
      day: file.dayStartMs,
      bucket: file.bucket,
      path: file.path,
    });
    /** Rewrites the pending hits (one partition). False when the pass must stop here. */
    const flush = async (): Promise<boolean> => {
      if (hits.length === 0) return true;
      if (now() > deadline || budget.rewrites >= COLD_SWEEP_MAX_REWRITES_PER_RUN) return false;
      const fresh = await rewriter.list();
      if (fresh.snapshotId === undefined) return false;
      // The table must still descend from what this pass has scanned (no restore in between).
      if (snapshot !== undefined && snapshot !== fresh.snapshotId) {
        if (!(await rewriter.lineage()).ancestors.has(snapshot)) {
          settled = { day: -1, bucket: -1, path: '' };
          trusted = false;
          return false;
        }
      }
      snapshot = fresh.snapshotId;
      const first = hits[0].file;
      const result = await rewriter.rewrite({
        rule,
        bucket: first.bucket,
        dayStartMs: first.dayStartMs,
        files: hits.map((hit) => hit.file),
        baseSnapshotId: fresh.snapshotId,
        expectedDropped: hits.reduce((sum, hit) => sum + hit.count, 0),
      });
      trusted = false;
      budget.rewrites++;
      summary.rewrites++;
      // Another writer changed the files first: this partition is looked at again next run.
      if (result.status === 'skipped') return false;
      snapshot = result.snapshotId;
      if (result.status === 'committed') {
        removed += result.droppedRows;
        unsaved += result.droppedRows;
      }
      hits = [];
      hitRows = 0;
      hitBytes = 0;
      scansSinceHit = 0;
      return true;
    };
    let previous: ColdDataFile | undefined;
    for (const file of ordered) {
      const newPartition =
        hits.length > 0 &&
        (hits[0].file.dayStartMs !== file.dayStartMs || hits[0].file.bucket !== file.bucket);
      const full =
        hits.length >= MAX_FILES_PER_REWRITE ||
        hitRows + file.recordCount > MAX_ROWS_PER_REWRITE ||
        hitBytes + file.sizeBytes > MAX_BYTES_PER_REWRITE;
      // Pending hits are rewritten before long: after a number of clean files behind them, or when
      // the time left would only just cover a rewrite (else a slow partition could never advance).
      const waited =
        hits.length > 0 && (scansSinceHit >= FLUSH_AFTER_CLEAN_FILES || now() > scanDeadline);
      if (hits.length > 0 && (newPartition || full || waited)) {
        if (!(await flush())) {
          await save();
          return stop(false);
        }
        if (previous) settled = cursorOf(previous);
      }
      if (now() > scanDeadline) {
        await save();
        return stop(false);
      }
      await assertLease();
      const count = await rewriter.count(file, rule);
      if (count > 0) {
        scansSinceHit = 0;
        hits.push({ file, count });
        hitRows += file.recordCount;
        hitBytes += file.sizeBytes;
      } else if (hits.length === 0) {
        settled = cursorOf(file);
      } else {
        scansSinceHit++;
      }
      previous = file;
      if (++sinceSave >= SAVE_EVERY_FILES) await save();
    }
    if (!(await flush())) {
      await save();
      return stop(false);
    }
    if (previous) settled = cursorOf(previous);
    return stop(true);
  }

  // 0. A cold table restored to an older state may hold subjects a finished sweep removed. Before
  // the reaper has reclaimed, the snapshot the sweep ended at must still be in the table's history;
  // after, that snapshot is gone by design and the table's sequence number (which only grows) says
  // whether the table went back.
  const finished = await admin.query<{
    id: string;
    completed_snapshot_id: string;
    reclaimed_snapshot_id: string | null;
  }>(
    `SELECT id,completed_snapshot_id,reclaimed_snapshot_id FROM log_archive_cold_sweeps
     WHERE cold_table_uuid=? AND kind='erasure' AND state='completed' AND completed_snapshot_id IS NOT NULL`,
    [deps.coldTableUuid],
    PRIMARY
  );
  if (finished.length > 0) {
    const { current, ancestors, snapshotIds, lastSequenceNumber } = await rewriter.lineage();
    // The newest reclaim watermark stays in the table (the reaper protects it): when it is gone the
    // table went back to an older state than every reclaim, whatever its sequence number is now.
    const watermark = await admin.queryOne<{
      reclaimed_snapshot_id: string;
      reclaimed_sequence: number | null;
    }>(
      `SELECT reclaimed_snapshot_id,reclaimed_sequence FROM log_archive_cold_sweeps
       WHERE cold_table_uuid=? AND kind='erasure' AND reclaimed_snapshot_id IS NOT NULL AND reclaimed_snapshot_id!='none'
       ORDER BY reclaimed_sequence DESC LIMIT 1`,
      [deps.coldTableUuid],
      PRIMARY
    );
    // Released on purpose while a later sweep waits: that sweep's own snapshot (kept by the reaper
    // with its path to the current one) stands in until it is reclaimed.
    const waitingPresent = finished.some(
      (row) =>
        row.reclaimed_snapshot_id === null &&
        row.completed_snapshot_id !== NO_SNAPSHOT &&
        snapshotIds.has(row.completed_snapshot_id)
    );
    // A table whose sequence number is below the watermark's went back, whatever else is in it (a
    // restore that brings back older snapshots next to a waiting sweep's own).
    const rolledBack =
      watermark !== null &&
      ((!snapshotIds.has(watermark.reclaimed_snapshot_id) && !waitingPresent) ||
        (watermark.reclaimed_sequence !== null &&
          lastSequenceNumber < Number(watermark.reclaimed_sequence)));
    for (const done of finished) {
      // 'none': finished while the table had no snapshot; any later state may hold the subject.
      const intact =
        done.completed_snapshot_id === NO_SNAPSHOT
          ? current === undefined
          : done.reclaimed_snapshot_id !== null
            ? !rolledBack
            : ancestors.has(done.completed_snapshot_id);
      if (intact) continue;
      await admin.execute(
        `UPDATE log_archive_cold_sweeps SET state='pending',pass_started_at=NULL,cursor_day=-1,cursor_bucket=-1,cursor_path='',cursor_snapshot=NULL,completed_snapshot_id=NULL,reclaimed_snapshot_id=NULL,reclaimed_sequence=NULL,updated_at=${DB_NOW}
         WHERE id=? AND state='completed'`,
        [done.id]
      );
      summary.erasureReopened++;
    }
  }

  const purgesOpen = await admin.queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM log_archive_cold_sweeps
     WHERE cold_table_uuid=? AND kind='erasure' AND source_dataset=? AND reclaimed_snapshot_id IS NULL`,
    [deps.coldTableUuid, COLD_TENANT_PURGE_DATASET],
    PRIMARY
  );
  summary.tenantPurgesOpen = Number(purgesOpen?.n ?? 0);

  // 1. Subject erasures: the job that asked for them completes only when its sweep does.
  const erasures = await admin.query<SweepRow>(
    `SELECT ${SWEEP_COLUMNS} FROM log_archive_cold_sweeps
     WHERE cold_table_uuid=? AND kind='erasure' AND state!='completed'
     ORDER BY created_at,id LIMIT ?`,
    [deps.coldTableUuid, MAX_ERASURE_SWEEPS_PER_RUN],
    PRIMARY
  );
  // A transfer batch that is planned but not committed may still land after this run: it could
  // carry a row the deny already covers, so no pass is declared finished while one is recent.
  const heldByTransfer = erasures.length
    ? Boolean(
        await admin.queryOne(
          `SELECT 1 FROM log_archive_cold_batches WHERE cold_table_uuid=? AND state='planned' AND updated_at>? LIMIT 1`,
          [deps.coldTableUuid, runStartedAt - COLD_SWEEP_PLANNED_BATCH_BARRIER_MS],
          PRIMARY
        )
      )
    : false;
  if (heldByTransfer && erasures.length > 0) {
    // No pass may run or continue while a transfer commit is unresolved: a row it adds later could
    // sit behind the cursor. Passes start over once the barrier has passed.
    summary.erasureHeldByTransfer = erasures.length;
    await admin.execute(
      `UPDATE log_archive_cold_sweeps SET state='pending',pass_started_at=NULL,cursor_day=-1,cursor_bucket=-1,cursor_path='',cursor_snapshot=NULL,updated_at=${DB_NOW}
       WHERE cold_table_uuid=? AND kind='erasure' AND state!='completed'`,
      [deps.coldTableUuid]
    );
  }
  for (const row of heldByTransfer ? [] : erasures) {
    if (now() > deadline) break;
    summary.erasureSweeps++;
    // A pass counts only if its whole run began after the deny: then no transfer that could still
    // have copied the subject's rows is in flight (transfer and sweep share one lease).
    let current = row;
    if (current.pass_started_at === null) {
      if (!(Number(current.denied_at) < runStartedAt)) continue;
      await admin.execute(
        `UPDATE log_archive_cold_sweeps SET state='sweeping',pass_started_at=?,cursor_day=-1,cursor_bucket=-1,cursor_path='',cursor_snapshot=NULL,updated_at=${DB_NOW} WHERE id=? AND pass_started_at IS NULL`,
        [runStartedAt, row.id]
      );
      current = {
        ...row,
        state: 'sweeping',
        pass_started_at: runStartedAt,
        cursor_day: -1,
        cursor_bucket: -1,
        cursor_path: '',
        cursor_snapshot: null,
        cursor_partition_hash: null,
      };
    }
    const bucket = await logArchiveTenantBucket(current.tenant_key!);
    const result = await pass(
      current,
      // A tenant purge is an erasure row whose dataset is the purge marker: every row of the tenant.
      current.source_dataset === COLD_TENANT_PURGE_DATASET
        ? { kind: 'tenant', tenantKey: current.tenant_key! }
        : {
            kind: 'subject',
            tenantKey: current.tenant_key!,
            sourceDataset: current.source_dataset!,
            subjectId: current.subject_id!,
          },
      (file) => file.bucket === bucket
    );
    summary.removedRows += result.removedRows;
    if (result.reachedEnd) {
      // Only the run that still holds the lease, and only the pass it began, may finish the sweep.
      await assertLease();
      await admin.execute(
        `UPDATE log_archive_cold_sweeps SET state='completed',cursor_day=?,cursor_bucket=?,cursor_path=?,cursor_snapshot=?,completed_snapshot_id=?,reclaimed_snapshot_id=?,reclaimed_sequence=?,removed_rows=removed_rows+?,updated_at=${DB_NOW} WHERE id=? AND state='sweeping' AND pass_started_at=?`,
        [
          result.cursor.day,
          result.cursor.bucket,
          result.cursor.path,
          result.snapshot ?? null,
          result.snapshot ?? NO_SNAPSHOT,
          null,
          null,
          result.unsavedRows,
          row.id,
          current.pass_started_at,
        ]
      );
      summary.erasureCompleted++;
    }
  }

  // 2. Expired rows: one repeating cycle per cold table.
  if (now() <= deadline && budget.rewrites < COLD_SWEEP_MAX_REWRITES_PER_RUN) {
    const expiry = await ensureExpirySweep(admin, deps.coldTableUuid, runStartedAt);
    if (expiry) {
      summary.expiryRan = true;
      const nowMs = now();
      const result = await pass(
        expiry,
        { kind: 'expired', nowMs },
        // `expiresAtMin` null: no row of the file expires. Unknown or already passed: look.
        (file) =>
          file.expiresAtMin === undefined ||
          (file.expiresAtMin !== null && file.expiresAtMin <= nowMs)
      );
      summary.removedRows += result.removedRows;
      if (result.reachedEnd) {
        await assertLease();
        await admin.execute(
          `UPDATE log_archive_cold_sweeps SET state='completed',removed_rows=removed_rows+?,updated_at=${DB_NOW} WHERE id=? AND state='sweeping' AND pass_started_at=?`,
          [result.unsavedRows, expiry.id, expiry.pass_started_at]
        );
        summary.expiryCycleCompleted = true;
      }
    }
  }
  return summary;
}

async function saveProgress(
  admin: DatabaseAdapter,
  id: string,
  passStartedAt: number | null,
  cursor: Cursor,
  snapshot: string | undefined,
  partition: string | null,
  removed: number
): Promise<void> {
  await admin.execute(
    `UPDATE log_archive_cold_sweeps SET cursor_day=?,cursor_bucket=?,cursor_path=?,cursor_snapshot=?,cursor_partition_hash=?,removed_rows=removed_rows+?,updated_at=${DB_NOW} WHERE id=? AND state='sweeping' AND pass_started_at=?`,
    [
      cursor.day,
      cursor.bucket,
      cursor.path,
      snapshot ?? null,
      partition,
      removed,
      id,
      passStartedAt,
    ]
  );
}

/** The repeating expiry sweep of one cold table, or undefined while the last cycle is recent. */
async function ensureExpirySweep(
  admin: DatabaseAdapter,
  coldTableUuid: string,
  runStartedAt: number
): Promise<SweepRow | undefined> {
  const id = `cold-expiry:${coldTableUuid}`;
  await admin.execute(
    `INSERT INTO log_archive_cold_sweeps(id,cold_table_uuid,kind,state,created_at,updated_at)
     VALUES(?,?,'expiry','pending',${DB_NOW},${DB_NOW}) ON CONFLICT(id) DO NOTHING`,
    [id, coldTableUuid]
  );
  const row = await admin.queryOne<SweepRow>(
    `SELECT ${SWEEP_COLUMNS} FROM log_archive_cold_sweeps WHERE id=?`,
    [id],
    PRIMARY
  );
  if (!row) throw new Error('log_archive_cold_sweep_missing');
  const restart = {
    state: 'sweeping' as const,
    pass_started_at: runStartedAt,
    cursor_day: -1,
    cursor_bucket: -1,
    cursor_path: '',
    cursor_snapshot: null,
  };
  if (row.state === 'completed') {
    if (runStartedAt - row.updated_at < COLD_EXPIRY_CYCLE_INTERVAL_MS) return undefined;
    await admin.execute(
      `UPDATE log_archive_cold_sweeps SET state='sweeping',pass_started_at=?,cursor_day=-1,cursor_bucket=-1,cursor_path='',cursor_snapshot=NULL,updated_at=${DB_NOW} WHERE id=? AND state='completed'`,
      [runStartedAt, id]
    );
    return { ...row, ...restart };
  }
  if (row.state === 'pending') {
    await admin.execute(
      `UPDATE log_archive_cold_sweeps SET state='sweeping',pass_started_at=?,updated_at=${DB_NOW} WHERE id=? AND state='pending'`,
      [runStartedAt, id]
    );
    return { ...row, state: 'sweeping', pass_started_at: runStartedAt };
  }
  return row;
}
