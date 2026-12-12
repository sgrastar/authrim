import type { DatabaseAdapter } from '../../db/adapter';

/** Retains expiry evidence until every object and nonce receipt has been removed. */
export async function cleanupExpiredTenantBackupArtifact(input: {
  database: Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
  bucket: { delete(key: string): Promise<void> };
  now: number;
}): Promise<{ objectsRemoved: number }> {
  if (!Number.isSafeInteger(input.now) || input.now < 0)
    throw new Error('backup_cleanup_invalid_time');
  const db = input.database;
  const attempt = await db.queryOne<{ id: string; tenant_id: string }>(
    `UPDATE tenant_backup_artifacts SET state='deleting',updated_at=? WHERE id=(
      SELECT a.id FROM tenant_backup_artifacts a
      LEFT JOIN tenant_backup_operations o
        ON o.published_attempt_id=a.id AND o.tenant_id=a.tenant_id
      WHERE a.artifact_kind='export_attempt'
        AND ((o.publication_expires_at<=? AND a.state IN ('sealed','deleting'))
          OR (a.state='deleting' AND o.published_attempt_id IS NULL))
      ORDER BY COALESCE(o.publication_expires_at,0),a.id LIMIT 1
    ) AND artifact_kind='export_attempt' RETURNING id,tenant_id`,
    [input.now, input.now]
  );
  if (!attempt) return { objectsRemoved: 0 };
  let objectsRemoved = 0;
  for (let i = 0; i < 32; i++) {
    const part = await db.queryOne<{ ordinal: number; object_key: string }>(
      `SELECT ordinal,object_key FROM tenant_backup_artifacts
       WHERE artifact_kind='export_part' AND parent_artifact_id=? AND tenant_id=?
       ORDER BY ordinal LIMIT 1`,
      [attempt.id, attempt.tenant_id]
    );
    if (!part) break;
    if (!part.object_key.startsWith(`tenant-backup-staging/${attempt.id}/${part.ordinal}/`))
      throw new Error('backup_cleanup_invalid_object');
    await input.bucket.delete(part.object_key);
    await db.execute(
      `DELETE FROM tenant_backup_artifacts
       WHERE artifact_kind='export_part' AND parent_artifact_id=? AND tenant_id=?
         AND ordinal=? AND object_key=?`,
      [attempt.id, attempt.tenant_id, part.ordinal, part.object_key]
    );
    objectsRemoved++;
  }
  await db.execute(
    `DELETE FROM tenant_backup_artifacts
     WHERE artifact_kind='cipher_frame' AND parent_artifact_id=? AND ordinal IN (
       SELECT ordinal FROM tenant_backup_artifacts
       WHERE artifact_kind='cipher_frame' AND parent_artifact_id=? ORDER BY ordinal LIMIT 100
     )`,
    [attempt.id, attempt.id]
  );
  await db.execute(
    `DELETE FROM tenant_backup_artifacts
     WHERE artifact_kind='export_spill' AND parent_artifact_id=? AND id IN (
       SELECT id FROM tenant_backup_artifacts
       WHERE artifact_kind='export_spill' AND parent_artifact_id=? ORDER BY id LIMIT 100
     )`,
    [attempt.id, attempt.id]
  );
  await db.execute(
    `DELETE FROM tenant_backup_operation_datasets
     WHERE entry_kind='export_dataset' AND session_or_attempt_id=? AND id IN (
       SELECT id FROM tenant_backup_operation_datasets
       WHERE entry_kind='export_dataset' AND session_or_attempt_id=? ORDER BY id LIMIT 100
     )`,
    [attempt.id, attempt.id]
  );
  await db.execute(
    `DELETE FROM tenant_backup_artifacts
     WHERE artifact_kind='cipher_stream' AND parent_artifact_id=? AND tenant_id=?
       AND NOT EXISTS (
         SELECT 1 FROM tenant_backup_artifacts
         WHERE artifact_kind='cipher_frame' AND parent_artifact_id=?
       )`,
    [attempt.id, attempt.tenant_id, attempt.id]
  );
  await db.execute(
    `UPDATE tenant_backup_operations
     SET published_attempt_id=NULL,publication_expires_at=NULL,publication_json=NULL
     WHERE published_attempt_id=? AND tenant_id=? AND publication_expires_at<=?
       AND NOT EXISTS (
         SELECT 1 FROM tenant_backup_artifacts
         WHERE artifact_kind IN ('export_part','cipher_stream','cipher_frame','export_spill')
           AND parent_artifact_id=?
       )`,
    [attempt.id, attempt.tenant_id, input.now, attempt.id]
  );
  await db.execute(
    `DELETE FROM tenant_backup_artifacts
     WHERE artifact_kind='export_attempt' AND id=? AND tenant_id=? AND state='deleting'
       AND NOT EXISTS (
         SELECT 1 FROM tenant_backup_operations WHERE published_attempt_id=?
       )
       AND NOT EXISTS (
         SELECT 1 FROM tenant_backup_artifacts
         WHERE artifact_kind IN ('export_part','cipher_stream','cipher_frame','export_spill')
           AND parent_artifact_id=?
       )
       AND NOT EXISTS (
         SELECT 1 FROM tenant_backup_operation_datasets
         WHERE entry_kind='export_dataset' AND session_or_attempt_id=?
       )`,
    [attempt.id, attempt.tenant_id, attempt.id, attempt.id, attempt.id]
  );
  return { objectsRemoved };
}
