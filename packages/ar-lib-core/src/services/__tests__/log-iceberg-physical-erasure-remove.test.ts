import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { icebergFixture } from './log-iceberg-test-fixture';
import { logIcebergDigest } from '../log-iceberg-store';
import {
  runLogIcebergPhysicalErasureStep,
  type LogIcebergGcHead,
  type LogIcebergPhysicalErasurePorts,
} from '../log-iceberg-physical-erasure';

/**
 * The removal phase deletes or tombstones archive objects. Every object is re-verified against a
 * fresh catalog and an exact marker before it is recorded as removed, so each branch matters.
 */
const erasureId = 'e'.repeat(64);
const tenantKey = 'key-a';
const subjectId = 'd0a48aee-cfee-47f4-b28f-d1891473f2bd';
const token = '0'.repeat(36);

type Table = Awaited<
  ReturnType<Awaited<ReturnType<typeof icebergFixture>>['catalog']['loadTable']>
>;

async function signatureOf(table: Table): Promise<string> {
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

describe('physical removal phase', () => {
  let f: Awaited<ReturnType<typeof icebergFixture>>;
  let gc: LogIcebergPhysicalErasurePorts;
  let heads: Map<string, LogIcebergGcHead | null>;
  let afterHeads: Map<string, LogIcebergGcHead | null>;
  let calls: string[];
  let fences: number;
  let scope: string;
  let signature: string;
  let loads: number;
  let changeAfterLoads: number;
  let seen: Set<string>;

  beforeEach(async () => {
    f = await icebergFixture();
    heads = new Map();
    afterHeads = new Map();
    calls = [];
    fences = 0;
    loads = 0;
    seen = new Set();
    changeAfterLoads = Number.POSITIVE_INFINITY;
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
    const original = f.catalog;
    gc = {
      ...f.ports,
      catalog: {
        ...original,
        loadTable: async () => {
          loads++;
          const table = await original.loadTable();
          return loads > changeAfterLoads
            ? { ...table, metadata: { ...table.metadata, 'last-sequence-number': 999 } }
            : table;
        },
      } as never,
      capturingTenantKeys: async () => new Set(),
      objects: {
        head: async (path) => {
          calls.push(`head:${path}`);
          if (seen.has(path)) return afterHeads.get(path) ?? null;
          seen.add(path);
          return heads.get(path) ?? null;
        },
        delete: async (path) => {
          calls.push(`delete:${path}`);
        },
        markErased: async (path, etag) => {
          calls.push(`mark:${path}:${etag}`);
        },
        list: async () => ({ paths: [] }),
      },
    };
    const table = await original.loadTable();
    signature = await signatureOf(table);
    scope = await logIcebergDigest(
      JSON.stringify([
        erasureId,
        f.config.tableUuid,
        f.config.physicalFingerprint,
        tenantKey,
        subjectId,
        true,
        null,
      ])
    );
  });
  afterEach(() => f.db.close());

  async function artifact(
    name: string,
    options: {
      origin?: 'committed' | 'root_uncommitted';
      identity?: string;
      state?: string;
    } = {}
  ) {
    const path = `${f.catalog.metadata.location.replace(/\/$/, '')}/data/${name}`;
    const digest = await logIcebergDigest(path);
    const origin = options.origin ?? 'committed';
    f.db
      .prepare(
        `INSERT INTO log_iceberg_governance(id,governance_kind,parent_id,table_uuid,path_digest,object_path,origin,owner_identity,operation_id,witness_snapshot_id,state,created_at,updated_at) VALUES(?,'erasure_artifact',?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        `erasure_artifact:${erasureId}:${f.config.tableUuid}:${digest}`,
        erasureId,
        f.config.tableUuid,
        digest,
        path,
        origin,
        origin === 'root_uncommitted' ? (options.identity ?? 'owner') : null,
        origin === 'root_uncommitted' ? 'op' : null,
        origin === 'committed' ? '1' : null,
        options.state ?? 'found',
        1,
        1
      );
    return { path, digest };
  }
  const stateOf = (digest: string) =>
    (
      f.db
        .prepare(
          "SELECT state FROM log_iceberg_governance WHERE governance_kind='erasure_artifact' AND parent_id=? AND path_digest=?"
        )
        .get(erasureId, digest) as { state: string }
    ).state;
  const marker = (digest: string, patch: Partial<LogIcebergGcHead> = {}): LogIcebergGcHead => ({
    size: 0,
    etag: 'etag',
    customMetadata: { authrim_iceberg_gc_erased: '1', authrim_artifact_digest: digest },
    ...patch,
  });
  const dataIdentity = () => `${f.config.tableUuid}:${'a'.repeat(64)}`;

  async function run(
    digests: string[],
    overrides: Record<string, unknown> = {},
    assertFence: () => Promise<void> = async () => {
      fences++;
    }
  ) {
    seen.clear();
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
        logicalVerified: true,
        retiredDeleteIntents: [],
        receiptJson: JSON.stringify({
          version: 1,
          tableUuid: f.config.tableUuid,
          scope,
          phase: 'remove',
          snapshots: [],
          snapshotIndex: 0,
          artifactDigests: digests,
          catalogSignature: signature,
          ...overrides,
        }),
      },
      assertFence
    );
    return {
      result,
      state: JSON.parse(result.proofJson as string) as Record<string, unknown> & {
        reason?: string;
        phase?: string;
        artifactDigests?: string[];
        artifactAfter?: string;
      },
    };
  }

  it('deletes a committed object that is not yet a marker and records it as removed', async () => {
    const a = await artifact('plain.parquet');
    heads.set(a.path, { size: 7, etag: 'e1', customMetadata: { other: 'x' } });
    const { result, state } = await run([a.digest]);
    expect(calls).toEqual([`head:${a.path}`, `delete:${a.path}`, `head:${a.path}`]);
    expect(stateOf(a.digest)).toBe('removed');
    expect(result.complete).toBe(false);
    expect(state.phase).toBe('pins');
    expect(state).not.toHaveProperty('artifactDigests');
    expect(state.artifactAfter).toBe(a.digest);
    expect(state).not.toHaveProperty('reason');
    // step entry, loop start, before the destructive call, and after recording
    expect(fences).toBe(4);
  });

  it('tombstones native writer data files instead of deleting them', async () => {
    const a = await artifact('authrim-native.parquet');
    heads.set(a.path, {
      size: 7,
      etag: 'e2',
      customMetadata: { authrim_identity: dataIdentity() },
    });
    afterHeads.set(a.path, marker(a.digest));
    await run([a.digest]);
    expect(calls).toEqual([`head:${a.path}`, `mark:${a.path}:e2`, `head:${a.path}`]);
    expect(stateOf(a.digest)).toBe('removed');
  });

  it('only tombstones data files whose identity is exactly this table plus a digest', async () => {
    const identities = [
      `${f.config.tableUuid}:${'a'.repeat(63)}`,
      `${f.config.tableUuid}:${'a'.repeat(65)}`,
      `x${f.config.tableUuid}:${'a'.repeat(64)}`,
      `${f.config.tableUuid}:${'A'.repeat(64)}`,
      `${f.config.tableUuid}:${'a'.repeat(64)}\n`,
      `other:${'a'.repeat(64)}`,
      '',
    ];
    for (const [index, identity] of identities.entries()) {
      const a = await artifact(`authrim-bad-${index}.parquet`);
      heads.set(a.path, {
        size: 7,
        etag: 'e',
        customMetadata: { authrim_identity: identity },
      });
      await run([a.digest]);
      expect(calls).toContain(`delete:${a.path}`);
      expect(calls).not.toContain(`mark:${a.path}:e`);
    }
    // The same identity on a path that is not a native writer data file is also deleted.
    const metadata = await artifact('plain-with-identity.parquet');
    heads.set(metadata.path, {
      size: 7,
      etag: 'e',
      customMetadata: { authrim_identity: dataIdentity() },
    });
    await run([metadata.digest]);
    expect(calls).toContain(`delete:${metadata.path}`);
    // And a missing metadata map is simply not an identity.
    const bare = await artifact('authrim-bare.parquet');
    heads.set(bare.path, { size: 7, etag: 'e' });
    await run([bare.digest]);
    expect(calls).toContain(`delete:${bare.path}`);
  });

  it('leaves an exact marker alone', async () => {
    const a = await artifact('already.parquet');
    heads.set(a.path, marker(a.digest));
    await run([a.digest]);
    expect(calls).toEqual([`head:${a.path}`]);
    expect(stateOf(a.digest)).toBe('removed');
    expect(fences).toBe(3);
  });

  it('treats every near-miss marker as a live object', async () => {
    const variants: Array<(digest: string) => LogIcebergGcHead> = [
      (d) => marker(d, { size: 1 }),
      (d) =>
        marker(d, {
          customMetadata: { authrim_iceberg_gc_erased: '0', authrim_artifact_digest: d },
        }),
      (d) =>
        marker(d, {
          customMetadata: { authrim_iceberg_gc_erased: '1', authrim_artifact_digest: 'x' },
        }),
      (d) => marker(d, { customMetadata: { authrim_iceberg_gc_erased: '1' } }),
      (d) => marker(d, { customMetadata: { authrim_artifact_digest: d } }),
      (d) =>
        marker(d, {
          customMetadata: {
            authrim_iceberg_gc_erased: '1',
            authrim_artifact_digest: d,
            extra: 'x',
          },
        }),
      () => ({ size: 0, etag: 'e' }),
    ];
    for (const [index, make] of variants.entries()) {
      const a = await artifact(`near-${index}.parquet`);
      heads.set(a.path, make(a.digest));
      await run([a.digest]);
      expect(calls, `variant ${index}`).toContain(`delete:${a.path}`);
    }
  });

  it('refuses to record an object whose delete is not confirmed', async () => {
    const variants: Array<(digest: string) => LogIcebergGcHead> = [
      (d) => marker(d, { size: 1 }),
      (d) =>
        marker(d, {
          customMetadata: { authrim_iceberg_gc_erased: '0', authrim_artifact_digest: d },
        }),
      (d) =>
        marker(d, {
          customMetadata: { authrim_iceberg_gc_erased: '1', authrim_artifact_digest: 'x' },
        }),
      (d) =>
        marker(d, {
          customMetadata: {
            authrim_iceberg_gc_erased: '1',
            authrim_artifact_digest: d,
            extra: 'x',
          },
        }),
      (d) => marker(d, { customMetadata: { authrim_iceberg_gc_erased: '1' } }),
      () => ({ size: 0, etag: 'e' }),
      () => ({ size: 5, etag: 'e' }),
    ];
    for (const [index, make] of variants.entries()) {
      const a = await artifact(`stuck-${index}.parquet`);
      heads.set(a.path, { size: 7, etag: 'e', customMetadata: { other: 'x' } });
      afterHeads.set(a.path, make(a.digest));
      const { state } = await run([a.digest]);
      expect(state.reason, `variant ${index}`).toBe('artifact_delete_not_confirmed');
      expect(stateOf(a.digest)).toBe('found');
      expect(state.artifactDigests).toEqual([a.digest]);
      expect(state.phase).toBe('remove');
    }
  });

  it('handles objects that are already gone', async () => {
    const committed = await artifact('gone.parquet');
    await run([committed.digest]);
    expect(calls).toEqual([`head:${committed.path}`]);
    expect(stateOf(committed.digest)).toBe('removed');
  });

  it('checks the owner of an object that was never committed before touching it', async () => {
    const a = await artifact('orphan.parquet', { origin: 'root_uncommitted', identity: 'me' });
    heads.set(a.path, {
      size: 3,
      etag: 'e3',
      customMetadata: { authrim_identity: 'someone-else' },
    });
    await expect(run([a.digest])).rejects.toThrow('log_iceberg_gc_artifact_owner_changed');
    expect(calls).toEqual([`head:${a.path}`]);
    expect(stateOf(a.digest)).toBe('found');
    heads.delete(a.path);
    heads.set(a.path, { size: 3, etag: 'e3' });
    await expect(run([a.digest])).rejects.toThrow('log_iceberg_gc_artifact_owner_changed');
  });

  it('tombstones an uncommitted object it owns, and an object that never appeared', async () => {
    const owned = await artifact('owned.parquet', { origin: 'root_uncommitted', identity: 'me' });
    heads.set(owned.path, { size: 3, etag: 'e4', customMetadata: { authrim_identity: 'me' } });
    afterHeads.set(owned.path, marker(owned.digest));
    await run([owned.digest]);
    expect(calls).toEqual([`head:${owned.path}`, `mark:${owned.path}:e4`, `head:${owned.path}`]);
    expect(stateOf(owned.digest)).toBe('removed');

    calls.length = 0;
    const absent = await artifact('absent.parquet', { origin: 'root_uncommitted' });
    afterHeads.set(absent.path, marker(absent.digest));
    await run([absent.digest]);
    expect(calls).toEqual([
      `head:${absent.path}`,
      `mark:${absent.path}:null`,
      `head:${absent.path}`,
    ]);
    expect(stateOf(absent.digest)).toBe('removed');
  });

  it('does not record an orphan marker it cannot confirm', async () => {
    const variants: Array<(digest: string) => LogIcebergGcHead | null> = [
      () => null,
      (d) => marker(d, { size: 1 }),
      (d) => marker(d, { customMetadata: { authrim_artifact_digest: 'x' } }),
      (d) => marker(d, { customMetadata: undefined }),
    ];
    for (const [index, make] of variants.entries()) {
      const a = await artifact(`orphan-${index}.parquet`, { origin: 'root_uncommitted' });
      const after = make(a.digest);
      if (after) afterHeads.set(a.path, after);
      const { state } = await run([a.digest]);
      expect(state.reason, `variant ${index}`).toBe('orphan_marker_not_confirmed');
      expect(stateOf(a.digest)).toBe('found');
    }
    // Only the digest is compared for an orphan tombstone, matching how it is written.
    const lenient = await artifact('orphan-lenient.parquet', { origin: 'root_uncommitted' });
    afterHeads.set(
      lenient.path,
      marker(lenient.digest, { customMetadata: { authrim_artifact_digest: lenient.digest } })
    );
    const { state } = await run([lenient.digest]);
    expect(state).not.toHaveProperty('reason');
    expect(stateOf(lenient.digest)).toBe('removed');
  });

  it('removes at most four objects per step and keeps the rest pending', async () => {
    const all = [];
    for (let i = 0; i < 6; i++) all.push(await artifact(`bulk-${i}.parquet`));
    const digests = all.map((a) => a.digest).sort();
    const { state } = await run(digests);
    expect(state.phase).toBe('remove');
    expect(state.artifactDigests).toEqual(digests);
    const removed = digests.filter((d) => stateOf(d) === 'removed');
    expect(removed).toHaveLength(4);
    expect(removed).toEqual(digests.slice(0, 4));
    const again = await run(digests);
    expect(again.state.phase).toBe('pins');
    expect(again.state.artifactAfter).toBe(digests[5]);
    expect(digests.every((d) => stateOf(d) === 'removed')).toBe(true);
  });

  it('only considers objects still marked found, and ones named by the receipt', async () => {
    const done = await artifact('done.parquet', { state: 'removed' });
    const live = await artifact('live.parquet', { state: 'live_output' });
    const unlisted = await artifact('unlisted.parquet');
    const { state } = await run([done.digest, live.digest]);
    expect(state.phase).toBe('pins');
    expect(calls).toEqual([]);
    expect(stateOf(unlisted.digest)).toBe('found');
    expect(stateOf(live.digest)).toBe('live_output');
  });

  const staleCursor = () => ({
    version: 1,
    tableUuid: f.config.tableUuid,
    snapshotId: '1',
    physicalFingerprint: 'a'.repeat(64),
    artifactsDigest: 'b'.repeat(64),
    manifest: 0,
    entry: 0,
  });

  it('goes back to reference discovery when the catalog moved', async () => {
    const a = await artifact('moved.parquet');
    heads.set(a.path, { size: 7, etag: 'e' });
    const stale = await run([a.digest], {
      catalogSignature: 'f'.repeat(64),
      refCursor: staleCursor(),
    });
    expect(stale.state.phase).toBe('references');
    expect(stale.state).not.toHaveProperty('refCursor');
    expect(calls).toEqual([]);
    expect(stateOf(a.digest)).toBe('found');
  });

  it('re-reads the catalog before each object and stops if it moved meanwhile', async () => {
    const a = await artifact('first.parquet');
    const b = await artifact('second.parquet');
    heads.set(a.path, { size: 7, etag: 'e' });
    heads.set(b.path, { size: 7, etag: 'e' });
    const digests = [a.digest, b.digest].sort();
    // The entry load is unchanged; every later load differs.
    changeAfterLoads = 1;
    const early = await run(digests, { refCursor: staleCursor() });
    expect(early.state.phase).toBe('references');
    expect(early.state).not.toHaveProperty('refCursor');
    expect(calls).toEqual([]);
    expect(stateOf(a.digest)).toBe('found');
    expect(loads).toBe(2);

    // Only the second per-object load differs: the first object is finished, the second is not.
    loads = 0;
    changeAfterLoads = 2;
    const late = await run(digests, { refCursor: staleCursor() });
    expect(late.state.phase).toBe('references');
    expect(late.state).not.toHaveProperty('refCursor');
    const first = [a, b].find((x) => x.digest === digests[0]) as { path: string; digest: string };
    const second = [a, b].find((x) => x.digest === digests[1]) as { path: string; digest: string };
    expect(calls).toEqual([`head:${first.path}`, `delete:${first.path}`, `head:${first.path}`]);
    expect(stateOf(first.digest)).toBe('removed');
    expect(stateOf(second.digest)).toBe('found');
    expect(loads).toBe(3);
  });

  it('stops before touching anything when the caller fence is lost', async () => {
    const a = await artifact('fenced.parquet');
    heads.set(a.path, { size: 7, etag: 'e' });
    await expect(
      run([a.digest], {}, async () => {
        throw new Error('fence_lost');
      })
    ).rejects.toThrow('fence_lost');
    expect(calls).toEqual([]);
  });

  it('does not record removal once the table lease is gone', async () => {
    const a = await artifact('lease.parquet');
    heads.set(a.path, { size: 7, etag: 'e' });
    f.db.exec(
      "UPDATE admin_coordination_state SET lease_owner='new-owner' WHERE namespace='scheduled_task_lease'"
    );
    await run([a.digest]);
    expect(stateOf(a.digest)).toBe('found');
    f.db.exec(
      `UPDATE admin_coordination_state SET lease_owner='${token}', lease_expires_at=0 WHERE namespace='scheduled_task_lease'`
    );
    await run([a.digest]);
    expect(stateOf(a.digest)).toBe('found');
  });

  it('rejects a lease token that is not a UUID-shaped identifier', async () => {
    const a = await artifact('token.parquet');
    heads.set(a.path, { size: 7, etag: 'e' });
    for (const bad of ['', 'g'.repeat(36), '0'.repeat(35), '0'.repeat(37)])
      await expect(
        runLogIcebergPhysicalErasureStep(
          f.config,
          gc,
          {
            config: f.config,
            leaseToken: bad,
            erasureId,
            tenantKey,
            subjectId,
            deleteIntent: null,
            logicalVerified: true,
            retiredDeleteIntents: [],
            receiptJson: JSON.stringify({
              version: 1,
              tableUuid: f.config.tableUuid,
              scope,
              phase: 'remove',
              snapshots: [],
              snapshotIndex: 0,
              artifactDigests: [a.digest],
              catalogSignature: signature,
            }),
          },
          async () => undefined
        )
      ).rejects.toThrow('log_iceberg_gc_fence_invalid');
  });
});
