import { findSnapshotFile, type ManifestScanPosition } from './manifest-scan.js';
import {
  collectNewestFirstFiles,
  NewestFirstPlan,
  NewestFirstRows,
  type NewestFirstFile,
  type NewestFirstPosition,
} from './newest-first.js';
import { splitManifestEntries } from 'icebird/src/manifest.js';
import { fetchDeleteMaps } from 'icebird/src/fetch.js';
import { applicablePositionDeletes, deleteFileAppliesToDataEntry } from 'icebird/src/delete.js';
import { equalityMatch } from 'icebird/src/utils.js';
import {
  FlatTransientBudgetError,
  readFlatFileWindow,
  type FlatColumnCursor,
} from './flat-reader.js';
import {
  FILE_SUMMARY_TOTAL_MS,
  fileSummaryKey,
  summarizeDataFile,
  summaryExcludes,
  validFileSummary,
  withinMs,
  type FileSummary,
  type FileSummaryStore,
} from './file-summary.js';
import {
  DICTIONARY_REQUEST_MAX_BYTES,
  DICTIONARY_REQUEST_MAX_FILES,
  DICTIONARY_TOTAL_MS,
  dictionaryExcludesFile,
  type DictionaryBudget,
} from './dictionary-skip.js';
import {
  safeReadResolver,
  WHOLE_OBJECT_READ_BYTES,
  type ArchiveParquetFilter,
} from './read-buffer.js';
import { inspectLogArchiveTable, logArchivePhysicalFingerprint } from './physical-schema.js';
import { assertLogArchiveTable } from './catalog.js';
import { LOG_ARCHIVE_SCHEMA_VERSION } from './capabilities.js';
import {
  assertLogArchiveRecord,
  LOG_ARCHIVE_EQUALS_FIELDS,
  LOG_ARCHIVE_FIELDS,
  type LogArchiveEquals,
  type LogArchiveEqualsField,
  type LogArchiveRecord,
} from './schema.js';
import {
  IcebergBatchCollisionError,
  IcebergBudgetError,
  type IcebergLoadedTable,
  type IcebergObjectStore,
} from './types.js';

export interface IcebergReadWatermark {
  tableUuid: string;
  minimumSequenceNumber: number;
}
export interface SnapshotReadOptions {
  table: IcebergLoadedTable;
  store: IcebergObjectStore;
  snapshotId?: string;
  tenantKey: string;
  sourceDatasets: readonly string[];
  nowMs: number;
  eventIds?: readonly string[];
  subjectIds?: readonly string[];
  /**
   * Equality filters on plaintext columns (a row must match every listed column). They only
   * reduce what is read and decrypted: callers keep applying the same filters afterwards, so
   * results are identical with or without them. Files are never skipped from column statistics.
   */
  equals?: LogArchiveEquals;
  eventAtFrom?: number;
  providerIngestedAtFrom?: number;
  providerIngestedAtTo?: number;
  /**
   * Also skip data files whose column bounds for the provider ingest time are outside the
   * window above. Results can differ from a read without it if a file's bounds are wrong, so it
   * is only for a caller that reads again without it when a row is not found (a proof read).
   */
  providerIngestedBoundsPruning?: boolean;
  /** Lower bound (ms) on the commit time of the snapshot that added a data manifest. */
  dataManifestsAddedFrom?: number;
  eventAtTo?: number;
  watermark?: IcebergReadWatermark;
  /** Overlapping data-file reads and object-store requests (default 4, 1..8). */
  concurrency?: number;
  limits?: Partial<{
    maxRows: number;
    maxFiles: number;
    maxBytes: number;
    maxFileBytes: number;
    deadlineMs: number;
  }>;
}
export interface SnapshotReadResult {
  tableUuid: string;
  snapshotId: string | null;
  sequenceNumber: number;
  records: LogArchiveRecord[];
}
export const ARCHIVE_READ_CONCURRENCY_DEFAULT = 4;
export const ARCHIVE_READ_CONCURRENCY_MAX = 8;
/** Resolves a caller-supplied concurrency: non-integers fall back to the
 * default, integers are clamped to 1..8 (1 reads exactly like the serial reader). */
export function normalizeArchiveReadConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value))
    return ARCHIVE_READ_CONCURRENCY_DEFAULT;
  return Math.min(ARCHIVE_READ_CONCURRENCY_MAX, Math.max(1, value));
}
/** Ceilings of one snapshot read; callers may lower them, never raise them. */
export const LOG_ARCHIVE_READ_LIMITS = {
  maxRows: 10_000,
  maxFiles: 128,
  maxBytes: 32 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  deadlineMs: 10_000,
} as const;
const READ_LIMITS: {
  maxRows: number;
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
  deadlineMs: number;
} = { ...LOG_ARCHIVE_READ_LIMITS };
/**
 * Budgets of a counting scan (`countSnapshotRecords`). It keeps no row, so it may look at many
 * more candidate rows than a materializing read; bytes, files and time stay as they are.
 */
export const LOG_ARCHIVE_COUNT_LIMITS = {
  maxRows: 500_000,
  maxFiles: 128,
  maxBytes: 32 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  deadlineMs: 10_000,
} as const;
const COUNT_LIMITS: typeof READ_LIMITS = { ...LOG_ARCHIVE_COUNT_LIMITS };
/** Decoded values a counting scan may charge in all: its pages are let go, so it is a scan bound. */
const COUNT_RETAINED_BYTES = 64 * 1024 * 1024;
/**
 * The columns a counting scan decodes: what the row predicates, the identity, the expiry and the
 * callers' erasure and publication filters look at. Nothing else of a row is read.
 */
const COUNT_PROJECTION = [
  'tenant_key',
  'source_dataset',
  'event_id',
  'storage_generation',
  'event_at',
  'expires_at',
  'subject_id',
  'payload_hmac',
] as const;
/** Values of the columns a counting scan does not read; `assertLogArchiveRecord` needs them all. */
const COUNT_PLACEHOLDERS = {
  schema_version: LOG_ARCHIVE_SCHEMA_VERSION,
  log_type: 'count-only',
  ingested_at: 0,
  action: null,
  result: null,
  severity: null,
  reason_code: null,
  request_id: null,
  client_id: null,
  resource_id: null,
  detail_ciphertext: 'position-only',
  detail_key_version: '1',
} as const;

function rowFromParquet(value: unknown): LogArchiveRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid archive Parquet row');
  const record = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const field of LOG_ARCHIVE_FIELDS) {
    const item = record[field.name];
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
function manifestMayMatch(
  entry: ReturnType<typeof splitManifestEntries>['dataEntries'][number],
  options: SnapshotReadOptions,
  includeExpired: boolean,
  fieldIds: ReturnType<typeof inspectLogArchiveTable>['fieldIds']
): boolean {
  const data = entry.data_file;
  const mapValue = (map: unknown, id: number): unknown => {
    if (Array.isArray(map)) {
      const entry: unknown = map.find(
        (item: unknown) =>
          typeof item === 'object' && item !== null && 'key' in item && Number(item.key) === id
      );
      return typeof entry === 'object' && entry !== null && 'value' in entry
        ? entry.value
        : undefined;
    }
    return typeof map === 'object' && map !== null
      ? (map as Record<string, unknown>)[String(id)]
      : undefined;
  };
  const bound = (kind: 'lower_bounds' | 'upper_bounds', id: number): Uint8Array | undefined => {
    const value = mapValue(data[kind], id);
    return value instanceof Uint8Array ? value : undefined;
  };
  const compare = (a: Uint8Array, b: Uint8Array): number => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  };
  const stringMayEqual = (id: number, value: string): boolean => {
    const encoded = new TextEncoder().encode(value);
    const lower = bound('lower_bounds', id);
    const upper = bound('upper_bounds', id);
    return (!lower || compare(encoded, lower) >= 0) && (!upper || compare(encoded, upper) <= 0);
  };
  if (
    !stringMayEqual(fieldIds.tenant_key, options.tenantKey) ||
    !options.sourceDatasets.some((dataset) => stringMayEqual(fieldIds.source_dataset, dataset))
  )
    return false;
  const number = (kind: 'lower_bounds' | 'upper_bounds', id: number): bigint | undefined => {
    const value = bound(kind, id);
    return value?.byteLength === 8
      ? new DataView(value.buffer, value.byteOffset, 8).getBigInt64(0, true)
      : undefined;
  };
  const lower = number('lower_bounds', fieldIds.event_at);
  const upper = number('upper_bounds', fieldIds.event_at);
  if (
    options.eventAtFrom !== undefined &&
    upper !== undefined &&
    upper < BigInt(options.eventAtFrom)
  )
    return false;
  if (options.eventAtTo !== undefined && lower !== undefined && lower >= BigInt(options.eventAtTo))
    return false;
  if (options.eventIds && !options.eventIds.some((id) => stringMayEqual(fieldIds.event_id, id)))
    return false;
  if (
    options.subjectIds &&
    !options.subjectIds.some((id) => stringMayEqual(fieldIds.subject_id, id))
  )
    return false;
  const expires = number('upper_bounds', fieldIds.expires_at);
  if (
    !includeExpired &&
    expires !== undefined &&
    expires <= BigInt(options.nowMs) &&
    mapValue(data.null_value_counts, fieldIds.expires_at) === 0n
  )
    return false;
  return true;
}

