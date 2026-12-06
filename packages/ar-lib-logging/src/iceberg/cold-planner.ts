import { fetchManifestEntries, icebergManifestList } from 'icebird/src/manifest.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import { digest } from './writer.js';
import { LOG_ARCHIVE_TENANT_BUCKET_COUNT } from './tenant-bucket.js';
import { IcebergBudgetError, type IcebergTableMetadata } from './types.js';

const DAY_MS = 86_400_000;

/** One live data file of the cold table, as recorded by the current snapshot. */
export interface ColdDataFile {
  path: string;
  bucket: number;
  /** UTC midnight of the day partition, in epoch milliseconds. */
  dayStartMs: number;
  sizeBytes: number;
  recordCount: number;
  /**
   * Lower bound of the file's non-null `expires_at` values (epoch ms). `null`: no row of the file
   * expires. Absent: unknown (no statistics), so the file must be read to know.
   */
  expiresAtMin?: number | null;
}

/** `expires_at` is field 9 of the archive schema. */
const EXPIRES_AT_FIELD_ID = 9;

function boundBytes(map: unknown, fieldId: number): Uint8Array | undefined {
  if (Array.isArray(map)) {
    const entry = (map as { key?: unknown; value?: unknown }[]).find(
      (candidate) => candidate && Number(candidate.key) === fieldId
    );
    return entry?.value instanceof Uint8Array ? entry.value : undefined;
  }
  if (map && typeof map === 'object') {
    const value = (map as Record<number, unknown>)[fieldId];
    return value instanceof Uint8Array ? value : undefined;
  }
  return undefined;
}

function countFor(map: unknown, fieldId: number): bigint | undefined {
  if (Array.isArray(map)) {
    const entry = (map as { key?: unknown; value?: unknown }[]).find(
      (candidate) => candidate && Number(candidate.key) === fieldId
    );
    return entry === undefined ? undefined : BigInt(entry.value as number | bigint | string);
  }
  if (map && typeof map === 'object') {
    const value = (map as Record<number, unknown>)[fieldId];
    return value === undefined ? undefined : BigInt(value as never);
  }
  return undefined;
}

/** `long` bounds are 8 little-endian bytes (Iceberg single-value serialization). */
function expiresAtMinOf(data: {
  lower_bounds?: unknown;
  value_counts?: unknown;
  null_value_counts?: unknown;
  record_count: unknown;
}): number | null | undefined {
  const lower = boundBytes(data.lower_bounds, EXPIRES_AT_FIELD_ID);
  if (lower && lower.byteLength === 8) {
    const value = new DataView(lower.buffer, lower.byteOffset, 8).getBigInt64(0, true);
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
  }
  // No bound is recorded when every value is null.
  const nulls = countFor(data.null_value_counts, EXPIRES_AT_FIELD_ID);
  if (nulls !== undefined && nulls === BigInt(data.record_count as never)) return null;
  return undefined;
}

export interface ColdCompactionConfig {
  /** Files below this size are candidates to be merged. */
  smallFileBytes: number;
  /** A partition needs at least this many small files before it is merged (open day). */
  minFiles: number;
  /** A closed day (see `closedDayLagDays`) is merged from this many small files. */
  minFilesClosedDay: number;
  /** A day counts as closed once its midnight is at least this many days old. */
  closedDayLagDays: number;
  /** Upper bound of the parquet bytes merged by a single rewrite (memory budget). */
  maxSetBytes: number;
  /** Upper bound of rows in a single rewrite (the reader's row budget). */
  maxSetRows: number;
  /** Upper bound of files in a single rewrite (the rewrite object budget). */
  maxSetFiles: number;
  /** Upper bound of sets planned per run. */
  maxSets: number;
}

/** Safe defaults. Measured limits: see `COLD_WRITER_LIMITS` (Workers memory is the binding constraint). */
export const COLD_COMPACTION_DEFAULTS: Readonly<ColdCompactionConfig> = Object.freeze({
  smallFileBytes: 2 * 1024 * 1024,
  minFiles: 8,
  minFilesClosedDay: 2,
  closedDayLagDays: 2,
  maxSetBytes: 5 * 1024 * 1024,
  maxSetRows: 40_000,
  maxSetFiles: 8,
  maxSets: 40,
});

export const COLD_COMPACTION_BOUNDS: Readonly<
  Record<keyof ColdCompactionConfig, readonly [number, number]>
> = Object.freeze({
  smallFileBytes: [64 * 1024, 4 * 1024 * 1024],
  minFiles: [2, 64],
  minFilesClosedDay: [2, 64],
  closedDayLagDays: [0, 30],
  maxSetBytes: [256 * 1024, 5 * 1024 * 1024],
  maxSetRows: [1000, 40_000],
  maxSetFiles: [2, 8],
  maxSets: [1, 200],
});

