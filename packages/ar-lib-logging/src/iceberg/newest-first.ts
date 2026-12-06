import type { fetchManifestEntries } from 'icebird/src/manifest.js';
import type { safeReadResolver } from './read-buffer.js';
import { LOG_ARCHIVE_FIELDS, type LogArchiveRecord } from './schema.js';
import { IcebergBudgetError, type IcebergTableMetadata } from './types.js';

/**
 * Planning half of newest-first paging (no row reads, no cursor): decides in which order the
 * data files of one snapshot should be opened, and which rows read so far may already be shown.
 *
 * Correctness rests on one ceiling per file, `fileUpperBound`: no row of that file has an
 * `event_at` above it. Column statistics are never used (Pipeline manifests can omit rows).
 * A row is "settled" once its `event_at` is above the ceiling of every file not yet read, so
 * nothing unread can sort before it. Reading stops as soon as enough rows are settled.
 */

type Manifest = Parameters<typeof fetchManifestEntries>[0];
type ManifestEntry = Awaited<ReturnType<typeof fetchManifestEntries>>[number];
const DAY_MS = 86_400_000;

export interface NewestFirstFile {
  /** Where `readSnapshotPage({ startPosition })` finds this data file. */
  manifest: number;
  entry: number;
  path: string;
  fileSize: number;
  recordCount: number;
  /** Ingest day (days since epoch) from the DAY partition; null when the spec has none. */
  partitionDay: number | null;
  /** Commit time (ms) of the snapshot that added the file; null when that snapshot expired. */
  committedAtMs: number | null;
  /** No row of this file has an `event_at` above this value. Infinity when nothing bounds it. */
  upperBoundMs: number;
}

/**
 * Both bounds are true ceilings, so their minimum is too: a row is ingested at or after its
 * event (`event_at`), the file is committed after the ingest, and the ingest day ends at the
 * next UTC midnight. A rewritten (compacted) file has a newer commit time, which only loosens
 * the ceiling. `skewMs` covers the clock difference between the Worker that stamps `event_at`
 * and the provider that stamps ingest time.
 */
export function fileUpperBound(
  file: Pick<NewestFirstFile, 'partitionDay' | 'committedAtMs'>,
  skewMs: number
): number {
  if (!Number.isSafeInteger(skewMs) || skewMs < 0) throw new Error('Invalid newest-first skew');
  const bounds: number[] = [];
  if (file.partitionDay !== null) bounds.push((file.partitionDay + 1) * DAY_MS);
  if (file.committedAtMs !== null) bounds.push(file.committedAtMs);
  return bounds.length ? Math.min(...bounds) + skewMs : Number.POSITIVE_INFINITY;
}

function partitionDayOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint' && value >= -(2n ** 53n) && value <= 2n ** 53n)
    return Number(value);
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return Math.floor(value.getTime() / DAY_MS);
  return null;
}

/** Name of the DAY partition field of a spec, or null when the spec has none. */
function dayFieldName(metadata: IcebergTableMetadata, specId: number): string | null {
  const spec = metadata['partition-specs'].find((item) => item['spec-id'] === specId);
  const field = spec?.fields.length === 1 ? spec.fields[0] : undefined;
  return field && field.transform === 'day' ? field.name : null;
}

export interface NewestFirstCollectOptions {
  metadata: IcebergTableMetadata;
  snapshotId: string;
  resolver: ReturnType<typeof safeReadResolver>;
  skewMs: number;
  /** Files whose ceiling is below this event time cannot hold a row of the window. */
  eventAtFrom?: number;
  /** Refuse (never truncate) when more candidate files than this remain after pruning. */
  maxFiles: number;
  /** Start fetching up to this many data manifests ahead of the one being read (same order,
   * same budgets as a serial pass, never more than the resolver's concurrency at once). */
  manifestLookahead?: number;
}

/**
 * One pass over the manifest list of a snapshot: the data files that may hold rows of the
 * window, newest ceiling first (ties keep manifest order). Costs one metadata read per
 * manifest plus the list, once, instead of re-reading the list for every file. Delete files are
 * not collected here; the page reader still applies them when it opens a file.
 */
