import { describe, expect, it } from 'vitest';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { avroWrite } from 'icebird/src/avro/avro.write.js';
import { prepareAppend, stageSnapshotForAppend } from 'icebird/src/write/stage.js';
import { safeReadResolver } from '../read-buffer.js';
import { normalizeArchiveReadConcurrency, readSnapshotRecords } from '../reader.js';
import { IcebergBudgetError, type IcebergObjectStore } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryStore, record } from './fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function manyFiles(files: number, rows: number) {
  const catalog = new MemoryCatalog();
  const store = new MemoryStore();
  const safe = () =>
    safeReadResolver({
      store,
      maxFiles: 128,
      maxBytes: 32 << 20,
      maxFileBytes: 8 << 20,
      maxRows: 10_000,
      deadline: Date.now() + 60_000,
      filters: new Map(),
    });
  const resolver = {
    reader: (path: string) => safe().reader(path),
    writer: (path: string) => {
      const writer = new ByteWriter();
      return Object.assign(writer, {
        finish: async () => store.putImmutable(path, writer.getBytes(), path),
      });
    },
  };
  for (let f = 0; f < files; f++) {
    const records = Array.from({ length: rows }, (_, i) => ({
      ...record({ event_id: `e-${f}-${i}`, tenant_key: 'tenant-test' }),
      event_at: 1793000000000n,
      ingested_at: 1793000001000n,
      expires_at: null,
    }));
    const prepared = await prepareAppend({
      tableUrl: LOCATION,
      metadata: catalog.metadata,
      records,
      resolver,
    });
    const staged = await stageSnapshotForAppend({
      tableUrl: LOCATION,
      metadata: catalog.metadata,
      prepared,
      resolver,
    });
    await catalog.commit(staged);
  }
  return { catalog, store };
}

/** An object store with per-request latency and request/peak counters. */
function slowStore(store: MemoryStore, latency: (path: string) => number) {
  const object = (path: string): Uint8Array => {
    const found = store.objects.get(path);
    if (!found) throw new Error('missing');
    return found.bytes;
  };
  const stats = { requests: 0, active: 0, peak: 0 };
  const track = async <T>(path: string, fn: () => T): Promise<T> => {
    stats.requests++;
    stats.peak = Math.max(stats.peak, ++stats.active);
    try {
      await sleep(latency(path));
      return fn();
    } finally {
      stats.active--;
    }
  };
  const port: IcebergObjectStore = {
    read: (path, limit) => track(path, () => store.read(path, limit)) as Promise<Uint8Array>,
    putImmutable: () => Promise.resolve(),
    size: (path) => track(path, () => object(path).byteLength),
    readRange: (path, start, length) =>
      track(path, () => object(path).slice(start, start + length)),
  };
  return { port, stats };
}

describe('parallel archive reads', () => {
  it('reads many data files faster than the serial request chain, in a stable order', async () => {
    const f = await manyFiles(6, 300);
    const table = await f.catalog.loadTable();
    const read = (store: IcebergObjectStore) =>
      readSnapshotRecords({
        table,
        store,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
      });
    const slow = slowStore(f.store, () => 15);
    const started = Date.now();
    const first = await read(slow.port);
    const elapsed = Date.now() - started;
    // Serial IO would need at least requests x latency; overlap must beat it clearly.
    expect(first.records).toHaveLength(1800);
    expect(slow.stats.peak).toBeGreaterThan(1);
    expect(slow.stats.peak).toBeLessThanOrEqual(6);
    expect(elapsed).toBeLessThan(slow.stats.requests * 15 * 0.6);
    // File (manifest) order is preserved and independent of IO timing.
    const files = first.records.map((row) => row.event_id.split('-')[1]);
    expect(files).toEqual([...files].sort((a, b) => Number(a) - Number(b)));
    const jitter = slowStore(f.store, (path) => (path.length * 7) % 11);
    expect((await read(jitter.port)).records.map((r) => r.event_id)).toEqual(
      first.records.map((r) => r.event_id)
    );
  });

  it('charges the row budget as pages arrive and stops early instead of returning a partial result', async () => {
    const f = await manyFiles(4, 300);
    const table = await f.catalog.loadTable();
    const run = (maxRows: number) => {
      const slow = slowStore(f.store, () => 1);
      const result = readSnapshotRecords({
        table,
        store: slow.port,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
        concurrency: 1,
        limits: { maxRows },
      });
      return { result, stats: slow.stats };
    };
    const full = run(10_000);
    await full.result;
    const limited = run(500);
    await expect(limited.result).rejects.toBeInstanceOf(IcebergBudgetError);
    expect(limited.stats.requests).toBeLessThan(full.stats.requests);
  });
});

