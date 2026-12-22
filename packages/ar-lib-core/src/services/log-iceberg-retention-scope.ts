import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type { LogIcebergConfig, LogIcebergRemoteConfig } from './log-iceberg-config';
import { logIcebergDigest, logIcebergGuard, type LogIcebergSqlGuard } from './log-iceberg-store';
import { LOG_ICEBERG_DB_NOW, logIcebergDbNow } from './log-iceberg-lease';
export interface LogIcebergRetentionScope {
  tenantId: string;
  tenantKey: string;
  sourceDataset: string;
}
export interface LogIcebergRetentionJobConfig {
  table_uuid: string;
  storage_generation: string;
  source_dataset: string;
  cutoff: number;
  snapshot_id: string | null;
}

export const LOG_ICEBERG_RETENTION_JOB_TYPE = 'log_iceberg_retention';

/**
 * Whether serving log writers must omit inline `admin_jobs` retention-scope upserts and leave scope
 * discovery to the scheduled maintenance task (e.g., least-privilege serving roles without `admin_jobs`
 * `INSERT`, or hot-path serving isolated from maintenance table writes).
 */
export function shouldDeferLogIcebergRetentionScope(
  env: { AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE?: string },
  config: Pick<LogIcebergConfig, 'mode'>
): boolean {
  return config.mode === 'scheduled' && env.AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE === 'enabled';
}

export function encodeLogIcebergRetentionScopeKey(input: {
  tableUuid: string;
  storageGeneration: string;
  tenantKey: string;
  sourceDataset: string;
}): string {
  return `${input.tableUuid}\t${input.storageGeneration}\t${input.tenantKey}\t${input.sourceDataset}`;
}

export function logIcebergRetentionScopeKeyRange(
  tableUuid: string,
  storageGeneration?: string,
  tenantKey?: string
): { lower: string; upper: string } {
  const prefix =
    storageGeneration === undefined
      ? tableUuid
      : tenantKey === undefined
        ? `${tableUuid}\t${storageGeneration}`
        : `${tableUuid}\t${storageGeneration}\t${tenantKey}`;
  return { lower: `${prefix}\t`, upper: `${prefix}\n` };
}

export function encodeLogIcebergRetentionJobConfig(input: LogIcebergRetentionJobConfig): string {
  return JSON.stringify({
    table_uuid: input.table_uuid,
    storage_generation: input.storage_generation,
    source_dataset: input.source_dataset,
    cutoff: input.cutoff,
    snapshot_id: input.snapshot_id,
  });
}

export function parseLogIcebergRetentionJobConfig(
  raw: string | null | undefined
): LogIcebergRetentionJobConfig | null {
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
    typeof v.table_uuid !== 'string' ||
    typeof v.storage_generation !== 'string' ||
    typeof v.source_dataset !== 'string' ||
    typeof v.cutoff !== 'number' ||
    !Number.isSafeInteger(v.cutoff) ||
    v.cutoff < 0 ||
    (v.snapshot_id !== undefined && v.snapshot_id !== null && typeof v.snapshot_id !== 'string')
  )
    return null;
  return {
    table_uuid: v.table_uuid,
    storage_generation: v.storage_generation,
    source_dataset: v.source_dataset,
    cutoff: v.cutoff,
    snapshot_id: typeof v.snapshot_id === 'string' ? v.snapshot_id : null,
  };
}

/**
 * Cutoff of a purge run: every row of the scope is "expired" (rows with no expiry included, see
 * the planner's matchAll). A real cutoff is a clock reading, which never reaches this value.
 */
export const LOG_ICEBERG_PURGE_CUTOFF = Number.MAX_SAFE_INTEGER;

/**
 * Asks every retention job of a deleted tenant to purge its scope once. Returns the
 * number of scopes newly requested; a scope already requested or purged is left alone, so the call
 * is idempotent and a purge never repeats. The job applies the request at its next clean start.
 */
export async function requestLogIcebergTenantPurge(
  admin: Pick<DatabaseAdapter, 'execute'> & Partial<Pick<DatabaseAdapter, 'getType'>>,
  config: Pick<LogIcebergRemoteConfig, 'tableUuid' | 'generation'>,
  tenantKey: string
): Promise<number> {
  if (!tenantKey || tenantKey.length > 256) throw new Error('log_iceberg_retention_scope_invalid');
  const range = logIcebergRetentionScopeKeyRange(config.tableUuid, config.generation, tenantKey);
  const metadataKey = encodeLogIcebergRetentionScopeKey({
    tableUuid: config.tableUuid,
    storageGeneration: config.generation,
    tenantKey,
    sourceDataset: 'system.snapshot_gc',
  });
  const dbNow =
    typeof admin.getType === 'function'
      ? logIcebergDbNow({ getType: admin.getType.bind(admin) })
      : LOG_ICEBERG_DB_NOW;
  const result = await admin.execute(
    `UPDATE admin_jobs SET purge_state='requested',updated_at=${dbNow}
     WHERE job_type='log_iceberg_retention' AND tenant_key=? AND scope_key>=? AND scope_key<? AND scope_key<>? AND purge_state='none'`,
    [tenantKey, range.lower, range.upper, metadataKey]
  );
  return result.rowsAffected;
}

export function logIcebergRetentionScopeId(
  config: Pick<LogIcebergRemoteConfig, 'tableUuid' | 'generation'>,
  scope: Pick<LogIcebergRetentionScope, 'tenantKey' | 'sourceDataset'>
): Promise<string> {
  return logIcebergDigest(
    JSON.stringify([
      'retention',
      config.tableUuid,
      config.generation,
      scope.tenantKey,
      scope.sourceDataset,
    ])
  );
}
/** Add to the same source/business batch and guard as the first log write.
 * One metadata row per scope avoids scanning the growing log receipt history. */
export async function prepareLogIcebergRetentionScope(
  config: LogIcebergConfig,
  scope: LogIcebergRetentionScope,
  guard?: LogIcebergSqlGuard,
  dbNow: string = LOG_ICEBERG_DB_NOW
): Promise<PreparedStatement[]> {
  if (
    !scope.tenantId ||
    scope.tenantId.length > 256 ||
    !scope.tenantKey ||
    scope.tenantKey.length > 256 ||
    scope.sourceDataset.length > 256 ||
    !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$/.test(scope.sourceDataset)
  )
    throw new Error('log_iceberg_retention_scope_invalid');
  if (config.localStagingOnly) return [];
  const id = await logIcebergRetentionScopeId(config, scope),
    condition = logIcebergGuard(guard),
    scopeKey = encodeLogIcebergRetentionScopeKey({
      tableUuid: config.tableUuid,
      storageGeneration: config.generation,
      tenantKey: scope.tenantKey,
      sourceDataset: scope.sourceDataset,
    }),
    jobConfig = encodeLogIcebergRetentionJobConfig({
      table_uuid: config.tableUuid,
      storage_generation: config.generation,
      source_dataset: scope.sourceDataset,
      cutoff: 0,
      snapshot_id: null,
    });
  return [
    {
      sql: `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) SELECT ?,?,?,'log_iceberg_retention','completed',?,?,'[]','none',${dbNow},${dbNow} WHERE 1=1${condition.sql} ON CONFLICT(id) DO NOTHING`,
      params: [id, scope.tenantId, scope.tenantKey, scopeKey, jobConfig, ...condition.params],
    },
  ];
}
