import type { DatabaseAdapter } from '../../db/adapter';
import { resolveSqliteSnapshotBoundaryBackend } from './snapshot-boundary-table';

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
function identity(snapshotId: string, tenantId: string): void {
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(snapshotId) || !/^[A-Za-z0-9_.:-]{1,256}$/.test(tenantId))
    throw new Error('backup_snapshot_cleanup_invalid_identity');
}
/**
 * Terminal transition for one authorized resource/snapshot. The coordinator must first persist its
 * cancellation or durable artifact receipt and validate cleanup ownership. IDs must never be reused.
 * Invalid snapshots cannot resume reads or collect more preimages through capture triggers.
 */
export async function invalidateSqliteBackupSnapshot(
  database: Database,
  snapshotId: string,
  tenantId: string
): Promise<void> {
  identity(snapshotId, tenantId);
  const backend = await resolveSqliteSnapshotBoundaryBackend(database);
  if (backend.mode === 'consolidated') {
    const result = await database.execute(
      `UPDATE "${backend.table}" SET state='invalid', updated_at=? WHERE boundary_id=? AND boundary_kind='backup_snapshot' AND tenant_id=?`,
      [Date.now(), snapshotId, tenantId]
    );
    if (!result.success) throw new Error('backup_snapshot_cleanup_failed');
    return;
  }
  const result = await database.execute(
    "UPDATE tenant_backup_snapshots SET state='invalid' WHERE id=? AND tenant_id=?",
    [snapshotId, tenantId]
  );
  if (!result.success) throw new Error('backup_snapshot_cleanup_failed');
}

/** Delete at most 100 preimages; keep capture triggers installed for other concurrent snapshots. */
export async function cleanupSqliteBackupSnapshotPage(
  database: Database,
  snapshotId: string,
  tenantId: string,
  retainTombstone = false
): Promise<{ removed: number; complete: boolean }> {
  identity(snapshotId, tenantId);
  const backend = await resolveSqliteSnapshotBoundaryBackend(database);
  if (backend.mode === 'consolidated') {
    const snapshot = await database.queryOne<{ state: string }>(
      `SELECT state FROM "${backend.table}" WHERE boundary_id=? AND boundary_kind='backup_snapshot' AND tenant_id=?`,
      [snapshotId, tenantId]
    );
    if (!snapshot) return { removed: 0, complete: true };
    if (snapshot.state !== 'invalid') throw new Error('backup_snapshot_cleanup_not_invalid');
    if (retainTombstone) return { removed: 0, complete: true };
    const header = await database.execute(
      `DELETE FROM "${backend.table}" WHERE boundary_id=? AND boundary_kind='backup_snapshot' AND tenant_id=? AND state='invalid'`,
      [snapshotId, tenantId]
    );
    if (!header.success) throw new Error('backup_snapshot_cleanup_failed');
    const remaining = await database.queryOne<{ id: string }>(
      `SELECT boundary_id AS id FROM "${backend.table}" WHERE boundary_id=? AND boundary_kind='backup_snapshot' AND tenant_id=?`,
      [snapshotId, tenantId]
    );
    return { removed: 0, complete: !remaining };
  }
  const snapshot = await database.queryOne<{ state: string }>(
    'SELECT state FROM tenant_backup_snapshots WHERE id=? AND tenant_id=?',
    [snapshotId, tenantId]
  );
  if (!snapshot) return { removed: 0, complete: true };
  if (snapshot.state !== 'invalid') throw new Error('backup_snapshot_cleanup_not_invalid');
  const deleted = await database.execute(
    `DELETE FROM tenant_backup_preimages WHERE snapshot_id=?
    AND (source_table,record_key) IN (
      SELECT p.source_table,p.record_key FROM tenant_backup_preimages p
      JOIN tenant_backup_snapshots s ON s.id=p.snapshot_id
      WHERE s.id=? AND s.tenant_id=? AND s.state='invalid'
      ORDER BY p.source_table,p.record_key LIMIT 100
    )`,
    [snapshotId, snapshotId, tenantId]
  );
  if (!deleted.success) throw new Error('backup_snapshot_cleanup_failed');
  if (retainTombstone) {
    const child = await database.queryOne<{ snapshot_id: string }>(
      'SELECT snapshot_id FROM tenant_backup_preimages WHERE snapshot_id=? LIMIT 1',
      [snapshotId]
    );
    return { removed: deleted.rowsAffected, complete: !child };
  }
  // Remove the header only after all children are gone; never invoke an unbounded FK cascade.
  const header = await database.execute(
    `DELETE FROM tenant_backup_snapshots WHERE id=? AND tenant_id=? AND state='invalid'
    AND NOT EXISTS(SELECT 1 FROM tenant_backup_preimages WHERE snapshot_id=?)`,
    [snapshotId, tenantId, snapshotId]
  );
  if (!header.success) throw new Error('backup_snapshot_cleanup_failed');
  const remaining = await database.queryOne<{ id: string }>(
    'SELECT id FROM tenant_backup_snapshots WHERE id=? AND tenant_id=?',
    [snapshotId, tenantId]
  );
  return { removed: deleted.rowsAffected, complete: !remaining };
}

/**
 * Cancellation may race an already dispatched source INSERT. Keep an invalid header even when
 * that INSERT has not arrived: unique identity plus the monotonic trigger reject late starts.
 * The tombstone must outlive all old source commands; do not expire it on a wall-clock guess.
 */
export async function tombstoneSqliteBackupSnapshot(
  database: Database,
  snapshotId: string,
  tenantId: string
): Promise<void> {
  identity(snapshotId, tenantId);
  const backend = await resolveSqliteSnapshotBoundaryBackend(database);
  if (backend.mode === 'consolidated') {
    const nowMs = Date.now();
    const result = await database.execute(
      `INSERT INTO "${backend.table}" (
         boundary_id, tenant_id, boundary_kind, state, boundary_clock,
         metadata_json, fencing_token, created_at, updated_at
       ) VALUES (?, ?, 'backup_snapshot', 'invalid', ?, '{}', 0, ?, ?)
       ON CONFLICT(boundary_id) DO UPDATE SET state='invalid', updated_at=excluded.updated_at
       WHERE "${backend.table}".boundary_kind='backup_snapshot'
         AND "${backend.table}".tenant_id=excluded.tenant_id`,
      [snapshotId, tenantId, nowMs, nowMs, nowMs]
    );
    if (!result.success) throw new Error('backup_snapshot_cleanup_failed');
    const row = await database.queryOne<{ state: string }>(
      `SELECT state FROM "${backend.table}" WHERE boundary_id=? AND boundary_kind='backup_snapshot' AND tenant_id=?`,
      [snapshotId, tenantId]
    );
    if (row?.state !== 'invalid') throw new Error('backup_snapshot_cleanup_identity_conflict');
    return;
  }
  const result = await database.execute(
    `INSERT INTO tenant_backup_snapshots(id,tenant_id,state) VALUES (?,?,'invalid')
    ON CONFLICT(id) DO UPDATE SET state='invalid' WHERE tenant_id=excluded.tenant_id`,
    [snapshotId, tenantId]
  );
  if (!result.success) throw new Error('backup_snapshot_cleanup_failed');
  const row = await database.queryOne<{ state: string }>(
    'SELECT state FROM tenant_backup_snapshots WHERE id=? AND tenant_id=?',
    [snapshotId, tenantId]
  );
  if (row?.state !== 'invalid') throw new Error('backup_snapshot_cleanup_identity_conflict');
}
