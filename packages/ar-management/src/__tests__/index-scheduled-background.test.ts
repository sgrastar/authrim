import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runTenantBackupCoveredEffect, type Env } from '@authrim/ar-lib-core';
const mocks = vi.hoisted(() => ({
  maintenance: vi.fn(),
  operations: vi.fn(),
  iceberg: vi.fn(),
}));
vi.mock('../tenant-backup-services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tenant-backup-services')>()),
  processTenantBackupMaintenance: mocks.maintenance,
}));
vi.mock('../tenant-backup-operation-dispatcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tenant-backup-operation-dispatcher')>()),
  processTenantBackupOperations: mocks.operations,
}));
vi.mock('../log-iceberg-maintenance', () => ({ runLogIcebergScheduledMaintenance: mocks.iceberg }));
vi.mock('../r2-storage-maintenance', async (original) => ({
  ...(await original<typeof import('../r2-storage-maintenance')>()),
  runTrackedMaintenanceTask: async (
    _env: unknown,
    _id: string,
    operation: () => Promise<unknown>
  ) => {
    await operation();
  },
}));
import worker from '../index';

function environment(environmentAdmitted: boolean) {
  const requests: Record<string, unknown>[] = [];
  const control = {
    acquireTenantBackupMutationPermit: vi.fn(async (request: Record<string, unknown>) => {
      requests.push(request);
      return { admitted: true };
    }),
    completeTenantBackupMutationPermit: vi.fn(async () => {}),
    acquireEnvironmentBackupMutationPermit: vi.fn(async (request: Record<string, unknown>) => {
      requests.push(request);
      return { admitted: environmentAdmitted };
    }),
    completeEnvironmentBackupMutationPermit: vi.fn(async () => {}),
  };
  const env = {
    TENANT_BACKUP_WRAPPING_KEY: 'a'.repeat(64),
    EXPORT_ARTIFACTS: {} as R2Bucket,
    CONTROL: control,
  } as unknown as Env;
  return { env, control, requests };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.maintenance.mockResolvedValue({ keysRemoved: 0 });
  mocks.operations.mockResolvedValue({ inspected: 0, advanced: 0, failures: 0, failureCodes: [] });
  mocks.iceberg.mockResolvedValue({ ran: true, mode: 'scheduled' });
});

describe('management cron as background work', () => {
  it('asks for background permits for maintenance, and not for backup operations', async () => {
    const { env, control, requests } = environment(true);
    mocks.iceberg.mockImplementation(async (_event: ScheduledEvent, covered: Env) => {
      // A log writer builds its own input from env.CONTROL.
      await runTenantBackupCoveredEffect(
        { CONTROL: covered.CONTROL, TENANT_BACKUP_WRAPPING_KEY: 'required' },
        { tenantId: 'tenant-a' },
        async () => undefined
      );
      return { ran: true, mode: 'scheduled' };
    });
    let operationsControl: unknown;
    mocks.operations.mockImplementation(async (covered: Env) => {
      operationsControl = covered.CONTROL;
      return { inspected: 0, advanced: 0, failures: 0, failureCodes: [] };
    });
    await worker.scheduled({ cron: '* * * * *' } as ScheduledEvent, env);
    expect(requests).toEqual([
      { tenantId: 'tenant-a', permitId: expect.any(String) as string, background: true },
      { permitId: expect.any(String) as string, background: true },
    ]);
    // The backup operations keep the unmarked binding: an export is not background work.
    expect(operationsControl).toBe(control);
  });

  it('skips the covered cron work quietly while an export notice refuses it', async () => {
    const { env, control } = environment(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await worker.scheduled({ cron: '* * * * *' } as ScheduledEvent, env);
      const logged = [...warn.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
      expect(logged).not.toContain('Scheduled mutations deferred by backup admission');
      expect(control.acquireEnvironmentBackupMutationPermit).toHaveBeenCalledWith(
        expect.objectContaining({ background: true })
      );
      expect(control.completeEnvironmentBackupMutationPermit).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
