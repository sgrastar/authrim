import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { icebergFixture } from './log-iceberg-test-fixture';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
  parseLogIcebergRetentionJobConfig,
} from '../log-iceberg-retention-scope';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  runLogIcebergPhysicalErasureStep,
  runLogIcebergPhysicalMetadataStep,
  runLogIcebergPhysicalRetentionStep,
  type LogIcebergPhysicalErasurePorts,
} from '../log-iceberg-physical-erasure';

/**
 * Entry validation of the physical removal steps: the job must exist and match the caller's scope
 * exactly, the catalog snapshot inventory must be sane, and a backup capture pauses everything.
 */
const erasureId = 'e'.repeat(64);
const retentionId = 'f'.repeat(64);
const tenantKey = 'key-a';
const subjectId = 'd0a48aee-cfee-47f4-b28f-d1891473f2bd';
const token = '0'.repeat(36);

describe('physical removal step entry validation', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let gc: LogIcebergPhysicalErasurePorts;
  let capturing: Set<string>;
  beforeEach(async () => {
    f = await icebergFixture();
    capturing = new Set([tenantKey]);
    f.db
      .prepare(
        `INSERT INTO log_iceberg_governance(id,governance_kind,tenant_id,tenant_key,source_dataset,subject_id,state,created_at,updated_at) VALUES(?,'subject_erasure',?,?,?,?,?,?,?)`
      )
      .run(erasureId, 'tenant-a', tenantKey, 'pii.pii_log', subjectId, 'pending', 1, 1);
    const retention = f.db.prepare(
      `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) VALUES(?,?,?,'log_iceberg_retention',?,?,?,'[]','none',?,?)`
    );
    retention.run(
      retentionId,
      'tenant-a',
      tenantKey,
      'pending',
      encodeLogIcebergRetentionScopeKey({
        tableUuid: f.config.tableUuid,
        storageGeneration: 'g',
        tenantKey,
        sourceDataset: 'core.audit_log',
      }),
      encodeLogIcebergRetentionJobConfig({
        table_uuid: f.config.tableUuid,
        storage_generation: 'g',
        source_dataset: 'core.audit_log',
        cutoff: 500,
        snapshot_id: null,
      }),
      1,
      1
    );
    retention.run(
      '1'.repeat(64),
      '',
      '__environment__',
      'pending',
      encodeLogIcebergRetentionScopeKey({
        tableUuid: f.config.tableUuid,
        storageGeneration: 'g',
        tenantKey: '__environment__',
        sourceDataset: 'system.snapshot_gc',
      }),
      encodeLogIcebergRetentionJobConfig({
        table_uuid: f.config.tableUuid,
        storage_generation: 'g',
        source_dataset: 'system.snapshot_gc',
        cutoff: 700,
        snapshot_id: null,
      }),
      1,
      1
    );
    gc = {
      ...f.ports,
      capturingTenantKeys: async () => capturing,
      objects: {
        head: async () => null,
        delete: async () => undefined,
        markErased: async () => undefined,
        list: async () => ({ paths: [] }),
      },
    };
  });
  afterEach(() => f.db.close());

  const erase = async (patch: Record<string, unknown> = {}, config = f.config) =>
    runLogIcebergPhysicalErasureStep(
      config,
      gc,
      {
        config: f.config,
        leaseToken: token,
        erasureId,
        tenantKey,
        subjectId,
        deleteIntent: null,
        logicalVerified: true,
        retiredDeleteIntents: [],
        ...patch,
      },
      async () => undefined
    );
  const scopeOf = (parts: unknown[]) => logIcebergDigest(JSON.stringify(parts));
  const proof = async (promise: Promise<{ proofJson?: string }>) =>
    JSON.parse((await promise).proofJson as string) as {
      scope: string;
      phase: string;
      snapshots: string[];
      reason?: string;
    };
  const setSnapshots = (
    ids: Array<number | string>,
    refs: Record<string, number | string> = {}
  ) => {
    f.catalog.metadata.snapshots = ids.map((id, i) => ({
      'snapshot-id': id,
      'sequence-number': i + 1,
      'manifest-list': `m${i}`,
    })) as never;
    f.catalog.metadata.refs = Object.fromEntries(
      Object.entries(refs).map(([name, id]) => [name, { 'snapshot-id': id, type: 'branch' }])
    ) as never;
  };

  it('starts at discovery with the catalog snapshot inventory and the exact job scope', async () => {
    setSnapshots([5, 6], { main: 6 });
    const out = await proof(erase());
    expect(out).toMatchObject({
      phase: 'discover',
      snapshots: ['5', '6'],
      reason: 'backup_capturing',
    });
    expect(out.scope).toBe(
      await scopeOf([
        erasureId,
        f.config.tableUuid,
        f.config.physicalFingerprint,
        tenantKey,
        subjectId,
        true,
        null,
      ])
    );
    expect((await erase()).complete).toBe(false);
  });

  it('drops the snapshot list when the logical sweep has not been verified', async () => {
    setSnapshots([5, 6], { main: 6 });
    const out = await proof(erase({ logicalVerified: false }));
    expect(out.snapshots).toEqual([]);
    expect(out.scope).toBe(
      await scopeOf([
        erasureId,
        f.config.tableUuid,
        f.config.physicalFingerprint,
        tenantKey,
        subjectId,
        false,
        null,
      ])
    );
  });

  it('rejects an inconsistent snapshot inventory', async () => {
    setSnapshots([5, 6], { main: 7 });
    await expect(erase()).rejects.toThrow('log_iceberg_gc_snapshot_inventory_invalid');
    setSnapshots([5, 5]);
    await expect(erase()).rejects.toThrow('log_iceberg_gc_snapshot_inventory_invalid');
    setSnapshots(Array.from({ length: 4097 }, (_, i) => i + 1));
    await expect(erase()).rejects.toThrow('log_iceberg_gc_snapshot_inventory_invalid');
    setSnapshots(
      Array.from({ length: 4096 }, (_, i) => i + 1),
      { main: 4096 }
    );
    expect((await proof(erase())).snapshots).toHaveLength(4096);
  });

  it('refuses a step that does not match the configured table or the job', async () => {
    const scope = 'log_iceberg_gc_scope_invalid';
    await expect(erase({ config: { ...f.config, tableUuid: 'other' } })).rejects.toThrow(scope);
    await expect(erase({ config: { ...f.config, physicalFingerprint: 'other' } })).rejects.toThrow(
      scope
    );
    for (const bad of [
      '',
      'e'.repeat(63),
      `${'e'.repeat(63)}x`,
      `x${'e'.repeat(63)}`,
      'E'.repeat(64),
    ])
      await expect(erase({ erasureId: bad })).rejects.toThrow(scope);
    await expect(erase({ retiredDeleteIntents: new Array(9).fill({}) })).rejects.toThrow(scope);
    await expect(erase({ retiredDeleteIntents: new Array(8).fill({}) })).resolves.toBeTruthy();
    await expect(erase({ erasureId: 'a'.repeat(64) })).rejects.toThrow(scope);
    await expect(erase({ tenantKey: 'key-b' })).rejects.toThrow(scope);
    await expect(erase({ subjectId: 'other' })).rejects.toThrow(scope);
    f.db
      .prepare(
        `UPDATE log_iceberg_governance SET source_dataset='core.audit_log' WHERE governance_kind='subject_erasure'`
      )
      .run();
    await expect(erase()).rejects.toThrow(scope);
  });

  it('runs the caller fence before touching the catalog', async () => {
    let fenced = 0;
    let loaded = 0;
    const loadTable = gc.catalog.loadTable.bind(gc.catalog);
    gc.catalog.loadTable = async () => {
      loaded++;
      return loadTable();
    };
    await expect(
      runLogIcebergPhysicalErasureStep(
        f.config,
        gc,
        {
          config: f.config,
          leaseToken: token,
          erasureId,
          tenantKey,
          subjectId,
          deleteIntent: null,
          logicalVerified: true,
          retiredDeleteIntents: [],
        },
        async () => {
          fenced++;
          throw new Error('fence_lost');
        }
      )
    ).rejects.toThrow('fence_lost');
    expect(fenced).toBe(1);
    expect(loaded).toBe(0);
  });

  it('does nothing but report the pause while the tenant is being backed up', async () => {
    setSnapshots([5], { main: 5 });
    capturing = new Set(['someone-else', tenantKey]);
    expect((await proof(erase())).reason).toBe('backup_capturing');
  });

  describe('retention', () => {
    const retain = async (patch: Record<string, unknown> = {}) =>
      runLogIcebergPhysicalRetentionStep(
        f.config,
        gc,
        {
          config: f.config,
          leaseToken: token,
          retentionId,
          tenantKey,
          deleteIntent: null,
          logicalVerified: true,
          retiredDeleteIntents: [],
          sourceDataset: 'core.audit_log',
          cutoff: 500,
          ...patch,
        },
        async () => undefined
      );

    it('scopes the receipt to the retention cutoff', async () => {
      setSnapshots([5], { main: 5 });
      const out = await proof(retain());
      expect(out).toMatchObject({
        phase: 'discover',
        snapshots: ['5'],
        reason: 'backup_capturing',
      });
      expect(out.scope).toBe(
        await scopeOf([
          retentionId,
          f.config.tableUuid,
          f.config.physicalFingerprint,
          tenantKey,
          '',
          true,
          { sourceDataset: 'core.audit_log', cutoff: 500 },
        ])
      );
    });

    const updateRetentionConfig = (
      id: string,
      patch: Partial<{ table_uuid: string; source_dataset: string; cutoff: number }>
    ) => {
      const current = f.db
        .prepare("SELECT config FROM admin_jobs WHERE id=? AND job_type='log_iceberg_retention'")
        .get(id) as { config?: string } | undefined;
      const parsed = parseLogIcebergRetentionJobConfig(current?.config)!;
      f.db
        .prepare("UPDATE admin_jobs SET config=? WHERE id=? AND job_type='log_iceberg_retention'")
        .run(encodeLogIcebergRetentionJobConfig({ ...parsed, ...patch }), id);
    };

    it('requires the retention job to match the dataset, cutoff and table', async () => {
      const scope = 'log_iceberg_gc_scope_invalid';
      await expect(retain({ cutoff: 501 })).rejects.toThrow(scope);
      await expect(retain({ sourceDataset: 'core.other' })).rejects.toThrow(scope);
      await expect(retain({ tenantKey: 'key-b' })).rejects.toThrow(scope);
      await expect(retain({ retentionId: 'a'.repeat(64) })).rejects.toThrow(scope);
      updateRetentionConfig(retentionId, { table_uuid: 'other' });
      await expect(retain()).rejects.toThrow(scope);
    });

    it('validates the retention scope itself', async () => {
      const scope = 'log_iceberg_gc_retention_scope_invalid';
      for (const sourceDataset of [
        'x',
        'Core.audit_log',
        'core.Audit',
        '1core.audit_log',
        'core.1audit',
        'core.audit-log',
        'core.audit_log.extra',
        'core.audit_log\n',
        'x\ncore.audit_log',
        `a.${'b'.repeat(256)}`,
      ])
        await expect(retain({ sourceDataset })).rejects.toThrow(scope);
      for (const cutoff of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
        await expect(retain({ cutoff })).rejects.toThrow(scope);
      updateRetentionConfig(retentionId, { source_dataset: 'a-b.c_d', cutoff: 0 });
      await expect(retain({ sourceDataset: 'a-b.c_d', cutoff: 0 })).resolves.toBeTruthy();
      const longName = `${'a'.repeat(254)}.b`;
      expect(longName).toHaveLength(256);
      updateRetentionConfig(retentionId, { source_dataset: longName, cutoff: 0 });
      await expect(retain({ sourceDataset: longName, cutoff: 0 })).resolves.toBeTruthy();
    });
  });

  describe('metadata inventory', () => {
    const metadata = async (patch: Record<string, unknown> = {}) =>
      runLogIcebergPhysicalMetadataStep(
        f.config,
        gc,
        { leaseToken: token, retentionId: '1'.repeat(64), cutoff: 700, ...patch },
        async () => undefined
      );

    it('pauses for any backup capture, not just the environment tenant', async () => {
      setSnapshots([5], { main: 5 });
      capturing = new Set(['unrelated']);
      const out = await proof(metadata());
      expect(out.reason).toBe('backup_capturing');
      expect(out.scope).toBe(
        await scopeOf([
          '1'.repeat(64),
          f.config.tableUuid,
          f.config.physicalFingerprint,
          '__environment__',
          '',
          true,
          { sourceDataset: 'system.snapshot_gc', cutoff: 700, metadata: true },
        ])
      );
    });

    it('validates the cutoff', async () => {
      for (const cutoff of [-1, 1.5, Number.NaN])
        await expect(metadata({ cutoff })).rejects.toThrow('log_iceberg_gc_metadata_scope_invalid');
      const id = '1'.repeat(64);
      const current = f.db
        .prepare("SELECT config FROM admin_jobs WHERE id=? AND job_type='log_iceberg_retention'")
        .get(id) as { config?: string } | undefined;
      const parsed = parseLogIcebergRetentionJobConfig(current?.config)!;
      f.db
        .prepare("UPDATE admin_jobs SET config=? WHERE id=? AND job_type='log_iceberg_retention'")
        .run(encodeLogIcebergRetentionJobConfig({ ...parsed, cutoff: 0 }), id);
      capturing = new Set(['unrelated']);
      await expect(metadata({ cutoff: 0 })).resolves.toBeTruthy();
    });
  });
});
