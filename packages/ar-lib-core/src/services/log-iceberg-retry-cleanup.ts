import { logIcebergRestorePendingSql } from './log-iceberg-restore-hold';
import {
  IcebergBudgetError,
  LOG_ARCHIVE_READ_LIMITS,
  verifySnapshotBatch,
  type IcebergCatalogPort,
  type IcebergObjectStore,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import {
  assertLogArchiveRecord,
  type LogArchiveRecord,
} from '@authrim/ar-lib-logging/iceberg/schema';
import type { DatabaseAdapter } from '../db/adapter';
import { ensureDatabaseAdapter } from '../db';
import { LOG_ICEBERG_DB_NOW, LogIcebergTableLease } from './log-iceberg-lease';
import {
  assertLogIcebergActivated,
  resolveLogIcebergConfig,
  type LogIcebergConfig,
} from './log-iceberg-config';
import {
  createLogIcebergCatalog,
  createLogIcebergObjectStore,
  validateLogIcebergTable,
  type LogIcebergCatalogEnv,
} from './log-iceberg-catalog';
import {
  readLogIcebergRetryPayload,
  createLogIcebergWritePort,
  logIcebergMutationScope,
  type LogIcebergQueueReference,
} from './log-iceberg-runtime';
import { retireLogIcebergRetryObject } from './log-iceberg-retry-marker';
import { decryptLogIcebergRecord } from './log-iceberg-record';
import { createLogIcebergKeyResolver } from './log-iceberg-keys';
import { logIcebergRecordId } from './log-iceberg-store';
import { listCapturingTenantBackupTenantKeys } from './tenant-portability/r2-generation-retention';
import {
  isTenantBackupMutationDeferred,
  runTenantBackupCoveredEffect,
} from './tenant-portability/covered-mutation';

interface RetryHead {
  id: string;
  tenant_id: string;
  storage_generation: string;
  source_dataset: string;
  subject_id: string | null;
  payload_hmac: string;
  payload_key: string;
  payload_digest: string | null;
  payload_bytes: number | null;
  expires_at: number | null;
  state: 'preparing' | 'pending' | 'queued' | 'ingested' | 'erased';
  publication_id: string | null;
  stream_acknowledged_at: number | null;
  last_error_code: string | null;
  created_at: number;
  cutoff: number;
}
/** Clock difference allowed between this database and the pipeline provider. */
const PROOF_CLOCK_SKEW_MS = 10 * 60 * 1000;
/** How long after the stream accepted a record the provider may still stamp it as ingested. */
const PROOF_INGEST_AFTER_MS = 60 * 60 * 1000;
/** A record the stream accepted this recently may simply not be committed yet. */
const PROOF_COMMIT_WAIT_MS = 15 * 60 * 1000;
const RECORD_MISSING = 'Archive verification record missing';
/** A proof this page had no time or no wide look left for: tried again first, and soon. */
const PROOF_DEFERRED = 'log_iceberg_retry_cleanup_proof_deferred';
/**
 * The bounded proof did not find the record and the page had no wide look left for it. The code
 * stays on the row, so its next page starts with the wide look instead of repeating a bounded
 * read that may leave too little of the page for it.
 */
const WIDE_LOOK_WAITING = 'log_iceberg_retry_cleanup_wide_look_waiting';
const PROOF_DEFERRED_RETRY_MS = 60_000;
const RETRY_MS = 300_000;
/** The least of the page's time a bounded proof, and a wide look, is started with. */
const PROOF_MIN_MS = 500;
const WIDE_LOOK_MIN_MS = 5000;
const RECORD_MISSING_CODE = 'log_iceberg_retry_cleanup_record_missing';
const READ_BUDGET_CODE = 'log_iceberg_retry_cleanup_read_budget';
/** Rows of one tenant and dataset proven by one read, and how far apart their bounds may lie. */
const PROOF_BATCH_ROWS = 16;
const PROOF_BATCH_SPAN_MS = 2 * 60 * 60 * 1000;
/**
 * The page's first row brings rows of its tenant and dataset created this close to it, so that a
 * batch can form: rows a page picks by retry time alone lie days and tenants apart. Twice this
 * span, with the proof bounds around it, stays inside `PROOF_BATCH_SPAN_MS`.
 */
const PROOF_NEIGHBOUR_MS = 22 * 60 * 1000;
const PAGE_ROWS = 32;
/** Batch proofs start only while this much of the page is left for retiring what they prove. */
const PROOF_BATCH_MIN_MS = 4000;
/** Left of the page after a batch read, for retiring what it proved and recording what failed. */
const PROOF_BATCH_RESERVE_MS = 3000;
/** A batch with this row failed: the row is proven on its own from then on. */
const PROVE_ALONE = 'log_iceberg_retry_cleanup_prove_alone';
/** Rows carrying one of these never join a batch. */
const ALONE_CODES = [WIDE_LOOK_WAITING, RECORD_MISSING_CODE, READ_BUDGET_CODE, PROVE_ALONE];

/**
 * Where in a Pipeline table the record can be, from what its outbox row says: the provider
 * ingested it after the row was created and around the time the stream accepted it, and no
 * manifest committed before the row existed holds it. Without these bounds the proof reads every
 * data file of the table (Pipeline manifests cannot be pruned by tenant or event), which stops at
 * the read budget once the table has more files than one read may open. The bounds only narrow
 * where to look: a record not found inside them is looked for again without them.
 */
function proofWindow(row: RetryHead): {
  providerIngestedAtFrom: number;
  dataManifestsAddedFrom: number;
  providerIngestedAtTo?: number;
  providerIngestedBoundsPruning: true;
} | null {
  if (!Number.isSafeInteger(row.created_at) || row.created_at <= PROOF_CLOCK_SKEW_MS) return null;
  const from = row.created_at - PROOF_CLOCK_SKEW_MS;
  const accepted = row.stream_acknowledged_at;
  return {
    providerIngestedAtFrom: from,
    dataManifestsAddedFrom: from,
    // A merged manifest lists the files of many days and commits. Inside the bounds only the
    // files whose own ingest-time range overlaps them are opened; a record missed because a
    // file's range is wrong is found by the look without the bounds.
    providerIngestedBoundsPruning: true,
    ...(accepted !== null && Number.isSafeInteger(accepted) && accepted >= row.created_at
      ? { providerIngestedAtTo: accepted + PROOF_INGEST_AFTER_MS }
      : {}),
  };
}
export interface LogIcebergRetryCleanupPorts {
  admin: DatabaseAdapter;
  catalog: IcebergCatalogPort;
  store: (table: IcebergLoadedTable) => IcebergObjectStore;
  objects: Pick<R2Bucket, 'head' | 'put'>;
  resolveTenantKey: (tenantId: string) => Promise<string>;
  readPayload: (reference: LogIcebergQueueReference) => Promise<LogArchiveRecord>;
  authenticate: (record: LogArchiveRecord, tenantKey: string) => Promise<void>;
  capturingTenantKeys: () => Promise<Set<string>>;
  coverTenant: <T>(tenantId: string, run: () => Promise<T>) => Promise<T>;
}
function reference(row: RetryHead): LogIcebergQueueReference {
  if (row.payload_digest === null || row.payload_bytes === null)
    throw new Error('log_iceberg_retry_cleanup_payload_unconfirmed');
  return {
    payload_type: 'iceberg_ingest',
    schema_version: 1,
    id: row.id,
    storage_generation: row.storage_generation,
    source_dataset: row.source_dataset,
    subject_id: row.subject_id,
    payload_hmac: row.payload_hmac,
    payload_key: row.payload_key,
    payload_digest: row.payload_digest,
    payload_bytes: row.payload_bytes,
    expires_at: row.expires_at,
  };
}
/** Metadata is retained after body retirement: it remains the idempotency and
 * immutable-PUT denial witness, and is not another searchable log body. */
export async function cleanupLogIcebergRetryPage(
  config: LogIcebergConfig,
  ports: LogIcebergRetryCleanupPorts
): Promise<{ leased: boolean; retired: number; retained: number; failed: number }> {
  if (config.mode !== 'pipeline') return { leased: false, retired: 0, retained: 0, failed: 0 };
  const lease = new LogIcebergTableLease(ports.admin, config.tableUuid);
  if (!(await lease.acquire())) return { leased: false, retired: 0, retained: 0, failed: 0 };
  const result = { leased: true, retired: 0, retained: 0, failed: 0 };
  const deadline = Date.now() + 10000;
  // One table load serves the page: a record proven present in a snapshot that was current
  // seconds ago is proven ingested, and the metadata of a large table is megabytes per load.
  let loaded: IcebergLoadedTable | undefined;
  const currentTable = async (): Promise<IcebergLoadedTable> => {
    if (!loaded) {
      const table = await ports.catalog.loadTable();
      await validateLogIcebergTable(config, table);
      loaded = table;
    }
    return loaded;
  };
  const loadRecord = async (row: RetryHead, tenantKey: string): Promise<LogArchiveRecord> => {
    const record = await ports.readPayload(reference(row));
    assertLogArchiveRecord(record);
    if (
      record.storage_generation !== row.storage_generation ||
      record.tenant_key !== tenantKey ||
      record.source_dataset !== row.source_dataset ||
      record.payload_hmac !== row.payload_hmac ||
      record.expires_at !== row.expires_at ||
      (record.source_dataset === 'pii.pii_log' && record.subject_id !== row.subject_id) ||
      (await logIcebergRecordId(record)) !== row.id
    )
      throw new Error('log_iceberg_retry_cleanup_identity_changed');
    await ports.authenticate(record, tenantKey);
    return record;
  };
  // Proven by a batch read earlier in this page, or part of a batch that failed in this page.
  const proven = new Set<string>();
  // Records a batch read and checked against their rows: not read a second time for retiring.
  const checked = new Map<string, LogArchiveRecord>();
  const alone = new Set<string>();
  /**
   * One proof read for several rows of a tenant and dataset whose bounds lie close together.
   * A proof read opens every manifest it cannot skip, whatever it looks for, so proving rows one
   * at a time pays that once per row. A batch proves all of its rows or none: when a record is
   * not found, or anything else goes wrong, its rows are proven one at a time as before, in this
   * page and in later ones. A failed batch says nothing about one row: the union of the bounds
   * can cost more than any single proof.
   */
  /** Whether a row may join a batch, with its proof bounds. */
  const batchBounds = (row: RetryHead): { from: number; to: number } | null => {
    const window = proofWindow(row);
    return row.state !== 'ingested' ||
      !Number.isSafeInteger(row.cutoff) ||
      row.cutoff < 0 ||
      // Rows whose own proof failed, or whose batch did, would fail the next batch too.
      ALONE_CODES.includes(row.last_error_code ?? '') ||
      window?.providerIngestedAtTo === undefined ||
      // A row the stream acknowledged late has wide bounds of its own: a batch would inherit them.
      window.providerIngestedAtTo - window.providerIngestedAtFrom > PROOF_BATCH_SPAN_MS ||
      row.cutoff - (row.stream_acknowledged_at ?? row.created_at) < PROOF_COMMIT_WAIT_MS ||
      (row.expires_at !== null && row.expires_at <= row.cutoff)
      ? null
      : { from: window.providerIngestedAtFrom, to: window.providerIngestedAtTo };
  };
  const proveBatches = async (rows: RetryHead[]) => {
    const groups = new Map<string, { row: RetryHead; from: number; to: number }[]>();
    for (const row of rows) {
      const bounds = batchBounds(row);
      if (!bounds) continue;
      const key = JSON.stringify([row.tenant_id, row.source_dataset]);
      const group = groups.get(key) ?? [];
      group.push({ row, ...bounds });
      groups.set(key, group);
    }
    // A group is cut into runs of rows that lie close together: a row of the same tenant created
    // a day earlier must not keep the rows around the page's first row from being proven together.
    const turn = new Map(rows.map((row, index) => [row.id, index]));
    const batches: { row: RetryHead; from: number; to: number }[][] = [];
    for (const group of groups.values()) {
      group.sort((a, b) => a.from - b.from);
      for (let start = 0; start < group.length; ) {
        const batch = [group[start]];
        while (
          start + batch.length < group.length &&
          batch.length < PROOF_BATCH_ROWS &&
          group[start + batch.length].to - group[start].from <= PROOF_BATCH_SPAN_MS
        )
          batch.push(group[start + batch.length]);
        start += batch.length;
        if (batch.length > 1) batches.push(batch);
      }
    }
    // The batch with the row whose turn is earliest goes first.
    const first = (batch: { row: RetryHead }[]) =>
      Math.min(...batch.map((item) => turn.get(item.row.id) ?? 0));
    batches.sort((a, b) => first(a) - first(b));
    for (const batch of batches) {
      if (deadline - Date.now() < PROOF_BATCH_MIN_MS) return;
      const ids = batch.map((item) => item.row.id);
      await lease.assert();
      try {
        const tenantKey = await ports.resolveTenantKey(batch[0].row.tenant_id);
        if ((await ports.capturingTenantKeys()).has(tenantKey)) continue;
        const records: LogArchiveRecord[] = [];
        for (const item of batch) {
          // Out of time after work was spent on this batch: it fails, so it is not tried again.
          if (deadline - Date.now() < PROOF_BATCH_MIN_MS) throw new Error(PROOF_DEFERRED);
          const record = await loadRecord(item.row, tenantKey);
          checked.set(item.row.id, record);
          records.push(record);
        }
        const table = await currentTable();
        // Measured after the table is loaded: the read gets what is left less the reserve.
        const left = deadline - Date.now() - PROOF_BATCH_RESERVE_MS;
        if (left < PROOF_BATCH_MIN_MS - PROOF_BATCH_RESERVE_MS) throw new Error(PROOF_DEFERRED);
        await verifySnapshotBatch({
          table,
          store: ports.store(table),
          tenantKey,
          sourceDatasets: [batch[0].row.source_dataset],
          snapshotId: String(table.metadata['current-snapshot-id'] ?? ''),
          nowMs: batch[0].row.cutoff,
          expectedRecords: records,
          limits: { deadlineMs: Math.min(LOG_ARCHIVE_READ_LIMITS.deadlineMs, left) },
          providerIngestedAtFrom: batch[0].from,
          dataManifestsAddedFrom: batch[0].from,
          providerIngestedAtTo: Math.max(...batch.map((item) => item.to)),
          providerIngestedBoundsPruning: true,
        });
        for (const id of ids) proven.add(id);
      } catch {
        // Recorded at once: the page may end before the loop below reaches these rows, and the
        // next page must not try the same batch again.
        await lease.assert();
        for (const id of ids) {
          alone.add(id);
          checked.delete(id);
          await ports.admin.execute(
            `UPDATE log_iceberg_outbox SET last_error_code=? WHERE id=? AND payload_erased_at IS NULL AND ${lease.predicate}`,
            [PROVE_ALONE, id, ...lease.params]
          );
        }
      }
    }
  };
  // The wide look (no bounds) reads until the page's time is gone: one row of a page takes it.
  // The rows it was refused are tried again first and soon, so the same row does not take it
  // on every page while a record outside its bounds waits behind it.
  let wideLookUsed = false;
  const prove = async (row: RetryHead, record: LogArchiveRecord, tenantKey: string) => {
    if (proven.has(row.id)) return;
    const table = await currentTable();
    // Every proof read ends with the page: a read never gets a fresh ten seconds of its own.
    const verify = (window: ReturnType<typeof proofWindow>, leastMs: number) => {
      const left = deadline - Date.now();
      if (left < leastMs) throw new Error(PROOF_DEFERRED);
      return verifySnapshotBatch({
        table,
        store: ports.store(table),
        tenantKey,
        sourceDatasets: [row.source_dataset],
        snapshotId: String(table.metadata['current-snapshot-id'] ?? ''),
        nowMs: row.cutoff,
        expectedRecords: [record],
        limits: { deadlineMs: Math.min(LOG_ARCHIVE_READ_LIMITS.deadlineMs, left) },
        ...(window ?? {}),
      });
    };
    const window = row.last_error_code === WIDE_LOOK_WAITING ? null : proofWindow(row);
    try {
      if (window) {
        try {
          await verify(window, PROOF_MIN_MS);
          return;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== RECORD_MISSING) throw error;
        }
        const accepted = row.stream_acknowledged_at ?? row.created_at;
        if (row.cutoff - accepted < PROOF_COMMIT_WAIT_MS)
          throw new Error('log_iceberg_retry_cleanup_not_committed_yet');
      }
      if (wideLookUsed || deadline - Date.now() < WIDE_LOOK_MIN_MS)
        throw new Error(WIDE_LOOK_WAITING);
      wideLookUsed = true;
      await verify(null, WIDE_LOOK_MIN_MS);
    } catch (error) {
      if (error instanceof IcebergBudgetError) throw new Error(READ_BUDGET_CODE);
      if (error instanceof Error && error.message === RECORD_MISSING)
        throw new Error(RECORD_MISSING_CODE);
      throw error;
    }
  };
  try {
    const rows = await ports.admin.query<RetryHead>(
      `SELECT o.*,${LOG_ICEBERG_DB_NOW} AS cutoff FROM log_iceberg_outbox o
      WHERE o.storage_generation=? AND o.payload_erased_at IS NULL AND o.next_attempt_at<=${LOG_ICEBERG_DB_NOW}
      AND ((NOT (${logIcebergRestorePendingSql('o')}) AND (o.state IN('ingested','erased') OR (o.state='preparing' AND EXISTS(SELECT 1 FROM log_object_catalog p WHERE p.object_kind='iceberg_publication' AND p.id=o.publication_id AND p.status='aborted')))) OR EXISTS(SELECT 1 FROM log_iceberg_governance h WHERE h.governance_kind='restore_hold' AND h.id=o.id AND h.state='holding' AND h.expires_at IS NOT NULL AND h.expires_at<=${LOG_ICEBERG_DB_NOW}))
      ORDER BY o.next_attempt_at,o.updated_at,o.id LIMIT ${PAGE_ROWS}`,
      [config.generation],
      { consistencyClass: 'primary_required' }
    );
    // The first row is the one whose turn it is. When it can join a batch, rows that can be
    // proven by the same read come right after it, ahead of the rest of the page.
    const head = rows[0];
    if (head && batchBounds(head)) {
      const near = await ports.admin.query<Omit<RetryHead, 'cutoff'>>(
        `SELECT o.* FROM log_iceberg_outbox o
        WHERE o.storage_generation=? AND o.tenant_id=? AND o.source_dataset=? AND o.state='ingested'
        AND o.payload_erased_at IS NULL AND o.next_attempt_at<=CAST(? AS BIGINT) AND o.id<>?
        AND o.created_at BETWEEN CAST(? AS BIGINT) AND CAST(? AS BIGINT)
        AND COALESCE(o.last_error_code,'') NOT IN(${ALONE_CODES.map(() => '?').join(',')})
        AND NOT (${logIcebergRestorePendingSql('o')})
        ORDER BY ABS(o.created_at-CAST(? AS BIGINT)),o.id LIMIT ${PROOF_BATCH_ROWS - 1}`,
        [
          config.generation,
          head.tenant_id,
          head.source_dataset,
          head.cutoff,
          head.id,
          head.created_at - PROOF_NEIGHBOUR_MS,
          head.created_at + PROOF_NEIGHBOUR_MS,
          ...ALONE_CODES,
          head.created_at,
        ],
        { consistencyClass: 'primary_required' }
      );
      // Judged at the first row's time, like the rest of the page.
      const neighbours = near
        .map((row) => ({ ...row, cutoff: head.cutoff }))
        .filter((row) => batchBounds(row));
      if (neighbours.length > 0) {
        const taken = new Set([head.id, ...neighbours.map((row) => row.id)]);
        const rest = rows.filter((row) => !taken.has(row.id));
        rows.splice(0, rows.length, ...[head, ...neighbours, ...rest].slice(0, PAGE_ROWS));
      }
    }
    await proveBatches(rows);
    for (const row of rows) {
      if (Date.now() >= deadline) break;
      await lease.assert();
      try {
        await ports.coverTenant(row.tenant_id, async () => {
          await lease.assert();
          if (!Number.isSafeInteger(row.cutoff) || row.cutoff < 0)
            throw new Error('log_iceberg_retry_cleanup_clock_invalid');
          const tenantKey = await ports.resolveTenantKey(row.tenant_id);
          if ((await ports.capturingTenantKeys()).has(tenantKey)) {
            result.retained++;
            return;
          }
          await ports.admin.execute(
            `UPDATE log_iceberg_governance SET state='aborted',updated_at=${LOG_ICEBERG_DB_NOW} WHERE governance_kind='restore_hold' AND id=? AND tenant_id=? AND payload_hmac=? AND storage_generation=? AND state='holding' AND expires_at IS NOT NULL AND expires_at<=? AND ${lease.predicate}`,
            [
              row.id,
              row.tenant_id,
              row.payload_hmac,
              row.storage_generation,
              row.cutoff,
              ...lease.params,
            ]
          );
          if (row.state === 'ingested') {
            const record = checked.get(row.id) ?? (await loadRecord(row, tenantKey));
            // Consumer deliberately skips expired arrivals. Their authenticated
            // original TTL is sufficient even if a Stream row never existed.
            if (record.expires_at === null || record.expires_at > row.cutoff)
              await prove(row, record, tenantKey);
          }
          await lease.assert();
          const changed = await ports.admin.execute(
            `UPDATE log_iceberg_outbox SET state='erased',updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND storage_generation=? AND payload_key=? AND payload_hmac=? AND COALESCE(payload_digest,'')=COALESCE(?,'') AND COALESCE(payload_bytes,0)=COALESCE(?,0) AND state=? AND (state<>'preparing' OR EXISTS(SELECT 1 FROM log_object_catalog p WHERE p.object_kind='iceberg_publication' AND p.id=log_iceberg_outbox.publication_id AND p.status='aborted') OR EXISTS(SELECT 1 FROM log_iceberg_governance h WHERE h.governance_kind='restore_hold' AND h.id=log_iceberg_outbox.id AND h.state='aborted')) AND NOT (${logIcebergRestorePendingSql('log_iceberg_outbox')}) AND ${lease.predicate}`,
            [
              row.id,
              config.generation,
              row.payload_key,
              row.payload_hmac,
              row.payload_digest,
              row.payload_bytes,
              row.state,
              ...lease.params,
            ]
          );
          if (changed.rowsAffected !== 1) {
            result.retained++;
            return;
          }
          if (
            !(await retireLogIcebergRetryObject(
              ports.objects,
              {
                id: row.id,
                generation: row.storage_generation,
                key: row.payload_key,
                hmac: row.payload_hmac,
                digest: row.payload_digest,
                bytes: row.payload_bytes,
              },
              () => lease.assert()
            ))
          ) {
            result.retained++;
            return;
          }
          const updated = await ports.admin.execute(
            `UPDATE log_iceberg_outbox SET payload_erased_at=${LOG_ICEBERG_DB_NOW},updated_at=${LOG_ICEBERG_DB_NOW},last_error_code=NULL WHERE id=? AND storage_generation=? AND payload_key=? AND payload_hmac=? AND state='erased' AND COALESCE(payload_digest,'')=COALESCE(?,'') AND COALESCE(payload_bytes,0)=COALESCE(?,0) AND ${lease.predicate}`,
            [
              row.id,
              config.generation,
              row.payload_key,
              row.payload_hmac,
              row.payload_digest,
              row.payload_bytes,
              ...lease.params,
            ]
          );
          await lease.assert();
          if (updated.rowsAffected === 1)
            await ports.admin.execute(
              `UPDATE log_iceberg_governance SET cleanup_completed_at=${LOG_ICEBERG_DB_NOW},updated_at=${LOG_ICEBERG_DB_NOW} WHERE governance_kind='restore_hold' AND id=? AND tenant_id=? AND payload_hmac=? AND state='aborted' AND ${lease.predicate}`,
              [row.id, row.tenant_id, row.payload_hmac, ...lease.params]
            );
          if (updated.rowsAffected === 1) result.retired++;
          else result.retained++;
        });
      } catch (error) {
        // A backup export asked background work to wait: no error, no later retry time.
        if (isTenantBackupMutationDeferred(error)) continue;
        await lease.assert();
        const raw =
          error instanceof Error && /^[a-z][a-z0-9_]{0,95}$/.test(error.message)
            ? error.message
            : 'log_iceberg_retry_cleanup_pending';
        // "No time left" says nothing new about a row: what was known about it is kept, so a row
        // that waits for the wide look still starts with it, and one kept out of batches stays out.
        const code =
          raw !== PROOF_DEFERRED
            ? raw
            : row.last_error_code === WIDE_LOOK_WAITING
              ? WIDE_LOOK_WAITING
              : alone.has(row.id) ||
                  row.last_error_code === PROVE_ALONE ||
                  row.last_error_code === READ_BUDGET_CODE ||
                  row.last_error_code === RECORD_MISSING_CODE
                ? PROVE_ALONE
                : raw;
        await ports.admin.execute(
          `UPDATE log_iceberg_outbox SET next_attempt_at=${LOG_ICEBERG_DB_NOW}+${code === PROOF_DEFERRED || code === WIDE_LOOK_WAITING || code === PROVE_ALONE ? PROOF_DEFERRED_RETRY_MS : RETRY_MS},last_error_code=? WHERE id=? AND payload_erased_at IS NULL AND ${lease.predicate}`,
          [code, row.id, ...lease.params]
        );
        result.failed++;
      }
    }
    return result;
  } finally {
    await lease.release();
  }
}

