import type { DatabaseAdapter } from '../db/adapter';
import { LOG_ICEBERG_DB_NOW } from './log-iceberg-lease';
import { logIcebergDigest } from './log-iceberg-store';

/**
 * Cold-table clean-up obligations kept in the admin database (`admin_jobs` with
 * `job_type = 'log_archive_cold_sweep'`). The erasure job (this package) only creates and reads
 * them; the maintenance task that holds the cold archive's lease (ar-management) does the work.
 * They are deliberately a table rather than a call, so the two tasks never need to run in the
 * same Worker.
 */
export const COLD_SWEEP_JOB_TYPE = 'log_archive_cold_sweep';

export interface ColdSweepJobConfig {
  cold_table_uuid: string;
  kind: 'erasure' | 'expiry';
  erasure_id: string | null;
  source_dataset: string | null;
  subject_id: string | null;
  denied_at: number | null;
}

export interface ColdSweepJobCursor {
  day: number;
  bucket: number;
  path: string;
  snapshot: string | null;
  partition_hash: string | null;
}

export interface ColdSweepJobResult {
  completed_snapshot_id: string | null;
  reclaimed_snapshot_id: string | null;
  reclaimed_sequence: number | null;
  removed_rows: number;
}

export function encodeColdSweepScopeKey(
  coldTableUuid: string,
  kind: 'erasure' | 'expiry',
  id: string
): string {
  return `${coldTableUuid}:${kind}:${id}`;
}

export function coldSweepScopeKeyRange(
  coldTableUuid: string,
  kind: 'erasure' | 'expiry'
): { lower: string; upper: string } {
  return { lower: `${coldTableUuid}:${kind}:`, upper: `${coldTableUuid}:${kind};` };
}

export function defaultColdSweepCursorJson(): string {
  const cursor: ColdSweepJobCursor = {
    day: -1,
    bucket: -1,
    path: '',
    snapshot: null,
    partition_hash: null,
  };
  return JSON.stringify(cursor);
}

export function defaultColdSweepResultJson(): string {
  const result: ColdSweepJobResult = {
    completed_snapshot_id: null,
    reclaimed_snapshot_id: null,
    reclaimed_sequence: null,
    removed_rows: 0,
  };
  return JSON.stringify(result);
}

export function parseColdSweepJobConfig(raw: string | null | undefined): ColdSweepJobConfig | null {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (
    typeof v.cold_table_uuid !== 'string' ||
    (v.kind !== 'erasure' && v.kind !== 'expiry') ||
    (v.erasure_id !== null && typeof v.erasure_id !== 'string') ||
    (v.source_dataset !== null && typeof v.source_dataset !== 'string') ||
    (v.subject_id !== null && typeof v.subject_id !== 'string') ||
    (v.denied_at !== null &&
      (typeof v.denied_at !== 'number' || !Number.isSafeInteger(v.denied_at)))
  )
    return null;
  return {
    cold_table_uuid: v.cold_table_uuid,
    kind: v.kind,
    erasure_id: v.erasure_id,
    source_dataset: v.source_dataset,
    subject_id: v.subject_id,
    denied_at: v.denied_at,
  };
}

export function parseColdSweepJobCursor(raw: string | null | undefined): ColdSweepJobCursor {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          day: typeof parsed.day === 'number' && Number.isSafeInteger(parsed.day) ? parsed.day : -1,
          bucket:
            typeof parsed.bucket === 'number' && Number.isSafeInteger(parsed.bucket)
              ? parsed.bucket
              : -1,
          path: typeof parsed.path === 'string' ? parsed.path : '',
          snapshot: typeof parsed.snapshot === 'string' ? parsed.snapshot : null,
          partition_hash: typeof parsed.partition_hash === 'string' ? parsed.partition_hash : null,
        };
      }
    } catch {
      // Fall back to clean cursor defaults.
    }
  }
  return { day: -1, bucket: -1, path: '', snapshot: null, partition_hash: null };
}

export function parseColdSweepJobResult(raw: string | null | undefined): ColdSweepJobResult {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          completed_snapshot_id:
            typeof parsed.completed_snapshot_id === 'string' ? parsed.completed_snapshot_id : null,
          reclaimed_snapshot_id:
            typeof parsed.reclaimed_snapshot_id === 'string' ? parsed.reclaimed_snapshot_id : null,
          reclaimed_sequence:
            typeof parsed.reclaimed_sequence === 'number' &&
            Number.isSafeInteger(parsed.reclaimed_sequence)
              ? parsed.reclaimed_sequence
              : null,
          removed_rows:
            typeof parsed.removed_rows === 'number' && Number.isSafeInteger(parsed.removed_rows)
              ? parsed.removed_rows
              : 0,
        };
      }
    } catch {
      // Fall back to clean result defaults.
    }
  }
  return {
    completed_snapshot_id: null,
    reclaimed_snapshot_id: null,
    reclaimed_sequence: null,
    removed_rows: 0,
  };
}

