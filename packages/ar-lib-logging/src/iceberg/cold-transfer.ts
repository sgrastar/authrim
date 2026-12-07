import { COLD_WRITER_LIMITS, type ColdBatchInput } from './cold-writer.js';
import { COLD_KEY_SET_MAX, coldRowKey } from './cold-keys.js';
import type { LogArchiveRecord } from './schema.js';
import { logArchiveTenantBucket } from './tenant-bucket.js';
import { canonicalRow, digest, type IcebergBatchReceipt } from './writer.js';

const DAY_MS = 86_400_000;
/** One chunk stays well inside the writer's own input budget (it refuses more). */
const CHUNK_BYTES = Math.floor(COLD_WRITER_LIMITS.maxInputBytes * 0.75);

/** A tenant x dataset whose rows may sit in the hot table. */
export interface ColdTransferScope {
  /** Stable, sortable; the resume cursor of a day. */
  id: string;
  tenantKey: string;
  sourceDataset: string;
}

export interface ColdTransferMarker {
  state: 'copying' | 'complete';
  rowsExpected: number;
  cursor: string;
}

export interface ColdTransferPorts {
  /** Scopes after `afterId`, in id order. */
  scopes(afterId: string, limit: number): Promise<ColdTransferScope[]>;
  /**
   * The rows of the scope with `event_at` in the day that are not expired, in batches that each
   * fit in memory (erasure and publication are checked by `recheck`, only for rows that are about
   * to be appended, to keep the number of queries down). Stops early,
   * without error, once `deadline` has passed. Throws when it cannot read the rest.
   */
  readHotDay(
    scope: ColdTransferScope,
    dayStartMs: number,
    deadline: number
  ): AsyncIterable<LogArchiveRecord[]>;
  /**
   * Checked again right before rows are appended: the subset that is still eligible (a subject may
   * have been erased, or a row may have expired, since it was read).
   */
  recheck(scope: ColdTransferScope, rows: readonly LogArchiveRecord[]): Promise<LogArchiveRecord[]>;
  /** Keys the cold table already holds for one bucket and day. */
  coldKeys(bucket: number, dayStartMs: number): Promise<ReadonlySet<string>>;
  /** Rows the cold table holds for the day over every bucket. */
  coldDayCount(dayStartMs: number): Promise<number>;
  /** `storageGeneration` is the one every row of the chunk carries (it is part of the row's AAD). */
  appendChunk(input: ColdBatchInput & { storageGeneration: string }): Promise<IcebergBatchReceipt>;
  /** Throws once the run's lease is lost. */
  assertFence(): Promise<void>;
  fenceToken(): string;
  markers: {
    begin(dayStartMs: number): Promise<ColdTransferMarker>;
    progress(dayStartMs: number, cursor: string, rowsExpected: number): Promise<void>;
    complete(dayStartMs: number, rowsExpected: number): Promise<void>;
    /**
     * A late-row pass over a complete day finished; the cold table holds `coldRows` rows of the day.
     * The total is read from the cold table, not added up from this pass, so a pass that was cut
     * after it appended (and so finds those rows present next time) cannot leave it short.
     */
    recopied(dayStartMs: number, coldRows: number): Promise<void>;
  };
}

export type ColdTransferDayResult =
  | { status: 'complete'; rowsExpected: number; appended: number; alreadyPresent: number }
  | { status: 'partial'; rowsExpected: number; appended: number; alreadyPresent: number }
  /** The cold table holds fewer rows than were read: the marker stays `copying`. */
  | {
      status: 'mismatch';
      rowsExpected: number;
      coldRows: number;
      appended: number;
      alreadyPresent: number;
    };

const SCOPE_PAGE = 16;
/**
 * Budget units one scope costs: at least two D1 queries (lease check, progress write), more with
 * chunks and the journal. With a run budget of 20,000 units this caps empty scopes at 400 (~800
 * queries) and checked rows at ~320 queries, under D1's 1,000 per invocation with room to finish.
 */
export const COLD_TRANSFER_SCOPE_COST = 50;