function sameLogicalContent(a: LogArchiveRecord, b: LogArchiveRecord): boolean {
  return LOG_ARCHIVE_FIELDS.every(
    ({ name }) =>
      ['detail_ciphertext', 'detail_key_version', 'storage_generation', 'ingested_at'].includes(
        name
      ) || a[name] === b[name]
  );
}

export interface SnapshotScanCursor {
  version: 1;
  tableUuid: string;
  snapshotId: string;
  physicalFingerprint: string;
  scopeDigest: string;
  position: ManifestScanPosition;
  columns?: readonly FlatColumnCursor[];
}
export interface SnapshotPageOptions extends SnapshotReadOptions {
  pageSize?: number;
  cursor?: SnapshotScanCursor;
  /**
   * Tenant purge (expiry plans only): every row of the scope matches, including rows with no
   * expiry. nowMs is then irrelevant to the match.
   */
  matchAll?: boolean;
}
export interface SnapshotPageResult extends SnapshotReadResult {
  complete: boolean;
  nextCursor?: SnapshotScanCursor;
}

/** Longest equality value; the archive stores `action` and the other plaintext columns up to this. */
const EQUALS_VALUE_MAX = 512;

function validateRead(options: SnapshotReadOptions, ceiling: typeof READ_LIMITS = READ_LIMITS) {
  assertLogArchiveTable(options.table.metadata);
  if (
    !options.tenantKey ||
    options.tenantKey.length > 256 ||
    !options.sourceDatasets.length ||
    options.sourceDatasets.length > 64 ||
    options.sourceDatasets.some((dataset) => !dataset || dataset.length > 256) ||
    !Number.isSafeInteger(options.nowMs) ||
    [
      options.eventAtFrom,
      options.eventAtTo,
      options.providerIngestedAtFrom,
      options.providerIngestedAtTo,
      options.dataManifestsAddedFrom,
    ].some((value) => value !== undefined && !Number.isSafeInteger(value)) ||
    (options.eventIds !== undefined &&
      (options.eventIds.length < 1 ||
        options.eventIds.length > 100 ||
        options.eventIds.some((id) => !id || id.length > 256))) ||
    (options.subjectIds !== undefined &&
      (options.subjectIds.length < 1 ||
        options.subjectIds.length > 100 ||
        options.subjectIds.some((id) => !id || id.length > 256))) ||
    (options.equals !== undefined &&
      (Object.keys(options.equals).some(
        (key) => !(LOG_ARCHIVE_EQUALS_FIELDS as readonly string[]).includes(key)
      ) ||
        Object.values(options.equals).some(
          (values) =>
            !values ||
            values.length < 1 ||
            values.length > 100 ||
            values.some(
              (value) => typeof value !== 'string' || !value || value.length > EQUALS_VALUE_MAX
            )
        )))
  )
    throw new Error('Invalid archive read scope');
  const limits = { ...ceiling, ...options.limits };
  for (const key of Object.keys(READ_LIMITS) as (keyof typeof READ_LIMITS)[])
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > ceiling[key])
      throw new Error('Invalid archive read budget');
  return limits;
}
function snapshotIdentity(options: SnapshotReadOptions, cursor?: SnapshotScanCursor) {
  const metadata = options.table.metadata;
  const current = metadata['current-snapshot-id'];
  const id =
    cursor?.snapshotId ??
    options.snapshotId ??
    (current == null || BigInt(current) < 0n ? null : String(current));
  if (id !== null && !/^\d+$/.test(id)) throw new Error('Invalid archive snapshot ID');
  if (cursor && options.snapshotId !== undefined && cursor.snapshotId !== options.snapshotId)
    throw new Error('Archive cursor snapshot differs');
  const snapshot =
    id === null
      ? undefined
      : metadata.snapshots?.find((item) => String(item['snapshot-id']) === id);
  if (id !== null && !snapshot) throw new Error('Archive snapshot unavailable');
  const sequence = snapshot?.['sequence-number'] ?? 0;
  const watermark = options.watermark;
  if (
    watermark &&
    (metadata['table-uuid'] !== watermark.tableUuid ||
      !Number.isSafeInteger(watermark.minimumSequenceNumber) ||
      watermark.minimumSequenceNumber < 0 ||
      sequence < watermark.minimumSequenceNumber)
  )
    throw new Error('Archive snapshot is behind the committed source watermark');
  return { id, sequence };
}
function newResolver(
  options: SnapshotReadOptions,
  limits: typeof READ_LIMITS,
  maxRetainedBytes?: number
) {
  return safeReadResolver({
    store: options.store,
    ...limits,
    deadline: Date.now() + limits.deadlineMs,
    concurrency: normalizeArchiveReadConcurrency(options.concurrency),
    filters: new Map(),
    ...(maxRetainedBytes === undefined ? {} : { maxRetainedBytes }),
  });
}
async function scopeDigest(
  options: SnapshotReadOptions,
  includeExpired = false,
  includeDeleted = false
): Promise<string> {
  const value = JSON.stringify([
    options.tenantKey,
    [...options.sourceDatasets].sort(),
    options.eventIds ? [...options.eventIds].sort() : null,
    options.eventAtFrom ?? null,
    options.eventAtTo ?? null,
    options.providerIngestedAtFrom ?? null,
    options.providerIngestedAtTo ?? null,
    options.nowMs,
    options.subjectIds ? [...options.subjectIds].sort() : null,
    includeExpired,
    includeDeleted,
    // Appended only when set so cursors issued without the bound keep their digest.
    ...(options.dataManifestsAddedFrom === undefined ? [] : [options.dataManifestsAddedFrom]),
    ...(options.providerIngestedBoundsPruning ? ['provider-bounds'] : []),
    ...(options.equals && Object.keys(options.equals).length
      ? [LOG_ARCHIVE_EQUALS_FIELDS.map((key) => [key, [...(options.equals?.[key] ?? [])].sort()])]
      : []),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readPage(
  options: SnapshotPageOptions & {
    resolver?: ReturnType<typeof safeReadResolver>;
    visitRow?: (
      row: LogArchiveRecord,
      path: string,
      position: bigint,
      entry: Parameters<typeof manifestMayMatch>[0]
    ) => void;
    planRows?: boolean;
    includeDeletedRows?: boolean;
    /** Internal: start at this manifest position instead of an authenticated cursor. */
    startPosition?: ManifestScanPosition;
    /** Internal: only locate the next candidate data file; read none of it. */
    locateOnly?: boolean;
    /** Internal: data manifests to start fetching ahead while locating (complete scans only). */
    manifestLookahead?: number;
    /** Internal: read nothing unless the located data file is exactly this entry. */
    onlyEntry?: { manifest: number; entry: number };
    /**
     * Internal (`countSnapshotRecords`): rows are visited and let go, so only the columns the
     * predicates and the callers' filters need are decoded, under the counting budgets.
     */
    countOnly?: boolean;
  }
): Promise<SnapshotPageResult & { located?: ManifestScanPosition }> {
  if (options.countOnly && (!options.planRows || !options.visitRow || !options.resolver))
    throw new Error('Archive counting scan requires a row visitor and its own resolver');
  const limits = validateRead(options, options.countOnly ? COUNT_LIMITS : READ_LIMITS);
  // The commit-time bound depends on snapshot history, which can expire between public pages
  // without changing the cursor digest. Only the one-shot scan, which keeps one metadata object
  // and passes its own resolver, may continue a cursor under that bound.
  if (options.cursor && options.dataManifestsAddedFrom !== undefined && !options.resolver)
    throw new Error('Archive manifest commit bound cannot resume a page cursor');
  const size = options.pageSize ?? Math.min(128, limits.maxRows);
  if (!Number.isSafeInteger(size) || size < 1 || size > 128 || size > limits.maxRows)
    throw new Error('Invalid archive page size');
  const metadata = options.table.metadata;
  const { id, sequence } = snapshotIdentity(options, options.cursor);
  const base = { tableUuid: metadata['table-uuid'], snapshotId: id, sequenceNumber: sequence };
  if (id === null) return { ...base, records: [], complete: true };
  const profile = inspectLogArchiveTable(metadata);
  const physicalFingerprint = await logArchivePhysicalFingerprint(metadata);
  const digest = await scopeDigest(
    options,
    Boolean(options.visitRow),
    Boolean(options.includeDeletedRows)
  );
  const cursor = options.cursor;
  if (
    cursor &&
    (cursor.version !== 1 ||
      cursor.tableUuid !== base.tableUuid ||
      cursor.physicalFingerprint !== physicalFingerprint ||
      cursor.scopeDigest !== digest ||
      [cursor.position.manifest, cursor.position.entry, cursor.position.row].some(
        (n) => !Number.isSafeInteger(n) || n < 0
      ) ||
      (cursor.columns?.length ?? 0) > 21)
  )
    throw new Error('Invalid archive scan cursor');
  const resolver = options.resolver ?? newResolver(options, limits);
  const providerFilter: ArchiveParquetFilter | undefined =
    profile.providerField &&
    (options.providerIngestedAtFrom !== undefined || options.providerIngestedAtTo !== undefined)
      ? {
          [profile.providerField.name]: {
            ...(options.providerIngestedAtFrom === undefined
              ? {}
              : { $gte: new Date(options.providerIngestedAtFrom) }),
            ...(options.providerIngestedAtTo === undefined
              ? {}
              : { $lt: new Date(options.providerIngestedAtTo) }),
          },
        }
      : undefined;
  const selected = await findSnapshotFile({
    metadata,
    snapshotId: id,
    resolver,
    position: cursor?.position ?? options.startPosition ?? { manifest: 0, entry: 0, row: 0 },
    filter: providerFilter,
    filterByBounds: options.providerIngestedBoundsPruning === true,
    dataManifestsAddedFrom: options.dataManifestsAddedFrom,
    // Live Pipeline manifests can advertise logical bounds that omit rows present in their
    // Parquet file (including long event IDs). They cannot prove that a scoped row is absent.
    // Keep provider partition/commit pruning, read budgets, and the exact row predicates below.
    // Our scheduled writer owns its metrics, so that profile retains logical-bound pruning.
    mayMatch: (entry) =>
      profile.mode === 'pipeline' ||
      manifestMayMatch(entry, options, Boolean(options.visitRow), profile.fieldIds),
    manifestLookahead: options.manifestLookahead,
  });
  // The descriptors findSnapshotFile retained live only inside this page:
  // their allocation goes back once the page is built (a concurrent page's
  // reservations are untouched, as only this page's own amount is released).
  const releaseDescriptors = () => resolver.releaseMetadata(selected.reserved);
  if (options.locateOnly) {
    // Planning discards the descriptors it saw; the real read charges again.
    releaseDescriptors();
    return {
      ...base,
      records: [],
      complete: !selected.data && !selected.continuation,
      located: selected.data?.position,
      ...(selected.continuation
        ? {
            nextCursor: {
              version: 1,
              tableUuid: base.tableUuid,
              snapshotId: id,
              physicalFingerprint,
              scopeDigest: digest,
              position: selected.continuation,
            },
          }
        : {}),
    };
  }
  if (
    options.onlyEntry &&
    (!selected.data ||
      selected.data.position.manifest !== options.onlyEntry.manifest ||
      selected.data.position.entry !== options.onlyEntry.entry)
  ) {
    releaseDescriptors();
    return { ...base, records: [], complete: true };
  }
  if (!selected.data) {
    releaseDescriptors();
    return selected.continuation
      ? {
          ...base,
          records: [],
          complete: false,
          nextCursor: {
            version: 1,
            tableUuid: base.tableUuid,
            snapshotId: id,
            physicalFingerprint,
            scopeDigest: digest,
            position: selected.continuation,
          },
        }
      : { ...base, records: [], complete: true };
  }
  const { entry, position } = selected.data;
  const count = Number(entry.data_file.record_count);
  if (!Number.isSafeInteger(count) || count < 0 || position.row > count)
    throw new Error('Invalid archive data-file row count');
  const queryFilter: ArchiveParquetFilter = {
    $and: [
      { tenant_key: { $eq: options.tenantKey } },
      { source_dataset: { $in: [...options.sourceDatasets] } },
      ...(options.eventIds ? [{ event_id: { $in: [...options.eventIds] } }] : []),
      ...(options.subjectIds ? [{ subject_id: { $in: [...options.subjectIds] } }] : []),
      ...(options.eventAtFrom === undefined
        ? []
        : [{ event_at: { $gte: BigInt(options.eventAtFrom) } }]),
      ...(options.eventAtTo === undefined
        ? []
        : [{ event_at: { $lt: BigInt(options.eventAtTo) } }]),
      ...(options.visitRow
        ? []
        : [
            {
              $or: [{ expires_at: { $eq: null } }, { expires_at: { $gt: BigInt(options.nowMs) } }],
            },
          ]),
    ],
  };
  const file = await resolver.openParquet(
    entry.data_file.file_path,
    entry.data_file.file_size_in_bytes
  );
  if (Number(file.metadata.num_rows) !== count)
    throw new Error('Archive file row count differs from manifest');
  // The column scanned first stays the ids or the tenant (which keeps other tenants' rows out of
  // every later step). Equality filters are then checked on the rows it matched, before any
  // ciphertext is read.
  const wanted = options.eventIds ?? options.subjectIds ?? [options.tenantKey];
  const probes = wanted.map((value) => new TextEncoder().encode(value));
  const secondaryEquals = LOG_ARCHIVE_EQUALS_FIELDS.filter((field) => options.equals?.[field]);
  const rowEqualsMatch = (
    row: Record<string, unknown>,
    fields: readonly LogArchiveEqualsField[] = LOG_ARCHIVE_EQUALS_FIELDS
  ) =>
    fields.every((field) => {
      const values = options.equals?.[field];
      if (!values) return true;
      const value = row[field];
      return typeof value === 'string' && values.includes(value);
    });
  const selectedRows = await readFlatFileWindow({
    file,
    profile,
    rowStart: position.row,
    rowEnd: Math.min(count, position.row + 100_000),
    filter: queryFilter,
    // Column offsets belong to the file the cursor stopped in. A cursor issued before data files
    // were skipped by partition can point into a file this scan no longer selects.
    columns:
      cursor &&
      cursor.position.manifest === position.manifest &&
      cursor.position.entry === position.entry
        ? cursor.columns
        : undefined,
    select: {
      field: options.eventIds ? 'event_id' : options.subjectIds ? 'subject_id' : 'tenant_key',
      maxMatches: size,
      matches: (value) =>
        typeof value === 'string'
          ? wanted.includes(value)
          : value instanceof Uint8Array &&
            probes.some(
              (probe) =>
                probe.length === value.length && probe.every((byte, i) => byte === value[i])
            ),
    },
  });
  const deleteEntries = selected.deletes.filter(
    (item) =>
      !item.data_file.referenced_data_file ||
      item.data_file.referenced_data_file === entry.data_file.file_path
  );
  const deleteMaps: Awaited<ReturnType<typeof fetchDeleteMaps>> = options.includeDeletedRows
    ? { positionDeletesMap: new Map(), equalityDeleteGroups: [] }
    : await fetchDeleteMaps(deleteEntries, resolver);
  const positions = applicablePositionDeletes(
    entry,
    deleteMaps.positionDeletesMap.get(entry.data_file.file_path),
    metadata
  );
  const equalityGroups = deleteMaps.equalityDeleteGroups.filter((group) =>
    deleteFileAppliesToDataEntry(entry, group.deleteEntry, metadata, 'equality')
  );
  if (
    profile.providerField &&
    equalityGroups.some((group) =>
      group.rows.some((predicate) =>
        Object.keys(predicate).includes(String(profile.providerField?.id))
      )
    )
  )
    throw new Error('Provider timestamp equality deletes are unsupported');
  const columnNamesById = Object.fromEntries(
    profile.schema.fields.map((field) => [field.id, field.name])
  );
  const needsCiphertext =
    !options.planRows ||
    (!options.includeDeletedRows &&
      equalityGroups.some((group) =>
        group.rows.some((predicate) =>
          Object.hasOwn(predicate, String(profile.fieldIds.detail_ciphertext))
        )
      ));
  // A counting scan reads only the count columns, so the columns the equality deletes that apply
  // to this file compare must be added, or a deleted row would pass as live.
  const countProjection = options.countOnly
    ? [
        ...new Set([
          ...COUNT_PROJECTION,
          ...secondaryEquals,
          ...equalityGroups.flatMap((group) =>
            group.rows.flatMap((predicate) =>
              Object.keys(predicate).map((id) => columnNamesById[Number(id)])
            )
          ),
        ]),
      ].filter((name): name is string => typeof name === 'string')
    : [];
  const groups: { start: number; end: number }[] = [];
  let nextRow = selectedRows.nextRow;
  for (const physical of selectedRows.rows) {
    const row = Number(physical.position);
    const last = groups[groups.length - 1];
    if (last && last.end === row) last.end++;
    else {
      if (groups.length === 8) {
        nextRow = row;
        break;
      }
      groups.push({ start: row, end: row + 1 });
    }
  }
  const records = new Map<string, LogArchiveRecord>();
  for (const group of groups) {
    if (secondaryEquals.length) {
      // Read only the filter columns (small, plaintext) first: a run with no passing row is
      // dropped without reading its ciphertext. A run with any passing row is read as a whole,
      // exactly like an unfiltered read, so the filter can never make a read cost more or fail.
      // A probe that outgrows its own cap is skipped rather than failing the read.
      let anyPass = true;
      try {
        const probe = await readFlatFileWindow({
          file,
          profile,
          rowStart: group.start,
          rowEnd: group.end,
          projection: secondaryEquals,
          transient: true,
        });
        anyPass = probe.rows.some((candidate) => rowEqualsMatch(candidate.values, secondaryEquals));
      } catch (error) {
        if (!(error instanceof FlatTransientBudgetError)) throw error;
      }
      if (!anyPass) continue;
    }
    const window = await readFlatFileWindow({
      file,
      profile,
      rowStart: group.start,
      rowEnd: group.end,
      ...(needsCiphertext
        ? {}
        : {
            projection: [
              ...(options.countOnly
                ? countProjection
                : LOG_ARCHIVE_FIELDS.filter((field) => field.name !== 'detail_ciphertext').map(
                    (field) => field.name
                  )),
              ...(profile.providerField ? [profile.providerField.name] : []),
            ],
          }),
    });
    for (const physical of window.rows) {
      resolver.check();
      if (!options.includeDeletedRows && positions.has(physical.position)) continue;
      const raw = physical.values;
      if (
        !options.includeDeletedRows &&
        equalityGroups.some((group) =>
          group.rows.some((predicate) => equalityMatch(raw, predicate, columnNamesById))
        )
      )
        continue;
      const row = rowFromParquet(
        needsCiphertext
          ? raw
          : options.countOnly
            ? { ...COUNT_PLACEHOLDERS, ...raw, detail_ciphertext: 'position-only' }
            : { ...raw, detail_ciphertext: 'position-only' }
      );
      if (
        row.tenant_key !== options.tenantKey ||
        !options.sourceDatasets.includes(row.source_dataset) ||
        (options.eventIds && !options.eventIds.includes(row.event_id)) ||
        (options.subjectIds && !options.subjectIds.includes(row.subject_id ?? '')) ||
        !rowEqualsMatch(row as unknown as Record<string, unknown>) ||
        (options.eventAtFrom !== undefined && row.event_at < options.eventAtFrom) ||
        (options.eventAtTo !== undefined && row.event_at >= options.eventAtTo)
      )
        continue;
      if (
        profile.providerField &&
        (options.providerIngestedAtFrom !== undefined || options.providerIngestedAtTo !== undefined)
      ) {
        const value = raw[profile.providerField.name];
        if (
          typeof value !== 'bigint' ||
          (options.providerIngestedAtFrom !== undefined &&
            value < BigInt(options.providerIngestedAtFrom) * 1000n) ||
          (options.providerIngestedAtTo !== undefined &&
            value >= BigInt(options.providerIngestedAtTo) * 1000n)
        )
          continue;
      }
      options.visitRow?.(row, entry.data_file.file_path, physical.position, entry);
      if (options.planRows) continue;
      if (!options.visitRow && row.expires_at !== null && row.expires_at <= options.nowMs) continue;
      const key = JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
      const old = records.get(key);
      if (old && !sameLogicalContent(old, row))
        throw new IcebergBatchCollisionError('Archive event identity collision');
      if (!old) records.set(key, row);
    }
  }
  const nextPosition =
    nextRow >= count
      ? { manifest: position.manifest, entry: position.entry + 1, row: 0 }
      : { ...position, row: nextRow };
  releaseDescriptors();
  // A finished file's footer and indexes are not needed by later pages, which
  // move on to other files; keep only files a continuation returns to.
  if (nextRow >= count) resolver.closeParquet(entry.data_file.file_path);
  return {
    ...base,
    records: [...records.values()],
    complete: false,
    nextCursor: {
      version: 1,
      tableUuid: base.tableUuid,
      snapshotId: id,
      physicalFingerprint,
      scopeDigest: digest,
      position: nextPosition,
      ...(nextPosition.row && groups.length <= 1 ? { columns: selectedRows.nextColumns } : {}),
    },
  };
}

/** Bounded page of one fixed snapshot. A continuation is explicit even when a
 * page has no matches. The caller must authenticate cursors crossing its API
 * boundary and combine logical IDs/HMACs across pages before aggregation. */
export function readSnapshotPage(options: SnapshotPageOptions): Promise<SnapshotPageResult> {
  return readPage(options);
}

/** Complete read that locates every candidate data file first, reads up to
 * `concurrency` of them at once (budgets are reserved synchronously in
 * the shared resolver), and merges rows in manifest order. The first failure
 * stops new work and rejects; budget exhaustion is never a partial result. */
async function scanFilesConcurrently(
  options: SnapshotReadOptions,
  limits: typeof READ_LIMITS,
  resolver: ReturnType<typeof safeReadResolver>
): Promise<SnapshotReadResult> {
  const pageSize = Math.min(128, limits.maxRows);
  const files: ManifestScanPosition[] = [];
  let start: ManifestScanPosition = { manifest: 0, entry: 0, row: 0 };
  let identity: Omit<SnapshotReadResult, 'records'> | undefined;
  for (let call = 0; ; call++) {
    if (call >= 128) throw new IcebergBudgetError('Archive complete scan requires a cursor');
    const located = await readPage({
      ...options,
      pageSize,
      startPosition: start,
      locateOnly: true,
      manifestLookahead: normalizeArchiveReadConcurrency(options.concurrency),
      resolver,
    });
    identity = {
      tableUuid: located.tableUuid,
      snapshotId: located.snapshotId,
      sequenceNumber: located.sequenceNumber,
    };
    if (located.located) {
      files.push(located.located);
      if (files.length > limits.maxFiles)
        throw new IcebergBudgetError('Archive file read budget exceeded');
      start = { manifest: located.located.manifest, entry: located.located.entry + 1, row: 0 };
    } else if (located.nextCursor) start = located.nextCursor.position;
    else break;
  }
  if (!identity) throw new Error('Archive read identity unavailable');
  const perFile: LogArchiveRecord[][] = files.map(() => []);
  // One shared logical-ID ledger charges the row budgets synchronously as each
  // page arrives, exactly as the serial reader's Map does (duplicates are free).
  const ledger = new Map<string, LogArchiveRecord>();
  let retained = 0;
  const admitRows = (rows: readonly LogArchiveRecord[]) => {
    for (const row of rows) {
      const key = JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
      const old = ledger.get(key);
      if (old && !sameLogicalContent(old, row))
        throw new IcebergBatchCollisionError('Archive event identity collision');
      if (old) continue;
      retained += LOG_ARCHIVE_FIELDS.reduce(
        (n, field) =>
          n + (typeof row[field.name] === 'string' ? (row[field.name] as string).length * 2 : 16),
        128
      );
      if (ledger.size >= limits.maxRows || retained > 8 * 1024 * 1024)
        throw new IcebergBudgetError('Archive materialized row budget exceeded');
      ledger.set(key, row);
    }
  };
  let next = 0;
  let failed = false;
  // The serial reader's 128-page ceiling is per read, not per file.
  let pagesStarted = 0;
  const worker = async () => {
    while (!failed && next < files.length) {
      const index = next++;
      const home = files[index];
      let cursor: SnapshotScanCursor | undefined;
      let startPosition: ManifestScanPosition | undefined = home;
      try {
        for (;;) {
          if (failed) return;
          if (++pagesStarted > 128)
            throw new IcebergBudgetError('Archive complete scan requires a cursor');
          const result = await readPage({
            ...options,
            pageSize,
            cursor,
            startPosition,
            resolver,
          });
          startPosition = undefined;
          admitRows(result.records);
          perFile[index].push(...result.records);
          const moved =
            result.complete ||
            !result.nextCursor ||
            result.nextCursor.position.manifest !== home.manifest ||
            result.nextCursor.position.entry !== home.entry;
          if (moved) break;
          cursor = result.nextCursor;
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(normalizeArchiveReadConcurrency(options.concurrency), files.length) },
      () => worker()
    )
  );
  const records = new Map<string, LogArchiveRecord>();
  for (const row of perFile.flat()) {
    const key = JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
    if (!records.has(key)) records.set(key, row);
  }
  return { ...identity, records: [...records.values()] };
}

/** Complete, bounded one-shot read. Budget exhaustion never becomes a partial
 * result. Large scans use the separate fixed-snapshot page API. */
async function scanSnapshotRecords(
  options: SnapshotReadOptions & {
    visitRow?: (
      row: LogArchiveRecord,
      path: string,
      position: bigint,
      entry: Parameters<typeof manifestMayMatch>[0]
    ) => void;
    planRows?: boolean;
    includeDeletedRows?: boolean;
  }
): Promise<SnapshotReadResult> {
  const limits = validateRead(options);
  const resolver = newResolver(options, limits);
  const records = new Map<string, LogArchiveRecord>();
  let cursor: SnapshotScanCursor | undefined;
  let retained = 0;
  // Row visitors (TTL/proof planners) observe rows in file order, so only
  // plain reads fan out across files.
  if (!options.visitRow && !options.planRows && !options.includeDeletedRows)
    return scanFilesConcurrently(options, limits, resolver);
  for (let page = 0; page < 128; page++) {
    const result = await readPage({
      ...options,
      // This scan reads every manifest it is not allowed to skip, so the next ones are fetched
      // while one is read: same order, results and budgets as reading them one at a time.
      manifestLookahead: normalizeArchiveReadConcurrency(options.concurrency),
      pageSize: Math.min(128, limits.maxRows),
      cursor,
      resolver,
    });
    for (const row of result.records) {
      const key = JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
      const old = records.get(key);
      if (old && !sameLogicalContent(old, row))
        throw new IcebergBatchCollisionError('Archive event identity collision');
      if (!old) {
        retained += LOG_ARCHIVE_FIELDS.reduce(
          (n, field) =>
            n + (typeof row[field.name] === 'string' ? (row[field.name] as string).length * 2 : 16),
          128
        );
        if (records.size >= limits.maxRows || retained > 8 * 1024 * 1024)
          throw new IcebergBudgetError('Archive materialized row budget exceeded');
        records.set(key, row);
      }
    }
    if (result.complete)
      return {
        tableUuid: result.tableUuid,
        snapshotId: result.snapshotId,
        sequenceNumber: result.sequenceNumber,
        records: [...records.values()],
      };
    cursor = result.nextCursor;
  }
  throw new IcebergBudgetError('Archive complete scan requires a cursor');
}
export function readSnapshotRecords(options: SnapshotReadOptions): Promise<SnapshotReadResult> {
  return scanSnapshotRecords(options);
}

export interface SnapshotCountResult {
  tableUuid: string;
  snapshotId: string | null;
  sequenceNumber: number;
  /** False when `onRecords` stopped the scan; every row before that point was delivered. */
  complete: boolean;
}
/**
 * Visits the scoped rows of one snapshot without keeping any: a counting read. The candidate data
 * files are located as they are needed and read `concurrency` at a time (as `readSnapshotRecords` does), a
 * page (at most 128 rows) at a time, with only the identity, time, expiry, subject and payload
 * HMAC columns read; the other fields carry placeholders and the detail stays unread. Pages reach
 * `onRecords` one at a time (never two calls at once) but in no fixed file order. Expired rows ARE
 * delivered (the caller decides on expiry as it merges), and a row that is present twice (a
 * restore) is delivered twice. `onRecords` may return false to stop early. Budgets are
 * `LOG_ARCHIVE_COUNT_LIMITS`; exhaustion throws, never a short count.
 */
export async function countSnapshotRecords(
  options: SnapshotReadOptions & {
    onRecords: (rows: readonly LogArchiveRecord[]) => Promise<boolean | void> | boolean | void;
  }
): Promise<SnapshotCountResult> {
  const limits = validateRead(options, COUNT_LIMITS);
  const resolver = newResolver(options, limits, COUNT_RETAINED_BYTES);
  const concurrency = normalizeArchiveReadConcurrency(options.concurrency);
  const pageSize = Math.min(128, limits.maxRows);
  const count = {
    ...options,
    limits,
    pageSize,
    resolver,
    planRows: true,
    countOnly: true,
  } as const;
  // Data files are located one at a time, as a worker asks for the next (manifests only; no data
  // file is opened), so a scan the caller stops early never lists the rest of the table.
  let start: ManifestScanPosition = { manifest: 0, entry: 0, row: 0 };
  let identity: Omit<SnapshotCountResult, 'complete'> | undefined;
  let exhausted = false;
  let locateCalls = 0;
  let locatedFiles = 0;
  let failed = false;
  let stopped = false;
  let locating: Promise<unknown> = Promise.resolve();
  const nextFile = (): Promise<ManifestScanPosition | undefined> => {
    const found = locating.then(async () => {
      while (!exhausted && !stopped && !failed) {
        if (++locateCalls > COUNT_LOCATE_CALLS)
          throw new IcebergBudgetError('Archive counting scan locate budget exceeded');
        const located = await readPage({
          ...count,
          startPosition: start,
          locateOnly: true,
          manifestLookahead: concurrency,
          visitRow: () => {},
        });
        identity = {
          tableUuid: located.tableUuid,
          snapshotId: located.snapshotId,
          sequenceNumber: located.sequenceNumber,
        };
        if (located.located) {
          if (++locatedFiles > limits.maxFiles)
            throw new IcebergBudgetError('Archive file read budget exceeded');
          start = { manifest: located.located.manifest, entry: located.located.entry + 1, row: 0 };
          return located.located;
        }
        if (located.nextCursor) start = located.nextCursor.position;
        else exhausted = true;
      }
      return undefined;
    });
    // The next request waits for this one, whatever its outcome.
    locating = found.catch(() => undefined);
    return found;
  };
  // Files are read `concurrency` at a time. Deliveries are chained, so `onRecords` never runs twice
  // at once, and a worker waits for its own page to be taken before it reads the next one.
  let pagesStarted = 0;
  let delivery: Promise<void> = Promise.resolve();
  const deliver = (batch: LogArchiveRecord[]): Promise<void> => {
    delivery = delivery.then(async () => {
      if (stopped || failed) return;
      if ((await options.onRecords(batch)) === false) stopped = true;
    });
    return delivery;
  };
  const worker = async () => {
    try {
      while (!failed && !stopped) {
        const home = await nextFile();
        if (!home) return;
        let cursor: SnapshotScanCursor | undefined;
        let startPosition: ManifestScanPosition | undefined = home;
        for (;;) {
          if (failed || stopped) return;
          // Pages are small; the deadline and the row budget bound the scan, this bounds a loop.
          if (++pagesStarted > COUNT_PAGE_LIMIT)
            throw new IcebergBudgetError('Archive counting scan page budget exceeded');
          const batch: LogArchiveRecord[] = [];
          const result = await readPage({
            ...count,
            cursor,
            startPosition,
            onlyEntry: { manifest: home.manifest, entry: home.entry },
            visitRow: (row) => {
              batch.push(row);
            },
          });
          startPosition = undefined;
          if (batch.length) await deliver(batch);
          const moved =
            result.complete ||
            !result.nextCursor ||
            result.nextCursor.position.manifest !== home.manifest ||
            result.nextCursor.position.entry !== home.entry;
          if (moved) break;
          cursor = result.nextCursor;
        }
      }
    } catch (error) {
      // Once the caller has what it needs, a read still in flight is not needed: its failure (a
      // deadline, a budget) does not undo the count already delivered.
      if (stopped) return;
      failed = true;
      throw error;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await delivery;
  if (!identity) throw new Error('Archive read identity unavailable');
  return { ...identity, complete: !stopped };
}
/** Manifest steps the counting scan may take to locate its files. */
const COUNT_LOCATE_CALLS = 1024;
/** Pages the counting scan may read in all. */
const COUNT_PAGE_LIMIT = 100_000;

export interface NewestFirstReadOptions extends Omit<
  SnapshotReadOptions,
  'eventIds' | 'subjectIds' | 'sourceDatasets'
> {
  /** Exactly one dataset: order and `after` use `event_at` and event id only. */
  sourceDataset: string;
  /** Rows to return; one more settled row is needed to prove `hasMore`. */
  limit: number;
  /** Last row of the previous page: only strictly older rows are returned. */
  after?: NewestFirstPosition;
  /** Clock difference allowed between the `event_at` stamp and the provider ingest time. */
  skewMs: number;
  /**
   * Optional cache of per-file summaries. Used only on pages that continue a cursor, to skip a
   * file whose rows are all newer than `after`; results never depend on it.
   */
  fileSummaries?: FileSummaryStore;
  /**
   * Skip a file whose dictionary pages prove it holds no row matching `equals`. Off by default;
   * a file the check cannot prove, or one it runs out of allowance on, is simply read.
   */
  dictionarySkip?: boolean;
  /**
   * Files at or below this size are not checked: they are fetched whole anyway, so a check would
   * only fetch them twice. Defaults to just above the whole-object read threshold.
   */
  dictionaryMinFileBytes?: number;
}
/** Measurements of one newest-first read; numbers only, never names or keys. */
export interface NewestFirstReadMeter {
  /** Object-store requests the read budget admitted by the time the page was complete, all resolvers together. */
  requests: number;
  /** Bytes those requests reserved (failed reads keep their reservation). */
  bytes: number;
  /** Cached file summaries that were valid and used. */
  summaryCacheHits: number;
  /** Milliseconds the summary and dictionary lanes were spent (a lane that timed out counts its whole allowance). */
  summaryLaneMs: number;
  dictionaryLaneMs: number;
}
export interface NewestFirstReadResult {
  tableUuid: string;
  snapshotId: string | null;
  sequenceNumber: number;
  /** At most `limit` rows, newest first, each proven newer than every unread file. */
  records: LogArchiveRecord[];
  hasMore: boolean;
  /** Candidate data files after window pruning, and how many of them were opened. */
  filesTotal: number;
  filesRead: number;
  /** Files proven to add nothing (a cached summary or a dictionary), not counted in `filesRead`. */
  filesSkipped: number;
  /** Of those, the files the dictionary check excluded. */
  filesDictionarySkipped: number;
  /** Dictionary checks that could not be completed (budget, timeout, odd page) and read normally. */
  dictionaryFallbacks: number;
  meter: NewestFirstReadMeter;
}

/** Reads every page of one data file (a file is read only when its pages leave its own entry). */
async function readWholeDataFile(
  options: SnapshotPageOptions & { resolver: ReturnType<typeof safeReadResolver> },
  file: NewestFirstFile,
  pageSize: number,
  budget: { pages: number; maxRows: number; seen: Set<string>; failed: boolean }
): Promise<LogArchiveRecord[]> {
  const out: LogArchiveRecord[] = [];
  let cursor: SnapshotScanCursor | undefined;
  let startPosition: ManifestScanPosition | undefined = {
    manifest: file.manifest,
    entry: file.entry,
    row: 0,
  };
  try {
    for (;;) {
      // A failure elsewhere in the batch stops every file from starting another page.
      if (budget.failed) throw new Error('Archive newest-first read aborted');
      if (++budget.pages > 128)
        throw new IcebergBudgetError('Archive complete scan requires a cursor');
      const result = await readPage({
        ...options,
        pageSize,
        cursor,
        startPosition,
        onlyEntry: { manifest: file.manifest, entry: file.entry },
      });
      startPosition = undefined;
      // Charged as each page arrives (synchronously), so parallel files share one row budget.
      for (const row of result.records) {
        budget.seen.add(JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]));
        if (budget.seen.size > budget.maxRows)
          throw new IcebergBudgetError('Archive materialized row budget exceeded');
      }
      out.push(...result.records);
      const next = result.nextCursor?.position;
      if (result.complete || !next || next.manifest !== file.manifest || next.entry !== file.entry)
        return out;
      cursor = result.nextCursor;
    }
  } catch (error) {
    budget.failed = true;
    throw error;
  }
}

/**
 * Newest-first page of one fixed snapshot of a Pipeline table, reading only as many data files
 * as needed: files are opened in descending order of their `event_at` ceiling and reading stops
 * once `limit + 1` rows are newer than every unread file. Budget exhaustion before that point
 * throws (never a short page); `snapshotId` pins the snapshot for follow-up pages.
 */
export async function readSnapshotNewestFirst(
  options: NewestFirstReadOptions
): Promise<NewestFirstReadResult> {
  const {
    sourceDataset,
    limit,
    after,
    skewMs,
    fileSummaries,
    dictionarySkip,
    dictionaryMinFileBytes,
    ...rest
  } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error('Invalid newest-first limit');
  const scope: SnapshotReadOptions = {
    ...rest,
    sourceDatasets: [sourceDataset],
    // `after.at + 1` must stay a safe integer; at the very top the rows' own position check decides.
    ...(after && after.at < Number.MAX_SAFE_INTEGER
      ? { eventAtTo: Math.min(rest.eventAtTo ?? Number.MAX_SAFE_INTEGER, after.at + 1) }
      : {}),
  };
  const limits = validateRead(scope);
  const metadata = scope.table.metadata;
  if (inspectLogArchiveTable(metadata).mode !== 'pipeline')
    throw new Error('Newest-first reads require a Pipeline table');
  const { id, sequence } = snapshotIdentity(scope);
  const base = { tableUuid: metadata['table-uuid'], snapshotId: id, sequenceNumber: sequence };
  if (id === null)
    return {
      ...base,
      records: [],
      hasMore: false,
      filesTotal: 0,
      filesRead: 0,
      filesSkipped: 0,
      filesDictionarySkipped: 0,
      dictionaryFallbacks: 0,
      meter: { requests: 0, bytes: 0, summaryCacheHits: 0, summaryLaneMs: 0, dictionaryLaneMs: 0 },
    };
  const resolver = newResolver(scope, limits);
  const plan = new NewestFirstPlan(
    await collectNewestFirstFiles({
      metadata,
      snapshotId: id,
      resolver,
      skewMs,
      eventAtFrom: scope.eventAtFrom,
      maxFiles: limits.maxFiles,
      manifestLookahead: normalizeArchiveReadConcurrency(scope.concurrency),
    })
  );
  const rows = new NewestFirstRows(after, limits.maxRows);
  const pageOptions = { ...scope, snapshotId: id, resolver };
  const pageSize = Math.min(128, limits.maxRows);
  const budget = {
    pages: 0,
    maxRows: limits.maxRows,
    seen: new Set<string>(),
    failed: false,
  };
  let filesRead = 0;
  let filesSkipped = 0;
  let filesDictionarySkipped = 0;
  let dictionaryFallbacks = 0;
  let summaryCacheHits = 0;
  // Summaries are built on their own resolver: an optimisation that runs out of budget must not
  // spend the budget the real read needs.
  let summaryResolver: ReturnType<typeof newResolver> | undefined;
  const summaryProfile = inspectLogArchiveTable(metadata);
  const fresh = new Map<string, FileSummary>();
  // Waiting on the cache or building a summary also runs the real read's clock, so all of that
  // work shares one small allowance per request; the first timeout (or running dry) switches the
  // optimisation off for the rest of the request.
  // Dictionary checks have a lane of their own so a slow one never switches the summaries off.
  // `active`/`mark` make the lanes count real time: waits that overlap (a batch runs its files in
  // parallel) are charged once, not once per file.
  const summaryLane = { left: FILE_SUMMARY_TOTAL_MS, used: 0, active: 0, mark: 0 };
  const dictionaryLane = { left: DICTIONARY_TOTAL_MS, used: 0, active: 0, mark: 0 };
  let extended = 0;
  const cacheStep = async <T>(
    work: () => Promise<T>,
    lane = summaryLane
  ): Promise<T | undefined> => {
    const began = Date.now();
    // Time the waits already in flight have used but not yet been charged for.
    const allowance = lane.left - (lane.active > 0 ? began - lane.mark : 0);
    if (allowance <= 0) return undefined;
    if (lane.active === 0) lane.mark = began;
    lane.active++;
    const result = await withinMs(allowance, work());
    lane.active--;
    const now = Date.now();
    // Whoever finishes first is charged the time since the last charge; the rest of an overlap
    // is already paid for.
    const spent = Math.max(0, now - lane.mark);
    lane.mark = now;
    // The read's own clock does not run while it waits on the optional work.
    const grant = Math.min(spent, FILE_SUMMARY_TOTAL_MS + DICTIONARY_TOTAL_MS - extended);
    extended += grant;
    resolver.extendDeadline(grant);
    lane.left -= spent;
    // Reported separately from `left`: a timeout zeroes `left` but must not erase earlier waits.
    lane.used += result === undefined ? Math.max(spent, allowance) : spent;
    if (result === undefined) lane.left = 0;
    return result;
  };
  // Dictionary checks get their own resolver and byte allowance for the same reason.
  let dictionaryResolver: ReturnType<typeof newResolver> | undefined;
  const dictionaryBudget: DictionaryBudget = {
    bytesLeft: DICTIONARY_REQUEST_MAX_BYTES,
    filesLeft: DICTIONARY_REQUEST_MAX_FILES,
  };
  const dictionaryMin = dictionaryMinFileBytes ?? WHOLE_OBJECT_READ_BYTES;
  // An empty filter (`{}`) has nothing to prove: no file is opened for it.
  const equalsFilter = LOG_ARCHIVE_EQUALS_FIELDS.some((field) => scope.equals?.[field]?.length)
    ? scope.equals
    : undefined;
  const dictionaryExcludes = async (file: NewestFirstFile): Promise<boolean> => {
    if (
      !dictionarySkip ||
      !equalsFilter ||
      // Without range reads a check would fetch the whole file, and so would the real read.
      typeof scope.store.size !== 'function' ||
      typeof scope.store.readRange !== 'function' ||
      file.fileSize <= dictionaryMin ||
      dictionaryLane.left <= 0 ||
      dictionaryBudget.bytesLeft <= 0 ||
      dictionaryBudget.filesLeft <= 0
    )
      return false;
    dictionaryBudget.filesLeft--;
    const excluded = await cacheStep(async (): Promise<boolean | null> => {
      try {
        dictionaryResolver ??= newResolver(scope, limits);
        const parquet = await dictionaryResolver.openParquet(file.path, file.fileSize);
        if (Number(parquet.metadata.num_rows) !== file.recordCount) return false;
        return await dictionaryExcludesFile({
          file: parquet,
          profile: summaryProfile,
          equals: equalsFilter,
          budget: dictionaryBudget,
        });
      } catch {
        // Any trouble means "not proven": the file is read normally (counted once, below).
        return null;
      }
    }, dictionaryLane);
    // No answer, a failure or a late answer: the file is read normally.
    if (excluded === undefined || excluded === null) dictionaryFallbacks++;
    return excluded === true;
  };
  const cachedSummary = async (file: NewestFirstFile): Promise<FileSummary | undefined> => {
    if (!after || !fileSummaries) return undefined;
    const key = fileSummaryKey(file, scope.tenantKey, sourceDataset);
    const stored = await cacheStep(() => fileSummaries.get([key]));
    const valid = validFileSummary(stored?.get(key), file.recordCount);
    if (valid) summaryCacheHits++;
    return valid;
  };
  const builtSummary = async (file: NewestFirstFile): Promise<FileSummary | undefined> => {
    const summary = await cacheStep(async () => {
      summaryResolver ??= newResolver(scope, limits);
      return summarizeDataFile({
        resolver: summaryResolver,
        profile: summaryProfile,
        file,
        tenantKey: scope.tenantKey,
        sourceDataset,
      });
    });
    if (summary) fresh.set(fileSummaryKey(file, scope.tenantKey, sourceDataset), summary);
    return summary;
  };
  // A cached summary decides first (no file access); then the dictionary; a summary is built last.
  const canSkip = async (file: NewestFirstFile): Promise<boolean> => {
    let summary = await cachedSummary(file);
    if (summary && after && summaryExcludes(summary, after.at)) return true;
    if (await dictionaryExcludes(file)) {
      filesDictionarySkipped++;
      return true;
    }
    if (!summary && after && fileSummaries) summary = await builtSummary(file);
    return summary && after ? summaryExcludes(summary, after.at) : false;
  };
  const finish = (page: ReturnType<NewestFirstRows['page']>) =>
    page.state === 'ready'
      ? {
          ...base,
          records: page.rows,
          hasMore: page.hasMore,
          filesTotal: plan.files.length,
          filesRead,
          filesSkipped,
          filesDictionarySkipped,
          dictionaryFallbacks,
          meter: {
            requests:
              resolver.stats().requests +
              (summaryResolver?.stats().requests ?? 0) +
              (dictionaryResolver?.stats().requests ?? 0),
            bytes:
              resolver.stats().bytes +
              (summaryResolver?.stats().bytes ?? 0) +
              (dictionaryResolver?.stats().bytes ?? 0),
            summaryCacheHits,
            summaryLaneMs: Math.min(FILE_SUMMARY_TOTAL_MS, summaryLane.used),
            dictionaryLaneMs: Math.min(DICTIONARY_TOTAL_MS, dictionaryLane.used),
          },
        }
      : undefined;
  for (;;) {
    const ready = finish(rows.page(limit, plan.frontier));
    if (ready) return ready;
    const batch = plan.take(normalizeArchiveReadConcurrency(scope.concurrency));
    if (!batch.length) throw new Error('Newest-first planner exhausted without a page');
    const results = await Promise.all(
      batch.map(async ({ file }) =>
        (await canSkip(file)) ? null : readWholeDataFile(pageOptions, file, pageSize, budget)
      )
    );
    if (fresh.size && fileSummaries) {
      await cacheStep(async () => {
        await fileSummaries.put(new Map(fresh));
        return true;
      });
      fresh.clear();
    }
    // Rows enter and files complete only after the whole batch read, so a failure above never
    // leaves a half-read file marked as read.
    batch.forEach(({ index }, i) => {
      const read = results[i];
      if (read) {
        rows.add(read);
        filesRead++;
      } else {
        filesSkipped++;
      }
      plan.markRead(index);
    });
  }
}

/** Source-delete proof is private and includes expired rows, including expiry
 * zero. It compares the actual logical record fields at the exact receipt
 * snapshot; public readers retain their unconditional expiry filter. */
export async function verifySnapshotBatch(
  options: SnapshotReadOptions & { expectedRecords: readonly LogArchiveRecord[] }
): Promise<Omit<SnapshotReadResult, 'records'>> {
  if (
    !options.snapshotId ||
    !options.expectedRecords.length ||
    options.expectedRecords.length > 1000
  )
    throw new Error('Invalid archive verification batch');
  const expected = new Map<string, LogArchiveRecord>();
  for (const row of options.expectedRecords) {
    assertLogArchiveRecord(row);
    if (
      row.tenant_key !== options.tenantKey ||
      !options.sourceDatasets.includes(row.source_dataset)
    )
      throw new Error('Verification batch scope differs');
    const key = JSON.stringify([row.source_dataset, row.event_id]);
    const old = expected.get(key);
    if (old && !LOG_ARCHIVE_FIELDS.every(({ name }) => old[name] === row[name]))
      throw new IcebergBatchCollisionError('Verification identity collision');
    expected.set(key, row);
  }
  let proof: SnapshotReadResult | undefined;
  for (let start = 0; start < options.expectedRecords.length; start += 100) {
    const chunk = options.expectedRecords.slice(start, start + 100);
    const found = new Set<string>();
    proof = await scanSnapshotRecords({
      ...options,
      eventIds: chunk.map((row) => row.event_id),
      visitRow: (row) => {
        const key = JSON.stringify([row.source_dataset, row.event_id]);
        const wanted = expected.get(key);
        if (!wanted) return;
        if (!LOG_ARCHIVE_FIELDS.every(({ name }) => wanted[name] === row[name]))
          throw new IcebergBatchCollisionError('Archive verification record differs');
        found.add(key);
      },
    });
    for (const row of chunk)
      if (!found.has(JSON.stringify([row.source_dataset, row.event_id])))
        throw new Error('Archive verification record missing');
  }
  if (!proof) throw new Error('Archive verification proof unavailable');
  return {
    tableUuid: proof.tableUuid,
    snapshotId: proof.snapshotId,
    sequenceNumber: proof.sequenceNumber,
  };
}

export interface SnapshotRowDelete {
  filePath: string;
  pos: string;
  partitionSpecId: number;
  partition: Record<string, unknown>;
  eventId: string;
  payloadHmac: string;
  expiresAt: number | null;
}
export interface SnapshotRowDeletePage extends Omit<SnapshotPageResult, 'records'> {
  physicalFingerprint: string;
  deletes: SnapshotRowDelete[];
}

/** Internal position planner. The ciphertext column is never decoded unless
 * an actual equality-delete predicate requires it (a small file fetched whole
 * does carry that column's bytes in the resolver's request-local cache). Logical expiry is a filter
 * for TTL plans and never hides an erased subject's expired physical rows. */
export async function planSnapshotRowDeletePage(
  options: SnapshotPageOptions,
  kind: 'expired' | 'subject'
): Promise<SnapshotRowDeletePage> {
  if (options.matchAll && kind !== 'expired') throw new Error('Invalid purge scope');
  if (
    kind === 'subject' &&
    (!options.subjectIds ||
      options.subjectIds.length !== 1 ||
      options.sourceDatasets.length !== 1 ||
      options.sourceDatasets[0] !== 'pii.pii_log')
  )
    throw new Error('Invalid subject deletion scope');
  return planRowPositions(options, kind, false);
}

export function scanSnapshotSubjectFilesPage(
  options: SnapshotPageOptions
): Promise<SnapshotRowDeletePage> {
  if (
    !options.subjectIds ||
    options.subjectIds.length !== 1 ||
    options.sourceDatasets.length !== 1 ||
    options.sourceDatasets[0] !== 'pii.pii_log'
  )
    throw new Error('Invalid physical subject scope');
  return planRowPositions(options, 'subject', true);
}
/** Physical TTL inventory includes rows already hidden by position deletes. */
export function scanSnapshotExpiredFilesPage(
  options: SnapshotPageOptions
): Promise<SnapshotRowDeletePage> {
  return planRowPositions(options, 'expired', true);
}
async function planRowPositions(
  options: SnapshotPageOptions,
  kind: 'expired' | 'subject',
  includeDeletedRows: boolean
): Promise<SnapshotRowDeletePage> {
  const deletes: SnapshotRowDelete[] = [];
  const result = await readPage({
    ...options,
    planRows: true,
    includeDeletedRows,
    visitRow: (row, path, position, entry) => {
      if (
        kind === 'expired' &&
        !options.matchAll &&
        (row.expires_at === null || row.expires_at > options.nowMs)
      )
        return;
      deletes.push({
        filePath: path,
        pos: position.toString(),
        partitionSpecId: entry.partition_spec_id ?? 0,
        partition: entry.data_file.partition,
        eventId: row.event_id,
        payloadHmac: row.payload_hmac,
        expiresAt: row.expires_at,
      });
    },
  });
  const { records: _records, ...page } = result;
  return {
    ...page,
    physicalFingerprint: await logArchivePhysicalFingerprint(options.table.metadata),
    deletes,
  };
}

/** Internal TTL planner; expired rows never pass through the public reader. */
export async function planExpiredRowDeletes(
  options: SnapshotReadOptions
): Promise<{ snapshotId: string | null; deletes: { file_path: string; pos: bigint }[] }> {
  const deletes: { file_path: string; pos: bigint }[] = [];
  const result = await scanSnapshotRecords({
    ...options,
    visitRow: (row, path, position) => {
      if (row.expires_at !== null && row.expires_at <= options.nowMs)
        deletes.push({ file_path: path, pos: position });
    },
  });
  return { snapshotId: result.snapshotId, deletes };
}
