import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeReadResolver } from '../read-buffer.js';
import {
  collectNewestFirstFiles,
  fileUpperBound,
  NewestFirstPlan,
  NewestFirstRows,
  type NewestFirstFile,
} from '../newest-first.js';
import {
  readSnapshotNewestFirst,
  readSnapshotPage,
  readSnapshotRecords,
  type SnapshotScanCursor,
} from '../reader.js';
import type { LogArchiveRecord } from '../schema.js';
import { ScheduledIcebergWriter } from '../writer.js';
import { IcebergBudgetError } from '../types.js';
import {
  fileSummaryKey,
  withinMs,
  type FileSummary,
  type FileSummaryStore,
} from '../file-summary.js';
import {
  LOCATION,
  pipelineMetadata,
  MemoryCatalog,
  MemoryJournal,
  MemoryStore,
  record,
} from './fixtures.js';

const DAY = 86_400_000;
const SKEW = 600_000;
const file = (over: Partial<NewestFirstFile>): NewestFirstFile => ({
  manifest: 0,
  entry: 0,
  path: 'f',
  fileSize: 1,
  recordCount: 1,
  partitionDay: null,
  committedAtMs: null,
  upperBoundMs: 0,
  ...over,
});
const row = (id: string, at: number) => record({ event_id: id, event_at: at });

describe('fileUpperBound', () => {
  it('takes the smaller of ingest-day end and commit time, plus skew', () => {
    expect(fileUpperBound({ partitionDay: 10, committedAtMs: 10 * DAY + 5 }, SKEW)).toBe(
      10 * DAY + 5 + SKEW
    );
    expect(fileUpperBound({ partitionDay: 10, committedAtMs: 20 * DAY }, SKEW)).toBe(
      11 * DAY + SKEW
    );
  });
  it('uses whichever bound is known and is unbounded with none', () => {
    expect(fileUpperBound({ partitionDay: 3, committedAtMs: null }, 0)).toBe(4 * DAY);
    expect(fileUpperBound({ partitionDay: null, committedAtMs: 7 }, 0)).toBe(7);
    expect(fileUpperBound({ partitionDay: null, committedAtMs: null }, 0)).toBe(Infinity);
  });
  it('rejects an invalid skew', () => {
    expect(() => fileUpperBound({ partitionDay: 1, committedAtMs: 1 }, -1)).toThrow();
  });
});

describe('NewestFirstPlan', () => {
  const files = [30, 20, 10].map((u, i) => file({ entry: i, upperBoundMs: u }));
  it('rejects unordered input', () => {
    expect(() => new NewestFirstPlan([files[2], files[0]])).toThrow('not ordered');
  });
  it('keeps a file unread (frontier) until it is marked read, even out of order', () => {
    const plan = new NewestFirstPlan(files);
    expect(plan.frontier).toBe(30);
    const taken = plan.take(2);
    expect(taken.map((t) => t.index)).toEqual([0, 1]);
    plan.markRead(1);
    expect(plan.frontier).toBe(30);
    plan.markRead(0);
    expect(plan.frontier).toBe(10);
    plan.take(5);
    plan.markRead(2);
    expect(plan.frontier).toBe(-Infinity);
    expect(plan.exhausted).toBe(true);
  });
  it('refuses to mark a file that was never handed out or twice', () => {
    const plan = new NewestFirstPlan(files);
    expect(() => plan.markRead(0)).toThrow();
    plan.take(1);
    plan.markRead(0);
    expect(() => plan.markRead(0)).toThrow();
  });
});

