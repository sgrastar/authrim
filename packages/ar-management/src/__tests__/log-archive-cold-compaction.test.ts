import { beforeEach, describe, expect, it, vi } from 'vitest';

const { size, plan, compactSet, manifestRewriteDue, rewriteManifests, loadTable } = vi.hoisted(
  () => ({
    size: vi.fn(),
    plan: vi.fn(),
    compactSet: vi.fn(),
    manifestRewriteDue: vi.fn(),
    rewriteManifests: vi.fn(),
    loadTable: vi.fn(),
  })
);

const compactorState = vi.hoisted(() => ({
  catalog: undefined as { loadTable(): Promise<unknown> } | undefined,
}));
vi.mock('@authrim/ar-lib-logging/iceberg', () => ({
  ColdCompactor: vi.fn(function (options: { catalog: unknown }) {
    compactorState.catalog = options.catalog as { loadTable(): Promise<unknown> };
    return { plan, compactSet, manifestRewriteDue, rewriteManifests };
  }),
  IcebergRestCatalog: vi.fn(),
  R2IcebergObjectStore: vi.fn(function () {
    return { size };
  }),
  inspectLogArchiveColdTable: (value: unknown) => value,
  logArchiveColdFingerprint: async () => 'f'.repeat(64),
}));

import type { Env } from '@authrim/ar-lib-core';
import {
  COLD_COMPACTION_MAX_SETS_PER_RUN,
  COLD_COMPACTION_RUN_BUDGET_MS,
  resolveColdArchiveConfig,
  runColdArchiveCompaction,
} from '../log-archive-cold-compaction';

const UUID = '11111111-2222-3333-4444-555555555555';
const ACCOUNT = 'a'.repeat(32);
const BUCKET = 'env-log-archive-cold';

function coldEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: ACCOUNT,
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: BUCKET,
    AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: `https://catalog.cloudflarestorage.com/${ACCOUNT}/${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: `${ACCOUNT}_${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: 'authrim_logs',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE: 'cold_v1_g1',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: UUID,
    AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: 'f'.repeat(64),
    LOG_ARCHIVE_COLD: {},
    LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'token',
    ...overrides,
  } as unknown as Env;
}

const catalogFactory = () => ({ loadTable }) as never;

describe('cold archive configuration', () => {
  it('is absent when nothing is set', () => {
    expect(resolveColdArchiveConfig({})).toBeUndefined();
  });

  it.each([
    ['a missing variable', { AUTHRIM_LOG_ARCHIVE_COLD_TABLE: undefined }, 'partial'],
    ['a missing bucket binding', { LOG_ARCHIVE_COLD: undefined }, 'bucket_binding_missing'],
    [
      'a missing token',
      { LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: undefined },
      'catalog_credentials_unavailable',
    ],
  ])('rejects %s instead of silently skipping', (_name, overrides, code) => {
    expect(() => resolveColdArchiveConfig(coldEnv(overrides))).toThrow(
      `log_archive_cold_${code === 'partial' ? 'configuration_partial' : code}`
    );
  });

  it.each([
    ['another catalog host', { AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: 'https://evil.example/x' }],
    ['a mismatched warehouse', { AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: 'other' }],
    ['a malformed account id', { AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: 'acc' }],
  ])(
    "never sends the token to a catalog that is not the cold bucket's (%s)",
    (_name, overrides) => {
      expect(() => resolveColdArchiveConfig(coldEnv(overrides))).toThrow(
        'log_archive_cold_configuration_invalid'
      );
    }
  );

  it('rejects a binding with no variables', () => {
    expect(() => resolveColdArchiveConfig({ LOG_ARCHIVE_COLD: {} } as unknown as Env)).toThrow(
      'log_archive_cold_configuration_partial'
    );
  });
});