export async function collectNewestFirstFiles(
  options: NewestFirstCollectOptions
): Promise<NewestFirstFile[]> {
  const snapshot = options.metadata.snapshots?.find(
    (item) => String(item['snapshot-id']) === options.snapshotId
  );
  if (!snapshot?.['manifest-list']) throw new Error('Archive snapshot requires a v2 manifest list');
  const committedAt = new Map<string, number>();
  for (const item of options.metadata.snapshots ?? [])
    committedAt.set(String(item['snapshot-id']), item['timestamp-ms']);
  const files: NewestFirstFile[] = [];
  let manifestIndex = -1;
  const lookahead = Math.max(0, Math.floor(options.manifestLookahead ?? 0));
  for await (const listBatch of options.resolver.avroBatches(snapshot['manifest-list'])) {
    for (let at = 0; at < listBatch.records.length; at++) {
      const raw = listBatch.records[at];
      options.resolver.check();
      manifestIndex++;
      const manifest = raw as Manifest;
      if (
        !manifest ||
        typeof manifest.manifest_path !== 'string' ||
        ![0, 1].includes(manifest.content)
      )
        throw new Error('Invalid archive manifest list record');
      if (manifest.content !== 0) continue;
      const specId = manifest.partition_spec_id ?? 0;
      const dayName = dayFieldName(options.metadata, specId);
      // Every data manifest of the list is read in order, so the next ones can start now.
      for (
        let next = at + 1, ahead = 0;
        next < listBatch.records.length && ahead < lookahead - 1;
        next++
      ) {
        const candidate = listBatch.records[next] as Manifest;
        if (!candidate || typeof candidate.manifest_path !== 'string' || candidate.content !== 0)
          continue;
        options.resolver.prefetchAvro(candidate.manifest_path, candidate.manifest_length);
        ahead++;
      }
      let entryIndex = -1;
      for await (const batch of options.resolver.avroBatches(
        manifest.manifest_path,
        manifest.manifest_length
      )) {
        for (const value of batch.records) {
          entryIndex++;
          const entry = value as ManifestEntry;
          if (!entry || ![0, 1, 2].includes(entry.status) || !entry.data_file)
            throw new Error('Invalid archive manifest entry');
          // Same check as the page reader, before any skip: an entry it would refuse must not
          // be silently pruned or left unread here.
          if (
            entry.status !== 1 &&
            (entry.sequence_number === undefined || entry.file_sequence_number === undefined)
          )
            throw new Error('Archive manifest entry missing sequence numbers');
          if (entry.status === 2) continue;
          const data = entry.data_file;
          if (data.content !== 0) throw new Error('Invalid data manifest content');
          if (data.file_format.toLowerCase() !== 'parquet')
            throw new Error('Unsupported archive data format');
          const count = Number(data.record_count);
          if (!Number.isSafeInteger(count) || count < 0)
            throw new Error('Invalid archive data-file row count');
          const owner = entry.snapshot_id ?? manifest.added_snapshot_id;
          const file: NewestFirstFile = {
            manifest: manifestIndex,
            entry: entryIndex,
            path: data.file_path,
            fileSize: Number(data.file_size_in_bytes),
            recordCount: count,
            partitionDay: dayName === null ? null : partitionDayOf(data.partition?.[dayName]),
            committedAtMs: owner == null ? null : (committedAt.get(String(owner)) ?? null),
            upperBoundMs: 0,
          };
          file.upperBoundMs = fileUpperBound(file, options.skewMs);
          if (options.eventAtFrom !== undefined && file.upperBoundMs < options.eventAtFrom)
            continue;
          if (files.length >= options.maxFiles)
            throw new IcebergBudgetError('Archive newest-first file budget exceeded');
          files.push(file);
        }
      }
    }
  }
  // Array.prototype.sort is stable: equal ceilings stay in manifest order.
  return files.sort((a, b) => b.upperBoundMs - a.upperBoundMs);
}

