import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenantBackupMutationDeferredError,
  TenantBackupMutationUnavailableError,
  type Env,
} from '@authrim/ar-lib-core';
import {
  runLogIcebergScheduledMaintenance,
  snapshotMaintenanceSeconds,
} from '../log-iceberg-maintenance';
const mocks = vi.hoisted(() => ({
  delivery: vi.fn(),
  export: vi.fn(),
  retry: vi.fn(),
  reclaim: vi.fn(),
  retention: vi.fn(),
  snapshots: vi.fn(),
  erasure: vi.fn(),
  hotExpiry: vi.fn(),
  hotPurge: vi.fn(),
  hotPurgeReverify: vi.fn(),
  erasureReverify: vi.fn(),
  parse: vi.fn(),
  activate: vi.fn(),
  reconcile: vi.fn(),
  query: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  settings: vi.fn(),
  stores: vi.fn(),
  resumePiiPurge: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  ensureDatabaseAdapter: () => ({ query: mocks.query }),
  resolvePlatformSettingsWithSources: mocks.settings,
  resolveTenantAssignedDatabaseSourcesFromRegistry: mocks.stores,
}));
vi.mock('@authrim/ar-lib-core/services/audit/index', () => ({
  createAuditService: () => ({ resumePendingPIIPurge: mocks.resumePiiPurge }),
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-config', () => ({
  resolveLogIcebergConfig: mocks.parse,
  assertLogIcebergActivated: mocks.activate,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-delivery', () => ({
  runLogIcebergDelivery: mocks.delivery,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-export', () => ({
  runLogIcebergExport: mocks.export,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-retry-cleanup', () => ({
  runLogIcebergRetryCleanup: mocks.retry,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-intent-reclaim', () => ({
  runLogIcebergIntentReclaim: mocks.reclaim,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-retention', () => ({
  runLogIcebergRetention: mocks.retention,
  runLogIcebergSnapshotMaintenance: mocks.snapshots,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-subject-erasure', () => ({
  eraseLogIcebergSubject: mocks.erasure,
  runLogIcebergHotOnlySubjectErasureReverification: mocks.erasureReverify,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-hot-only-deletion', () => ({
  runLogIcebergHotOnlyExpiry: mocks.hotExpiry,
  runLogIcebergHotOnlyTenantPurge: mocks.hotPurge,
  runLogIcebergHotOnlyTenantPurgeReverification: mocks.hotPurgeReverify,
}));
const env = {} as Env;
Object.assign(env, {
  DB_ADMIN: {},
  AUTHRIM_CONFIG: { get: mocks.get, put: mocks.put },
  LOG_ARCHIVE_WRITER: { reconcileCorePublications: mocks.reconcile },
});
const SECONDS = 'log-storage.archive_snapshot_maintenance_seconds';
const tick = (minute = 0) =>
  runLogIcebergScheduledMaintenance({ cron: '* * * * *', scheduledTime: minute * 60000 }, env);