/** Returns a validated, fully populated configuration. A value outside its bound is an error, not clamped. */
export function resolveColdCompactionConfig(
  override: Partial<ColdCompactionConfig> = {}
): ColdCompactionConfig {
  const merged: ColdCompactionConfig = { ...COLD_COMPACTION_DEFAULTS, ...override };
  for (const key of Object.keys(COLD_COMPACTION_BOUNDS) as (keyof ColdCompactionConfig)[]) {
    const [low, high] = COLD_COMPACTION_BOUNDS[key];
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value < low || value > high)
      throw new Error(`Invalid cold compaction setting: ${key}`);
  }
  return merged;
}

/** Rows per output file of a merge (also the ceiling of a single appended chunk). */
export const COLD_COMPACTION_TARGET_FILE_ROWS = 10_000;

export interface ColdCompactionSet {
  bucket: number;
  dayStartMs: number;
  /** Sorted by path so the set (and the batch ID derived from it) is deterministic. */
  files: readonly ColdDataFile[];
  totalBytes: number;
  totalRecords: number;
}

/**
 * Chooses which small files to merge. Pure: no I/O, so it is cheap to test exhaustively.
 * Only files of the same (bucket, day) are ever merged, because a rewrite keeps the partition.
 */
export function planColdCompaction(
  files: readonly ColdDataFile[],
  now: number,
  override: Partial<ColdCompactionConfig> = {}
): ColdCompactionSet[] {
  const config = resolveColdCompactionConfig(override);
  const groups = new Map<string, ColdDataFile[]>();
  for (const file of files) {
    if (file.sizeBytes >= config.smallFileBytes) continue;
    const key = `${file.bucket}:${file.dayStartMs}`;
    const list = groups.get(key);
    if (list) list.push(file);
    else groups.set(key, [file]);
  }
  const sets: ColdCompactionSet[] = [];
  // Oldest days first: they are closed (no more appends expected) and converge for good.
  const ordered = [...groups.values()].sort((a, b) => {
    const left = a[0];
    const right = b[0];
    return left.dayStartMs - right.dayStartMs || left.bucket - right.bucket;
  });
  for (const group of ordered) {
    const first = group[0];
    const closed = first.dayStartMs + (config.closedDayLagDays + 1) * DAY_MS <= now;
    const threshold = closed ? config.minFilesClosedDay : config.minFiles;
    if (group.length < threshold) continue;
    // Smallest first: they are the cheapest to merge and the most numerous.
    const queue = [...group].sort(
      (a, b) => a.sizeBytes - b.sizeBytes || (a.path < b.path ? -1 : 1)
    );
    let current: ColdDataFile[] = [];
    let bytes = 0;
    let rows = 0;
    const flush = () => {
      // Only plan a merge that strictly reduces the file count; otherwise it would rewrite the same
      // rows into as many files again on every run.
      const outputs = Math.ceil(rows / COLD_COMPACTION_TARGET_FILE_ROWS);
      if (current.length >= 2 && outputs < current.length && sets.length < config.maxSets) {
        const members = [...current].sort((a, b) =>
          a.path < b.path ? -1 : a.path > b.path ? 1 : 0
        );
        sets.push({
          bucket: first.bucket,
          dayStartMs: first.dayStartMs,
          files: members,
          totalBytes: bytes,
          totalRecords: members.reduce((sum, file) => sum + file.recordCount, 0),
        });
      }
      current = [];
      bytes = 0;
      rows = 0;
    };
    for (const file of queue) {
      if (
        current.length > 0 &&
        (bytes + file.sizeBytes > config.maxSetBytes ||
          rows + file.recordCount > config.maxSetRows ||
          current.length >= config.maxSetFiles)
      )
        flush();
      current.push(file);
      bytes += file.sizeBytes;
      rows += file.recordCount;
    }
    flush();
    if (sets.length >= config.maxSets) break;
  }
  return sets;
}

/**
 * Deterministic identity of one merge: the same input set on the same base snapshot always yields
 * the same ID and digest, so a retry after an unknown commit outcome can recognise its own snapshot.
 */
export async function coldCompactionIdentity(
  set: ColdCompactionSet,
  baseSnapshotId: string
): Promise<{ batchId: string; batchDigest: string }> {
  const batchDigest = await digest(
    JSON.stringify([
      'cold-compaction-v1',
      baseSnapshotId,
      set.bucket,
      set.dayStartMs,
      set.files.map((file) => [file.path, file.sizeBytes, file.recordCount]),
    ])
  );
  return { batchId: `cold_rm_${batchDigest.slice(0, 48)}`, batchDigest };
}

