import {
  LOG_ARCHIVE_READ_LIMITS,
  R2SqlClient,
  countSnapshotRecords,
  inspectLogArchiveColdTable,
  logArchiveTenantBucket,
  normalizeArchiveReadConcurrency,
  R2SqlOrderUnsupportedError,
  readR2SqlNewestFirst,
  readR2SqlWindow,
  readSnapshotNewestFirst,
  readSnapshotRecords,
  type FileSummaryStore,
  type IcebergCatalogPort,
  type IcebergObjectStore,
  type LogArchiveEquals,
  type LogArchiveRecord,
  type IcebergLoadedTable,
  type NewestFirstReadMeter,
  type OpenedColdArchive,
  ColdSnapshotUnavailableError,
} from '@authrim/ar-lib-logging/iceberg';
import type { LogArchiveQueryPort } from './log-archive-query-port';
import {
  WINDOW_END,
  archiveColdReadSetting,
  createColdReadSource,
  encodeCompositePin,
  loadCompleteRuns,
  parseCompositePin,
  planSegments,
  runsVersion,
  windowBounds,
  type ColdReadSource,
} from './log-iceberg-cold-read';
import {
  assertPinned,
  coldArchiveTouched,
  defaultCatalog,
  resolveColdArchiveConfig,
} from './log-archive-cold-archive';
import { createLogIcebergFileSummaryStore } from './log-iceberg-file-summaries';
import { ensureDatabaseAdapter } from '../db';
import {
  resolvePlatformSettingsWithSources,
  type EffectiveSettingsEnv,
} from './effective-settings';
import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import {
  assertLogIcebergActivated,
  assertLogIcebergRemoteConfig,
  resolveLogIcebergConfig,
  type LogIcebergConfig,
} from './log-iceberg-config';
import {
  createLogIcebergCatalog,
  createLogIcebergObjectStore,
  validateLogIcebergTable,
  type LogIcebergCatalogEnv,
} from './log-iceberg-catalog';
import { createLogIcebergWritePort } from './log-iceberg-runtime';
import { decryptLogIcebergRecord } from './log-iceberg-record';
import {
  decodeLogIcebergRow,
  decryptProtectedLogIcebergDetail,
  type LogIcebergSqlRow,
} from './log-iceberg-row-codec';
import { SqlLogIcebergRecordStore } from './log-iceberg-store';
import { filterUnErasedLogIcebergRecords } from './log-iceberg-erasure-filter';
import { createLogIcebergKeyResolver } from './log-iceberg-keys';
import { filterPublishedCoreLogRecords } from './log-iceberg-core-publication';

export interface LogIcebergReadScope {
  tenantId: string;
  sourceDataset: string;
  eventId?: string;
  fromMs?: number;
  toMs?: number;
  now?: number;
  /**
   * Equality filters on plaintext archive columns. They only reduce what is read and decrypted;
   * the caller's SQL must apply the same filters, so results are identical either way.
   */
  equals?: LogIcebergEquals;
}
export type LogIcebergEquals = LogArchiveEquals;
/** Row filters apply unless the operator turned them off (AUTHRIM_LOG_ARCHIVE_ROW_FILTERS=off). */
function rowFilters(
  env: { AUTHRIM_LOG_ARCHIVE_ROW_FILTERS?: string },
  input: { equals?: LogIcebergEquals }
): boolean {
  return !!input.equals && env.AUTHRIM_LOG_ARCHIVE_ROW_FILTERS !== 'off';
}
/**
 * Only datasets whose event_at is stamped by the server when it writes the row can be pruned:
 * the row filter in reader.ts also drops rows whose provider ingest time precedes the bound, so
 * a dataset carrying a sender-supplied (possibly future) event_at, e.g. SDK diagnostics, must
 * always be read in full.
 */
export const LOG_ICEBERG_PRUNABLE_DATASETS: ReadonlySet<string> = new Set([
  'core.audit_log',
  'core.event_log',
  'admin.admin_audit_log',
  'runtime.system_events',
]);
/**
 * Pipeline files are pruned with the provider ingest-day partition and the snapshot commit time
 * (never column statistics, which Pipeline does not keep trustworthy). A row with
 * event_at >= fromMs was ingested at about event_at (buffering only delays ingest, and the commit
 * follows the ingest), so ingest and commit are >= fromMs minus the clock skew between the Worker
 * that stamps event_at and the provider that stamps ingest time. The margin covers that skew; the
 * default equals the readiness probe's PROBE_PROVIDER_INGEST_SKEW_MS. Only a lower bound is used,
 * so late commits and delayed ingest can never hide a row. Backfilled rows whose event_at is newer
 * than their ingest time are not produced by any writer. Override: env
 * AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS (60000..604800000, or 'off' to disable pruning).
 */
export const LOG_ICEBERG_READ_WINDOW_MARGIN_MS = 10 * 60 * 1000;
export function resolveLogIcebergReadWindowMargin(value: string | undefined): number | null {
  if (value === undefined || value === '') return LOG_ICEBERG_READ_WINDOW_MARGIN_MS;
  if (value === 'off') return null;
  const parsed = /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  // An unusable override falls back to the safe default rather than widening or removing the bound.
  return Number.isSafeInteger(parsed) && parsed >= 60_000 && parsed <= 7 * 86_400_000
    ? parsed
    : LOG_ICEBERG_READ_WINDOW_MARGIN_MS;
}
/** Options that skip Pipeline files committed before the window; empty when pruning is unsafe. */
export function logIcebergWindowPruning(
  mode: LogIcebergConfig['mode'],
  fromMs: number | undefined,
  marginMs: number | null,
  eventId?: string,
  dataset?: string
): { providerIngestedAtFrom?: number; dataManifestsAddedFrom?: number } {
  if (
    mode !== 'pipeline' ||
    eventId ||
    fromMs === undefined ||
    marginMs === null ||
    !dataset ||
    !LOG_ICEBERG_PRUNABLE_DATASETS.has(dataset)
  )
    return {};
  const bound = fromMs - marginMs;
  return bound > 0 ? { providerIngestedAtFrom: bound, dataManifestsAddedFrom: bound } : {};
}
export class LogIcebergSnapshotExpiredError extends Error {
  constructor() {
    super('log_iceberg_snapshot_expired');
    this.name = 'LogIcebergSnapshotExpiredError';
  }
}
/** The row's own timestamp column and the archive's event_at disagree: newest-first is unsafe. */
export class LogIcebergOrderMismatchError extends Error {
  constructor() {
    super('log_iceberg_order_mismatch');
    this.name = 'LogIcebergOrderMismatchError';
  }
}
export interface LogIcebergNewestFirstInput extends Omit<LogIcebergReadScope, 'eventId'> {
  /** Settled rows wanted from the archive (before this layer's filters). */
  limit: number;
  /** Position of the last raw record of the previous chunk: only strictly older rows follow. */
  after?: { at: number; id: string };
  /** Pins the snapshot of an earlier page of the same listing. */
  snapshotId?: string;
  /** The view column that orders the rows, which must equal the archive's event_at. */
  timestamp: { column: string; unit: 'seconds' | 'milliseconds' };
}
export interface LogIcebergNewestFirstResult {
  rows: LogIcebergSqlRow[];
  /** More archive rows follow `last`. */
  hasMore: boolean;
  /** Last raw record read (also when the filters dropped it); the next chunk's `after`. */
  last?: { at: number; id: string };
  /** Null while the table has no snapshot yet (an empty archive), so there is nothing to pin. */
  snapshotId: string | null;
  consistency: LogIcebergDatasetReadResult['consistency'];
  pendingDeliveries: number;
  filesRead: number;
  filesTotal: number;
  /**
   * The chunk ended at a byte ceiling, short of `limit`. The caller should then ask only for the
   * rows it still misses: a larger request would return the same size of chunk again.
   */
  byteCut?: boolean;
  /** Numbers describing how the archive was read (see NewestFirstReadMeter). */
  filesSkipped: number;
  filesDictionarySkipped: number;
  dictionaryFallbacks: number;
  meter: NewestFirstReadMeter;
}
interface ReadWatermark {
  table_uuid: string;
  minimum_sequence_number: number;
  snapshot_id: string;
}

