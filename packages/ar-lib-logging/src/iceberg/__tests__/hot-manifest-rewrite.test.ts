import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduledIcebergWriter } from '../writer.js';
import { readSnapshotRecords } from '../reader.js';
import {
  HOT_MANIFEST_KEEP_RECENT,
  HOT_MANIFEST_REWRITE_MARKER,
  HOT_MANIFEST_REWRITE_THRESHOLD,
  HotManifestRewriter,
  hotManifestStatus,
} from '../hot-manifest-rewrite.js';
import { logArchivePhysicalFingerprint } from '../physical-schema.js';
import { IcebergBatchCollisionError } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

/** A store that counts reads, so "fewer requests" is measured, not assumed. */
class CountingStore extends MemoryStore {
  reads = 0;
  override async read(path: string, maximumBytes: number): Promise<Uint8Array> {
    this.reads++;
    return super.read(path, maximumBytes);
  }
}

async function seeded(appends: number) {
  const catalog = new MemoryCatalog();
  const store = new CountingStore();
  const journal = new MemoryJournal();
  const writer = new ScheduledIcebergWriter({
    catalog,
    store,
    journal,
    storageGeneration: 'new-generation',
    tableLocation: LOCATION,
  });
  const append = (index: number) =>
    writer.appendBatch({
      batchId: `batch-${index}`,
      fence: journal.activeFence,
      records: [
        record({
          event_id: `event-${String(index).padStart(3, '0')}`,
          event_at: 1793000000000 + index * 1000,
        }),
      ],
    });
  for (let i = 0; i < appends; i++) await append(i);
  const rewriter = (extra: Partial<ConstructorParameters<typeof HotManifestRewriter>[0]> = {}) =>
    new HotManifestRewriter({
      catalog,
      store,
      fence: { assertFence: async () => {} },
      tableLocation: LOCATION,
      tableUuid: catalog.metadata['table-uuid'],
      physicalFingerprint: fingerprintOf(catalog),
      ...extra,
    });
  return { catalog, store, journal, append, rewriter };
}

let fingerprints = new Map<string, string>();
function fingerprintOf(catalog: MemoryCatalog): string {
  return fingerprints.get(catalog.metadata['table-uuid']) ?? '';
}
async function remember(catalog: MemoryCatalog) {
  fingerprints.set(
    catalog.metadata['table-uuid'],
    await logArchivePhysicalFingerprint(catalog.metadata)
  );
}

async function scan(
  f: Awaited<ReturnType<typeof seeded>>,
  extra: Partial<Parameters<typeof readSnapshotRecords>[0]> = {}
) {
  return readSnapshotRecords({
    table: await f.catalog.loadTable(),
    store: f.store,
    tenantKey: 'tenant-test',
    sourceDatasets: ['core.event_log'],
    nowMs: 1793000100000,
    ...extra,
  });
}

const total = HOT_MANIFEST_REWRITE_THRESHOLD + 6;

