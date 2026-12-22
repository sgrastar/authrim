import {
  ScheduledIcebergWriter,
  IcebergLifecycle,
  verifySnapshotBatch,
  assertIcebergSnapshotLineage,
  type IcebergBatchCheckpoint,
  type IcebergBatchJournal,
  type IcebergCatalogPort,
  type IcebergLoadedTable,
  type IcebergObjectStore,
} from '@authrim/ar-lib-logging/iceberg';
import { ensureDatabaseAdapter } from '../db';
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
import {
  SqlLogIcebergRecordStore,
  logIcebergEventReceiptId,
  logIcebergPublicationVisibleSql,
  logIcebergRecordId,
  type LogIcebergStagedHead,
} from './log-iceberg-store';
import { LOG_ICEBERG_DB_NOW, LogIcebergTableLease, logIcebergDbNow } from './log-iceberg-lease';
import { prepareLogIcebergRetentionScope } from './log-iceberg-retention-scope';
import { runTenantBackupCoveredEffect } from './tenant-portability/covered-mutation';
import type { PreparedStatement } from '../db/adapter';

interface SelectedRecord {
  id: string;
  payload_hmac: string;
  envelope_digest: string;
}
interface ExportBatch {
  id: string;
  storage_generation: string;
  tenant_id: string;
  tenant_key: string;
  source_dataset: string;
  record_ids_json: string;
  checkpoint_json: string | null;
  receipt_json: string | null;
  metadata_json: string;
  state: 'selected' | 'committed' | 'verified' | 'done';
}
interface RawExportBatchRow {
  id: string;
  storage_generation: string | null;
  tenant_id: string | null;
  tenant_key: string;
  source_dataset: string | null;
  status: string;
  metadata_json: string;
}
export interface IcebergExportBatchMetadata {
  record_ids_json: string;
  checkpoint_json: string | null;
  receipt_json: string | null;
}
export function encodeIcebergExportBatchMetadata(input: IcebergExportBatchMetadata): string {
  return JSON.stringify({
    record_ids_json: input.record_ids_json,
    checkpoint_json: input.checkpoint_json,
    receipt_json: input.receipt_json,
  });
}
export function parseIcebergExportBatchMetadata(
  raw: string | null | undefined
): IcebergExportBatchMetadata | null {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (
    typeof v.record_ids_json !== 'string' ||
    (v.checkpoint_json !== undefined &&
      v.checkpoint_json !== null &&
      typeof v.checkpoint_json !== 'string') ||
    (v.receipt_json !== undefined && v.receipt_json !== null && typeof v.receipt_json !== 'string')
  )
    return null;
  return {
    record_ids_json: v.record_ids_json,
    checkpoint_json: typeof v.checkpoint_json === 'string' ? v.checkpoint_json : null,
    receipt_json: typeof v.receipt_json === 'string' ? v.receipt_json : null,
  };
}
function decodeExportBatch(raw: RawExportBatchRow | null): ExportBatch | null {
  if (!raw) return null;
  const meta = parseIcebergExportBatchMetadata(raw.metadata_json);
  if (
    !meta ||
    typeof raw.storage_generation !== 'string' ||
    typeof raw.tenant_id !== 'string' ||
    typeof raw.source_dataset !== 'string' ||
    (raw.status !== 'selected' &&
      raw.status !== 'committed' &&
      raw.status !== 'verified' &&
      raw.status !== 'done')
  )
    throw new Error('log_iceberg_batch_selection_invalid');
  return {
    id: raw.id,
    storage_generation: raw.storage_generation,
    tenant_id: raw.tenant_id,
    tenant_key: raw.tenant_key,
    source_dataset: raw.source_dataset,
    record_ids_json: meta.record_ids_json,
    checkpoint_json: meta.checkpoint_json,
    receipt_json: meta.receipt_json,
    metadata_json: raw.metadata_json,
    state: raw.status,
  };
}
const BATCH_COLUMNS =
  'id,storage_generation,tenant_id,tenant_key,source_dataset,status,metadata_json';