/** A higher sequence after a rollback does not prove coverage. Maintenance
 * advances this anchor to a proven current descendant BEFORE expiring ancestry. */
export function assertLogIcebergWatermarkLineage(
  table: IcebergLoadedTable,
  watermark: ReadWatermark | null,
  /** The snapshot actually read (a pinned page); the current snapshot when absent. */
  startSnapshotId?: string
): void {
  if (!watermark) return;
  let id: string | number | bigint | undefined | null =
    startSnapshotId ?? table.metadata['current-snapshot-id'];
  const seen = new Set<string>();
  while (id !== undefined && id !== null) {
    const key: string = String(id);
    if (seen.has(key)) break;
    seen.add(key);
    const snapshot = table.metadata.snapshots?.find(
      (entry) => String(entry['snapshot-id']) === key
    );
    if (!snapshot) break;
    if (
      key === watermark.snapshot_id &&
      snapshot['sequence-number'] === watermark.minimum_sequence_number
    )
      return;
    id = snapshot['parent-snapshot-id'];
  }
  throw new Error('log_iceberg_read_watermark_lineage_incomplete');
}
export interface LogIcebergDatasetReadResult {
  rows: LogIcebergSqlRow[];
  hasArchive: boolean;
  /** Pipeline acknowledgement is not an assertion of Parquet/query visibility. */
  consistency: 'eventual' | 'snapshot' | 'local_hot_only';
  pendingDeliveries: number;
}
/** Rows a scope holds, counted; a count stops at `LOG_ICEBERG_COUNT_MAX_ROWS` and says so. */
export interface LogIcebergDatasetCountResult {
  count: number;
  /** True when the scope holds `count` rows or more (the count stopped at the ceiling). */
  atLeast: boolean;
  hasArchive: boolean;
  consistency: LogIcebergDatasetReadResult['consistency'];
  pendingDeliveries: number;
}
/** Where a count stops. The checks that count ("any activity in 30 days?") need no more. */
export const LOG_ICEBERG_COUNT_MAX_ROWS = 10_000;
/** Rows gathered between two rounds of the erasure and publication filters (one query per 64). */
const COUNT_FILTER_BATCH = 512;
/** Wall time a count may take in all, hot rows and archive together (the archive's own is 10 s). */
export const LOG_ICEBERG_COUNT_DEADLINE_MS = 20_000;
interface ReadPorts {
  catalog?: IcebergCatalogPort;
  store: (table: Awaited<ReturnType<IcebergCatalogPort['loadTable']>>) => IcebergObjectStore;
  tenantKey: (tenantId: string) => Promise<string>;
  admin: DatabaseAdapter;
  /** Overlapping archive file reads; the reader applies its own default when absent. */
  readConcurrency?: number;
  /** Best-effort per-file summary cache for cursor pages; absent when no KV is bound. */
  fileSummaries?: FileSummaryStore;
  /** When set, archive rows come from R2 SQL (always the current snapshot) instead of data files. */
  sql?: Pick<R2SqlClient, 'query'>;
  /** The cold table; days the cold transfer completed are read from it instead of the hot table. */
  cold?: ColdReadSource;
  /**
   * The cold table read through R2 SQL (its own bucket, so its own client): only with `sql`. Days
   * the cold transfer completed are read from it instead of the hot table, one table per day.
   */
  coldSql?: {
    client: Pick<R2SqlClient, 'query'>;
    namespace: string;
    table: string;
    tableUuid: string;
    /** Proves the table behind the name is the configured one; run before the first cold query. */
    verify?: () => Promise<void>;
  };
}

function validateScope(input: LogIcebergReadScope): number {
  if (
    !input.tenantId ||
    input.tenantId.length > 256 ||
    !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$/.test(input.sourceDataset)
  )
    throw new Error('log_iceberg_read_scope_invalid');
  if (input.eventId !== undefined && (!input.eventId || input.eventId.length > 256))
    throw new Error('log_iceberg_read_scope_invalid');
  const now = input.now ?? Date.now();
  for (const value of [now, input.fromMs, input.toMs])
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error('log_iceberg_read_window_invalid');
  if (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs)
    throw new Error('log_iceberg_read_window_invalid');
  return now;
}
function mergeRecords(records: readonly LogArchiveRecord[], now: number): LogArchiveRecord[] {
  const unique = new Map<string, LogArchiveRecord>();
  let bytes = 0;
  for (const record of records) {
    const id = JSON.stringify([record.tenant_key, record.source_dataset, record.event_id]);
    const previous = unique.get(id);
    // Compare all semantic values. Nonces, key versions and storage generations
    // may differ after restore; expiry and logical payload may never change.
    if (previous) {
      for (const name of Object.keys(record) as (keyof LogArchiveRecord)[]) {
        if (
          ['detail_ciphertext', 'detail_key_version', 'storage_generation', 'ingested_at'].includes(
            name
          )
        )
          continue;
        if (record[name] !== previous[name]) throw new Error('log_iceberg_event_id_collision');
      }
      continue;
    }
    if (record.expires_at !== null && record.expires_at <= now) continue;
    bytes += new TextEncoder().encode(JSON.stringify(record)).byteLength;
    if (bytes > 4 * 1024 * 1024 || unique.size >= 10000)
      throw new Error('log_iceberg_read_budget_exceeded');
    unique.set(id, record);
  }
  return [...unique.values()];
}

/** Explicit ports permit deterministic concurrency/failure tests; production
 * only instantiates this behind the required new-mode activation check. */