export interface ColdErasureSweepInput {
  coldTableUuid: string;
  /** `log_iceberg_governance.id` (`governance_kind = 'subject_erasure'`). */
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
  const erasure = await admin.queryOne<{
    id: string;
    tenant_id: string;
    tenant_key: string;
    source_dataset: string;
    subject_id: string;
    created_at: number;
  }>(
    `SELECT id,tenant_id,tenant_key,source_dataset,subject_id,created_at
     FROM log_iceberg_governance
     WHERE governance_kind='subject_erasure' AND id=? AND tenant_key=? AND source_dataset=? AND subject_id=?`,
    [input.erasureId, input.tenantKey, input.sourceDataset, input.subjectId],
    { consistencyClass: 'primary_required' }
  );
  if (erasure) {
    const configJson = JSON.stringify({
      cold_table_uuid: input.coldTableUuid,
      kind: 'erasure',
      erasure_id: erasure.id,
      source_dataset: erasure.source_dataset,
      subject_id: erasure.subject_id,
      denied_at: Number(erasure.created_at),
    } satisfies ColdSweepJobConfig);
    await admin.execute(
      `INSERT INTO admin_jobs
         (id,tenant_id,tenant_key,job_type,status,scope_key,config,cursor_json,result,created_at,updated_at)
       SELECT ?,?,e.tenant_key,'log_archive_cold_sweep','pending',?,?,?,?,${LOG_ICEBERG_DB_NOW},${LOG_ICEBERG_DB_NOW}
       FROM log_iceberg_governance e
       WHERE e.governance_kind='subject_erasure' AND e.id=? AND e.tenant_key=? AND e.source_dataset=? AND e.subject_id=?
       ON CONFLICT(id) DO NOTHING`,
      [
        id,
        erasure.tenant_id,
        encodeColdSweepScopeKey(input.coldTableUuid, 'erasure', id),
        configJson,
        defaultColdSweepCursorJson(),
        defaultColdSweepResultJson(),
        input.erasureId,
        input.tenantKey,
        input.sourceDataset,
        input.subjectId,
      ]
    );
  }
  const row = await admin.queryOne<{
    status: string;
    config: string | null;
    result: string | null;
  }>(
    `SELECT status,config,result FROM admin_jobs WHERE id=? AND job_type='log_archive_cold_sweep'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  const cfg = parseColdSweepJobConfig(row?.config);
  // The insert is conditional on the erasure row existing with this identity.
  if (
    !row ||
    !cfg ||
    cfg.kind !== 'erasure' ||
    cfg.cold_table_uuid !== input.coldTableUuid ||
    cfg.erasure_id !== input.erasureId
  )
    throw new Error('log_archive_cold_sweep_identity_changed');
  const res = parseColdSweepJobResult(row.result);
  // Complete means gone from the live table AND physically: the reaper has reclaimed what older
  // snapshots held.
  return { complete: row.status === 'completed' && res.reclaimed_snapshot_id !== null };
}

/**
 * `source_dataset` of an erasure-kind sweep row that removes a whole tenant (no real dataset has this
 * name). The row keeps every rule of an erasure sweep: complete only when swept and reclaimed.
 */
export const COLD_TENANT_PURGE_DATASET = '*tenant*';

/**
 * Idempotently records that a deleted tenant's rows must leave the cold table. The row's `denied_at`
 * is the admin database clock (ms) at the first registration: a pass counts only if the run that
 * began it started after that. A second call for the same tenant changes nothing.
 */
export async function ensureColdTenantPurge(
  admin: DatabaseAdapter,
  input: { coldTableUuid: string; tenantKey: string }
): Promise<{ complete: boolean }> {
  if (!/^[0-9a-f-]{36}$/u.test(input.coldTableUuid)) throw new Error('cold_table_uuid_invalid');
  if (!/^t_[A-Za-z0-9_-]{1,64}$/u.test(input.tenantKey)) throw new Error('cold_tenant_key_invalid');
  const id = await logIcebergDigest(
    JSON.stringify(['cold-tenant-purge', input.coldTableUuid, input.tenantKey])
  );
  const clock = await admin.queryOne<{ now: number }>(`SELECT ${LOG_ICEBERG_DB_NOW} AS now`, [], {
    consistencyClass: 'primary_required',
  });
  const deniedAt = Number(clock?.now);
  if (!Number.isSafeInteger(deniedAt) || deniedAt < 0)
    throw new Error('log_archive_cold_sweep_clock_invalid');
  const configJson = JSON.stringify({
    cold_table_uuid: input.coldTableUuid,
    kind: 'erasure',
    erasure_id: `tenant-purge:${input.tenantKey}`,
    source_dataset: COLD_TENANT_PURGE_DATASET,
    subject_id: '',
    denied_at: deniedAt,
  } satisfies ColdSweepJobConfig);
  await admin.execute(
    `INSERT INTO admin_jobs
       (id,tenant_id,tenant_key,job_type,status,scope_key,config,cursor_json,result,created_at,updated_at)
     VALUES (?,'platform',?,'log_archive_cold_sweep','pending',?,?,?,?,${LOG_ICEBERG_DB_NOW},${LOG_ICEBERG_DB_NOW})
     ON CONFLICT(id) DO NOTHING`,
    [
      id,
      input.tenantKey,
      encodeColdSweepScopeKey(input.coldTableUuid, 'erasure', id),
      configJson,
      defaultColdSweepCursorJson(),
      defaultColdSweepResultJson(),
    ]
  );
  const row = await admin.queryOne<{
    status: string;
    tenant_key: string | null;
    config: string | null;
    result: string | null;
  }>(
    `SELECT status,tenant_key,config,result FROM admin_jobs WHERE id=? AND job_type='log_archive_cold_sweep'`,
    [id],
    { consistencyClass: 'primary_required' }
  );
  const cfg = parseColdSweepJobConfig(row?.config);
  if (
    !row ||
    !cfg ||
    cfg.kind !== 'erasure' ||
    cfg.cold_table_uuid !== input.coldTableUuid ||
    row.tenant_key !== input.tenantKey ||
    cfg.source_dataset !== COLD_TENANT_PURGE_DATASET
  )
    throw new Error('log_archive_cold_sweep_identity_changed');
  const res = parseColdSweepJobResult(row.result);
  return { complete: row.status === 'completed' && res.reclaimed_snapshot_id !== null };
}
