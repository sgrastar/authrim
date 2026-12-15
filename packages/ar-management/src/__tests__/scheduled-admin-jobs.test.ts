import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockProcessPendingTenantDeletionJobs,
  mockProcessPendingUserImportJobs,
  mockProcessPendingDataExportRequests,
  mockProcessPendingSupportOpsSnapshotJobs,
  mockProcessPendingSupportOpsExecuteJobs,
  mockProcessConsentRetentionJobs,
  mockRefreshTenantDatabaseStats,
  mockProcessPendingTenantDatabaseHealthCheckJobs,
  mockRefreshTenantDatabaseHealth,
  mockProcessPendingTenantDatabaseReconciliationJobs,
  mockRefreshTenantDatabaseReconciliation,
  mockProcessPendingTenantDiscoveryReindexJobs,
  mockProcessLoggingStorageMaintenanceJobs,
  mockProcessPendingGenericAdminJobs,
  mockProcessRetiredAdminJobs,
  mockProcessPendingIdentityMappingHistory,
  mockProcessAccountDeletionRecovery,
} = vi.hoisted(() => ({
  mockProcessPendingTenantDeletionJobs: vi.fn(),
  mockProcessPendingUserImportJobs: vi.fn(),
  mockProcessPendingDataExportRequests: vi.fn(),
  mockProcessPendingSupportOpsSnapshotJobs: vi.fn(),
  mockProcessPendingSupportOpsExecuteJobs: vi.fn(),
  mockProcessConsentRetentionJobs: vi.fn(),
  mockRefreshTenantDatabaseStats: vi.fn(),
  mockProcessPendingTenantDatabaseHealthCheckJobs: vi.fn(),
  mockRefreshTenantDatabaseHealth: vi.fn(),
  mockProcessPendingTenantDatabaseReconciliationJobs: vi.fn(),
  mockRefreshTenantDatabaseReconciliation: vi.fn(),
  mockProcessPendingTenantDiscoveryReindexJobs: vi.fn(),
  mockProcessLoggingStorageMaintenanceJobs: vi.fn(),
  mockProcessPendingGenericAdminJobs: vi.fn(),
  mockProcessRetiredAdminJobs: vi.fn(),
  mockProcessPendingIdentityMappingHistory: vi.fn(),
  mockProcessAccountDeletionRecovery: vi.fn(async () => ({ attempted: 0, failed: 0 })),
}));

vi.mock('../account-deletion-recovery', () => ({
  processAccountDeletionRecovery: mockProcessAccountDeletionRecovery,
}));

vi.mock('../identity-mapping-history-maintenance', () => ({
  processPendingIdentityMappingHistory: mockProcessPendingIdentityMappingHistory,
}));

vi.mock('../tenant-deletion-jobs', () => ({
  processPendingTenantDeletionJobs: mockProcessPendingTenantDeletionJobs,
}));

vi.mock('../user-import-jobs', () => ({
  processPendingUserImportJobs: mockProcessPendingUserImportJobs,
}));

vi.mock('../data-export', () => ({
  processPendingDataExportRequests: mockProcessPendingDataExportRequests,
}));

vi.mock('../support-ops-execute-job', () => ({
  processPendingSupportOpsExecuteJobs: mockProcessPendingSupportOpsExecuteJobs,
}));

vi.mock('../support-ops', () => ({
  processPendingSupportOpsSnapshotJobs: mockProcessPendingSupportOpsSnapshotJobs,
}));

vi.mock('../consent-retention-jobs', () => ({
  processConsentRetentionJobs: mockProcessConsentRetentionJobs,
}));

vi.mock('../tenant-database-stats-jobs', () => ({
  refreshTenantDatabaseStats: mockRefreshTenantDatabaseStats,
}));

vi.mock('../tenant-database-health-jobs', () => ({
  processPendingTenantDatabaseHealthCheckJobs: mockProcessPendingTenantDatabaseHealthCheckJobs,
  refreshTenantDatabaseHealth: mockRefreshTenantDatabaseHealth,
}));

vi.mock('../tenant-database-reconciliation-jobs', () => ({
  processPendingTenantDatabaseReconciliationJobs:
    mockProcessPendingTenantDatabaseReconciliationJobs,
  refreshTenantDatabaseReconciliation: mockRefreshTenantDatabaseReconciliation,
}));

