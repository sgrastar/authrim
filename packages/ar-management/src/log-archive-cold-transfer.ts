import { archiveColdTransferSetting } from '@authrim/ar-lib-core/services/log-iceberg-cold-read';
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
  coldRowKey,
  readSnapshotRecords,
  transferColdDay,
  type LogArchiveRecord,
} from '@authrim/ar-lib-logging/iceberg';
import { coldArchiveTouched, resolveColdArchiveConfig } from './log-archive-cold-compaction';
import { openColdArchive } from './log-archive-cold-open';
import {
  ColdBatchJournal,
  ColdDayMarkers,
  COLD_RECOPY_INTERVAL_MS,
  COLD_RECOPY_WINDOW_DAYS,
  listHotScopes,
  type ColdTransferHotScope,
} from './log-archive-cold-transfer-store';
import {
  createDeletedTenantCheck,
  excludeDeletedTenants,
} from './log-archive-cold-transfer-deleted-tenants';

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

/** Commit time (ms) of the table's current snapshot, or null for a table without one. */
function currentSnapshotCommitMs(metadata: {
  'current-snapshot-id'?: string | number | bigint | null;
  snapshots?: ReadonlyArray<{ 'snapshot-id': string | number | bigint; 'timestamp-ms': number }>;
}): number | null {
  const id = metadata['current-snapshot-id'];
  if (id === undefined || id === null || String(id) === '-1') return null;
  const snapshot = metadata.snapshots?.find((item) => String(item['snapshot-id']) === String(id));
  const at = snapshot?.['timestamp-ms'];
  return typeof at === 'number' && Number.isSafeInteger(at) ? at : null;
}

/**
 * Why the hot -> cold transfer has nothing to do, or null when it applies. It is off unless the
 * setting `log-storage.archive_cold_transfer` is on (KV, else `AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER`), and it needs both archives: a remote
 * Pipelines hot table and a configured cold table.
 */