/**
 * Copies one UTC day from the hot table to the cold table. Safe to run again at any time, also on
 * a day that is already complete (it appends only what is missing and checks the totals again):
 * the batch ids derive from the content, and rows already in the cold table are never appended.
 * The marker becomes `complete` once the cold table holds at least the rows read.
 *
 * `complete` means: every row that was in the hot table when its scope was read is in the cold
 * table. A row that reaches the hot table afterwards (a late delivery, a Core log published late)
 * is NOT covered by the run that completed the day. The transfer task looks for such rows again
 * (`recopy`: a pass over the hot data manifests committed since the day was read) for the last few
 * days; whoever relies on the cold copy of a day (a reader, a hot delete) must check that the day
 * has had such a pass (or run this function for the whole day again): it appends only the difference.
 */
export async function transferColdDay(
  ports: ColdTransferPorts,
  options: {
    dayStartMs: number;
    coldTableUuid: string;
    deadline: number;
    /**
     * Work left for this run, shared across days (D1 queries per invocation are capped). Each scope
     * costs `COLD_TRANSFER_SCOPE_COST` and each row sent through `recheck` one unit; the call stops
     * (partial) once it is used up.
     */
    budget?: { remaining: number };
    /**
     * A late-row pass over a day that is already complete: `readHotDay` is expected to yield only
     * what reached the hot table since the day was read. The marker stays complete (readers keep
     * the day on the cold side), nothing is checkpointed (a cut pass is simply run again), the cold
     * day total is not compared with what was read (it only covers this pass) but recorded, and `markers.recopied` is
     * called when the pass finishes.
     */
    recopy?: boolean;
  }
): Promise<ColdTransferDayResult> {
  const { dayStartMs } = options;
  if (!Number.isSafeInteger(dayStartMs) || dayStartMs < 0 || dayStartMs % DAY_MS !== 0)
    throw new Error('Invalid cold transfer day');
  const marker = await ports.markers.begin(dayStartMs);
  if (options.recopy && marker.state !== 'complete')
    throw new Error('Cold recopy needs a complete day');
  let cursor = marker.state === 'complete' ? '' : marker.cursor;
  let rowsExpected = marker.state === 'complete' ? 0 : marker.rowsExpected;
  let appended = 0;
  let alreadyPresent = 0;
  const cache = new Map<number, Set<string>>();
  let cachedKeys = 0;
  for (;;) {
    const scopes = await ports.scopes(cursor, SCOPE_PAGE);
    for (const scope of scopes) {
      if (Date.now() > options.deadline || (options.budget && options.budget.remaining <= 0))
        return { status: 'partial', rowsExpected, appended, alreadyPresent };
      if (options.budget) options.budget.remaining -= COLD_TRANSFER_SCOPE_COST;
      await ports.assertFence();
      let inScope = 0;
      let cut = false;
      for await (const batch of ports.readHotDay(scope, dayStartMs, options.deadline)) {
        if (Date.now() > options.deadline) {
          cut = true;
          break;
        }
        if (batch.length === 0) continue;
        const bucket = await logArchiveTenantBucket(scope.tenantKey);
        let known = cache.get(bucket);
        if (!known) {
          const loaded = await ports.coldKeys(bucket, dayStartMs);
          // Bounds what is held over all buckets: start over (re-reading as needed) when full.
          if (cachedKeys + loaded.size > COLD_KEY_SET_MAX) {
            cache.clear();
            cachedKeys = 0;
          }
          known = new Set(loaded);
          cache.set(bucket, known);
          cachedKeys += known.size;
        }
        const missing = batch.filter((row) => !known.has(coldRowKey(row)));
        alreadyPresent += batch.length - missing.length;
        inScope += batch.length - missing.length;
        for (const chunk of chunksOf(byGeneration(missing))) {
          if (
            Date.now() > options.deadline ||
            (options.budget !== undefined && options.budget.remaining <= 0)
          ) {
            cut = true;
            break;
          }
          // A subject can be erased (or a row expire) between the read and now, also while an
          // earlier chunk was being written: every chunk is checked again right before its append.
          if (options.budget) options.budget.remaining -= chunk.length;
          const eligible = await ports.recheck(scope, chunk);
          if (eligible.length === 0) continue;
          await ports.assertFence();
          const batchId = await chunkBatchId(options.coldTableUuid, dayStartMs, bucket, eligible);
          await ports.appendChunk({
            batchId,
            fence: ports.fenceToken(),
            bucket,
            dayStartMs,
            records: eligible,
            storageGeneration: eligible[0].storage_generation,
          });
          for (const row of eligible) known.add(coldRowKey(row));
          cachedKeys += eligible.length;
          appended += eligible.length;
          inScope += eligible.length;
          // What was appended counts against the key cache too: start over when it is full.
          if (cachedKeys > COLD_KEY_SET_MAX) {
            cache.clear();
            cachedKeys = 0;
          }
        }
        if (cut) break;
      }
      // A scope cut short is read again from its start next time; what was appended stays.
      // The reader also ends quietly at the deadline, so a late clock means rows may be unread.
      if (cut || Date.now() > options.deadline)
        return { status: 'partial', rowsExpected, appended, alreadyPresent };
      rowsExpected += inScope;
      cursor = scope.id;
      // Checkpoint per scope: everything up to here is in the cold table.
      if (!options.recopy) await ports.markers.progress(dayStartMs, cursor, rowsExpected);
    }
    if (scopes.length < SCOPE_PAGE) break;
  }
  if (options.recopy) {
    await ports.assertFence();
    await ports.markers.recopied(dayStartMs, await ports.coldDayCount(dayStartMs));
    return { status: 'complete', rowsExpected, appended, alreadyPresent };
  }
  // The cold table may hold MORE than was read (rows that expired or were erased after they were
  // copied are removed by the cold clean-up, not here); fewer means an append did not land.
  const coldRows = await ports.coldDayCount(dayStartMs);
  if (coldRows < rowsExpected) {
    // Rows the cold clean-up removed after they were copied (expired, erased) are also missing, so
    // the checkpoint is dropped and the day is read again: what is still due is copied again (keys
    // already in cold are skipped) and the count is rebuilt from what is eligible now.
    await ports.markers.progress(dayStartMs, '', 0);
    return { status: 'mismatch', rowsExpected, coldRows, appended, alreadyPresent };
  }
  await ports.assertFence();
  await ports.markers.complete(dayStartMs, rowsExpected);
  return { status: 'complete', rowsExpected, appended, alreadyPresent };
}