export function createLogIcebergReadPort(
  env: LogIcebergCatalogEnv,
  config: LogIcebergConfig,
  ports: ReadPorts
): LogArchiveQueryPort {
  /** Where the archive table lives for R2 SQL; only a remote archive has one. */
  function sqlTarget() {
    assertLogIcebergRemoteConfig(config);
    return { namespace: config.namespace, table: config.table };
  }
  async function loadArchiveTable() {
    if (!ports.catalog) throw new Error('log_iceberg_catalog_unavailable');
    const watermark = await ports.admin.queryOne<{
      table_uuid: string;
      minimum_sequence_number: number;
      snapshot_id: string | null;
    }>(
      `SELECT scope_id AS table_uuid,epoch_or_version AS minimum_sequence_number,correlation_id AS snapshot_id FROM admin_coordination_state WHERE scope_id=? AND namespace='iceberg_watermark' AND state_key=?`,
      [config.tableUuid, config.tableUuid],
      { consistencyClass: 'primary_required' }
    );
    if (
      watermark &&
      (watermark.table_uuid !== config.tableUuid ||
        typeof watermark.snapshot_id !== 'string' ||
        !/^\d+$/.test(watermark.snapshot_id))
    )
      throw new Error('log_iceberg_read_watermark_invalid');
    const validWatermark: ReadWatermark | null = watermark
      ? {
          table_uuid: watermark.table_uuid,
          minimum_sequence_number: Number(watermark.minimum_sequence_number),
          snapshot_id: watermark.snapshot_id as string,
        }
      : null;
    const table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    assertLogIcebergWatermarkLineage(table, validWatermark);
    return { table, watermark: validWatermark };
  }
  function markerTables(cold: { tableUuid: string }) {
    assertLogIcebergRemoteConfig(config);
    return { hotTableUuid: config.tableUuid, coldTableUuid: cold.tableUuid };
  }
  /**
   * The window read, cut by day: completed days come from the cold table, the rest from the hot
   * one (`readHot` takes an exclusive end). An event-id lookup tries the hot table over the whole
   * window first, then the cold days.
   */
  async function readWindowSegments(
    input: LogIcebergReadScope,
    eventId: string | undefined,
    tenantKey: string,
    detailLookup: boolean,
    readHot: (
      fromMs: number | undefined,
      toExclusive: number
    ) => Promise<{ records: LogArchiveRecord[] }>
  ): Promise<{ records: LogArchiveRecord[] }> {
    const { lo, hi } = windowBounds(input.fromMs, input.toMs);
    if (!ports.cold) return readHot(input.fromMs, hi);
    const runs = await loadCompleteRuns(ports.admin, markerTables(ports.cold), lo, hi);
    if (runs.length === 0) return readHot(input.fromMs, hi);
    // A detail lookup does not know the day: hot first, then the completed days. Any other read
    // (an event-id filter included) keeps the day exclusive, so it never shows what a listing hides.
    if (eventId && detailLookup) {
      const hot = await readHot(input.fromMs, hi);
      if (hot.records.length > 0) return hot;
    }
    const records: LogArchiveRecord[] = [];
    let cold: OpenedColdArchive | undefined;
    // One budget for the whole read: every cold segment draws from what is left.
    const left = {
      maxFiles: LOG_ARCHIVE_READ_LIMITS.maxFiles,
      maxBytes: LOG_ARCHIVE_READ_LIMITS.maxBytes,
      deadline: Date.now() + LOG_ARCHIVE_READ_LIMITS.deadlineMs,
    };
    for (const segment of planSegments(lo, hi, runs)) {
      if (segment.kind === 'hot') {
        if (eventId && detailLookup) continue;
        records.push(
          ...(await readHot(segment.from === lo ? input.fromMs : segment.from, segment.to)).records
        );
        continue;
      }
      cold ??= await ports.cold.open();
      const page = await cold.readSegment({
        tenantKey,
        sourceDataset: input.sourceDataset,
        fromMs: segment.from,
        toMs: segment.to,
        limit: LOG_ARCHIVE_READ_LIMITS.maxRows + 1,
        ...(rowFilters(env, input) ? { equals: input.equals } : {}),
        ...(eventId ? { eventId } : {}),
        budget: { ...left },
      });
      left.maxFiles -= page.filesRead;
      left.maxBytes -= page.bytesRead;
      if (page.hasMore) throw new Error('log_iceberg_read_budget_exceeded');
      records.push(...page.records.filter((record) => !eventId || record.event_id === eventId));
    }
    return { records };
  }
  /**
   * The window read on R2 SQL when the cold table is read too: completed days come from the cold
   * table, the rest from the hot one, each day from one table only. As on the current engine, an
   * event-id lookup tries the hot table over the whole window first, then the completed days.
   */
  async function readSqlSegments(
    input: LogIcebergReadScope,
    eventId: string | undefined,
    tenantKey: string,
    detailLookup: boolean,
    now: number
  ): Promise<{ records: LogArchiveRecord[] }> {
    const coldSql = ports.coldSql as NonNullable<ReadPorts['coldSql']>;
    const { lo, hi } = windowBounds(input.fromMs, input.toMs);
    const tenantBucket = await logArchiveTenantBucket(tenantKey);
    const readSide = async (
      side: 'hot' | 'cold',
      from: number | undefined,
      to: number,
      maxRows: number
    ) => {
      if (side === 'cold') await coldSql.verify?.();
      return readR2SqlWindow({
        client: side === 'hot' ? (ports.sql as NonNullable<ReadPorts['sql']>) : coldSql.client,
        ...(side === 'hot' ? sqlTarget() : { namespace: coldSql.namespace, table: coldSql.table }),
        ...(side === 'cold' ? { cold: { tenantBucket } } : {}),
        tenantKey,
        sourceDataset: input.sourceDataset,
        eventAtFrom: from,
        eventAtTo: to >= WINDOW_END ? undefined : to,
        nowMs: now,
        ...(eventId ? { eventIds: [eventId] } : {}),
        ...(rowFilters(env, input) ? { equals: input.equals } : {}),
        maxRows,
      });
    };
    const runs = await loadCompleteRuns(ports.admin, markerTables(coldSql), lo, hi);
    if (runs.length === 0)
      return { records: await readSide('hot', input.fromMs, hi, LOG_ARCHIVE_READ_LIMITS.maxRows) };
    if (eventId && detailLookup) {
      const hot = await readSide('hot', input.fromMs, hi, LOG_ARCHIVE_READ_LIMITS.maxRows);
      if (hot.length > 0) return { records: hot };
    }
    const records: LogArchiveRecord[] = [];
    for (const segment of planSegments(lo, hi, runs)) {
      if (segment.kind === 'hot' && eventId && detailLookup) continue;
      const left = LOG_ARCHIVE_READ_LIMITS.maxRows - records.length;
      records.push(
        ...(await readSide(
          segment.kind,
          segment.from === lo ? input.fromMs : segment.from,
          segment.to,
          left
        ))
      );
    }
    return { records };
  }
  async function records(input: LogIcebergReadScope, eventId?: string, detailLookup = false) {
    const now = validateScope(input);
    const tenantKey = await ports.tenantKey(input.tenantId);
    // Never reverse these reads: a source can disappear while parts are read.
    // A subsequent primary watermark and fresh Catalog load cover that gap.
    const hot =
      config.mode === 'scheduled'
        ? await new SqlLogIcebergRecordStore(ports.admin).readTenant({
            tenantId: input.tenantId,
            tenantKey,
            sourceDataset: input.sourceDataset,
            now,
            fromMs: input.fromMs,
            toMs: input.toMs,
            eventId,
          })
        : [];
    if (config.localStagingOnly) {
      const eligible = await filterPublishedCoreLogRecords(
        ports.admin,
        input.tenantId,
        await filterUnErasedLogIcebergRecords(ports.admin, input.tenantId, hot)
      );
      return {
        all: mergeRecords(eligible, now).filter(
          (record) => !eventId || record.event_id === eventId
        ),
        now,
        tenantKey,
        hasArchive: false,
      };
    }
    const { table, watermark } = await loadArchiveTable();
    const cold = ports.sql
      ? ports.coldSql
        ? await readSqlSegments(input, eventId, tenantKey, detailLookup, now)
        : {
            records: await readR2SqlWindow({
              client: ports.sql,
              ...sqlTarget(),
              tenantKey,
              sourceDataset: input.sourceDataset,
              eventAtFrom: input.fromMs,
              eventAtTo:
                input.toMs === undefined || input.toMs === Number.MAX_SAFE_INTEGER
                  ? undefined
                  : input.toMs + 1,
              nowMs: now,
              ...(eventId ? { eventIds: [eventId] } : {}),
              ...(rowFilters(env, input) ? { equals: input.equals } : {}),
              maxRows: LOG_ARCHIVE_READ_LIMITS.maxRows,
            }),
          }
      : await readWindowSegments(input, eventId, tenantKey, detailLookup, async (fromMs, toMs) =>
          readSnapshotRecords({
            table,
            ...(ports.readConcurrency === undefined ? {} : { concurrency: ports.readConcurrency }),
            store: ports.store(table),
            tenantKey,
            sourceDatasets: [input.sourceDataset],
            nowMs: now,
            eventAtFrom: fromMs,
            eventAtTo: toMs >= WINDOW_END ? undefined : toMs,
            ...(eventId ? { eventIds: [eventId] } : {}),
            ...(rowFilters(env, input) ? { equals: input.equals } : {}),
            ...logIcebergWindowPruning(
              config.mode,
              fromMs,
              resolveLogIcebergReadWindowMargin(env.AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS),
              eventId,
              input.sourceDataset
            ),
            ...(watermark
              ? {
                  watermark: {
                    tableUuid: watermark.table_uuid,
                    minimumSequenceNumber: watermark.minimum_sequence_number,
                  },
                }
              : {}),
          })
        );
    const eligible = await filterPublishedCoreLogRecords(
      ports.admin,
      input.tenantId,
      await filterUnErasedLogIcebergRecords(ports.admin, input.tenantId, [...hot, ...cold.records])
    );
    const all = mergeRecords(eligible, now).filter(
      (record) => !eventId || record.event_id === eventId
    );
    return { all, now, tenantKey, hasArchive: cold.records.length > 0 };
  }
  async function decodeRows(
    input: LogIcebergReadScope,
    tenantKey: string,
    records: readonly LogArchiveRecord[],
    resolveKeys: ReturnType<typeof createLogIcebergKeyResolver>,
    check?: (row: LogIcebergSqlRow, record: LogArchiveRecord) => void
  ): Promise<LogIcebergSqlRow[]> {
    const rows: LogIcebergSqlRow[] = [];
    let bytes = 0;
    for (const record of records) {
      const body = await decryptLogIcebergRecord(
        record,
        { tenantKey, sourceDataset: input.sourceDataset },
        async (version) => resolveKeys(version)
      );
      const row = decodeLogIcebergRow(body, input.tenantId, record.event_id);
      check?.(row, record);
      bytes += new TextEncoder().encode(JSON.stringify(row)).byteLength;
      if (bytes > 4 * 1024 * 1024) throw new Error('log_iceberg_read_budget_exceeded');
      rows.push(row);
    }
    return rows;
  }
  async function deliveryStatus(input: LogIcebergReadScope): Promise<number> {
    const pending =
      config.mode === 'pipeline'
        ? await ports.admin.queryOne<{ count: number }>(
            "SELECT COUNT(*) AS count FROM log_iceberg_outbox WHERE tenant_id=? AND storage_generation=? AND state IN('pending','queued')",
            [input.tenantId, config.generation],
            { consistencyClass: 'primary_required' }
          )
        : null;
    const rawCount: unknown = pending?.count;
    if (
      config.mode === 'pipeline' &&
      (pending === null ||
        !(
          typeof rawCount === 'number' ||
          (typeof rawCount === 'string' && /^(0|[1-9][0-9]*)$/.test(rawCount))
        ))
    )
      throw new Error('log_iceberg_delivery_status_invalid');
    const pendingDeliveries = config.mode === 'scheduled' ? 0 : Number(rawCount);
    if (!Number.isSafeInteger(pendingDeliveries) || pendingDeliveries < 0)
      throw new Error('log_iceberg_delivery_status_invalid');
    return pendingDeliveries;
  }
  const consistency = (): LogIcebergDatasetReadResult['consistency'] =>
    config.localStagingOnly
      ? 'local_hot_only'
      : config.mode === 'pipeline'
        ? 'eventual'
        : 'snapshot';
  /**
   * One newest-first page where the Admin database is the whole store (no remote archive). The
   * rows are cut by position in SQL, so the size of the window never fails the read, unlike
   * `readTenant`. Row filters (`equals`) are not applied here: the stored rows are encrypted, and
   * the caller's own SQL filters the decoded rows and asks for the next chunk while it has too few.
   */
  async function hotStorePage(
    input: LogIcebergNewestFirstInput
  ): Promise<LogIcebergNewestFirstResult> {
    const now = validateScope(input);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
      throw new Error('log_iceberg_read_scope_invalid');
    // A cursor of another engine or of a deployment with an archive cannot be continued here.
    if (
      input.snapshotId !== undefined &&
      input.snapshotId !== LOG_ICEBERG_HOT_STORE_POSITION_MARKER
    )
      throw new LogIcebergSnapshotExpiredError();
    const factor = input.timestamp.unit === 'seconds' ? 1000 : 1;
    const resolveKeys = createLogIcebergKeyResolver(env);
    const tenantKey = await ports.tenantKey(input.tenantId);
    const page = await new SqlLogIcebergRecordStore(ports.admin).readTenantNewestFirst({
      tenantId: input.tenantId,
      tenantKey,
      sourceDataset: input.sourceDataset,
      now,
      fromMs: input.fromMs,
      toMs: input.toMs,
      limit: input.limit,
      ...(input.after ? { after: input.after } : {}),
    });
    // SQL ordered the ids by byte; the caller's engine may order other characters differently.
    if (!page.ordered) throw new LogIcebergOrderMismatchError();
    const eligible = await filterPublishedCoreLogRecords(
      ports.admin,
      input.tenantId,
      await filterUnErasedLogIcebergRecords(ports.admin, input.tenantId, page.records)
    );
    const rows = await decodeRows(
      input,
      tenantKey,
      mergeRecords(eligible, now),
      resolveKeys,
      (row, record) => {
        if (
          row.id !== record.event_id ||
          Number(row[input.timestamp.column]) * factor !== record.event_at
        )
          throw new LogIcebergOrderMismatchError();
      }
    );
    return {
      rows,
      hasMore: page.hasMore,
      ...(page.last ? { last: page.last } : {}),
      ...(page.byteCut ? { byteCut: true } : {}),
      snapshotId: LOG_ICEBERG_HOT_STORE_POSITION_MARKER,
      consistency: consistency(),
      pendingDeliveries: await deliveryStatus(input),
      filesRead: 0,
      filesTotal: 0,
      filesSkipped: 0,
      filesDictionarySkipped: 0,
      dictionaryFallbacks: 0,
      meter: { requests: 0, bytes: 0, summaryCacheHits: 0, summaryLaneMs: 0, dictionaryLaneMs: 0 },
    };
  }
  return {
    async readDataset(input: LogIcebergReadScope): Promise<LogIcebergDatasetReadResult> {
      // Key configuration is validated before the archive is touched, as it always was.
      const resolveKeys = createLogIcebergKeyResolver(env);
      const result = await records(input, input.eventId);
      const rows = await decodeRows(input, result.tenantKey, result.all, resolveKeys);
      return {
        rows,
        hasArchive: result.hasArchive,
        consistency: consistency(),
        pendingDeliveries: await deliveryStatus(input),
      };
    },
    /**
     * Counts what `readDataset` would return, without decrypting a row and without keeping the
     * rows: the archive is scanned a page at a time with only the identity, time, expiry, subject
     * and HMAC columns read, and each page goes through the same erasure and publication filters,
     * the same expiry rule and the same identity de-duplication before it is let go. The count
     * stops at `LOG_ICEBERG_COUNT_MAX_ROWS` (`atLeast`). On R2 SQL, or with no remote archive,
     * the rows are read as `readDataset` reads them (its budgets apply) and counted.
     */
    async countDataset(input: LogIcebergReadScope): Promise<LogIcebergDatasetCountResult> {
      const now = validateScope(input);
      // Key configuration is validated first, as every read does, although no row is decrypted.
      createLogIcebergKeyResolver(env);
      // A window that holds completed days is read from two tables: it is counted from the rows.
      const bounds = windowBounds(input.fromMs, input.toMs);
      const readsCold =
        ports.cold !== undefined &&
        !config.localStagingOnly &&
        !ports.sql &&
        (await loadCompleteRuns(ports.admin, markerTables(ports.cold), bounds.lo, bounds.hi))
          .length > 0;
      // With no remote archive the staged rows are the whole scope: they are paged below, bodies
      // unread, so the count is not bound by the window read's budget either.
      if (ports.sql || readsCold) {
        const result = await records(input, input.eventId);
        return {
          count: Math.min(result.all.length, LOG_ICEBERG_COUNT_MAX_ROWS),
          atLeast: result.all.length >= LOG_ICEBERG_COUNT_MAX_ROWS,
          hasArchive: result.hasArchive,
          consistency: consistency(),
          pendingDeliveries: await deliveryStatus(input),
        };
      }
      const tenantKey = await ports.tenantKey(input.tenantId);
      const deadline = Date.now() + LOG_ICEBERG_COUNT_DEADLINE_MS;
      /** Identity to payload HMAC: the same identity with another content is a collision. */
      const seen = new Map<string, string>();
      let count = 0;
      let pending: LogArchiveRecord[] = [];
      let hasArchive = false;
      /** Filters, expires and de-duplicates the rows gathered so far; true while under the ceiling. */
      const settle = async (): Promise<boolean> => {
        // Rows the filters drop (an erased subject's, say) never reach the ceiling: the deadline
        // bounds that walk, on the hot rows as on the archive.
        if (Date.now() > deadline) throw new Error('log_iceberg_count_deadline_exceeded');
        const batch = pending;
        pending = [];
        const eligible = await filterPublishedCoreLogRecords(
          ports.admin,
          input.tenantId,
          await filterUnErasedLogIcebergRecords(ports.admin, input.tenantId, batch)
        );
        for (const record of eligible) {
          if (input.eventId !== undefined && record.event_id !== input.eventId) continue;
          if (record.expires_at !== null && record.expires_at <= now) continue;
          const id = JSON.stringify([record.tenant_key, record.source_dataset, record.event_id]);
          const earlier = seen.get(id);
          if (earlier !== undefined) {
            // A read of these rows would fail on the collision; so does the count.
            if (earlier !== record.payload_hmac)
              throw new Error('log_iceberg_count_identity_collision');
            continue;
          }
          seen.set(id, record.payload_hmac);
          count++;
        }
        return count < LOG_ICEBERG_COUNT_MAX_ROWS;
      };
      /** Takes a page of rows; settles every `COUNT_FILTER_BATCH`; false once the ceiling is reached. */
      const deliver = async (rows: readonly LogArchiveRecord[]): Promise<boolean> => {
        pending.push(...rows);
        if (pending.length < COUNT_FILTER_BATCH) return true;
        under = await settle();
        return under;
      };
      let under = true;
      // Never reverse these reads (see `records`): the hot rows first, then the archive. The hot
      // rows are paged without their bodies, so a count is not bound by `readTenant`'s budget.
      if (config.mode === 'scheduled') {
        await new SqlLogIcebergRecordStore(ports.admin).countTenant(
          {
            tenantId: input.tenantId,
            tenantKey,
            sourceDataset: input.sourceDataset,
            now,
            fromMs: input.fromMs,
            toMs: input.toMs,
            eventId: input.eventId,
          },
          deliver
        );
      }
      if (under && pending.length) under = await settle();
      if (under && !config.localStagingOnly) {
        const { table, watermark } = await loadArchiveTable();
        await countSnapshotRecords({
          table,
          ...(ports.readConcurrency === undefined ? {} : { concurrency: ports.readConcurrency }),
          store: ports.store(table),
          tenantKey,
          sourceDatasets: [input.sourceDataset],
          nowMs: now,
          eventAtFrom: input.fromMs,
          eventAtTo:
            input.toMs === undefined || input.toMs === Number.MAX_SAFE_INTEGER
              ? undefined
              : input.toMs + 1,
          ...(input.eventId ? { eventIds: [input.eventId] } : {}),
          ...(rowFilters(env, input) ? { equals: input.equals } : {}),
          ...logIcebergWindowPruning(
            config.mode,
            input.fromMs,
            resolveLogIcebergReadWindowMargin(env.AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS),
            input.eventId,
            input.sourceDataset
          ),
          ...(watermark
            ? {
                watermark: {
                  tableUuid: watermark.table_uuid,
                  minimumSequenceNumber: watermark.minimum_sequence_number,
                },
              }
            : {}),
          onRecords: async (rows) => {
            hasArchive = true;
            return deliver(rows);
          },
        });
        if (under && pending.length) under = await settle();
      }
      return {
        count: Math.min(count, LOG_ICEBERG_COUNT_MAX_ROWS),
        atLeast: count >= LOG_ICEBERG_COUNT_MAX_ROWS,
        hasArchive,
        consistency: consistency(),
        pendingDeliveries: await deliveryStatus(input),
      };
    },
    /**
     * One newest-first page of a Pipeline archive, or null when this deployment or dataset cannot
     * be read that way (the caller then reads the whole window). Rows come newest first, each
     * proven newer than every unread file; `hasMore` is exact for the archive stream before this
     * layer's expiry, erasure and publication filters, so `next` is the last raw record read.
     */
    async readNewestFirstPage(
      input: LogIcebergNewestFirstInput
    ): Promise<LogIcebergNewestFirstResult | null> {
      if (
        config.localStagingOnly &&
        config.mode === 'scheduled' &&
        env.AUTHRIM_LOG_ARCHIVE_NEWEST_FIRST !== 'off' &&
        LOG_ICEBERG_PRUNABLE_DATASETS.has(input.sourceDataset)
      )
        return hotStorePage(input);
      const margin = resolveLogIcebergReadWindowMargin(
        env.AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS
      );
      if (
        env.AUTHRIM_LOG_ARCHIVE_NEWEST_FIRST === 'off' ||
        config.mode !== 'pipeline' ||
        config.localStagingOnly ||
        !ports.catalog ||
        // The margin only matters to file pruning; a SQL position query does not use it.
        (margin === null && !ports.sql) ||
        // Only datasets whose view time is event_at can be cut by position: a row whose view time
        // differs could sit outside the fetched rows and never reach the order check below.
        !LOG_ICEBERG_PRUNABLE_DATASETS.has(input.sourceDataset)
      )
        return null;
      const now = validateScope(input);
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
        throw new Error('log_iceberg_read_scope_invalid');
      const factor = input.timestamp.unit === 'seconds' ? 1000 : 1;
      const resolveKeys = createLogIcebergKeyResolver(env);
      const tenantKey = await ports.tenantKey(input.tenantId);
      const { table, watermark } = await loadArchiveTable();
      // A composite cursor (hot and cold snapshots and the completed days it was cut by) belongs
      // to a deployment that reads both tables; any other deployment cannot honour it.
      const pin = parseCompositePin(input.snapshotId);
      if (pin && !ports.cold) throw new LogIcebergSnapshotExpiredError();
      if (ports.cold && !ports.sql && input.snapshotId !== undefined && !pin)
        throw new LogIcebergSnapshotExpiredError();
      const hotSnapshotId = ports.cold && pin ? (pin.hot ?? undefined) : input.snapshotId;
      // R2 SQL cannot read a named snapshot: it always reads the latest, and pages are cut by an
      // exact (event_at, event_id) position, so a cursor's snapshot never expires on that engine.
      // A cursor from the current engine names a real snapshot this engine cannot honour.
      // With the cold table read too, the slot carries the completed-day digest instead (checked below).
      if (
        ports.sql &&
        !ports.coldSql &&
        input.snapshotId !== undefined &&
        input.snapshotId !== R2_SQL_POSITION_MARKER
      )
        throw new LogIcebergSnapshotExpiredError();
      if (
        !ports.sql &&
        hotSnapshotId !== undefined &&
        !table.metadata.snapshots?.some((item) => String(item['snapshot-id']) === hotSnapshotId)
      )
        throw new LogIcebergSnapshotExpiredError();
      // The watermark proof must hold for the snapshot actually read, not only the current one.
      if (!ports.sql && hotSnapshotId !== undefined) {
        try {
          assertLogIcebergWatermarkLineage(table, watermark, hotSnapshotId);
        } catch {
          // Maintenance moved the watermark past this snapshot: the cursor is no longer usable.
          throw new LogIcebergSnapshotExpiredError();
        }
      }
      // An order SQL cannot cut exactly (non-ASCII ids) is the same situation as a mismatched view
      // time: the caller reads the window instead.
      const sqlNewestFirst = async (options: Parameters<typeof readR2SqlNewestFirst>[0]) => {
        try {
          return await readR2SqlNewestFirst(options);
        } catch (error) {
          if (error instanceof R2SqlOrderUnsupportedError) throw new LogIcebergOrderMismatchError();
          throw error;
        }
      };
      const readHot = (range: {
        fromMs: number | undefined;
        toExclusive: number;
        after: { at: number; id: string } | undefined;
        limit: number;
        snapshotId: string | undefined;
      }) =>
        readSnapshotNewestFirst({
          table,
          store: ports.store(table),
          tenantKey,
          sourceDataset: input.sourceDataset,
          nowMs: now,
          limit: range.limit,
          skewMs: margin as number,
          eventAtFrom: range.fromMs,
          eventAtTo: range.toExclusive >= WINDOW_END ? undefined : range.toExclusive,
          ...(rowFilters(env, input) ? { equals: input.equals } : {}),
          ...(rowFilters(env, input) && env.AUTHRIM_LOG_ARCHIVE_DICTIONARY_SKIP !== 'off'
            ? { dictionarySkip: true }
            : {}),
          ...(range.after ? { after: range.after } : {}),
          ...(ports.fileSummaries && env.AUTHRIM_LOG_ARCHIVE_FILE_SUMMARIES !== 'off'
            ? { fileSummaries: ports.fileSummaries }
            : {}),
          ...(range.snapshotId === undefined ? {} : { snapshotId: range.snapshotId }),
          ...(ports.readConcurrency === undefined ? {} : { concurrency: ports.readConcurrency }),
          ...(watermark
            ? {
                watermark: {
                  tableUuid: watermark.table_uuid,
                  minimumSequenceNumber: watermark.minimum_sequence_number,
                },
              }
            : {}),
        });
      /**
       * Hot and cold pages joined: the window is cut by completed day, the newest part is read
       * first and the next part only while the page is short. The pins of both tables ride in the
       * cursor, together with a digest of the completed days it was cut by.
       */
      const compositePage = async () => {
        const source = ports.cold as ColdReadSource;
        const { lo, hi } = windowBounds(input.fromMs, input.toMs);
        const runs = await loadCompleteRuns(ports.admin, markerTables(source), lo, hi);
        const version = runsVersion(runs, lo, hi);
        // A day was completed (or its marker changed) since the first page: the cut moved.
        if (pin && pin.version !== version) throw new LogIcebergSnapshotExpiredError();
        let hotPin = pin?.hot ?? null;
        let coldPin = pin?.cold ?? null;
        let cold: OpenedColdArchive | undefined;
        // The first page pins both tables, also the one it does not read yet, so every later page
        // of the listing sees the same two snapshots (a re-copy in between stays invisible).
        const current = table.metadata['current-snapshot-id'];
        if (hotPin === null && current !== undefined && current !== null && Number(current) >= 0)
          hotPin = String(current);
        if (coldPin === null && runs.length > 0) {
          try {
            cold = await source.open();
          } catch (error) {
            if (error instanceof ColdSnapshotUnavailableError)
              throw new LogIcebergSnapshotExpiredError();
            throw error;
          }
          // An empty table is pinned as snapshot 0: rows copied later end the listing with a 410.
          coldPin = cold.snapshotId ?? '0';
        }
        const records: LogArchiveRecord[] = [];
        const total = {
          filesTotal: 0,
          filesRead: 0,
          filesSkipped: 0,
          filesDictionarySkipped: 0,
          dictionaryFallbacks: 0,
          meter: {
            requests: 0,
            bytes: 0,
            summaryCacheHits: 0,
            summaryLaneMs: 0,
            dictionaryLaneMs: 0,
          },
        };
        const left = {
          maxFiles: LOG_ARCHIVE_READ_LIMITS.maxFiles,
          maxBytes: LOG_ARCHIVE_READ_LIMITS.maxBytes,
          deadline: Date.now() + LOG_ARCHIVE_READ_LIMITS.deadlineMs,
        };
        let hasMore = false;
        // Rows can only be older than the cursor's position: later parts are skipped outright.
        const segments = planSegments(lo, hi, runs).filter(
          (segment) => !input.after || segment.from <= input.after.at
        );
        for (let index = 0; index < segments.length; index++) {
          const segment = segments[index];
          const wanted = input.limit - records.length;
          let more: boolean;
          if (segment.kind === 'hot') {
            const hot = await readHot({
              fromMs: segment.from === lo ? input.fromMs : segment.from,
              toExclusive: segment.to,
              after: input.after,
              limit: wanted,
              snapshotId: hotPin ?? undefined,
            });
            hotPin = hot.snapshotId ?? hotPin;
            records.push(...hot.records);
            total.filesTotal += hot.filesTotal;
            total.filesRead += hot.filesRead;
            total.filesSkipped += hot.filesSkipped;
            total.filesDictionarySkipped += hot.filesDictionarySkipped;
            total.dictionaryFallbacks += hot.dictionaryFallbacks;
            for (const key of Object.keys(total.meter) as (keyof NewestFirstReadMeter)[])
              total.meter[key] += hot.meter[key];
            more = hot.hasMore;
          } else {
            try {
              cold ??= await source.open(coldPin ?? undefined);
            } catch (error) {
              if (error instanceof ColdSnapshotUnavailableError)
                throw new LogIcebergSnapshotExpiredError();
              throw error;
            }
            coldPin = cold.snapshotId ?? coldPin ?? '0';
            const page = await cold.readSegment({
              tenantKey,
              sourceDataset: input.sourceDataset,
              fromMs: segment.from,
              toMs: segment.to,
              ...(input.after ? { after: input.after } : {}),
              limit: wanted,
              ...(rowFilters(env, input) ? { equals: input.equals } : {}),
              budget: { ...left },
            });
            left.maxFiles -= page.filesRead;
            left.maxBytes -= page.bytesRead;
            records.push(...page.records);
            total.filesTotal += page.filesRead;
            total.filesRead += page.filesRead;
            total.meter.requests += page.filesRead;
            total.meter.bytes += page.bytesRead;
            more = page.hasMore;
          }
          if (more || (records.length >= input.limit && index + 1 < segments.length)) {
            hasMore = true;
            break;
          }
        }
        return {
          records,
          hasMore,
          snapshotId: encodeCompositePin({ hot: hotPin, cold: coldPin, version }),
          ...total,
        };
      };
      /**
       * Hot and cold pages joined on R2 SQL: the window is cut by completed day exactly as on the
       * current engine, and the newest part is read first. No snapshot can be pinned, so the cursor
       * carries the digest of the completed days it was cut by, and only that: a day completed (or
       * its marker changed) since the first page ends the listing with a 410.
       */
      const sqlCompositePage = async () => {
        const coldSql = ports.coldSql as NonNullable<ReadPorts['coldSql']>;
        const { lo, hi } = windowBounds(input.fromMs, input.toMs);
        const runs = await loadCompleteRuns(ports.admin, markerTables(coldSql), lo, hi);
        const slot = `${R2_SQL_COMPOSITE_PREFIX}${runsVersion(runs, lo, hi)}`;
        if (input.snapshotId !== undefined && input.snapshotId !== slot)
          throw new LogIcebergSnapshotExpiredError();
        const tenantBucket = await logArchiveTenantBucket(tenantKey);
        const records: LogArchiveRecord[] = [];
        let hasMore = false;
        const segments = planSegments(lo, hi, runs).filter(
          (segment) => !input.after || segment.from <= input.after.at
        );
        for (let index = 0; index < segments.length; index++) {
          const segment = segments[index];
          const side = segment.kind;
          if (side === 'cold') await coldSql.verify?.();
          const part = await sqlNewestFirst({
            client: side === 'hot' ? (ports.sql as NonNullable<ReadPorts['sql']>) : coldSql.client,
            ...(side === 'hot'
              ? sqlTarget()
              : { namespace: coldSql.namespace, table: coldSql.table, cold: { tenantBucket } }),
            tenantKey,
            sourceDataset: input.sourceDataset,
            eventAtFrom: segment.from === lo ? input.fromMs : segment.from,
            eventAtTo: segment.to >= WINDOW_END ? undefined : segment.to,
            ...(rowFilters(env, input) ? { equals: input.equals } : {}),
            nowMs: now,
            limit: input.limit - records.length,
            ...(input.after ? { after: input.after } : {}),
          });
          records.push(...part.records);
          if (part.hasMore || (records.length >= input.limit && index + 1 < segments.length)) {
            hasMore = true;
            break;
          }
        }
        return { records, hasMore, snapshotId: slot };
      };
      const page = ports.sql
        ? {
            ...(ports.coldSql
              ? await sqlCompositePage()
              : {
                  ...(await sqlNewestFirst({
                    client: ports.sql,
                    ...sqlTarget(),
                    tenantKey,
                    sourceDataset: input.sourceDataset,
                    eventAtFrom: input.fromMs,
                    eventAtTo:
                      input.toMs === undefined || input.toMs === Number.MAX_SAFE_INTEGER
                        ? undefined
                        : input.toMs + 1,
                    ...(rowFilters(env, input) ? { equals: input.equals } : {}),
                    nowMs: now,
                    limit: input.limit,
                    ...(input.after ? { after: input.after } : {}),
                  })),
                  // Not a snapshot: a fixed marker that makes the admin cursor position-only. The
                  // current engine finds no such snapshot, so a cursor outlives an engine switch
                  // only as a 410.
                  snapshotId: R2_SQL_POSITION_MARKER,
                }),
            filesRead: 0,
            filesTotal: 0,
            // No files are opened, so no file-level work to report (SQL queries are not counted).
            filesSkipped: 0,
            filesDictionarySkipped: 0,
            dictionaryFallbacks: 0,
            meter: {
              requests: 0,
              bytes: 0,
              summaryCacheHits: 0,
              summaryLaneMs: 0,
              dictionaryLaneMs: 0,
            },
          }
        : ports.cold
          ? await compositePage()
          : await readHot({
              fromMs: input.fromMs,
              toExclusive: windowBounds(input.fromMs, input.toMs).hi,
              after: input.after,
              limit: input.limit,
              snapshotId: input.snapshotId,
            });
      const eligible = await filterPublishedCoreLogRecords(
        ports.admin,
        input.tenantId,
        await filterUnErasedLogIcebergRecords(ports.admin, input.tenantId, page.records)
      );
      const kept = mergeRecords(eligible, now);
      // Paging order is the archive's event_at; the view's SQL orders by its own timestamp column.
      // They must be the same instant for every row, or the page would be mis-ordered: refuse.
      const rows = await decodeRows(input, tenantKey, kept, resolveKeys, (row, record) => {
        if (
          row.id !== record.event_id ||
          Number(row[input.timestamp.column]) * factor !== record.event_at
        )
          throw new LogIcebergOrderMismatchError();
      });
      const last = page.records[page.records.length - 1];
      return {
        rows,
        hasMore: page.hasMore,
        ...(last ? { last: { at: last.event_at, id: last.event_id } } : {}),
        snapshotId: page.snapshotId,
        consistency: consistency(),
        pendingDeliveries: await deliveryStatus(input),
        filesRead: page.filesRead,
        filesTotal: page.filesTotal,
        filesSkipped: page.filesSkipped,
        filesDictionarySkipped: page.filesDictionarySkipped,
        dictionaryFallbacks: page.dictionaryFallbacks,
        meter: page.meter,
      };
    },
    /** Endpoint must verify its additional before/after/reason permission first. */
    async loadProtectedDetail(
      input: LogIcebergReadScope & { eventId: string }
    ): Promise<Record<string, unknown> | null> {
      const resolveKeys = createLogIcebergKeyResolver(env);
      if (!input.eventId || input.eventId.length > 256)
        throw new Error('log_iceberg_detail_scope_invalid');
      const result = await records(input, input.eventId, true);
      if (result.all.length === 0) return null;
      const record = result.all[0];
      const body = await decryptLogIcebergRecord(
        record,
        { tenantKey: result.tenantKey, sourceDataset: input.sourceDataset, eventId: input.eventId },
        async (version) => resolveKeys(version)
      );
      decodeLogIcebergRow(body, input.tenantId, input.eventId);
      return decryptProtectedLogIcebergDetail({
        record,
        body,
        resolveKeys: async (version) => resolveKeys(version),
      });
    },
  };
}