describe('NewestFirstRows', () => {
  it('shows only rows above the frontier and needs more while a page is not settled', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 100), row('b', 90), row('c', 50)]);
    expect(rows.page(2, 60)).toEqual({ state: 'need_more' });
    expect(rows.page(1, 60)).toMatchObject({ state: 'ready', hasMore: true });
  });
  it('treats a tie with the frontier as unsettled', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 100), row('b', 80)]);
    expect(rows.page(1, 80)).toEqual({ state: 'need_more' });
    expect(rows.page(1, 79)).toMatchObject({ state: 'ready', hasMore: true });
  });
  it('is exact once nothing is unread, with hasMore only when rows remain', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 3), row('b', 2)]);
    expect(rows.page(2, -Infinity)).toMatchObject({ hasMore: false });
    expect(rows.page(1, -Infinity)).toMatchObject({ hasMore: true });
  });
  it('orders ties by event id descending and de-duplicates redelivered events', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 5), row('b', 5)]);
    rows.add([row('b', 5)]);
    const page = rows.page(5, -Infinity);
    expect(page.state === 'ready' && page.rows.map((r) => r.event_id)).toEqual(['b', 'a']);
  });
  it('refuses rows of a second dataset instead of mis-ordering them', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 5)]);
    expect(() => rows.add([{ ...row('a', 5), source_dataset: 'core.audit_log' }])).toThrow(
      'more than one dataset'
    );
  });
  it('throws on the same event with different content', () => {
    const rows = new NewestFirstRows();
    rows.add([row('a', 5)]);
    expect(() => rows.add([{ ...row('a', 5), action: 'other' }])).toThrow('collision');
  });
  it('skips rows at or after the previous page position and bounds retained rows', () => {
    const rows = new NewestFirstRows({ at: 5, id: 'b' }, 3);
    rows.add([row('c', 9), row('b', 5), row('a', 5), row('z', 1), row('y', 0)]);
    const page = rows.page(5, -Infinity);
    expect(page.state === 'ready' && page.rows.map((r) => r.event_id)).toEqual(['a', 'z', 'y']);
    expect(() => rows.add([row('x', -1)])).toThrow(IcebergBudgetError);
  });
});

/** A file is read once its pages stop pointing at its own manifest entry. */
async function readWholeFile(
  scope: Omit<Parameters<typeof readSnapshotPage>[0], 'snapshotId' | 'startPosition' | 'cursor'>,
  snapshotId: string,
  file: NewestFirstFile
) {
  const out: LogArchiveRecord[] = [];
  let cursor: SnapshotScanCursor | undefined;
  let startPosition: { manifest: number; entry: number; row: number } | undefined = {
    manifest: file.manifest,
    entry: file.entry,
    row: 0,
  };
  for (;;) {
    const page = await readSnapshotPage({ ...scope, snapshotId, cursor, startPosition });
    startPosition = undefined;
    out.push(...page.records);
    const next = page.nextCursor?.position;
    if (page.complete || !next || next.manifest !== file.manifest || next.entry !== file.entry)
      return out;
    cursor = page.nextCursor;
  }
}

