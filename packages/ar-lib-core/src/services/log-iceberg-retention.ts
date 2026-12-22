import {
  planSnapshotRowDeletePage,
  createSnapshotDeleteIntent,
  prepareSnapshotRowDelete,
  commitSnapshotRowDelete,
  reconcileSnapshotRowDelete,
  encodeSnapshotDeleteState,
  decodeSnapshotDeleteState,
  assertIcebergSnapshotLineage,
  IcebergLifecycle,
  IcebergCommitUnknownError,
  type SnapshotScanCursor,
  type SnapshotDeleteMutation,
} from '@authrim/ar-lib-logging/iceberg';
import { ensureDatabaseAdapter } from '../db';
import type { DatabaseAdapter } from '../db/adapter';
import {
  assertLogIcebergActivated,
  assertLogIcebergRemoteConfig,
  resolveLogIcebergConfig,
  type LogIcebergConfig,
} from './log-iceberg-config';
import { validateLogIcebergTable, type LogIcebergCatalogEnv } from './log-iceberg-catalog';
import { createLogIcebergWritePort, logIcebergMutationScope } from './log-iceberg-runtime';
import { logIcebergDigest, logIcebergEventReceiptId } from './log-iceberg-store';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
  logIcebergRetentionScopeId,
  LOG_ICEBERG_PURGE_CUTOFF,
  parseLogIcebergRetentionJobConfig,
  type LogIcebergRetentionJobConfig,
} from './log-iceberg-retention-scope';
import { prepareLogIcebergStreamObservations } from './log-iceberg-subject-erasure';
import { LOG_ICEBERG_DB_NOW, LogIcebergTableLease, logIcebergDbNow } from './log-iceberg-lease';
import {
  createLogIcebergPhysicalRemovalPorts,
  runLogIcebergPhysicalRetentionStep,
  runLogIcebergPhysicalMetadataStep,
  type LogIcebergPhysicalErasurePorts,
} from './log-iceberg-physical-erasure';
import { runTenantBackupCoveredEffect } from './tenant-portability/covered-mutation';
import { listCapturingTenantBackupTenantKeys } from './tenant-portability/r2-generation-retention';
import type { PreparedStatement } from '../db/adapter';

interface Scope {
  tenantId: string;
  tenantKey: string;
  sourceDataset: string;
}
interface Job {
  id: string;
  table_uuid: string;
  storage_generation: string;
  tenant_id: string;
  tenant_key: string;
  source_dataset: string;
  cutoff: number;
  purge_state: 'none' | 'requested' | 'completed';
  state: 'pending' | 'sweeping' | 'completed';
  snapshot_id: string | null;
  scan_cursor_json: string | null;
  mutation_receipt_json: string | null;
  mutation_history_json: string;
}
interface RawRetentionJobRow {
  id: string;
  tenant_id: string;
  tenant_key: string | null;
  status: string;
  purge_state: string;
  config: string | null;
  cursor_json: string | null;
  steps_json: string | null;
  result: string | null;
}
interface Receipt {
  version: 1;
  logicalVerified: boolean;
  deleteState?: string;
  gcReceiptJson?: string;
}
function receipt(text: string | null): Receipt | undefined {
  if (text === null) return undefined;
  if (text.length > 512 * 1024) throw new Error('log_iceberg_retention_receipt_invalid');
  const v: unknown = JSON.parse(text);
  if (
    !v ||
    typeof v !== 'object' ||
    !('version' in v) ||
    v.version !== 1 ||
    !('logicalVerified' in v) ||
    typeof v.logicalVerified !== 'boolean' ||
    ('deleteState' in v && typeof v.deleteState !== 'string') ||
    ('gcReceiptJson' in v && typeof v.gcReceiptJson !== 'string')
  )
    throw new Error('log_iceberg_retention_receipt_invalid');
  return v as Receipt;
}
function history(job: Job): string[] {
  if (job.mutation_history_json.length > 256 * 1024)
    throw new Error('log_iceberg_retention_history_invalid');
  const v: unknown = JSON.parse(job.mutation_history_json);
  if (!Array.isArray(v) || v.length > 8 || v.some((x) => typeof x !== 'string'))
    throw new Error('log_iceberg_retention_history_invalid');
  return v as string[];
}
/** A purge run is a job started by a purge request: its cutoff is the unbounded one. */
function purging(job: Pick<Job, 'cutoff' | 'purge_state'>): boolean {
  return job.purge_state === 'requested' && job.cutoff === LOG_ICEBERG_PURGE_CUTOFF;
}
function jobConfigJson(
  job: Pick<Job, 'table_uuid' | 'storage_generation' | 'source_dataset' | 'cutoff' | 'snapshot_id'>,
  overrides: Partial<Pick<LogIcebergRetentionJobConfig, 'cutoff' | 'snapshot_id'>> = {}
): string {
  return encodeLogIcebergRetentionJobConfig({
    table_uuid: job.table_uuid,
    storage_generation: job.storage_generation,
    source_dataset: job.source_dataset,
    cutoff: overrides.cutoff !== undefined ? overrides.cutoff : job.cutoff,
    snapshot_id: overrides.snapshot_id !== undefined ? overrides.snapshot_id : job.snapshot_id,
  });
}
function adapterDbNow(admin: DatabaseAdapter): string {
  return typeof (admin as Partial<DatabaseAdapter>).getType === 'function'
    ? logIcebergDbNow(admin)
    : LOG_ICEBERG_DB_NOW;
}

