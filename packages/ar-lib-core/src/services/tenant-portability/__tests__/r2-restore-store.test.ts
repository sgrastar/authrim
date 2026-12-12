import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import { TenantBackupR2RestoreStore } from '../r2-restore-store';

let database: DatabaseSync;
let store: TenantBackupR2RestoreStore;

const owner = {
  operationId: 'operation-a',
  tenantId: 'tenant-a',
  leaseOwner: 'worker-a',
  fencingToken: 1,
  datasetId: 'artifacts.object_catalog_bodies' as const,
  objectId: 'core:object-a',
};
const chunk = {
  tenantId: 'tenant-a',
  objectId: 'core:object-a',
  bucketBinding: 'IMPORT_ARTIFACTS' as const,
  objectKey: 'source/tenant-a/input.csv',
  sourceEncoding: 'plaintext' as const,
  objectSha256: 'a'.repeat(64),
  totalBytes: 3,
  chunkIndex: 0,
  chunkCount: 1,
  chunkSha256: 'b'.repeat(64),
  bytes: Uint8Array.from([1, 2, 3]),
  context: { tenantId: 'tenant-a', catalogId: 'catalog-a' },
  httpMetadata: { contentType: 'text/csv' },
  customMetadata: { tenant: 'tenant-a' },
};