describe('collectNewestFirstFiles on a Pipeline table', () => {
  afterEach(() => vi.useRealTimers());
  async function build(extra: (id: string) => Record<string, string | null> = () => ({})) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const catalog = new MemoryCatalog();
    catalog.metadata = pipelineMetadata(true);
    const store = new MemoryStore();
    const writer = new ScheduledIcebergWriter({
      catalog,
      store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    const base = 1_793_000_000_000;
    // Rows of each batch: [id, event_at, ingested_at, commit]. 'late' arrives after newer rows.
    const batches: [string, number, number, number][] = [
      ['old', base - 5 * DAY, base - 5 * DAY, base - 5 * DAY],
      ['mid', base, base, base + 1000],
      ['late', base + 100, base + 5000, base + 6000],
      ['new', base + 2000, base + 3000, base + 8000],
    ];
    for (const [id, at, ingested, commit] of batches) {
      vi.setSystemTime(commit);
      await writer.appendBatch({
        batchId: id,
        fence: 'fence-1',
        records: [record({ event_id: id, event_at: at, ingested_at: ingested, ...extra(id) })],
      });
    }
    const table = await catalog.loadTable();
    const resolver = () =>
      safeReadResolver({
        store,
        maxFiles: 128,
        maxBytes: 32 << 20,
        maxFileBytes: 8 << 20,
        maxRows: 10_000,
        deadline: Date.now() + 60_000,
        filters: new Map(),
      });
    return { table, store, resolver, base };
  }
  const snapshotOf = (t: { metadata: { 'current-snapshot-id'?: unknown } }) =>
    String(t.metadata['current-snapshot-id']);

  it('lists data files newest ceiling first and prunes files that end before the window', async () => {
    const { table, resolver, base } = await build();
    const all = await collectNewestFirstFiles({
      metadata: table.metadata,
      snapshotId: snapshotOf(table),
      resolver: resolver(),
      skewMs: SKEW,
      maxFiles: 100,
    });
    expect(all).toHaveLength(4);
    expect(all.map((f) => f.upperBoundMs)).toEqual(
      [...all.map((f) => f.upperBoundMs)].sort((a, b) => b - a)
    );
    expect(all[0].committedAtMs).toBe(base + 8000);
    const windowed = await collectNewestFirstFiles({
      metadata: table.metadata,
      snapshotId: snapshotOf(table),
      resolver: resolver(),
      skewMs: SKEW,
      eventAtFrom: base - DAY,
      maxFiles: 100,
    });
    expect(windowed).toHaveLength(3);
  });

  it('refuses instead of truncating when too many files remain', async () => {
    const { table, resolver } = await build();
    await expect(
      collectNewestFirstFiles({
        metadata: table.metadata,
        snapshotId: snapshotOf(table),
        resolver: resolver(),
        skewMs: SKEW,
        maxFiles: 2,
      })
    ).rejects.toThrow('file budget');
  });

  it('newest-first paging over the located files equals the full scan, reading fewer files', async () => {
    const { table, store, resolver } = await build();
    const scope = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: 1_793_000_100_000,
    };
    const full = await readSnapshotRecords(scope);
    const expected = [...full.records]
      .sort((a, b) => b.event_at - a.event_at || (a.event_id < b.event_id ? 1 : -1))
      .map((r) => r.event_id);
    for (const limit of [1, 2, 3, 10]) {
      const plan = new NewestFirstPlan(
        await collectNewestFirstFiles({
          metadata: table.metadata,
          snapshotId: snapshotOf(table),
          resolver: resolver(),
          skewMs: SKEW,
          maxFiles: 100,
        })
      );
      const rows = new NewestFirstRows();
      let opened = 0;
      for (;;) {
        const page = rows.page(limit, plan.frontier);
        if (page.state === 'ready') {
          expect(page.rows.map((r) => r.event_id)).toEqual(expected.slice(0, limit));
          expect(page.hasMore).toBe(expected.length > limit);
          break;
        }
        const [next] = plan.take(1);
        if (!next) throw new Error('planner exhausted without a page');
        rows.add(await readWholeFile(scope, snapshotOf(table), next.file));
        plan.markRead(next.index);
        opened++;
      }
      if (limit === 1) expect(opened).toBeLessThan(4);
    }
  });
  it('readSnapshotNewestFirst pages through the snapshot like the full scan and stops early', async () => {
    const { table, store } = await build();
    const scope = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDataset: 'core.event_log',
      nowMs: 1_793_000_100_000,
      skewMs: SKEW,
      concurrency: 1,
    };
    const full = await readSnapshotRecords({ ...scope, sourceDatasets: ['core.event_log'] });
    const expected = [...full.records]
      .sort((a, b) => b.event_at - a.event_at || (a.event_id < b.event_id ? 1 : -1))
      .map((r) => r.event_id);
    for (const limit of [1, 2, 3, 10]) {
      const seen: string[] = [];
      let after: { at: number; id: string } | undefined;
      let snapshotId: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await readSnapshotNewestFirst({ ...scope, limit, after, snapshotId });
        snapshotId = page.snapshotId ?? undefined;
        seen.push(...page.records.map((r) => r.event_id));
        if (limit === 1 && !after) expect(page.filesRead).toBeLessThan(page.filesTotal);
        if (!page.hasMore) break;
        const last = page.records[page.records.length - 1];
        after = { at: last.event_at, id: last.event_id };
      }
      expect(seen).toEqual(expected);
    }
  });
  describe('file summaries', () => {
    const memoryStore = (seed?: (key: string) => FileSummary | undefined) => {
      const map = new Map<string, FileSummary>();
      const calls = { get: 0, put: 0 };
      const store: FileSummaryStore = {
        async get(keys) {
          calls.get++;
          const out = new Map<string, FileSummary>();
          for (const key of keys) {
            const value = map.get(key) ?? seed?.(key);
            if (value) out.set(key, value);
          }
          return out;
        },
        async put(entries) {
          calls.put++;
          for (const [key, value] of entries) map.set(key, value);
        },
      };
      return { store, map, calls };
    };
    async function pageAll(
      f: Awaited<ReturnType<typeof build>>,
      summaries: FileSummaryStore | undefined,
      limit = 1
    ) {
      const scope = {
        table: f.table,
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDataset: 'core.event_log',
        nowMs: 1_793_000_100_000,
        skewMs: SKEW,
        concurrency: 1,
        ...(summaries ? { fileSummaries: summaries } : {}),
      };
      const seen: string[] = [];
      let skipped = 0;
      let after: { at: number; id: string } | undefined;
      let snapshotId: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await readSnapshotNewestFirst({ ...scope, limit, after, snapshotId });
        snapshotId = page.snapshotId ?? undefined;
        skipped += page.filesSkipped;
        seen.push(...page.records.map((r) => r.event_id));
        if (!page.hasMore) break;
        const last = page.records[page.records.length - 1];
        after = { at: last.event_at, id: last.event_id };
      }
      return { seen, skipped };
    }

    it('returns the same rows with, without and with a poisoned-empty cache; skips files newer than the cursor', async () => {
      const f = await build();
      const plain = await pageAll(f, undefined);
      const cache = memoryStore();
      const cached = await pageAll(f, cache.store);
      expect(cached.seen).toEqual(plain.seen);
      expect(cached.skipped).toBeGreaterThan(0);
      expect(cache.map.size).toBeGreaterThan(0);
      // A second walk is served from the cache and must not write again.
      const putsBefore = cache.calls.put;
      const again = await pageAll(f, cache.store);
      expect(again.seen).toEqual(plain.seen);
      expect(cache.calls.put).toBe(putsBefore);
    });

    it('does not use a summary on the first page (no cursor)', async () => {
      const f = await build();
      const cache = memoryStore();
      await readSnapshotNewestFirst({
        table: f.table,
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDataset: 'core.event_log',
        nowMs: 1_793_000_100_000,
        skewMs: SKEW,
        limit: 1,
        fileSummaries: cache.store,
      });
      expect(cache.calls.get).toBe(0);
      expect(cache.calls.put).toBe(0);
    });

    it('never skips on a summary that does not prove it (min <= after, ties, lower than real)', async () => {
      const f = await build();
      const plain = await pageAll(f, undefined);
      // Every file claims its rows start at 0: nothing may be skipped, rows are unchanged.
      const low = memoryStore(() => ({ minEventAt: 0, rows: 1 }));
      const lowRun = await pageAll(f, low.store);
      expect(lowRun.seen).toEqual(plain.seen);
      expect(lowRun.skipped).toBe(0);
    });

    it('ignores malformed or failing stores and still returns every row', async () => {
      const f = await build();
      const plain = await pageAll(f, undefined);
      const garbage = memoryStore(() => ({ minEventAt: 'x', rows: -1 }) as unknown as FileSummary);
      expect((await pageAll(f, garbage.store)).seen).toEqual(plain.seen);
      const broken: FileSummaryStore = {
        async get() {
          throw new Error('kv down');
        },
        async put() {
          throw new Error('kv down');
        },
      };
      expect((await pageAll(f, broken)).seen).toEqual(plain.seen);
    });

    it('spends at most one small allowance on a cache that hangs, however many files it meets', async () => {
      const f = await build();
      vi.useRealTimers(); // the clock must run for the allowance and the read deadline
      const plain = await pageAll(f, undefined);
      const hang = () => new Promise<never>(() => {});
      const calls = { get: 0 };
      const hanging: FileSummaryStore = {
        get: () => {
          calls.get++;
          return hang();
        },
        put: hang,
      };
      const started = Date.now();
      const run = await pageAll(f, hanging, 1);
      expect(run.seen).toEqual(plain.seen);
      // One lookup timed out, then the optimisation stayed off for that page.
      expect(Date.now() - started).toBeLessThan(3000 * 4 + 2000);
      expect(calls.get).toBeLessThanOrEqual(4);
    }, 20_000);

    it('does not charge the time spent waiting on the cache to the read deadline', async () => {
      const f = await build();
      vi.useRealTimers();
      const hanging: FileSummaryStore = {
        get: () => new Promise<never>(() => {}),
        put: () => new Promise<never>(() => {}),
      };
      const scope = {
        table: f.table,
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDataset: 'core.event_log',
        nowMs: 1_793_000_100_000,
        skewMs: SKEW,
        concurrency: 1,
        limits: { deadlineMs: 1500 },
        fileSummaries: hanging,
      };
      const first = await readSnapshotNewestFirst({ ...scope, fileSummaries: undefined, limit: 1 });
      const last = first.records[0];
      const page = await readSnapshotNewestFirst({
        ...scope,
        limit: 1,
        after: { at: last.event_at, id: last.event_id },
        snapshotId: first.snapshotId ?? undefined,
      });
      expect(page.records).toHaveLength(1);
    }, 20_000);

    it('lets a resolver deadline be pushed back, ignoring invalid amounts', async () => {
      const f = await build();
      vi.useRealTimers();
      const { safeReadResolver: make } = await import('../read-buffer.js');
      const resolver = make({
        store: f.store,
        maxFiles: 1,
        maxBytes: 1 << 20,
        maxFileBytes: 1 << 20,
        maxRows: 10,
        deadline: Date.now() + 100,
        filters: new Map(),
      });
      resolver.extendDeadline(3000);
      resolver.extendDeadline(-5);
      resolver.extendDeadline(Number.NaN);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(() => resolver.check()).not.toThrow();
    });

    it('does not wait on a cache that hangs and treats its failures as absent', async () => {
      await expect(withinMs(20, new Promise(() => {}))).resolves.toBeUndefined();
      await expect(withinMs(20, Promise.reject(new Error('x')))).resolves.toBeUndefined();
      await expect(withinMs(20, Promise.resolve(7))).resolves.toBe(7);
    });

    it('keys a summary by the immutable file identity, tenant and dataset (not the snapshot)', () => {
      const k = (path: string, size = 1, count = 1, tenant = 't', dataset = 'd') =>
        fileSummaryKey({ path, fileSize: size, recordCount: count }, tenant, dataset);
      expect(
        new Set([
          k('a'),
          k('b'),
          k('a', 2),
          k('a', 1, 2),
          k('a', 1, 1, 'u'),
          k('a', 1, 1, 't', 'e'),
        ]).size
      ).toBe(6);
    });
  });

  it('readSnapshotNewestFirst with equality filters returns the filtered rows in the same order', async () => {
    const { table, store } = await build((id) => ({
      subject_id: ['old', 'late'].includes(id) ? 'a' : 'b',
      action: id === 'late' ? 'revoke' : 'signin',
    }));
    const scope = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDataset: 'core.event_log',
      nowMs: 1_793_000_100_000,
      skewMs: SKEW,
      concurrency: 1,
    };
    const collect = async (equals: Record<string, string[]> | undefined, limit: number) => {
      const seen: string[] = [];
      let after: { at: number; id: string } | undefined;
      let snapshotId: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await readSnapshotNewestFirst({
          ...scope,
          ...(equals ? { equals } : {}),
          limit,
          after,
          snapshotId,
        });
        snapshotId = page.snapshotId ?? undefined;
        seen.push(...page.records.map((r) => r.event_id));
        if (!page.hasMore) break;
        const last = page.records[page.records.length - 1];
        after = { at: last.event_at, id: last.event_id };
      }
      return seen;
    };
    for (const limit of [1, 2, 10]) {
      expect(await collect({ subject_id: ['a'] }, limit)).toEqual(['late', 'old']);
      expect(await collect({ subject_id: ['b'], action: ['signin'] }, limit)).toEqual([
        'new',
        'mid',
      ]);
      expect(await collect({ subject_id: ['a'], action: ['signin'] }, limit)).toEqual(['old']);
      expect(await collect({ action: ['none'] }, limit)).toEqual([]);
      expect(await collect(undefined, limit)).toEqual(['new', 'late', 'mid', 'old']);
    }
  });
  it('readSnapshotNewestFirst refuses to run out of file budget with a short page', async () => {
    const { table, store } = await build();
    await expect(
      readSnapshotNewestFirst({
        table,
        store,
        tenantKey: 'tenant-test',
        sourceDataset: 'core.event_log',
        nowMs: 1_793_000_100_000,
        skewMs: SKEW,
        limit: 10,
        limits: { maxFiles: 2 },
      })
    ).rejects.toBeInstanceOf(IcebergBudgetError);
  });
  it('readSnapshotNewestFirst skips filtered-out files without re-reading later ones, and bounds rows across files', async () => {
    const { table, store, base } = await build();
    const scope = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDataset: 'core.event_log',
      nowMs: 1_793_000_100_000,
      skewMs: SKEW,
      limit: 10,
    };
    const filtered = await readSnapshotNewestFirst({
      ...scope,
      dataManifestsAddedFrom: base + 4000,
    });
    expect(filtered.records.map((r) => r.event_id)).toEqual(['new', 'late']);
    await expect(readSnapshotNewestFirst({ ...scope, limits: { maxRows: 2 } })).rejects.toThrow(
      'row budget'
    );
  });
  it('reads every page of a file before treating it as read (newest row on a later page)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const catalog = new MemoryCatalog();
    catalog.metadata = pipelineMetadata(true);
    const store = new MemoryStore();
    const writer = new ScheduledIcebergWriter({
      catalog,
      store,
      journal: new MemoryJournal(),
      storageGeneration: 'new-generation',
      tableLocation: LOCATION,
    });
    const base = 1_793_000_000_000;
    vi.setSystemTime(base + 10_000);
    await writer.appendBatch({
      batchId: 'big',
      fence: 'fence-1',
      records: Array.from({ length: 130 }, (_, i) =>
        record({
          event_id: `r-${String(i).padStart(3, '0')}`,
          event_at: base + i,
          ingested_at: base,
        })
      ),
    });
    const table = await catalog.loadTable();
    const scope = {
      table,
      store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: base + 100_000,
    };
    const [only] = await collectNewestFirstFiles({
      metadata: table.metadata,
      snapshotId: String(table.metadata['current-snapshot-id']),
      resolver: safeReadResolver({
        store,
        maxFiles: 128,
        maxBytes: 32 << 20,
        maxFileBytes: 8 << 20,
        maxRows: 10_000,
        deadline: Date.now() + 60_000,
        filters: new Map(),
      }),
      skewMs: SKEW,
      maxFiles: 10,
    });
    const first = await readSnapshotPage({
      ...scope,
      snapshotId: String(table.metadata['current-snapshot-id']),
      startPosition: { manifest: only.manifest, entry: only.entry, row: 0 },
    });
    // The first page alone is not the whole file, so it must not be treated as read.
    expect(first.records.length).toBeLessThan(130);
    const all = await readWholeFile(scope, String(table.metadata['current-snapshot-id']), only);
    expect(all).toHaveLength(130);
  });
});