async function readDbClock(admin: DatabaseAdapter): Promise<number> {
  const clock = await admin.queryOne<{ now: number }>(`SELECT ${adapterDbNow(admin)} AS now`, [], {
    consistencyClass: 'primary_required',
  });
  const value = Number(clock?.now);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error('log_iceberg_retention_clock_invalid');
  return value;
}
async function load(admin: DatabaseAdapter, id: string): Promise<Job> {
  const row = await admin.queryOne<RawRetentionJobRow>(
    `SELECT id,tenant_id,tenant_key,status,purge_state,config,cursor_json,steps_json,result FROM admin_jobs WHERE job_type='log_iceberg_retention' AND id=?`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  if (!row) throw new Error('log_iceberg_retention_job_missing');
  const cfg = parseLogIcebergRetentionJobConfig(row.config);
  if (
    !cfg ||
    typeof row.tenant_key !== 'string' ||
    (row.status !== 'pending' && row.status !== 'sweeping' && row.status !== 'completed') ||
    (row.purge_state !== 'none' &&
      row.purge_state !== 'requested' &&
      row.purge_state !== 'completed')
  )
    throw new Error('log_iceberg_retention_identity_changed');
  return {
    id: row.id,
    table_uuid: cfg.table_uuid,
    storage_generation: cfg.storage_generation,
    tenant_id: row.tenant_id,
    tenant_key: row.tenant_key,
    source_dataset: cfg.source_dataset,
    cutoff: cfg.cutoff,
    purge_state: row.purge_state,
    state: row.status,
    snapshot_id: cfg.snapshot_id,
    scan_cursor_json: row.cursor_json,
    mutation_receipt_json: row.result,
    mutation_history_json: row.steps_json ?? '[]',
  };
}
async function save(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  id: string,
  value: Receipt
): Promise<void> {
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > 512 * 1024)
    throw new Error('log_iceberg_retention_receipt_budget');
  await admin.execute(
    `UPDATE admin_jobs SET status='sweeping',result=?,updated_at=${lease.dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
    [text, id, ...lease.params]
  );
  await lease.assert();
}
async function localExpired(
  admin: DatabaseAdapter,
  lease: LogIcebergTableLease,
  job: Job
): Promise<number> {
  const rows = await admin.query<{
    id: string;
    payload_hmac: string | null;
    expires_at: number | null;
    batch_id: string | null;
  }>(
    `SELECT id,payload_hmac,expires_at,batch_id FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? AND source_dataset=? AND (?=1 OR (expires_at IS NOT NULL AND expires_at<=?)) AND (batch_id IS NULL OR NOT EXISTS(SELECT 1 FROM log_object_catalog b WHERE b.object_kind='iceberg_batch' AND b.id=log_iceberg_records.batch_id AND b.status IN('committed','verified'))) ORDER BY id LIMIT 32`,
    [job.tenant_id, job.source_dataset, purging(job) ? 1 : 0, job.cutoff],
    { consistencyClass: 'primary_required' }
  );
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  const batches = [...new Set(rows.flatMap((r) => (r.batch_id ? [r.batch_id] : [])))];
  const cancelErrorCode = 'log_iceberg_retention_' + job.id;
  const statements: PreparedStatement[] = rows.map((r) => ({
    sql: `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,expires_at,payload_hmac,created_at) SELECT ?,'event_receipt',?,?,?,'erased',${lease.dbNow},?,?,${lease.dbNow} WHERE ${lease.predicate} ON CONFLICT(id) DO UPDATE SET state=CASE WHEN log_iceberg_records.record_kind='event_receipt' AND log_iceberg_records.tenant_id=excluded.tenant_id AND log_iceberg_records.source_dataset=excluded.source_dataset AND log_iceberg_records.payload_hmac=excluded.payload_hmac AND (log_iceberg_records.expires_at=excluded.expires_at OR (log_iceberg_records.expires_at IS NULL AND excluded.expires_at IS NULL)) THEN 'erased' ELSE NULL END`,
    params: [
      logIcebergEventReceiptId(r.id),
      job.tenant_id,
      job.source_dataset,
      r.id,
      r.expires_at,
      r.payload_hmac,
      ...lease.params,
    ],
  }));
  if (batches.length > 0) {
    const batchPlaceholders = batches.map(() => '?').join(',');
    statements.push(
      {
        sql: `UPDATE log_object_catalog SET status='done',last_error_code=?,updated_at=${lease.dbNow} WHERE object_kind='iceberg_batch' AND status='selected' AND id IN(${batchPlaceholders}) AND tenant_id=? AND source_dataset=? AND ${lease.predicate}`,
        params: [cancelErrorCode, ...batches, job.tenant_id, job.source_dataset, ...lease.params],
      },
      {
        sql: `UPDATE log_iceberg_records SET batch_id=NULL WHERE record_kind='record' AND batch_id IN(${batchPlaceholders}) AND tenant_id=? AND source_dataset=? AND EXISTS(SELECT 1 FROM log_object_catalog b WHERE b.object_kind='iceberg_batch' AND b.id=log_iceberg_records.batch_id AND b.status='done' AND b.last_error_code=?) AND ${lease.predicate}`,
        params: [...batches, job.tenant_id, job.source_dataset, cancelErrorCode, ...lease.params],
      }
    );
  }
  statements.push({
    sql: `DELETE FROM log_iceberg_records WHERE record_kind='record' AND id IN(${ids.map(() => '?').join(',')}) AND tenant_id=? AND source_dataset=? AND (?=1 OR (expires_at IS NOT NULL AND expires_at<=?)) AND (batch_id IS NULL OR NOT EXISTS(SELECT 1 FROM log_object_catalog b WHERE b.object_kind='iceberg_batch' AND b.id=log_iceberg_records.batch_id AND b.status IN('committed','verified'))) AND ${lease.predicate}`,
    params: [
      ...ids,
      job.tenant_id,
      job.source_dataset,
      purging(job) ? 1 : 0,
      job.cutoff,
      ...lease.params,
    ],
  });
  await admin.batch(statements);
  await lease.assert();
  return rows.length;
}
/** One tenant/dataset at its original TTL. DB-only age never authorizes this
 * deletion: cutoff is compared only with the immutable total-retention expiry. */
export async function retainLogIcebergScopePage(
  config: LogIcebergConfig,
  ports: LogIcebergPhysicalErasurePorts,
  input: Scope,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ complete: boolean; processed: number }> {
  if (
    !input.tenantId ||
    input.tenantId.length > 256 ||
    !input.tenantKey ||
    input.tenantKey.length > 256 ||
    input.sourceDataset.length > 256 ||
    !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$/.test(input.sourceDataset)
  )
    throw new Error('log_iceberg_retention_scope_invalid');
  assertLogIcebergRemoteConfig(config);
  const clock = options?.clock ?? Date.now;
  const hasBudget = () => options?.deadlineMs === undefined || clock() < options.deadlineMs;
  if (!hasBudget()) return { complete: false, processed: 0 };
  const dbNow = adapterDbNow(ports.admin);
  const lease = new LogIcebergTableLease(ports.admin, config.tableUuid, dbNow);
  if (!(await lease.acquire())) return { complete: false, processed: 0 };
  let processed = 0;
  try {
    const id = await logIcebergRetentionScopeId(config, input);
    const initialCutoff = await readDbClock(ports.admin);
    const scopeKey = encodeLogIcebergRetentionScopeKey({
      tableUuid: config.tableUuid,
      storageGeneration: config.generation,
      tenantKey: input.tenantKey,
      sourceDataset: input.sourceDataset,
    });
    const initialConfig = encodeLogIcebergRetentionJobConfig({
      table_uuid: config.tableUuid,
      storage_generation: config.generation,
      source_dataset: input.sourceDataset,
      cutoff: initialCutoff,
      snapshot_id: null,
    });
    await ports.admin.execute(
      `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) SELECT ?,?,?,'log_iceberg_retention','pending',?,?,'[]','none',${dbNow},${dbNow} WHERE ${lease.predicate} ON CONFLICT(id) DO NOTHING`,
      [id, input.tenantId, input.tenantKey, scopeKey, initialConfig, ...lease.params]
    );
    let job = await load(ports.admin, id);
    if (
      job.table_uuid !== config.tableUuid ||
      job.storage_generation !== config.generation ||
      job.tenant_id !== input.tenantId ||
      job.tenant_key !== input.tenantKey ||
      job.source_dataset !== input.sourceDataset
    )
      throw new Error('log_iceberg_retention_identity_changed');
    await lease.assert();
    const capturing = await (ports.capturingTenantKeys
      ? ports.capturingTenantKeys()
      : listCapturingTenantBackupTenantKeys(ports.admin));
    if (capturing.has(input.tenantKey)) return { complete: false, processed };
    if (job.state === 'completed') {
      const nextCutoff =
        job.purge_state === 'requested' ? LOG_ICEBERG_PURGE_CUTOFF : await readDbClock(ports.admin);
      await ports.admin.execute(
        // A requested purge starts here, at a clean boundary: nothing of an earlier run is in flight.
        `UPDATE admin_jobs SET status='pending',config=?,cursor_json=NULL,result=NULL,steps_json='[]',updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
        [jobConfigJson(job, { cutoff: nextCutoff, snapshot_id: null }), id, ...lease.params]
      );
      job = await load(ports.admin, id);
    }
    processed = await localExpired(ports.admin, lease, job);
    if (processed === 32 || !hasBudget()) return { complete: false, processed };
    let table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    await lease.assert();
    let value = receipt(job.mutation_receipt_json);
    if (value?.deleteState && !value.logicalVerified) {
      if (!hasBudget()) return { complete: false, processed };
      let mutation = decodeSnapshotDeleteState(value.deleteState);
      const committed = await reconcileSnapshotRowDelete(ports.catalog, mutation);
      if (!committed) {
        table = await ports.catalog.loadTable();
        await validateLogIcebergTable(config, table);
        await lease.assert();
        if (String(table.metadata['current-snapshot-id'] ?? '') !== mutation.plan.snapshotId) {
          if (
            table.metadata.snapshots?.some(
              (s) => String(s['snapshot-id']) === mutation.snapshotId
            ) ||
            Object.values(table.metadata.refs ?? {}).some(
              (r) => String(r['snapshot-id']) === mutation.snapshotId
            )
          )
            throw new IcebergCommitUnknownError('log_iceberg_retention_commit_unknown');
          assertIcebergSnapshotLineage(table.metadata, {
            tableUuid: config.tableUuid,
            snapshotId: mutation.plan.snapshotId ?? '',
            sequenceNumber: mutation.plan.sequenceNumber,
          });
          const previous = history(job);
          const next = [...previous, value.deleteState];
          if (
            next.length <= 8 &&
            new TextEncoder().encode(JSON.stringify(next)).length <= 256 * 1024
          ) {
            await ports.admin.execute(
              `UPDATE admin_jobs SET steps_json=?,result=NULL,cursor_json=NULL,config=?,updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
              [JSON.stringify(next), jobConfigJson(job, { snapshot_id: null }), id, ...lease.params]
            );
            await lease.assert();
            return { complete: false, processed };
          }
          const proof = await runLogIcebergPhysicalRetentionStep(
            config,
            ports,
            {
              config,
              leaseToken: lease.token,
              retentionId: id,
              tenantKey: input.tenantKey,
              sourceDataset: input.sourceDataset,
              cutoff: job.cutoff,
              deleteIntent: mutation,
              logicalVerified: false,
              retiredDeleteIntents: previous.map(decodeSnapshotDeleteState),
              receiptJson: value.gcReceiptJson,
            },
            () => lease.assert()
          );
          if (proof.retiredOperationIds?.length) {
            const removed = new Set(proof.retiredOperationIds);
            await ports.admin.execute(
              `UPDATE admin_jobs SET steps_json=? WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
              [
                JSON.stringify(
                  previous.filter((s) => !removed.has(decodeSnapshotDeleteState(s).operationId))
                ),
                id,
                ...lease.params,
              ]
            );
          }
          value.gcReceiptJson = proof.proofJson;
          await save(ports.admin, lease, id, value);
          return { complete: false, processed };
        }
        if (!('update' in mutation)) {
          mutation = await prepareSnapshotRowDelete({
            table,
            store: ports.store(table),
            intent: mutation,
          });
          value.deleteState = encodeSnapshotDeleteState(mutation);
          await save(ports.admin, lease, id, value);
          if (!hasBudget()) return { complete: false, processed };
        }
        table = await commitSnapshotRowDelete(
          ports.catalog,
          mutation as SnapshotDeleteMutation,
          () => lease.assert()
        );
      } else table = committed;
      value.logicalVerified = true;
      const verified = JSON.stringify(value);
      if (new TextEncoder().encode(verified).length > 512 * 1024)
        throw new Error('log_iceberg_retention_receipt_budget');
      await ports.admin.batch([
        ...(await prepareLogIcebergStreamObservations(lease, input, mutation.plan.deletes)),
        {
          sql: `UPDATE admin_jobs SET status='sweeping',result=?,updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
          params: [verified, id, ...lease.params],
        },
      ]);
      await lease.assert();
      processed += mutation.plan.deletes.length;
      if (!hasBudget()) return { complete: false, processed };
    }
    if (value?.deleteState && value.logicalVerified) {
      const accepted = decodeSnapshotDeleteState(value.deleteState);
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
    if (!value) {
      if (!hasBudget()) return { complete: false, processed };
      let cursor = job.scan_cursor_json
        ? (JSON.parse(job.scan_cursor_json) as SnapshotScanCursor)
        : undefined;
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
          nowMs: job.cutoff,
          ...(purging(job) ? { matchAll: true } : {}),
          pageSize: 32,
          cursor,
        },
        'expired'
      );
      if (page.deletes.length) {
        if (page.snapshotId !== String(table.metadata['current-snapshot-id'])) {
          await ports.admin.execute(
            `UPDATE admin_jobs SET cursor_json=NULL,config=? WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
            [jobConfigJson(job, { snapshot_id: null }), id, ...lease.params]
          );
          return { complete: false, processed };
        }
        const operationId = await logIcebergDigest(
          JSON.stringify([id, job.cutoff, page.snapshotId, page.deletes])
        );
        value = {
          version: 1,
          logicalVerified: false,
          deleteState: encodeSnapshotDeleteState(
            await createSnapshotDeleteIntent(page, operationId)
          ),
        };
        await save(ports.admin, lease, id, value);
        return { complete: false, processed };
      }
      if (!page.complete) {
        await ports.admin.execute(
          `UPDATE admin_jobs SET status='sweeping',config=?,cursor_json=?,updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
          [
            jobConfigJson(job, { snapshot_id: page.snapshotId ?? null }),
            JSON.stringify(page.nextCursor),
            id,
            ...lease.params,
          ]
        );
        await lease.assert();
        return { complete: false, processed };
      }
      value = { version: 1, logicalVerified: true };
      await save(ports.admin, lease, id, value);
    }
    if (!hasBudget()) return { complete: false, processed };
    const previous = history(await load(ports.admin, id));
    const proof = await runLogIcebergPhysicalRetentionStep(
      config,
      ports,
      {
        config,
        leaseToken: lease.token,
        retentionId: id,
        tenantKey: input.tenantKey,
        sourceDataset: input.sourceDataset,
        cutoff: job.cutoff,
        deleteIntent: value.deleteState ? decodeSnapshotDeleteState(value.deleteState) : null,
        logicalVerified: value.logicalVerified,
        retiredDeleteIntents: previous.map(decodeSnapshotDeleteState),
        receiptJson: value.gcReceiptJson,
      },
      () => lease.assert()
    );
    if (proof.needsLogicalRescan) {
      await ports.admin.execute(
        `UPDATE admin_jobs SET status='pending',config=?,cursor_json=NULL,result=NULL WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
        [jobConfigJson(job, { snapshot_id: null }), id, ...lease.params]
      );
      await lease.assert();
      return { complete: false, processed };
    }
    const removed = new Set(proof.retiredOperationIds ?? []);
    const retained = previous.filter((s) => !removed.has(decodeSnapshotDeleteState(s).operationId));
    await ports.admin.execute(
      `UPDATE admin_jobs SET steps_json=? WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
      [JSON.stringify(retained), id, ...lease.params]
    );
    value.gcReceiptJson = proof.proofJson;
    await save(ports.admin, lease, id, value);
    if (!proof.complete || retained.length) return { complete: false, processed };
    if (value.deleteState) {
      await ports.admin.execute(
        `UPDATE admin_jobs SET result=NULL,cursor_json=NULL,config=? WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
        [jobConfigJson(job, { snapshot_id: null }), id, ...lease.params]
      );
      return { complete: false, processed };
    }
    table = await ports.catalog.loadTable();
    await validateLogIcebergTable(config, table);
    await lease.assert();
    const completedSnapshotId = String(table.metadata['current-snapshot-id'] ?? '');
    await ports.admin.execute(
      `UPDATE admin_jobs SET status='completed',purge_state=CASE WHEN ?=1 AND purge_state='requested' THEN 'completed' ELSE purge_state END,config=?,cursor_json=NULL,updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
      [
        job.cutoff === LOG_ICEBERG_PURGE_CUTOFF ? 1 : 0,
        jobConfigJson(job, { snapshot_id: completedSnapshotId }),
        id,
        ...lease.params,
      ]
    );
    await lease.assert();
    return { complete: true, processed };
  } finally {
    await lease.release();
  }
}
async function jobProgress(admin: DatabaseAdapter, id: string): Promise<string> {
  const row = await admin.queryOne(
    `SELECT status,config,cursor_json,result,steps_json FROM admin_jobs WHERE job_type='log_iceberg_retention' AND id=?`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  return JSON.stringify(row);
}
export async function runLogIcebergRetention(
  env: LogIcebergCatalogEnv,
  input: { tenantId: string; sourceDataset: string },
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ complete: boolean; processed: number; progressed: boolean }> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  assertLogIcebergRemoteConfig(config);
  if (!env.DB_ADMIN) throw new Error('log_iceberg_retention_admin_unavailable');
  const clock = options?.clock ?? Date.now;
  if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) {
    return { complete: false, processed: 0, progressed: false };
  }
  const tenantKey = await createLogIcebergWritePort(env, config).resolveTenantKey(input.tenantId);
  const ports = createLogIcebergPhysicalRemovalPorts(env, config);
  ports.admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-retention');
  return runTenantBackupCoveredEffect(
    { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
    logIcebergMutationScope(env, input.tenantId),
    async () => {
      if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) {
        return { complete: false, processed: 0, progressed: false };
      }
      const id = await logIcebergRetentionScopeId(config, { ...input, tenantKey });
      const before = await jobProgress(ports.admin, id);
      const result = await retainLogIcebergScopePage(
        config,
        ports,
        { ...input, tenantKey },
        options
      );
      return {
        ...result,
        progressed: result.processed > 0 || before !== (await jobProgress(ports.admin, id)),
      };
    }
  );
}

/** Inventory committed paths before expiring snapshots. This makes provider
 * compaction sources collectible without guessing ownership from their age. */
export async function maintainLogIcebergMetadataPage(
  config: LogIcebergConfig,
  ports: LogIcebergPhysicalErasurePorts,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{
  complete: boolean;
  metadataSweepReclaimed?: number;
  metadataSweepHasMore?: boolean;
}> {
  assertLogIcebergRemoteConfig(config);
  const clock = options?.clock ?? Date.now;
  const hasBudget = () => options?.deadlineMs === undefined || clock() < options.deadlineMs;
  if (!hasBudget()) return { complete: false };
  const dbNow = adapterDbNow(ports.admin);
  const lease = new LogIcebergTableLease(ports.admin, config.tableUuid, dbNow);
  if (!(await lease.acquire())) return { complete: false };
  try {
    const id = await logIcebergDigest(
      JSON.stringify(['snapshot-maintenance', config.tableUuid, config.generation])
    );
    const initialCutoff = await readDbClock(ports.admin);
    const scopeKey = encodeLogIcebergRetentionScopeKey({
      tableUuid: config.tableUuid,
      storageGeneration: config.generation,
      tenantKey: '__environment__',
      sourceDataset: 'system.snapshot_gc',
    });
    const initialConfig = encodeLogIcebergRetentionJobConfig({
      table_uuid: config.tableUuid,
      storage_generation: config.generation,
      source_dataset: 'system.snapshot_gc',
      cutoff: initialCutoff,
      snapshot_id: null,
    });
    await ports.admin.execute(
      `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) SELECT ?,'__environment__','__environment__','log_iceberg_retention','pending',?,?,'[]','none',${dbNow},${dbNow} WHERE ${lease.predicate} ON CONFLICT(id) DO NOTHING`,
      [id, scopeKey, initialConfig, ...lease.params]
    );
    let job = await load(ports.admin, id);
    if (
      job.table_uuid !== config.tableUuid ||
      job.storage_generation !== config.generation ||
      job.tenant_id !== '__environment__' ||
      job.tenant_key !== '__environment__' ||
      job.source_dataset !== 'system.snapshot_gc'
    )
      throw new Error('log_iceberg_metadata_identity_changed');
    if (job.state === 'completed') {
      const nextCutoff = await readDbClock(ports.admin);
      await ports.admin.execute(
        `UPDATE admin_jobs SET status='pending',config=?,result=NULL,updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
        [jobConfigJson(job, { cutoff: nextCutoff, snapshot_id: null }), id, ...lease.params]
      );
      job = await load(ports.admin, id);
    }
    if (!hasBudget()) return { complete: false };
    const value = receipt(job.mutation_receipt_json) ?? {
      version: 1 as const,
      logicalVerified: true,
    };
    const proof = await runLogIcebergPhysicalMetadataStep(
      config,
      ports,
      {
        leaseToken: lease.token,
        retentionId: id,
        cutoff: job.cutoff,
        receiptJson: value.gcReceiptJson,
      },
      () => lease.assert()
    );
    value.gcReceiptJson = proof.proofJson;
    await save(ports.admin, lease, id, value);
    if (proof.complete) {
      await ports.admin.execute(
        `UPDATE admin_jobs SET status='completed',updated_at=${dbNow} WHERE job_type='log_iceberg_retention' AND id=? AND ${lease.predicate}`,
        [id, ...lease.params]
      );
      await lease.assert();
    }
    if (ports.catalog.sweepPendingMetadata) {
      if (!hasBudget()) {
        return {
          complete: false,
          metadataSweepReclaimed: 0,
          metadataSweepHasMore: true,
        };
      }
      await lease.assert();
      const gc = await ports.catalog.sweepPendingMetadata(
        options?.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : undefined
      );
      return {
        complete: proof.complete && (!gc.hasMore || gc.reclaimed === 0),
        metadataSweepReclaimed: gc.reclaimed,
        metadataSweepHasMore: gc.hasMore,
      };
    }
    return { complete: proof.complete };
  } finally {
    await lease.release();
  }
}
export async function runLogIcebergSnapshotMaintenance(
  env: LogIcebergCatalogEnv,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ complete: boolean; progressed: boolean }> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  assertLogIcebergRemoteConfig(config);
  const clock = options?.clock ?? Date.now;
  if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) {
    return { complete: false, progressed: false };
  }
  return runTenantBackupCoveredEffect(
    { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
    { environment: true },
    async () => {
      if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) {
        return { complete: false, progressed: false };
      }
      const ports = createLogIcebergPhysicalRemovalPorts(env, config);
      const id = await logIcebergDigest(
        JSON.stringify(['snapshot-maintenance', config.tableUuid, config.generation])
      );
      const before = await jobProgress(ports.admin, id);
      const result = await maintainLogIcebergMetadataPage(config, ports, options);
      const metadataProgressed = before !== (await jobProgress(ports.admin, id));
      return {
        complete: result.complete,
        progressed: metadataProgressed || (result.metadataSweepReclaimed ?? 0) > 0,
      };
    }
  );
}
