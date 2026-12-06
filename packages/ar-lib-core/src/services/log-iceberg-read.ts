import {
  LOG_ARCHIVE_READ_LIMITS,
  R2SqlClient,
  countSnapshotRecords,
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
} from '@authrim/ar-lib-logging/iceberg';
import type { LogArchiveQueryPort } from './log-archive-query-port';
import { createLogIcebergFileSummaryStore } from './log-iceberg-file-summaries';
import { ensureDatabaseAdapter } from '../db';
import {
  resolvePlatformSettingsWithSources,
  type EffectiveSettingsEnv,
} from './effective-settings';
import type { DatabaseAdapter } from '../db/adapter';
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
    const watermark = await ports.admin.queryOne<ReadWatermark>(
      'SELECT table_uuid,minimum_sequence_number,snapshot_id FROM log_iceberg_read_watermarks WHERE id=?',
      [config.tableUuid],
      { consistencyClass: 'primary_required' }
    );
    if (
      watermark &&
      (watermark.table_uuid !== config.tableUuid || !/^\d+$/.test(watermark.snapshot_id))
    )
      throw new Error('log_iceberg_read_watermark_invalid');
    const table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    assertLogIcebergWatermarkLineage(table, watermark);
    return { table, watermark };
  }
  async function records(input: LogIcebergReadScope, eventId?: string) {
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
      ? {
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
      : await readSnapshotRecords({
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
          ...(eventId ? { eventIds: [eventId] } : {}),
          ...(rowFilters(env, input) ? { equals: input.equals } : {}),
          ...logIcebergWindowPruning(
            config.mode,
            input.fromMs,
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
        });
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
      if (config.localStagingOnly || ports.sql) {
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
      if (under) {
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
      // R2 SQL cannot read a named snapshot: it always reads the latest, and pages are cut by an
      // exact (event_at, event_id) position, so a cursor's snapshot never expires on that engine.
      // A cursor from the current engine names a real snapshot this engine cannot honour.
      if (
        ports.sql &&
        input.snapshotId !== undefined &&
        input.snapshotId !== R2_SQL_POSITION_MARKER
      )
        throw new LogIcebergSnapshotExpiredError();
      if (
        !ports.sql &&
        input.snapshotId !== undefined &&
        !table.metadata.snapshots?.some((item) => String(item['snapshot-id']) === input.snapshotId)
      )
        throw new LogIcebergSnapshotExpiredError();
      // The watermark proof must hold for the snapshot actually read, not only the current one.
      if (!ports.sql && input.snapshotId !== undefined) {
        try {
          assertLogIcebergWatermarkLineage(table, watermark, input.snapshotId);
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
      const page = ports.sql
        ? {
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
            // Not a snapshot: a fixed marker that makes the admin cursor position-only. The current
            // engine finds no such snapshot, so a cursor outlives an engine switch only as a 410.
            snapshotId: R2_SQL_POSITION_MARKER,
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
        : await readSnapshotNewestFirst({
            table,
            store: ports.store(table),
            tenantKey,
            sourceDataset: input.sourceDataset,
            nowMs: now,
            limit: input.limit,
            skewMs: margin as number,
            eventAtFrom: input.fromMs,
            eventAtTo:
              input.toMs === undefined || input.toMs === Number.MAX_SAFE_INTEGER
                ? undefined
                : input.toMs + 1,
            ...(rowFilters(env, input) ? { equals: input.equals } : {}),
            ...(rowFilters(env, input) && env.AUTHRIM_LOG_ARCHIVE_DICTIONARY_SKIP !== 'off'
              ? { dictionarySkip: true }
              : {}),
            ...(input.after ? { after: input.after } : {}),
            ...(ports.fileSummaries && env.AUTHRIM_LOG_ARCHIVE_FILE_SUMMARIES !== 'off'
              ? { fileSummaries: ports.fileSummaries }
              : {}),
            ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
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
      const result = await records(input, input.eventId);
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
