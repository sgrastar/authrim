/**
 * Subject erasure of the log store: a permanent deny row per (tenant, dataset, subject), then the
 * deletion of every copy of the subject, remote (the archive table, retry objects, the cold table)
 * or, in hot-only, the Admin database rows that are the only copies.
 *
 * What a `completed` hot-only erasure (`complete: true`) guarantees: when the pass that completed
 * it ran, no committed copy of the subject was left (it scanned after the write fence grace and
 * found none); the deny row is permanent, so every guarded statement that starts after it committed
 * writes nothing of the subject, and the read path filters by it; and a copy written by a writer
 * that was mid-commit when the deny committed (PostgreSQL can make such a commit visible later than
 * any grace, log-iceberg-lease.ts `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`) is deleted by a later
 * re-verification visit (`reverifyLogIcebergHotOnlySubjectErasures`, run from log maintenance for
 * good). The state stays `completed` throughout; completion is not the last look.
 */
import { LOG_ICEBERG_PII_SUBJECT_ID } from './log-iceberg-erasure-filter';
import { retireLogIcebergRetryObject } from './log-iceberg-retry-marker';
import { createLogIcebergPhysicalErasurePort } from './log-iceberg-physical-erasure';
import {
  LOG_ICEBERG_DB_NOW,
  LogIcebergTableLease,
  logIcebergDbNow,
  logIcebergWriteFenceGraceMs,
} from './log-iceberg-lease';
import { ensureColdErasureSweep } from './log-archive-cold-sweeps';
import { listCapturingTenantBackupTenantKeys } from './tenant-portability/r2-generation-retention';
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { ensureDatabaseAdapter } from '../db';
import {
  planSnapshotRowDeletePage,
  createSnapshotDeleteIntent,
  prepareSnapshotRowDelete,
  commitSnapshotRowDelete,
  reconcileSnapshotRowDelete,
  encodeSnapshotDeleteState,
  decodeSnapshotDeleteState,
  IcebergLifecycle,
  assertIcebergSnapshotLineage,
  IcebergCommitUnknownError,
  type SnapshotDeleteIntent,
  type SnapshotDeleteMutation,
  type SnapshotScanCursor,
  type SnapshotRowDelete,
  type IcebergCatalogPort,
  type IcebergObjectStore,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import { createLogIcebergWritePort } from './log-iceberg-runtime';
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
  logIcebergDigest,
  logIcebergEventReceiptId,
  logIcebergRecordId,
} from './log-iceberg-store';
import {
  isTenantBackupMutationDeferred,
  runTenantBackupCoveredEffect,
} from './tenant-portability/covered-mutation';
import {
  LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES,
  createLogIcebergHotOnlyDeletionPorts,
  logLogIcebergHotOnlyStragglers,
  type LogIcebergHotOnlyDeletionPorts,
  type LogIcebergHotOnlyReverificationResult,
} from './log-iceberg-hot-only-deletion';

export interface LogIcebergSubjectErasureInput {
  tenantId: string;
  sourceDataset: 'pii.pii_log';
  /** The random anonymization-map ID, never a real user ID. */
  subjectId: string;
}
export interface LogIcebergPhysicalErasurePort {
  step(
    input: {
      config: LogIcebergConfig;
      leaseToken: string;
      erasureId: string;
      tenantKey: string;
      subjectId: string;
      deleteIntent: SnapshotDeleteIntent | null;
      logicalVerified: boolean;
      retiredDeleteIntents: readonly SnapshotDeleteIntent[];
      receiptJson?: string;
    },
    assertFence: () => Promise<void>
  ): Promise<{
    complete: boolean;
    proofJson?: string;
    retiredOperationIds?: readonly string[];
    needsLogicalRescan?: boolean;
  }>;
}
export interface LogIcebergSubjectErasurePorts {
  admin: DatabaseAdapter;
  catalog: IcebergCatalogPort;
  store: (table: IcebergLoadedTable) => IcebergObjectStore;
  retryObjects?: Pick<R2Bucket, 'head' | 'put'>;
  physicalErasure?: LogIcebergPhysicalErasurePort;
  /**
   * Set when the environment has a cold archive: the erasure is not complete until the subject is
   * also gone from the cold table. Absent when there is no cold archive.
   */
  coldSweep?: {
    ensure(input: {
      erasureId: string;
      tenantKey: string;
      sourceDataset: string;
      subjectId: string;
    }): Promise<{ complete: boolean }>;
  };
  capturingTenantKeys?: () => Promise<Set<string>>;
  /**
   * Hot-only test seam: the write fence grace (log-iceberg-lease.ts
   * `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`) an erasure waits after its deny row before an empty pass may
   * complete it. Absent: the engine's own (`logIcebergWriteFenceGraceMs`, zero on D1/SQLite).
   */
  fenceGraceMs?: number;
}
interface ErasureRow {
  id: string;
  tenant_id: string;
  tenant_key: string;
  source_dataset: string;
  subject_id: string;
  state: 'pending' | 'sweeping' | 'completed';
  snapshot_id: string | null;
  scan_cursor_json: string | null;
  mutation_receipt_json: string | null;
  mutation_history_json: string;
  removed_count: number;
}
function validate(input: LogIcebergSubjectErasureInput): void {
  if (
    !input.tenantId ||
    input.tenantId.length > 256 ||
    input.sourceDataset !== 'pii.pii_log' ||
    !LOG_ICEBERG_PII_SUBJECT_ID.test(input.subjectId)
  )
    throw new Error('log_iceberg_erasure_scope_invalid');
}

