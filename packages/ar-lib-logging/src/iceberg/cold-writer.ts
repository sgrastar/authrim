import { writeParquet } from 'icebird/src/write/parquet.js';
import { writeDataManifest } from 'icebird/src/write/manifest.js';
import { groupByPartition } from 'icebird/src/write/partition.js';
import { buildPartitionSummaries } from 'icebird/src/write/snapshot.js';
import { computeColumnStats } from 'icebird/src/write/stats.js';
import { stageSnapshotForAppend, newSnapshotId } from 'icebird/src/write/stage.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import { assertLogArchiveRecord, type LogArchiveRecord } from './schema.js';
import { logArchiveTenantBucket, LOG_ARCHIVE_TENANT_BUCKET_COUNT } from './tenant-bucket.js';
import {
  LOG_ARCHIVE_PENDING_PIN_TTL_MS,
  boundedResolver,
  canonicalRow,
  digest,
  icebergBatchDigest,
  receiptInCurrentHistory,
  type IcebergBatchCheckpoint,
  type IcebergBatchJournal,
  type IcebergBatchReceipt,
  type IcebergWriterLimits,
} from './writer.js';
import {
  IcebergBatchCollisionError,
  IcebergBudgetError,
  IcebergCatalogConflictError,
  IcebergCommitUnknownError,
  type IcebergCatalogPort,
  type IcebergObjectStore,
  type IcebergTableMetadata,
} from './types.js';

const DAY_MS = 86_400_000;

/**
 * Larger than the scheduled writer's (a chunk is one bucket-day, many tenants) but bounded for Workers.
 * Measured on a real Worker (2026-12-03): a single chunk of ~15 MB input ran out of memory (HTTP 1102)
 * with ciphertext-heavy rows, while ~11 MB x 5 chunks ran clean with no growth. 8 MiB keeps about 2x margin.
 */
export const COLD_WRITER_LIMITS: IcebergWriterLimits = Object.freeze({
  maxRows: 10_000,
  maxInputBytes: 8 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  maxReadBytes: 16 * 1024 * 1024,
  maxWriteBytes: 16 * 1024 * 1024,
  maxObjects: 8,
  maxCommitAttempts: 3,
});

/** Stable identity of the physical cold shape (columns, partition spec, sort order). */
export async function logArchiveColdFingerprint(value: unknown): Promise<string> {
  const metadata = inspectLogArchiveColdTable(value);
  return digest(
    JSON.stringify({
      schemas: [...metadata.schemas]
        .sort((a, b) => a['schema-id'] - b['schema-id'])
        .map((schema) => ({
          id: schema['schema-id'],
          fields: schema.fields.map(({ id, name, type, required }) => ({
            id,
            name,
            type,
            required,
          })),
        })),
      defaultSpecId: metadata['default-spec-id'],
      specs: [...metadata['partition-specs']]
        .sort((a, b) => a['spec-id'] - b['spec-id'])
        .map((spec) => ({
          id: spec['spec-id'],
          fields: spec.fields.map((f) => [f['field-id'], f['source-id'], f.name, f.transform]),
        })),
      defaultSortOrderId: metadata['default-sort-order-id'],
      sortOrders: [...metadata['sort-orders']]
        .sort((a, b) => a['order-id'] - b['order-id'])
        .map((order) => ({
          id: order['order-id'],
          fields: order.fields.map((f) => [
            f['source-id'],
            f.transform,
            f.direction,
            f['null-order'],
          ]),
        })),
    })
  );
}

export interface ColdBatchInput {
  /** `^[A-Za-z0-9_-]{1,128}$`; the caller derives it deterministically so a retry is idempotent. */
  batchId: string;
  fence: string;
  /** One chunk of ONE tenant bucket and ONE UTC day. */
  bucket: number;
  /** UTC midnight of the day, in epoch milliseconds. */
  dayStartMs: number;
  records: readonly LogArchiveRecord[];
}

/**
 * Appends one chunk (a single `tenant_bucket` x UTC day, any number of tenants) to the cold table.
 * Append-only: late data of an already written day is simply another chunk. Idempotency,
 * recovery pins and fencing follow the scheduled writer; the journal is shared in shape (its
 * tenant/dataset slots carry the bucket and day).
 */
