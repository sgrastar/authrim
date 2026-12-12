import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { expect, it } from 'vitest';
import { cleanupExpiredTenantBackupArtifact } from '../expired-artifact-cleanup';
import type { DatabaseAdapter } from '../../../db/adapter';

it('expires only due artifacts, bounds work and resumes uncertain deletes and metadata interruption', async () => {
  const sql = new DatabaseSync(':memory:');
  try {
    sql.exec('PRAGMA foreign_keys=ON');
    for (const stmt of readCurrentStreamSql(
      new URL('../../../../../../migrations/admin/d1/', import.meta.url)
    ))
      sql.exec(stmt);
    const database: Pick<DatabaseAdapter, 'queryOne' | 'execute'> = {
      async queryOne<T>(statement: string, params: unknown[] = []) {
        return (sql.prepare(statement).get(...(params as SQLInputValue[])) as T) ?? null;
      },
      async execute(statement: string, params: unknown[] = []) {
        return {
          success: true,
          rowsAffected: Number(sql.prepare(statement).run(...(params as SQLInputValue[])).changes),
        };
      },
    };
    const { TenantBackupOperationStore } = await import('../operation-store');
    const store = new TenantBackupOperationStore(database);
    for (const id of ['due', 'future', 'unpublished']) {
      await store.create({
        id,
        tenantId: 't',
        kind: 'export',
        actorId: 'a',
        idempotencyKey: id,
        requestDigest: 'ab'.repeat(32),
        now: 0,
      });
      sql
        .prepare(
          `INSERT INTO tenant_backup_artifacts
            (id,tenant_id,artifact_kind,operation_id,fencing_token,state,created_at,updated_at,part_count,byte_count)
           VALUES (?,?,'export_attempt',?,1,'sealed',0,0,33,33)`
        )
        .run(id, 't', id);
      if (id !== 'unpublished') {
        const publishedAt = id === 'due' ? 0 : 1;
        const expiresAt = id === 'due' ? 604800000 : 604800001;
        sql
          .prepare(
            `UPDATE tenant_backup_operations
             SET published_attempt_id=?,publication_expires_at=?,publication_json=?
             WHERE id=?`
          )
          .run(
            id,
            expiresAt,
            JSON.stringify({
              attempt_id: id,
              inventory_digest: 'ab'.repeat(32),
              published_at: publishedAt,
              expires_at: expiresAt,
            }),
            id
          );
      }
    }
    for (let i = 0; i < 33; i++)
      sql
        .prepare(
          `INSERT INTO tenant_backup_artifacts
            (id,tenant_id,artifact_kind,operation_id,parent_artifact_id,ordinal,secondary_ordinal,object_key,byte_count,checksum_sha256,created_at,updated_at)
           VALUES (?,?,'export_part','due',?,?,1,?,?,?,0,0)`
        )
        .run(
          `export_part:due:${i}`,
          't',
          'due',
          i,
          `tenant-backup-staging/due/${i}/cipher`,
          1,
          'ab'.repeat(32)
        );
    let uncertain = true;
    const deleted = new Set<string>();
    const bucket = {
      async delete(key: string) {
        deleted.add(key);
        if (uncertain) {
          uncertain = false;
          throw new Error('lost response');
        }
      },
    };
    expect(await cleanupExpiredTenantBackupArtifact({ database, bucket, now: 604799999 })).toEqual({
      objectsRemoved: 0,
    });
    await expect(
      cleanupExpiredTenantBackupArtifact({ database, bucket, now: 604800000 })
    ).rejects.toThrow('lost response');
    expect(
      sql
        .prepare("SELECT count(*) n FROM tenant_backup_artifacts WHERE artifact_kind='export_part'")
        .get()?.n
    ).toBe(33);
    expect(await cleanupExpiredTenantBackupArtifact({ database, bucket, now: 604800000 })).toEqual({
      objectsRemoved: 32,
    });
    const interrupted = {
      ...database,
      async execute(statement: string, params?: unknown[]) {
        if (
          statement.includes('DELETE FROM tenant_backup_artifacts') &&
          statement.includes("artifact_kind='export_attempt'")
        )
          throw new Error('interrupted');
        return database.execute(statement, params);
      },
    };
    await expect(
      cleanupExpiredTenantBackupArtifact({ database: interrupted, bucket, now: 604800000 })
    ).rejects.toThrow('interrupted');
    await cleanupExpiredTenantBackupArtifact({ database, bucket, now: 604800000 });
    expect(deleted.size).toBe(33);
    expect(
      sql
        .prepare(
          "SELECT id FROM tenant_backup_artifacts WHERE artifact_kind='export_attempt' ORDER BY id"
        )
        .all()
        .map((row) => row.id)
    ).toEqual(['future', 'unpublished']);
    expect(sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    sql.close();
  }
});
