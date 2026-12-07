import { afterEach, describe, expect, it, vi } from 'vitest';
import { DictionaryBudgetExhausted, dictionaryExcludesFile } from '../dictionary-skip.js';
import { inspectLogArchiveTable } from '../physical-schema.js';

const dictionaryFault = vi.hoisted(() => ({
  fail: false,
  hang: false,
  lateFail: false,
  calls: 0,
}));
vi.mock('../dictionary-skip.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dictionary-skip.js')>();
  return {
    ...actual,
    dictionaryExcludesFile: (options: Parameters<typeof actual.dictionaryExcludesFile>[0]) => {
      dictionaryFault.calls++;
      if (dictionaryFault.hang) return new Promise<boolean>(() => undefined);
      if (dictionaryFault.lateFail)
        return new Promise<boolean>((_, reject) =>
          setTimeout(() => reject(new Error('late failure')), 2100)
        );
      return dictionaryFault.fail
        ? Promise.reject(new Error('dictionary read failed'))
        : actual.dictionaryExcludesFile(options);
    },
  };
});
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
  async function build(
    extra: (id: string) => Record<string, string | null> = () => ({}),
    rowsPerBatch = 1
  ) {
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
        records: Array.from({ length: rowsPerBatch }, (_, k) =>
          record({
            event_id: k === 0 ? id : `${id}.${k}`,
            event_at: at,
            ingested_at: ingested,
            ...extra(id),
          })
        ),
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
      let hits = 0;
      let after: { at: number; id: string } | undefined;
      let snapshotId: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await readSnapshotNewestFirst({ ...scope, limit, after, snapshotId });
        snapshotId = page.snapshotId ?? undefined;
        skipped += page.filesSkipped;
        hits += page.meter.summaryCacheHits;
        seen.push(...page.records.map((r) => r.event_id));
        if (!page.hasMore) break;
        const last = page.records[page.records.length - 1];
        after = { at: last.event_at, id: last.event_id };
      }
      return { seen, skipped, hits };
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
      // The meter counts the summaries it used, and none when there was no cache.
      expect(again.hits).toBeGreaterThan(0);
      expect(plain.hits).toBe(0);
    });

    it('charges the summary lane for real time, not once per file of a parallel batch', async () => {
      const f = await build();
      vi.useRealTimers();
      const cache = memoryStore();
      await pageAll(f, cache.store);
      const delayed: FileSummaryStore = {
        get: async (keys) => {
          await new Promise((resolve) => setTimeout(resolve, 400));
          return cache.store.get(keys);
        },
        put: (entries) => cache.store.put(entries),
      };
      const scope = {
        table: f.table,
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDataset: 'core.event_log',
        nowMs: 1_793_000_100_000,
        skewMs: SKEW,
        concurrency: 4,
      };
      const first = await readSnapshotNewestFirst({ ...scope, limit: 1 });
      const last = first.records[0];
      const page = await readSnapshotNewestFirst({
        ...scope,
        fileSummaries: delayed,
        limit: 1,
        after: { at: last.event_at, id: last.event_id },
        snapshotId: first.snapshotId ?? undefined,
      });
      expect(page.meter.summaryCacheHits).toBeGreaterThanOrEqual(2);
      // Each batch waits ~400 ms once however many of its files look up in parallel; charging
      // every file separately would be hits x 400 ms.
      const batches = Math.ceil(page.meter.summaryCacheHits / 4);
      expect(page.meter.summaryLaneMs).toBeLessThan(batches * 400 + 300);
      expect(page.meter.summaryLaneMs).toBeGreaterThanOrEqual(400);
    }, 20_000);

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
  describe('dictionary skip', () => {
    const rowsOf = (id: string) => ({
      subject_id: ['old', 'late'].includes(id) ? 'a' : 'b',
      action: id === 'late' ? 'revoke' : 'signin',
    });
    const scopeOf = (f: Awaited<ReturnType<typeof build>>) => ({
      table: f.table,
      // The production store reads ranges; the in-memory one needs the same two methods.
      store: {
        read: f.store.read.bind(f.store),
        putImmutable: f.store.putImmutable.bind(f.store),
        size: async (path: string) => f.store.objects.get(path)?.bytes.byteLength ?? 0,
        readRange: async (path: string, offset: number, length: number) => {
          const bytes = f.store.objects.get(path)?.bytes;
          if (!bytes) throw new Error('missing');
          return bytes.slice(offset, offset + length);
        },
      },
      tenantKey: 'tenant-test',
      sourceDataset: 'core.event_log',
      nowMs: 1_793_000_100_000,
      skewMs: SKEW,
      concurrency: 1,
    });
    async function pages(
      f: Awaited<ReturnType<typeof build>>,
      equals: Record<string, string[]>,
      dictionarySkip: boolean,
      limit = 100
    ) {
      const seen: string[] = [];
      const total = {
        skipped: 0,
        dictionarySkipped: 0,
        fallbacks: 0,
        read: 0,
        dictionaryLaneMs: 0,
        summaryLaneMs: 0,
      };
      let after: { at: number; id: string } | undefined;
      let snapshotId: string | undefined;
      for (let guard = 0; guard < 60; guard++) {
        const page = await readSnapshotNewestFirst({
          ...scopeOf(f),
          equals,
          ...(dictionarySkip ? { dictionarySkip, dictionaryMinFileBytes: 0 } : {}),
          limit,
          after,
          snapshotId,
        });
        snapshotId = page.snapshotId ?? undefined;
        seen.push(...page.records.map((r) => r.event_id));
        total.skipped += page.filesSkipped;
        total.dictionarySkipped += page.filesDictionarySkipped;
        total.fallbacks += page.dictionaryFallbacks;
        total.read += page.filesRead;
        total.dictionaryLaneMs += page.meter.dictionaryLaneMs;
        total.summaryLaneMs += page.meter.summaryLaneMs;
        if (!page.hasMore) break;
        const last = page.records[page.records.length - 1];
        after = { at: last.event_at, id: last.event_id };
      }
      return { seen, ...total };
    }
    it('skips files whose dictionaries lack the value and returns the same rows', async () => {
      const f = await build(rowsOf, 12);
      for (const equals of [
        { action: ['revoke'] },
        { subject_id: ['a'] },
        { subject_id: ['b'], action: ['signin'] },
        { subject_id: ['a'], action: ['signin'] },
        { action: ['revoke', 'signin'] },
      ])
        for (const limit of [7, 100]) {
          const off = await pages(f, equals, false, limit);
          const on = await pages(f, equals, true, limit);
          expect(on.seen).toEqual(off.seen);
          expect(off.dictionarySkipped).toBe(0);
        }
      const revoke = await pages(f, { action: ['revoke'] }, true);
      expect(revoke.seen.every((id) => id.startsWith('late'))).toBe(true);
      expect(revoke.seen).toHaveLength(12);
      // The three files holding only 'signin' are never read.
      expect(revoke.dictionarySkipped).toBe(3);
      expect(revoke.read).toBe(1);
    }, 30_000);
    it('never loses a row whose value is in a dictionary', async () => {
      const f = await build(rowsOf, 12);
      const on = await pages(f, { subject_id: ['a'] }, true);
      expect(on.seen.filter((id) => !/^(late|old)/.test(id))).toEqual([]);
      expect(on.seen).toHaveLength(24);
      expect(on.dictionarySkipped).toBe(2);
    });
    it('skips every file when no dictionary holds the value', async () => {
      const f = await build(rowsOf, 12);
      const on = await pages(f, { action: ['none'] }, true);
      expect(on.seen).toEqual([]);
      expect(on.dictionarySkipped).toBe(4);
      expect(on.read).toBe(0);
    });
    it('reads files that carry no dictionary page exactly as before', async () => {
      // One-row files are written PLAIN: there is nothing to prove, so nothing is skipped.
      const f = await build(rowsOf);
      const off = await pages(f, { action: ['revoke'] }, false);
      const on = await pages(f, { action: ['revoke'] }, true);
      expect(on.seen).toEqual(off.seen);
      expect(on.seen).toEqual(['late']);
      expect(on.dictionarySkipped).toBe(0);
      expect(on.fallbacks).toBe(0);
    });
    it('leaves files at or below the whole-object threshold alone by default', async () => {
      const f = await build(rowsOf, 12);
      const page = await readSnapshotNewestFirst({
        ...scopeOf(f),
        equals: { action: ['none'] },
        dictionarySkip: true,
        limit: 100,
      });
      expect(page.filesDictionarySkipped).toBe(0);
      expect(page.filesRead).toBe(4);
      expect(page.records).toEqual([]);
    });
    it('reports the read cost as plain non-negative integers', async () => {
      const f = await build(rowsOf, 12);
      const base = scopeOf(f);
      const seen = { calls: 0, bytes: 0 };
      const count = (data: Uint8Array) => {
        seen.calls++;
        seen.bytes += data.byteLength;
        return data;
      };
      const page = await readSnapshotNewestFirst({
        ...base,
        store: {
          ...base.store,
          read: async (path: string, maximumBytes: number) =>
            count(await base.store.read(path, maximumBytes)),
          readRange: async (path: string, offset: number, length: number) =>
            count(await base.store.readRange(path, offset, length)),
        },
        equals: { action: ['none'] },
        dictionarySkip: true,
        dictionaryMinFileBytes: 0,
        limit: 100,
      });
      expect(page.filesDictionarySkipped).toBe(4);
      // Every object the store handed out was admitted by one of the counted resolvers
      // (the dictionary checks use their own), so the meter must cover them all.
      expect(seen.calls).toBeGreaterThan(0);
      expect(page.meter.requests).toBeGreaterThanOrEqual(seen.calls);
      expect(page.meter.bytes).toBeGreaterThanOrEqual(seen.bytes);
      for (const value of Object.values(page.meter)) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
      // The metadata reads and the dictionary pages all went through a counted resolver.
      expect(page.meter.requests).toBeGreaterThan(0);
      expect(page.meter.bytes).toBeGreaterThan(0);
      expect(page.meter.summaryCacheHits).toBe(0);
    });
    it('reads on when the dictionary answer is late, and counts it as a fallback', async () => {
      const f = await build(rowsOf, 12);
      dictionaryFault.hang = true;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const run = pages(f, { action: ['revoke'] }, true);
        await vi.advanceTimersByTimeAsync(5000);
        const on = await run;
        expect(on.seen).toHaveLength(12);
        expect(on.dictionarySkipped).toBe(0);
        expect(on.fallbacks).toBeGreaterThan(0);
        // The check hung until its allowance ran out; the summaries were never involved.
        expect(on.dictionaryLaneMs).toBeGreaterThanOrEqual(2000);
        expect(on.summaryLaneMs).toBe(0);
      } finally {
        dictionaryFault.hang = false;
        vi.useRealTimers();
      }
    });
    it('counts a late failure once and decides a cached summary before any dictionary I/O', async () => {
      const f = await build(rowsOf, 12);
      dictionaryFault.lateFail = true;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        const run = pages(f, { action: ['revoke'] }, true);
        await vi.advanceTimersByTimeAsync(6000);
        const on = await run;
        expect(on.seen).toHaveLength(12);
        expect(on.fallbacks).toBe(1);
      } finally {
        dictionaryFault.lateFail = false;
        vi.useRealTimers();
      }
      const calls = dictionaryFault.calls;
      const farFuture = f.base + 10 * DAY;
      const summaries: FileSummaryStore = {
        get: async (keys) => new Map(keys.map((key) => [key, { minEventAt: farFuture, rows: 1 }])),
        put: async () => undefined,
      };
      const page = await readSnapshotNewestFirst({
        ...scopeOf(f),
        equals: { action: ['none'] },
        dictionarySkip: true,
        dictionaryMinFileBytes: 0,
        fileSummaries: summaries,
        after: { at: f.base, id: 'z' },
        limit: 10,
      });
      expect(page.filesSkipped).toBe(4);
      expect(page.filesDictionarySkipped).toBe(0);
      expect(dictionaryFault.calls).toBe(calls);
    });
    it('does not check files when the store has no range reads', async () => {
      const f = await build(rowsOf, 12);
      const plain = {
        read: f.store.read.bind(f.store),
        putImmutable: f.store.putImmutable.bind(f.store),
      };
      const calls = dictionaryFault.calls;
      const page = await readSnapshotNewestFirst({
        ...scopeOf(f),
        store: plain,
        equals: { action: ['revoke'] },
        dictionarySkip: true,
        dictionaryMinFileBytes: 0,
        limit: 100,
      });
      expect(page.records).toHaveLength(12);
      expect(page.filesDictionarySkipped).toBe(0);
      expect(dictionaryFault.calls).toBe(calls);
    });
    it('proves nothing from statistics that do not show a dictionary-coded data page', async () => {
      const f = await build(rowsOf, 12);
      const path = [...f.store.objects.keys()].find((key) => key.endsWith('.parquet')) as string;
      const file = await f
        .resolver()
        .openParquet(path, f.store.objects.get(path)?.bytes.byteLength);
      const profile = inspectLogArchiveTable(f.table.metadata);
      const withStats = (
        change: (stats: { page_type: string; encoding: string }[]) => unknown
      ) => ({
        ...file,
        metadata: {
          ...file.metadata,
          row_groups: file.metadata.row_groups.map((group) => ({
            ...group,
            columns: group.columns.map((column) => ({
              ...column,
              meta_data: column.meta_data && {
                ...column.meta_data,
                encoding_stats: change(column.meta_data.encoding_stats ?? []),
              },
            })),
          })),
        },
      });
      const prove = (candidate: typeof file) =>
        dictionaryExcludesFile({
          file: candidate,
          profile,
          equals: { action: ['none'] },
          budget: { bytesLeft: 1 << 20, filesLeft: 4 },
        });
      await expect(prove(file)).resolves.toBe(true);
      // Only the dictionary page listed: a PLAIN data page could hold any value.
      await expect(
        prove(
          withStats((stats) =>
            stats.filter((item) => item.page_type === 'DICTIONARY_PAGE')
          ) as never
        )
      ).resolves.toBe(false);
      // A PLAIN data page next to the dictionary-coded ones.
      await expect(
        prove(
          withStats((stats) => [
            ...stats,
            { page_type: 'DATA_PAGE_V2', encoding: 'PLAIN', count: 1 },
          ]) as never
        )
      ).resolves.toBe(false);
      await expect(prove(withStats(() => undefined) as never)).resolves.toBe(false);
    });
    it('opens no file for an empty equality filter', async () => {
      const f = await build(rowsOf, 12);
      const calls = dictionaryFault.calls;
      const page = await readSnapshotNewestFirst({
        ...scopeOf(f),
        equals: {},
        dictionarySkip: true,
        dictionaryMinFileBytes: 0,
        limit: 100,
      });
      expect(page.records).toHaveLength(48);
      expect(page.filesDictionarySkipped).toBe(0);
      expect(page.dictionaryFallbacks).toBe(0);
      expect(dictionaryFault.calls).toBe(calls);
    });
    it('does nothing without an equality filter or without the option', async () => {
      const f = await build(rowsOf, 12);
      const page = await readSnapshotNewestFirst({
        ...scopeOf(f),
        dictionarySkip: true,
        limit: 10,
      });
      expect(page.filesDictionarySkipped).toBe(0);
      expect(page.records).toHaveLength(10);
      const off = await pages(f, { action: ['none'] }, false);
      expect(off.dictionarySkipped).toBe(0);
    });
    it('falls back to a normal read when a dictionary check fails', async () => {
      const f = await build(rowsOf, 12);
      dictionaryFault.fail = true;
      try {
        const on = await pages(f, { action: ['revoke'] }, true);
        expect(on.seen).toHaveLength(12);
        expect(on.dictionarySkipped).toBe(0);
        expect(on.fallbacks).toBeGreaterThan(0);
      } finally {
        dictionaryFault.fail = false;
      }
    });
    it('stops spending once the dictionary allowance is gone', async () => {
      const f = await build(rowsOf, 12);
      const path = [...f.store.objects.keys()].find((key) => key.endsWith('.parquet')) as string;
      const resolver = f.resolver();
      const file = await resolver.openParquet(path, f.store.objects.get(path)?.bytes.byteLength);
      const profile = inspectLogArchiveTable(f.table.metadata);
      // Enough for the proof when it is needed, never for a second dictionary.
      await expect(
        dictionaryExcludesFile({
          file,
          profile,
          equals: { action: ['none'] },
          budget: { bytesLeft: 0, filesLeft: 4 },
        })
      ).rejects.toBeInstanceOf(DictionaryBudgetExhausted);
      const budget = { bytesLeft: 1 << 20, filesLeft: 4 };
      await expect(
        dictionaryExcludesFile({ file, profile, equals: { action: ['none'] }, budget })
      ).resolves.toBe(true);
      expect(budget.bytesLeft).toBeLessThan(1 << 20);
      await expect(
        dictionaryExcludesFile({ file, profile, equals: { action: [rowsOf('x').action] }, budget })
      ).resolves.toBe(false);
    });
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
