import {
  accountLifecycleAuditStore,
  ensureDatabaseAdapter,
  resolveAccountCoreForLifecycleGate,
  sweepAccountLifecycleIntents,
} from '@authrim/ar-lib-core';
import { processPendingSupportOpsExecuteJobs } from './support-ops-execute-job';
import type { Env } from '@authrim/ar-lib-core';
import { processPendingIdentityMappingHistory } from './identity-mapping-history-maintenance';
import { processPendingGenericAdminJobs, processRetiredAdminJobs } from './admin-job-executor';
import { processPendingDataExportRequests } from './data-export';
import { processLoggingStorageMaintenanceJobs } from './logging-storage-maintenance-jobs';
import { processPendingSupportOpsSnapshotJobs } from './support-ops';
import { processConsentRetentionJobs } from './consent-retention-jobs';
import { processPendingTenantDeletionJobs } from './tenant-deletion-jobs';
import {
  processPendingTenantDatabaseHealthCheckJobs,
  refreshTenantDatabaseHealth,
} from './tenant-database-health-jobs';
import {
  processPendingTenantDatabaseReconciliationJobs,
  refreshTenantDatabaseReconciliation,
} from './tenant-database-reconciliation-jobs';
import { refreshTenantDatabaseStats } from './tenant-database-stats-jobs';
import { processPendingTenantDiscoveryReindexJobs } from './tenant-discovery-reindex-jobs';
import { processPendingUserImportJobs } from './user-import-jobs';
import { processAccountDeletionRecovery } from './account-deletion-recovery';

interface ScheduledJobLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>, error?: Error) => void;
}

export const INTERACTIVE_ADMIN_JOB_CRON = '*/5 * * * *';

export function isInteractiveAdminJobCron(cron: string): boolean {
  return cron === INTERACTIVE_ADMIN_JOB_CRON;
}

