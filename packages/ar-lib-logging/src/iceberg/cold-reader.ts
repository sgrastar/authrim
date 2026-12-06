import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { COLD_COMPACTOR_LIMITS, wholeObjectResolver } from './cold-compactor.js';
import { listColdDataFiles, type ColdDataFile } from './cold-planner.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import {
  LOG_ARCHIVE_EQUALS_FIELDS,
  LOG_ARCHIVE_FIELDS,
  assertLogArchiveRecord,
  type LogArchiveEquals,
  type LogArchiveRecord,
} from './schema.js';
import { logArchiveTenantBucket } from './tenant-bucket.js';
import {
  IcebergBudgetError,
  type IcebergCatalogPort,
  type IcebergObjectStore,
  type IcebergTableMetadata,
} from './types.js';

const DAY_MS = 86_400_000;

/** The pinned snapshot is no longer in the table's history (it was expired). */
export class ColdSnapshotUnavailableError extends Error {
  constructor() {
    super('log_archive_cold_snapshot_unavailable');
    this.name = 'ColdSnapshotUnavailableError';
  }
}

export interface ColdSegmentReadInput {
  tenantKey: string;
  sourceDataset: string;
  /** Inclusive lower bound of `event_at` (ms). */
  fromMs?: number;
  /** Exclusive upper bound of `event_at` (ms). */
  toMs?: number;
  /** Only strictly older rows follow this position (event_at, then event_id, both descending). */
  after?: { at: number; id: string };
  /** Raw rows wanted; one more than this is looked for so `hasMore` is exact. */
  limit: number;
  equals?: LogArchiveEquals;
  /** Only this event (a detail lookup): applied before the row limit. */
  eventId?: string;
  /** Most data files, most bytes and the wall-clock deadline (epoch ms) this call may use. */
  budget: { maxFiles: number; maxBytes: number; deadline: number };
}

export interface ColdSegmentPage {
  /** Newest first, strictly older than `after`; expired rows are NOT dropped here. */
  records: LogArchiveRecord[];
  hasMore: boolean;
  filesRead: number;
  bytesRead: number;
}

export interface OpenedColdArchive {
  /** Null while the table has no snapshot (nothing has been copied yet). */
  snapshotId: string | null;
  /** Rows of one tenant, newest first, from the days this snapshot holds. */
  readSegment(input: ColdSegmentReadInput): Promise<ColdSegmentPage>;
}

/** Converts one cold Parquet row (event_at is a timestamp, the long columns are bigint). */
export function coldRowToRecord(value: unknown): LogArchiveRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid cold archive Parquet row');
  const row = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const field of LOG_ARCHIVE_FIELDS) {
    let item = row[field.name];
    if (field.name === 'event_at' && item instanceof Date) item = BigInt(item.getTime());
    if (field.type === 'long' && typeof item === 'bigint') {
      const number = Number(item);
      if (!Number.isSafeInteger(number) || BigInt(number) !== item)
        throw new Error('Archive timestamp exceeds safe milliseconds');
      normalized[field.name] = number;
    } else {
      normalized[field.name] = item;
    }
  }
  assertLogArchiveRecord(normalized);
  return normalized;
}

function newestFirst(a: LogArchiveRecord, b: LogArchiveRecord): number {
  return b.event_at - a.event_at || (a.event_id < b.event_id ? 1 : -1);
}

function equalsMatch(record: LogArchiveRecord, equals: LogArchiveEquals | undefined): boolean {
  if (!equals) return true;
  return LOG_ARCHIVE_EQUALS_FIELDS.every((field) => {
    const values = equals[field];
    if (!values) return true;
    const value = record[field];
    return typeof value === 'string' && values.includes(value);
  });
}

/** Strictly older than `after` in (event_at desc, event_id desc) order. */
function olderThan(record: LogArchiveRecord, after: { at: number; id: string } | undefined) {
  if (!after) return true;
  return record.event_at < after.at || (record.event_at === after.at && record.event_id < after.id);
}

/**
 * Read-only access to the cold table for the log views. The table is partitioned by
 * identity(tenant_bucket) x day(event_at), so one tenant's day is found from the manifests alone
 * and only that bucket's files of that day are opened (whole files; the cold table holds files of
 * at most ~8 MiB). Every row is still matched on tenant_key, so a bucket shared with other
 * tenants never leaks a row. The table is the one the caller pinned (uuid, schema, fingerprint);
 * this class only adds the snapshot pin.
 */
export class ColdArchiveReader {
  constructor(
    private readonly options: { catalog: IcebergCatalogPort; store: IcebergObjectStore }
  ) {}

