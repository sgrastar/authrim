import { describe, expect, it, vi } from 'vitest';
import { ColdIcebergWriter } from '../cold-writer.js';
import { ColdReaper, allSnapshotsDescendFrom, type ColdObjectPort } from '../cold-reaper.js';
import { ColdRowRewriter } from '../cold-row-rewriter.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import { logArchiveTenantBucket } from '../tenant-bucket.js';
import type { IcebergTableMetadata } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

vi.setConfig({ testTimeout: 30_000 });

const DAY = 1_792_972_800_000;
const NOW = DAY + 3 * 86_400_000;
const HOUR = 3_600_000;
const OPERATION = 'a'.repeat(64);

function coldMetadata(): IcebergTableMetadata {
  return {
    'format-version': 2,
    'table-uuid': 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
    location: LOCATION,
    'last-sequence-number': 0,
    'last-updated-ms': DAY,
    'last-column-id': 21,
    'current-schema-id': 0,
    schemas: [structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [structuredClone(LOG_ARCHIVE_COLD_PARTITION_SPEC)],
    'last-partition-id': 1001,
    'sort-orders': [structuredClone(LOG_ARCHIVE_COLD_WRITE_ORDER)],
    'default-sort-order-id': 1,
  } as unknown as IcebergTableMetadata;
}

/** A cold table with two chunks, one of which has an expired row that a rewrite then drops. */
async function seeded() {
  const catalog = new MemoryCatalog();
  catalog.metadata = coldMetadata();
  const store = new MemoryStore();
  const journal = new MemoryJournal();
  const writer = new ColdIcebergWriter({
    catalog,
    store,
    journal,
    storageGeneration: 'new-generation',
    tableLocation: LOCATION,
  });
  const tenant = 't_tenant_a';
  const bucket = await logArchiveTenantBucket(tenant);
  const chunks = [
    [{ expires_at: NOW - 1 }, { expires_at: null }],
    [{ expires_at: null }, { expires_at: NOW + 99 }],
  ];
  let n = 0;
  for (const [i, rows] of chunks.entries())
    await writer.appendChunk({
      batchId: `cold_seed_${i}`,
      fence: journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: rows.map((overrides) =>
        record({ tenant_key: tenant, event_id: `e${n++}`, event_at: DAY + n, ...overrides })
      ),
    });
  const fence = { assertFence: async () => {} };
  const rewriter = new ColdRowRewriter({ catalog, store, fence, tableLocation: LOCATION });
  const uploaded = new Map<string, number>();
  const deleted: string[] = [];
  const objects: ColdObjectPort = {
    async list(prefix) {
      return {
        objects: [...store.objects.keys()]
          .filter((path) => path.startsWith(prefix))
          .map((path) => ({ path, uploadedMs: uploaded.get(path) ?? 0 })),
      };
    },
    async head(path) {
      return store.objects.has(path) ? { uploadedMs: uploaded.get(path) ?? 0 } : null;
    },
    async delete(path) {
      deleted.push(path);
      store.objects.delete(path);
    },
  };
  const reaper = new ColdReaper({
    catalog,
    store,
    objects,
    fence,
    tableLocation: LOCATION,
    now: () => NOW,
  });
  return { catalog, store, rewriter, reaper, bucket, objects, deleted, uploaded };
}

/** The batches are recorded, so their pending tags are gone (as after a finished transfer). */
function releasePins(f: Awaited<ReturnType<typeof seeded>>) {
  for (const name of Object.keys(f.catalog.metadata.refs ?? {}))
    if (name !== 'main') delete f.catalog.metadata.refs![name];
}

async function dropExpired(f: Awaited<ReturnType<typeof seeded>>) {
  const { files, snapshotId } = await f.rewriter.list();
  const rule = { kind: 'expired', nowMs: NOW } as const;
  const hit = [];
  for (const file of files) if ((await f.rewriter.count(file, rule)) > 0) hit.push(file);
  const result = await f.rewriter.rewrite({
    rule,
    bucket: f.bucket,
    dayStartMs: DAY,
    files: hit,
    baseSnapshotId: snapshotId!,
    expectedDropped: 1,
  });
  expect(result.status).toBe('committed');
  return { replaced: hit.map((file) => file.path), snapshotBefore: snapshotId! };
}

const reclaim = (f: Awaited<ReturnType<typeof seeded>>, over = {}) =>
  f.reaper.reclaim({
    graceMs: HOUR,
    maxDeletes: 100,
    deadline: Date.now() + 60_000,
    operationId: OPERATION,
    ...over,
  });

describe('ColdReaper', () => {
  it('has nothing to delete while an older snapshot still names a replaced file', async () => {
    const f = await seeded();
    const { replaced } = await dropExpired(f);
    const before = f.store.objects.size;
    const result = await reclaim(f);
    expect(result).toMatchObject({ status: 'clean', deleted: 0 });
    expect(f.store.objects.size).toBe(before);
    for (const path of replaced) expect(f.store.objects.has(path)).toBe(true);
    // A run with nothing to delete does not add a fence snapshot.
    expect(f.catalog.metadata.snapshots).toHaveLength(3);
  });

  it('deletes the replaced file once the snapshots that named it are expired', async () => {
    const f = await seeded();
    const { replaced } = await dropExpired(f);
    const liveBefore = (await f.rewriter.list()).files.map((file) => file.path);
    releasePins(f);
    const expired = await f.reaper.expire({
      olderThanMs: Date.now() + HOUR,
      protectedSnapshotIds: [],
    });
    expect(expired).toBe(2);
    const result = await reclaim(f);
    expect(result.status).toBe('clean');
    expect(result.deleted).toBeGreaterThan(0);
    for (const path of replaced) expect(f.store.objects.has(path)).toBe(false);
    // What the table still names was not touched, and the table still reads.
    for (const path of liveBefore) expect(f.store.objects.has(path)).toBe(true);
    expect((await f.rewriter.list()).files.map((file) => file.path)).toEqual(liveBefore);
    // Again: nothing left, still clean.
    expect(await reclaim(f)).toMatchObject({ status: 'clean', deleted: 0 });
  });

  it('keeps a protected snapshot and what it names', async () => {
    const f = await seeded();
    const { replaced, snapshotBefore } = await dropExpired(f);
    await f.reaper.expire({
      olderThanMs: Date.now() + HOUR,
      protectedSnapshotIds: [snapshotBefore],
    });
    const result = await reclaim(f);
    expect(result).toMatchObject({ status: 'clean' });
    for (const path of replaced) expect(f.store.objects.has(path)).toBe(true);
  });

  it('keeps the path from a protected snapshot to the current one', async () => {
    const f = await seeded();
    const { snapshotBefore } = await dropExpired(f);
    releasePins(f);
    // snapshots: first -> second (snapshotBefore) -> rewrite. Protecting the first keeps all three.
    const first = f.catalog.metadata.snapshots![0]['snapshot-id'];
    expect(
      await f.reaper.expire({
        olderThanMs: Date.now() + HOUR,
        protectedSnapshotIds: [],
        pathAnchorIds: [String(first)],
      })
    ).toBe(0);
    expect(f.catalog.metadata.snapshots).toHaveLength(3);
    expect(allSnapshotsDescendFrom(f.catalog.metadata, String(first))).toBe(true);
    expect(snapshotBefore).toBeDefined();
  });

  it('does not delete an unreachable object younger than the grace period', async () => {
    const f = await seeded();
    f.store.objects.set(`${LOCATION}/data/orphan-young.parquet`, {
      bytes: new Uint8Array([1]),
      identity: 'x',
    });
    f.uploaded.set(`${LOCATION}/data/orphan-young.parquet`, NOW - 60_000);
    const result = await reclaim(f);
    expect(result).toMatchObject({ status: 'partial', deleted: 0, tooYoung: 1 });
    expect(f.store.objects.has(`${LOCATION}/data/orphan-young.parquet`)).toBe(true);
  });

  it('deletes an old unreachable object but not one outside data/ and metadata/', async () => {
    const f = await seeded();
    f.store.objects.set(`${LOCATION}/data/orphan-old.parquet`, {
      bytes: new Uint8Array([1]),
      identity: 'x',
    });
    f.store.objects.set(`${LOCATION}/other/keep.bin`, {
      bytes: new Uint8Array([1]),
      identity: 'y',
    });
    const result = await reclaim(f);
    expect(result).toMatchObject({ status: 'clean', deleted: 1 });
    expect(f.store.objects.has(`${LOCATION}/data/orphan-old.parquet`)).toBe(false);
    expect(f.store.objects.has(`${LOCATION}/other/keep.bin`)).toBe(true);
    // The fence snapshot was committed because there was something to delete.
    expect(f.catalog.metadata.snapshots).toHaveLength(3);
  });

  it('stops at the delete cap and says it is not finished', async () => {
    const f = await seeded();
    for (let i = 0; i < 5; i++)
      f.store.objects.set(`${LOCATION}/data/o${i}.parquet`, {
        bytes: new Uint8Array([1]),
        identity: `${i}`,
      });
    const result = await reclaim(f, { maxDeletes: 2 });
    expect(result).toMatchObject({ status: 'partial', deleted: 2 });
    expect(f.deleted).toHaveLength(2);
  });

  it('refuses to delete when the table moved on after the fence', async () => {
    const f = await seeded();
    f.store.objects.set(`${LOCATION}/data/orphan-old.parquet`, {
      bytes: new Uint8Array([1]),
      identity: 'x',
    });
    let armed = 0;
    f.catalog.afterCommit = async () => {
      armed = 1;
    };
    const original = f.catalog.loadTable.bind(f.catalog);
    f.catalog.loadTable = async () => {
      const table = await original();
      // The fence's own re-read comes first; the next load, before the deletes, sees another head.
      if (armed > 0 && ++armed > 3)
        table.metadata['current-snapshot-id'] = table.metadata.snapshots![0]['snapshot-id'];
      return table;
    };
    const result = await reclaim(f);
    expect(result.status).toBe('table-changed');
    expect(f.deleted).toHaveLength(0);
  });

  it('works on a table that has no snapshot yet', async () => {
    const f = await seeded();
    f.catalog.metadata = coldMetadata();
    f.store.objects.clear();
    expect(await reclaim(f)).toMatchObject({ status: 'clean', deleted: 0 });
  });
});

describe('allSnapshotsDescendFrom', () => {
  const snap = (id: number, parent?: number) => ({
    'snapshot-id': id,
    ...(parent === undefined ? {} : { 'parent-snapshot-id': parent }),
  });
  const table = (...snapshots: ReturnType<typeof snap>[]) =>
    ({ snapshots }) as unknown as IcebergTableMetadata;
  it('holds when the snapshot is the oldest and the rest descend from it', () => {
    expect(allSnapshotsDescendFrom(table(snap(2), snap(3, 2), snap(4, 3)), '2')).toBe(true);
  });
  it('fails while an older snapshot or another branch remains', () => {
    expect(allSnapshotsDescendFrom(table(snap(1), snap(2, 1), snap(3, 2)), '2')).toBe(false);
    expect(allSnapshotsDescendFrom(table(snap(2), snap(3, 2), snap(9)), '2')).toBe(false);
  });
  it('fails when the snapshot is not in the table', () => {
    expect(allSnapshotsDescendFrom(table(snap(3)), '2')).toBe(false);
  });
});