export class ColdIcebergWriter {
  private readonly limits: IcebergWriterLimits;
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      journal: IcebergBatchJournal;
      storageGeneration: string;
      tableLocation: string;
      limits?: Partial<IcebergWriterLimits>;
    }
  ) {
    this.limits = { ...COLD_WRITER_LIMITS, ...options.limits };
    for (const key of Object.keys(COLD_WRITER_LIMITS) as (keyof IcebergWriterLimits)[]) {
      if (
        !Number.isSafeInteger(this.limits[key]) ||
        this.limits[key] < 1 ||
        this.limits[key] > COLD_WRITER_LIMITS[key]
      )
        throw new Error('Invalid cold Iceberg writer limit');
    }
  }

  async appendChunk(raw: ColdBatchInput): Promise<IcebergBatchReceipt> {
    // Pin the scalar inputs before the first await: a caller mutating its object while we wait on
    // the catalog must not change a value we have already validated.
    const input = {
      batchId: raw.batchId,
      fence: raw.fence,
      bucket: raw.bucket,
      dayStartMs: raw.dayStartMs,
      records: raw.records,
    };
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.batchId) ||
      !Number.isInteger(input.bucket) ||
      input.bucket < 0 ||
      input.bucket >= LOG_ARCHIVE_TENANT_BUCKET_COUNT ||
      !Number.isSafeInteger(input.dayStartMs) ||
      input.dayStartMs < 0 ||
      input.dayStartMs % DAY_MS !== 0 ||
      input.records.length < 1 ||
      input.records.length > this.limits.maxRows
    )
      throw new IcebergBudgetError('Invalid cold Iceberg batch size or identity');
    // Snapshot values before the first await; later caller mutation cannot change a fixed digest.
    const rows = input.records.map((row) => {
      assertLogArchiveRecord(row);
      return { ...row };
    });
    let bytes = 0;
    const ids = new Set<string>();
    for (const row of rows) {
      const bucket = await logArchiveTenantBucket(row.tenant_key);
      if (
        row.storage_generation !== this.options.storageGeneration ||
        bucket !== input.bucket ||
        row.event_at < input.dayStartMs ||
        row.event_at >= input.dayStartMs + DAY_MS
      )
        throw new Error('Cold Iceberg batch scope mismatch');
      const key = JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
      if (ids.has(key)) throw new IcebergBatchCollisionError('Repeated event in cold batch');
      ids.add(key);
      bytes += new TextEncoder().encode(canonicalRow(row)).byteLength + 1;
      if (bytes > this.limits.maxInputBytes)
        throw new IcebergBudgetError('Cold Iceberg input budget exceeded');
    }
    // Rows are written sorted so Parquet statistics isolate tenants (write order tenant_key, event_at).
    rows.sort((a, b) =>
      a.tenant_key < b.tenant_key
        ? -1
        : a.tenant_key > b.tenant_key
          ? 1
          : a.event_at - b.event_at ||
            (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0) ||
            // Total order: the duplicate key includes source_dataset, so replays must not depend on input order.
            (a.source_dataset < b.source_dataset ? -1 : a.source_dataset > b.source_dataset ? 1 : 0)
    );
    const batchDigest = await icebergBatchDigest(rows);
    let loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    if (metadata.location !== this.options.tableLocation)
      throw new Error('Cold Iceberg table location changed');
    const artifactId = await digest(input.batchId);
    const createdAt = Date.now();
    const physicalFingerprint = await logArchiveColdFingerprint(metadata);
    const candidate: IcebergBatchCheckpoint = {
      batchId: input.batchId,
      batchDigest,
      tableUuid: metadata['table-uuid'],
      snapshotId: String(newSnapshotId(metadata)),
      recordCount: rows.length,
      sequenceNumber: 0,
      schemaId: metadata['current-schema-id'],
      physicalFingerprint,
      createdAt,
      pinExpiresAt: createdAt + LOG_ARCHIVE_PENDING_PIN_TTL_MS,
      tenantKey: `bucket-${input.bucket}`,
      sourceDataset: `day-${input.dayStartMs}`,
      storageGeneration: this.options.storageGeneration,
      pin: `authrim-pending-${artifactId}`,
      state: 'planned',
    };
    const checkpoint = await this.options.journal.loadOrCreate(candidate, input.fence);
    for (const key of [
      'batchId',
      'batchDigest',
      'tableUuid',
      'recordCount',
      'schemaId',
      'physicalFingerprint',
      'tenantKey',
      'sourceDataset',
      'storageGeneration',
      'pin',
    ] as const) {
      if (candidate[key] !== checkpoint[key])
        throw new IcebergBatchCollisionError('Cold Iceberg checkpoint identity conflict');
    }
    if (
      !/^\d+$/.test(checkpoint.snapshotId) ||
      !Number.isSafeInteger(Number(checkpoint.snapshotId)) ||
      Number(checkpoint.snapshotId) <= 0
    )
      throw new Error('Invalid persisted cold Iceberg snapshot ID');
    if (
      !Number.isSafeInteger(checkpoint.pinExpiresAt) ||
      checkpoint.pinExpiresAt <= Date.now() ||
      checkpoint.pinExpiresAt - checkpoint.createdAt > LOG_ARCHIVE_PENDING_PIN_TTL_MS
    )
      throw new IcebergCommitUnknownError('Pending cold batch pin lease expired; retain source');
    if (
      !Number.isSafeInteger(checkpoint.createdAt) ||
      checkpoint.createdAt < 0 ||
      (checkpoint.state !== 'planned' && checkpoint.state !== 'committed')
    )
      throw new Error('Invalid cold Iceberg checkpoint state');
    const receipt: IcebergBatchReceipt = checkpoint;
    const confirmed = async (table: IcebergTableMetadata): Promise<IcebergBatchReceipt> => {
      const done = { ...receipt, sequenceNumber: table['last-sequence-number'] };
      await this.options.journal.markCommitted(done, input.fence);
      return done;
    };
    if (receiptInCurrentHistory(metadata, receipt)) return confirmed(metadata);
    if (checkpoint.state === 'committed')
      throw new IcebergCommitUnknownError('Committed cold batch requires reconciliation');

    const records = rows.map((row) => ({
      ...row,
      tenant_bucket: input.bucket,
      event_at: new Date(row.event_at),
      ingested_at: BigInt(row.ingested_at),
      expires_at: row.expires_at === null ? null : BigInt(row.expires_at),
    }));
    const resolver = boundedResolver(
      this.options.store,
      `${checkpoint.tableUuid}:${batchDigest}`,
      this.limits
    );
    const schema = metadata.schemas.find((s) => s['schema-id'] === checkpoint.schemaId);
    const spec = metadata['partition-specs'].find(
      (s) => s['spec-id'] === metadata['default-spec-id']
    );
    if (!schema || !spec) throw new Error('Cold Iceberg schema or partition missing');
    await this.options.journal.assertFence(input.batchId, input.fence);
    const groups = groupByPartition(records, schema, spec);
    if (groups.length !== 1) throw new IcebergBudgetError('Cold chunk must be one partition');
    const group = groups[0];
    if (!group) throw new IcebergBudgetError('Cold chunk produced no partition');
    const dataPath = `${this.options.tableLocation}/data/authrim-cold-${artifactId}.parquet`;
    const dataWriter = resolver.writer(dataPath);
    await writeParquet({ writer: dataWriter, schema, records: group.records, codec: 'SNAPPY' });
    const stats = computeColumnStats(group.records, schema);
    for (const field of schema.fields)
      if (field.name === 'detail_ciphertext' || field.name === 'payload_hmac') {
        delete stats.lower_bounds[field.id];
        delete stats.upper_bounds[field.id];
      }
    const dataFile = {
      content: 0 as const,
      file_path: dataPath,
      file_format: 'parquet' as const,
      partition: group.partition,
      record_count: BigInt(group.records.length),
      file_size_in_bytes: BigInt(dataWriter.offset),
      sort_order_id: 1,
      ...stats,
    };
    const manifestPath = `${this.options.tableLocation}/metadata/authrim-cold-${artifactId}-m0.avro`;
    const manifestWriter = resolver.writer(manifestPath);
    await writeDataManifest({
      writer: manifestWriter,
      schema,
      partitionSpec: spec,
      snapshotId: BigInt(checkpoint.snapshotId),
      formatVersion: 2,
      dataFiles: [dataFile],
    });
    const prepared: Parameters<typeof stageSnapshotForAppend>[0]['prepared'] = {
      snapshotId: BigInt(checkpoint.snapshotId),
      manifestUuid: artifactId,
      formatVersion: 2,
      manifestPath,
      manifestLength: BigInt(manifestWriter.offset),
      partitionSpecId: spec['spec-id'],
      partitions: buildPartitionSummaries([group.partition], schema, spec),
      dataFilePartitions: [group.partition],
      addedDataFilesCount: 1,
      addedRowCount: BigInt(records.length),
      addedFilesSize: dataFile.file_size_in_bytes,
      recordsCount: records.length,
      writtenFiles: [dataPath, manifestPath],
    };
    for (let attempt = 0; attempt < this.limits.maxCommitAttempts; attempt++) {
      const current = inspectLogArchiveColdTable(loaded.metadata);
      if ((await logArchiveColdFingerprint(current)) !== checkpoint.physicalFingerprint)
        throw new IcebergBatchCollisionError('Cold Iceberg physical schema changed during batch');
      if (
        current['table-uuid'] !== checkpoint.tableUuid ||
        current.location !== this.options.tableLocation ||
        current['current-schema-id'] !== checkpoint.schemaId
      )
        throw new IcebergBatchCollisionError('Cold Iceberg table changed during batch');
      if (receiptInCurrentHistory(current, receipt)) return confirmed(current);
      await this.options.journal.assertFence(input.batchId, input.fence);
      const base = String(current['current-snapshot-id'] ?? 'none');
      const attemptId = `${artifactId}-${current['last-sequence-number']}-${base}`;
      const staged = await stageSnapshotForAppend({
        tableUrl: this.options.tableLocation,
        metadata: {
          ...current,
          properties: { ...current.properties, 'commit.manifest-merge.enabled': 'false' },
        },
        prepared: { ...prepared, manifestUuid: attemptId },
        resolver,
      });
      // The checked schema, default spec and sort order must still be current at commit time.
      staged.requirements.push(
        { type: 'assert-current-schema-id', 'current-schema-id': current['current-schema-id'] },
        { type: 'assert-default-spec-id', 'default-spec-id': current['default-spec-id'] },
        {
          type: 'assert-default-sort-order-id',
          'default-sort-order-id': current['default-sort-order-id'],
        }
      );
      staged.snapshot['timestamp-ms'] = checkpoint.createdAt;
      const summary = staged.snapshot.summary as Record<string, string | undefined>;
      summary['authrim.batch-id'] = receipt.batchId;
      summary['authrim.batch-digest'] = receipt.batchDigest;
      summary['authrim.batch-records'] = String(receipt.recordCount);
      staged.updates.push({
        action: 'set-snapshot-ref',
        'ref-name': receipt.pin,
        type: 'tag',
        'snapshot-id': staged.snapshot['snapshot-id'],
        'max-ref-age-ms': checkpoint.pinExpiresAt - checkpoint.createdAt,
      });
      await this.options.journal.assertFence(input.batchId, input.fence);
      if (checkpoint.pinExpiresAt <= Date.now())
        throw new IcebergCommitUnknownError('Pending cold batch pin expired before commit');
      try {
        await this.options.catalog.commit(staged);
      } catch (error) {
        if (
          !(error instanceof IcebergCatalogConflictError) &&
          !(error instanceof IcebergCommitUnknownError)
        )
          throw error;
        loaded = await this.options.catalog.loadTable();
        if (receiptInCurrentHistory(inspectLogArchiveColdTable(loaded.metadata), receipt))
          return confirmed(loaded.metadata);
        if (error instanceof IcebergCommitUnknownError) throw error;
        continue;
      }
      loaded = await this.options.catalog.loadTable();
      if (!receiptInCurrentHistory(inspectLogArchiveColdTable(loaded.metadata), receipt))
        throw new IcebergCommitUnknownError('Cold Iceberg batch not confirmed in current history');
      return confirmed(loaded.metadata);
    }
    throw new IcebergCatalogConflictError('Cold Iceberg batch CAS retry budget exhausted');
  }
}