export async function processInteractiveAdminJobQueues(
  env: Env,
  log: ScheduledJobLogger
): Promise<void> {
  try {
    await processPendingIdentityMappingHistory(env, log);
  } catch (jobsError) {
    log.error('Identity mapping history reconciliation failed', {}, jobsError as Error);
  }
  try {
    await processPendingTenantDeletionJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant deletion job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingUserImportJobs(env, log);
  } catch (jobsError) {
    log.error('User import job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingDataExportRequests(env, log);
  } catch (jobsError) {
    log.error('Data export job processing failed', {}, jobsError as Error);
  }

  try {
    // Account lifecycle intents left without an outcome, each settled in its account's own Core,
    // one page per run from the position the last run saved (so unsettleable ones never block).
    const cursorKey = 'account-lifecycle:intent-sweep-cursor';
    const after = (await env.AUTHRIM_CONFIG?.get(cursorKey).catch(() => null)) ?? null;
    const swept = await sweepAccountLifecycleIntents({
      store: accountLifecycleAuditStore(env),
      after,
      resolveCore: async (tenantId, userId) => {
        const core = await resolveAccountCoreForLifecycleGate(env, {
          tenantId,
          accountId: `account:${userId}`,
        });
        return core === 'not_found'
          ? null
          : ensureDatabaseAdapter(core, 'account-lifecycle-intent-sweep');
      },
    });
    if (swept.next !== after) {
      await (swept.next === null
        ? env.AUTHRIM_CONFIG?.delete(cursorKey)
        : env.AUTHRIM_CONFIG?.put(cursorKey, swept.next));
    }
    if (swept.settled > 0 || swept.failed > 0)
      log.info('Account lifecycle intents swept', {
        settled: swept.settled,
        failed: swept.failed,
      });
  } catch (jobsError) {
    log.error('Account lifecycle intent sweep failed', {}, jobsError as Error);
  }

  try {
    // Account deletions whose removal rows are still only prepared (not yet verified): run again
    // from their stored plan, a bounded page per run.
    const recovered = await processAccountDeletionRecovery(env, log);
    if (recovered.attempted > 0)
      log.info('Account deletions recovered', {
        attempted: recovered.attempted,
        failed: recovered.failed,
      });
  } catch (jobsError) {
    log.error('Account deletion recovery failed', {}, jobsError as Error);
  }

  const supportOpsBudget = { remaining: 600 };
  try {
    await processPendingSupportOpsSnapshotJobs(
      env,
      log,
      { maxQueriesPerRun: 200 },
      supportOpsBudget
    );
  } catch (jobsError) {
    log.error('Support Ops snapshot job processing failed', {}, jobsError as Error);
  }
  try {
    await processPendingSupportOpsExecuteJobs(env, log, { maxCallsPerRun: 400 }, supportOpsBudget);
  } catch (jobsError) {
    log.error('Support Ops execute job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDatabaseHealthCheckJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant database health-check job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDatabaseReconciliationJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant database reconciliation job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDiscoveryReindexJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant discovery reindex job processing failed', {}, jobsError as Error);
  }

  try {
    // Jobs of a type that no longer exists are failed, as nothing would ever run them.
    await processRetiredAdminJobs(env, log);
  } catch (jobsError) {
    log.error('Retired admin job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingGenericAdminJobs(env, log);
  } catch (jobsError) {
    log.error('Generic admin job processing failed', {}, jobsError as Error);
  }
}

export async function processScheduledAdminJobQueues(
  env: Env,
  log: ScheduledJobLogger,
  options: { skipLoggingStorageMaintenance?: boolean } = {}
): Promise<void> {
  try {
    await processPendingIdentityMappingHistory(env, log);
  } catch (jobsError) {
    log.error('Identity mapping history reconciliation failed', {}, jobsError as Error);
  }
  try {
    await processPendingTenantDeletionJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant deletion job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingUserImportJobs(env, log);
  } catch (jobsError) {
    log.error('User import job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingDataExportRequests(env, log);
  } catch (jobsError) {
    log.error('Data export job processing failed', {}, jobsError as Error);
  }

  const supportOpsBudget = { remaining: 600 };
  try {
    await processPendingSupportOpsSnapshotJobs(
      env,
      log,
      { maxQueriesPerRun: 200 },
      supportOpsBudget
    );
  } catch (jobsError) {
    log.error('Support Ops snapshot job processing failed', {}, jobsError as Error);
  }
  try {
    await processPendingSupportOpsExecuteJobs(env, log, { maxCallsPerRun: 400 }, supportOpsBudget);
  } catch (jobsError) {
    log.error('Support Ops execute job processing failed', {}, jobsError as Error);
  }

  try {
    await processConsentRetentionJobs(env, log);
  } catch (jobsError) {
    log.error('Consent retention job processing failed', {}, jobsError as Error);
  }

  try {
    await refreshTenantDatabaseStats(env, log);
  } catch (jobsError) {
    log.error('Tenant database stats refresh failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDatabaseHealthCheckJobs(env, log);
    await refreshTenantDatabaseHealth(env, log);
  } catch (jobsError) {
    log.error('Tenant database health refresh failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDatabaseReconciliationJobs(env, log);
    await refreshTenantDatabaseReconciliation(env, log);
  } catch (jobsError) {
    log.error('Tenant database reconciliation failed', {}, jobsError as Error);
  }

  try {
    await processPendingTenantDiscoveryReindexJobs(env, log);
  } catch (jobsError) {
    log.error('Tenant discovery reindex job processing failed', {}, jobsError as Error);
  }

  if (!options.skipLoggingStorageMaintenance) {
    try {
      await processLoggingStorageMaintenanceJobs(env, log);
    } catch (jobsError) {
      log.error('Logging/storage maintenance job processing failed', {}, jobsError as Error);
    }
  }

  try {
    // Jobs of a type that no longer exists are failed, as nothing would ever run them.
    await processRetiredAdminJobs(env, log);
  } catch (jobsError) {
    log.error('Retired admin job processing failed', {}, jobsError as Error);
  }

  try {
    await processPendingGenericAdminJobs(env, log);
  } catch (jobsError) {
    log.error('Generic admin job processing failed', {}, jobsError as Error);
  }
}
