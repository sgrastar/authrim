import { ensureDatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import {
  assertLogIcebergActivated,
  resolveLogIcebergConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-config';
import {
  createLogIcebergCatalog,
  createLogIcebergObjectStore,
  validateLogIcebergTable,
} from '@authrim/ar-lib-core/services/log-iceberg-catalog';
import { assertLogIcebergWatermarkLineage } from '@authrim/ar-lib-core/services/log-iceberg-read';
import { filterUnErasedLogIcebergRecords } from '@authrim/ar-lib-core/services/log-iceberg-erasure-filter';
import { filterPublishedCoreLogRecords } from '@authrim/ar-lib-core/services/log-iceberg-core-publication';
import {
  ColdIcebergWriter,
  ColdTableReader,
  IcebergBudgetError,
  R2IcebergObjectStore,
  coldRowKey,
  inspectLogArchiveColdTable,
  readSnapshotRecords,
  transferColdDay,
  type IcebergCatalogPort,
  type LogArchiveRecord,
} from '@authrim/ar-lib-logging/iceberg';
import {
  assertPinned,
  coldArchiveTouched,
  defaultCatalog,
  resolveColdArchiveConfig,
} from './log-archive-cold-compaction';
import {
  ColdBatchJournal,
  ColdDayMarkers,
  listHotScopes,
  type ColdTransferHotScope,
} from './log-archive-cold-transfer-store';

const DAY_MS = 86_400_000;
/** A day is copied once its midnight is this many days old (late rows have arrived by then). */
export const COLD_TRANSFER_CLOSED_DAY_LAG_DAYS = 2;
/** At most this many days are advanced per run; the rest waits for the next one. */
export const COLD_TRANSFER_MAX_DAYS_PER_RUN = 4;
/** No new scope starts after this long, so the rest of the maintenance run keeps its time. */
export const COLD_TRANSFER_RUN_BUDGET_MS = 4 * 60 * 1000;
/**
 * Work units per run at most (a scope costs several, a row sent to the checks one). Rows are checked against the erasure and
 * publication tables (64 rows per query), and a Worker invocation may run only so many D1 queries.
 */
export const COLD_TRANSFER_MAX_ROWS_PER_RUN = 20_000;
/** A scope-day read is split into halves until a window fits the reader's budgets (down to 1 ms). */
const MIN_WINDOW_MS = 1;

/**
 * Why the hot -> cold transfer has nothing to do, or null when it applies. It is off unless the
 * deployment sets `AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER=on`, and it needs both archives: a remote
 * Pipelines hot table and a configured cold table.
 */
export function coldTransferSkipReason(env: Env): string | null {
  if (env.AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER !== 'on') return 'transfer_disabled';
  if (env.AUTHRIM_LOG_ARCHIVE_MODE !== 'pipeline') return 'not_pipeline_mode';
  if (env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY === 'true') return 'local_staging_only';
  if (!coldArchiveTouched(env)) return 'cold_not_configured';
  if (!env.LOG_ARCHIVE) return 'hot_binding_missing';
  if (!env.LOG_ARCHIVE_CATALOG_READ_TOKEN) return 'hot_catalog_credentials_missing';
  if (!env.DB_ADMIN) return 'admin_database_missing';
  return null;
}

export interface ColdTransferRunOptions {
  assertLease: () => Promise<void>;
  now?: () => number;
}

/** Copies closed days of the hot table into the cold table. Counts only. */
export async function runColdArchiveTransfer(
  env: Env,
  options: ColdTransferRunOptions
): Promise<Record<string, unknown>> {
  const skipped = coldTransferSkipReason(env);
  if (skipped) return { skipped };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const hotConfig = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(hotConfig);
  if (hotConfig.localStagingOnly || hotConfig.mode !== 'pipeline')
    return { skipped: 'not_pipeline_mode' };
  const coldConfig = resolveColdArchiveConfig(env);
  if (!coldConfig) return { skipped: 'cold_not_configured' };
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-archive-cold-transfer');

  // Hot table: the same identity and physical-shape checks as every read of it.
  const hotCatalog = createLogIcebergCatalog(env, hotConfig, 'read');
  const watermark = await admin.queryOne<{
    table_uuid: string;
    minimum_sequence_number: number;
    snapshot_id: string;
  }>(
    'SELECT table_uuid,minimum_sequence_number,snapshot_id FROM log_iceberg_read_watermarks WHERE id=?',
    [hotConfig.tableUuid],
    { consistencyClass: 'primary_required' }
  );
  if (
    watermark &&
    (watermark.table_uuid !== hotConfig.tableUuid || !/^\d+$/.test(watermark.snapshot_id))
  )
    throw new Error('log_iceberg_read_watermark_invalid');
  const hotTable = await hotCatalog.loadTable();
  await validateLogIcebergTable(hotConfig, hotTable);
  assertLogIcebergWatermarkLineage(hotTable, watermark);
  const hotStore = createLogIcebergObjectStore(env, hotTable);

  // Cold table: pinned before anything is read or written, and on every reload.
  const coldBase = defaultCatalog(coldConfig, env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN!);
  const coldLoaded = await coldBase.loadTable();
  const coldMetadata = inspectLogArchiveColdTable(coldLoaded.metadata);
  await assertPinned(coldConfig, coldMetadata, undefined);
  const location = coldMetadata.location;
  const coldCatalog: IcebergCatalogPort = {
    loadTable: async () => {
      const table = await coldBase.loadTable();
      await assertPinned(coldConfig, inspectLogArchiveColdTable(table.metadata), location);
      return table;
    },
    commit: (...args: Parameters<IcebergCatalogPort['commit']>) => coldBase.commit(...args),
  };
  const coldStore = new R2IcebergObjectStore(env.LOG_ARCHIVE_COLD!, location);
  // An empty table touches no object, so a binding that points at the wrong bucket would go
  // unnoticed and rows would be written there: the catalog's current metadata file must be
  // readable through the binding before anything is written.
  try {
    await coldStore.size(coldLoaded.metadataLocation);
  } catch (error) {
    if (error instanceof Error && error.message === 'Iceberg object missing')
      throw new Error('log_archive_cold_bucket_binding_mismatch');
    throw error;
  }

  const journal = new ColdBatchJournal(admin, coldConfig.tableUuid, options.assertLease, now);
  const markers = new ColdDayMarkers(
    admin,
    { hotTableUuid: hotConfig.tableUuid, coldTableUuid: coldConfig.tableUuid },
    now
  );
  const reader = new ColdTableReader({
    catalog: coldCatalog,
    store: coldStore,
    assertFence: options.assertLease,
  });
  const writers = new Map<string, ColdIcebergWriter>();
  const writerFor = (storageGeneration: string) => {
    let writer = writers.get(storageGeneration);
    if (!writer) {
      writer = new ColdIcebergWriter({
        catalog: coldCatalog,
        store: coldStore,
        journal,
        storageGeneration,
        tableLocation: location,
      });
      writers.set(storageGeneration, writer);
    }
    return writer;
  };

  const scopeById = new Map<string, ColdTransferHotScope>();
  /** Leaf windows are read one at a time, so only one window's rows are held. */
  async function* readWindows(
    scope: ColdTransferHotScope,
    from: number,
    to: number,
    deadline: number
  ): AsyncGenerator<LogArchiveRecord[]> {
    if (now() > deadline) return;
    let records: LogArchiveRecord[];
    try {
      records = (
        await readSnapshotRecords({
          table: hotTable,
          store: hotStore,
          tenantKey: scope.tenantKey,
          sourceDatasets: [scope.sourceDataset],
          nowMs: now(),
          eventAtFrom: from,
          eventAtTo: to,
          ...(watermark
            ? {
                watermark: {
                  tableUuid: watermark.table_uuid,
                  minimumSequenceNumber: watermark.minimum_sequence_number,
                },
              }
            : {}),
        })
      ).records;
    } catch (error) {
      // Halving helps only when the row/byte budget is what ran out (fewer rows fall in a narrower
      // window). In pipeline mode the file budget is NOT helped: files cannot be pruned by event_at,
      // so a hot table with more files than the budget fails at every width (known limit, see the
      // PR notes); the halving then only repeats the listing until MIN_WINDOW_MS and rethrows.
      if (!(error instanceof IcebergBudgetError) || to - from <= MIN_WINDOW_MS) throw error;
      const middle = from + Math.floor((to - from) / 2);
      yield* readWindows(scope, from, middle, deadline);
      yield* readWindows(scope, middle, to, deadline);
      return;
    }
    yield records;
  }

  /** One row per key, inside the day and not expired (no query: the cheap part of eligibility). */
  const withinDay = (rows: readonly LogArchiveRecord[], dayStartMs: number): LogArchiveRecord[] => {
    // The same row can sit in several hot files (a restore, a retry); it is one row.
    const unique = new Map<string, LogArchiveRecord>();
    for (const row of rows)
      if (
        row.event_at >= dayStartMs &&
        row.event_at < dayStartMs + DAY_MS &&
        (row.expires_at === null || row.expires_at > now()) &&
        !unique.has(coldRowKey(row))
      )
        unique.set(coldRowKey(row), row);
    return [...unique.values()];
  };

  /** What a reader may see: also not erased and published. Costs queries, so only for new rows. */
  const eligible = async (
    scope: ColdTransferHotScope,
    rows: readonly LogArchiveRecord[]
  ): Promise<LogArchiveRecord[]> => {
    const current = rows.filter((row) => row.expires_at === null || row.expires_at > now());
    return filterPublishedCoreLogRecords(
      admin,
      scope.tenantId,
      await filterUnErasedLogIcebergRecords(admin, scope.tenantId, current)
    );
  };

  let days = 0;
  const results: Record<string, number> = { complete: 0, partial: 0, mismatch: 0 };
  let appended = 0;
  const budget = { remaining: COLD_TRANSFER_MAX_ROWS_PER_RUN };
  // Days start at the activation day. Logs restored from before it (their event_at is kept) are not
  // reached yet: a known limit until the oldest event day of the hot table can be read cheaply.
  let day = await markers.nextDay(Math.floor(hotConfig.activatedAt / DAY_MS) * DAY_MS);
  const closedBefore = now() - (COLD_TRANSFER_CLOSED_DAY_LAG_DAYS + 1) * DAY_MS;
  while (
    days < COLD_TRANSFER_MAX_DAYS_PER_RUN &&
    budget.remaining > 0 &&
    day <= closedBefore &&
    now() - startedAt < COLD_TRANSFER_RUN_BUDGET_MS
  ) {
    await options.assertLease();
    const result = await transferColdDay(
      {
        scopes: async (afterId, limit) => {
          const page = await listHotScopes(
            admin,
            { tableUuid: hotConfig.tableUuid },
            afterId,
            limit
          );
          for (const scope of page) scopeById.set(scope.id, scope);
          return page;
        },
        readHotDay: async function* (scope, dayStartMs, deadline) {
          const full = scopeById.get(scope.id);
          if (!full) throw new Error('log_archive_cold_scope_unknown');
          for await (const rows of readWindows(full, dayStartMs, dayStartMs + DAY_MS, deadline))
            yield withinDay(rows, dayStartMs);
        },
        recheck: async (scope, rows) => {
          const full = scopeById.get(scope.id);
          if (!full) throw new Error('log_archive_cold_scope_unknown');
          return eligible(full, rows);
        },
        coldKeys: (bucket, dayStartMs) =>
          reader.keys(bucket, dayStartMs, { deadline: startedAt + COLD_TRANSFER_RUN_BUDGET_MS }),
        coldDayCount: (dayStartMs) => reader.dayRecordCount(dayStartMs),
        appendChunk: ({ storageGeneration, ...input }) =>
          writerFor(storageGeneration).appendChunk(input),
        assertFence: options.assertLease,
        fenceToken: () => 'lease',
        markers,
      },
      {
        dayStartMs: day,
        coldTableUuid: coldConfig.tableUuid,
        deadline: startedAt + COLD_TRANSFER_RUN_BUDGET_MS,
        budget,
      }
    );
    results[result.status] = (results[result.status] ?? 0) + 1;
    appended += result.appended;
    // A partial or mismatched day is retried first next time; do not skip past it.
    if (result.status !== 'complete') break;
    days++;
    day += DAY_MS;
  }
  const summary = await markers.summary();
  return { configured: true, days, ...results, appended, ...summary };
}