/** The default `LogArchiveQueryPort`: reads the hot Iceberg table with the existing reader. */
export const createCurrentIcebergReader = createLogIcebergReadPort;

type LogIcebergReadEnv = LogIcebergCatalogEnv &
  EffectiveSettingsEnv & { AUTHRIM_LOG_ARCHIVE_READ_CONCURRENCY?: string };

/** KV override, else the environment variable, else the default; a failed read keeps the default. */
async function archiveReadConcurrency(env: LogIcebergReadEnv): Promise<number> {
  try {
    const { values } = await resolvePlatformSettingsWithSources(env, 'log-storage', {});
    return normalizeArchiveReadConcurrency(values['log-storage.archive_read_concurrency']);
  } catch {
    return normalizeArchiveReadConcurrency(undefined);
  }
}

/** The one place that chooses the archive engine; only the current Iceberg reader exists. */
/** KV override, else the environment variable, else `current`; a failed read keeps `current`. */
/** The cursor's snapshot slot on R2 SQL, where no snapshot can be pinned. */
export const R2_SQL_POSITION_MARKER = '0';
/**
 * The cursor slot of a listing read from the Admin database alone (no remote archive). Like the
 * R2 SQL marker it is not a snapshot: pages are cut by an exact (event_at, event_id) position.
 */