async function avroBytes(): Promise<Uint8Array> {
  const writer = new ByteWriter();
  await avroWrite({
    writer,
    schema: { type: 'record', name: 'r', fields: [{ name: 'a', type: 'int' }] },
    records: [{ a: 1 }],
  });
  return Uint8Array.from(writer.getBytes());
}

describe('concurrent resolver budget accounting', () => {
  const drain = async (resolver: ReturnType<typeof safeReadResolver>, path: string) => {
    for await (const _ of resolver.avroBatches(path)) void _;
  };

  it('never over-reserves the byte budget under Promise.all', async () => {
    const data = await avroBytes();
    let active = 0;
    let peak = 0;
    let accepted = 0;
    const store: IcebergObjectStore = {
      size: async () => data.byteLength,
      read: async () => {
        peak = Math.max(peak, ++active);
        await sleep(5);
        active--;
        accepted++;
        return Uint8Array.from(data);
      },
      putImmutable: async () => undefined,
    };
    const resolver = safeReadResolver({
      store,
      maxFiles: 64,
      maxBytes: data.byteLength * 3,
      maxFileBytes: 1 << 20,
      maxRows: 100,
      deadline: Date.now() + 5000,
      filters: new Map(),
    });
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => drain(resolver, `m-${i}.avro`))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(accepted).toBe(3);
    expect(peak).toBeGreaterThan(1);
  });

  it('retains the reservation of a failed read', async () => {
    const data = await avroBytes();
    let calls = 0;
    const store: IcebergObjectStore = {
      size: async () => data.byteLength,
      read: async () => {
        if (calls++ === 0) throw new Error('boom');
        return Uint8Array.from(data);
      },
      putImmutable: async () => undefined,
    };
    const resolver = safeReadResolver({
      store,
      maxFiles: 64,
      maxBytes: data.byteLength * 2,
      maxFileBytes: 1 << 20,
      maxRows: 100,
      deadline: Date.now() + 5000,
      filters: new Map(),
    });
    const results = await Promise.allSettled(
      ['a', 'b', 'c'].map((name) => drain(resolver, `${name}.avro`))
    );
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'rejected']);
    expect(String((results[2] as PromiseRejectedResult).reason)).toContain('byte reservation');
  });

  it('enforces the deadline for queued requests and the shared request budget', async () => {
    const data = await avroBytes();
    const store: IcebergObjectStore = {
      size: async () => data.byteLength,
      read: async () => {
        await sleep(30);
        return Uint8Array.from(data);
      },
      putImmutable: async () => undefined,
    };
    const resolver = safeReadResolver({
      store,
      concurrency: 1,
      maxFiles: 64,
      maxBytes: 1 << 20,
      maxFileBytes: 1 << 20,
      maxRows: 100,
      deadline: Date.now() + 40,
      filters: new Map(),
    });
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => drain(resolver, `d-${i}.avro`))
    );
    expect(results.some((r) => r.status === 'rejected')).toBe(true);
    for (const r of results)
      if (r.status === 'rejected')
        expect(String(r.reason)).toMatch(/deadline exceeded|request budget exceeded/);
  });
});

describe('configurable read concurrency', () => {
  it('defaults to 4, clamps integers to 1..8 and ignores invalid values', () => {
    expect(normalizeArchiveReadConcurrency(undefined)).toBe(4);
    expect(normalizeArchiveReadConcurrency('3')).toBe(4);
    expect(normalizeArchiveReadConcurrency(Number.NaN)).toBe(4);
    expect(normalizeArchiveReadConcurrency(2.5)).toBe(4);
    expect(normalizeArchiveReadConcurrency(0)).toBe(1);
    expect(normalizeArchiveReadConcurrency(-3)).toBe(1);
    expect(normalizeArchiveReadConcurrency(5)).toBe(5);
    expect(normalizeArchiveReadConcurrency(99)).toBe(8);
  });

  it('plumbs the option to the store: 1 is serial and returns the same rows as the default', async () => {
    const f = await manyFiles(5, 300);
    const table = await f.catalog.loadTable();
    const run = async (concurrency?: number) => {
      const slow = slowStore(f.store, () => 4);
      const result = await readSnapshotRecords({
        table,
        store: slow.port,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
        ...(concurrency === undefined ? {} : { concurrency }),
      });
      return { ids: result.records.map((row) => row.event_id), peak: slow.stats.peak };
    };
    const serial = await run(1);
    const dflt = await run();
    const wide = await run(8);
    expect(serial.peak).toBe(1);
    expect(dflt.peak).toBeGreaterThan(1);
    expect(dflt.peak).toBeLessThanOrEqual(4);
    expect(wide.peak).toBeLessThanOrEqual(8);
    expect(dflt.ids).toEqual(serial.ids);
    expect(wide.ids).toEqual(serial.ids);
    expect(serial.ids).toHaveLength(1500);
  });
});