const HEAD_COLUMNS =
  'id,publication_id,tenant_id,tenant_key,source_dataset,event_id,storage_generation,event_at,ingested_at,expires_at,payload_hmac,envelope_digest,header_json,body_bytes,part_count,batch_id';

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

export interface LogIcebergExportPorts {
  admin: DatabaseAdapter;
  catalog: IcebergCatalogPort;
  store: (table: Awaited<ReturnType<IcebergCatalogPort['loadTable']>>) => IcebergObjectStore;
}
function selections(batch: Pick<ExportBatch, 'record_ids_json'>): SelectedRecord[] {
  const value: unknown = JSON.parse(batch.record_ids_json);
  if (!Array.isArray(value) || value.length < 1 || value.length > 100)
    throw new Error('log_iceberg_batch_selection_invalid');
  const selected: SelectedRecord[] = [];
  for (const item of value as unknown[]) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('id' in item) ||
      typeof item.id !== 'string' ||
      !('payload_hmac' in item) ||
      typeof item.payload_hmac !== 'string' ||
      !('envelope_digest' in item) ||
      typeof item.envelope_digest !== 'string' ||
      ![item.id, item.payload_hmac, item.envelope_digest].every((v) => /^[a-f0-9]{64}$/.test(v))
    )
      throw new Error('log_iceberg_batch_selection_invalid');
    selected.push({
      id: item.id,
      payload_hmac: item.payload_hmac,
      envelope_digest: item.envelope_digest,
    });
  }
  if (new Set(selected.map((item) => item.id)).size !== selected.length)
    throw new Error('log_iceberg_batch_selection_invalid');
  return selected;
}
function errorCode(error: unknown): string {
  return error instanceof Error && /^[a-z][a-z0-9_]{0,95}$/.test(error.message)
    ? error.message
    : 'log_iceberg_export_failed';
}

/** One bounded batch per invocation; an uncertain tenant backs off while other
 * scopes can progress. All journal/source writes check the database lease clock. */
