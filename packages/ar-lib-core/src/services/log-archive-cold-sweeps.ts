import type { DatabaseAdapter } from '../db/adapter';
import { logIcebergDigest } from './log-iceberg-store';

/**
 * Cold-table clean-up obligations kept in the admin database. The erasure job (this package) only
 * creates and reads them; the maintenance task that holds the cold archive's lease (ar-management)
 * does the work. They are deliberately a table rather than a call, so the two tasks never need to
 * run in the same Worker.
 */
export interface ColdErasureSweepInput {
  coldTableUuid: string;
  /** `log_iceberg_subject_erasures.id`. */
  erasureId: string;
  tenantKey: string;
  sourceDataset: string;
  subjectId: string;
}

/** Idempotently records that an erasure also has to remove the subject from the cold table. */
export async function ensureColdErasureSweep(
  admin: DatabaseAdapter,
  input: ColdErasureSweepInput
): Promise<{ complete: boolean }> {
  if (!/^[0-9a-f-]{36}$/u.test(input.coldTableUuid)) throw new Error('cold_table_uuid_invalid');
  const id = await logIcebergDigest(
    JSON.stringify(['cold-erasure', input.coldTableUuid, input.erasureId])
  );
  await admin.execute(
    `INSERT INTO log_archive_cold_sweeps
       (id,cold_table_uuid,kind,erasure_id,tenant_key,source_dataset,subject_id,denied_at,state,created_at,updated_at)
     SELECT ?,?,'erasure',e.id,e.tenant_key,e.source_dataset,e.subject_id,e.created_at,'pending',
            CAST(strftime('%s','now') AS INTEGER)*1000,CAST(strftime('%s','now') AS INTEGER)*1000
     FROM log_iceberg_subject_erasures e
     WHERE e.id=? AND e.tenant_key=? AND e.source_dataset=? AND e.subject_id=?
     ON CONFLICT(id) DO NOTHING`,
    [
      id,
      input.coldTableUuid,
      input.erasureId,
      input.tenantKey,
      input.sourceDataset,
      input.subjectId,
    ]
  );
  const row = await admin.queryOne<{
    state: string;
    erasure_id: string;
    reclaimed_snapshot_id: string | null;
  }>(
    'SELECT state,erasure_id,reclaimed_snapshot_id FROM log_archive_cold_sweeps WHERE id=?',
    [id],
    { consistencyClass: 'primary_required' }
  );
  // The insert is conditional on the erasure row existing with this identity.
  if (!row || row.erasure_id !== input.erasureId)
    throw new Error('log_archive_cold_sweep_identity_changed');
  // Complete means gone from the live table AND physically: the reaper has reclaimed what older
  // snapshots held.
  return { complete: row.state === 'completed' && row.reclaimed_snapshot_id !== null };
}
