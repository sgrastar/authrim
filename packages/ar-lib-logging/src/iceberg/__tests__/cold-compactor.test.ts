import { describe, expect, it, vi } from 'vitest';
import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { ColdIcebergWriter } from '../cold-writer.js';
import { ColdCompactor, findAppliedCompaction } from '../cold-compactor.js';
import { listColdDataFiles } from '../cold-planner.js';
import { icebergManifestList } from 'icebird/src/manifest.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import { logArchiveTenantBucket } from '../tenant-bucket.js';
import {
  IcebergBatchCollisionError,
  IcebergCatalogConflictError,
  IcebergCommitUnknownError,
  type IcebergTableMetadata,
} from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

const DAY = 1_792_972_800_000;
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

async function tenantsInOneBucket(count: number) {
  const found = new Map<number, string[]>();
  for (let i = 0; ; i += 1) {
    const key = `t_tenant${i}`;
    const bucket = await logArchiveTenantBucket(key);
    const list = found.get(bucket) ?? [];
    list.push(key);
    found.set(bucket, list);
    if (list.length === count) return { bucket, keys: list };
  }
}

/** A cold table with `chunks` small appended files in one bucket x day. */
async function seeded(chunks: number) {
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
  const { bucket, keys } = await tenantsInOneBucket(2);
  const expected: string[] = [];
  for (let i = 0; i < chunks; i++) {
    const rows = keys.map((tenant, t) =>
      record({
        tenant_key: tenant,
        event_id: `e${i}-${t}`,
        event_at: DAY + 1000 * (chunks - i) + t,
      })
    );
    for (const r of rows) expected.push(`${r.tenant_key}|${r.event_id}`);
    await writer.appendChunk({
      batchId: `cold_seed_${i}`,
      fence: journal.activeFence,
      bucket,
      dayStartMs: DAY,
      records: rows,
    });
  }
  let fenceOk = true;
  const compactor = new ColdCompactor({
    catalog,
    store,
    fence: {
      async assertFence() {
        if (!fenceOk) throw new Error('lease lost');
      },
    },
    tableLocation: LOCATION,
  });
  return {
    catalog,
    store,
    compactor,
    bucket,
    keys,
    expected,
    loseLease: () => {
      fenceOk = false;
    },
  };
}

async function liveRows(f: Awaited<ReturnType<typeof seeded>>): Promise<string[]> {
  const files = await listColdDataFiles({
    metadata: f.catalog.metadata,
    resolver: {
      reader: async (path: string) => {
        const bytes = await f.store.read(path, 1 << 30);
        return {
          byteLength: bytes.byteLength,
          slice: (a: number, b?: number) =>
            bytes.buffer.slice(bytes.byteOffset + a, bytes.byteOffset + (b ?? bytes.byteLength)),
        };
      },
    } as never,
  });
  const out: string[] = [];
  for (const file of files) {
    const bytes = await f.store.read(file.path, 1 << 30);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    for (const r of await parquetReadObjects({ file: buffer, compressors }))
      out.push(`${r.tenant_key}|${r.event_id}`);
  }
  return out;
}

// These tests build real Parquet files; coverage instrumentation on shared CI runners
// pushes several of them past the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