vi.mock('../tenant-discovery-reindex-jobs', () => ({
  processPendingTenantDiscoveryReindexJobs: mockProcessPendingTenantDiscoveryReindexJobs,
}));

vi.mock('../logging-storage-maintenance-jobs', () => ({
  processLoggingStorageMaintenanceJobs: mockProcessLoggingStorageMaintenanceJobs,
}));

vi.mock('../admin-job-executor', () => ({
  processPendingGenericAdminJobs: mockProcessPendingGenericAdminJobs,
  processRetiredAdminJobs: mockProcessRetiredAdminJobs,
}));

import {
  INTERACTIVE_ADMIN_JOB_CRON,
  isInteractiveAdminJobCron,
  processInteractiveAdminJobQueues,
  processScheduledAdminJobQueues,
} from '../scheduled-admin-jobs';

describe('scheduled admin job queues', () => {
  const env = {};
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  it('regularly reconciles history in both schedules and isolates an unavailable history store', async () => {
    mockProcessPendingIdentityMappingHistory.mockRejectedValueOnce(new Error('unavailable'));
    await processInteractiveAdminJobQueues(env as never, log);
    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalled();
    // Jobs of a retired type are failed on each scan.
    expect(mockProcessRetiredAdminJobs).toHaveBeenCalledWith(env, log);
    await processScheduledAdminJobQueues(env as never, log);
    expect(mockProcessRetiredAdminJobs).toHaveBeenCalledTimes(2);
    expect(mockProcessPendingIdentityMappingHistory).toHaveBeenCalledTimes(2);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessPendingTenantDeletionJobs.mockResolvedValue(undefined);
    mockProcessPendingUserImportJobs.mockResolvedValue(undefined);
    mockProcessPendingDataExportRequests.mockResolvedValue(undefined);
    mockProcessPendingSupportOpsSnapshotJobs.mockResolvedValue(undefined);
    mockProcessPendingSupportOpsExecuteJobs.mockResolvedValue(undefined);
    mockProcessConsentRetentionJobs.mockResolvedValue(undefined);
    mockRefreshTenantDatabaseStats.mockResolvedValue(undefined);
    mockProcessPendingTenantDatabaseHealthCheckJobs.mockResolvedValue(undefined);
    mockRefreshTenantDatabaseHealth.mockResolvedValue(undefined);
    mockProcessPendingTenantDatabaseReconciliationJobs.mockResolvedValue(undefined);
    mockRefreshTenantDatabaseReconciliation.mockResolvedValue(undefined);
    mockProcessPendingTenantDiscoveryReindexJobs.mockResolvedValue(undefined);
    mockProcessLoggingStorageMaintenanceJobs.mockResolvedValue(undefined);
    mockProcessPendingGenericAdminJobs.mockResolvedValue(undefined);
    mockProcessRetiredAdminJobs.mockResolvedValue(undefined);
  });

  it.each([
    ['interactive', processInteractiveAdminJobQueues],
    ['periodic', processScheduledAdminJobQueues],
  ] as const)(
    '%s keeps execution running after snapshot failure with the same remaining budget',
    async (_name, schedule) => {
      mockProcessPendingSupportOpsSnapshotJobs.mockImplementationOnce(
        async (_env: unknown, _log: unknown, _limits: unknown, budget: { remaining: number }) => {
          budget.remaining -= 200;
          throw new Error('snapshot_unavailable');
        }
      );
      await schedule(env as never, log);
      expect(mockProcessPendingSupportOpsExecuteJobs).toHaveBeenCalledWith(
        env,
        log,
        { maxCallsPerRun: 400 },
        { remaining: 400 }
      );
      expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalled();
    }
  );

  it('identifies only the bounded interactive queue schedule', () => {
    expect(INTERACTIVE_ADMIN_JOB_CRON).toBe('*/5 * * * *');
    expect(isInteractiveAdminJobCron('*/5 * * * *')).toBe(true);
    expect(isInteractiveAdminJobCron('* * * * *')).toBe(false);
    expect(isInteractiveAdminJobCron('0 */6 * * *')).toBe(false);
  });

  it('runs interactive queues without periodic maintenance refreshes', async () => {
    await processInteractiveAdminJobQueues(env as never, log);

    expect(mockProcessPendingTenantDeletionJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingUserImportJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingDataExportRequests).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingSupportOpsSnapshotJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxQueriesPerRun: 200 },
      { remaining: 600 }
    );
    expect(mockProcessPendingSupportOpsExecuteJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxCallsPerRun: 400 },
      { remaining: 600 }
    );
    expect(mockProcessPendingTenantDatabaseHealthCheckJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDatabaseReconciliationJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDiscoveryReindexJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessConsentRetentionJobs).not.toHaveBeenCalled();
    expect(mockRefreshTenantDatabaseStats).not.toHaveBeenCalled();
    expect(mockRefreshTenantDatabaseHealth).not.toHaveBeenCalled();
    expect(mockRefreshTenantDatabaseReconciliation).not.toHaveBeenCalled();
    expect(mockProcessLoggingStorageMaintenanceJobs).not.toHaveBeenCalled();
  });

  it('runs the account deletion recovery in the interactive schedule only, isolating its failure', async () => {
    mockProcessAccountDeletionRecovery.mockRejectedValueOnce(new Error('core_unavailable'));

    await processInteractiveAdminJobQueues(env as never, log);

    expect(mockProcessAccountDeletionRecovery).toHaveBeenCalledWith(env, log);
    expect(log.error).toHaveBeenCalledWith(
      'Account deletion recovery failed',
      {},
      expect.any(Error)
    );
    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalledWith(env, log);

    mockProcessAccountDeletionRecovery.mockClear();
    await processScheduledAdminJobQueues(env as never, log);
    expect(mockProcessAccountDeletionRecovery).not.toHaveBeenCalled();
  });

  it('continues interactive queues when one processor fails', async () => {
    mockProcessPendingTenantDeletionJobs.mockRejectedValueOnce(new Error('boom'));

    await processInteractiveAdminJobQueues(env as never, log);

    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalledWith(env, log);
    expect(log.error).toHaveBeenCalledWith(
      'Tenant deletion job processing failed',
      {},
      expect.any(Error)
    );
  });

  it('runs all scheduled job processors in one maintenance pass', async () => {
    await processScheduledAdminJobQueues(env as never, log);

    expect(mockProcessPendingTenantDeletionJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingUserImportJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingDataExportRequests).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingSupportOpsSnapshotJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxQueriesPerRun: 200 },
      { remaining: 600 }
    );
    expect(mockProcessPendingSupportOpsExecuteJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxCallsPerRun: 400 },
      { remaining: 600 }
    );
    expect(mockProcessConsentRetentionJobs).toHaveBeenCalledWith(env, log);
    expect(mockRefreshTenantDatabaseStats).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDatabaseHealthCheckJobs).toHaveBeenCalledWith(env, log);
    expect(mockRefreshTenantDatabaseHealth).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDatabaseReconciliationJobs).toHaveBeenCalledWith(env, log);
    expect(mockRefreshTenantDatabaseReconciliation).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDiscoveryReindexJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessLoggingStorageMaintenanceJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalledWith(env, log);
  });

  it('continues remaining job processors when one processor fails', async () => {
    const failure = new Error('boom');
    mockProcessPendingUserImportJobs.mockRejectedValueOnce(failure);

    await processScheduledAdminJobQueues(env as never, log);

    expect(mockProcessPendingDataExportRequests).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingSupportOpsSnapshotJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxQueriesPerRun: 200 },
      { remaining: 600 }
    );
    expect(mockProcessPendingSupportOpsExecuteJobs).toHaveBeenCalledWith(
      env,
      log,
      { maxCallsPerRun: 400 },
      { remaining: 600 }
    );
    expect(mockRefreshTenantDatabaseStats).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDatabaseHealthCheckJobs).toHaveBeenCalledWith(env, log);
    expect(mockRefreshTenantDatabaseHealth).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDatabaseReconciliationJobs).toHaveBeenCalledWith(env, log);
    expect(mockRefreshTenantDatabaseReconciliation).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingTenantDiscoveryReindexJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessLoggingStorageMaintenanceJobs).toHaveBeenCalledWith(env, log);
    expect(mockProcessPendingGenericAdminJobs).toHaveBeenCalledWith(env, log);
    expect(log.error).toHaveBeenCalledWith('User import job processing failed', {}, failure);
  });
});