export async function coldTransferSkipReason(env: Env): Promise<string | null> {
  // Fresh: a switch turned off in the console must stop this at the next run, not a cache TTL later.
  if ((await archiveColdTransferSetting(env, { fresh: true })).selected !== 'on')
    return 'transfer_disabled';
  if (env.AUTHRIM_LOG_ARCHIVE_MODE !== 'pipeline') return 'not_pipeline_mode';
  if (env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY === 'true') return 'local_staging_only';
  if (!coldArchiveTouched(env)) return 'cold_not_configured';
  if (!env.LOG_ARCHIVE) return 'hot_binding_missing';
  if (!env.LOG_ARCHIVE_CATALOG_READ_TOKEN) return 'hot_catalog_credentials_missing';
  if (!env.DB_ADMIN) return 'admin_database_missing';
  // Needed to leave a deleted tenant's rows out of the cold table.
  if (!env.DB) return 'core_database_missing';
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
  const skipped = await coldTransferSkipReason(env);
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
  const isDeletedTenant = createDeletedTenantCheck(
    ensureDatabaseAdapter(env.DB, 'log-archive-cold-transfer-tenants'),
    now
  );

  // Hot table: the same identity and physical-shape checks as every read of it.
  const hotCatalog = createLogIcebergCatalog(env, hotConfig, 'read');
  const watermarkRow = await admin.queryOne<{
    scope_id: string;
    epoch_or_version: number;
    correlation_id: string | null;
  }>(
    `SELECT scope_id,epoch_or_version,correlation_id FROM admin_coordination_state
     WHERE scope_id=? AND namespace='iceberg_watermark' AND state_key=?`,
    [hotConfig.tableUuid, hotConfig.tableUuid],
    { consistencyClass: 'primary_required' }
  );
  if (
    watermarkRow &&
    (watermarkRow.scope_id !== hotConfig.tableUuid ||
      !watermarkRow.correlation_id ||
      !/^\d+$/.test(watermarkRow.correlation_id))
  )
    throw new Error('log_iceberg_read_watermark_invalid');
  const watermark = watermarkRow
    ? {
        table_uuid: watermarkRow.scope_id,
        minimum_sequence_number: Number(watermarkRow.epoch_or_version),
        snapshot_id: watermarkRow.correlation_id!,
      }
    : null;
  const hotTable = await hotCatalog.loadTable();
  await validateLogIcebergTable(hotConfig, hotTable);
  assertLogIcebergWatermarkLineage(hotTable, watermark);
  const hotStore = createLogIcebergObjectStore(env, hotTable);

  const {
    catalog: coldCatalog,
    store: coldStore,
    location,
  } = await openColdArchive(env, coldConfig);

  const journal = new ColdBatchJournal(admin, coldConfig.tableUuid, options.assertLease, now);
  // Commit time of the hot snapshot every read of this run is made from (the catalog's own clock,
  // not this Worker's): what is committed at or after it is not covered by this run's reads.
  const hotSnapshotAt = currentSnapshotCommitMs(hotTable.metadata);
  const markers = new ColdDayMarkers(
    admin,
    { hotTableUuid: hotConfig.tableUuid, coldTableUuid: coldConfig.tableUuid },
    now,
    hotSnapshotAt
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
    deadline: number,
    addedFrom?: number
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
          // A late-row pass skips the hot data manifests committed before the day was read.
          ...(addedFrom === undefined ? {} : { dataManifestsAddedFrom: addedFrom }),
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
      yield* readWindows(scope, from, middle, deadline, addedFrom);
      yield* readWindows(scope, middle, to, deadline, addedFrom);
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

  /** Set for the days of a late-row pass: only hot data manifests committed since then are read. */
  let readAddedFrom: number | undefined;
  const transferDay = (dayStartMs: number, recopy: boolean) =>
    transferColdDay(
      {
        scopes: async (afterId, limit) => {
          const page = await listHotScopes(
            admin,
            { tableUuid: hotConfig.tableUuid },
            afterId,
            limit
          );
          for (const scope of page) scopeById.set(scope.id, scope);
          // One query for the page, not one per scope (the invocation's query budget).
          await isDeletedTenant.prefetch(page.map((scope) => scope.tenantId));
          return page;
        },
        ...excludeDeletedTenants(
          isDeletedTenant,
          (scope: { id: string }) => {
            const full = scopeById.get(scope.id);
            if (!full) throw new Error('log_archive_cold_scope_unknown');
            return full.tenantId;
          },
          {
            readHotDay: async function* (scope: { id: string }, dayStartMs, deadline) {
              const full = scopeById.get(scope.id);
              if (!full) throw new Error('log_archive_cold_scope_unknown');
              for await (const rows of readWindows(
                full,
                dayStartMs,
                dayStartMs + DAY_MS,
                deadline,
                readAddedFrom
              ))
                yield withinDay(rows, dayStartMs);
            },
            recheck: async (scope: { id: string }, rows) => {
              const full = scopeById.get(scope.id);
              if (!full) throw new Error('log_archive_cold_scope_unknown');
              return eligible(full, rows);
            },
          }
        ),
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
        dayStartMs,
        ...(recopy ? { recopy: true } : {}),
        coldTableUuid: coldConfig.tableUuid,
        deadline: startedAt + COLD_TRANSFER_RUN_BUDGET_MS,
        budget,
      }
    );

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
    const result = await transferDay(day, false);
    results[result.status] = (results[result.status] ?? 0) + 1;
    appended += result.appended;
    // A partial or mismatched day is retried first next time; do not skip past it.
    if (result.status !== 'complete') break;
    days++;
    day += DAY_MS;
  }
  // Rows that reached the hot table after a day was read. Skipped while a day is still being
  // copied (that day is retried first) or once this run's time or budget is used up.
  const recopy = { days: 0, appended: 0, partial: 0 };
  if (results.partial === 0 && results.mismatch === 0) {
    const due = await markers.recopyDue(COLD_RECOPY_WINDOW_DAYS, COLD_RECOPY_INTERVAL_MS, 8);
    for (const item of due) {
      if (budget.remaining <= 0 || now() - startedAt >= COLD_TRANSFER_RUN_BUDGET_MS) break;
      await options.assertLease();
      // An unknown snapshot (null) reads the whole day once.
      readAddedFrom = item.hotScanAt ?? undefined;
      const result = await transferDay(item.dayStartMs, true);
      readAddedFrom = undefined;
      recopy.appended += result.appended;
      if (result.status === 'complete') recopy.days++;
      else recopy.partial++;
      if (result.status !== 'complete') break;
    }
  }
  const summary = await markers.summary();
  return { configured: true, days, ...results, appended, recopy, ...summary };
}