describe('new-mode maintenance on the existing minute tick', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.parse.mockReturnValue({
      mode: 'scheduled',
      exportIntervalMinutes: 10,
      generation: 'generation',
      tableUuid: 'uuid',
    });
    mocks.query.mockResolvedValue([]);
    mocks.get.mockResolvedValue(null);
    mocks.put.mockResolvedValue(undefined);
    mocks.reconcile.mockResolvedValue({});
    mocks.delivery.mockResolvedValue({ queued: 0 });
    mocks.export.mockResolvedValue({ moved: 0 });
    mocks.retry.mockResolvedValue({});
    mocks.reclaim.mockResolvedValue({});
    mocks.retention.mockResolvedValue({ complete: false, progressed: false });
    mocks.snapshots.mockResolvedValue({ complete: false, progressed: false });
    mocks.erasure.mockResolvedValue({ complete: false });
    mocks.hotExpiry.mockResolvedValue({ removed: 0, failed: 0, deferred: 0, complete: true });
    mocks.hotPurge.mockResolvedValue({
      removed: 0,
      failed: 0,
      deferred: 0,
      completed: 0,
      complete: true,
    });
    // No override stored: the resolver answers with the declared default.
    mocks.settings.mockResolvedValue({ values: { [SECONDS]: 30 }, sources: {}, locked: [] });
  });
  it('recovers publications, delivery and retry objects without exporting DB bodies in pipeline mode', async () => {
    mocks.parse.mockReturnValue({
      mode: 'pipeline',
      exportIntervalMinutes: null,
      generation: 'generation',
      tableUuid: 'uuid',
    });
    expect(await tick(1)).toEqual({ ran: true, mode: 'pipeline' });
    expect(mocks.reconcile).toHaveBeenCalledWith({ limit: 16 });
    expect(mocks.delivery).toHaveBeenCalledWith(env);
    expect(mocks.retry).toHaveBeenCalledWith(env);
    expect(mocks.reclaim).toHaveBeenCalledWith(env);
    expect(mocks.export).not.toHaveBeenCalled();
    expect(
      mocks.query.mock.calls.every(([sql]) => !String(sql).includes('FROM log_iceberg_records'))
    ).toBe(true);
  });
  it('runs lifecycle every minute but exports only on the scheduled cadence', async () => {
    expect(await tick(9)).toEqual({ ran: true, mode: 'scheduled' });
    expect(mocks.export).not.toHaveBeenCalled();
    expect(mocks.snapshots).toHaveBeenCalledOnce();
    await tick(10);
    expect(mocks.export).toHaveBeenCalledWith(env);
    expect(mocks.delivery).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.reclaim).not.toHaveBeenCalled();
  });
  it('does not run unrelated ticks or invalid configuration', async () => {
    expect(
      await runLogIcebergScheduledMaintenance({ cron: '*/10 * * * *', scheduledTime: 0 }, env)
    ).toEqual({ ran: false });
    expect(mocks.parse).not.toHaveBeenCalled();
    mocks.activate.mockImplementation(() => {
      throw new Error('not ready');
    });
    await expect(tick()).rejects.toThrow('not ready');
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.export).not.toHaveBeenCalled();
  });
  it('keeps local hot bodies and never pretends to export to a remote Catalog', async () => {
    mocks.parse.mockReturnValue({ mode: 'scheduled', localStagingOnly: true });
    await tick();
    expect(mocks.reconcile).toHaveBeenCalledOnce();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.export).not.toHaveBeenCalled();
    expect(mocks.snapshots).not.toHaveBeenCalled();
    // Local staging keeps today's behaviour: no hot-only deletion either.
    for (const step of [mocks.hotExpiry, mocks.hotPurge, mocks.erasure])
      expect(step).not.toHaveBeenCalled();
  });
  const hotOnly = {
    mode: 'scheduled',
    localStagingOnly: true,
    hotOnly: true,
    exportIntervalMinutes: null,
    tableUuid: null,
    generation: 'generation',
  };
  it('runs every database-local deletion in hot-only, and nothing that needs the remote archive', async () => {
    mocks.parse.mockReturnValue(hotOnly);
    mocks.query.mockResolvedValueOnce([
      {
        id: 'b'.repeat(64),
        tenant_id: 'tenant-a',
        subject_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    ]);
    // An export minute for any interval: it must still not export.
    expect(await tick(0)).toEqual({ ran: true, mode: 'scheduled' });
    expect(mocks.reconcile).toHaveBeenCalledOnce();
    for (const step of [mocks.hotExpiry, mocks.hotPurge]) {
      expect(step).toHaveBeenCalledOnce();
      const [stepEnv, options] = step.mock.calls[0] as [Env, { deadline: number }];
      expect(stepEnv).toBe(env);
      expect(Number.isSafeInteger(options.deadline)).toBe(true);
    }
    expect(mocks.erasure).toHaveBeenCalledWith(env, {
      tenantId: 'tenant-a',
      sourceDataset: 'pii.pii_log',
      subjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    // Only the erasure page is read: no retention or PII purge scope of the remote archive.
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(String(mocks.query.mock.calls[0][0])).toContain('FROM log_iceberg_governance');
    expect(mocks.put).toHaveBeenCalledWith('jobs:log-iceberg:erasure-cursor:generation', '');
    for (const step of [mocks.export, mocks.retention, mocks.snapshots, mocks.delivery])
      expect(step).not.toHaveBeenCalled();
  });
  it('re-verifies completed purges and erasures in hot-only, each with its own share after the requested work', async () => {
    mocks.parse.mockReturnValue(hotOnly);
    const order: string[] = [];
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      // The requested purge uses up far more than its own budget.
      mocks.hotPurge.mockImplementation(async () => {
        order.push('purge');
        clock += 60_000;
        return { removed: 0, failed: 0, deferred: 0, completed: 0, complete: true };
      });
      const reverify = (name: string) => async (_env: Env, options: { deadline: number }) => {
        order.push(name);
        // Still has its own time left when it starts.
        expect(options.deadline).toBeGreaterThan(clock);
        return { verified: 1, stragglers: 0, failed: 0, deferred: 0 };
      };
      mocks.hotPurgeReverify.mockImplementation(reverify('purge_reverify'));
      mocks.erasureReverify.mockImplementation(reverify('erasure_reverify'));
      await expect(tick(0)).resolves.toEqual({ ran: true, mode: 'scheduled' });
      expect(order).toEqual(['purge', 'purge_reverify', 'erasure_reverify']);
      for (const step of [mocks.hotPurgeReverify, mocks.erasureReverify]) {
        expect(step).toHaveBeenCalledOnce();
        const [stepEnv, options] = step.mock.calls[0] as [Env, { deadline: number }];
        expect(stepEnv).toBe(env);
        expect(Number.isSafeInteger(options.deadline)).toBe(true);
      }
      // A failed re-verification is a failed run.
      mocks.erasureReverify.mockResolvedValueOnce({
        verified: 0,
        stragglers: 0,
        failed: 1,
        deferred: 0,
      });
      await expect(tick(0)).rejects.toThrow('log_iceberg_maintenance_deferred');
    } finally {
      now.mockRestore();
    }
  });
  it('re-verifies nothing outside hot-only', async () => {
    mocks.parse.mockReturnValue({ mode: 'scheduled', localStagingOnly: true });
    await tick();
    mocks.parse.mockReturnValue({
      mode: 'scheduled',
      exportIntervalMinutes: 10,
      generation: 'generation',
      tableUuid: 'uuid',
    });
    await tick(1);
    for (const step of [mocks.hotPurgeReverify, mocks.erasureReverify])
      expect(step).not.toHaveBeenCalled();
  });
  it('reports a failed hot-only deletion, but not one a tenant backup deferred', async () => {
    mocks.parse.mockReturnValue(hotOnly);
    mocks.hotExpiry.mockResolvedValueOnce({ removed: 0, failed: 0, deferred: 2, complete: false });
    await expect(tick(0)).resolves.toEqual({ ran: true, mode: 'scheduled' });
    mocks.hotPurge.mockResolvedValueOnce({
      removed: 0,
      failed: 1,
      deferred: 0,
      completed: 0,
      complete: false,
    });
    await expect(tick(0)).rejects.toThrow('log_iceberg_maintenance_deferred');
    mocks.hotExpiry.mockRejectedValueOnce(new Error('log_iceberg_admin_database_unavailable'));
    await expect(tick(0)).rejects.toThrow('log_iceberg_maintenance_deferred');
    // A failing stage does not stop the later ones.
    expect(mocks.hotPurge).toHaveBeenCalledTimes(3);
  });
  it('stops a waiting scope after one step and advances past a failing tenant', async () => {
    const a = { id: 'a'.repeat(64), tenant_id: 'tenant-a', source_dataset: 'core.audit_log' };
    const b = { id: 'b'.repeat(64), tenant_id: 'tenant-b', source_dataset: 'core.audit_log' };
    mocks.query.mockResolvedValueOnce([a, b]).mockResolvedValueOnce([]);
    mocks.retention.mockRejectedValueOnce(new Error('frozen'));
    await expect(tick(1)).rejects.toThrow('log_iceberg_maintenance_deferred');
    expect(mocks.retention).toHaveBeenCalledTimes(2);
    expect(mocks.retention).toHaveBeenLastCalledWith(env, {
      tenantId: 'tenant-b',
      sourceDataset: 'core.audit_log',
    });
    expect(
      mocks.put.mock.calls.filter(([key]) => String(key).includes('retention-cursor'))
    ).toEqual([['jobs:log-iceberg:retention-cursor:generation', '']]);
    expect(mocks.snapshots).toHaveBeenCalledOnce();
  });
  it('treats a scope that waits for a tenant backup export as skipped, not failed', async () => {
    const a = { id: 'a'.repeat(64), tenant_id: 'tenant-a', source_dataset: 'core.audit_log' };
    mocks.query.mockResolvedValueOnce([a]).mockResolvedValueOnce([]);
    mocks.retention.mockRejectedValueOnce(new TenantBackupMutationDeferredError());
    mocks.snapshots.mockRejectedValueOnce(new TenantBackupMutationDeferredError());
    await expect(tick(1)).resolves.toEqual({ ran: true, mode: 'scheduled' });
    // Any other refusal is still a failed run.
    mocks.query.mockResolvedValueOnce([a]).mockResolvedValueOnce([]);
    mocks.retention.mockRejectedValueOnce(new TenantBackupMutationUnavailableError());
    await expect(tick(1)).rejects.toThrow('log_iceberg_maintenance_deferred');
  });
  it('limits progressing work to four steps per scope and resumes subject erasure', async () => {
    mocks.query
      .mockResolvedValueOnce([
        { id: 'a'.repeat(64), tenant_id: 'tenant-a', source_dataset: 'core.audit_log' },
      ])
      .mockResolvedValueOnce([
        {
          id: 'b'.repeat(64),
          tenant_id: 'tenant-a',
          subject_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
      ]);
    mocks.retention.mockResolvedValue({ complete: false, progressed: true });
    await tick(1);
    expect(mocks.retention).toHaveBeenCalledTimes(4);
    expect(mocks.erasure).toHaveBeenCalledWith(env, {
      tenantId: 'tenant-a',
      sourceDataset: 'pii.pii_log',
      subjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
  });
  it('keeps stepping the snapshot clean-up past four steps while it progresses', async () => {
    for (let i = 0; i < 9; i++)
      mocks.snapshots.mockResolvedValueOnce({ complete: false, progressed: true });
    await tick(1);
    expect(mocks.snapshots).toHaveBeenCalledTimes(10);
  });
  describe('snapshot clean-up time', () => {
    /** Each step takes `stepMs`; `before` is the time the earlier stages of the run took. */
    async function stepsIn(stepMs: number, before = 0) {
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      mocks.reconcile.mockImplementation(async () => {
        now += before;
        return {};
      });
      mocks.snapshots.mockImplementation(async () => {
        now += stepMs;
        return { complete: false, progressed: true };
      });
      try {
        await tick(1);
      } finally {
        clock.mockRestore();
      }
      return mocks.snapshots.mock.calls.length;
    }
    const stored = (value: unknown) =>
      mocks.settings.mockResolvedValue({ values: { [SECONDS]: value }, sources: {}, locked: [] });

    it('stops when the default 30 s are used up', async () => {
      // Steps start at 0, 7, 14, 21 and 28 s.
      expect(await stepsIn(7_000)).toBe(5);
      expect(mocks.settings).toHaveBeenCalledWith(env, 'log-storage', {});
    });
    it('follows the stored setting', async () => {
      stored(14);
      expect(await stepsIn(7_000)).toBe(2);
    });
    it('starts no step later than 40 s after the run began, counting the earlier stages', async () => {
      stored(40);
      // Steps start at 0, 7, ... 35 s.
      expect(await stepsIn(7_000)).toBe(6);
      mocks.snapshots.mockClear();
      // 20 s already spent: steps start at 0, 7 and 14 s.
      expect(await stepsIn(7_000, 20_000)).toBe(3);
    });
    it('keeps the 10 s it always had when the earlier stages were slow', async () => {
      // 60 s already spent: steps start at 0 and 7 s.
      expect(await stepsIn(7_000, 60_000)).toBe(2);
    });
    it('honours a setting below 10 s, also after slow earlier stages', async () => {
      stored(5);
      expect(await stepsIn(1_000)).toBe(5);
      mocks.snapshots.mockClear();
      expect(await stepsIn(1_000, 60_000)).toBe(5);
    });
    it('never runs more than the step bound in one run', async () => {
      mocks.snapshots.mockResolvedValue({ complete: false, progressed: true });
      await tick(1);
      expect(mocks.snapshots).toHaveBeenCalledTimes(128);
    });
    it('keeps the stored value inside its range', async () => {
      for (const [value, seconds] of [
        [35, 35],
        [1, 5],
        [500, 40],
        ['20', 20],
        [1.5, 30],
        [undefined, 30],
        [null, 30],
      ] as const) {
        stored(value);
        expect(await snapshotMaintenanceSeconds(env)).toBe(seconds);
      }
    });
    it('keeps the variable when the settings read fails, read the way the resolver reads it', async () => {
      mocks.settings.mockRejectedValue(new Error('kv down'));
      const withVariable = (value?: string) =>
        snapshotMaintenanceSeconds({
          ...env,
          AUTHRIM_LOG_ARCHIVE_SNAPSHOT_MAINTENANCE_SECONDS: value,
        });
      for (const [value, seconds] of [
        [undefined, 30],
        ['35', 35],
        [' 5 ', 5],
        ['1', 5],
        ['1000', 40],
        ['-3', 5],
        ['12.9', 12],
        ['abc', 30],
        ['', 30],
      ] as const)
        expect(await withVariable(value)).toBe(seconds);
      expect(mocks.settings).toHaveBeenCalledTimes(9);
    });
  });
  it('does not starve lifecycle when publication reconciliation or export is unavailable', async () => {
    mocks.reconcile.mockRejectedValue(new Error('unavailable'));
    mocks.export.mockRejectedValue(new Error('catalog down'));
    await expect(tick()).rejects.toThrow('log_iceberg_maintenance_deferred');
    expect(mocks.snapshots).toHaveBeenCalledOnce();
  });
  it('records returned delivery failures instead of reporting a successful maintenance run', async () => {
    mocks.parse.mockReturnValue({
      mode: 'pipeline',
      exportIntervalMinutes: null,
      generation: 'generation',
      tableUuid: 'uuid',
    });
    mocks.delivery.mockResolvedValue({ failed: 1, queued: 0 });
    await expect(tick()).rejects.toThrow('log_iceberg_maintenance_deferred');
    expect(mocks.retry).toHaveBeenCalledOnce();
    expect(mocks.snapshots).toHaveBeenCalledOnce();
  });
  it('rejects invalid cursor metadata instead of resetting progress silently', async () => {
    mocks.get.mockResolvedValue('bad-cursor');
    await expect(tick(1)).rejects.toThrow('log_iceberg_maintenance_cursor_invalid');
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it('caps snapshot and later stages to an explicit caller deadlineMs even below the 10 s snapshot floor', async () => {
    let now = 1_000_000;
    mocks.reconcile.mockImplementation(async () => {
      now += 1_000;
      return {};
    });
    mocks.snapshots.mockImplementation(async () => {
      now += 1_500;
      return { complete: false, progressed: true };
    });
    await runLogIcebergScheduledMaintenance({ cron: '* * * * *', scheduledTime: 60_000 }, env, {
      deadlineMs: 1_003_000,
      clock: () => now,
    });
    // Reconcile ends at +1 s (2 s left before +3 s), cursor duties finish at +1 s, so at most 2 snapshot
    // steps (+1.0 s and +2.5 s) run instead of the 10 s floor, plus rotation state is saved.
    expect(mocks.snapshots).toHaveBeenCalledTimes(2);
    expect(mocks.put).toHaveBeenCalledWith('jobs:log-iceberg:stage-rotation:generation', '1');
  });
  it('rotates reconcile and export along with retention, erasure, pii_purge, and snapshot so a 36 s export cannot starve any lifecycle duty', async () => {
    mocks.parse.mockReturnValue({
      mode: 'scheduled',
      exportIntervalMinutes: 1,
      generation: 'generation',
      tableUuid: 'uuid',
    });
    const kvState = new Map<string, string>();
    mocks.get.mockImplementation(async (key: string) => kvState.get(key) ?? null);
    mocks.put.mockImplementation(async (key: string, value: string) => {
      kvState.set(key, value);
    });
    mocks.stores.mockResolvedValue([{ source: {}, bindingRef: 'PII_A' }]);
    mocks.resumePiiPurge.mockResolvedValue({ success: true, pending: false });
    mocks.retention.mockResolvedValue({ complete: true, progressed: true });
    mocks.erasure.mockResolvedValue({ complete: true });
    mocks.snapshots.mockResolvedValue({ complete: true, progressed: true });

    let now = 1_000_000;
    // Pathological case: export alone consumes 36 s (> 35 s caller budget) whenever it runs.
    mocks.export.mockImplementation(async () => {
      now += 36_000;
      return { moved: 100 };
    });
    mocks.query.mockImplementation(async (sql: string) => {
      now += 500;
      const text = String(sql);
      if (text.includes('NOT LIKE ?')) {
        return [{ id: 'a'.repeat(64), tenant_id: 'tenant-a', source_dataset: 'core.audit_log' }];
      }
      if (text.includes('FROM log_iceberg_governance')) {
        return [
          {
            id: 'b'.repeat(64),
            tenant_id: 'tenant-a',
            subject_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          },
        ];
      }
      if (text.includes("LIKE ? ESCAPE '!'")) {
        return [{ id: 'c'.repeat(64), tenant_id: 'tenant-a', source_dataset: 'pii.pii_log' }];
      }
      if (text.includes('FROM pii_coordination_state')) {
        return [
          {
            id: '00000000-0000-4000-8000-000000000001',
            user_id: 'user-1',
            created_at: 10,
          },
        ];
      }
      return [];
    });

    // Run 6 consecutive ticks (even with fixed scheduledTime = 0 to prove KV-backed rotation works
    // independently of schedule cadence).
    for (let run = 0; run < 6; run += 1) {
      const runStart = now;
      await runLogIcebergScheduledMaintenance({ cron: '* * * * *', scheduledTime: 0 }, env, {
        deadlineMs: runStart + 35_000,
        clock: () => now,
      });
      now += 1_000;
    }

    expect(mocks.reconcile).toHaveBeenCalled();
    expect(mocks.export).toHaveBeenCalled();
    expect(mocks.retention).toHaveBeenCalled();
    expect(mocks.erasure).toHaveBeenCalled();
    expect(mocks.resumePiiPurge).toHaveBeenCalledWith(
      'tenant-a',
      'user-1',
      '00000000-0000-4000-8000-000000000001'
    );
    expect(mocks.snapshots).toHaveBeenCalled();
  });

  it('keeps the outer retention cursor before an incomplete scope when step 4 crosses the stage deadline', async () => {
    let now = 1_000_000;
    const kvState = new Map<string, string>([
      // Start rotation directly on runRetentionStage (index 2).
      ['jobs:log-iceberg:stage-rotation:generation', '2'],
      ['jobs:log-iceberg:retention-cursor:generation', '0'.repeat(64)],
    ]);
    mocks.get.mockImplementation(async (key: string) => kvState.get(key) ?? null);
    mocks.put.mockImplementation(async (key: string, value: string) => {
      kvState.set(key, value);
    });
    // Full page of 8 scopes so cursor wrap-around does not mask cursor advancement.
    const fullPage = Array.from({ length: 8 }, (_, idx) => ({
      id: `${idx + 1}`.repeat(64),
      tenant_id: `tenant-${idx + 1}`,
      source_dataset: 'core.audit_log',
    }));
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("job_type='log_iceberg_retention'") && sql.includes('NOT LIKE')) {
        return fullPage;
      }
      return [];
    });
    let retentionStep = 0;
    mocks.retention.mockImplementation(async () => {
      retentionStep += 1;
      if (retentionStep === 4) {
        // Cross the stage deadline during the 4th (final) step while still incomplete!
        now += 15_000;
      }
      return { complete: false, processed: 32, progressed: true };
    });

    await runLogIcebergScheduledMaintenance({ cron: '* * * * *', scheduledTime: 0 }, env, {
      deadlineMs: now + 12_000,
      clock: () => now,
    });
    expect(retentionStep).toBe(4);
    // Outer cursor must NOT advance to `1111...` because scope 1 was interrupted by deadline while incomplete!
    expect(kvState.get('jobs:log-iceberg:retention-cursor:generation')).toBe('0'.repeat(64));
  });
});

describe('the run log', () => {
  const pipeline = {
    mode: 'pipeline',
    exportIntervalMinutes: null,
    generation: 'generation',
    tableUuid: 'uuid',
  };
  const lines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map((call) => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>;
        } catch {
          return {};
        }
      })
      .filter((line) => line.module === 'LOG-ARCHIVE-MAINTENANCE');
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.parse.mockReturnValue(pipeline);
    mocks.query.mockResolvedValue([]);
    mocks.get.mockResolvedValue(null);
    mocks.put.mockResolvedValue(undefined);
    mocks.reconcile.mockResolvedValue({});
    mocks.delivery.mockResolvedValue({ queued: 0 });
    mocks.retry.mockResolvedValue({});
    mocks.reclaim.mockResolvedValue({});
    mocks.snapshots.mockResolvedValue({ complete: false, progressed: false });
    mocks.settings.mockResolvedValue({ values: { [SECONDS]: 30 }, sources: {}, locked: [] });
  });
  it('names the time each stage took when the run succeeds', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await tick(1);
    const [line] = lines(info);
    expect(line?.message).toBe('Log archive maintenance run completed');
    expect(Object.keys(line?.stageMs as object)).toEqual([
      'reconcile',
      'delivery',
      'retry_cleanup',
      'intent_reclaim',
      'snapshot',
    ]);
    expect(line?.failures).toEqual([]);
    info.mockRestore();
  });
  it('names the stage that failed and its error code, and never free error text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.delivery.mockRejectedValue(new Error('log_iceberg_catalog_timeout'));
    mocks.snapshots.mockRejectedValue(new Error('Request to https://example.test/a?b failed'));
    mocks.retry.mockResolvedValue({ failed: 2 });
    await expect(tick(1)).rejects.toThrow('log_iceberg_maintenance_deferred');
    const [line] = lines(warn);
    expect(line?.message).toBe('Log archive maintenance run had failed stages');
    expect(line?.failures).toEqual([
      { stage: 'delivery', code: 'log_iceberg_catalog_timeout' },
      { stage: 'retry_cleanup', code: 'reported_failed' },
      { stage: 'snapshot', code: 'error' },
    ]);
    warn.mockRestore();
  });
  it('does not count a run a tenant backup asked to wait as a failed stage', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.delivery.mockRejectedValue(new TenantBackupMutationDeferredError());
    await tick(1);
    expect(lines(info)[0]?.failures).toEqual([]);
    info.mockRestore();
  });
  it('logs the work hot-only stages deferred, a skipped re-verification visit included, without failing', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.parse.mockReturnValue({
      mode: 'scheduled',
      hotOnly: true,
      exportIntervalMinutes: null,
      tableUuid: null,
      generation: 'generation',
    });
    mocks.hotExpiry.mockResolvedValue({ removed: 0, failed: 0, deferred: 2, complete: false });
    mocks.hotPurge.mockResolvedValue({
      removed: 0,
      failed: 0,
      deferred: 0,
      completed: 0,
      complete: true,
    });
    mocks.hotPurgeReverify.mockResolvedValue({
      verified: 1,
      stragglers: 0,
      failed: 0,
      deferred: 0,
    });
    mocks.erasureReverify.mockResolvedValue({ verified: 0, stragglers: 0, failed: 0, deferred: 1 });
    await expect(tick(0)).resolves.toEqual({ ran: true, mode: 'scheduled' });
    const [line] = lines(info);
    expect(line?.message).toBe('Log archive maintenance run completed');
    expect(line?.failures).toEqual([]);
    expect(line?.deferred).toEqual({ expiry: 2, erasure_reverify: 1 });
    info.mockRestore();
  });
});
