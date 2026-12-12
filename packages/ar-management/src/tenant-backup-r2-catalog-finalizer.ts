import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { TenantBackupStepContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import type {
  PortableR2DatasetId,
  PortableR2ObjectChunk,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-r2-object';
import {
  assertEnvironmentTenantKey,
  PORTABLE_TENANT_KEY,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-tenant-key';
import type {
  RestoredTenantR2Object,
  TenantBackupR2ObjectFinalizer,
} from './tenant-backup-r2-object-restore-port';

type Database = Pick<DatabaseAdapter, 'query' | 'batch' | 'getType'>;
type Family = 'core' | 'admin';
type CatalogKind = 'object_catalog_object' | 'log_object' | 'log_manifest' | 'restore_hold_payload';
const SHA256 = /^[a-f0-9]{64}$/u;

function invalid(): never {
  throw new Error('backup_r2_catalog_finalize_invalid');
}

async function sha256(value: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function identity(source: PortableR2ObjectChunk): {
  family: Family;
  databaseId: string;
  rowId: string;
} {
  const familySeparator = source.objectId.indexOf(':');
  const databaseSeparator = source.objectId.indexOf(':', familySeparator + 1);
  const family = source.objectId.slice(0, familySeparator);
  const databaseId = source.objectId.slice(familySeparator + 1, databaseSeparator);
  const rowId = source.objectId.slice(databaseSeparator + 1);
  if (
    familySeparator < 1 ||
    databaseSeparator <= familySeparator + 1 ||
    (family !== 'core' && family !== 'admin') ||
    !/^[A-Za-z0-9_.:-]{1,256}$/u.test(databaseId) ||
    !/^[A-Za-z0-9_.:-]{1,256}$/u.test(rowId)
  )
    invalid();
  return { family, databaseId, rowId };
}

function catalogKind(source: PortableR2ObjectChunk): CatalogKind {
  const value = source.context.catalogKind;
  if (
    !['object_catalog_object', 'log_object', 'log_manifest', 'restore_hold_payload'].includes(
      String(value)
    )
  )
    invalid();
  return value as CatalogKind;
}

function tenantKey(source: PortableR2ObjectChunk, targetTenantKey: string): string {
  const value = source.context.tenantKey;
  if (value !== PORTABLE_TENANT_KEY) invalid();
  return assertEnvironmentTenantKey(targetTenantKey);
}

function validate(
  context: TenantBackupStepContext,
  planDigest: string,
  datasetId: PortableR2DatasetId,
  source: PortableR2ObjectChunk,
  restored: RestoredTenantR2Object
): void {
  if (
    !SHA256.test(planDigest) ||
    source.tenantId !== context.lease.tenantId ||
    restored.bucketBinding !== source.bucketBinding ||
    restored.objectKey === source.objectKey ||
    !restored.objectKey ||
    !restored.version ||
    !restored.etag ||
    !SHA256.test(restored.storedSha256) ||
    !Number.isSafeInteger(restored.storedBytes) ||
    restored.storedBytes < 0 ||
    (datasetId === 'artifacts.object_catalog_bodies' &&
      catalogKind(source) !== 'object_catalog_object') ||
    (catalogKind(source) === 'log_object' && datasetId !== 'logs.archive_object_bodies') ||
    (catalogKind(source) === 'log_manifest' && datasetId !== 'logs.archive_object_bodies')
  )
    invalid();
  if (
    catalogKind(source) === 'restore_hold_payload' &&
    (datasetId !== 'logs.archive_object_bodies' ||
      source.sourceEncoding !== 'object_artifact_v1' ||
      source.bucketBinding !== 'AUDIT_ARCHIVE' ||
      source.context.sourceFamily !== 'admin' ||
      source.context.objectClass !== 'operational_log_detail' ||
      source.context.encryptionTenantContext !== PORTABLE_TENANT_KEY ||
      !['admin.logging_delivery_events.admin', 'admin.logging_message_jobs'].includes(
        String(source.context.holdDatasetId)
      ) ||
      source.context.sourceField !== 'payload_object_ref' ||
      restored.keyVersion === null)
  )
    invalid();
  if (
    source.sourceEncoding === 'log_chunk_records_v1' &&
    (!restored.logRecords ||
      restored.logRecords.length < 1 ||
      restored.logRecords.length > 10_000 ||
      new Set(restored.logRecords.map(({ recordId }) => recordId)).size !==
        restored.logRecords.length ||
      restored.logRecords.some(
        (record) =>
          !/^[A-Za-z0-9_.:-]{1,256}$/u.test(record.recordId) ||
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
      ))
  )
    invalid();
}

interface CatalogRow {
  id: string;
  object_key: string;
  bucket_binding?: string;
  key_version?: number | null;
  checksum_sha256: string | null;
  total_bytes?: number | null;
  byte_count?: number;
  encryption_scope?: string | null;
  manifest_object_key?: string;
  record_count?: number;
}

interface HoldObjectRow {
  dataset_id: string;
  record_id: string;
  source_field: string;
  source_bucket_binding: string;
  source_object_ref: string;
  target_bucket_binding: string;
  target_object_ref: string;
  target_object_version: string;
  target_object_etag: string;
  target_plaintext_sha256: string;
  target_stored_sha256: string;
  target_stored_byte_count: number;
  target_key_version: number;
}

function holdContext(source: PortableR2ObjectChunk): {
  datasetId: string;
  recordId: string;
  sourceField: string;
} {
  const datasetId = source.context.holdDatasetId;
  const recordId = source.context.holdRecordId;
  const sourceField = source.context.sourceField;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(recordId));
  } catch {
    return invalid();
  }
  if (
    !['admin.logging_delivery_events.admin', 'admin.logging_message_jobs'].includes(
      String(datasetId)
    ) ||
    typeof recordId !== 'string' ||
    recordId.length < 1 ||
    recordId.length > 4096 ||
    !Array.isArray(parsed) ||
    sourceField !== 'payload_object_ref'
  )
    invalid();
  return { datasetId: String(datasetId), recordId, sourceField };
}

function matchesHold(
  row: HoldObjectRow,
  source: PortableR2ObjectChunk,
  restored: RestoredTenantR2Object
): boolean {
  const hold = holdContext(source);
  return (
    row.dataset_id === hold.datasetId &&
    row.record_id === hold.recordId &&
    row.source_field === hold.sourceField &&
    row.source_bucket_binding === source.bucketBinding &&
    row.source_object_ref === source.objectKey &&
    row.target_bucket_binding === restored.bucketBinding &&
    row.target_object_ref === restored.objectKey &&
    row.target_object_version === restored.version &&
    row.target_object_etag === restored.etag &&
    row.target_plaintext_sha256 === source.objectSha256 &&
    row.target_stored_sha256 === restored.storedSha256 &&
    row.target_stored_byte_count === restored.storedBytes &&
    row.target_key_version === restored.keyVersion
  );
}

function matches(kind: CatalogKind, row: CatalogRow, restored: RestoredTenantR2Object): boolean {
  if (row.checksum_sha256 !== restored.storedSha256) return false;
  if (kind === 'object_catalog_object')
    return (
      row.object_key === restored.objectKey &&
      row.bucket_binding === restored.bucketBinding &&
      row.total_bytes === restored.storedBytes &&
      (restored.keyVersion === null || row.key_version === restored.keyVersion)
    );
  if (kind === 'log_object')
    return (
      row.object_key === restored.objectKey &&
      row.byte_count === restored.storedBytes &&
      (restored.logRecords == null || row.record_count === restored.logRecords.length) &&
      (restored.keyVersion === null || row.key_version === restored.keyVersion) &&
      (restored.encryptionScope === null || row.encryption_scope === restored.encryptionScope)
    );
  return row.manifest_object_key === restored.objectKey;
}

function contextString(source: PortableR2ObjectChunk, key: string): string {
  const value = source.context[key];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(value)) invalid();
  return value;
}

const LOG_RECORD_UPDATE_BATCH_SIZE = 6;

function buildMappedLogRecordUpdateStatements(
  database: Database,
  logRecords: NonNullable<RestoredTenantR2Object['logRecords']>,
  objectCatalogId: string,
  targetTenantKey: string,
  logType: string,
  plane: string,
  chunkId: string
): Array<{ sql: string; params: unknown[] }> {
  const dbType = database.getType();
  if (dbType !== 'd1' && dbType !== 'postgres') invalid();
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  for (let offset = 0; offset < logRecords.length; offset += LOG_RECORD_UPDATE_BATCH_SIZE) {
    const group = logRecords.slice(offset, offset + LOG_RECORD_UPDATE_BATCH_SIZE);
    const caseFor = (
      pick: (record: (typeof group)[number]) => number,
      params: unknown[]
    ): string => {
      const branches = group
        .map((record) => {
          params.push(record.recordId, pick(record));
          return 'WHEN ? THEN ?';
        })
        .join(' ');
      return `CASE record_id ${branches} END`;
    };
    const params: unknown[] = [];
    const lineExpr = caseFor((r) => r.lineNumber, params);
    const blockOffsetExpr = caseFor((r) => r.blockOffset, params);
    const blockLengthExpr = caseFor((r) => r.blockLength, params);
    const recordOffsetExpr = caseFor((r) => r.recordOffset, params);
    const recordLengthExpr = caseFor((r) => r.recordLength, params);
    params.push(
      objectCatalogId,
      targetTenantKey,
      logType,
      plane,
      chunkId,
      ...group.map((r) => r.recordId)
    );
    statements.push({
      sql: `UPDATE log_chunk_record_index SET
        line_number=${lineExpr},
        block_offset=${blockOffsetExpr},
        block_length=${blockLengthExpr},
        record_offset=${recordOffsetExpr},
        record_length=${recordLengthExpr}
      WHERE index_kind='log_record' AND object_catalog_id=? AND tenant_key=? AND log_type=?
        AND plane=? AND chunk_id=? AND status='committed'
        AND record_id IN (${group.map(() => '?').join(',')})`,
      params,
    });
  }
  return statements;
}

async function verifyLogRecords(
  db: Database,
  source: PortableR2ObjectChunk,
  rowId: string,
  restored: RestoredTenantR2Object,
  targetTenantKey: string
): Promise<boolean> {
  if (source.sourceEncoding !== 'log_chunk_records_v1') return true;
  const expected = restored.logRecords ?? invalid();
  const rows = await db.query<{
    record_id: string;
    line_number: number;
    block_offset: number;
    block_length: number;
    record_offset: number;
    record_length: number;
    event_at: number;
    surface: string | null;
    index_profile: string;
    indexed_fields: string | null;
    created_at: number;
  }>(
    `SELECT record_id,line_number,block_offset,block_length,record_offset,record_length,
       event_at,surface,index_profile,indexed_fields,created_at
     FROM log_chunk_record_index
     WHERE index_kind='log_record' AND object_catalog_id=? AND tenant_key=? AND log_type=? AND plane=? AND chunk_id=?
       AND status='committed' ORDER BY record_id`,
    [
      rowId,
      tenantKey(source, targetTenantKey),
      contextString(source, 'logType'),
      contextString(source, 'plane'),
      contextString(source, 'chunkId'),
    ]
  );
  const sorted = [...expected].sort((left, right) => left.recordId.localeCompare(right.recordId));
  if (rows.length !== sorted.length) return false;
  for (const [index, row] of rows.entries()) {
    const item = sorted[index];
    if (
      item === undefined ||
      row.record_id !== item.recordId ||
      row.line_number !== item.lineNumber ||
      row.block_offset !== item.blockOffset ||
      row.block_length !== item.blockLength ||
      row.record_offset !== item.recordOffset ||
      row.record_length !== item.recordLength ||
      (await sha256(
        JSON.stringify({
          recordId: row.record_id,
          eventAt: row.event_at,
          surface: row.surface,
          indexProfile: row.index_profile,
          indexedFields: row.indexed_fields,
          createdAt: row.created_at,
        })
      )) !== item.sourceMetadataSha256
    )
      return false;
  }
  return true;
}

async function verifySensitiveDetail(
  db: Database,
  family: Family,
  context: TenantBackupStepContext,
  source: PortableR2ObjectChunk,
  restored: RestoredTenantR2Object
): Promise<boolean> {
  if (source.sourceEncoding !== 'sensitive_detail_record_v1') return true;
  const catalogId = contextString(source, 'catalogId');
  const objectClass = contextString(source, 'objectClass');
  if (restored.storedBytes < 2 || restored.keyVersion === null) return false;
  const rows =
    family === 'admin'
      ? await db.query<{
          object_key: string;
          content_encoding: string;
          line_number: number;
          byte_offset: number | null;
          byte_length: number | null;
          key_version: number;
          checksum_sha256: string | null;
        }>(
          `SELECT object_key,content_encoding,line_number,record_offset AS byte_offset,
             record_length AS byte_length,key_version,checksum_sha256
           FROM log_chunk_record_index
           WHERE index_kind='sensitive_detail' AND record_id=? AND tenant_id=? AND object_class=?
             AND status='committed' AND deleted_at IS NULL`,
          [catalogId, context.lease.tenantId, objectClass]
        )
      : await db.query<{
          object_key: string;
          content_encoding: string;
          line_number: number;
          byte_offset: number | null;
          byte_length: number | null;
          key_version: number;
          checksum_sha256: string | null;
        }>(
          `SELECT object_key,content_encoding,line_number,byte_offset,byte_length,key_version,
             checksum_sha256 FROM sensitive_detail_chunk_index
           WHERE catalog_id=? AND tenant_id=? AND object_class=? AND deleted_at IS NULL`,
          [catalogId, context.lease.tenantId, objectClass]
        );
  return (
    rows.length === 1 &&
    rows[0]?.object_key === restored.objectKey &&
    rows[0].content_encoding === 'none' &&
    rows[0].line_number === 0 &&
    rows[0].byte_offset === 0 &&
    rows[0].byte_length === restored.storedBytes - 1 &&
    rows[0].key_version === restored.keyVersion &&
    rows[0].checksum_sha256 === restored.storedSha256
  );
}

/** Atomically retarget restored catalog rows inside the unpublished Core/Admin databases. */
export function createTenantBackupR2CatalogFinalizer(input: {
  targetTenantKey: string;
  resolveAdmin(
    context: TenantBackupStepContext,
    planDigest: string,
    sourceDatabaseId: string
  ): Promise<Database>;
  resolveCore(
    context: TenantBackupStepContext,
    planDigest: string,
    sourceDatabaseId: string
  ): Promise<Database>;
}): TenantBackupR2ObjectFinalizer {
  assertEnvironmentTenantKey(input.targetTenantKey);
  const database = (
    context: TenantBackupStepContext,
    planDigest: string,
    family: Family,
    sourceDatabaseId: string
  ): Promise<Database> =>
    family === 'admin'
      ? input.resolveAdmin(context, planDigest, sourceDatabaseId)
      : input.resolveCore(context, planDigest, sourceDatabaseId);

  const read = async (
    context: TenantBackupStepContext,
    planDigest: string,
    source: PortableR2ObjectChunk
  ): Promise<CatalogRow> => {
    const target = identity(source);
    const db = await database(context, planDigest, target.family, target.databaseId);
    const kind = catalogKind(source);
    if (kind === 'restore_hold_payload') invalid();
    let rows: CatalogRow[];
    if (kind === 'object_catalog_object') {
      if (target.family === 'admin') {
        const catalogId = contextString(source, 'catalogId');
        const catalogRows = await db.query<{ representations_json: string }>(
          `SELECT representations_json FROM object_catalog
           WHERE id=? AND tenant_id=? AND deleted_at IS NULL`,
          [catalogId, context.lease.tenantId]
        );
        if (catalogRows.length !== 1) invalid();
        let parsed: unknown;
        try {
          parsed = JSON.parse(catalogRows[0].representations_json);
        } catch {
          invalid();
        }
        if (!Array.isArray(parsed)) invalid();
        const found = (parsed as Array<Record<string, unknown>>).find(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            entry.id === target.rowId &&
            (entry.deleted_at === null || entry.deleted_at === undefined)
        );
        if (!found) invalid();
        rows = [
          {
            id: String(found.id),
            bucket_binding: String(found.bucket_binding),
            object_key: String(found.object_key),
            key_version:
              typeof found.key_version === 'number' ? found.key_version : Number(found.key_version),
            checksum_sha256:
              typeof found.checksum_sha256 === 'string' ? found.checksum_sha256 : null,
            total_bytes: typeof found.total_bytes === 'number' ? found.total_bytes : null,
          },
        ];
      } else {
        rows = await db.query<CatalogRow>(
          `SELECT p.id,p.bucket_binding,p.object_key,p.key_version,p.checksum_sha256,p.total_bytes
           FROM object_catalog_objects p JOIN object_catalog c ON c.id=p.catalog_id
           WHERE p.id=? AND c.tenant_id=? AND p.deleted_at IS NULL AND c.deleted_at IS NULL`,
          [target.rowId, context.lease.tenantId]
        );
      }
    } else if (kind === 'log_object') {
      rows = await db.query<CatalogRow>(
        `SELECT id,object_key,record_count,byte_count,checksum_sha256,encryption_scope,key_version
         FROM log_object_catalog WHERE object_kind != 'chunk_manifest' AND id=? AND tenant_key=? AND deleted_at IS NULL`,
        [target.rowId, tenantKey(source, input.targetTenantKey)]
      );
    } else {
      rows = await db.query<CatalogRow>(
        `SELECT id,manifest_object_key,checksum_sha256 FROM log_object_catalog
         WHERE object_kind='chunk_manifest' AND id=? AND tenant_key=?`,
        [target.rowId, tenantKey(source, input.targetTenantKey)]
      );
    }
    if (rows.length !== 1) invalid();
    return rows[0];
  };

  const holdObjectRowId = async (
    operationId: string,
    datasetId: string,
    recordId: string,
    sourceField: string
  ): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recordId));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `restored_hold_object:${operationId}:${datasetId}:${hex}:${sourceField}`;
  };

  const readHold = async (
    context: TenantBackupStepContext,
    planDigest: string,
    source: PortableR2ObjectChunk
  ): Promise<HoldObjectRow> => {
    const target = identity(source);
    if (target.family !== 'admin') invalid();
    const hold = holdContext(source);
    const db = await database(context, planDigest, target.family, target.databaseId);
    const rows = await db.query<HoldObjectRow>(
      `SELECT dataset_id,record_key AS record_id,sub_key AS source_field,
        bucket_binding AS source_bucket_binding,object_key AS source_object_ref,
        target_bucket_binding,target_object_key AS target_object_ref,
        object_version AS target_object_version,object_etag AS target_object_etag,
        checksum_sha256 AS target_plaintext_sha256,verified_sha256 AS target_stored_sha256,
        byte_count AS target_stored_byte_count,ordinal AS target_key_version
       FROM tenant_backup_artifacts
       WHERE artifact_kind='restored_hold_object' AND operation_id=? AND tenant_id=?
         AND dataset_id=? AND record_key=? AND sub_key=?`,
      [
        context.lease.operationId,
        context.lease.tenantId,
        hold.datasetId,
        hold.recordId,
        hold.sourceField,
      ]
    );
    if (rows.length !== 1) invalid();
    return rows[0];
  };

  return {
    async finalize(context, planDigest, datasetId, source, restored) {
      validate(context, planDigest, datasetId, source, restored);
      context.signal.throwIfAborted();
      const target = identity(source);
      const db = await database(context, planDigest, target.family, target.databaseId);
      const kind = catalogKind(source);
      if (kind === 'restore_hold_payload') {
        const hold = holdContext(source);
        const now = Date.now();
        const rowId = await holdObjectRowId(
          context.lease.operationId,
          hold.datasetId,
          hold.recordId,
          hold.sourceField
        );
        const result = await db.batch([
          {
            sql: `INSERT INTO tenant_backup_artifacts (
              id,tenant_id,artifact_kind,operation_id,dataset_id,record_key,sub_key,
              bucket_binding,object_key,target_bucket_binding,target_object_key,
              object_version,object_etag,checksum_sha256,
              verified_sha256,byte_count,ordinal,created_at,updated_at
            ) VALUES (?,?,'restored_hold_object',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT DO NOTHING`,
            params: [
              rowId,
              context.lease.tenantId,
              context.lease.operationId,
              hold.datasetId,
              hold.recordId,
              hold.sourceField,
              source.bucketBinding,
              source.objectKey,
              restored.bucketBinding,
              restored.objectKey,
              restored.version,
              restored.etag,
              source.objectSha256,
              restored.storedSha256,
              restored.storedBytes,
              restored.keyVersion,
              now,
              now,
            ],
          },
        ]);
        if (result.length !== 1 || !result[0]?.success) invalid();
        if (!matchesHold(await readHold(context, planDigest, source), source, restored)) invalid();
        context.signal.throwIfAborted();
        return;
      }
      let rows: CatalogRow[];
      if (kind === 'object_catalog_object') {
        if (target.family === 'admin') {
          const catalogId = contextString(source, 'catalogId');
          const catalogRows = await db.query<{
            primary_bucket_binding: string | null;
            primary_object_key: string | null;
            representations_json: string;
          }>(
            `SELECT primary_bucket_binding,primary_object_key,representations_json
             FROM object_catalog WHERE id=? AND tenant_id=? AND deleted_at IS NULL`,
            [catalogId, context.lease.tenantId]
          );
          if (catalogRows.length !== 1) invalid();
          let parsed: unknown;
          try {
            parsed = JSON.parse(catalogRows[0].representations_json);
          } catch {
            invalid();
          }
          if (!Array.isArray(parsed)) invalid();
          let updatedCount = 0;
          let updatedPrimary = false;
          const nextRepresentations = (parsed as Array<Record<string, unknown>>).map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid();
            if (
              entry.id === target.rowId &&
              (entry.deleted_at === null || entry.deleted_at === undefined) &&
              (entry.object_key === source.objectKey || entry.object_key === restored.objectKey)
            ) {
              updatedCount++;
              if (
                entry.representation === 'canonical' ||
                entry.object_index === 0 ||
                catalogRows[0].primary_object_key === source.objectKey ||
                catalogRows[0].primary_object_key === restored.objectKey
              ) {
                updatedPrimary = true;
              }
              return {
                ...entry,
                bucket_binding: restored.bucketBinding,
                object_key: restored.objectKey,
                key_version: restored.keyVersion ?? entry.key_version,
                checksum_sha256: restored.storedSha256,
                total_bytes: restored.storedBytes,
              };
            }
            return entry;
          });
          if (updatedCount !== 1) invalid();
          const nextPrimaryBucket = updatedPrimary
            ? restored.bucketBinding
            : catalogRows[0].primary_bucket_binding;
          const nextPrimaryKey = updatedPrimary
            ? restored.objectKey
            : catalogRows[0].primary_object_key;
          const adminCatalogUpdate = {
            sql: `UPDATE object_catalog
              SET primary_bucket_binding=?,primary_object_key=?,representations_json=?
              WHERE id=? AND tenant_id=? AND deleted_at IS NULL AND representations_json=?`,
            params: [
              nextPrimaryBucket,
              nextPrimaryKey,
              JSON.stringify(nextRepresentations),
              catalogId,
              context.lease.tenantId,
              catalogRows[0].representations_json,
            ],
          };
          const statements =
            source.sourceEncoding === 'sensitive_detail_record_v1'
              ? (() => {
                  if (restored.storedBytes < 2 || restored.keyVersion === null) invalid();
                  return [
                    adminCatalogUpdate,
                    {
                      sql: `UPDATE log_chunk_record_index SET object_key=?,content_encoding='none',
                        line_number=0,record_offset=0,record_length=?,key_version=?,checksum_sha256=?,
                        deleted_at=NULL
                        WHERE index_kind='sensitive_detail' AND record_id=? AND tenant_id=? AND object_class=?
                          AND status='committed' AND object_key IN (?,?)`,
                      params: [
                        restored.objectKey,
                        restored.storedBytes - 1,
                        restored.keyVersion,
                        restored.storedSha256,
                        catalogId,
                        context.lease.tenantId,
                        contextString(source, 'objectClass'),
                        source.objectKey,
                        restored.objectKey,
                      ],
                    },
                  ];
                })()
              : [adminCatalogUpdate];
          const results = await db.batch(statements);
          if (
            results.length !== statements.length ||
            results.some(({ success }) => !success) ||
            results.some(({ rowsAffected }) => rowsAffected !== 1)
          )
            invalid();
          rows = [await read(context, planDigest, source)];
        } else {
          const objectUpdate = {
            sql: `UPDATE object_catalog_objects AS p SET bucket_binding=?,object_key=?,
              key_version=coalesce(?,key_version),checksum_sha256=?,total_bytes=?
              WHERE p.id=? AND p.object_key IN (?,?) AND p.deleted_at IS NULL
                AND (? IS NULL OR p.catalog_id=?)
                AND EXISTS(SELECT 1 FROM object_catalog c WHERE c.id=p.catalog_id
                  AND c.tenant_id=? AND c.deleted_at IS NULL)`,
            params: [
              restored.bucketBinding,
              restored.objectKey,
              restored.keyVersion,
              restored.storedSha256,
              restored.storedBytes,
              target.rowId,
              source.objectKey,
              restored.objectKey,
              source.sourceEncoding === 'sensitive_detail_record_v1'
                ? contextString(source, 'catalogId')
                : null,
              source.sourceEncoding === 'sensitive_detail_record_v1'
                ? contextString(source, 'catalogId')
                : null,
              context.lease.tenantId,
            ],
          };
          if (source.sourceEncoding === 'sensitive_detail_record_v1') {
            if (restored.storedBytes < 2 || restored.keyVersion === null) invalid();
            const results = await db.batch([
              objectUpdate,
              {
                sql: `UPDATE sensitive_detail_chunk_index SET object_key=?,content_encoding='none',
                  line_number=0,byte_offset=0,byte_length=?,key_version=?,checksum_sha256=?,
                  deleted_at=NULL
                  WHERE catalog_id=? AND tenant_id=? AND object_class=?
                    AND object_key IN (?,?)`,
                params: [
                  restored.objectKey,
                  restored.storedBytes - 1,
                  restored.keyVersion,
                  restored.storedSha256,
                  contextString(source, 'catalogId'),
                  context.lease.tenantId,
                  contextString(source, 'objectClass'),
                  source.objectKey,
                  restored.objectKey,
                ],
              },
            ]);
            if (
              results.length !== 2 ||
              results.some(({ success }) => !success) ||
              results.some(({ rowsAffected }) => rowsAffected !== 1)
            )
              invalid();
            rows = [await read(context, planDigest, source)];
          } else {
            rows = await db.query<CatalogRow>(
              `${objectUpdate.sql}
               RETURNING id,bucket_binding,object_key,key_version,checksum_sha256,total_bytes`,
              objectUpdate.params
            );
          }
        }
      } else if (kind === 'log_object') {
        if (source.sourceEncoding === 'log_chunk_records_v1') {
          const logRecords = restored.logRecords ?? invalid();
          const logType = contextString(source, 'logType');
          const plane = contextString(source, 'plane');
          const chunkId = contextString(source, 'chunkId');
          const resolvedTenantKey = tenantKey(source, input.targetTenantKey);
          const recordStatements = buildMappedLogRecordUpdateStatements(
            db,
            logRecords,
            target.rowId,
            resolvedTenantKey,
            logType,
            plane,
            chunkId
          );
          const results = await db.batch([
            {
              sql: `UPDATE log_object_catalog SET object_key=?,record_count=?,byte_count=?,
                checksum_sha256=?,encryption_scope=?,key_version=?
                WHERE object_kind != 'chunk_manifest' AND id=? AND tenant_key=? AND log_type=? AND plane=?
                  AND object_key IN (?,?) AND deleted_at IS NULL`,
              params: [
                restored.objectKey,
                logRecords.length,
                restored.storedBytes,
                restored.storedSha256,
                restored.encryptionScope,
                restored.keyVersion,
                target.rowId,
                resolvedTenantKey,
                logType,
                plane,
                source.objectKey,
                restored.objectKey,
              ],
            },
            ...recordStatements,
            {
              sql: `UPDATE log_object_catalog SET status='repair_needed'
                WHERE object_kind='chunk_manifest' AND tenant_key=? AND log_type=? AND plane=? AND status='committed'`,
              params: [resolvedTenantKey, logType, plane],
            },
          ]);
          const updatedRecords = results
            .slice(1, 1 + recordStatements.length)
            .reduce((sum, item) => sum + (item.rowsAffected ?? 0), 0);
          if (
            results.length !== recordStatements.length + 2 ||
            results.some(({ success }) => !success) ||
            results[0]?.rowsAffected !== 1 ||
            updatedRecords !== logRecords.length
          )
            invalid();
          rows = [await read(context, planDigest, source)];
        } else {
          rows = await db.query<CatalogRow>(
            `UPDATE log_object_catalog SET object_key=?,byte_count=?,checksum_sha256=?,
               encryption_scope=coalesce(?,encryption_scope),key_version=coalesce(?,key_version)
             WHERE object_kind != 'chunk_manifest' AND id=? AND tenant_key=? AND object_key IN (?,?) AND deleted_at IS NULL
             RETURNING id,object_key,record_count,byte_count,checksum_sha256,encryption_scope,key_version`,
            [
              restored.objectKey,
              restored.storedBytes,
              restored.storedSha256,
              restored.encryptionScope,
              restored.keyVersion,
              target.rowId,
              tenantKey(source, input.targetTenantKey),
              source.objectKey,
              restored.objectKey,
            ]
          );
        }
      } else {
        rows = await db.query<CatalogRow>(
          `UPDATE log_object_catalog SET manifest_object_key=?,checksum_sha256=?
           WHERE object_kind='chunk_manifest' AND id=? AND tenant_key=? AND manifest_object_key IN (?,?)
           RETURNING id,manifest_object_key,checksum_sha256`,
          [
            restored.objectKey,
            restored.storedSha256,
            target.rowId,
            tenantKey(source, input.targetTenantKey),
            source.objectKey,
            restored.objectKey,
          ]
        );
      }
      if (rows.length !== 1 || !matches(kind, rows[0], restored)) invalid();
      if (!(await verifyLogRecords(db, source, target.rowId, restored, input.targetTenantKey)))
        invalid();
      if (!(await verifySensitiveDetail(db, target.family, context, source, restored))) invalid();
      context.signal.throwIfAborted();
    },
    async verify(context, planDigest, datasetId, source, restored) {
      validate(context, planDigest, datasetId, source, restored);
      context.signal.throwIfAborted();
      if (catalogKind(source) === 'restore_hold_payload')
        return matchesHold(await readHold(context, planDigest, source), source, restored);
      const target = identity(source);
      const db = await database(context, planDigest, target.family, target.databaseId);
      return (
        matches(catalogKind(source), await read(context, planDigest, source), restored) &&
        (await verifyLogRecords(db, source, target.rowId, restored, input.targetTenantKey)) &&
        (await verifySensitiveDetail(db, target.family, context, source, restored))
      );
    },
  };
}
