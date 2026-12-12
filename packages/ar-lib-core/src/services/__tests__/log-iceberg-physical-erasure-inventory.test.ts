import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The environment-wide snapshot job inventories every snapshot. Snapshots share almost all
 * manifests, so a manifest this discovery has recorded in full is not opened again. The pager is
 * replaced by one that follows the same contract over an in-memory table of manifests.
 */
const pager = vi.hoisted(() => ({
  manifests: new Map<string, Record<string, string[]>>(),
  opened: [] as string[],
  failAfter: undefined as number | undefined,
}));
vi.mock('@authrim/ar-lib-logging/iceberg', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  inventorySnapshotArtifactsPage: async (input: {
    snapshotId: string;
    inventoried?: (paths: string[]) => Promise<ReadonlySet<string>>;
  }) => {
    const manifests = pager.manifests.get(input.snapshotId) ?? {};
    const held = (await input.inventoried?.(Object.keys(manifests))) ?? new Set<string>();
    const artifacts: string[] = [];
    for (const [manifest, entries] of Object.entries(manifests)) {
      if (held.has(manifest)) continue;
      pager.opened.push(manifest);
      artifacts.push(...entries, manifest);
    }
    return { artifacts, complete: true };
  },
}));

import { icebergFixture } from './log-iceberg-test-fixture';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
} from '../log-iceberg-retention-scope';
import { runLogIcebergPhysicalMetadataStep } from '../log-iceberg-physical-erasure';

const metadataId = '1'.repeat(64);
const token = '0'.repeat(36);
const cutoff = 700;
type Json = Record<string, unknown>;