/** The permanent deny is committed before any cleanup attempt. A bounded or
 * interrupted physical sweep cannot republish this anonymous subject. */
export async function eraseLogIcebergSubjectPage(
  config: LogIcebergConfig,
  ports: LogIcebergSubjectErasurePorts,
  input: LogIcebergSubjectErasureInput & { tenantKey: string }
): Promise<{ complete: boolean; removed: number }> {
  validate(input);
  if (!input.tenantKey || input.tenantKey.length > 256)
    throw new Error('log_iceberg_erasure_scope_invalid');
  const id = await logIcebergDigest(
    JSON.stringify([input.tenantId, input.sourceDataset, input.subjectId])
  );
  // Hot-only may run on PostgreSQL; the remote archive and local staging keep the D1 clock text.
  const dbNow = config.hotOnly ? logIcebergDbNow(ports.admin) : LOG_ICEBERG_DB_NOW;
  await ports.admin.execute(
    `INSERT INTO log_iceberg_governance
    (id,governance_kind,tenant_id,tenant_key,source_dataset,subject_id,state,created_at,updated_at)
    VALUES(?,'subject_erasure',?,?,?,?,'pending',${dbNow},${dbNow})
    ON CONFLICT(tenant_id,source_dataset,subject_id) WHERE governance_kind='subject_erasure' DO NOTHING`,
    [id, input.tenantId, input.tenantKey, input.sourceDataset, input.subjectId]
  );
  const saved = await ports.admin.queryOne<ErasureRow>(
    `SELECT * FROM log_iceberg_governance WHERE id=? AND governance_kind='subject_erasure'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !saved ||
    saved.tenant_key !== input.tenantKey ||
    saved.tenant_id !== input.tenantId ||
    saved.subject_id !== input.subjectId ||
    saved.source_dataset !== input.sourceDataset
  )
    throw new Error('log_iceberg_erasure_identity_changed');
  // Hot-only: the Admin database rows are the only copies, so deleting them is the whole erasure.
  if (config.hotOnly) return eraseHotOnlySubjectPage(ports, saved, input, dbNow);
  // Local staging has no cold archive witness. The durable deny remains, and
  // no remote physical-erasure proof is invented for this environment.
  if (config.localStagingOnly) return { complete: false, removed: saved.removed_count };
  const lease = new LogIcebergTableLease(ports.admin, config.tableUuid);
  if (!(await lease.acquire())) return { complete: false, removed: saved.removed_count };
  const result = async (complete = false) => ({
    complete,
    removed: (await loadJob(ports.admin, id)).removed_count,
  });
  try {
    let table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    await lease.assert();
    await cleanLocalCopies(ports, lease, saved, input);
    const retriesComplete = await cleanRetryObjects(ports, lease, saved, input);
    let row = await loadJob(ports.admin, id);
    if (
      row.state === 'completed' &&
      row.snapshot_id !== String(table.metadata['current-snapshot-id'] ?? '')
    ) {
      await ports.admin.execute(
        `UPDATE log_iceberg_governance SET state='pending',snapshot_id=NULL,scan_cursor_json=NULL,mutation_receipt_json=NULL,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
        [id, ...lease.params]
      );
      await lease.assert();
      row = await loadJob(ports.admin, id);
    }
    let receipt = row.mutation_receipt_json ? decodeReceipt(row.mutation_receipt_json) : undefined;
    if (receipt?.deleteState && !receipt.logicalVerified) {
      let deletion = decodeSnapshotDeleteState(receipt.deleteState);
      const committed = await reconcileSnapshotRowDelete(ports.catalog, deletion);
      if (!committed) {
        table = await ports.catalog.loadTable();
        await validateLogIcebergTable(config, table);
        await lease.assert();
        if (String(table.metadata['current-snapshot-id']) !== deletion.plan.snapshotId) {
          if (
            table.metadata.snapshots?.some(
              (s) => String(s['snapshot-id']) === deletion.snapshotId
            ) ||
            Object.values(table.metadata.refs ?? {}).some(
              (r) => String(r['snapshot-id']) === deletion.snapshotId
            )
          )
            throw new IcebergCommitUnknownError(
              'log_iceberg_erasure_commit_outside_current_history'
            );
          assertIcebergSnapshotLineage(table.metadata, {
            tableUuid: deletion.plan.tableUuid,
            snapshotId: deletion.plan.snapshotId ?? '',
            sequenceNumber: deletion.plan.sequenceNumber,
          });
          if (!(await retireStaleIntent(ports.admin, lease, row, receipt.deleteState))) {
            if (
              ports.physicalErasure &&
              retriesComplete &&
              !(await localCopiesRemain(ports.admin, input))
            ) {
              const proof = await ports.physicalErasure.step(
                {
                  config,
                  leaseToken: lease.token,
                  erasureId: id,
                  tenantKey: input.tenantKey,
                  subjectId: input.subjectId,
                  deleteIntent: deletion,
                  logicalVerified: false,
                  retiredDeleteIntents: historyIntents(row),
                  receiptJson: receipt.gcReceiptJson,
                },
                () => lease.assert()
              );
              await applyRetiredProof(ports.admin, lease, row, proof);
              if (proof.proofJson) {
                receipt.gcReceiptJson = proof.proofJson;
                await saveReceipt(ports.admin, lease, id, receipt);
              }
            }
          }
          return result();
        }
        if (!('update' in deletion)) {
          deletion = await prepareSnapshotRowDelete({
            table,
            store: ports.store(table),
            intent: deletion,
          });
          receipt.deleteState = encodeSnapshotDeleteState(deletion);
          await saveReceipt(ports.admin, lease, id, receipt);
        }
        table = await commitSnapshotRowDelete(
          ports.catalog,
          deletion as SnapshotDeleteMutation,
          () => lease.assert()
        );
      } else table = committed;
      await lease.assert();
      receipt.logicalVerified = true;
      await markErasedEvents(
        ports.admin,
        lease,
        saved,
        await deletionEvents(deletion.plan.deletes, input.tenantKey, input.sourceDataset),
        receipt
      );
    }
    if (receipt?.deleteState && receipt.logicalVerified) {
      // Admin may have committed the observation+receipt batch before its reply
      // was lost. Releasing its exact pin is independently idempotent on resume.
      const accepted = decodeSnapshotDeleteState(receipt.deleteState);
      await lease.assert();
      await new IcebergLifecycle({
        catalog: ports.catalog,
        store: ports.store(table),
        tableLocation: table.metadata.location,
      }).releaseSnapshotPin(
        'authrim-delete-' + accepted.operationId,
        accepted.snapshotId,
        config.tableUuid
      );
      await lease.assert();
    }
    if (!receipt) {
      // An authenticated fixed-snapshot cursor can survive an unrelated append.
      // A physically expired scan snapshot is re-planned under the same deny.
      let cursor = row.scan_cursor_json ? decodeCursor(row.scan_cursor_json) : undefined;
      if (
        cursor &&
        !table.metadata.snapshots?.some((s) => String(s['snapshot-id']) === cursor?.snapshotId)
      )
        cursor = undefined;
      const page = await planSnapshotRowDeletePage(
        {
          table,
          store: ports.store(table),
          tenantKey: input.tenantKey,
          sourceDatasets: [input.sourceDataset],
          subjectIds: [input.subjectId],
          nowMs: 0,
          pageSize: 32,
          cursor,
        },
        'subject'
      );
      if (page.deletes.length) {
        // A page may belong to the prior fixed snapshot. Positions are re-planned
        // against current before a mutation rather than replayed after compaction.
        if (page.snapshotId !== String(table.metadata['current-snapshot-id'])) {
          await saveCursor(ports.admin, lease, id, null, null);
          return result();
        }
        const operationId = await logIcebergDigest(
          JSON.stringify([id, page.snapshotId, page.deletes])
        );
        const intent = await createSnapshotDeleteIntent(page, operationId);
        receipt = {
          version: 1,
          deleteState: encodeSnapshotDeleteState(intent),
          logicalVerified: false,
        };
        await saveReceipt(ports.admin, lease, id, receipt);
        return result();
      }
      if (!page.complete) {
        await saveCursor(ports.admin, lease, id, page.snapshotId, page.nextCursor ?? null);
        return result();
      }
      receipt = { version: 1, logicalVerified: true };
      await saveReceipt(ports.admin, lease, id, receipt);
    }
    row = await loadJob(ports.admin, id);
    if (!retriesComplete || (await localCopiesRemain(ports.admin, input))) return result();
    const deletion = receipt.deleteState ? decodeSnapshotDeleteState(receipt.deleteState) : null;
    // No row-level marker is a physical erasure proof. This port also checks
    // historical snapshots/DR pins, shared-file rewrite, and confirmed GC.
    if (!ports.physicalErasure) return result();
    const proof = await ports.physicalErasure.step(
      {
        config,
        leaseToken: lease.token,
        erasureId: id,
        tenantKey: input.tenantKey,
        subjectId: input.subjectId,
        deleteIntent: deletion,
        logicalVerified: receipt.logicalVerified,
        retiredDeleteIntents: historyIntents(row),
        receiptJson: receipt.gcReceiptJson,
      },
      () => lease.assert()
    );
    await lease.assert();
    if (
      proof.proofJson !== undefined &&
      (proof.proofJson.length < 1 || proof.proofJson.length > 128 * 1024)
    )
      throw new Error('log_iceberg_erasure_gc_proof_invalid');
    if (proof.needsLogicalRescan) {
      await ports.admin.execute(
        `UPDATE log_iceberg_governance SET state='pending',snapshot_id=NULL,scan_cursor_json=NULL,mutation_receipt_json=NULL,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
        [id, ...lease.params]
      );
      await lease.assert();
      return result();
    }
    await applyRetiredProof(ports.admin, lease, row, proof);
    receipt.gcReceiptJson = proof.proofJson;
    await saveReceipt(ports.admin, lease, id, receipt);
    if (!proof.complete || historyIntents(await loadJob(ports.admin, id)).length) return result();
    if (!proof.proofJson) throw new Error('log_iceberg_erasure_gc_proof_required');
    // Re-scan after GC. The source deny remains permanent for delayed accepted
    // Pipeline deliveries even after the anonymization mapping is removed.
    table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    if (deletion) {
      await saveCursor(ports.admin, lease, id, null, null);
      await ports.admin.execute(
        `UPDATE log_iceberg_governance SET mutation_receipt_json=NULL,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
        [id, ...lease.params]
      );
      return result();
    }
    // A deny prevents future sends, but cannot retract already admitted Stream
    // requests. Count every physical copy deleted by an idempotent mutation;
    // a lost response or pre-send crash conservatively leaves an obligation.
    if (
      await ports.admin.queryOne(
        'SELECT 1 FROM log_iceberg_outbox WHERE tenant_id=? AND source_dataset=? AND subject_id=? AND stream_attempt_count>stream_observed_count LIMIT 1',
        [input.tenantId, input.sourceDataset, input.subjectId],
        { consistencyClass: 'primary_required' }
      )
    )
      return result();
    // The cold copy of the subject is removed by the cold archive's own maintenance task. The
    // obligation is recorded here (idempotent) and read back; the job stays open until it is done.
    if (
      ports.coldSweep &&
      !(
        await ports.coldSweep.ensure({
          erasureId: id,
          tenantKey: input.tenantKey,
          sourceDataset: input.sourceDataset,
          subjectId: input.subjectId,
        })
      ).complete
    )
      return result();
    await ports.admin.execute(
      `UPDATE log_iceberg_governance SET state='completed',snapshot_id=?,scan_cursor_json=NULL,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
      [String(table.metadata['current-snapshot-id'] ?? ''), id, ...lease.params]
    );
    await lease.assert();
    return result(true);
  } finally {
    await lease.release();
  }
}

export async function eraseLogIcebergSubject(
  env: LogIcebergCatalogEnv & { AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID?: string },
  input: LogIcebergSubjectErasureInput
): Promise<{ complete: boolean; removed: number }> {
  validate(input);
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  if (!env.DB_ADMIN) throw new Error('log_iceberg_admin_database_unavailable');
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-erasure');
  const tenantKey = await createLogIcebergWritePort(env, config).resolveTenantKey(input.tenantId);
  let catalog: IcebergCatalogPort | undefined;
  const getCatalog = () => (catalog ??= createLogIcebergCatalog(env, config, 'write'));
  return runTenantBackupCoveredEffect(
    { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
    { tenantId: input.tenantId },
    () =>
      eraseLogIcebergSubjectPage(
        config,
        {
          admin,
          catalog: {
            loadTable: () => getCatalog().loadTable(),
            commit: (update) => getCatalog().commit(update),
          },
          store: (table) => createLogIcebergObjectStore(env, table),
          retryObjects: env.LOG_ARCHIVE,
          ...(env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID
            ? {
                coldSweep: {
                  ensure: (value) =>
                    ensureColdErasureSweep(admin, {
                      ...value,
                      coldTableUuid: env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID!,
                    }),
                },
              }
            : {}),
          physicalErasure: {
            step: (value, assertFence) =>
              createLogIcebergPhysicalErasurePort(env, config).step(value, assertFence),
          },
        },
        { ...input, tenantKey }
      )
  );
}

interface ErasureMutationReceipt {
  version: 1;
  deleteState?: string;
  logicalVerified: boolean;
  gcReceiptJson?: string;
}
function decodeReceipt(text: string): ErasureMutationReceipt {
  if (text.length > 512 * 1024 || new TextEncoder().encode(text).byteLength > 512 * 1024)
    throw new Error('log_iceberg_erasure_state_invalid');
  const value: unknown = JSON.parse(text);
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('logicalVerified' in value) ||
    typeof value.logicalVerified !== 'boolean' ||
    ('deleteState' in value && typeof value.deleteState !== 'string') ||
    ('gcReceiptJson' in value && typeof value.gcReceiptJson !== 'string')
  )
    throw new Error('log_iceberg_erasure_state_invalid');
  return value as ErasureMutationReceipt;
}
function decodeCursor(text: string): SnapshotScanCursor {
  if (text.length > 32 * 1024) throw new Error('log_iceberg_erasure_cursor_invalid');
  const cursor: unknown = JSON.parse(text);
  if (!cursor || typeof cursor !== 'object' || !('version' in cursor) || cursor.version !== 1)
    throw new Error('log_iceberg_erasure_cursor_invalid');
  return cursor as SnapshotScanCursor;
}
async function loadJob(admin: DatabaseAdapter, id: string): Promise<ErasureRow> {
  const row = await admin.queryOne<ErasureRow>(
    `SELECT * FROM log_iceberg_governance WHERE id=? AND governance_kind='subject_erasure'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (!row) throw new Error('log_iceberg_erasure_state_missing');
  return row;
}
async function saveReceipt(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  id: string,
  receipt: ErasureMutationReceipt
): Promise<void> {
  const text = JSON.stringify(receipt);
  if (text.length > 512 * 1024 || new TextEncoder().encode(text).byteLength > 512 * 1024)
    throw new Error('log_iceberg_erasure_state_invalid');
  await admin.execute(
    `UPDATE log_iceberg_governance SET state='sweeping',mutation_receipt_json=?,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
    [text, id, ...lease.params]
  );
  await lease.assert();
}
async function saveCursor(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  id: string,
  snapshot: string | null,
  cursor: SnapshotScanCursor | null
): Promise<void> {
  await admin.execute(
    `UPDATE log_iceberg_governance SET state='sweeping',snapshot_id=?,scan_cursor_json=?,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
    [snapshot, cursor ? JSON.stringify(cursor) : null, id, ...lease.params]
  );
  await lease.assert();
}
interface ErasedEvent {
  id: string;
  hmac: string;
  expiry: number | null;
}
async function deletionEvents(
  rows: readonly SnapshotRowDelete[],
  tenantKey: string,
  sourceDataset: string
): Promise<ErasedEvent[]> {
  const events: ErasedEvent[] = [];
  for (const row of rows)
    events.push({
      id: await logIcebergRecordId({
        tenant_key: tenantKey,
        source_dataset: sourceDataset,
        event_id: row.eventId,
      }),
      hmac: row.payloadHmac,
      expiry: row.expiresAt,
    });
  return events;
}
function matchesHeaderSubject(headerJson: string | null, subjectId: string): boolean {
  if (!headerJson) return false;
  try {
    const parsed = JSON.parse(headerJson) as { subject_id?: unknown };
    return parsed?.subject_id === subjectId;
  } catch {
    return false;
  }
}
function eventStatements(
  lease: LogIcebergTableLease,
  job: ErasureRow,
  values: readonly ErasedEvent[],
  dbNow: string = LOG_ICEBERG_DB_NOW
): PreparedStatement[] {
  const unique = new Map<string, ErasedEvent>();
  for (const value of values) {
    const existing = unique.get(value.id);
    if (existing && (existing.hmac !== value.hmac || existing.expiry !== value.expiry))
      throw new Error('log_iceberg_event_id_collision');
    unique.set(value.id, value);
  }
  const events = [...unique.values()];
  if (
    events.length > 128 ||
    events.some(
      (v) =>
        !/^[a-f0-9]{64}$/.test(v.id) ||
        !/^[a-f0-9]{64}$/.test(v.hmac) ||
        (v.expiry !== null && (!Number.isSafeInteger(v.expiry) || v.expiry < 0))
    )
  )
    throw new Error('log_iceberg_erasure_events_invalid');
  if (!events.length) {
    return [
      {
        sql: `UPDATE log_iceberg_governance SET updated_at=${dbNow} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
        params: [job.id, ...lease.params],
      },
    ];
  }
  const receiptIds = events.map((e) => logIcebergEventReceiptId(e.id));
  const placeholders = receiptIds.map(() => '?').join(',');
  const statements: PreparedStatement[] = [
    {
      sql: `UPDATE log_iceberg_governance SET removed_count=removed_count+(CAST(? AS BIGINT)-(SELECT COUNT(*) FROM log_iceberg_records r WHERE r.record_kind='event_receipt' AND r.id IN(${placeholders}) AND r.state='erased')),updated_at=${dbNow} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
      params: [events.length, ...receiptIds, job.id, ...lease.params],
    },
  ];
  for (const event of events) {
    statements.push({
      sql: `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,expires_at,payload_hmac,created_at)
       SELECT ?,'event_receipt',?,?,?,'erased',${dbNow},CAST(? AS BIGINT),?,${dbNow} WHERE ${lease.predicate}
       ON CONFLICT(id) DO UPDATE SET state=CASE WHEN log_iceberg_records.record_kind='event_receipt' AND log_iceberg_records.tenant_id=excluded.tenant_id AND log_iceberg_records.source_dataset=excluded.source_dataset AND log_iceberg_records.payload_hmac=excluded.payload_hmac AND (log_iceberg_records.expires_at=excluded.expires_at OR (log_iceberg_records.expires_at IS NULL AND excluded.expires_at IS NULL)) THEN 'erased' ELSE NULL END`,
      params: [
        logIcebergEventReceiptId(event.id),
        job.tenant_id,
        job.source_dataset,
        event.id,
        event.expiry,
        event.hmac,
        ...lease.params,
      ],
    });
  }
  return statements;
}
function streamObservationStatements(
  lease: LogIcebergTableLease,
  scope: { tenantId: string; sourceDataset: string },
  events: readonly ErasedEvent[]
): PreparedStatement[] {
  if (
    events.length > 128 ||
    events.some(
      (e) =>
        !/^[a-f0-9]{64}$/.test(e.id) ||
        !/^[a-f0-9]{64}$/.test(e.hmac) ||
        (e.expiry !== null && (!Number.isSafeInteger(e.expiry) || e.expiry < 0))
    )
  )
    throw new Error('log_iceberg_stream_observation_invalid');
  const copies = new Map<string, ErasedEvent & { copies: number }>();
  for (const event of events) {
    const previous = copies.get(event.id);
    if (previous && (previous.hmac !== event.hmac || previous.expiry !== event.expiry))
      throw new Error('log_iceberg_event_id_collision');
    copies.set(event.id, { ...event, copies: (previous?.copies ?? 0) + 1 });
  }
  const statements: PreparedStatement[] = [];
  for (const item of copies.values()) {
    statements.push({
      sql: `UPDATE log_iceberg_outbox SET stream_observed_count=CASE WHEN payload_hmac=? AND (expires_at=? OR (? IS NULL AND expires_at IS NULL)) THEN stream_observed_count+? ELSE NULL END WHERE id=? AND tenant_id=? AND source_dataset=? AND stream_obligation_at IS NOT NULL AND ${lease.predicate}`,
      params: [
        item.hmac,
        item.expiry,
        item.expiry,
        item.copies,
        item.id,
        scope.tenantId,
        scope.sourceDataset,
        ...lease.params,
      ],
    });
  }
  return statements;
}
/** Add to the SAME atomic batch as an accepted mutation's verified receipt. */
export async function prepareLogIcebergStreamObservations(
  lease: LogIcebergTableLease,
  scope: { tenantId: string; tenantKey: string; sourceDataset: string },
  deletes: readonly SnapshotRowDelete[]
) {
  return streamObservationStatements(
    lease,
    scope,
    await deletionEvents(deletes, scope.tenantKey, scope.sourceDataset)
  );
}
async function markErasedEvents(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  job: ErasureRow,
  events: readonly ErasedEvent[],
  receipt: ErasureMutationReceipt
): Promise<void> {
  const saved = JSON.stringify(receipt);
  if (new TextEncoder().encode(saved).length > 512 * 1024)
    throw new Error('log_iceberg_erasure_state_invalid');
  await admin.batch([
    ...eventStatements(lease, job, events),
    ...streamObservationStatements(
      lease,
      { tenantId: job.tenant_id, sourceDataset: job.source_dataset },
      events
    ),
    {
      sql: `UPDATE log_iceberg_governance SET state='sweeping',mutation_receipt_json=?,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
      params: [saved, job.id, ...lease.params],
    },
  ]);
  await lease.assert();
}
async function cleanLocalCopies(
  ports: Pick<LogIcebergSubjectErasurePorts, 'admin'>,
  lease: LogIcebergTableLease,
  job: ErasureRow,
  input: LogIcebergSubjectErasureInput,
  dbNow: string = LOG_ICEBERG_DB_NOW
): Promise<number> {
  const subjectPattern = `%"subject_id":"${input.subjectId}"%`;
  const candidates = await ports.admin.query<{
    id: string;
    payload_hmac: string;
    expires_at: number | null;
    batch_id: string | null;
    header_json: string | null;
  }>(
    `SELECT id,payload_hmac,expires_at,batch_id,header_json FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? AND source_dataset=? AND header_json LIKE ? ORDER BY id LIMIT 64`,
    [input.tenantId, input.sourceDataset, subjectPattern],
    { consistencyClass: 'primary_required' }
  );
  const rows = candidates
    .filter((r) => matchesHeaderSubject(r.header_json, input.subjectId))
    .slice(0, 32);
  const outbox = await ports.admin.query<{
    id: string;
    payload_hmac: string;
    expires_at: number | null;
  }>(
    `SELECT id,payload_hmac,expires_at FROM log_iceberg_outbox WHERE tenant_id=? AND source_dataset=? AND subject_id=? AND state<>'erased' ORDER BY id LIMIT 32`,
    [input.tenantId, input.sourceDataset, input.subjectId],
    { consistencyClass: 'primary_required' }
  );
  const batches = [...new Set(rows.flatMap((r) => (r.batch_id ? [r.batch_id] : [])))];
  const statements = eventStatements(
    lease,
    job,
    [...rows, ...outbox].map((r) => ({
      id: r.id,
      hmac: r.payload_hmac,
      // node-pg returns BIGINT as a string; the receipt comparison needs the number.
      expiry: r.expires_at === null ? null : Number(r.expires_at),
    })),
    dbNow
  );
  if (batches.length) {
    const batchPlaceholders = batches.map(() => '?').join(',');
    statements.push(
      {
        sql: `UPDATE log_object_catalog SET status='done',last_error_code=?,updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id IN(${batchPlaceholders}) AND tenant_id=? AND source_dataset=? AND ${lease.predicate}`,
        params: [
          'log_iceberg_erasure_' + job.id,
          ...batches,
          input.tenantId,
          input.sourceDataset,
          ...lease.params,
        ],
      },
      {
        sql: `UPDATE log_iceberg_records SET batch_id=NULL WHERE record_kind='record' AND batch_id IN(${batchPlaceholders}) AND tenant_id=? AND source_dataset=? AND ${lease.predicate}`,
        params: [...batches, input.tenantId, input.sourceDataset, ...lease.params],
      }
    );
  }
  if (rows.length) {
    const idPlaceholders = rows.map(() => '?').join(',');
    statements.push({
      sql: `DELETE FROM log_iceberg_records WHERE record_kind='record' AND id IN(${idPlaceholders}) AND tenant_id=? AND source_dataset=? AND header_json LIKE ? AND ${lease.predicate}`,
      params: [
        ...rows.map((r) => r.id),
        input.tenantId,
        input.sourceDataset,
        subjectPattern,
        ...lease.params,
      ],
    });
  }
  if (outbox.length) {
    const outboxPlaceholders = outbox.map(() => '?').join(',');
    statements.push({
      sql: `UPDATE log_iceberg_outbox SET state='erased',updated_at=${dbNow} WHERE id IN(${outboxPlaceholders}) AND tenant_id=? AND source_dataset=? AND subject_id=? AND ${lease.predicate}`,
      params: [
        ...outbox.map((r) => r.id),
        input.tenantId,
        input.sourceDataset,
        input.subjectId,
        ...lease.params,
      ],
    });
  }
  await ports.admin.batch(statements);
  await lease.assert();
  return rows.length + outbox.length;
}
/** Database-local pages one hot-only erasure call takes before it returns (32 rows each). */
const HOT_ONLY_ERASURE_PAGES = 8;
/** Lease task of the hot-only store (it has no table UUID): `log_iceberg:hot_only`. */
export const LOG_ICEBERG_HOT_ONLY_LEASE = 'hot_only';
/**
 * Hot-only erasure. The encrypted rows in the Admin database are the only copies (no export, no
 * Catalog, no retry objects), so the erasure physically deletes them in bounded pages, each page
 * with its erased receipts in one batch, and completes once none is left. The deny row written
 * first stays for good: it keeps late writes of the subject out, and the read path filters by it.
 * A Pipeline outbox row (never written in this scheduled-only mode) would still need its retry
 * object retired remotely, so the erasure stays incomplete rather than claim it.
 *
 * An empty pass completes the erasure only when it starts at least the write fence grace after the
 * deny row's `created_at` (log-iceberg-lease.ts `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`): a writer whose
 * guarded INSERT ran before the deny committed has normally committed or aborted by then, so its
 * record is seen and deleted. Until then the erasure stays pending and log maintenance revisits it.
 * A writer that was mid-commit can still become visible after completion;
 * `reverifyLogIcebergHotOnlySubjectErasures` deletes its copy on a later run.
 */
async function eraseHotOnlySubjectPage(
  ports: LogIcebergSubjectErasurePorts,
  job: ErasureRow,
  input: LogIcebergSubjectErasureInput,
  dbNow: string
): Promise<{ complete: boolean; removed: number }> {
  const grace = ports.fenceGraceMs ?? logIcebergWriteFenceGraceMs(ports.admin);
  if (!Number.isSafeInteger(grace) || grace < 0) throw new Error('log_iceberg_fence_grace_invalid');
  const lease = new LogIcebergTableLease(ports.admin, LOG_ICEBERG_HOT_ONLY_LEASE, dbNow);
  if (!(await lease.acquire())) return { complete: false, removed: Number(job.removed_count) };
  const removed = async () => Number((await loadJob(ports.admin, job.id)).removed_count);
  try {
    // Judged before any scan, so the emptiness check that completes comes after it.
    const settled =
      grace === 0 ||
      Boolean(
        await ports.admin.queryOne(
          `SELECT 1 AS settled FROM log_iceberg_governance WHERE id=? AND governance_kind='subject_erasure' AND created_at<=${dbNow}-CAST(? AS BIGINT)`,
          [job.id, grace],
          { consistencyClass: 'primary_required' }
        )
      );
    for (let page = 0; page < HOT_ONLY_ERASURE_PAGES; page++)
      if ((await cleanLocalCopies(ports, lease, job, input, dbNow)) === 0) break;
    if (!settled || (await localCopiesRemain(ports.admin, input)))
      return { complete: false, removed: await removed() };
    await ports.admin.execute(
      `UPDATE log_iceberg_governance SET state='completed',snapshot_id=NULL,scan_cursor_json=NULL,mutation_receipt_json=NULL,updated_at=${dbNow} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
      [job.id, ...lease.params]
    );
    await lease.assert();
    return { complete: true, removed: await removed() };
  } finally {
    await lease.release();
  }
}
/** Database-local pages one re-verification visit of a completed hot-only erasure takes. */
const HOT_ONLY_REVERIFY_PAGES = 4;
/**
 * Re-verifies completed hot-only subject erasures, for good: each run visits, until its deadline,
 * up to `LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES` completed erasures verified least recently (their
 * `updated_at`, the database clock), each once, and deletes any copy of the subject found (a
 * writer that was mid-commit when the deny committed, see the module header) with the erasure's
 * own batches, at most `HOT_ONLY_REVERIFY_PAGES`, counted in the erasure's `removed_count`. Every
 * batch, an empty one included, touches `updated_at`, so every visit, one that used all its batches
 * included, moves the erasure to the back of the rotation; a failed or deferred visit is moved back
 * too, so no erasure holds up the others. The state stays `completed`. Each visit takes the
 * hot-only lease and the tenant's backup permit, as the erasure does; a visit whose lease is held
 * by a running erasure is skipped, counted as `deferred`, and comes first next run; the run stops
 * there, as the lease is the same for every erasure. Its own call (and deadline) in log
 * maintenance, after the pending erasures, so neither starves the other.
 */
export async function reverifyLogIcebergHotOnlySubjectErasures(
  config: LogIcebergConfig,
  ports: Pick<LogIcebergHotOnlyDeletionPorts, 'admin' | 'cover'>,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyReverificationResult> {
  if (!config.hotOnly) throw new Error('log_iceberg_hot_only_required');
  const dbNow = logIcebergDbNow(ports.admin);
  const jobs = await ports.admin.query<ErasureRow>(
    `SELECT * FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND source_dataset='pii.pii_log' AND state='completed'
     ORDER BY updated_at,id LIMIT ?`,
    [LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES],
    { consistencyClass: 'primary_required' }
  );
  const result: LogIcebergHotOnlyReverificationResult = {
    verified: 0,
    stragglers: 0,
    failed: 0,
    deferred: 0,
  };
  for (const job of jobs) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) break;
    let removed = 0;
    try {
      const input: LogIcebergSubjectErasureInput = {
        tenantId: job.tenant_id,
        sourceDataset: 'pii.pii_log',
        subjectId: job.subject_id,
      };
      validate(input);
      const visit = await ports.cover(job.tenant_id, async () => {
        const lease = new LogIcebergTableLease(ports.admin, LOG_ICEBERG_HOT_ONLY_LEASE, dbNow);
        if (!(await lease.acquire())) return 'busy' as const;
        try {
          for (let page = 0; page < HOT_ONLY_REVERIFY_PAGES; page++) {
            const count = await cleanLocalCopies(ports, lease, job, input, dbNow);
            removed += count;
            if (count === 0) return 'clean' as const;
          }
          return 'left' as const;
        } finally {
          await lease.release();
        }
      });
      if (visit === 'clean') result.verified++;
      if (visit === 'busy') {
        // Skipped, not verified: reported, so a rotation that stays stalled does not read as clean.
        result.deferred++;
        break;
      }
    } catch (error) {
      if (isTenantBackupMutationDeferred(error)) result.deferred++;
      else result.failed++;
      // Best effort: move the failing erasure back so the next run verifies another one.
      await ports.admin
        .execute(
          `UPDATE log_iceberg_governance SET updated_at=${dbNow} WHERE id=? AND governance_kind='subject_erasure' AND state='completed'`,
          [job.id]
        )
        .catch(() => undefined);
    } finally {
      if (removed) {
        result.stragglers += removed;
        logLogIcebergHotOnlyStragglers('subject_erasure', job.tenant_id, removed);
      }
    }
  }
  return result;
}

/**
 * One maintenance step of the re-verification of completed hot-only subject erasures for a runtime
 * environment (`reverifyLogIcebergHotOnlySubjectErasures`). Run it on every maintenance tick.
 */
export function runLogIcebergHotOnlySubjectErasureReverification(
  env: LogIcebergRuntimeEnvForReverification,
  options: { deadline?: number } = {}
): Promise<LogIcebergHotOnlyReverificationResult> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  return reverifyLogIcebergHotOnlySubjectErasures(
    config,
    createLogIcebergHotOnlyDeletionPorts(env),
    options
  );
}
type LogIcebergRuntimeEnvForReverification = Parameters<
  typeof createLogIcebergHotOnlyDeletionPorts
