import type { DatabaseAdapter } from '../../db/adapter.js';
import {
  TENANT_BACKUP_R2_CHUNK_BYTES,
  TENANT_BACKUP_R2_MAX_CHUNKS,
  type PortableR2BucketBinding,
  type PortableR2DatasetId,
  type PortableR2ObjectChunk,
} from './portable-r2-object.js';

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,256}$/u;
const SAFE_OBJECT_ID = /^[A-Za-z0-9_.:-]{1,512}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const LIVE_OPERATION = `EXISTS (SELECT 1 FROM tenant_backup_operations o
  WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
  AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?)`;

export interface TenantBackupR2RestoreObject {
  operation_id: string;
  tenant_id: string;
  dataset_id: PortableR2DatasetId;
  object_id: string;
  source_object_key: string;
  source_encoding: PortableR2ObjectChunk['sourceEncoding'];
  write_mode: 'multipart' | 'staged';
  target_bucket_binding: PortableR2BucketBinding;
  target_object_key: string;
  object_sha256: string;
  total_bytes: number;
  chunk_count: number;
  context_json: string;
  http_metadata_json: string | null;
  custom_metadata_json: string | null;
  multipart_id: string | null;
  state: 'allocating' | 'uploading' | 'completing' | 'completed' | 'cancelling' | 'deleted';
  object_version: string | null;
  object_etag: string | null;
  stored_sha256: string | null;
  target_key_version: number | null;
  target_encryption_scope: string | null;
  log_records_json: string | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TenantBackupRestoredLogRecordLocation {
  recordId: string;
  sourceMetadataSha256: string;
  lineNumber: number;
  blockOffset: number;
  blockLength: number;
  recordOffset: number;
  recordLength: number;
}

export interface TenantBackupR2RestorePart {
  chunk_index: number;
  byte_count: number;
  chunk_sha256: string;
  target_part_etag: string | null;
  staging_object_key: string | null;
}

interface StoredObjectRestoreMetadata {
  source_encoding: PortableR2ObjectChunk['sourceEncoding'];
  write_mode: 'multipart' | 'staged';
  context_json: string;
  http_metadata_json: string | null;
  custom_metadata_json: string | null;
  target_key_version: number | null;
  target_encryption_scope: string | null;
}

interface RawObjectRestoreRow {
  operation_id: string;
  tenant_id: string;
  dataset_id: PortableR2DatasetId;
  record_key: string;
  object_key: string;
  target_bucket_binding: PortableR2BucketBinding;
  target_object_key: string;
  checksum_sha256: string;
  byte_count: number;
  part_count: number;
  multipart_id: string | null;
  state: TenantBackupR2RestoreObject['state'];
  object_version: string | null;
  object_etag: string | null;
  verified_sha256: string | null;
  payload_text: string | null;
  metadata_json: string;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
}

interface Owner {
  operationId: string;
  tenantId: string;
  leaseOwner: string;
  fencingToken: number;
  datasetId: PortableR2DatasetId;
  objectId: string;
}

function invalid(): never {
  throw new Error('backup_r2_restore_store_invalid');
}

function objectRestoreRowId(operationId: string, datasetId: string, objectId: string): string {
  return `object_restore:${operationId}:${datasetId}:${objectId}`;
}

function objectRestorePartRowId(
  operationId: string,
  datasetId: string,
  objectId: string,
  chunkIndex: number
): string {
  return `object_restore_part:${operationId}:${datasetId}:${objectId}:${chunkIndex}`;
}

function timestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) invalid();
}

function identifiers(owner: Owner): void {
  if (
    !SAFE_ID.test(owner.operationId) ||
    !SAFE_ID.test(owner.tenantId) ||
    !SAFE_ID.test(owner.leaseOwner) ||
    !Number.isSafeInteger(owner.fencingToken) ||
    owner.fencingToken <= 0 ||
    !SAFE_OBJECT_ID.test(owner.objectId) ||
    !['artifacts.object_catalog_bodies', 'logs.archive_object_bodies'].includes(owner.datasetId)
  )
    invalid();
}

function json(value: Readonly<Record<string, unknown>> | null): string | null {
  if (value === null) return null;
  const result = JSON.stringify(value);
  if (new TextEncoder().encode(result).length > 8192) invalid();
  return result;
}

function ownerFrom(input: Owner): Owner {
  const owner = { ...input };
  identifiers(owner);
  return owner;
}

