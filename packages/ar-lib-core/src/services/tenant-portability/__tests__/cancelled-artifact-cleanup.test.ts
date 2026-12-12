import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import { cleanupCancelledTenantBackupArtifactPage } from '../cancelled-artifact-cleanup';
import type { TenantBackupStepContext } from '../operation-executor';
import { TenantBackupOperationStore } from '../operation-store';

let sql: DatabaseSync;
let database: Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
let context: TenantBackupStepContext;
let now: number;
const objects = new Set<string>();

beforeEach(async () => {
  sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  for (const stmt of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    sql.exec(stmt);
  database = {
    async queryOne<T>(statement: string, params: unknown[] = []) {
      return (sql.prepare(statement).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
    },
    async execute(statement: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(sql.prepare(statement).run(...(params as SQLInputValue[])).changes),
      };
    },
  };
  const store = new TenantBackupOperationStore(database);
  await store.create({
    id: 'export-a',
    tenantId: 'tenant-a',
    kind: 'export',
    idempotencyKey: 'request-a',
    requestDigest: 'ab'.repeat(32),
    actorId: 'admin-a',
    now: 100,
  });
  const running = await store.claim('tenant-a', 'export-a', 'writer', 101);
  sql
    .prepare(
      `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,operation_id,fencing_token,state,created_at,updated_at,part_count,byte_count)
       VALUES (?,?,'export_attempt',?,?,'sealed',?,?,?,?)`
    )
    .run('attempt-a', 'tenant-a', 'export-a', running!.fencing_token, 102, 102, 33, 33);
  for (let ordinal = 0; ordinal < 33; ordinal += 1) {
    const key = `tenant-backup-staging/attempt-a/${ordinal}/cipher`;
    objects.add(key);
    sql
      .prepare(
        `INSERT INTO tenant_backup_artifacts
          (id,tenant_id,artifact_kind,operation_id,parent_artifact_id,ordinal,secondary_ordinal,object_key,byte_count,checksum_sha256,created_at,updated_at)
         VALUES (?,?,'export_part',?,?,?,1,?,?,?,102,102)`
      )
      .run(
        `export_part:attempt-a:${ordinal}`,
        'tenant-a',
        'export-a',
        'attempt-a',
        ordinal,
        key,
        1,
        'ab'.repeat(32)
      );
  }
  sql
    .prepare(
      `UPDATE tenant_backup_operations
       SET published_attempt_id=?,publication_expires_at=?,publication_json=?
       WHERE id='export-a'`
    )
    .run(
      'attempt-a',
      604800103,
      JSON.stringify({
        attempt_id: 'attempt-a',
        inventory_digest: 'ab'.repeat(32),
        published_at: 103,
        expires_at: 604800103,
      })
    );
  sql
    .prepare(
      `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,operation_id,parent_artifact_id,record_key,ordinal,byte_count,secondary_ordinal,payload_text,created_at,updated_at)
       VALUES ('cipher_stream:attempt-a','tenant-a','cipher_stream','export-a','attempt-a',?,101,101,1,NULL,102,102)`
    )
    .run('ab'.repeat(125));
  for (let sequence = 0; sequence < 101; sequence += 1)
    sql
      .prepare(
        `INSERT INTO tenant_backup_artifacts
          (id,tenant_id,artifact_kind,operation_id,parent_artifact_id,ordinal,secondary_ordinal,checksum_sha256,byte_count,payload_text,created_at,updated_at)
         VALUES (?,'tenant-a','cipher_frame','export-a','attempt-a',?,?,?,?,?,102,102)`
      )
      .run(
        `cipher_frame:attempt-a:${sequence}`,
        sequence,
        sequence === 100 ? 2 : 1,
        'ab'.repeat(32),
        1,
        '{}'
      );
  await store.requestCancel('tenant-a', 'export-a', 104);
  const cancelling = await store.claimCancellation('tenant-a', 'export-a', 'cleaner', 105);
  now = 106;
  context = {
    operation: Object.freeze({ ...cancelling! }),
    lease: Object.freeze({
      tenantId: 'tenant-a',
      operationId: 'export-a',
      owner: 'cleaner',
      fencingToken: cancelling!.fencing_token,
    }),
    signal: new AbortController().signal,
  };
});

afterEach(() => sql.close());

const bucket = {
  async head(key: string) {
    return objects.has(key) ? {} : null;
  },
  async delete(key: string) {
    objects.delete(key);
  },
};

it('removes only the cancelled operation ciphertext in bounded retryable pages', async () => {
  expect(
    await cleanupCancelledTenantBackupArtifactPage({ database, bucket, context, now: () => now })
  ).toEqual({ done: false, objectsRemoved: 32 });
  expect(objects.size).toBe(1);
  expect(
    sql
      .prepare("SELECT count(*) n FROM tenant_backup_artifacts WHERE artifact_kind='cipher_frame'")
      .get()?.n
  ).toBe(1);

  expect(
    await cleanupCancelledTenantBackupArtifactPage({ database, bucket, context, now: () => now })
  ).toEqual({ done: false, objectsRemoved: 1 });
  expect(objects.size).toBe(0);
  expect(
    sql
      .prepare(
        "SELECT count(*) n FROM tenant_backup_artifacts WHERE artifact_kind='export_attempt'"
      )
      .get()?.n
  ).toBe(0);
  expect(
    sql
      .prepare("SELECT published_attempt_id FROM tenant_backup_operations WHERE id='export-a'")
      .get()
  ).toEqual({ published_attempt_id: null });
  expect(
    await cleanupCancelledTenantBackupArtifactPage({ database, bucket, context, now: () => now })
  ).toEqual({ done: true, objectsRemoved: 0 });
  expect(sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('retains the receipt when deletion is uncertain and rejects a stale cleanup lease', async () => {
  const uncertain = {
    ...bucket,
    async delete() {
      throw new Error('lost response');
    },
  };
  await expect(
    cleanupCancelledTenantBackupArtifactPage({
      database,
      bucket: uncertain,
      context,
      now: () => now,
    })
  ).rejects.toThrow('lost response');
  expect(
    sql
      .prepare("SELECT count(*) n FROM tenant_backup_artifacts WHERE artifact_kind='export_part'")
      .get()?.n
  ).toBe(33);

  now = 700_000;
  await expect(
    cleanupCancelledTenantBackupArtifactPage({ database, bucket, context, now: () => now })
  ).rejects.toThrow('backup_artifact_cleanup_fenced');
  expect(objects.size).toBe(33);
});