export const LOG_ICEBERG_HOT_STORE_POSITION_MARKER = 'hot.0';
/** The cursor's snapshot slot when R2 SQL reads the hot and the cold table (then a day digest). */
export const R2_SQL_COMPOSITE_PREFIX = 'r2sql.';

export async function archiveQueryEngine(env: LogIcebergReadEnv): Promise<'current' | 'r2_sql'> {
  try {
    const { values } = await resolvePlatformSettingsWithSources(env, 'log-storage', {});
    return values['log-storage.archive_query_engine'] === 'r2_sql' ? 'r2_sql' : 'current';
  } catch {
    // A failed settings read must not undo an engine chosen by the environment variable.
    return (env as { AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE?: string })
      .AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE === 'r2_sql'
      ? 'r2_sql'
      : 'current';
  }
}

/** R2 SQL client for the archive bucket, or undefined on the current engine. */
export async function archiveSqlClient(
  env: LogIcebergReadEnv,
  config: LogIcebergConfig
): Promise<R2SqlClient | undefined> {
  // Only the Pipelines mode: the scheduled mode proves completeness against a snapshot SQL cannot read.
  if (
    config.localStagingOnly ||
    config.mode !== 'pipeline' ||
    (await archiveQueryEngine(env)) !== 'r2_sql'
  )
    return undefined;
  // Selecting r2_sql without its token fails loudly instead of silently reading another way.
  if (!env.LOG_ARCHIVE_R2_SQL_READ_TOKEN)
    throw new Error('log_iceberg_r2_sql_credentials_unavailable');
  return new R2SqlClient({
    accountId: config.accountId,
    bucket: config.bucket,
    token: env.LOG_ARCHIVE_R2_SQL_READ_TOKEN,
  });
}