export async function runLogIcebergRetryCleanup(
  env: LogIcebergCatalogEnv
): Promise<{ leased: boolean; retired: number; retained: number; failed: number }> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  if (config.mode !== 'pipeline') return { leased: false, retired: 0, retained: 0, failed: 0 };
  if (!env.DB_ADMIN || !env.LOG_ARCHIVE) throw new Error('log_iceberg_retry_cleanup_unavailable');
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-retry-cleanup');
  const writer = createLogIcebergWritePort(env, config);
  const keys = createLogIcebergKeyResolver(env);
  return cleanupLogIcebergRetryPage(config, {
    admin,
    catalog: createLogIcebergCatalog(env, config),
    store: (table) => createLogIcebergObjectStore(env, table),
    objects: env.LOG_ARCHIVE,
    resolveTenantKey: (tenantId) => writer.resolveTenantKey(tenantId),
    readPayload: (ref) => readLogIcebergRetryPayload(env, ref),
    authenticate: async (record, tenantKey) => {
      await decryptLogIcebergRecord(
        record,
        { tenantKey, sourceDataset: record.source_dataset, eventId: record.event_id },
        async (version) => keys(version)
      );
    },
    capturingTenantKeys: () => listCapturingTenantBackupTenantKeys(admin),
    coverTenant: (tenantId, run) =>
      runTenantBackupCoveredEffect(
        { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
        logIcebergMutationScope(env, tenantId),
        run
      ),
  });
}