  /** `pinnedSnapshotId`: read exactly that snapshot (throws when it is no longer in the history). */
  async open(pinnedSnapshotId?: string): Promise<OpenedColdArchive> {
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    const current = metadata['current-snapshot-id'];
    const hasSnapshot = current !== null && current !== undefined && Number(current) >= 0;
    // '0' pins a table that had no snapshot: still empty is fine, anything copied since is not.
    if (pinnedSnapshotId === '0' && !hasSnapshot) pinnedSnapshotId = undefined;
    if (
      pinnedSnapshotId !== undefined &&
      !metadata.snapshots?.some((item) => String(item['snapshot-id']) === pinnedSnapshotId)
    )
      throw new ColdSnapshotUnavailableError();
    const snapshotId = pinnedSnapshotId ?? (hasSnapshot ? String(current) : null);
    if (snapshotId === null) {
      return {
        snapshotId: null,
        readSegment: () =>
          Promise.resolve({ records: [], hasMore: false, filesRead: 0, bytesRead: 0 }),
      };
    }
    // The manifests of the pinned snapshot, not of the table's current one.
    const pinned = {
      ...metadata,
      'current-snapshot-id': Number(snapshotId),
    } as IcebergTableMetadata;
    let files: Promise<ColdDataFile[]> | undefined;
    const identity = `${metadata['table-uuid']}:${snapshotId}`;
    const listing = (deadline: number) =>
      (files ??= listColdDataFiles({
        metadata: pinned,
        resolver: wholeObjectResolver(
          this.options.store,
          identity,
          COLD_COMPACTOR_LIMITS,
          deadline
        ),
      }));
    return {
      snapshotId,
      readSegment: (input) => this.readSegment(listing, identity, input),
    };
  }

  private async readSegment(
    listing: (deadline: number) => Promise<ColdDataFile[]>,
    identity: string,
    input: ColdSegmentReadInput
  ): Promise<ColdSegmentPage> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1)
      throw new Error('log_archive_cold_read_limit_invalid');
    const bucket = await logArchiveTenantBucket(input.tenantKey);
    const all = (await listing(input.budget.deadline)).filter((file) => file.bucket === bucket);
    // Days newest first; an unbounded side is bounded by the days that hold files.
    const days = [...new Set(all.map((file) => file.dayStartMs))]
      .filter(
        (day) =>
          (input.fromMs === undefined || day + DAY_MS > input.fromMs) &&
          (input.toMs === undefined || day < input.toMs) &&
          (input.after === undefined || day <= Math.floor(input.after.at / DAY_MS) * DAY_MS)
      )
      .sort((a, b) => b - a);
    // Checked after every file is decoded too, so a slow last file cannot finish past the deadline.
    const expired = () => {
      if (Date.now() > input.budget.deadline)
        throw new IcebergBudgetError('Cold read budget exceeded');
    };
    const out: LogArchiveRecord[] = [];
    let filesRead = 0;
    let bytesRead = 0;
    for (let index = 0; index < days.length; index++) {
      const day = days[index];
      const dayRows: LogArchiveRecord[] = [];
      for (const file of all.filter((candidate) => candidate.dayStartMs === day)) {
        if (
          filesRead + 1 > input.budget.maxFiles ||
          bytesRead + file.sizeBytes > input.budget.maxBytes ||
          Date.now() > input.budget.deadline
        )
          throw new IcebergBudgetError('Cold read budget exceeded');
        const resolver = wholeObjectResolver(
          this.options.store,
          `${identity}:${file.path}`,
          COLD_COMPACTOR_LIMITS,
          input.budget.deadline
        );
        const buffer = await resolver.reader(file.path);
        filesRead += 1;
        bytesRead += file.sizeBytes;
        expired();
        for (const raw of await parquetReadObjects({ file: buffer, compressors })) {
          const row = raw as Record<string, unknown>;
          // Cheap rejects before the full conversion.
          if (row.tenant_key !== input.tenantKey || row.source_dataset !== input.sourceDataset)
            continue;
          const record = coldRowToRecord(row);
          if (
            (input.fromMs !== undefined && record.event_at < input.fromMs) ||
            (input.toMs !== undefined && record.event_at >= input.toMs) ||
            (input.eventId !== undefined && record.event_id !== input.eventId) ||
            !olderThan(record, input.after) ||
            !equalsMatch(record, input.equals)
          )
            continue;
          dayRows.push(record);
          // Only the newest `limit + 1` of a day can matter: keep memory bounded by the limit.
          if (dayRows.length > 4 * (input.limit + 1)) {
            dayRows.sort(newestFirst);
            dayRows.length = input.limit + 1;
          }
        }
      }
      dayRows.sort(newestFirst);
      expired();
      for (const record of dayRows) {
        if (out.length === input.limit)
          return { records: out, hasMore: true, filesRead, bytesRead };
        out.push(record);
      }
      // A full page that ends exactly at the end of a day: older days of the bucket may hold rows.
      if (out.length === input.limit && index + 1 < days.length)
        return { records: out, hasMore: true, filesRead, bytesRead };
    }
    return { records: out, hasMore: false, filesRead, bytesRead };
  }
}