/**
 * The cold table joins the reads in the Pipelines mode, with cold reading switched on and a cold
 * table configured: through its data files on the current engine, through R2 SQL (the cold
 * bucket's own client) on r2_sql.
 */
async function coldReadPort(
  env: LogIcebergReadEnv,
  config: LogIcebergConfig
): Promise<{ cold?: ColdReadSource; coldSql?: NonNullable<ReadPorts['coldSql']> }> {
  if (config.localStagingOnly || config.mode !== 'pipeline') return {};
  if ((await archiveColdReadSetting(env)) !== 'on') return {};
  if ((await archiveQueryEngine(env)) === 'r2_sql') {
    const coldSql = archiveColdSqlSource(env);
    return coldSql ? { coldSql } : {};
  }
  const cold = createColdReadSource(env as unknown as Env);
  return cold ? { cold } : {};
}

/**
 * R2 SQL client for the cold bucket. Its own token is preferred; the hot bucket's token is the
 * fallback (it reads the cold bucket only if it was created for it, and a refusal is an auth error).
 */
export function archiveColdSqlSource(env: LogIcebergReadEnv): ReadPorts['coldSql'] {
  const typed = env as unknown as Env;
  if (!coldArchiveTouched(typed)) return undefined;
  const cold = resolveColdArchiveConfig(typed);
  if (!cold) return undefined;
  const token = env.LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN || env.LOG_ARCHIVE_R2_SQL_READ_TOKEN;
  if (!token) throw new Error('log_iceberg_r2_sql_credentials_unavailable');
  let verified: Promise<void> | undefined;
  return {
    // The SQL names the table; the catalog proves the name still is the table the markers describe.
    verify: () =>
      (verified ??= (async () => {
        const loaded = await defaultCatalog(
          cold,
          typed.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN as string
        ).loadTable();
        await assertPinned(cold, inspectLogArchiveColdTable(loaded.metadata), undefined);
      })()),
    client: new R2SqlClient({
      accountId: typed.AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID as string,
      bucket: cold.bucket,
      token,
    }),
    namespace: cold.namespace,
    table: cold.table,
    tableUuid: cold.tableUuid,
  };
}