/** Stable sort by storage generation, so each chunk holds one (the writer pins it). */
function byGeneration(rows: readonly LogArchiveRecord[]): LogArchiveRecord[] {
  return [...rows].sort((a, b) =>
    a.storage_generation < b.storage_generation
      ? -1
      : a.storage_generation > b.storage_generation
        ? 1
        : 0
  );
}

function* chunksOf(rows: readonly LogArchiveRecord[]): Generator<LogArchiveRecord[]> {
  let chunk: LogArchiveRecord[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = new TextEncoder().encode(canonicalRow(row)).byteLength + 1;
    // A chunk has one storage generation (the writer pins it); rows are never rewritten to fit.
    if (
      chunk.length > 0 &&
      (chunk[0].storage_generation !== row.storage_generation ||
        chunk.length >= COLD_WRITER_LIMITS.maxRows ||
        bytes + size > CHUNK_BYTES)
    ) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(row);
    bytes += size;
  }
  if (chunk.length > 0) yield chunk;
}

/** Deterministic from the table, the partition and the exact rows: a retry reuses the same batch. */
async function chunkBatchId(
  coldTableUuid: string,
  dayStartMs: number,
  bucket: number,
  rows: readonly LogArchiveRecord[]
): Promise<string> {
  const keys = rows.map((row) => coldRowKey(row)).sort();
  const id = await digest(
    JSON.stringify([coldTableUuid, dayStartMs, bucket, rows[0].storage_generation, keys])
  );
  return `cold-${id.slice(0, 48)}`;
}
