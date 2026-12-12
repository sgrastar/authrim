import type {
  LogChunkCatalogStore,
  LogChunkRecordIndexRow,
  LogObjectCatalogRow,
} from '@authrim/ar-lib-logging/chunks';
import { ensureDatabaseAdapter, type DatabaseAdapter, type DatabaseSource } from '../../db';

interface LogChunkManifestRowInput {
  id: string;
  tenantKey: string;
  logType: string;
  plane: string;
  bucketStartAt: number;
  bucketEndAt: number;
  shard: string;
  manifestObjectKey: string;
  chunkCount: number;
  recordCount: number;
  checksumSha256: string;
  status: 'pending' | 'committed' | 'repair_needed';
  createdAt: number;
  updatedAt: number;
}

interface LogChunkRecordIndexRowInput extends LogChunkRecordIndexRow {
  blockOffset?: number | null;
  blockLength?: number | null;
}

function optionalJson(value: Record<string, unknown> | undefined): string | null {
  return value ? JSON.stringify(value) : null;
}

export class SqlLogChunkCatalogStore implements LogChunkCatalogStore {
  private readonly adapter: DatabaseAdapter;

  constructor(db: DatabaseSource) {
    this.adapter = ensureDatabaseAdapter(db, 'logging-chunk-catalog');
  }

  async createPendingObject(row: LogObjectCatalogRow): Promise<boolean> {
    // Archived row chunks also fill the columns added by admin migration 047; other chunks keep
    // the original column list so that catalogs without those columns accept them.
    const archive = row.rowArchive;
    const result = await this.adapter.execute(
      `INSERT INTO log_object_catalog (
        id, tenant_key, log_type, plane, surface, object_key, object_kind, status,
        record_count, byte_count, checksum_sha256, compression, encryption_scope,
        key_version, created_at, updated_at, committed_at, deleted_at${
          archive
            ? ', source_table, chunk_id, first_event_at, last_event_at, max_expires_at, never_expires'
            : ''
        }
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${archive ? ', ?, ?, ?, ?, ?, ?' : ''})
      ON CONFLICT(id) DO NOTHING`,
      [
        row.id,
        row.tenantKey,
        row.logType,
        row.plane,
        row.surface ?? null,
        row.objectKey,
        row.objectKind,
        row.status,
        row.recordCount,
        row.byteCount,
        row.checksumSha256 ?? null,
        row.compression,
        row.encryptionScope ?? null,
        row.keyVersion ?? null,
        row.createdAt,
        row.createdAt,
        // committed_at is otherwise unused while status=pending, so it carries the bounded
        // writer lease without requiring a second coordination table or schema transition.
        row.status === 'pending' ? (row.claimLeaseUntil ?? null) : (row.committedAt ?? null),
        null,
        ...(archive
          ? [
              archive.sourceTable,
              archive.chunkId,
              archive.firstEventAt,
              archive.lastEventAt,
              archive.neverExpires ? null : archive.maxExpiresAt,
              archive.neverExpires ? 1 : 0,
            ]
          : []),
      ]
    );
    // Only an explicit conflict result loses the claim. Some compatible executors do not expose
    // affected-row metadata, so preserve their historical single-writer behavior.
    return result.rowsAffected !== 0;
  }