beforeEach(() => {
  database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys=ON');
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    database.exec(sql);
  database
    .prepare(
      `INSERT INTO tenant_backup_operations(
        id,tenant_id,kind,idempotency_key,request_digest,state,phase,created_by,
        created_at,updated_at,fencing_token,lease_owner,lease_expires_at
      ) VALUES (?,?,?,?,?,'running','restore_other_stores','admin-a',100,100,1,'worker-a',1000)`
    )
    .run('operation-a', 'tenant-a', 'import', 'request-a', 'c'.repeat(64));
  const adapter: Pick<DatabaseAdapter, 'query' | 'queryOne'> = {
    async query<T>(sql: string, params: unknown[] = []) {
      return database.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (database.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
    },
  };
  store = new TenantBackupR2RestoreStore(adapter);
});

afterEach(() => database.close());

describe('tenant backup R2 restore store', () => {
  it('pins target identity, immutable chunks and completion evidence across retries', async () => {
    const target = {
      writeMode: 'multipart' as const,
      targetBucketBinding: 'IMPORT_ARTIFACTS' as const,
      targetObjectKey: 'restored/tenant-a/operation-a/input.csv',
      now: 101,
    };
    await store.create(owner, { chunk, ...target });
    await store.create(owner, { chunk, ...target, now: 102 });
    await store.attachMultipart(owner, 'multipart-a', 103);
    await store.attachMultipart(owner, 'multipart-a', 104);
    await store.acknowledgePart(owner, {
      chunkIndex: 0,
      byteCount: 3,
      sha256: chunk.chunkSha256,
      targetPartEtag: 'part-etag-a',
      now: 105,
    });
    await store.acknowledgePart(owner, {
      chunkIndex: 0,
      byteCount: 3,
      sha256: chunk.chunkSha256,
      targetPartEtag: 'part-etag-a',
      now: 106,
    });

    const prepared = await store.prepareCompletion(owner, 107);
    expect(prepared.object.state).toBe('completing');
    expect(prepared.parts).toEqual([
      {
        chunk_index: 0,
        byte_count: 3,
        chunk_sha256: chunk.chunkSha256,
        target_part_etag: 'part-etag-a',
        staging_object_key: null,
      },
    ]);
    const completed = await store.markCompleted(owner, {
      version: 'version-a',
      etag: 'etag-a',
      storedSha256: chunk.objectSha256,
      targetKeyVersion: null,
      targetEncryptionScope: null,
      now: 108,
    });
    expect(completed.state).toBe('completed');
    await expect(
      store.markCompleted(owner, {
        version: 'version-a',
        etag: 'etag-a',
        storedSha256: chunk.objectSha256,
        targetKeyVersion: null,
        targetEncryptionScope: null,
        now: 109,
      })
    ).resolves.toMatchObject({ state: 'completed' });

    await expect(
      store.markCompleted(owner, {
        version: 'version-b',
        etag: 'etag-a',
        storedSha256: chunk.objectSha256,
        targetKeyVersion: null,
        targetEncryptionScope: null,
        now: 110,
      })
    ).rejects.toThrow('backup_r2_restore_store_invalid');
    database
      .prepare(
        "UPDATE tenant_backup_artifacts SET target_object_key='changed' WHERE artifact_kind='object_restore'"
      )
      .run();
    await expect(store.create(owner, { chunk, ...target, now: 110 })).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );
    database
      .prepare(
        "UPDATE tenant_backup_artifacts SET state='uploading' WHERE artifact_kind='object_restore'"
      )
      .run();
    database
      .prepare(
        "UPDATE tenant_backup_artifacts SET checksum_sha256='d' || substr(checksum_sha256,2) WHERE artifact_kind='object_restore_part'"
      )
      .run();
    await expect(
      store.acknowledgePart(owner, {
        chunkIndex: 0,
        byteCount: 3,
        sha256: chunk.chunkSha256,
        targetPartEtag: 'part-etag-a',
        now: 111,
      })
    ).rejects.toThrow('backup_r2_restore_store_invalid');
  });

  it('rejects target reuse, conflicting retry and an incomplete object', async () => {
    await expect(
      store.create(owner, {
        chunk,
        writeMode: 'multipart',
        targetBucketBinding: 'IMPORT_ARTIFACTS',
        targetObjectKey: chunk.objectKey,
        now: 101,
      })
    ).rejects.toThrow('backup_r2_restore_store_invalid');
    await store.create(owner, {
      chunk,
      writeMode: 'multipart',
      targetBucketBinding: 'IMPORT_ARTIFACTS',
      targetObjectKey: 'restored/tenant-a/input.csv',
      now: 102,
    });
    await expect(
      store.create(owner, {
        chunk: { ...chunk, objectSha256: 'd'.repeat(64) },
        writeMode: 'multipart',
        targetBucketBinding: 'IMPORT_ARTIFACTS',
        targetObjectKey: 'restored/tenant-a/input.csv',
        now: 103,
      })
    ).rejects.toThrow('backup_r2_restore_store_invalid');
    await store.attachMultipart(owner, 'multipart-a', 104);
    await expect(store.prepareCompletion(owner, 105)).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );

    database
      .prepare(
        "UPDATE tenant_backup_operations SET state='failed',lease_owner=NULL,lease_expires_at=NULL"
      )
      .run();
    await expect(
      store.create(
        { ...owner, objectId: 'core:object-b' },
        {
          chunk: { ...chunk, objectId: 'core:object-b' },
          writeMode: 'multipart',
          targetBucketBinding: 'IMPORT_ARTIFACTS',
          targetObjectKey: 'restored/tenant-a/input-b.csv',
          now: 106,
        }
      )
    ).rejects.toThrow('backup_r2_restore_store_invalid');
  });

  it('supports staged empty objects and rejects a stale fencing token', async () => {
    const stagedOwner = { ...owner, objectId: 'core:object-empty' };
    const stagedChunk = {
      ...chunk,
      objectId: stagedOwner.objectId,
      objectKey: 'source/tenant-a/empty',
      objectSha256: 'd'.repeat(64),
      totalBytes: 0,
      chunkSha256: 'd'.repeat(64),
      bytes: new Uint8Array(),
    };
    await store.create(stagedOwner, {
      chunk: stagedChunk,
      writeMode: 'staged',
      targetBucketBinding: 'IMPORT_ARTIFACTS',
      targetObjectKey: 'restored/tenant-a/empty',
      now: 101,
    });
    await expect(store.attachMultipart(stagedOwner, 'multipart-a', 102)).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );
    await store.beginStaging(stagedOwner, 103);
    await store.acknowledgePart(stagedOwner, {
      chunkIndex: 0,
      byteCount: 0,
      sha256: stagedChunk.chunkSha256,
      stagingObjectKey: 'staging/operation-a/object-empty/0',
      now: 104,
    });
    await expect(store.prepareCompletion(stagedOwner, 105)).resolves.toMatchObject({
      object: { state: 'completing', write_mode: 'staged', multipart_id: null },
    });
    await expect(store.get({ ...stagedOwner, fencingToken: 2 }, 106)).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );
  });

  it('requires immutable rebuilt log record locations before completion', async () => {
    const logOwner = {
      ...owner,
      datasetId: 'logs.archive_object_bodies' as const,
      objectId: 'core:log-a',
    };
    const logChunk = {
      ...chunk,
      objectId: logOwner.objectId,
      objectKey: 'source/tenant-a/log-a',
      sourceEncoding: 'log_chunk_records_v1' as const,
      bucketBinding: 'AUDIT_ARCHIVE' as const,
    };
    await store.create(logOwner, {
      chunk: logChunk,
      writeMode: 'staged',
      targetBucketBinding: 'AUDIT_ARCHIVE',
      targetObjectKey: 'restored/tenant-a/log-a',
      now: 101,
    });
    await store.beginStaging(logOwner, 102);
    await store.acknowledgePart(logOwner, {
      chunkIndex: 0,
      byteCount: 3,
      sha256: logChunk.chunkSha256,
      stagingObjectKey: 'staging/log-a/0',
      now: 103,
    });
    await store.prepareCompletion(logOwner, 104);
    await expect(
      store.markCompleted(logOwner, {
        version: 'version-a',
        etag: 'etag-a',
        storedSha256: logChunk.objectSha256,
        targetKeyVersion: 2,
        targetEncryptionScope: 'tenant-log-archive',
        now: 105,
      })
    ).rejects.toThrow('backup_r2_restore_store_invalid');

    const locations = [
      {
        recordId: 'record-a',
        sourceMetadataSha256: 'e'.repeat(64),
        lineNumber: 0,
        blockOffset: 0,
        blockLength: 44,
        recordOffset: 0,
        recordLength: 12,
      },
    ];
    await store.saveLogRecords(logOwner, locations, 106);
    await store.saveLogRecords(logOwner, locations, 107);
    await expect(store.loadLogRecords(logOwner, 108)).resolves.toEqual(locations);
    await expect(
      store.markCompleted(logOwner, {
        version: 'version-a',
        etag: 'etag-a',
        storedSha256: logChunk.objectSha256,
        targetKeyVersion: 2,
        targetEncryptionScope: 'tenant-log-archive',
        now: 109,
      })
    ).resolves.toMatchObject({ state: 'completed' });
    await expect(store.saveLogRecords(logOwner, locations, 110)).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );
    database
      .prepare(
        `UPDATE tenant_backup_artifacts
         SET payload_text=json('[{"recordId":"changed"}]')
         WHERE artifact_kind='object_restore' AND record_key='core:log-a'`
      )
      .run();
    await expect(store.loadLogRecords(logOwner, 110)).rejects.toThrow(
      'backup_r2_restore_store_invalid'
    );
  });
});