function live(owner: Owner, now: number): unknown[] {
  timestamp(now);
  return [owner.operationId, owner.tenantId, owner.leaseOwner, owner.fencingToken, now, now];
}

function parseMetadata(raw: string): StoredObjectRestoreMetadata {
  try {
    const parsed = JSON.parse(raw) as StoredObjectRestoreMetadata;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      ![
        'plaintext',
        'object_artifact_v1',
        'log_chunk_v1',
        'log_chunk_records_v1',
        'sensitive_detail_record_v1',
      ].includes(parsed.source_encoding) ||
      !['multipart', 'staged'].includes(parsed.write_mode) ||
      typeof parsed.context_json !== 'string'
    )
      invalid();
    return parsed;
  } catch {
    return invalid();
  }
}

function toRestoreObject(row: RawObjectRestoreRow): TenantBackupR2RestoreObject {
  const meta = parseMetadata(row.metadata_json);
  return {
    operation_id: row.operation_id,
    tenant_id: row.tenant_id,
    dataset_id: row.dataset_id,
    object_id: row.record_key,
    source_object_key: row.object_key,
    source_encoding: meta.source_encoding,
    write_mode: meta.write_mode,
    target_bucket_binding: row.target_bucket_binding,
    target_object_key: row.target_object_key,
    object_sha256: row.checksum_sha256,
    total_bytes: Number(row.byte_count),
    chunk_count: Number(row.part_count),
    context_json: meta.context_json,
    http_metadata_json: meta.http_metadata_json,
    custom_metadata_json: meta.custom_metadata_json,
    multipart_id: row.multipart_id,
    state: row.state,
    object_version: row.object_version,
    object_etag: row.object_etag,
    stored_sha256: row.verified_sha256,
    target_key_version: meta.target_key_version,
    target_encryption_scope: meta.target_encryption_scope,
    log_records_json: row.payload_text,
    completed_at: row.completed_at !== null ? Number(row.completed_at) : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function logRecordsJson(records: readonly TenantBackupRestoredLogRecordLocation[]): string {
  if (records.length < 1 || records.length > 10_000) invalid();
  const ids = new Set<string>();
  for (const record of records) {
    if (
      !record ||
      !SAFE_ID.test(record.recordId) ||
      ids.has(record.recordId) ||
      !SHA256.test(record.sourceMetadataSha256) ||
      !Number.isSafeInteger(record.lineNumber) ||
      record.lineNumber < 0 ||
      !Number.isSafeInteger(record.blockOffset) ||
      record.blockOffset < 0 ||
      !Number.isSafeInteger(record.blockLength) ||
      record.blockLength < 1 ||
      !Number.isSafeInteger(record.recordOffset) ||
      record.recordOffset < 0 ||
      !Number.isSafeInteger(record.recordLength) ||
      record.recordLength < 1
    )
      invalid();
    ids.add(record.recordId);
  }
  const value = JSON.stringify(records);
  if (new TextEncoder().encode(value).length > 2_097_152) invalid();
  return value;
}

/** Durable identity and chunk receipts for one unpublished target object. */
export class TenantBackupR2RestoreStore {
  constructor(private readonly database: Pick<DatabaseAdapter, 'query' | 'queryOne'>) {}

  async create(
    ownerInput: Owner,
    input: {
      chunk: PortableR2ObjectChunk;
      writeMode: 'multipart' | 'staged';
      targetBucketBinding: PortableR2BucketBinding;
      targetObjectKey: string;
      now: number;
    }
  ): Promise<TenantBackupR2RestoreObject> {
    const owner = ownerFrom(ownerInput);
    timestamp(input.now);
    if (
      input.chunk.tenantId !== owner.tenantId ||
      input.chunk.objectId !== owner.objectId ||
      !Number.isSafeInteger(input.chunk.chunkCount) ||
      input.chunk.chunkCount < 1 ||
      input.chunk.chunkCount > TENANT_BACKUP_R2_MAX_CHUNKS ||
      !Number.isSafeInteger(input.chunk.totalBytes) ||
      input.chunk.totalBytes < 0 ||
      input.chunk.totalBytes > 21474836480 ||
      input.chunk.objectSha256.length !== 64 ||
      !SHA256.test(input.chunk.objectSha256) ||
      ![
        'plaintext',
        'object_artifact_v1',
        'log_chunk_v1',
        'log_chunk_records_v1',
        'sensitive_detail_record_v1',
      ].includes(input.chunk.sourceEncoding) ||
      !['multipart', 'staged'].includes(input.writeMode) ||
      ![
        'AUDIT_ARCHIVE',
        'DIAGNOSTIC_LOGS',
        'EXPORT_ARTIFACTS',
        'IMPORT_ARTIFACTS',
        'SENSITIVE_DETAILS',
      ].includes(input.targetBucketBinding) ||
      !input.targetObjectKey ||
      input.targetObjectKey === input.chunk.objectKey ||
      new TextEncoder().encode(input.targetObjectKey).length > 1024
    )
      invalid();
    const contextJson = json(input.chunk.context) ?? invalid();
    const httpMetadataJson = json(input.chunk.httpMetadata);
    const customMetadataJson = json(input.chunk.customMetadata);
    const metadata: StoredObjectRestoreMetadata = {
      source_encoding: input.chunk.sourceEncoding,
      write_mode: input.writeMode,
      context_json: contextJson,
      http_metadata_json: httpMetadataJson,
      custom_metadata_json: customMetadataJson,
      target_key_version: null,
      target_encryption_scope: null,
    };
    await this.database.queryOne(
      `INSERT INTO tenant_backup_artifacts(
        id,tenant_id,artifact_kind,operation_id,dataset_id,record_key,object_key,
        target_bucket_binding,target_object_key,checksum_sha256,byte_count,part_count,
        state,metadata_json,created_at,updated_at
      ) SELECT ?,?,'object_restore',?,?,?,?,?,?,?,?,?,'allocating',?,?,?
        FROM tenant_backup_operations
        WHERE id=? AND tenant_id=? AND kind='import' AND state='running'
          AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
      ON CONFLICT DO NOTHING RETURNING record_key`,
      [
        objectRestoreRowId(owner.operationId, owner.datasetId, owner.objectId),
        owner.tenantId,
        owner.operationId,
        owner.datasetId,
        owner.objectId,
        input.chunk.objectKey,
        input.targetBucketBinding,
        input.targetObjectKey,
        input.chunk.objectSha256,
        input.chunk.totalBytes,
        input.chunk.chunkCount,
        JSON.stringify(metadata),
        input.now,
        input.now,
        ...live(owner, input.now),
      ]
    );
    const saved = await this.get(owner, input.now);
    if (
      saved.source_object_key !== input.chunk.objectKey ||
      saved.source_encoding !== input.chunk.sourceEncoding ||
      saved.write_mode !== input.writeMode ||
      saved.target_bucket_binding !== input.targetBucketBinding ||
      saved.target_object_key !== input.targetObjectKey ||
      saved.object_sha256 !== input.chunk.objectSha256 ||
      saved.total_bytes !== input.chunk.totalBytes ||
      saved.chunk_count !== input.chunk.chunkCount ||
      saved.context_json !== contextJson ||
      saved.http_metadata_json !== httpMetadataJson ||
      saved.custom_metadata_json !== customMetadataJson
    )
      invalid();
    return saved;
  }

  private async getRaw(owner: Owner, now: number): Promise<RawObjectRestoreRow> {
    timestamp(now);
    const row = await this.database.queryOne<RawObjectRestoreRow>(
      `SELECT operation_id,tenant_id,dataset_id,record_key,object_key,
              target_bucket_binding,target_object_key,checksum_sha256,byte_count,part_count,
              multipart_id,state,object_version,object_etag,verified_sha256,
              payload_text,metadata_json,completed_at,created_at,updated_at
       FROM tenant_backup_artifacts
       WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=? AND state!='deleted'
         AND ${LIVE_OPERATION}`,
      [owner.operationId, owner.tenantId, owner.datasetId, owner.objectId, ...live(owner, now)]
    );
    return row ?? invalid();
  }

  async get(ownerInput: Owner, now: number): Promise<TenantBackupR2RestoreObject> {
    const owner = ownerFrom(ownerInput);
    return toRestoreObject(await this.getRaw(owner, now));
  }

  async attachMultipart(ownerInput: Owner, multipartId: string, now: number): Promise<void> {
    const owner = ownerFrom(ownerInput);
    timestamp(now);
    if (!multipartId || multipartId.length > 1024) invalid();
    const current = await this.get(owner, now);
    if (current.write_mode !== 'multipart' || now < current.created_at) invalid();
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts
       SET multipart_id=?,state='uploading',updated_at=?
       WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=?
         AND state='allocating' AND multipart_id IS NULL
         AND ${LIVE_OPERATION} RETURNING record_key`,
      [
        multipartId,
        now,
        owner.operationId,
        owner.tenantId,
        owner.datasetId,
        owner.objectId,
        ...live(owner, now),
      ]
    );
    const saved = await this.get(owner, now);
    if (saved.multipart_id !== multipartId || saved.state !== 'uploading') invalid();
  }

  async beginStaging(ownerInput: Owner, now: number): Promise<void> {
    const owner = ownerFrom(ownerInput);
    timestamp(now);
    const current = await this.get(owner, now);
    if (current.write_mode !== 'staged' || now < current.created_at) invalid();
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts
       SET state='uploading',updated_at=?
       WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=?
         AND state='allocating' AND multipart_id IS NULL
         AND ${LIVE_OPERATION} RETURNING record_key`,
      [now, owner.operationId, owner.tenantId, owner.datasetId, owner.objectId, ...live(owner, now)]
    );
    const saved = await this.get(owner, now);
    if (saved.write_mode !== 'staged' || saved.multipart_id !== null || saved.state !== 'uploading')
      invalid();
  }

  async reservePart(
    ownerInput: Owner,
    input: { chunkIndex: number; byteCount: number; sha256: string; now: number }
  ): Promise<TenantBackupR2RestorePart> {
    const owner = ownerFrom(ownerInput);
    timestamp(input.now);
    const object = await this.get(owner, input.now);
    const expectedBytes =
      input.chunkIndex + 1 < object.chunk_count
        ? TENANT_BACKUP_R2_CHUNK_BYTES
        : object.total_bytes - input.chunkIndex * TENANT_BACKUP_R2_CHUNK_BYTES;
    if (
      object.state !== 'uploading' ||
      !Number.isSafeInteger(input.chunkIndex) ||
      input.chunkIndex < 0 ||
      input.chunkIndex >= object.chunk_count ||
      input.byteCount !== expectedBytes ||
      !SHA256.test(input.sha256)
    )
      invalid();
    const parentId = objectRestoreRowId(owner.operationId, owner.datasetId, owner.objectId);
    await this.database.queryOne(
      `INSERT INTO tenant_backup_artifacts(
        id,tenant_id,artifact_kind,operation_id,parent_artifact_id,dataset_id,record_key,
        ordinal,byte_count,checksum_sha256,created_at,updated_at
      ) SELECT ?,?,'object_restore_part',?,?,?,?,?,?,?,?,?
        WHERE ${LIVE_OPERATION}
      ON CONFLICT(id) DO NOTHING RETURNING ordinal`,
      [
        objectRestorePartRowId(
          owner.operationId,
          owner.datasetId,
          owner.objectId,
          input.chunkIndex
        ),
        owner.tenantId,
        owner.operationId,
        parentId,
        owner.datasetId,
        owner.objectId,
        input.chunkIndex,
        input.byteCount,
        input.sha256,
        input.now,
        input.now,
        ...live(owner, input.now),
      ]
    );
    const saved = await this.database.queryOne<TenantBackupR2RestorePart>(
      `SELECT ordinal AS chunk_index,byte_count,checksum_sha256 AS chunk_sha256,
              object_etag AS target_part_etag,object_key AS staging_object_key
       FROM tenant_backup_artifacts
       WHERE artifact_kind='object_restore_part' AND parent_artifact_id=? AND ordinal=?
         AND ${LIVE_OPERATION}`,
      [parentId, input.chunkIndex, ...live(owner, input.now)]
    );
    if (
      !saved ||
      Number(saved.byte_count) !== input.byteCount ||
      saved.chunk_sha256 !== input.sha256
    )
      invalid();
    return {
      ...saved,
      chunk_index: Number(saved.chunk_index),
      byte_count: Number(saved.byte_count),
    };
  }

  async acknowledgePart(
    ownerInput: Owner,
    input: {
      chunkIndex: number;
      byteCount: number;
      sha256: string;
      targetPartEtag?: string;
      stagingObjectKey?: string;
      now: number;
    }
  ): Promise<void> {
    const owner = ownerFrom(ownerInput);
    const object = await this.get(owner, input.now);
    if (
      Boolean(input.targetPartEtag) === Boolean(input.stagingObjectKey) ||
      (input.targetPartEtag?.length ?? input.stagingObjectKey?.length ?? 0) > 1024
    )
      invalid();
    const part = await this.reservePart(owner, input);
    if (
      (object.write_mode === 'multipart' && !input.targetPartEtag) ||
      (object.write_mode === 'staged' && !input.stagingObjectKey)
    )
      invalid();
    const targetPartEtag = input.targetPartEtag ?? null;
    const stagingObjectKey = input.stagingObjectKey ?? null;
    if (
      (part.target_part_etag !== null && part.target_part_etag !== targetPartEtag) ||
      (part.staging_object_key !== null && part.staging_object_key !== stagingObjectKey)
    )
      invalid();
    const parentId = objectRestoreRowId(owner.operationId, owner.datasetId, owner.objectId);
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts
       SET object_etag=?,object_key=?,updated_at=?
       WHERE artifact_kind='object_restore_part' AND parent_artifact_id=? AND ordinal=?
         AND object_etag IS NULL AND object_key IS NULL AND created_at<=?
         AND ${LIVE_OPERATION} RETURNING ordinal`,
      [
        targetPartEtag,
        stagingObjectKey,
        input.now,
        parentId,
        input.chunkIndex,
        input.now,
        ...live(owner, input.now),
      ]
    );
    const saved = await this.reservePart(owner, input);
    if (saved.target_part_etag !== targetPartEtag || saved.staging_object_key !== stagingObjectKey)
      invalid();
  }

  async prepareCompletion(
    ownerInput: Owner,
    now: number
  ): Promise<{
    object: TenantBackupR2RestoreObject;
    parts: TenantBackupR2RestorePart[];
  }> {
    const owner = ownerFrom(ownerInput);
    timestamp(now);
    let object = await this.get(owner, now);
    if (!['uploading', 'completing', 'completed'].includes(object.state)) invalid();
    const parentId = objectRestoreRowId(owner.operationId, owner.datasetId, owner.objectId);
    const rawParts = await this.database.query<TenantBackupR2RestorePart>(
      `SELECT ordinal AS chunk_index,byte_count,checksum_sha256 AS chunk_sha256,
              object_etag AS target_part_etag,object_key AS staging_object_key
       FROM tenant_backup_artifacts
       WHERE artifact_kind='object_restore_part' AND parent_artifact_id=? AND ${LIVE_OPERATION}
       ORDER BY ordinal`,
      [parentId, ...live(owner, now)]
    );
    const parts = rawParts.map((p) => ({
      ...p,
      chunk_index: Number(p.chunk_index),
      byte_count: Number(p.byte_count),
    }));
    if (
      parts.length !== object.chunk_count ||
      parts.some(
        (part, index) =>
          part.chunk_index !== index ||
          (object.write_mode === 'multipart'
            ? part.target_part_etag === null || part.staging_object_key !== null
            : part.staging_object_key === null || part.target_part_etag !== null)
      ) ||
      parts.reduce((sum, part) => sum + part.byte_count, 0) !== object.total_bytes
    )
      invalid();
    if (object.state === 'uploading') {
      if (now < object.created_at) invalid();
      await this.database.queryOne(
        `UPDATE tenant_backup_artifacts SET state='completing',updated_at=?
         WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
           AND dataset_id=? AND record_key=? AND state='uploading'
           AND ${LIVE_OPERATION}
         RETURNING record_key`,
        [
          now,
          owner.operationId,
          owner.tenantId,
          owner.datasetId,
          owner.objectId,
          ...live(owner, now),
        ]
      );
      object = await this.get(owner, now);
    }
    if (!['completing', 'completed'].includes(object.state)) invalid();
    return { object, parts };
  }

  async saveLogRecords(
    ownerInput: Owner,
    records: readonly TenantBackupRestoredLogRecordLocation[],
    now: number
  ): Promise<void> {
    const owner = ownerFrom(ownerInput);
    timestamp(now);
    const value = logRecordsJson(records);
    const object = await this.get(owner, now);
    if (
      object.source_encoding !== 'log_chunk_records_v1' ||
      !['uploading', 'completing'].includes(object.state) ||
      now < object.created_at
    )
      invalid();
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts SET payload_text=?,updated_at=?
       WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=?
         AND payload_text IS NULL AND state IN ('uploading','completing')
         AND ${LIVE_OPERATION}
       RETURNING record_key`,
      [
        value,
        now,
        owner.operationId,
        owner.tenantId,
        owner.datasetId,
        owner.objectId,
        ...live(owner, now),
      ]
    );
    const saved = await this.get(owner, now);
    if (saved.log_records_json !== value) invalid();
  }

  async loadLogRecords(
    ownerInput: Owner,
    now: number
  ): Promise<TenantBackupRestoredLogRecordLocation[]> {
    const owner = ownerFrom(ownerInput);
    const object = await this.get(owner, now);
    if (object.source_encoding !== 'log_chunk_records_v1' || !object.log_records_json) invalid();
    let parsed: unknown;
    try {
      parsed = JSON.parse(object.log_records_json);
    } catch {
      return invalid();
    }
    logRecordsJson(parsed as TenantBackupRestoredLogRecordLocation[]);
    return parsed as TenantBackupRestoredLogRecordLocation[];
  }

  async markCompleted(
    ownerInput: Owner,
    input: {
      version: string;
      etag: string;
      storedSha256: string;
      targetKeyVersion: number | null;
      targetEncryptionScope: string | null;
      now: number;
    }
  ): Promise<TenantBackupR2RestoreObject> {
    const owner = ownerFrom(ownerInput);
    timestamp(input.now);
    const raw = await this.getRaw(owner, input.now);
    const meta = parseMetadata(raw.metadata_json);
    const object = toRestoreObject(raw);
    if (
      !input.version ||
      input.version.length > 1024 ||
      !input.etag ||
      input.etag.length > 1024 ||
      !SHA256.test(input.storedSha256) ||
      (input.targetKeyVersion !== null &&
        (!Number.isSafeInteger(input.targetKeyVersion) || input.targetKeyVersion < 1)) ||
      (input.targetEncryptionScope !== null &&
        (!input.targetEncryptionScope || input.targetEncryptionScope.length > 256)) ||
      (object.source_encoding === 'plaintext' &&
        (input.targetKeyVersion !== null || input.targetEncryptionScope !== null)) ||
      (['object_artifact_v1', 'sensitive_detail_record_v1'].includes(object.source_encoding) &&
        (input.targetKeyVersion === null || input.targetEncryptionScope !== null)) ||
      (['log_chunk_v1', 'log_chunk_records_v1'].includes(object.source_encoding) &&
        (input.targetKeyVersion === null || input.targetEncryptionScope === null)) ||
      (object.source_encoding === 'log_chunk_records_v1' && object.log_records_json === null)
    )
      invalid();
    if (object.state === 'completed') {
      if (
        object.object_version !== input.version ||
        object.object_etag !== input.etag ||
        object.stored_sha256 !== input.storedSha256 ||
        object.target_key_version !== input.targetKeyVersion ||
        object.target_encryption_scope !== input.targetEncryptionScope
      )
        invalid();
      return object;
    }
    if (object.state !== 'completing' || input.now < object.created_at) invalid();
    const nextMeta: StoredObjectRestoreMetadata = {
      ...meta,
      target_key_version: input.targetKeyVersion,
      target_encryption_scope: input.targetEncryptionScope,
    };
    await this.database.queryOne(
      `UPDATE tenant_backup_artifacts
       SET state='completed',object_version=?,object_etag=?,verified_sha256=?,
           metadata_json=?,completed_at=?,updated_at=?
       WHERE artifact_kind='object_restore' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=? AND state='completing'
         AND metadata_json=?
         AND (? <> 'log_chunk_records_v1' OR payload_text IS NOT NULL)
         AND ${LIVE_OPERATION}
       RETURNING record_key`,
      [
        input.version,
        input.etag,
        input.storedSha256,
        JSON.stringify(nextMeta),
        input.now,
        input.now,
        owner.operationId,
        owner.tenantId,
        owner.datasetId,
        owner.objectId,
        raw.metadata_json,
        object.source_encoding,
        ...live(owner, input.now),
      ]
    );
    const saved = await this.get(owner, input.now);
    if (
      saved.state !== 'completed' ||
      saved.object_version !== input.version ||
      saved.object_etag !== input.etag ||
      saved.stored_sha256 !== input.storedSha256 ||
      saved.target_key_version !== input.targetKeyVersion ||
      saved.target_encryption_scope !== input.targetEncryptionScope
    )
      invalid();
    return saved;
  }
}