/** Which files are still unread, and so how high an unread row can sort. */
export class NewestFirstPlan {
  private readonly done: boolean[];
  private handedOut = 0;
  private lowestUnread = 0;
  /** `files` must be ordered by descending ceiling, as `collectNewestFirstFiles` returns them. */
  constructor(readonly files: readonly NewestFirstFile[]) {
    for (let i = 1; i < files.length; i++)
      if (files[i].upperBoundMs > files[i - 1].upperBoundMs)
        throw new Error('Newest-first files are not ordered');
    this.done = files.map(() => false);
  }
  /** The next files to open, in order; they stay unread until `markRead`. */
  take(count: number): { index: number; file: NewestFirstFile }[] {
    const out: { index: number; file: NewestFirstFile }[] = [];
    while (out.length < count && this.handedOut < this.files.length) {
      out.push({ index: this.handedOut, file: this.files[this.handedOut] });
      this.handedOut++;
    }
    return out;
  }
  markRead(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.files.length || this.done[index])
      throw new Error('Invalid newest-first file index');
    if (index >= this.handedOut) throw new Error('Newest-first file was not handed out');
    this.done[index] = true;
    while (this.lowestUnread < this.files.length && this.done[this.lowestUnread])
      this.lowestUnread++;
  }
  /** Highest `event_at` any unread file may still hold; -Infinity once every file is read. */
  get frontier(): number {
    return this.lowestUnread >= this.files.length
      ? Number.NEGATIVE_INFINITY
      : this.files[this.lowestUnread].upperBoundMs;
  }
  get exhausted(): boolean {
    return this.lowestUnread >= this.files.length;
  }
}

export interface NewestFirstPosition {
  at: number;
  id: string;
}
export type NewestFirstPage =
  | { state: 'ready'; rows: LogArchiveRecord[]; hasMore: boolean }
  /** Not enough rows are settled yet: read more files, or fail. Never a short page. */
  | { state: 'need_more' };

const sameContent = (a: LogArchiveRecord, b: LogArchiveRecord): boolean =>
  LOG_ARCHIVE_FIELDS.every(
    ({ name }) =>
      ['detail_ciphertext', 'detail_key_version', 'storage_generation', 'ingested_at'].includes(
        name
      ) || a[name] === b[name]
  );
const logicalKey = (row: LogArchiveRecord) =>
  JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
/** Newest first: `event_at` then event id, both descending. */
const newer = (a: NewestFirstPosition, b: NewestFirstPosition): number =>
  b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * Rows read so far, de-duplicated by logical event. `page` hands out a page only when the rows
 * above the plan's frontier already include the page and one more (so `hasMore` is exact).
 */
export class NewestFirstRows {
  private readonly rows = new Map<string, LogArchiveRecord>();
  constructor(
    /** Rows at or after this position (a previous page's last row) are not wanted. */
    private readonly after?: NewestFirstPosition,
    /** Duplicates are free; distinct retained rows are bounded. */
    private readonly maxRows = 10_000
  ) {}
  /** Order and `after` use `event_at` and id only, so every row must share one scope. */
  private scope?: string;
  add(rows: readonly LogArchiveRecord[]): void {
    for (const row of rows) {
      const scope = JSON.stringify([row.tenant_key, row.source_dataset]);
      this.scope ??= scope;
      if (scope !== this.scope) throw new Error('Newest-first rows span more than one dataset');
      if (this.after && newer({ at: row.event_at, id: row.event_id }, this.after) <= 0) continue;
      const key = logicalKey(row);
      const old = this.rows.get(key);
      if (old) {
        if (!sameContent(old, row)) throw new Error('Archive event identity collision');
        continue;
      }
      if (this.rows.size >= this.maxRows)
        throw new IcebergBudgetError('Archive materialized row budget exceeded');
      this.rows.set(key, row);
    }
  }
  page(limit: number, frontier: number): NewestFirstPage {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid newest-first limit');
    const sorted = [...this.rows.values()].sort((a, b) =>
      newer({ at: a.event_at, id: a.event_id }, { at: b.event_at, id: b.event_id })
    );
    // A tie with the frontier is unsettled: an unread row of equal time may have a larger id.
    let settled = 0;
    while (settled < sorted.length && sorted[settled].event_at > frontier) settled++;
    if (settled > limit) return { state: 'ready', rows: sorted.slice(0, limit), hasMore: true };
    // Rows are exact once nothing unread can sort ahead of them.
    if (frontier === Number.NEGATIVE_INFINITY)
      return { state: 'ready', rows: sorted.slice(0, limit), hasMore: sorted.length > limit };
    return { state: 'need_more' };
  }
}