async function productionPort(env: LogIcebergReadEnv): Promise<LogArchiveQueryPort> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  if (!env.DB_ADMIN) throw new Error('log_iceberg_admin_database_unavailable');
  const writer = env.LOG_ARCHIVE_WRITER ?? createLogIcebergWritePort(env, config);
  return createLogIcebergReadPort(env, config, {
    ...(config.localStagingOnly ? {} : { catalog: createLogIcebergCatalog(env, config) }),
    store: (table) => createLogIcebergObjectStore(env, table),
    tenantKey: (tenantId) => writer.resolveTenantKey(tenantId),
    admin: ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-read'),
    readConcurrency: await archiveReadConcurrency(env),
    ...(await archiveSqlClient(env, config).then((sql) => (sql ? { sql } : {}))),
    ...(await coldReadPort(env, config)),
    ...(env.AUTHRIM_CONFIG && env.LOG_ARCHIVE_CONTENT_HMAC_KEY
      ? {
          fileSummaries: createLogIcebergFileSummaryStore(
            env.AUTHRIM_CONFIG,
            env.LOG_ARCHIVE_CONTENT_HMAC_KEY
          ),
        }
      : {}),
  });
}

/** Caller authorizes the dataset/tenant before invoking this server-only API. */
export async function readLogIcebergDataset(
  env: LogIcebergReadEnv,
  input: LogIcebergReadScope
): Promise<LogIcebergDatasetReadResult> {
  return (await productionPort(env)).readDataset(input);
}
/** Caller authorizes the dataset/tenant before invoking this server-only API. */
export async function countLogIcebergDataset(
  env: LogIcebergReadEnv,
  input: LogIcebergReadScope
): Promise<LogIcebergDatasetCountResult> {
  return (await productionPort(env)).countDataset(input);
}
export async function loadLogIcebergProtectedDetail(
  env: LogIcebergReadEnv,
  input: LogIcebergReadScope & { eventId: string }
): Promise<Record<string, unknown> | null> {
  return (await productionPort(env)).loadProtectedDetail(input);
}
/** Null when this deployment or dataset cannot be read newest first (read the window instead). */
export async function readLogIcebergNewestFirstPage(
  env: LogIcebergReadEnv,
  input: LogIcebergNewestFirstInput
): Promise<LogIcebergNewestFirstResult | null> {
  return (await productionPort(env)).readNewestFirstPage(input);
}
