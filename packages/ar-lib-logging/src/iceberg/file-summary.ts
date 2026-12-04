import { readFlatFileWindow } from './flat-reader.js';
import type { safeReadResolver } from './read-buffer.js';
import type { inspectLogArchiveTable } from './physical-schema.js';

/**
 * What a cursor page needs to know about one immutable data file for one tenant and dataset:
 * the lowest `event_at` among ALL its physical rows (deleted and expired rows included) and how
 * many rows that is. Counting every physical row keeps the minimum a true lower bound under any
 * snapshot, window or filter, so a later page may rely on it without re-reading the file.
 * A file with no row of the scope has `rows: 0` and `minEventAt: null`.
 */
export interface FileSummary {
  minEventAt: number | null;
  rows: number;
}

/**
 * A best-effort cache of file summaries. The reader never depends on it: a failed or empty lookup
 * means "read the file", and a failed write is ignored. Implementations should expire entries
 * quickly and must key them by the same string the reader passes.
 */
export interface FileSummaryStore {
  get(keys: readonly string[]): Promise<Map<string, FileSummary>>;
  put(entries: ReadonlyMap<string, FileSummary>): Promise<void>;
}

/** Data files are immutable, so path + size + row count identify one across snapshots. */
export function fileSummaryKey(
  file: { path: string; fileSize: number; recordCount: number },
  tenantKey: string,
  sourceDataset: string
): string {
  return JSON.stringify([file.path, file.fileSize, file.recordCount, tenantKey, sourceDataset]);
}

/** A stored value is untrusted input: anything malformed is treated as absent. */
export function validFileSummary(value: unknown, recordCount: number): FileSummary | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { minEventAt, rows } = value as Record<string, unknown>;
  if (typeof rows !== 'number' || !Number.isSafeInteger(rows) || rows < 0 || rows > recordCount)
    return undefined;
  if (rows === 0) return minEventAt === null ? { minEventAt: null, rows } : undefined;
  if (typeof minEventAt !== 'number' || !Number.isSafeInteger(minEventAt)) return undefined;
  return { minEventAt, rows };
}

/** True when no row of the file can be strictly older than `afterAt`. Ties stay readable. */
export function summaryExcludes(summary: FileSummary, afterAt: number): boolean {
  return summary.rows === 0 || (summary.minEventAt !== null && summary.minEventAt > afterAt);
}

const WINDOW_ROWS = 10_000;

/** Scans only the three columns it needs; every request and byte goes through `resolver`. */
export async function summarizeDataFile(options: {
  resolver: ReturnType<typeof safeReadResolver>;
  profile: ReturnType<typeof inspectLogArchiveTable>;
  file: { path: string; fileSize: number; recordCount: number };
  tenantKey: string;
  sourceDataset: string;
}): Promise<FileSummary> {
  const { resolver, profile, file } = options;
  const parquet = await resolver.openParquet(file.path, file.fileSize);
  if (Number(parquet.metadata.num_rows) !== file.recordCount)
    throw new Error('Archive file row count differs from manifest');
  let min: bigint | undefined;
  let rows = 0;
  for (let start = 0; start < file.recordCount; start += WINDOW_ROWS) {
    resolver.check();
    const window = await readFlatFileWindow({
      file: parquet,
      profile,
      rowStart: start,
      rowEnd: Math.min(file.recordCount, start + WINDOW_ROWS),
      projection: ['tenant_key', 'source_dataset', 'event_at'],
      transient: true,
    });
    for (const { values } of window.rows) {
      if (
        values.tenant_key !== options.tenantKey ||
        values.source_dataset !== options.sourceDataset
      )
        continue;
      const at = values.event_at;
      if (typeof at !== 'bigint') throw new Error('Archive summary row lacks event_at');
      rows++;
      if (min === undefined || at < min) min = at;
    }
  }
  if (min === undefined) return { minEventAt: null, rows: 0 };
  const minEventAt = Number(min);
  if (!Number.isSafeInteger(minEventAt) || BigInt(minEventAt) !== min)
    throw new Error('Archive timestamp exceeds safe milliseconds');
  return { minEventAt, rows };
}

/** All the time one read may spend on the optional cache (lookups, summaries and the write). */
export const FILE_SUMMARY_TOTAL_MS = 3000;

/** The promise's value, or undefined when it fails or takes longer than `ms` (never throws). */
export async function withinMs<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