export async function exportLogIcebergBatch(
  config: LogIcebergConfig,
  ports: LogIcebergExportPorts,
  probe?: { eventId: string; tenantKey: string },
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ leased: boolean; moved: number; batchId?: string }> {
  assertLogIcebergRemoteConfig(config);
  if (
    probe &&
    (!/^log_archive_probe_v1:[a-f0-9-]{36}:[1-9][0-9]{0,8}$/.test(probe.eventId) ||
      !probe.tenantKey)
  )
    throw new Error('log_iceberg_probe_scope_invalid');
  if (config.mode !== 'scheduled' || config.dbRetentionDays === null)
    throw new Error('log_iceberg_scheduled_mode_required');
  const clock = options?.clock ?? Date.now;
  const hasBudget = () => options?.deadlineMs === undefined || clock() < options.deadlineMs;
  if (!hasBudget()) return { leased: false, moved: 0 };
  const dbNow =
    typeof (ports.admin as Partial<DatabaseAdapter>).getType === 'function'
      ? logIcebergDbNow(ports.admin)
      : LOG_ICEBERG_DB_NOW;
  const lease = new LogIcebergTableLease(ports.admin, config.tableUuid, dbNow);
  if (!(await lease.acquire())) return { leased: false, moved: 0 };
  let batch: ExportBatch | null = null;
  try {
    const rawOpen = await ports.admin.queryOne<RawExportBatchRow>(
      `SELECT ${BATCH_COLUMNS} FROM log_object_catalog WHERE object_kind='iceberg_batch' AND storage_generation=? AND status<>'done' AND next_attempt_at<=${dbNow}${probe ? " AND tenant_id='platform' AND tenant_key=? AND source_dataset='runtime.admin_job_events'" : ''} ORDER BY updated_at,id LIMIT 1`,
      [config.generation, ...(probe ? [probe.tenantKey] : [])],
      { consistencyClass: 'primary_required' }
    );
    const decodedOpen = decodeExportBatch(rawOpen);
    if (decodedOpen && probe) {
      const probeRecordId = await logIcebergRecordId({
        tenant_key: probe.tenantKey,
        source_dataset: 'runtime.admin_job_events',
        event_id: probe.eventId,
      });
      const openSelections = selections(decodedOpen);
      batch =
        openSelections.length === 1 && openSelections[0]?.id === probeRecordId ? decodedOpen : null;
    } else {
      batch = decodedOpen;
    }
    if (!batch) {
      const first = await ports.admin.queryOne<LogIcebergStagedHead>(
        `SELECT ${HEAD_COLUMNS} FROM log_iceberg_records r WHERE r.record_kind='record' AND r.storage_generation=? AND ${logIcebergPublicationVisibleSql('r')} AND r.batch_id IS NULL AND ${probe ? "r.tenant_id='platform' AND r.tenant_key=? AND r.source_dataset='runtime.admin_job_events' AND r.event_id=?" : `r.ingested_at<=${dbNow}-?`} AND NOT EXISTS(SELECT 1 FROM log_object_catalog b WHERE b.object_kind='iceberg_batch' AND b.storage_generation=r.storage_generation AND b.tenant_key=r.tenant_key AND b.source_dataset=r.source_dataset AND b.status<>'done') ORDER BY r.ingested_at,r.id LIMIT 1`,
        [
          config.generation,
          ...(probe ? [probe.tenantKey, probe.eventId] : [config.dbRetentionDays * 86400000]),
        ],
        { consistencyClass: 'primary_required' }
      );
      if (!first) return { leased: true, moved: 0 };
      const candidates = probe
        ? [first]
        : await ports.admin.query<LogIcebergStagedHead>(
            `SELECT ${HEAD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND storage_generation=? AND ${logIcebergPublicationVisibleSql()} AND tenant_id=? AND tenant_key=? AND source_dataset=? AND batch_id IS NULL AND ingested_at<=${dbNow}-? ORDER BY ingested_at,id LIMIT 100`,
            [
              config.generation,
              first.tenant_id,
              first.tenant_key,
              first.source_dataset,
              config.dbRetentionDays * 86400000,
            ],
            { consistencyClass: 'primary_required' }
          );
      let bytes = 0;
      const heads: LogIcebergStagedHead[] = [];
      for (const head of candidates) {
        if (
          !Number.isSafeInteger(head.body_bytes) ||
          head.body_bytes < 1 ||
          head.body_bytes > 4194304
        )
          throw new Error('log_iceberg_staging_invalid');
        if (
          bytes + head.body_bytes + new TextEncoder().encode(head.header_json).byteLength + 1000 >
          4 * 1024 * 1024
        )
          break;
        bytes += head.body_bytes + new TextEncoder().encode(head.header_json).byteLength + 1000;
        heads.push(head);
      }
      if (!heads.length) throw new Error('log_iceberg_export_row_too_large');
      if (!hasBudget()) return { leased: true, moved: 0 };
      const id = crypto.randomUUID();
      const selected = JSON.stringify(
        heads.map(({ id, payload_hmac, envelope_digest }) => ({
          id,
          payload_hmac,
          envelope_digest,
        }))
      );
      const initialMetadataJson = encodeIcebergExportBatchMetadata({
        record_ids_json: selected,
        checkpoint_json: null,
        receipt_json: null,
      });
      const headChunks = chunkArray(heads, 20);
      const claimStatements: PreparedStatement[] = [
        {
          sql: `INSERT INTO log_object_catalog(id,object_kind,storage_generation,tenant_id,tenant_key,source_dataset,status,metadata_json,created_at,updated_at) SELECT ?,'iceberg_batch',?,?,?,?,'selected',?,${dbNow},${dbNow} WHERE ${lease.predicate}`,
          params: [
            id,
            config.generation,
            first.tenant_id,
            first.tenant_key,
            first.source_dataset,
            initialMetadataJson,
            ...lease.params,
          ],
        },
        ...headChunks.map((chunk) => ({
          sql: `UPDATE log_iceberg_records SET batch_id=? WHERE record_kind='record' AND batch_id IS NULL AND storage_generation=? AND tenant_id=? AND tenant_key=? AND source_dataset=? AND (${chunk.map(() => '(id=? AND payload_hmac=? AND envelope_digest=?)').join(' OR ')}) AND EXISTS(SELECT 1 FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?) AND ${lease.predicate}`,
          params: [
            id,
            config.generation,
            first.tenant_id,
            first.tenant_key,
            first.source_dataset,
            ...chunk.flatMap((h) => [h.id, h.payload_hmac, h.envelope_digest]),
            id,
            ...lease.params,
          ],
        })),
        {
          sql: `UPDATE log_object_catalog SET status=CASE WHEN (SELECT COUNT(*) FROM log_iceberg_records WHERE record_kind='record' AND batch_id=?)=? THEN status ELSE NULL END WHERE object_kind='iceberg_batch' AND id=?`,
          params: [id, heads.length, id],
        },
      ];
      const claim = await ports.admin.batch(claimStatements);
      const claimedRows = claim
        .slice(1, 1 + headChunks.length)
        .reduce((sum, res) => sum + (res?.rowsAffected ?? 0), 0);
      if (claim[0]?.rowsAffected !== 1 || claimedRows !== heads.length)
        throw new Error('log_iceberg_selection_changed');
      batch = decodeExportBatch(
        await ports.admin.queryOne<RawExportBatchRow>(
          `SELECT ${BATCH_COLUMNS} FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?`,
          [id],
          { consistencyClass: 'primary_required' }
        )
      );
    }
    if (!batch) throw new Error('log_iceberg_batch_missing');
    const currentBatch = batch;
    const selected = selections(currentBatch);
    const heads = await ports.admin.query<LogIcebergStagedHead>(
      `SELECT ${HEAD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND batch_id=? AND ${logIcebergPublicationVisibleSql()} ORDER BY ingested_at,id`,
      [currentBatch.id],
      { consistencyClass: 'primary_required' }
    );
    if (
      heads.length !== selected.length ||
      heads.some(
        (head) =>
          !selected.some(
            (item) =>
              item.id === head.id &&
              item.payload_hmac === head.payload_hmac &&
              item.envelope_digest === head.envelope_digest
          ) ||
          head.tenant_id !== currentBatch.tenant_id ||
          head.tenant_key !== currentBatch.tenant_key ||
          head.source_dataset !== currentBatch.source_dataset ||
          head.storage_generation !== config.generation
      )
    )
      throw new Error('log_iceberg_source_changed');
    const records = await new SqlLogIcebergRecordStore(ports.admin).read(heads);
    if (records.length !== heads.length) throw new Error('log_iceberg_source_changed');
    const rawAnchors = await ports.admin.query<{
      table_uuid: string;
      snapshot_id: string | null;
      minimum_sequence_number: number;
    }>(
      `SELECT scope_id AS table_uuid,correlation_id AS snapshot_id,epoch_or_version AS minimum_sequence_number FROM admin_coordination_state WHERE scope_id=? AND namespace='iceberg_watermark'`,
      [config.tableUuid],
      { consistencyClass: 'primary_required' }
    );
    const previousAnchors = rawAnchors.flatMap((row) =>
      typeof row.snapshot_id === 'string'
        ? [
            {
              table_uuid: row.table_uuid,
              snapshot_id: row.snapshot_id,
              minimum_sequence_number: Number(row.minimum_sequence_number),
            },
          ]
        : []
    );
    const assertRequiredHistory = (metadata: IcebergLoadedTable['metadata']) => {
      for (const anchor of previousAnchors)
        assertIcebergSnapshotLineage(metadata, {
          tableUuid: anchor.table_uuid,
          snapshotId: anchor.snapshot_id,
          sequenceNumber: anchor.minimum_sequence_number,
        });
    };
    const catalog: IcebergCatalogPort = {
      async loadTable() {
        const table = await ports.catalog.loadTable();
        await validateLogIcebergTable(config, table);
        assertRequiredHistory(table.metadata);
        return table;
      },
      async commit(update) {
        await lease.assert();
        const table = await ports.catalog.commit(update);
        await validateLogIcebergTable(config, table);
        assertRequiredHistory(table.metadata);
        return table;
      },
    };
    const table = await catalog.loadTable();
    const store = ports.store(table);
    const journal: IcebergBatchJournal = {
      async assertFence(id, fence) {
        if (id !== currentBatch.id || fence !== lease.token)
          throw new Error('log_iceberg_stale_fence');
        await lease.assert();
      },
      async loadOrCreate(candidate, fence) {
        await this.assertFence(candidate.batchId, fence);
        const currentRow = await ports.admin.queryOne<{ metadata_json: string }>(
          `SELECT metadata_json FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?`,
          [currentBatch.id],
          { consistencyClass: 'primary_required' }
        );
        const currentMeta = parseIcebergExportBatchMetadata(currentRow?.metadata_json);
        if (!currentRow || !currentMeta) throw new Error('log_iceberg_checkpoint_missing');
        if (currentMeta.checkpoint_json === null) {
          const nextMetaJson = encodeIcebergExportBatchMetadata({
            record_ids_json: currentMeta.record_ids_json,
            checkpoint_json: JSON.stringify(candidate),
            receipt_json: currentMeta.receipt_json,
          });
          await ports.admin.execute(
            `UPDATE log_object_catalog SET metadata_json=?,updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id=? AND metadata_json=? AND ${lease.predicate}`,
            [nextMetaJson, currentBatch.id, currentRow.metadata_json, ...lease.params]
          );
        }
        await lease.assert();
        const saved = await ports.admin.queryOne<{ metadata_json: string }>(
          `SELECT metadata_json FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?`,
          [currentBatch.id],
          { consistencyClass: 'primary_required' }
        );
        const savedMeta = parseIcebergExportBatchMetadata(saved?.metadata_json);
        if (!savedMeta?.checkpoint_json) throw new Error('log_iceberg_checkpoint_missing');
        return JSON.parse(savedMeta.checkpoint_json) as IcebergBatchCheckpoint;
      },
      async markCommitted(receipt, fence) {
        await this.assertFence(receipt.batchId, fence);
        const currentRow = await ports.admin.queryOne<{ metadata_json: string }>(
          `SELECT metadata_json FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?`,
          [currentBatch.id],
          { consistencyClass: 'primary_required' }
        );
        const currentMeta = parseIcebergExportBatchMetadata(currentRow?.metadata_json);
        if (!currentRow || !currentMeta?.checkpoint_json)
          throw new Error('log_iceberg_stale_fence');
        const parsedCheckpoint = JSON.parse(currentMeta.checkpoint_json) as Record<string, unknown>;
        if (parsedCheckpoint.batchDigest !== receipt.batchDigest)
          throw new Error('log_iceberg_stale_fence');
        const nextCheckpointJson = JSON.stringify({
          ...parsedCheckpoint,
          state: 'committed',
          sequenceNumber: receipt.sequenceNumber,
        });
        const nextMetaJson = encodeIcebergExportBatchMetadata({
          record_ids_json: currentMeta.record_ids_json,
          checkpoint_json: nextCheckpointJson,
          receipt_json: JSON.stringify(receipt),
        });
        const result = await ports.admin.execute(
          `UPDATE log_object_catalog SET status='committed',metadata_json=?,updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id=? AND metadata_json=? AND ${lease.predicate}`,
          [nextMetaJson, currentBatch.id, currentRow.metadata_json, ...lease.params]
        );
        if (result.rowsAffected !== 1) throw new Error('log_iceberg_stale_fence');
      },
    };
    const receipt = await new ScheduledIcebergWriter({
      catalog,
      store,
      tableLocation: table.metadata.location,
      storageGeneration: config.generation,
      journal,
    }).appendBatch({ batchId: currentBatch.id, fence: lease.token, records });
    const fresh = await catalog.loadTable();
    await validateLogIcebergTable(config, fresh);
    assertRequiredHistory(fresh.metadata);
    // Read precisely the pinned committed batch through the same Parquet/delete reader.
    const verification = await verifySnapshotBatch({
      table: fresh,
      store,
      snapshotId: receipt.snapshotId,
      tenantKey: currentBatch.tenant_key,
      sourceDatasets: [currentBatch.source_dataset],
      expectedRecords: records,
      nowMs: Date.now(),
    });
    const batchAnchor = {
      tableUuid: config.tableUuid,
      snapshotId: receipt.snapshotId,
      sequenceNumber: verification.sequenceNumber,
    };
    assertIcebergSnapshotLineage(fresh.metadata, batchAnchor);
    // Keep this batch in current history through pin release as well. A rollback
    // after the DB commit must leave the tagged recovery copy intact.
    previousAnchors.push({
      table_uuid: batchAnchor.tableUuid,
      snapshot_id: batchAnchor.snapshotId,
      minimum_sequence_number: batchAnchor.sequenceNumber,
    });
    await journal.assertFence(receipt.batchId, lease.token);
    const receiptJson = JSON.stringify(receipt);
    const committedRow = await ports.admin.queryOne<{ metadata_json: string }>(
      `SELECT metadata_json FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=?`,
      [currentBatch.id],
      { consistencyClass: 'primary_required' }
    );
    const committedMeta = parseIcebergExportBatchMetadata(committedRow?.metadata_json);
    if (!committedRow || committedMeta?.receipt_json !== receiptJson)
      throw new Error('log_iceberg_stale_fence');
    const verifiedMetaJson = committedRow.metadata_json;
    const ready = await ports.admin.execute(
      `UPDATE log_object_catalog SET status='verified',updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id=? AND metadata_json=? AND ${lease.predicate}`,
      [currentBatch.id, verifiedMetaJson, ...lease.params]
    );
    if (ready.rowsAffected !== 1) throw new Error('log_iceberg_stale_fence');
    // A readable tagged snapshot is insufficient if current main has forked.
    // Recheck both the previous durable history and this new batch immediately
    // before atomically advancing the DB watermark and removing its source.
    const beforeDelete = await catalog.loadTable();
    await validateLogIcebergTable(config, beforeDelete);
    assertRequiredHistory(beforeDelete.metadata);
    assertIcebergSnapshotLineage(beforeDelete.metadata, batchAnchor);
    const proof = `EXISTS(SELECT 1 FROM log_object_catalog WHERE object_kind='iceberg_batch' AND id=? AND status='verified' AND metadata_json=?) AND ${lease.predicate} AND ${dbNow}<?`;
    const proofParams = [currentBatch.id, verifiedMetaJson, ...lease.params, receipt.pinExpiresAt];
    const selectedChunks = chunkArray(selected, 20);
    const checkCount = selectedChunks.length;
    const scopeStatements = probe
      ? []
      : await prepareLogIcebergRetentionScope(
          config,
          {
            tenantId: currentBatch.tenant_id,
            tenantKey: currentBatch.tenant_key,
            sourceDataset: currentBatch.source_dataset,
          },
          { where: proof, params: proofParams },
          dbNow
        );
    const deleteStatements: PreparedStatement[] = [
      ...selectedChunks.map((chunk) => ({
        sql: `UPDATE log_object_catalog SET status=CASE WHEN ${proof} AND (SELECT COUNT(*) FROM log_iceberg_records WHERE record_kind='record' AND batch_id=? AND (${chunk.map(() => '(id=? AND payload_hmac=? AND envelope_digest=?)').join(' OR ')}))=? THEN status ELSE NULL END WHERE object_kind='iceberg_batch' AND id=?`,
        params: [
          ...proofParams,
          currentBatch.id,
          ...chunk.flatMap((item) => [item.id, item.payload_hmac, item.envelope_digest]),
          chunk.length,
          currentBatch.id,
        ],
      })),
      {
        sql: `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,epoch_or_version,correlation_id,updated_at) SELECT ?,'iceberg_watermark',?,?,?,${dbNow} WHERE ${proof}
        ON CONFLICT(scope_id,namespace,state_key) DO UPDATE SET epoch_or_version=CASE WHEN excluded.epoch_or_version>=admin_coordination_state.epoch_or_version THEN excluded.epoch_or_version ELSE admin_coordination_state.epoch_or_version END,correlation_id=CASE WHEN excluded.epoch_or_version>=admin_coordination_state.epoch_or_version THEN excluded.correlation_id ELSE admin_coordination_state.correlation_id END,updated_at=excluded.updated_at`,
        params: [
          config.tableUuid,
          config.tableUuid,
          verification.sequenceNumber,
          receipt.snapshotId,
          ...proofParams,
        ],
      },
      ...scopeStatements,
      ...selectedChunks.map((chunk) => ({
        sql: `DELETE FROM log_iceberg_records WHERE record_kind='record' AND batch_id=? AND id IN(${chunk.map(() => '?').join(',')}) AND ${proof}`,
        params: [currentBatch.id, ...chunk.map((item) => item.id), ...proofParams],
      })),
      ...selectedChunks.map((chunk) => ({
        sql: `UPDATE log_iceberg_records SET state='published' WHERE record_kind='event_receipt' AND id IN(${chunk.map(() => '?').join(',')}) AND ${proof}`,
        params: [...chunk.map((item) => logIcebergEventReceiptId(item.id)), ...proofParams],
      })),
      {
        sql: `UPDATE log_object_catalog SET status='done',last_error_code=NULL,updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id=? AND ${proof}`,
        params: [currentBatch.id, ...proofParams],
      },
    ];
    const deleted = await ports.admin.batch(deleteStatements);
    const deleteOffset = checkCount + 1 + scopeStatements.length;
    const receiptOffset = deleteOffset + checkCount;
    const doneOffset = receiptOffset + checkCount;
    const deletedRows = deleted
      .slice(deleteOffset, receiptOffset)
      .reduce((sum, res) => sum + (res?.rowsAffected ?? 0), 0);
    const publishedReceipts = deleted
      .slice(receiptOffset, doneOffset)
      .reduce((sum, res) => sum + (res?.rowsAffected ?? 0), 0);
    if (
      deletedRows !== records.length ||
      publishedReceipts !== records.length ||
      deleted[doneOffset]?.rowsAffected !== 1
    )
      throw new Error('log_iceberg_source_delete_not_confirmed');
    await new IcebergLifecycle({
      catalog,
      store,
      tableLocation: table.metadata.location,
    }).releaseBatchPin(receipt, true);
    return { leased: true, moved: records.length, batchId: currentBatch.id };
  } catch (error) {
    if (batch)
      await ports.admin.execute(
        `UPDATE log_object_catalog SET attempt_count=attempt_count+1,last_error_code=?,next_attempt_at=${dbNow}+600000,updated_at=${dbNow} WHERE object_kind='iceberg_batch' AND id=? AND status<>'done' AND ${lease.predicate}`,
        [errorCode(error), batch.id, ...lease.params]
      );
    throw error;
  } finally {
    await lease.release();
  }
}

export async function runLogIcebergExport(
  env: LogIcebergCatalogEnv,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ leased: boolean; moved: number; batchId?: string }> {
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  if (config.mode === 'pipeline') return { leased: false, moved: 0 };
  if (!env.DB_ADMIN) throw new Error('log_iceberg_admin_database_unavailable');
  const clock = options?.clock ?? Date.now;
  if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) {
    return { leased: false, moved: 0 };
  }
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-export');
  return runTenantBackupCoveredEffect(
    { CONTROL: env.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
    { environment: true },
    () =>
      exportLogIcebergBatch(
        config,
        {
          admin,
          catalog: createLogIcebergCatalog(env, config, 'write'),
          store: (table) => createLogIcebergObjectStore(env, table),
        },
        undefined,
        options
      )
  );
}