describe('cold archive compaction run', () => {
  const assertLease = vi.fn(async () => undefined);
  beforeEach(() => {
    vi.clearAllMocks();
    loadTable.mockResolvedValue({
      metadata: { 'table-uuid': UUID, location: 's3://env-log-archive-cold/cold/t' },
    });
    manifestRewriteDue.mockResolvedValue({ due: false, manifests: 1 });
    size.mockResolvedValue(10);
  });

  it('does nothing without a cold archive', async () => {
    await expect(
      runColdArchiveCompaction({} as Env, { assertLease, createCatalog: catalogFactory })
    ).resolves.toEqual({ configured: false });
    expect(loadTable).not.toHaveBeenCalled();
  });

  it('refuses a table that is not the one setup recorded', async () => {
    loadTable.mockResolvedValue({
      metadata: { 'table-uuid': 'other', location: 's3://env-log-archive-cold/cold/t' },
    });
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory })
    ).rejects.toThrow('log_archive_cold_table_changed');
    expect(plan).not.toHaveBeenCalled();
  });

  it('refuses a table stored outside the cold bucket', async () => {
    loadTable.mockResolvedValue({
      metadata: { 'table-uuid': UUID, location: 's3://env-log-archive/hot/t' },
    });
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory })
    ).rejects.toThrow('log_archive_cold_location_changed');
  });

  it('chains each merge on the previous commit and re-checks the lease before each write', async () => {
    plan.mockResolvedValue({ baseSnapshotId: '10', sets: [{ id: 'a' }, { id: 'b' }] });
    compactSet
      .mockResolvedValueOnce({
        status: 'committed',
        snapshotId: '11',
        inputFiles: 3,
        outputFiles: 1,
        records: 9,
      })
      .mockResolvedValueOnce({
        status: 'committed',
        snapshotId: '12',
        inputFiles: 2,
        outputFiles: 1,
        records: 4,
      });
    const result = await runColdArchiveCompaction(coldEnv(), {
      assertLease,
      createCatalog: catalogFactory,
    });
    expect(compactSet.mock.calls.map((call: unknown[]) => call[1])).toEqual(['10', '11']);
    expect(assertLease).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      committedSets: 2,
      inputFiles: 5,
      outputFiles: 2,
      manifestsRewritten: false,
    });
  });

  it('stops at the first set that did not commit and leaves the rest for the next run', async () => {
    plan.mockResolvedValue({ baseSnapshotId: '10', sets: [{ id: 'a' }, { id: 'b' }] });
    compactSet.mockResolvedValueOnce({ status: 'skipped', reason: 'inputs-changed' });
    const result = await runColdArchiveCompaction(coldEnv(), {
      assertLease,
      createCatalog: catalogFactory,
    });
    expect(compactSet).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ plannedSets: 2, committedSets: 0, skippedSets: 1 });
  });

  it('treats a defined but empty setting as a (broken) cold configuration', () => {
    expect(() => resolveColdArchiveConfig({ AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: '' })).toThrow(
      'log_archive_cold_configuration_partial'
    );
  });

  it('starts no new merge once the run budget is spent', async () => {
    plan.mockResolvedValue({ baseSnapshotId: '1', sets: [{ i: 1 }, { i: 2 }] });
    let head = 1;
    compactSet.mockImplementation(async () => ({
      status: 'committed',
      snapshotId: String(++head),
      inputFiles: 2,
      outputFiles: 1,
      records: 1,
    }));
    let clock = 0;
    await runColdArchiveCompaction(coldEnv(), {
      assertLease,
      createCatalog: catalogFactory,
      now: () => {
        const value = clock;
        clock += COLD_COMPACTION_RUN_BUDGET_MS / 2 + 1;
        return value;
      },
    });
    expect(compactSet.mock.calls.length).toBeLessThan(2);
  });

  it('caps the sets merged in one run', async () => {
    const sets = Array.from({ length: COLD_COMPACTION_MAX_SETS_PER_RUN + 4 }, (_, i) => ({ i }));
    plan.mockResolvedValue({ baseSnapshotId: '1', sets });
    let head = 1;
    compactSet.mockImplementation(async () => ({
      status: 'committed',
      snapshotId: String(++head),
      inputFiles: 2,
      outputFiles: 1,
      records: 1,
    }));
    await runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory });
    expect(compactSet).toHaveBeenCalledTimes(COLD_COMPACTION_MAX_SETS_PER_RUN);
  });

  it("fails when the bucket binding cannot read the catalog's metadata file", async () => {
    size.mockRejectedValue(new Error('Iceberg object missing'));
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory })
    ).rejects.toThrow('log_archive_cold_bucket_binding_mismatch');
    expect(plan).not.toHaveBeenCalled();
  });

  it('does not plan once the budget ran out while folding manifests', async () => {
    manifestRewriteDue.mockResolvedValue({ due: true, manifests: 40, baseSnapshotId: '5' });
    rewriteManifests.mockResolvedValue({
      status: 'committed',
      snapshotId: '6',
      manifestsBefore: 40,
      manifestsAfter: 2,
    });
    let clock = 0;
    const result = await runColdArchiveCompaction(coldEnv(), {
      assertLease,
      createCatalog: catalogFactory,
      // Only the very first reading (the run start) is inside the budget.
      now: () => (clock++ === 0 ? 0 : COLD_COMPACTION_RUN_BUDGET_MS + 1),
    });
    expect(plan).not.toHaveBeenCalled();
    expect(result).toMatchObject({ budgetExhausted: true });
  });

  it('does not start a merge when the lease check itself used up the budget', async () => {
    plan.mockResolvedValue({ baseSnapshotId: '1', sets: [{ i: 1 }] });
    let clock = 0;
    const slowLease = vi.fn(async () => {
      clock += COLD_COMPACTION_RUN_BUDGET_MS + 1;
    });
    await runColdArchiveCompaction(coldEnv(), {
      assertLease: slowLease,
      createCatalog: catalogFactory,
      now: () => clock,
    });
    expect(compactSet).not.toHaveBeenCalled();
  });

  it('keeps the cause of a transient storage failure instead of reporting a bad binding', async () => {
    size.mockRejectedValue(new Error('R2 unavailable'));
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory })
    ).rejects.toThrow('R2 unavailable');
  });

  it('treats a defined but empty token as a (broken) cold configuration', () => {
    expect(() => resolveColdArchiveConfig({ LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: '' })).toThrow(
      'log_archive_cold_configuration_partial'
    );
  });

  it('refuses a table whose shape no longer matches the recorded fingerprint', async () => {
    await expect(
      runColdArchiveCompaction(
        coldEnv({ AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: '0'.repeat(64) }),
        { assertLease, createCatalog: catalogFactory }
      )
    ).rejects.toThrow('log_archive_cold_physical_fingerprint_changed');
    expect(plan).not.toHaveBeenCalled();
  });

  it('stops when a later reload returns another table at the same location', async () => {
    plan.mockImplementation(async () => {
      // The compactor reloads through the pinned catalog; swap the table underneath it.
      loadTable.mockResolvedValue({
        metadata: { 'table-uuid': 'replaced', location: 's3://env-log-archive-cold/cold/t' },
      });
      await compactorState.catalog?.loadTable();
      return undefined;
    });
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory })
    ).rejects.toThrow('log_archive_cold_table_changed');
  });

  it('folds manifests before planning, so a long manifest list cannot block the merges', async () => {
    const order: string[] = [];
    manifestRewriteDue.mockImplementation(async () => {
      order.push('due');
      return { due: true, manifests: 600, baseSnapshotId: '5' };
    });
    rewriteManifests.mockImplementation(async () => {
      order.push('rewrite');
      return { status: 'committed', snapshotId: '6', manifestsBefore: 600, manifestsAfter: 2 };
    });
    plan.mockImplementation(async () => {
      order.push('plan');
      return undefined;
    });
    await runColdArchiveCompaction(coldEnv(), { assertLease, createCatalog: catalogFactory });
    expect(order).toEqual(['due', 'rewrite', 'plan']);
  });

  it('rewrites manifests when due', async () => {
    plan.mockResolvedValue(undefined);
    manifestRewriteDue.mockResolvedValue({ due: true, manifests: 40, baseSnapshotId: '20' });
    rewriteManifests.mockResolvedValue({
      status: 'committed',
      snapshotId: '21',
      manifestsBefore: 40,
      manifestsAfter: 2,
    });
    const result = await runColdArchiveCompaction(coldEnv(), {
      assertLease,
      createCatalog: catalogFactory,
    });
    expect(rewriteManifests).toHaveBeenCalledWith('20');
    expect(result).toMatchObject({ plannedSets: 0, manifestsRewritten: true });
  });

  it('stops before writing when the lease is lost', async () => {
    plan.mockResolvedValue({ baseSnapshotId: '10', sets: [{ id: 'a' }] });
    const lost = vi.fn(async () => {
      throw new Error('scheduled_task_lease_lost');
    });
    await expect(
      runColdArchiveCompaction(coldEnv(), { assertLease: lost, createCatalog: catalogFactory })
    ).rejects.toThrow('scheduled_task_lease_lost');
    expect(compactSet).not.toHaveBeenCalled();
  });
});