describe('snapshot inventory of the metadata job', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let base: string;
  let receipt: string | undefined;

  beforeEach(async () => {
    f = await icebergFixture();
    base = f.catalog.metadata.location.replace(/\/$/, '');
    receipt = undefined;
    pager.manifests.clear();
    pager.opened.length = 0;
    f.db
      .prepare(
        `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,lease_owner,lease_expires_at,updated_at) VALUES('__platform__','scheduled_task_lease',?,?,?,?)`
      )
      .run(`log_iceberg:${f.config.tableUuid}`, token, Date.now() + 3_600_000, Date.now());
    f.db
      .prepare(
        `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) VALUES(?,?,?,'log_iceberg_retention',?,?,?,'[]','none',?,?)`
      )
      .run(
        metadataId,
        '__environment__',
        '__environment__',
        'sweeping',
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
          cutoff,
          snapshot_id: null,
        }),
        1,
        1
      );
  });
  afterEach(() => f.db.close());

  const file = (name: string) => `${base}/data/${name}.parquet`;
  const manifest = (name: string) => `${base}/metadata/${name}.avro`;
  function snapshots(table: Record<number, Record<string, string[]>>) {
    f.catalog.metadata.snapshots = Object.keys(table).map((id, i) => ({
      'snapshot-id': Number(id),
      'sequence-number': i + 1,
      'timestamp-ms': Date.now(),
      'manifest-list': `${base}/metadata/list-${id}.avro`,
    })) as never;
    for (const [id, manifests] of Object.entries(table))
      pager.manifests.set(
        id,
        Object.fromEntries(
          Object.entries(manifests).map(([name, files]) => [manifest(name), files.map(file)])
        )
      );
  }
  /**
   * One step, a second after the last one. The database clock counts whole seconds and cannot be
   * set, so everything already written is moved one second into the past instead.
   */
  async function step(patch?: Json): Promise<Json & { phase: string }> {
    f.db
      .prepare(
        "UPDATE log_iceberg_governance SET updated_at=updated_at-1000 WHERE governance_kind='retention_artifact'"
      )
      .run();
    if (receipt) {
      const state = JSON.parse(receipt) as Json;
      if (typeof state.inventorySince === 'number') state.inventorySince -= 1000;
      receipt = JSON.stringify({ ...state, ...patch });
    }
    const result = await runLogIcebergPhysicalMetadataStep(
      f.config,
      { ...f.ports, capturingTenantKeys: async () => new Set() },
      { leaseToken: token, retentionId: metadataId, cutoff, receiptJson: receipt },
      async () => undefined
    );
    receipt = result.proofJson;
    return JSON.parse(receipt) as Json & { phase: string };
  }
  const rows = () =>
    f.db
      .prepare(
        "SELECT object_path AS path,state,witness_snapshot_id AS witness,updated_at AS updatedAt FROM log_iceberg_governance WHERE governance_kind='retention_artifact' ORDER BY object_path"
      )
      .all() as Array<{ path: string; state: string; witness: string; updatedAt: number }>;
  const setRow = async (path: string, sql: string, ...values: unknown[]) =>
    f.db
      .prepare(
        `UPDATE log_iceberg_governance SET ${sql} WHERE governance_kind='retention_artifact' AND path_digest=?`
      )
      .run(...values, await logIcebergDigest(path));

  it('opens a manifest shared by later snapshots only once', async () => {
    snapshots({
      1: { a: ['a1', 'a2'] },
      2: { a: ['a1', 'a2'], b: ['b1'] },
      3: { a: ['a1', 'a2'], b: ['b1'], c: ['c1'] },
    });
    // The first step starts the record; its own rows carry the starting second and do not count.
    const first = await step();
    expect(first.inventorySince).toBeTypeOf('number');
    expect(first.snapshotIndex).toBe(1);
    await step();
    await step();
    expect(pager.opened).toEqual([manifest('a'), manifest('a'), manifest('b'), manifest('c')]);
    expect(rows().map((row) => row.path)).toEqual(
      [
        file('a1'),
        file('a2'),
        file('b1'),
        file('c1'),
        manifest('a'),
        manifest('b'),
        manifest('c'),
      ].sort()
    );
    expect(rows().every((row) => row.state === 'found')).toBe(true);
  });

  it('walks a manifest again when its row is from before this discovery', async () => {
    snapshots({ 1: { a: ['a1'] }, 2: { a: ['a1'] }, 3: { a: ['a1'] } });
    await step();
    await step();
    expect(pager.opened).toHaveLength(2);
    // An earlier cycle left the entry out of `found`; only a walk brings it back.
    await setRow(file('a1'), "state='removed'");
    await setRow(manifest('a'), 'updated_at=?', 1);
    await step();
    expect(pager.opened).toHaveLength(3);
    expect(rows().every((row) => row.state === 'found')).toBe(true);
  });

  it('does not count a manifest row that is not a found committed artifact', async () => {
    snapshots({ 1: { a: ['a1'] }, 2: { a: ['a1'] }, 3: { a: ['a1'] }, 4: { a: ['a1'] } });
    await step();
    await step();
    await setRow(manifest('a'), "state='removed'");
    await step();
    expect(pager.opened).toHaveLength(3);
    // The walk made it a found row of this discovery again.
    await step();
    expect(pager.opened).toHaveLength(3);
  });

  it('keeps the first witness of a file a later snapshot passes over', async () => {
    snapshots({ 1: { a: ['a1'] }, 2: { a: ['a1'] }, 3: { a: ['a1'] } });
    await step();
    await step();
    await step();
    expect(rows().map((row) => row.witness)).toEqual(['1', '1']);
  });

  it('starts a new record for the next discovery', async () => {
    snapshots({ 1: { a: ['a1'] }, 2: { a: ['a1'] } });
    await step();
    await step();
    const left = await step();
    expect(left.phase).toBe('owned');
    expect(left.inventorySince).toBeUndefined();
    // Back in discovery (as after a completed cycle): the rows of the last one are not trusted.
    pager.opened.length = 0;
    const again = await step({ phase: 'discover', snapshots: ['1', '2'], snapshotIndex: 0 });
    expect(again.inventorySince).toBeTypeOf('number');
    await step();
    expect(pager.opened).toEqual([manifest('a'), manifest('a')]);
  });

  it('begins the record at the first step of a discovery already under way', async () => {
    snapshots({ 1: { a: ['a1'] }, 2: { a: ['a1'] }, 3: { a: ['a1'] } });
    await step();
    // A receipt written before this field existed.
    const state = JSON.parse(receipt as string) as Json;
    delete state.inventorySince;
    receipt = JSON.stringify(state);
    const resumed = await step();
    expect(resumed.inventorySince).toBeTypeOf('number');
    await step();
    expect(pager.opened).toEqual([manifest('a'), manifest('a'), manifest('a')]);
  });

  it('refuses a malformed start time in the receipt', async () => {
    snapshots({ 1: { a: ['a1'] } });
    await step();
    for (const inventorySince of [-1, 1.5, '1', null])
      await expect(step({ inventorySince })).rejects.toThrow();
  });
});