>[0];

async function localCopiesRemain(
  admin: DatabaseAdapter,
  input: LogIcebergSubjectErasureInput
): Promise<boolean> {
  const candidates = await admin.query<{ header_json: string | null }>(
    `SELECT header_json FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? AND source_dataset=? AND header_json LIKE ? LIMIT 64`,
    [input.tenantId, input.sourceDataset, `%"subject_id":"${input.subjectId}"%`],
    { consistencyClass: 'primary_required' }
  );
  if (candidates.some((r) => matchesHeaderSubject(r.header_json, input.subjectId))) return true;
  return Boolean(
    await admin.queryOne(
      `SELECT 1 AS present FROM log_iceberg_outbox WHERE tenant_id=? AND source_dataset=? AND subject_id=? AND (state<>'erased' OR payload_erased_at IS NULL) LIMIT 1`,
      [input.tenantId, input.sourceDataset, input.subjectId],
      { consistencyClass: 'primary_required' }
    )
  );
}
async function cleanRetryObjects(
  ports: LogIcebergSubjectErasurePorts,
  lease: LogIcebergTableLease,
  job: ErasureRow,
  input: LogIcebergSubjectErasureInput
): Promise<boolean> {
  const rows = await ports.admin.query<{
    id: string;
    storage_generation: string;
    payload_hmac: string;
    payload_key: string;
    payload_digest: string | null;
    payload_bytes: number | null;
  }>(
    `SELECT id,storage_generation,payload_hmac,payload_key,payload_digest,payload_bytes FROM log_iceberg_outbox WHERE tenant_id=? AND source_dataset=? AND subject_id=? AND state='erased' AND payload_erased_at IS NULL ORDER BY id LIMIT 32`,
    [input.tenantId, input.sourceDataset, input.subjectId],
    { consistencyClass: 'primary_required' }
  );
  if (!rows.length) return true;
  const capturing = await (ports.capturingTenantKeys
    ? ports.capturingTenantKeys()
    : listCapturingTenantBackupTenantKeys(ports.admin));
  if (capturing.has(job.tenant_key) || !ports.retryObjects) return false;
  for (const row of rows) {
    const confirmed = await retireLogIcebergRetryObject(
      ports.retryObjects,
      {
        id: row.id,
        generation: row.storage_generation,
        key: row.payload_key,
        hmac: row.payload_hmac,
        digest: row.payload_digest,
        bytes: row.payload_bytes,
      },
      () => lease.assert()
    );
    if (!confirmed) return false;
    await ports.admin.execute(
      `UPDATE log_iceberg_outbox SET payload_erased_at=${LOG_ICEBERG_DB_NOW},updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND tenant_id=? AND state='erased' AND payload_key=? AND storage_generation=? AND payload_hmac=? AND ${lease.predicate}`,
      [
        row.id,
        input.tenantId,
        row.payload_key,
        row.storage_generation,
        row.payload_hmac,
        ...lease.params,
      ]
    );
    await lease.assert();
  }
  return rows.length < 32;
}

