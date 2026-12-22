/**
 * Retention tasks on the maintenance schedule: delete what is past its retention, and record
 * per tenant when that last happened (each run covers one page of tenants, so a task's own
 * last run does not say when a given tenant was last cleaned).
 *
 * Log bodies are owned by log-iceberg-maintenance in both new storage modes.
 * - user_tombstone_retention: deleted users' PII tombstones past their retention_until.
 * - compliance_report_retention: compliance reports past their download period (their file is
 *   tombstoned in the admin catalog, which the artifact cleanup deletes).
 */
import {
  ensureDatabaseAdapter,
  type DatabaseAdapter,
  type Env,
  type Logger,
} from '@authrim/ar-lib-core';
import { accountStoreResolverFromEnv } from './account-store-resolver';
import { removeReportFile } from './compliance/reports';
import { runTrackedMaintenanceTask } from './r2-storage-maintenance';
import { recordTenantRun, type TenantRetentionRun } from './retention-tenant-runs';

export interface RetentionMaintenanceTarget {
  tenantId: string;
  /** The tenant's core stores (Check API decisions live there). */
  adapters: Array<{ adapter: DatabaseAdapter; bindingRef: string }>;
}

/** Rows one statement deletes, and statements per store per run; the rest waits for the next run. */
const DELETE_BATCH_SIZE = 1000;
const DELETE_BATCHES_PER_STORE = 10;

export interface RetentionMaintenanceOptions {
  deadlineMs?: number;
  clock?: () => number;
}

/** Deletes up to DELETE_BATCHES_PER_STORE batches of expired `tombstone` rows for one tenant. */
async function deleteExpiredUserTombstonesInBatches(
  adapter: DatabaseAdapter,
  tenantId: string,
  now: number,
  options?: RetentionMaintenanceOptions
): Promise<number> {
  const deadlineMs = options?.deadlineMs;
  const clock = options?.clock ?? Date.now;
  let deleted = 0;
  for (let batch = 0; batch < DELETE_BATCHES_PER_STORE; batch += 1) {
    if (deadlineMs !== undefined && clock() >= deadlineMs) break;
    const result = await adapter.execute(
      `DELETE FROM pii_erasure_tombstones
        WHERE tenant_id = ?
          AND erasure_kind = 'tombstone'
          AND record_id IN (
            SELECT record_id
              FROM pii_erasure_tombstones
             WHERE tenant_id = ?
               AND erasure_kind = 'tombstone'
               AND retention_until < ?
             LIMIT ?
          )`,
      [tenantId, tenantId, now, DELETE_BATCH_SIZE]
    );
    const affected = result.rowsAffected || 0;
    deleted += affected;
    if (affected < DELETE_BATCH_SIZE) break;
  }
  return deleted;
}