  async getObject(id: string): Promise<LogObjectCatalogRow | null> {
    const row = await this.adapter.queryOne<{
      id: string;
      tenant_key: string;
      log_type: LogObjectCatalogRow['logType'];
      plane: LogObjectCatalogRow['plane'];
      surface: string | null;
      object_key: string;
      object_kind: 'chunk';
      status: LogObjectCatalogRow['status'];
      record_count: number | string;
      byte_count: number | string;
      checksum_sha256: string | null;
      compression: LogObjectCatalogRow['compression'];
      encryption_scope: string | null;
      key_version: number | string | null;
      created_at: number | string;
      committed_at: number | string | null;
    }>(
      `SELECT id, tenant_key, log_type, plane, surface, object_key, object_kind, status,
              record_count, byte_count, checksum_sha256, compression, encryption_scope,
              key_version, created_at, committed_at
       FROM log_object_catalog
       WHERE id = ?`,
      [id]
    );
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      tenantKey: row.tenant_key,
      logType: row.log_type,
      plane: row.plane,
      surface: row.surface ?? undefined,
      objectKey: row.object_key,
      objectKind: row.object_kind,
      status: row.status,
      recordCount: Number(row.record_count),
      byteCount: Number(row.byte_count),
      checksumSha256: row.checksum_sha256 ?? undefined,
      compression: row.compression,
      encryptionScope: row.encryption_scope ?? undefined,
      keyVersion: row.key_version === null ? undefined : Number(row.key_version),
      createdAt: Number(row.created_at),
      committedAt:
        row.status === 'committed' && row.committed_at !== null
          ? Number(row.committed_at)
          : undefined,
      claimLeaseUntil:
        // See createPendingObject: for pending rows this column is the writer lease deadline.
        row.status === 'pending' && row.committed_at !== null
          ? Number(row.committed_at)
          : undefined,
    };
  }

  async reclaimOrphanObject(id: string, claimLeaseUntil: number): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE log_object_catalog
       SET status = 'pending',
           checksum_sha256 = NULL,
           committed_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'orphan_candidate'`,
      [claimLeaseUntil, claimLeaseUntil, id]
    );
    return result.rowsAffected > 0;
  }

  async reclaimExpiredPendingObject(
    id: string,
    now: number,
    claimLeaseUntil: number
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE log_object_catalog
       SET committed_at = ?,
           updated_at = ?
       WHERE id = ?
         AND status = 'pending'
         AND (committed_at IS NULL OR committed_at <= ?)`,
      [claimLeaseUntil, now, id, now]
    );
    return result.rowsAffected > 0;
  }

  async createPendingRecordIndexes(rows: LogChunkRecordIndexRow[]): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    await this.adapter.batch(
      rows.map((row) => {
        const input = row as LogChunkRecordIndexRowInput;
        return {
          sql: `INSERT INTO log_chunk_record_index (
          index_kind, record_id, tenant_key, log_type, plane, surface, object_catalog_id, chunk_id,
          line_number, block_offset, block_length, record_offset, record_length,
          event_at, index_profile, indexed_fields, status, created_at
        ) VALUES ('log_record', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(index_kind, tenant_key, log_type, plane, record_id) DO UPDATE SET
          surface = excluded.surface,
          object_catalog_id = excluded.object_catalog_id,
          chunk_id = excluded.chunk_id,
          line_number = excluded.line_number,
          block_offset = excluded.block_offset,
          block_length = excluded.block_length,
          record_offset = excluded.record_offset,
          record_length = excluded.record_length,
          event_at = excluded.event_at,
          index_profile = excluded.index_profile,
          indexed_fields = excluded.indexed_fields,
          status = 'pending',
          created_at = excluded.created_at
        WHERE log_chunk_record_index.status = 'deleted'`,
          params: [
            row.recordId,
            row.tenantKey,
            row.logType,
            row.plane,
            row.surface ?? null,
            row.objectCatalogId,
            row.chunkId,
            row.lineNumber,
            input.blockOffset ?? null,
            input.blockLength ?? null,
            row.recordOffset,
            row.recordLength,
            row.eventAt,
            row.indexProfile,
            optionalJson(row.indexedFields),
            row.status,
            row.createdAt,
          ],
        };
      })
    );
  }

  async upsertManifest(row: LogChunkManifestRowInput): Promise<void> {
    const update = await this.adapter.execute(
      `UPDATE log_object_catalog
       SET bucket_end_at = ?,
           object_key = ?,
           chunk_count = ?,
           record_count = ?,
           checksum_sha256 = ?,
           status = ?,
           updated_at = ?
       WHERE object_kind = 'chunk_manifest'
         AND tenant_key = ?
         AND log_type = ?
         AND plane = ?
         AND bucket_start_at = ?
         AND shard = ?`,
      [
        row.bucketEndAt,
        row.manifestObjectKey,
        row.chunkCount,
        row.recordCount,
        row.checksumSha256,
        row.status,
        row.updatedAt,
        row.tenantKey,
        row.logType,
        row.plane,
        row.bucketStartAt,
        row.shard,
      ]
    );

    if (update.rowsAffected > 0) {
      return;
    }

    await this.adapter.execute(
      `INSERT INTO log_object_catalog (
        id, object_kind, tenant_key, log_type, plane, bucket_start_at, bucket_end_at, shard,
        object_key, chunk_count, record_count, byte_count, checksum_sha256, status,
        created_at, updated_at
      ) VALUES (?, 'chunk_manifest', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      ON CONFLICT (tenant_key, log_type, plane, bucket_start_at, shard)
      WHERE object_kind = 'chunk_manifest'
      DO UPDATE SET
        bucket_end_at = excluded.bucket_end_at,
        object_key = excluded.object_key,
        chunk_count = excluded.chunk_count,
        record_count = excluded.record_count,
        checksum_sha256 = excluded.checksum_sha256,
        status = excluded.status,
        updated_at = excluded.updated_at`,
      [
        row.id,
        row.tenantKey,
        row.logType,
        row.plane,
        row.bucketStartAt,
        row.bucketEndAt,
        row.shard,
        row.manifestObjectKey,
        row.chunkCount,
        row.recordCount,
        row.checksumSha256,
        row.status,
        row.createdAt,
        row.updatedAt,
      ]
    );
  }

  async commitObject(
    id: string,
    update: { byteCount: number; checksumSha256: string; committedAt: number }
  ): Promise<void> {
    await this.adapter.execute(
      `UPDATE log_object_catalog
       SET status = 'committed',
           byte_count = ?,
           checksum_sha256 = ?,
           committed_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      [update.byteCount, update.checksumSha256, update.committedAt, update.committedAt, id]
    );
  }

  async commitRecordIndexes(objectCatalogId: string): Promise<void> {
    await this.adapter.execute(
      `UPDATE log_chunk_record_index
       SET status = 'committed'
       WHERE object_catalog_id = ? AND index_kind = 'log_record' AND status = 'pending'`,
      [objectCatalogId]
    );
  }

  async markObjectOrphanCandidate(id: string, failedAt: number): Promise<void> {
    await this.adapter.execute(
      `UPDATE log_object_catalog
       SET status = 'orphan_candidate',
           committed_at = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      [failedAt, failedAt, id]
    );
    await this.adapter.execute(
      `UPDATE log_chunk_record_index
       SET status = 'deleted'
       WHERE object_catalog_id = ? AND index_kind = 'log_record' AND status = 'pending'`,
      [id]
    );
  }
}
