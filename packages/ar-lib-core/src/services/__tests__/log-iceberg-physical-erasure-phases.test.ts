import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { icebergFixture } from './log-iceberg-test-fixture';
import { encodeIcebergExportBatchMetadata } from '../log-iceberg-export';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
} from '../log-iceberg-retention-scope';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  logIcebergArtifactGovernanceId,
  runLogIcebergPhysicalErasureStep,
  runLogIcebergPhysicalMetadataStep,
  type LogIcebergPhysicalErasurePorts,
} from '../log-iceberg-physical-erasure';

/**
 * Phase transitions of the physical removal state machine, driven one step at a time from a
 * hand-written receipt so each branch (append ownership, reference pins, empty-chunk exits,
 * stale snapshot inventory) is observed directly.
 */
const erasureId = 'e'.repeat(64);
const tenantKey = 'key-a';
const subjectId = 'd0a48aee-cfee-47f4-b28f-d1891473f2bd';
const token = '0'.repeat(36);
const CHECKPOINT_INVALID = 'log_iceberg_gc_append_checkpoint_invalid';

type Json = Record<string, unknown>;

describe('physical removal phases', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let gc: LogIcebergPhysicalErasurePorts;
  let scope: string;
  let lists: Array<{ prefix: string; cursor?: string }>;
  let pages: Array<{ paths: string[]; cursor?: string }>;

  beforeEach(async () => {
    f = await icebergFixture();
    lists = [];
    pages = [];
    f.db
      .prepare(
        `INSERT INTO log_iceberg_governance(id,governance_kind,tenant_id,tenant_key,source_dataset,subject_id,state,created_at,updated_at) VALUES(?,'subject_erasure',?,?,?,?,?,?,?)`
      )
      .run(erasureId, 'tenant-a', tenantKey, 'pii.pii_log', subjectId, 'pending', 1, 1);
    f.db
      .prepare(
        `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,lease_owner,lease_expires_at,updated_at) VALUES('__platform__','scheduled_task_lease',?,?,?,?)`
      )
      .run(`log_iceberg:${f.config.tableUuid}`, token, Date.now() + 3_600_000, Date.now());
    gc = {
      ...f.ports,
      capturingTenantKeys: async () => new Set(),
      objects: {
        head: async () => null,
        delete: async () => undefined,
        markErased: async () => undefined,
        list: async (prefix, cursor) => {
          lists.push({ prefix, cursor });
          return pages.shift() ?? { paths: [] };
        },
      },
    };
    scope = await scopeFor(true);
  });
  afterEach(() => f.db.close());

  const scopeFor = (logicalVerified: boolean) =>
    logIcebergDigest(
      JSON.stringify([
        erasureId,
        f.config.tableUuid,
        f.config.physicalFingerprint,
        tenantKey,
        subjectId,
        logicalVerified,
        null,
      ])
    );
  const base = () => f.catalog.metadata.location.replace(/\/$/, '');

  async function step(
    phase: string,
    state: Json = {},
    input: Json = {},
    assertFence: () => Promise<void> = async () => undefined
  ) {
    const logicalVerified = (input.logicalVerified as boolean | undefined) ?? true;
    const result = await runLogIcebergPhysicalErasureStep(
      f.config,
      gc,
      {
        config: f.config,
        leaseToken: token,
        erasureId,
        tenantKey,
        subjectId,
        deleteIntent: null,
        logicalVerified,
        retiredDeleteIntents: [],
        ...input,
        receiptJson: JSON.stringify({
          version: 1,
          tableUuid: f.config.tableUuid,
          scope: logicalVerified ? scope : await scopeFor(false),
          phase,
          snapshots: [],
          snapshotIndex: 0,
          ...state,
        }),
      },
      assertFence
    );
    return {
      result,
      state: JSON.parse(result.proofJson as string) as Json & { phase: string },
    };
  }
  const ledger = () =>
    f.db
      .prepare(
        "SELECT object_path AS path,origin,owner_identity,operation_id,witness_snapshot_id,state FROM log_iceberg_governance WHERE governance_kind='erasure_artifact' ORDER BY object_path"
      )
      .all() as Array<{
      path: string;
      origin: string;
      owner_identity: string | null;
      operation_id: string | null;
      witness_snapshot_id: string | null;
      state: string;
    }>;
  async function artifact(name: string, state = 'found', operation: string | null = null) {
    const path = `${base()}/data/${name}`;
    const digest = await logIcebergDigest(path);
    const id = logIcebergArtifactGovernanceId(
      'erasure_artifact',
      erasureId,
      f.config.tableUuid,
      digest
    );
    f.db
      .prepare(
        `INSERT INTO log_iceberg_governance(id,governance_kind,parent_id,table_uuid,path_digest,object_path,origin,owner_identity,operation_id,witness_snapshot_id,state,created_at,updated_at) VALUES(?,'erasure_artifact',?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        erasureId,
        f.config.tableUuid,
        digest,
        path,
        operation ? 'root_uncommitted' : 'committed',
        operation ? 'owner' : null,
        operation,
        operation ? null : '1',
        state,
        1,
        1
      );
    return { path, digest };
  }
  const setSnapshots = (
    snapshots: Array<{ id: number; timestamp?: number }>,
    refs: Record<string, { id: number; maxAge?: number }> = {}
  ) => {
    f.catalog.metadata.snapshots = snapshots.map((s, i) => ({
      'snapshot-id': s.id,
      'sequence-number': i + 1,
      'timestamp-ms': s.timestamp ?? Date.now(),
      'manifest-list': `m${i}`,
    })) as never;
    f.catalog.metadata.refs = Object.fromEntries(
      Object.entries(refs).map(([name, ref]) => [
        name,
        {
          'snapshot-id': ref.id,
          type: 'tag',
          ...(ref.maxAge === undefined ? {} : { 'max-ref-age-ms': ref.maxAge }),
        },
      ])
    ) as never;
  };

  describe('discover', () => {
    const intent = (overrides: Json = {}, planOverrides: Json = {}) =>
      ({
        operationId: 'a'.repeat(64),
        snapshotId: '77',
        plan: {
          tableUuid: f.config.tableUuid,
          physicalFingerprint: f.config.physicalFingerprint,
          snapshotId: '9',
          deletes: [{ filePath: `${base()}/data/old.parquet`, partitionSpecId: 0, partition: {} }],
          ...planOverrides,
        },
        ...overrides,
      }) as never;

    it('records the files of a verified delete intent as committed artifacts', async () => {
      const { state } = await step('discover', {}, { deleteIntent: intent() });
      expect(state.phase).toBe('owned');
      expect(ledger()).toEqual([
        {
          path: `${base()}/data/old.parquet`,
          origin: 'committed',
          owner_identity: null,
          operation_id: null,
          witness_snapshot_id: '9',
          state: 'found',
        },
      ]);
    });

    it('does not trust a delete intent before the logical sweep is verified', async () => {
      const { state } = await step(
        'discover',
        { artifactDigests: ['f'.repeat(64)], refIndex: 3 },
        { deleteIntent: intent(), logicalVerified: false }
      );
      expect(ledger()).toEqual([]);
      expect(state.phase).toBe('pins');
      expect(state.artifactAfter).toBe('');
      expect(state).not.toHaveProperty('artifactDigests');
      expect(state.refIndex).toBe(0);
    });

    const expectedRootPaths = async (
      operationId: string,
      snapshotId: string,
      tuples: Array<{ spec: number; values: unknown[] }>
    ) => {
      const location = f.catalog.metadata.location;
      const paths: string[] = [];
      for (const [i, tuple] of tuples.entries()) {
        const suffix = (await logIcebergDigest(JSON.stringify([tuple.spec, tuple.values]))).slice(
          0,
          24
        );
        paths.push(
          `${location}/data/authrim-${operationId}-${suffix}-deletes.parquet`,
          `${location}/metadata/authrim-${operationId}-delete-m${i}.avro`
        );
      }
      paths.push(`${location}/metadata/snap-${snapshotId}-1-authrim-${operationId}-delete.avro`);
      return paths.sort();
    };

    it('reserves the root paths of every retired delete intent for later removal', async () => {
      const retired = intent(
        {},
        { deletes: [{ filePath: 'x', partitionSpecId: 0, partition: {} }] }
      );
      const { state } = await step('discover', {}, { retiredDeleteIntents: [retired] });
      expect(state.phase).toBe('owned');
      const rows = ledger();
      expect(rows.every((r) => r.origin === 'root_uncommitted' && r.state === 'found')).toBe(true);
      expect(rows.every((r) => r.operation_id === 'a'.repeat(64))).toBe(true);
      expect(
        rows.every(
          (r) =>
            r.owner_identity === `position-delete:${'a'.repeat(64)}:${f.config.physicalFingerprint}`
        )
      ).toBe(true);
      expect(rows.map((r) => r.path)).toEqual(
        await expectedRootPaths('a'.repeat(64), '77', [{ spec: 0, values: [] }])
      );
    });

    it('reserves one data and manifest path per distinct partition tuple, keyed by spec and value', async () => {
      const part = (spec: number, day: number) => ({
        filePath: 'x',
        partitionSpecId: spec,
        partition: { day },
      });
      const retired = intent({}, { deletes: [part(1, 1), part(1, 1), part(1, 2), part(2, 1)] });
      await step('discover', {}, { retiredDeleteIntents: [retired] });
      expect(ledger().map((r) => r.path)).toEqual(
        await expectedRootPaths('a'.repeat(64), '77', [
          { spec: 1, values: [1] },
          { spec: 1, values: [2] },
          { spec: 2, values: [1] },
        ])
      );
    });

    it('refuses retired intents that belong to another table or physical layout', async () => {
      await expect(
        step('discover', {}, { retiredDeleteIntents: [intent({}, { tableUuid: 'other' })] })
      ).rejects.toThrow('log_iceberg_gc_retirement_scope_invalid');
      await expect(
        step('discover', {}, { retiredDeleteIntents: [intent({}, { physicalFingerprint: 'x' })] })
      ).rejects.toThrow('log_iceberg_gc_retirement_scope_invalid');
      expect(ledger()).toEqual([]);
    });

    it('fails when a snapshot it still has to inspect has already expired', async () => {
      setSnapshots([{ id: 5 }]);
      await expect(step('discover', { snapshots: ['4'], snapshotIndex: 0 })).rejects.toThrow(
        'log_iceberg_gc_discovery_snapshot_expired'
      );
    });
  });

  describe('owned', () => {
    const digest = 'c'.repeat(64);
    const checkpoint = (overrides: Json = {}): Json => ({
      tableUuid: f.config.tableUuid,
      batchDigest: digest,
      snapshotId: '5',
      batchId: 'batch-1',
      storageGeneration: f.config.generation,
      physicalFingerprint: f.config.physicalFingerprint,
      tenantKey,
      sourceDataset: 'pii.pii_log',
      ...overrides,
    });
    function batch(id: string, cp: unknown, overrides: Json = {}) {
      f.db
        .prepare(
          `INSERT INTO log_object_catalog(id,object_kind,storage_generation,tenant_id,tenant_key,source_dataset,status,last_error_code,metadata_json,created_at,updated_at) VALUES(?,'iceberg_batch',?,?,?,?,?,?,?,?,?)`
        )
        .run(
          id,
          f.config.generation,
          'tenant-a',
          (overrides.tenantKey as string) ?? tenantKey,
          (overrides.sourceDataset as string) ?? 'pii.pii_log',
          (overrides.state as string) ?? 'selected',
          (overrides.code as string) ?? `log_iceberg_erasure_${erasureId}`,
          encodeIcebergExportBatchMetadata({
            record_ids_json: '[]',
            checkpoint_json: cp === null ? null : JSON.stringify(cp),
            receipt_json: null,
          }),
          1,
          1
        );
    }

    it('moves on when no export batch carries this erasure', async () => {
      batch('other-tenant', checkpoint(), { tenantKey: 'key-b' });
      batch('other-dataset', checkpoint(), { sourceDataset: 'core.audit_log' });
      batch('other-job', checkpoint(), { code: 'log_iceberg_erasure_other' });
      const { state } = await step('owned', { artifactDigests: ['f'.repeat(64)], refIndex: 5 });
      expect(state.phase).toBe('pins');
      expect(state.artifactAfter).toBe('');
      expect(state).not.toHaveProperty('artifactDigests');
      expect(state.refIndex).toBe(0);
      expect(lists).toEqual([]);
    });

    it('skips a batch that never reached a checkpoint, then continues after it', async () => {
      batch('b-1', null);
      const first = await step('owned');
      expect(first.state.phase).toBe('owned');
      expect(first.state.batchAfter).toBe('b-1');
      expect(lists).toEqual([]);
      const second = await step('owned', { batchAfter: 'b-1' });
      expect(second.state.phase).toBe('pins');
    });

    it('resumes after the last handled batch id', async () => {
      batch('batch-1', null, { state: 'done' });
      batch('batch-2', null);
      const { state } = await step('owned', { batchAfter: 'batch-1' });
      expect(state.batchAfter).toBe('batch-2');
    });

    it('reserves the exact scheduled append paths and walks the three listing prefixes', async () => {
      batch('batch-1', checkpoint());
      const artifactId = await logIcebergDigest('batch-1');
      pages = [
        { paths: [`${base()}/data/authrim-${artifactId}-late.parquet`], cursor: 'c1' },
        { paths: [] },
        { paths: [`${base()}/metadata/authrim-${artifactId}-m9.avro`] },
        { paths: [] },
      ];
      const owner = `${f.config.tableUuid}:${digest}`;

      const one = await step('owned');
      const reserved = ledger();
      expect(reserved).toHaveLength(3);
      expect(reserved.every((r) => r.origin === 'root_uncommitted')).toBe(true);
      expect(reserved.every((r) => r.owner_identity === owner)).toBe(true);
      expect(reserved.every((r) => r.operation_id === 'append:batch-1')).toBe(true);
      expect(reserved.map((r) => r.path)).toContain(
        `${base()}/data/authrim-${artifactId}-${await logIcebergDigest('{}')}.parquet`
      );
      expect(reserved.map((r) => r.path)).toContain(
        `${base()}/metadata/authrim-${artifactId}-m0.avro`
      );
      expect(lists[0]).toEqual({
        prefix: `${base()}/data/authrim-${artifactId}-`,
        cursor: undefined,
      });
      expect(one.state).toMatchObject({
        phase: 'owned',
        batchId: 'batch-1',
        prefixIndex: 0,
        listCursor: 'c1',
      });

      const two = await step('owned', one.state);
      expect(lists[1]).toEqual({ prefix: lists[0].prefix, cursor: 'c1' });
      expect(two.state).toMatchObject({ batchId: 'batch-1', prefixIndex: 1 });
      expect(two.state).not.toHaveProperty('listCursor');

      const three = await step('owned', two.state);
      expect(lists[2]).toEqual({
        prefix: `${base()}/metadata/authrim-${artifactId}`,
        cursor: undefined,
      });
      expect(three.state).toMatchObject({ prefixIndex: 2 });
      expect(ledger().some((r) => r.path.endsWith('-m9.avro'))).toBe(true);

      const four = await step('owned', three.state);
      expect(lists[3].prefix).toBe(`${base()}/metadata/snap-5-1-${artifactId}`);
      expect(four.state.batchAfter).toBe('batch-1');
      expect(four.state).not.toHaveProperty('batchId');
      expect(four.state).not.toHaveProperty('prefixIndex');
      expect(four.state.phase).toBe('owned');

      const five = await step('owned', four.state);
      expect(five.state.phase).toBe('pins');
    });

    it('starts over at the first prefix when the batch changed since the receipt', async () => {
      batch('batch-2', checkpoint({ batchId: 'batch-2' }));
      pages = [{ paths: [] }];
      const { state } = await step('owned', {
        batchId: 'batch-1',
        prefixIndex: 2,
        listCursor: 'stale',
      });
      expect(lists[0].cursor).toBeUndefined();
      expect(lists[0].prefix).toContain('/data/authrim-');
      expect(state).toMatchObject({ batchId: 'batch-2', prefixIndex: 1 });
    });

    it('caps a listing page at 32 paths', async () => {
      batch('batch-1', checkpoint());
      const artifactId = await logIcebergDigest('batch-1');
      const names = (n: number) =>
        Array.from({ length: n }, (_, i) => `${base()}/data/authrim-${artifactId}-p${i}.parquet`);
      pages = [{ paths: names(32) }];
      await expect(step('owned')).resolves.toBeTruthy();
      pages = [{ paths: names(33) }];
      await expect(step('owned')).rejects.toThrow('log_iceberg_gc_listing_budget');
    });

    it('rejects a checkpoint that is not exactly this batch for this table', async () => {
      const cases: Array<[string, unknown]> = [
        ['null', 'null'],
        ['number', 1],
        ['wrong table', checkpoint({ tableUuid: 'other' })],
        ['digest short', checkpoint({ batchDigest: 'c'.repeat(63) })],
        ['digest long', checkpoint({ batchDigest: `${'c'.repeat(64)}c` })],
        ['digest case', checkpoint({ batchDigest: 'C'.repeat(64) })],
        ['digest number', checkpoint({ batchDigest: 5 })],
        ['snapshot text', checkpoint({ snapshotId: 'x' })],
        ['snapshot suffix', checkpoint({ snapshotId: '5x' })],
        ['snapshot prefix', checkpoint({ snapshotId: 'x5' })],
        ['other batch', checkpoint({ batchId: 'batch-9' })],
        ['generation', checkpoint({ storageGeneration: 'old' })],
        ['fingerprint', checkpoint({ physicalFingerprint: 'x' })],
        ['tenant', checkpoint({ tenantKey: 'key-b' })],
        ['dataset', checkpoint({ sourceDataset: 'core.audit_log' })],
      ];
      for (const key of [
        'tableUuid',
        'batchDigest',
        'snapshotId',
        'batchId',
        'storageGeneration',
        'physicalFingerprint',
        'tenantKey',
        'sourceDataset',
      ]) {
        const missing = checkpoint();
        delete missing[key];
        cases.push([`missing ${key}`, missing]);
      }
      for (const [name, cp] of cases) {
        f.db.exec("DELETE FROM log_object_catalog WHERE object_kind='iceberg_batch'");
        batch('batch-1', cp === 'null' ? 'null' : cp);
        if (cp === 'null')
          f.db
            .prepare(
              `UPDATE log_object_catalog SET metadata_json=? WHERE object_kind='iceberg_batch'`
            )
            .run(
              encodeIcebergExportBatchMetadata({
                record_ids_json: '[]',
                checkpoint_json: 'null',
                receipt_json: null,
              })
            );
        await expect(step('owned'), name).rejects.toThrow(CHECKPOINT_INVALID);
      }
      expect(ledger()).toEqual([]);
    });

    it('accepts a numeric snapshot id in the checkpoint', async () => {
      batch('batch-1', checkpoint({ snapshotId: 5 }));
      await expect(step('owned')).resolves.toBeTruthy();
    });
  });

  describe('exits with nothing left to remove', () => {
    it('completes once every snapshot is discovered and records the catalog signature', async () => {
      setSnapshots([{ id: 5 }]);
      const out = await step('pins', {
        snapshots: ['5'],
        snapshotIndex: 1,
        discoveredSnapshots: ['5'],
      });
      expect(out.state.phase).toBe('complete');
      expect(out.state.catalogSignature).toMatch(/^[a-f0-9]{64}$/);
      expect(out.result.complete).toBe(true);
      expect(out.result).not.toHaveProperty('retiredOperationIds');
    });

    it('reports an unverified sweep as incomplete even when nothing is left', async () => {
      const out = await step('pins', {}, { logicalVerified: false });
      expect(out.state.phase).toBe('complete');
      expect(out.result.complete).toBe(false);
    });

    it('goes back to discovery for snapshots that appeared since', async () => {
      setSnapshots([{ id: 5 }, { id: 6 }]);
      const out = await step('pins', {
        snapshots: ['5'],
        snapshotIndex: 1,
        discoveredSnapshots: ['5'],
        scanCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '5',
          physicalFingerprint: 'a'.repeat(64),
          scopeDigest: 'b'.repeat(64),
          position: { manifest: 0, entry: 0, row: 0 },
        },
      });
      expect(out.state.phase).toBe('discover');
      expect(out.state.snapshots).toEqual(['6']);
      expect(out.state.snapshotIndex).toBe(0);
      expect(out.state).not.toHaveProperty('scanCursor');
      expect(out.result.complete).toBe(false);
    });

    it('does not look for new snapshots before the sweep is verified', async () => {
      setSnapshots([{ id: 5 }]);
      const out = await step('pins', {}, { logicalVerified: false });
      expect(out.state.phase).toBe('complete');
    });

    it('restarts from the beginning of the ledger when found rows remain behind the cursor', async () => {
      const a = await artifact('behind.parquet');
      const out = await step('pins', { artifactAfter: 'f'.repeat(64), refIndex: 2 });
      expect(out.state.phase).toBe('pins');
      expect(out.state.artifactAfter).toBe('');
      expect(out.state.refIndex).toBe(0);
      expect(out.state).not.toHaveProperty('artifactDigests');
      expect(stateOfRow(a.digest)).toBe('found');
    });

    it('advances past a finished digest list', async () => {
      const gone = await artifact('gone.parquet', 'removed');
      const out = await step('pins', { artifactDigests: [gone.digest], refIndex: 1 });
      expect(out.state.phase).toBe('pins');
      expect(out.state.artifactAfter).toBe(gone.digest);
      expect(out.state).not.toHaveProperty('artifactDigests');
      expect(out.state.refIndex).toBe(0);
    });

    it('keeps the cursor when the finished digest list is empty', async () => {
      const out = await step('pins', {
        artifactDigests: [],
        artifactAfter: 'a'.repeat(64),
        refIndex: 4,
      });
      expect(out.state.artifactAfter).toBe('a'.repeat(64));
      expect(out.state.phase).toBe('pins');
      expect(out.state).not.toHaveProperty('artifactDigests');
      expect(out.state.refIndex).toBe(0);
      expect(out.result.complete).toBe(false);
    });

    it('retires only intents with no unremoved artifact left', async () => {
      const done = 'd'.repeat(64);
      const live = 'e'.repeat(64);
      const none = 'f'.repeat(64);
      await artifact('done.parquet', 'removed', done);
      await artifact('live.parquet', 'live_output', live);
      const intents = [done, live, none].map(
        (operationId) =>
          ({
            operationId,
            snapshotId: '1',
            plan: {
              tableUuid: f.config.tableUuid,
              physicalFingerprint: f.config.physicalFingerprint,
              deletes: [],
            },
          }) as never
      );
      const out = await step('pins', {}, { retiredDeleteIntents: intents });
      expect(out.state.phase).toBe('complete');
      expect(out.result.complete).toBe(true);
      expect(out.result.retiredOperationIds).toEqual([done, none]);
    });
  });

  function stateOfRow(digest: string) {
    return (
      f.db
        .prepare(
          "SELECT state FROM log_iceberg_governance WHERE governance_kind='erasure_artifact' AND path_digest=?"
        )
        .get(digest) as { state: string }
    ).state;
  }

  describe('pins', () => {
    const sigOf = (refs: Array<[string, string]>) => logIcebergDigest(JSON.stringify(refs));

    it('ignores main and expired refs, and keeps unlimited or still-valid ones', async () => {
      await artifact('pinned.parquet');
      setSnapshots(
        [
          { id: 1, timestamp: Date.now() - 100_000 },
          { id: 2, timestamp: Date.now() },
          { id: 3, timestamp: Date.now() },
        ],
        {
          main: { id: 3 },
          'tag-expired': { id: 1, maxAge: 1_000 },
          'tag-valid': { id: 2, maxAge: 100_000_000 },
          'tag-forever': { id: 3 },
        }
      );
      const expected = await sigOf([
        ['tag-valid', '2'],
        ['tag-forever', '3'],
      ]);
      const out = await step('pins', { refSignature: expected, refIndex: 2 });
      expect(out.state.refSignature).toBe(expected);
      expect(out.state.phase).toBe('logical');
      expect(out.state.refIndex).toBe(0);
      expect(out.state).not.toHaveProperty('refCursor');
      expect(out.state.fenceOperationId).toMatch(/^[a-f0-9]{64}$/);
    });

    it('treats a ref as expired from the instant its maximum age elapses', async () => {
      await artifact('edge.parquet');
      const now = 1_900_000_000_000;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(now);
        const live = await sigOf([['edge', '1']]);
        const gone = await sigOf([]);
        const run = async (maxAge: number) => {
          setSnapshots([{ id: 1, timestamp: now - 60_000 }], { edge: { id: 1, maxAge } });
          const out = await step('pins', { refSignature: live, refIndex: 1 });
          return out.state.refSignature;
        };
        // still one millisecond left
        expect(await run(60_001)).toBe(live);
        // expires exactly now, and long ago
        setSnapshots([{ id: 1, timestamp: now - 60_000 }], { edge: { id: 1, maxAge: 60_000 } });
        expect((await step('pins', { refSignature: gone })).state.refSignature).toBe(gone);
        setSnapshots([{ id: 1, timestamp: now - 60_000 }], { edge: { id: 1, maxAge: 59_999 } });
        expect((await step('pins', { refSignature: gone })).state.refSignature).toBe(gone);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails on a ref whose snapshot is gone', async () => {
      await artifact('dangling.parquet');
      setSnapshots([{ id: 1 }], { broken: { id: 99 } });
      await expect(step('pins')).rejects.toThrow('log_iceberg_gc_ref_missing');
    });

    it('resets the reference scan when the set of live refs changed', async () => {
      await artifact('reset.parquet');
      setSnapshots([{ id: 1 }], {});
      const empty = await sigOf([]);
      const out = await step('pins', {
        refSignature: 'f'.repeat(64),
        refIndex: 7,
        pathIndex: 3,
        refCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '1',
          physicalFingerprint: 'a'.repeat(64),
          artifactsDigest: 'b'.repeat(64),
          manifest: 0,
          entry: 0,
        },
      });
      expect(out.state.refSignature).toBe(empty);
      expect(out.state.pathIndex).toBe(0);
      expect(out.state).not.toHaveProperty('refCursor');
      expect(out.state.phase).toBe('logical');
    });

    it('restarts the reference scan at the first ref when the live refs changed', async () => {
      await artifact('restart.parquet');
      setSnapshots([{ id: 1 }], { tag: { id: 1 } });
      let reads = 0;
      gc.store = () =>
        ({
          read: async () => {
            reads++;
            throw new Error('scan_started');
          },
        }) as never;
      // The stale index points past the only live ref; without the reset the scan would be skipped.
      await expect(
        step('pins', { refSignature: 'f'.repeat(64), refIndex: 7, pathIndex: 3 })
      ).rejects.toThrow();
      expect(reads).toBeGreaterThan(0);
      reads = 0;
      const sig = await sigOf([['tag', '1']]);
      const skipped = await step('pins', { refSignature: sig, refIndex: 1 });
      expect(skipped.state.phase).toBe('logical');
      expect(reads).toBe(0);
    });

    it('moves to the next ref once every artifact has been checked against the current one', async () => {
      await artifact('one.parquet');
      setSnapshots([{ id: 1 }], { tag: { id: 1 } });
      const sig = await sigOf([['tag', '1']]);
      const out = await step('pins', {
        refSignature: sig,
        refIndex: 0,
        pathIndex: 1,
        refCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '1',
          physicalFingerprint: 'a'.repeat(64),
          artifactsDigest: 'b'.repeat(64),
          manifest: 0,
          entry: 0,
        },
      });
      expect(out.state.phase).toBe('pins');
      expect(out.state.refIndex).toBe(1);
      expect(out.state.pathIndex).toBe(0);
      expect(out.state).not.toHaveProperty('refCursor');
    });

    it('skips straight to the barrier when the sweep is unverified', async () => {
      const operationId = 'a'.repeat(64);
      await artifact('unverified.parquet', 'found', operationId);
      setSnapshots([{ id: 1 }]);
      const sig = await sigOf([]);
      const retired = {
        operationId,
        snapshotId: '1',
        plan: {
          tableUuid: f.config.tableUuid,
          physicalFingerprint: f.config.physicalFingerprint,
          deletes: [],
        },
      } as never;
      const out = await step(
        'pins',
        { refSignature: sig },
        { logicalVerified: false, retiredDeleteIntents: [retired] }
      );
      expect(out.state.phase).toBe('barrier');
      expect(out.state.fenceOperationId).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe('logical and rewrite', () => {
    it('hands a clean logical scan over to the rewrite phase', async () => {
      await artifact('logical.parquet');
      const out = await step('logical', {
        scanCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '999',
          physicalFingerprint: 'a'.repeat(64),
          scopeDigest: 'b'.repeat(64),
          position: { manifest: 0, entry: 0, row: 0 },
        },
      });
      expect(out.state.phase).toBe('rewrite');
      expect(out.state.refIndex).toBe(0);
      expect(out.state).not.toHaveProperty('scanCursor');
    });

    it('works through the chunk one artifact at a time, then reaches the barrier', async () => {
      await artifact('r1.parquet');
      await artifact('r2.parquet');
      const digests = ledger().map((r) => r.path);
      expect(digests).toHaveLength(2);
      const first = await step('rewrite', { refIndex: 0 });
      expect(first.state.phase).toBe('rewrite');
      expect(first.state.refIndex).toBe(1);
      const second = await step('rewrite', { refIndex: 1 });
      expect(second.state.refIndex).toBe(2);
      const done = await step('rewrite', {
        refIndex: 2,
        refCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '1',
          physicalFingerprint: 'a'.repeat(64),
          artifactsDigest: 'b'.repeat(64),
          manifest: 0,
          entry: 0,
        },
      });
      expect(done.state.phase).toBe('barrier');
      expect(done.state.fenceOperationId).toMatch(/^[a-f0-9]{64}$/);
      expect(done.state.refIndex).toBe(0);
      expect(done.state).not.toHaveProperty('refCursor');
    });
  });

  describe('expire', () => {
    const metadataId = '1'.repeat(64);
    const cutoff = 700;
    const backlog = (count: number) => {
      setSnapshots(
        Array.from({ length: count }, (_, i) => ({
          id: i + 1,
          timestamp: Date.now() - 100_000 + i,
        }))
      );
      (f.catalog.metadata as Json)['current-snapshot-id'] = count;
    };
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
    const remaining = () =>
      (f.catalog.metadata.snapshots ?? []).map((s) => String(s['snapshot-id']));

    /** The environment-wide snapshot job, with one found artifact so the chunk is not empty. */
    async function metadataStep(state: Json) {
      const path = `${base()}/data/metadata-job.parquet`;
      const digest = await logIcebergDigest(path);
      const artifactRowId = logIcebergArtifactGovernanceId(
        'retention_artifact',
        metadataId,
        f.config.tableUuid,
        digest
      );
      f.db
        .prepare(
          `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at) VALUES(?,?,?,'log_iceberg_retention',?,?,?,'[]','none',?,?) ON CONFLICT(id) DO NOTHING`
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
      f.db
        .prepare(
          `INSERT INTO log_iceberg_governance(id,governance_kind,parent_id,table_uuid,path_digest,object_path,origin,witness_snapshot_id,state,created_at,updated_at) VALUES(?,'retention_artifact',?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`
        )
        .run(
          artifactRowId,
          metadataId,
          f.config.tableUuid,
          digest,
          path,
          'committed',
          '1',
          'found',
          1,
          1
        );
      const result = await runLogIcebergPhysicalMetadataStep(
        f.config,
        gc,
        {
          leaseToken: token,
          retentionId: metadataId,
          cutoff,
          receiptJson: JSON.stringify({
            version: 1,
            tableUuid: f.config.tableUuid,
            scope: await logIcebergDigest(
              JSON.stringify([
                metadataId,
                f.config.tableUuid,
                f.config.physicalFingerprint,
                '__environment__',
                '',
                true,
                { sourceDataset: 'system.snapshot_gc', cutoff, metadata: true },
              ])
            ),
            phase: 'expire',
            snapshots: [],
            snapshotIndex: 0,
            artifactDigests: [digest],
            ...state,
          }),
        },
        async () => undefined
      );
      return JSON.parse(result.proofJson as string) as Json & { phase: string };
    }

    it('drains the inventoried backlog of the metadata job before the reference scan', async () => {
      backlog(300);
      const discoveredSnapshots = ids(1, 300);
      const first = await metadataStep({ discoveredSnapshots });
      expect(first.phase).toBe('expire');
      expect(remaining()).toHaveLength(172);
      expect(first.catalogSignature).toMatch(/^[a-f0-9]{64}$/);
      const second = await metadataStep(first);
      expect(second.phase).toBe('expire');
      expect(remaining()).toHaveLength(44);
      expect(second.catalogSignature).not.toBe(first.catalogSignature);
      const third = await metadataStep(second);
      expect(third.phase).toBe('references');
      expect(third.snapshots).toEqual(['300']);
      expect(third.snapshotIndex).toBe(0);
      expect(remaining()).toEqual(['300']);
    });

    it('needs one more step after an exactly full batch, which then expires nothing', async () => {
      backlog(129);
      const first = await metadataStep({ discoveredSnapshots: ids(1, 129) });
      expect(first.phase).toBe('expire');
      expect(remaining()).toEqual(['129']);
      const second = await metadataStep(first);
      expect(second.phase).toBe('references');
      expect(second.snapshots).toEqual(['129']);
    });

    it('keeps snapshots the metadata job has not inventoried', async () => {
      backlog(300);
      // 1..140 were inventoried; 141..299 were appended after discovery.
      const first = await metadataStep({ discoveredSnapshots: ids(1, 140) });
      expect(first.phase).toBe('expire');
      expect(remaining()).toEqual(ids(129, 300));
      const second = await metadataStep(first);
      expect(second.phase).toBe('references');
      expect(remaining()).toEqual(ids(141, 300));
      expect(second.snapshots).toEqual(ids(141, 300));
    });

    it('expires nothing for the metadata job when no snapshot was inventoried', async () => {
      backlog(5);
      const done = await metadataStep({});
      expect(done.phase).toBe('references');
      expect(remaining()).toEqual(ids(1, 5));
    });

    it('forgets inventoried snapshots that no longer exist, so the list cannot outgrow the receipt', async () => {
      backlog(3);
      // A long-running job: 4,096 recorded ids, of which only 1..3 are still in the table.
      const done = await metadataStep({ discoveredSnapshots: ids(1, 4096) });
      expect(done.phase).toBe('references');
      // Pruned against the table as it was when the step began; 1 and 2 go on the next step.
      expect(done.discoveredSnapshots).toEqual(['1', '2', '3']);
      expect(remaining()).toEqual(['3']);
    });

    it('still expires one batch per chunk for a subject erasure job', async () => {
      const { digest } = await artifact('subject.parquet');
      backlog(300);
      const done = await step('expire', { artifactDigests: [digest] });
      expect(done.state.phase).toBe('references');
      expect(remaining()).toEqual(ids(129, 300));
      expect(done.state.snapshots).toEqual(ids(129, 300));
    });
  });

  describe('references', () => {
    it('refuses a catalog with more snapshots than the inventory allows', async () => {
      setSnapshots(Array.from({ length: 4097 }, (_, i) => ({ id: i + 1 })));
      await artifact('inventory.parquet');
      await expect(step('references', { catalogSignature: 'f'.repeat(64) })).rejects.toThrow(
        'log_iceberg_gc_snapshot_inventory_invalid'
      );
    });

    it('skips a snapshot that no longer exists and clears its cursor', async () => {
      setSnapshots([{ id: 5 }]);
      await artifact('skip.parquet');
      const table = await f.catalog.loadTable();
      const sig = await signatureOf(table);
      const out = await step('references', {
        snapshots: ['99', '5'],
        snapshotIndex: 0,
        catalogSignature: sig,
        refCursor: {
          version: 1,
          tableUuid: f.config.tableUuid,
          snapshotId: '99',
          physicalFingerprint: 'a'.repeat(64),
          artifactsDigest: 'b'.repeat(64),
          manifest: 0,
          entry: 0,
        },
      });
      expect(out.state.phase).toBe('references');
      expect(out.state.snapshotIndex).toBe(1);
      expect(out.state).not.toHaveProperty('refCursor');
    });

    it('only appends snapshots it has not seen when the catalog moved', async () => {
      setSnapshots([{ id: 5 }, { id: 6 }]);
      await artifact('append.parquet');
      const table = await f.catalog.loadTable();
      const sig = await signatureOf(table);
      // snapshot 5 was already handled, so the step starts on the new one (6) via the skip rule
      const out = await step('references', {
        snapshots: ['5', '77'],
        snapshotIndex: 1,
        catalogSignature: 'f'.repeat(64),
      });
      expect(out.state.catalogSignature).toBe(sig);
      expect(out.state.snapshots).toEqual(['5', '77', '6']);
      expect(out.state.snapshotIndex).toBe(2);
    });

    it('proceeds to removal once every snapshot has been checked', async () => {
      setSnapshots([{ id: 5 }]);
      await artifact('final.parquet');
      const table = await f.catalog.loadTable();
      const out = await step('references', {
        snapshots: ['5'],
        snapshotIndex: 1,
        catalogSignature: await signatureOf(table),
      });
      expect(out.state.phase).toBe('remove');
    });
  });

  async function signatureOf(table: Awaited<ReturnType<typeof f.catalog.loadTable>>) {
    return logIcebergDigest(
      JSON.stringify([
        table.metadataLocation,
        String(table.metadata['current-snapshot-id'] ?? ''),
        table.metadata['last-sequence-number'],
        (table.metadata.snapshots ?? []).map((s) => [
          String(s['snapshot-id']),
          s['sequence-number'],
          s['manifest-list'],
        ]),
        Object.entries(table.metadata.refs ?? {})
          .map(([name, ref]) => [name, String(ref['snapshot-id']), ref.type, ref['max-ref-age-ms']])
          .sort(),
      ])
    );
  }
});