describe('hot manifest rewrite', () => {
  it('folds the older manifests and leaves every record readable in the same order', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    const before = await scan(f);
    const status = await hotManifestStatus({
      table: await f.catalog.loadTable(),
      store: f.store,
    });
    expect(status.dataManifests).toBe(total);
    expect((await f.rewriter().due()).due).toBe(true);

    const result = await f.rewriter().rewrite();
    expect(result.status).toBe('committed');
    if (result.status !== 'committed') return;
    expect(result.manifestsBefore).toBe(total);
    expect(result.manifestsAfter).toBeLessThan(total);
    expect(result.manifestsAfter).toBe(1 + HOT_MANIFEST_KEEP_RECENT);

    const after = await scan(f);
    expect(after.records).toHaveLength(total);
    // Same rows, and the same order once sorted by what readers sort by.
    const order = (rows: typeof before.records) =>
      [...rows].sort((a, b) => b.event_at - a.event_at || (a.event_id < b.event_id ? -1 : 1));
    expect(order(after.records)).toEqual(order(before.records));
    // A read that pins the snapshot from before the rewrite still sees every record.
    expect(before.snapshotId).toBeTruthy();
    expect(String(f.catalog.metadata['current-snapshot-id'])).not.toBe(before.snapshotId);
    const pinned = await scan(f, { snapshotId: before.snapshotId! });
    expect(pinned.snapshotId).toBe(before.snapshotId);
    expect(order(pinned.records)).toEqual(order(before.records));

    // It is a replace snapshot with the marker, and no data file was written.
    const current = f.catalog.metadata.snapshots!.find(
      (s) => String(s['snapshot-id']) === String(f.catalog.metadata['current-snapshot-id'])
    )!;
    const summary = current.summary as Record<string, string>;
    expect(summary.operation).toBe('replace');
    expect(summary[HOT_MANIFEST_REWRITE_MARKER]).toBe('1');
    const parquet = [...f.store.objects.keys()].filter((p) => p.endsWith('.parquet'));
    expect(parquet).toHaveLength(total);
    const stats = await hotManifestStatus({ table: await f.catalog.loadTable(), store: f.store });
    expect(stats.dataManifests).toBe(result.manifestsAfter);
    expect(stats.lastRewriteAt).toBe(current['timestamp-ms']);
  });

  describe('a late-row pass bounded by manifest commit time', () => {
    afterEach(() => vi.useRealTimers());

    it('still finds every row committed after the bound, whether or not the older manifests were folded', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1793000000000);
      const f = await seeded(total);
      await remember(f.catalog);
      // The bound a transfer run records: the commit time of the snapshot it reads from.
      const bound = f.catalog.metadata.snapshots!.at(-1)!['timestamp-ms'];
      vi.setSystemTime(bound + 10_000);
      await f.append(total); // delivered after the day was read
      const bounded = async () =>
        (await scan(f, { dataManifestsAddedFrom: bound })).records.map((row) => row.event_id);
      expect(await bounded()).toContain(`event-${String(total).padStart(3, '0')}`);
      vi.setSystemTime(bound + 20_000);
      expect((await f.rewriter().rewrite()).status).toBe('committed');
      // The folded manifests now carry the rewrite's commit time, so they are read again (extra
      // reads, never missing rows): the same rows come back, and the new one is among them.
      const after = await bounded();
      expect(after).toContain(`event-${String(total).padStart(3, '0')}`);
      expect(after).toHaveLength(total + 1);
      // A bound taken after the rewrite skips everything the rewrite folded.
      const rewriteAt = f.catalog.metadata.snapshots!.at(-1)!['timestamp-ms'];
      vi.setSystemTime(rewriteAt + 10_000);
      await f.append(total + 1);
      const lateOnly = (await scan(f, { dataManifestsAddedFrom: rewriteAt + 1 })).records.map(
        (row) => row.event_id
      );
      expect(lateOnly).toEqual([`event-${String(total + 1).padStart(3, '0')}`]);
    });
  });

  it('reads fewer objects after the rewrite', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    f.store.reads = 0;
    await scan(f);
    const readsBefore = f.store.reads;
    expect((await f.rewriter().rewrite()).status).toBe('committed');
    f.store.reads = 0;
    await scan(f);
    expect(f.store.reads).toBeLessThan(readsBefore);
  });

  it('does nothing at or below the threshold', async () => {
    const f = await seeded(HOT_MANIFEST_REWRITE_THRESHOLD);
    await remember(f.catalog);
    expect((await f.rewriter().due()).due).toBe(false);
    expect(await f.rewriter().rewrite()).toEqual({
      status: 'skipped',
      reason: 'below-threshold',
      manifests: HOT_MANIFEST_REWRITE_THRESHOLD,
    });
    expect(f.catalog.commitCount).toBe(HOT_MANIFEST_REWRITE_THRESHOLD);
  });

  it('is idempotent: a second run over the folded table has nothing left to fold', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    expect((await f.rewriter().rewrite()).status).toBe('committed');
    const commits = f.catalog.commitCount;
    const again = await f.rewriter().rewrite();
    expect(again.status).toBe('skipped');
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('plans again once when the head moves under the commit, and carries the new commit forward', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    let moved = false;
    f.catalog.beforeCommit = async () => {
      if (moved) return;
      moved = true;
      // A Pipelines-style commit lands between staging and the CAS.
      f.catalog.beforeCommit = undefined;
      await f.append(total);
      f.catalog.beforeCommit = async () => {};
    };
    const result = await f.rewriter().rewrite();
    expect(result.status).toBe('committed');
    expect((await scan(f)).records).toHaveLength(total + 1);
  });

  it('skips when a folded manifest was replaced by someone else meanwhile', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    let loads = 0;
    const other = f.rewriter({ keepRecent: 2 });
    const loadTable = f.catalog.loadTable.bind(f.catalog);
    f.catalog.loadTable = async () => {
      loads++;
      // The load right before staging: another maintenance run folds the same manifests first.
      if (loads === 2) {
        f.catalog.loadTable = loadTable;
        await other.rewrite();
        return loadTable();
      }
      return loadTable();
    };
    const result = await f.rewriter().rewrite();
    expect(result).toMatchObject({ status: 'skipped', reason: 'manifests-replaced' });
    expect((await scan(f)).records).toHaveLength(total);
  });

  it('refuses a table that is not the activated one', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    await expect(f.rewriter({ tableUuid: 'another-table' }).rewrite()).rejects.toThrow(
      IcebergBatchCollisionError
    );
    await expect(f.rewriter({ physicalFingerprint: 'a'.repeat(64) }).rewrite()).rejects.toThrow(
      IcebergBatchCollisionError
    );
  });

  it('stops writing once the lease is lost', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    let calls = 0;
    const rewriter = f.rewriter({
      fence: {
        assertFence: async () => {
          if (++calls > 2) throw new Error('scheduled_task_lease_lost');
        },
      },
    });
    await expect(rewriter.rewrite()).rejects.toThrow('scheduled_task_lease_lost');
    expect(f.catalog.commitCount).toBe(total);
  });

  it('folds a long backlog in bounded runs, oldest first, without losing a record', async () => {
    const f = await seeded(140);
    await remember(f.catalog);
    const first = await f.rewriter().rewrite();
    expect(first.status).toBe('committed');
    if (first.status !== 'committed') return;
    // 128 of the 135 older manifests are folded; the other 7 and the newest 5 stay.
    expect(first.manifestsBefore).toBe(140);
    expect(first.manifestsAfter).toBe(140 - 128 + 1);
    const base = 1793000000000;
    // The scan's file budget is below 140: read the two halves of the time range.
    const low = await scan(f, { eventAtFrom: base, eventAtTo: base + 69_999 });
    const high = await scan(f, { eventAtFrom: base + 70_000, eventAtTo: base + 140_000 });
    expect(low.records.length + high.records.length).toBe(140);
    // The next run folds what is left (13 manifests are at the threshold: nothing more to do).
    expect((await f.rewriter().rewrite()).status).toBe('skipped');
  }, 60_000);

  it('reports only the rewrite snapshot itself as the last rewrite', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    expect((await f.rewriter().rewrite()).status).toBe('committed');
    const snapshots = f.catalog.metadata.snapshots ?? [];
    const rewritten = snapshots[snapshots.length - 1];
    // A later snapshot that copies the summary (a GC fence does) must not move the time.
    snapshots.push({
      ...rewritten,
      'snapshot-id': 99,
      'timestamp-ms': Number(rewritten['timestamp-ms']) + 60_000,
      summary: { ...rewritten.summary, operation: 'append' },
    });
    const status = await hotManifestStatus({ table: await f.catalog.loadTable(), store: f.store });
    expect(status.lastRewriteAt).toBe(rewritten['timestamp-ms']);
  });

  it('keeps to the entry budget per run and still folds the rest later', async () => {
    const f = await seeded(total);
    await remember(f.catalog);
    const first = await f.rewriter({ maxFoldedEntries: 4 }).rewrite();
    expect(first.status).toBe('committed');
    if (first.status !== 'committed') return;
    expect(first.manifestsAfter).toBe(total - 4 + 1);
    expect((await f.rewriter().rewrite()).status).toBe('committed');
    expect((await scan(f)).records).toHaveLength(total);
  });
});