const MAX_LISTED_FILES = 20_000;

/**
 * Reads only the manifest LIST and refuses what cannot be bounded before any manifest is decoded:
 * no manifest list (icebird would decode inline manifests while listing), a missing count (it would
 * read as zero), or more entries than the budget (deleted entries still cost memory to decode).
 */
export async function inspectColdManifestList(
  metadata: IcebergTableMetadata,
  resolver: NonNullable<Parameters<typeof icebergManifestList>[0]['resolver']>
) {
  const current = metadata.snapshots?.find(
    (candidate) => String(candidate['snapshot-id']) === String(metadata['current-snapshot-id'])
  );
  if (!current?.['manifest-list']) throw new Error('Cold table snapshot has no manifest list');
  const { snapshot, manifests: listed } = await icebergManifestList({ metadata, resolver });
  if (!snapshot['manifest-list']) throw new Error('Cold table snapshot has no manifest list');
  let entryCount = 0;
  for (const manifest of listed) {
    const counts = [
      manifest.added_files_count,
      manifest.existing_files_count,
      manifest.deleted_files_count,
    ].map(Number);
    if (counts.some((value) => !Number.isSafeInteger(value) || value < 0))
      throw new Error('Cold manifest list entry has no usable file counts');
    entryCount += counts[0] + counts[1] + counts[2];
    if (entryCount > MAX_LISTED_FILES)
      throw new IcebergBudgetError('Cold file list budget exceeded');
  }
  return { listed, entryCount };
}

/** Identity of a manifest rewrite based on one snapshot of one table (idempotent across retries). */
export async function coldManifestRewriteIdentity(
  tableUuid: string,
  baseSnapshotId: string
): Promise<{ batchId: string; batchDigest: string }> {
  const batchDigest = await digest(
    JSON.stringify(['cold-manifest-rewrite-v1', tableUuid, baseSnapshotId])
  );
  return { batchId: `cold_mf_${batchDigest.slice(0, 48)}`, batchDigest };
}

/**
 * Lists the live data files of the current snapshot. This decodes every manifest entry, so it is
 * bounded: a table past `MAX_LISTED_FILES` entries is refused rather than risking the Worker.
 * (Entries only; no data file is opened.)
 */
export async function listColdDataFiles(options: {
  metadata: IcebergTableMetadata;
  resolver: NonNullable<Parameters<typeof icebergManifestList>[0]['resolver']>;
}): Promise<ColdDataFile[]> {
  const metadata = inspectLogArchiveColdTable(options.metadata);
  if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0) return [];
  const { listed } = await inspectColdManifestList(metadata, options.resolver);
  const manifests = await Promise.all(
    listed.map(async (manifest) => ({
      entries: await fetchManifestEntries(manifest, options.resolver),
    }))
  );
  const files: ColdDataFile[] = [];
  for (const manifest of manifests) {
    for (const entry of manifest.entries) {
      // status 2 = deleted; only live entries (existing/added) are files of the snapshot.
      if (entry.status === 2) continue;
      const data = entry.data_file;
      // The cold table is append-only. A delete file would make the physical input row count differ
      // from the rewrite's live output, so merging is refused rather than guessed.
      if (data.content !== 0)
        throw new Error('Cold table has delete files; compaction unsupported');
      if (data.file_format.toLowerCase() !== 'parquet')
        throw new Error('Unexpected cold data file shape');
      if (files.length >= MAX_LISTED_FILES)
        throw new IcebergBudgetError('Cold file list budget exceeded');
      const partition = data.partition;
      const bucket = Number(partition.tenant_bucket);
      // Days since 1970-01-01. Another writer's manifest may carry an Avro date as a Date.
      const raw = partition.event_day;
      const day = raw instanceof Date ? Math.floor(raw.getTime() / DAY_MS) : Number(raw);
      if (
        !Number.isInteger(bucket) ||
        bucket < 0 ||
        bucket >= LOG_ARCHIVE_TENANT_BUCKET_COUNT ||
        !Number.isSafeInteger(day)
      )
        throw new Error('Unexpected cold partition value');
      files.push({
        path: data.file_path,
        bucket,
        dayStartMs: day * DAY_MS,
        sizeBytes: Number(data.file_size_in_bytes),
        recordCount: Number(data.record_count),
        ...(expiresAtMinOf(data) !== undefined ? { expiresAtMin: expiresAtMinOf(data) } : {}),
      });
    }
  }
  return files;
}