async function userTombstoneRetention(
  env: Env,
  targets: RetentionMaintenanceTarget[],
  log: Logger,
  options?: RetentionMaintenanceOptions
): Promise<Record<string, unknown>> {
  const clock = options?.clock ?? Date.now;
  const deadlineMs = options?.deadlineMs;
  const now = clock();
  let deleted = 0;
  let failedTenants = 0;
  const resolver = accountStoreResolverFromEnv(env);
  for (const target of targets) {
    if (deadlineMs !== undefined && clock() >= deadlineMs) break;
    let outcome: TenantRetentionRun['outcome'] = 'cleaned';
    let stores: Array<{ bindingRef: string; source: Parameters<typeof ensureDatabaseAdapter>[0] }> =
      [];
    try {
      stores = (await resolver.activeSources(target.tenantId, 'tenant_pii')).map((source) => ({
        bindingRef: source.bindingRef,
        source: source.store,
      }));
    } catch (error) {
      outcome = 'failed';
      log.warn('Deleted user tombstone stores could not be resolved', {
        tenantId: target.tenantId,
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    }
    // Each store on its own: one failing does not keep the others' tombstones.
    let truncatedForDeadline = false;
    for (const store of stores) {
      if (deadlineMs !== undefined && clock() >= deadlineMs) {
        truncatedForDeadline = true;
        break;
      }
      try {
        deleted += await deleteExpiredUserTombstonesInBatches(
          ensureDatabaseAdapter(store.source, `tombstone-retention:${store.bindingRef}`),
          target.tenantId,
          now,
          options
        );
      } catch (error) {
        outcome = 'failed';
        log.warn('Deleted user tombstone retention failed for a store', {
          tenantId: target.tenantId,
          bindingRef: store.bindingRef,
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }
    if (outcome === 'failed') failedTenants += 1;
    if (truncatedForDeadline) break;
    if (deadlineMs !== undefined && clock() >= deadlineMs) break;
    await recordTenantRun(
      env,
      target.tenantId,
      'user_tombstone_retention',
      {
        at: clock(),
        outcome,
      },
      log
    );
  }
  if (failedTenants > 0) throw new Error('user_tombstone_retention_partial_failure');
  return { deleted, tenantCount: targets.length };
}

/** Reports one run marks expired per store; the rest waits for the next run. */
const REPORT_EXPIRY_BATCH = 100;

async function complianceReportRetention(
  env: Env,
  targets: RetentionMaintenanceTarget[],
  log: Logger,
  options?: RetentionMaintenanceOptions
): Promise<Record<string, unknown>> {
  if (!env.DB_ADMIN) throw new Error('compliance_report_retention_admin_database_unavailable');
  const clock = options?.clock ?? Date.now;
  const deadlineMs = options?.deadlineMs;
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'compliance-report-retention');
  let expired = 0;
  let failedTenants = 0;
  for (const target of targets) {
    if (deadlineMs !== undefined && clock() >= deadlineMs) break;
    let outcome: TenantRetentionRun['outcome'] = 'cleaned';
    let truncatedForDeadline = false;
    try {
      // Past their time with a file: completed ones past their download period, and the file
      // of one that never completed (generating, or failed and not removed then).
      const rows = await admin.query<{
        id: string;
        object_catalog_id: string | null;
        object_key_base: string | null;
      }>(
        `SELECT id, object_catalog_id, result_object_key AS object_key_base
           FROM admin_jobs
          WHERE tenant_id = ? AND job_type = 'compliance_report'
            AND status IN ('completed', 'generating', 'failed')
            AND expires_at IS NOT NULL AND expires_at <= ?
            AND (object_catalog_id IS NOT NULL OR result_object_key IS NOT NULL)
          LIMIT ?`,
        [target.tenantId, clock(), REPORT_EXPIRY_BATCH]
      );
      for (const row of rows) {
        if (deadlineMs !== undefined && clock() >= deadlineMs) {
          truncatedForDeadline = true;
          break;
        }
        // The file first: a report shown expired has no file left to download.
        await removeReportFile(
          env,
          admin,
          target.tenantId,
          row.object_key_base,
          row.object_catalog_id
        );
        await admin.execute(
          `UPDATE admin_jobs
              SET status = CASE WHEN status = 'failed' THEN 'failed' ELSE 'expired' END,
                  object_catalog_id = NULL, result_object_key = NULL, updated_at = ?
            WHERE tenant_id = ? AND id = ? AND job_type = 'compliance_report'`,
          [clock(), target.tenantId, row.id]
        );
        expired += 1;
      }
    } catch (error) {
      outcome = 'failed';
      log.warn('Compliance report retention failed for a tenant', {
        tenantId: target.tenantId,
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    }
    if (outcome === 'failed') failedTenants += 1;
    if (truncatedForDeadline) break;
    if (deadlineMs !== undefined && clock() >= deadlineMs) break;
    await recordTenantRun(
      env,
      target.tenantId,
      'compliance_report_retention',
      { at: clock(), outcome },
      log
    );
  }
  if (failedTenants > 0) throw new Error('compliance_report_retention_partial_failure');
  return { expired, tenantCount: targets.length };
}

/** Runs the retention tasks for one page of maintenance tenants. */
export async function runRetentionMaintenance(
  env: Env,
  targets: RetentionMaintenanceTarget[],
  log: Logger,
  options?: RetentionMaintenanceOptions
): Promise<{ failed: number; firstErrorCode?: string }> {
  const clock = options?.clock ?? Date.now;
  const deadlineMs = options?.deadlineMs;
  if (deadlineMs !== undefined && clock() >= deadlineMs) {
    return { failed: 0 };
  }
  const tombstones = await runTrackedMaintenanceTask(
    env,
    'user_tombstone_retention',
    () => userTombstoneRetention(env, targets, log, options),
    log
  );
  const reports =
    deadlineMs !== undefined && clock() >= deadlineMs
      ? null
      : await runTrackedMaintenanceTask(
          env,
          'compliance_report_retention',
          () => complianceReportRetention(env, targets, log, options),
          log
        );
  let failed = 0;
  let firstErrorCode: string | undefined;
  for (const outcome of [tombstones, reports]) {
    if (outcome?.status === 'failed') {
      failed += 1;
      firstErrorCode ??= outcome.errorCode;
    }
  }
  return {
    failed,
    ...(firstErrorCode !== undefined ? { firstErrorCode } : {}),
  };
}
