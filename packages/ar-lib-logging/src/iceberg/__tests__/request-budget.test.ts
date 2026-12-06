import { describe, expect, it } from 'vitest';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { prepareAppend, stageSnapshotForAppend } from 'icebird/src/write/stage.js';
import { WHOLE_OBJECT_READ_BYTES, safeReadResolver } from '../read-buffer.js';
import { readSnapshotRecords } from '../reader.js';
import { collectNewestFirstFiles } from '../newest-first.js';
import type { IcebergObjectStore } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryStore, record } from './fixtures.js';

/** Pipeline-style table: one commit (one manifest, one data file) per batch. */
async function manyFiles(files: number, rows: number, payload = () => 'encrypted-body') {
  const catalog = new MemoryCatalog();
  const store = new MemoryStore();
  const resolver = {
    reader: (path: string) => resolverFor(store).reader(path),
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
      detail_ciphertext: payload(),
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

/** A ranged object store (like R2) that counts every request by kind. */
function countingStore(store: MemoryStore) {
  const object = (path: string): Uint8Array => {
    const found = store.objects.get(path);
    if (!found) throw new Error('missing');
    return found.bytes;
  };
  const stats = { read: 0, size: 0, readRange: 0, total: 0 };
  const port: IcebergObjectStore = {
    read: async (path, limit) => {
      stats.read++;
      stats.total++;
      return store.read(path, limit);
    },
    size: async (path) => {
      stats.size++;
      stats.total++;
      return object(path).byteLength;
    },
    readRange: async (path, start, length) => {
      stats.readRange++;
      stats.total++;
      const bytes = object(path);
      if (bytes.byteLength < start + length) throw new Error('range outside object');
      return bytes.slice(start, start + length);
    },
    putImmutable: () => Promise.resolve(),
  };
  return { port, stats };
}

function resolverFor(port: IcebergObjectStore) {
  return safeReadResolver({
    store: port,
    maxFiles: 128,
    maxBytes: 32 << 20,
    maxFileBytes: 8 << 20,
    maxRows: 10_000,
    deadline: Date.now() + 60_000,
    filters: new Map(),
  });
}

const paths = (store: MemoryStore, suffix: string) =>
  [...store.objects.keys()].filter((path) => path.endsWith(suffix));

describe('archive read request budget', () => {
  it('reads N small data files in about N + manifests requests, not one request per column chunk', async () => {
    const files = 27;
    const f = await manyFiles(files, 20);
    const counting = countingStore(f.store);
    const result = await readSnapshotRecords({
      table: await f.catalog.loadTable(),
      store: counting.port,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: 1793000005000,
    });
    expect(result.records).toHaveLength(files * 20);
    // One request per data file and per manifest; the manifest list has no
    // advertised length, so it still costs a HEAD and a read.
    expect(counting.stats.readRange).toBe(0);
    expect(counting.stats.size).toBe(1);
    expect(counting.stats.read).toBe(files + files + 1);
    expect(counting.stats.total).toBeLessThanOrEqual(files * 2 + 2);
  });

  it('falls back to a HEAD when no manifest length is known, then still reads the whole small object', async () => {
    const f = await manyFiles(1, 5);
    const counting = countingStore(f.store);
    const [parquet] = paths(f.store, '.parquet');
    const resolver = resolverFor(counting.port);
    const file = await resolver.openParquet(parquet);
    expect(Number(file.metadata.num_rows)).toBe(5);
    expect(counting.stats).toEqual({ read: 1, size: 1, readRange: 0, total: 2 });
    for (const path of paths(f.store, '.avro')) {
      const before = counting.stats.total;
      for await (const _ of resolver.avroBatches(path)) void _;
      expect(counting.stats.total - before).toBe(2);
    }
  });

  it('rejects an object whose actual length differs from the manifest value', async () => {
    const f = await manyFiles(1, 5);
    const [parquet] = paths(f.store, '.parquet');
    const [manifest] = paths(f.store, '-m0.avro');
    const actual = (path: string) => f.store.objects.get(path)?.bytes.byteLength ?? 0;
    for (const delta of [-16, 16]) {
      const counting = countingStore(f.store);
      const resolver = resolverFor(counting.port);
      await expect(resolver.openParquet(parquet, actual(parquet) + delta)).rejects.toThrow();
      await expect(
        (async () => {
          for await (const _ of resolver.avroBatches(manifest, actual(manifest) + delta)) void _;
        })()
      ).rejects.toThrow();
      // The manifest value is trusted only as a reservation; nothing is read twice.
      expect(counting.stats.readRange).toBe(0);
      expect(counting.stats.total).toBe(2);
    }
    // Values that are not safe positive integers fall back to a HEAD instead of failing.
    for (const hint of [0, -1, 1.5, Number.NaN, 2n ** 60n, 'x']) {
      const counting = countingStore(f.store);
      const resolver = resolverFor(counting.port);
      await resolver.openParquet(parquet, hint);
      expect(counting.stats.size).toBe(1);
    }
  });

  it('rejects a differing advertised length even when the object is already cached', async () => {
    const f = await manyFiles(1, 5);
    const counting = countingStore(f.store);
    const [parquet] = paths(f.store, '.parquet');
    const [manifest] = paths(f.store, '-m0.avro');
    const actual = (path: string) => f.store.objects.get(path)?.bytes.byteLength ?? 0;
    const resolver = resolverFor(counting.port);
    await resolver.openParquet(parquet, actual(parquet));
    for await (const _ of resolver.avroBatches(manifest, actual(manifest))) void _;
    const after = counting.stats.total;
    await expect(resolver.openParquet(parquet, actual(parquet) + 1)).rejects.toThrow(
      'Archive object length differs from manifest'
    );
    await expect(
      (async () => {
        for await (const _ of resolver.avroBatches(manifest, actual(manifest) + 1)) void _;
      })()
    ).rejects.toThrow('Archive object length differs from manifest');
    expect(counting.stats.total).toBe(after);
  });

  it('falls back to ranged reads when the whole object no longer fits the remaining byte budget', async () => {
    const f = await manyFiles(2, 5);
    const counting = countingStore(f.store);
    const [first, second] = paths(f.store, '.parquet');
    const size = (path: string) => f.store.objects.get(path)?.bytes.byteLength ?? 0;
    expect(size(first)).toBe(size(second));
    const resolver = safeReadResolver({
      store: counting.port,
      maxFiles: 128,
      maxBytes: 2 * size(first) - 1,
      maxFileBytes: 8 << 20,
      maxRows: 10_000,
      deadline: Date.now() + 60_000,
      filters: new Map(),
    });
    // The first file fits whole; the bytes it reserved leave the second one
    // short, so its footer still comes in by ranges and can rule the file out.
    await resolver.openParquet(first, size(first));
    expect(counting.stats).toEqual({ read: 1, size: 0, readRange: 0, total: 1 });
    const file = await resolver.openParquet(second, size(second));
    expect(Number(file.metadata.num_rows)).toBe(5);
    expect(counting.stats).toEqual({ read: 1, size: 1, readRange: 2, total: 4 });
  });

  it('keeps ranged reads for a data file above the whole-object threshold and verifies its length', async () => {
    const payload = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(6 * 1024));
      return btoa(String.fromCharCode(...bytes));
    };
    const f = await manyFiles(1, 160, payload);
    const [parquet] = paths(f.store, '.parquet');
    const size = f.store.objects.get(parquet)?.bytes.byteLength ?? 0;
    expect(size).toBeGreaterThan(WHOLE_OBJECT_READ_BYTES);
    const counting = countingStore(f.store);
    const resolver = resolverFor(counting.port);
    const file = await resolver.openParquet(parquet, size);
    expect(Number(file.metadata.num_rows)).toBe(160);
    expect(counting.stats.read).toBe(0);
    expect(counting.stats.size).toBe(1);
    expect(counting.stats.readRange).toBeGreaterThanOrEqual(2);
    const column = file.metadata.row_groups[0].columns[0].meta_data;
    const start = Number(column?.dictionary_page_offset ?? column?.data_page_offset);
    await file.readRange(start, start + Number(column?.total_compressed_size));
    expect(counting.stats.read).toBe(0);
    const tampered = resolverFor(countingStore(f.store).port);
    await expect(tampered.openParquet(parquet, size + 1)).rejects.toThrow(
      'Archive object length differs from manifest'
    );
  });

  it('counts each whole-object read as one request against the 256-request ceiling', async () => {
    const f = await manyFiles(1, 5);
    const counting = countingStore(f.store);
    const [manifest] = paths(f.store, '-m0.avro');
    const bytes = f.store.objects.get(manifest)?.bytes ?? new Uint8Array();
    const size = bytes.byteLength;
    for (let i = 0; i < 257; i++)
      f.store.objects.set(`${manifest}.${i}`, { bytes, identity: `${i}` });
    const resolver = safeReadResolver({
      store: counting.port,
      maxFiles: 512,
      maxBytes: 32 << 20,
      maxFileBytes: 8 << 20,
      maxRows: 10_000,
      deadline: Date.now() + 60_000,
      filters: new Map(),
    });
    const drain = async (path: string) => {
      for await (const _ of resolver.avroBatches(path, size)) void _;
    };
    for (let i = 0; i < 256; i++) await drain(`${manifest}.${i}`);
    expect(counting.stats).toEqual({ read: 256, size: 0, readRange: 0, total: 256 });
    await expect(drain(`${manifest}.256`)).rejects.toThrow('Archive read request budget exceeded');
    expect(counting.stats.total).toBe(256);
  });

  describe('manifest lookahead while locating data files', () => {
    /** Counts requests and how many manifest reads overlap, each held for a few ms. */
    function slowStore(store: MemoryStore) {
      const counting = countingStore(store);
      const stats = { avroInFlight: 0, avroMax: 0, inFlight: 0, max: 0 };
      const original = counting.port.read.bind(counting.port);
      counting.port.read = async (path, limit) => {
        const avro = path.endsWith('.avro');
        stats.inFlight++;
        stats.max = Math.max(stats.max, stats.inFlight);
        if (avro) {
          stats.avroInFlight++;
          stats.avroMax = Math.max(stats.avroMax, stats.avroInFlight);
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return await original(path, limit);
        } finally {
          stats.inFlight--;
          if (avro) stats.avroInFlight--;
        }
      };
      return { ...counting, flight: stats };
    }
    const read = async (f: Awaited<ReturnType<typeof manyFiles>>, concurrency: number) => {
      const counting = slowStore(f.store);
      const result = await readSnapshotRecords({
        table: await f.catalog.loadTable(),
        store: counting.port,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: 1793000005000,
        concurrency,
      });
      return { result, counting };
    };

    it('returns the same records and the same request count as the serial scan, within the concurrency', async () => {
      const files = 20;
      const f = await manyFiles(files, 10);
      const serial = await read(f, 1);
      const parallel = await read(f, 4);
      expect(parallel.result.records.map((r) => r.event_id)).toEqual(
        serial.result.records.map((r) => r.event_id)
      );
      expect(serial.result.records).toHaveLength(files * 10);
      expect(parallel.counting.stats).toEqual(serial.counting.stats);
      expect(serial.counting.flight.max).toBe(1);
      // Manifests are fetched ahead, but never more than `concurrency` requests at once.
      expect(parallel.counting.flight.avroMax).toBeGreaterThan(1);
      expect(parallel.counting.flight.max).toBeLessThanOrEqual(4);
    });

    it('collects the newest-first file list in the same order with the same requests, ahead but within the concurrency', async () => {
      const f = await manyFiles(20, 4);
      const collect = async (concurrency: number, lookahead: number) => {
        const counting = slowStore(f.store);
        const table = await f.catalog.loadTable();
        const resolver = safeReadResolver({
          store: counting.port,
          maxFiles: 128,
          maxBytes: 32 << 20,
          maxFileBytes: 8 << 20,
          maxRows: 10_000,
          deadline: Date.now() + 60_000,
          filters: new Map(),
          concurrency,
        });
        const files = await collectNewestFirstFiles({
          metadata: table.metadata,
          snapshotId: String(table.metadata['current-snapshot-id']),
          resolver,
          skewMs: 0,
          maxFiles: 128,
          manifestLookahead: lookahead,
        });
        return { files, counting };
      };
      const serial = await collect(1, 0);
      const ahead = await collect(4, 4);
      expect(serial.files).toHaveLength(20);
      expect(ahead.files).toEqual(serial.files);
      expect(ahead.counting.stats).toEqual(serial.counting.stats);
      // One request per manifest (its length comes from the list, no HEAD) plus the list itself,
      // which has no advertised length and so costs a HEAD and a read.
      expect(serial.counting.stats).toEqual({ read: 21, size: 1, readRange: 0, total: 22 });
      expect(serial.counting.flight.max).toBe(1);
      expect(ahead.counting.flight.avroMax).toBeGreaterThan(1);
      expect(ahead.counting.flight.max).toBeLessThanOrEqual(4);
    });

    it('does not prefetch a manifest of unknown length when the store cannot report sizes', async () => {
      const f = await manyFiles(3, 2);
      const counting = countingStore(f.store);
      const { size: _size, ...withoutSize } = counting.port;
      const resolver = safeReadResolver({
        store: withoutSize,
        maxFiles: 128,
        maxBytes: 32 << 20,
        maxFileBytes: 8 << 20,
        maxRows: 10_000,
        deadline: Date.now() + 60_000,
        filters: new Map(),
        concurrency: 4,
      });
      const [manifest] = paths(f.store, '-m0.avro');
      resolver.prefetchAvro(manifest);
      resolver.prefetchAvro(manifest, 0);
      await Promise.resolve();
      expect(counting.stats.total).toBe(0);
    });

    it('surfaces a failed manifest read in order and stops', async () => {
      const f = await manyFiles(6, 5);
      const counting = slowStore(f.store);
      const manifests = paths(f.store, '-m0.avro');
      const broken = manifests[3];
      const original = counting.port.read.bind(counting.port);
      counting.port.read = (path, limit) =>
        path === broken ? Promise.reject(new Error('manifest unavailable')) : original(path, limit);
      await expect(
        readSnapshotRecords({
          table: await f.catalog.loadTable(),
          store: counting.port,
          tenantKey: 'tenant-test',
          sourceDatasets: ['core.event_log'],
          nowMs: 1793000005000,
          concurrency: 4,
        })
      ).rejects.toThrow('manifest unavailable');
    });
  });
});