function historyTexts(row: ErasureRow): string[] {
  if (new TextEncoder().encode(row.mutation_history_json).byteLength > 256 * 1024)
    throw new Error('log_iceberg_erasure_history_invalid');
  const value: unknown = JSON.parse(row.mutation_history_json);
  if (
    !Array.isArray(value) ||
    value.length > 8 ||
    value.some((item: unknown) => typeof item !== 'string' || item.length > 256 * 1024)
  )
    throw new Error('log_iceberg_erasure_history_invalid');
  return value as string[];
}
function historyIntents(row: ErasureRow): SnapshotDeleteIntent[] {
  return historyTexts(row).map(decodeSnapshotDeleteState);
}
async function retireStaleIntent(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  row: ErasureRow,
  text: string
): Promise<boolean> {
  const history = historyTexts(row);
  const intent = decodeSnapshotDeleteState(text);
  if (!history.some((value) => decodeSnapshotDeleteState(value).operationId === intent.operationId))
    history.push(text);
  const json = JSON.stringify(history);
  if (history.length > 8 || new TextEncoder().encode(json).byteLength > 256 * 1024) return false;
  await admin.execute(
    `UPDATE log_iceberg_governance SET mutation_history_json=?,state='pending',snapshot_id=NULL,scan_cursor_json=NULL,mutation_receipt_json=NULL,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
    [json, row.id, ...lease.params]
  );
  await lease.assert();
  return true;
}
async function applyRetiredProof(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  row: ErasureRow,
  proof: { proofJson?: string; retiredOperationIds?: readonly string[] }
): Promise<void> {
  if (!proof.retiredOperationIds?.length) return;
  const ids = proof.retiredOperationIds;
  const history = historyTexts(row);
  const known = new Set(history.map((text) => decodeSnapshotDeleteState(text).operationId));
  if (
    !proof.proofJson ||
    proof.proofJson.length > 128 * 1024 ||
    ids.length > 8 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !known.has(id))
  )
    throw new Error('log_iceberg_erasure_retirement_proof_invalid');
  const json = JSON.stringify(
    history.filter((text) => !ids.includes(decodeSnapshotDeleteState(text).operationId))
  );
  await admin.execute(
    `UPDATE log_iceberg_governance SET mutation_history_json=?,updated_at=${LOG_ICEBERG_DB_NOW} WHERE id=? AND governance_kind='subject_erasure' AND ${lease.predicate}`,
    [json, row.id, ...lease.params]
  );
  await lease.assert();
}