describe('ColdCompactor', () => {
  it('merges the small files of one partition without losing or duplicating a row', async () => {
    const f = await seeded(5);
    const plan = await f.compactor.plan(DAY + 10 * 86_400_000);
    expect(plan?.sets).toHaveLength(1);
    const set = plan!.sets[0];
    expect(set.files).toHaveLength(5);
    const result = await f.compactor.compactSet(set, plan!.baseSnapshotId);
    expect(result).toMatchObject({ status: 'committed', inputFiles: 5, records: 10 });
    const after = await f.compactor.plan(DAY + 10 * 86_400_000);
    expect(after?.sets).toEqual([]);
    expect((await liveRows(f)).sort()).toEqual([...f.expected].sort());
    const current = f.catalog.metadata.snapshots?.find(
      (s) => String(s['snapshot-id']) === String(f.catalog.metadata['current-snapshot-id'])
    );
    expect((current?.summary as Record<string, string>).operation).toBe('replace');
  });

  it('is idempotent: running the same merge again commits nothing', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const first = await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    const commits = f.catalog.commitCount;
    const again = await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    expect(first.status).toBe('committed');
    expect(again.status).toBe('already-applied');
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('recovers from a lost commit response by finding its own snapshot', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    f.catalog.afterCommit = async () => {
      throw new IcebergCommitUnknownError('response lost');
    };
    const result = await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    expect(result.status).toBe('already-applied');
    expect((await liveRows(f)).sort()).toEqual([...f.expected].sort());
  });

  it('reports an unknown outcome that did not land instead of guessing', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    f.catalog.beforeCommit = async () => {
      throw new IcebergCommitUnknownError('lost before apply');
    };
    await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
      IcebergCommitUnknownError
    );
  });

  it('skips benignly when an input file was already replaced by another merge', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    // A different plan on the new base that still lists a now-gone file.
    const stale = { ...plan.sets[0], files: plan.sets[0].files.slice(0, 2) };
    const result = await f.compactor.compactSet(stale, plan.baseSnapshotId + '0');
    expect(result).toEqual({ status: 'skipped', reason: 'inputs-changed' });
  });

  it('retries after losing a compare-and-swap to an appended chunk and keeps the new rows', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const writer = new ColdIcebergWriter({
      catalog: f.catalog,
      store: f.store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    let raced = false;
    f.catalog.beforeCommit = async () => {
      if (raced) return;
      raced = true;
      f.catalog.beforeCommit = undefined;
      await writer.appendChunk({
        batchId: 'cold_late',
        fence: 'fence-1',
        bucket: f.bucket,
        dayStartMs: DAY,
        records: [record({ tenant_key: f.keys[0], event_id: 'late', event_at: DAY + 50 })],
      });
    };
    const result = await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    expect(result.status).toBe('committed');
    const rows = (await liveRows(f)).sort();
    expect(rows).toEqual([...f.expected, `${f.keys[0]}|late`].sort());
  });

  it('gives up with a conflict error when every attempt loses the race', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    f.catalog.beforeCommit = async () => {
      throw new IcebergCatalogConflictError('CAS');
    };
    await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
      IcebergCatalogConflictError
    );
  });

  it('refuses to commit when the rewrite does not account for the planned rows', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const wrong = { ...plan.sets[0], totalRecords: plan.sets[0].totalRecords + 1 };
    const commits = f.catalog.commitCount;
    await expect(f.compactor.compactSet(wrong, plan.baseSnapshotId)).rejects.toThrow(
      'row count mismatch'
    );
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('stops writing mid-merge when the lease is lost after the first object', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const put = f.store.putImmutable.bind(f.store);
    let writes = 0;
    f.store.putImmutable = async (path, bytes, identity) => {
      await put(path, bytes, identity);
      if (++writes === 1) f.loseLease();
    };
    const commits = f.catalog.commitCount;
    await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
      'lease lost'
    );
    expect(writes).toBe(1);
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('finds its own snapshot after later appends made it an ancestor', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    const writer = new ColdIcebergWriter({
      catalog: f.catalog,
      store: f.store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    await writer.appendChunk({
      batchId: 'cold_after',
      fence: 'fence-1',
      bucket: f.bucket,
      dayStartMs: DAY,
      records: [record({ tenant_key: f.keys[0], event_id: 'after', event_at: DAY + 70 })],
    });
    const again = await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    expect(again.status).toBe('already-applied');
  });

  it('refuses a merge that would not reduce the number of files', async () => {
    const f = await seeded(0);
    const writer = new ColdIcebergWriter({
      catalog: f.catalog,
      store: f.store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    for (let i = 0; i < 2; i++)
      await writer.appendChunk({
        batchId: `cold_big_${i}`,
        fence: 'fence-1',
        bucket: f.bucket,
        dayStartMs: DAY,
        records: Array.from({ length: 5001 }, (_, n) =>
          record({ tenant_key: f.keys[0], event_id: `b${i}-${n}`, event_at: DAY + n })
        ),
      });
    const files = await listColdDataFiles({
      metadata: f.catalog.metadata,
      resolver: f.compactor['resolver']('t'),
    });
    expect(files).toHaveLength(2);
    const set = {
      bucket: f.bucket,
      dayStartMs: DAY,
      files,
      totalBytes: files.reduce((a, b) => a + b.sizeBytes, 0),
      totalRecords: 10_002,
    };
    const commits = f.catalog.commitCount;
    await expect(
      f.compactor.compactSet(set, String(f.catalog.metadata['current-snapshot-id']))
    ).rejects.toThrow('row count mismatch');
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('plans within a lowered row limit and runs out of read budget while planning, not later', async () => {
    const lowered = await seeded(0);
    const writer = new ColdIcebergWriter({
      catalog: lowered.catalog,
      store: lowered.store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    for (let i = 0; i < 8; i++)
      await writer.appendChunk({
        batchId: `cold_row_${i}`,
        fence: 'fence-1',
        bucket: lowered.bucket,
        dayStartMs: DAY,
        records: Array.from({ length: 2500 }, (_, n) =>
          record({ tenant_key: lowered.keys[0], event_id: `r${i}-${n}`, event_at: DAY + n })
        ),
      });
    const compactor = new ColdCompactor({
      catalog: lowered.catalog,
      store: lowered.store,
      fence: { async assertFence() {} },
      tableLocation: LOCATION,
      limits: { maxRows: 10_000 },
    });
    const plan = (await compactor.plan(DAY + 10 * 86_400_000))!;
    expect(plan.sets.length).toBeGreaterThan(1);
    for (const set of plan.sets) expect(set.totalRecords).toBeLessThanOrEqual(10_000);
    for (const set of plan.sets)
      expect((await compactor.compactSet(set, plan.baseSnapshotId)).status).toMatch(
        /committed|skipped/
      );

    // 8 manifests need more than 24 reads to list once the budget is cut to 40 - 16 headroom.
    const tight = new ColdCompactor({
      catalog: lowered.catalog,
      store: lowered.store,
      fence: { async assertFence() {} },
      tableLocation: LOCATION,
      limits: { maxObjects: 17 },
    });
    await expect(tight.plan(DAY + 10 * 86_400_000)).rejects.toThrow();
  });

  it('merges a table with many manifests, one whole-object read per object', async () => {
    const f = await seeded(70); // 70 manifests: more than the hot reader's object budget allows
    const reads = new Map<string, number>();
    const read = f.store.read.bind(f.store);
    f.store.read = async (path, max) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return read(path, max);
    };
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const first = plan.sets[0];
    expect((await f.compactor.compactSet(first, plan.baseSnapshotId)).status).toBe('committed');
    // Planning reads every manifest once; the merge lists them once and stages them once.
    for (const [path, count] of reads)
      expect(path.endsWith('.parquet') ? count <= 1 : count <= 3).toBe(true);
    expect((await liveRows(f)).sort()).toEqual([...f.expected].sort());
  });

  it('folds a long manifest list with a dedicated rewrite, idempotently and without touching data', async () => {
    const f = await seeded(40);
    const resolver = {
      reader: async (path: string) => {
        const bytes = await f.store.read(path, 1 << 30);
        return {
          byteLength: bytes.byteLength,
          slice: (a: number, b?: number) =>
            bytes.buffer.slice(bytes.byteOffset + a, bytes.byteOffset + (b ?? bytes.byteLength)),
        };
      },
    } as never;
    const count = async () =>
      (await icebergManifestList({ metadata: f.catalog.metadata, resolver })).manifests.length;
    const due = await f.compactor.manifestRewriteDue();
    expect(due).toMatchObject({ due: true, manifests: 40 });
    const touched: string[] = [];
    const read = f.store.read.bind(f.store);
    f.store.read = async (path, max) => {
      touched.push(path);
      return read(path, max);
    };
    const put = f.store.putImmutable.bind(f.store);
    f.store.putImmutable = async (...args: Parameters<typeof put>) => {
      touched.push(String(args[0]));
      return put(...args);
    };
    const result = await f.compactor.rewriteManifests(due.baseSnapshotId!);
    f.store.read = read;
    f.store.putImmutable = put;
    expect(result.status).toBe('committed');
    expect(await count()).toBeLessThan(5);
    // Data files were neither read nor written.
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.some((path) => path.endsWith('.parquet'))).toBe(false);
    expect((await liveRows(f)).sort()).toEqual([...f.expected].sort());
    const commits = f.catalog.commitCount;
    // The same rewrite again changes nothing (it is recognised in the snapshot history).
    expect(await f.compactor.rewriteManifests(due.baseSnapshotId!)).toMatchObject({
      status: 'already-applied',
    });
    expect(f.catalog.commitCount).toBe(commits);
    expect((await f.compactor.manifestRewriteDue()).due).toBe(false);
  });

  it('refuses to confirm a commit on a table whose identity changed after the commit', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const load = f.catalog.loadTable.bind(f.catalog);
    let loads = 0;
    f.catalog.loadTable = async () => {
      const table = await load();
      // The first load starts the run; every later one is a "restored copy" with a new UUID.
      return ++loads === 1
        ? table
        : {
            ...table,
            metadata: { ...table.metadata, 'table-uuid': 'aa2d8f7a-861e-4b6e-9df1-48faea8ae806' },
          };
    };
    await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
      'identity changed'
    );
  });

  it('does not rewrite manifests for a base snapshot that is no longer current', async () => {
    const f = await seeded(40);
    const due = await f.compactor.manifestRewriteDue();
    await f.compactor.rewriteManifests(due.baseSnapshotId!);
    const stale = String(Number(due.baseSnapshotId) - 1);
    expect(await f.compactor.rewriteManifests(stale)).toMatchObject({
      status: 'skipped',
      reason: 'base-changed',
    });
  });

  it('merges part of a multi-file manifest and keeps the files it did not touch', async () => {
    const f = await seeded(0);
    const writer = new ColdIcebergWriter({
      catalog: f.catalog,
      store: f.store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    const sizes = [6000, 6000, 6000, 100];
    for (const [i, count] of sizes.entries())
      await writer.appendChunk({
        batchId: `cold_part_${i}`,
        fence: 'fence-1',
        bucket: f.bucket,
        dayStartMs: DAY,
        records: Array.from({ length: count }, (_, n) =>
          record({ tenant_key: f.keys[0], event_id: `p${i}-${n}`, event_at: DAY + n })
        ),
      });
    const list = () =>
      listColdDataFiles({
        metadata: f.catalog.metadata,
        resolver: f.compactor['resolver']('t'),
      });
    const originals = await list();
    // 18,000 rows become two output files that share ONE manifest.
    const first = {
      bucket: f.bucket,
      dayStartMs: DAY,
      files: originals.slice(0, 3),
      totalBytes: 0,
      totalRecords: 18_000,
    };
    expect(
      (await f.compactor.compactSet(first, String(f.catalog.metadata['current-snapshot-id'])))
        .status
    ).toBe('committed');
    const now = await list();
    expect(now.map((x) => x.recordCount).sort((a, b) => a - b)).toEqual([100, 8000, 10_000]);
    // Merge only ONE of the two outputs of that shared manifest with the small leftover.
    const picked = [
      now.find((x) => x.recordCount === 8000)!,
      now.find((x) => x.recordCount === 100)!,
    ];
    const second = {
      bucket: f.bucket,
      dayStartMs: DAY,
      files: picked,
      totalBytes: 0,
      totalRecords: 8100,
    };
    expect(
      (await f.compactor.compactSet(second, String(f.catalog.metadata['current-snapshot-id'])))
        .status
    ).toBe('committed');
    const after = await list();
    expect(after.map((x) => x.recordCount).sort((a, b) => a - b)).toEqual([8100, 10_000]);
  });

  it('stops when the merge exceeds its wall-clock budget and commits nothing', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    let skew = 0;
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    const read = f.store.read.bind(f.store);
    f.store.read = async (path, max) => {
      skew = 60_000;
      return read(path, max);
    };
    const commits = f.catalog.commitCount;
    try {
      await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
        'deadline'
      );
    } finally {
      spy.mockRestore();
    }
    expect(f.catalog.commitCount).toBe(commits);
  });

  it('reserves read bytes before reading, using the object size when the store reports it', async () => {
    const f = await seeded(4);
    let reads = 0;
    const read = f.store.read.bind(f.store);
    f.store.read = async (path, max) => {
      reads++;
      return read(path, max);
    };
    (f.store as { size?: (path: string) => Promise<number> }).size = async () => 20 * 1024 * 1024;
    await expect(f.compactor.plan(DAY + 10 * 86_400_000)).rejects.toThrow('read budget');
    // The manifest list (1 read) settles first; of the manifests that upstream starts at once,
    // only the first 8 MiB reservation fits and the rest are refused before their reads start.
    // Without the reservation all four manifests would be read as well (5 reads).
    expect(reads).toBeLessThanOrEqual(2);
  });

  it('refuses a PUT that would start after the shared deadline, even if the lease check was slow', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    let skew = 0;
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    let checks = 0;
    const compactor = new ColdCompactor({
      catalog: f.catalog,
      store: f.store,
      fence: {
        async assertFence() {
          // 1: before staging, 2: inside the first PUT guard -> the lease check "takes" 60 s.
          if (++checks === 2) skew = 60_000;
        },
      },
      tableLocation: LOCATION,
    });
    const put = f.store.putImmutable.bind(f.store);
    let puts = 0;
    f.store.putImmutable = async (path, bytes, id) => {
      puts++;
      return put(path, bytes, id);
    };
    try {
      await expect(compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
        'deadline'
      );
    } finally {
      spy.mockRestore();
    }
    expect(puts).toBe(0);
  });

  it('does not start a read after the deadline passed while the size lookup was waiting', async () => {
    const f = await seeded(4);
    let skew = 0;
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    let reads = 0;
    const read = f.store.read.bind(f.store);
    f.store.read = async (path, max) => {
      reads++;
      return read(path, max);
    };
    (f.store as { size?: (path: string) => Promise<number> }).size = async () => {
      skew = 60_000; // the lookup "takes" a minute
      return 1024;
    };
    try {
      await expect(f.compactor.plan(DAY + 10 * 86_400_000)).rejects.toThrow('deadline');
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBe(0);
  });

  it('claims an object slot before any size lookup, so a long manifest list starts few HEADs', async () => {
    const f = await seeded(4);
    let lookups = 0;
    (f.store as { size?: (path: string) => Promise<number> }).size = async () => {
      lookups++;
      return 1024;
    };
    const tight = new ColdCompactor({
      catalog: f.catalog,
      store: f.store,
      fence: { async assertFence() {} },
      tableLocation: LOCATION,
      // The plan budget is this minus a fixed headroom, floored at one object.
      limits: { maxObjects: 17 },
    });
    await expect(tight.plan(DAY + 10 * 86_400_000)).rejects.toThrow('object budget');
    // Only the manifest list got a slot; the four manifests were refused without a HEAD each.
    expect(lookups).toBe(1);
  });

  it('applies its own row budget to a plan made with larger limits', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    const small = new ColdCompactor({
      catalog: f.catalog,
      store: f.store,
      fence: { async assertFence() {} },
      tableLocation: LOCATION,
      limits: { maxRows: 40_000 },
    });
    // Same limits pass; shrink the budget below the set's rows via a tighter compactor.
    const rows = plan.sets[0].files.reduce((a, x) => a + x.recordCount, 0);
    const tight = Object.create(small) as typeof small;
    (tight as unknown as { limits: { maxRows: number } }).limits = {
      ...(small as unknown as { limits: object }).limits,
      maxRows: rows - 1,
    };
    await expect(tight.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow('row budget');
  });

  it('stops before writing when the lease is lost', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    f.loseLease();
    const objects = f.store.objects.size;
    await expect(f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId)).rejects.toThrow(
      'lease lost'
    );
    expect(f.store.objects.size).toBe(objects);
  });

  it('refuses a plan for a table that is not the cold shape', async () => {
    const compactor = new ColdCompactor({
      catalog: new MemoryCatalog(),
      store: new MemoryStore(),
      fence: { async assertFence() {} },
      tableLocation: LOCATION,
    });
    await expect(compactor.plan(DAY)).rejects.toThrow();
  });

  it('refuses a batch ID that was used with a different digest', async () => {
    const f = await seeded(4);
    const plan = (await f.compactor.plan(DAY + 10 * 86_400_000))!;
    await f.compactor.compactSet(plan.sets[0], plan.baseSnapshotId);
    const snapshots = f.catalog.metadata.snapshots ?? [];
    const stamped = snapshots.find((s) =>
      (s.summary as Record<string, string>)['authrim.batch-id']?.startsWith('cold_rm_')
    );
    const id = (stamped!.summary as Record<string, string>)['authrim.batch-id'];
    expect(() => findAppliedCompaction(f.catalog.metadata, id, 'f'.repeat(64))).toThrow(
      IcebergBatchCollisionError
    );
  });
});
