import { describe, expect, it } from 'vitest';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { prepareAppend, stageSnapshotForAppend } from 'icebird/src/write/stage.js';
import { safeReadResolver } from '../read-buffer.js';
import {
  measureParquetFooter,
  parquetFooterRetainedBytes,
  safeParquetHeader,
} from '../read-safety.js';
import { readSnapshotRecords } from '../reader.js';
import { LOCATION, MemoryCatalog, MemoryStore, record } from './fixtures.js';

function resolverFor(store: MemoryStore) {
  return safeReadResolver({
    store,
    maxFiles: 128,
    maxBytes: 32 << 20,
    maxFileBytes: 8 << 20,
    maxRows: 10_000,
    deadline: Date.now() + 60_000,
    filters: new Map(),
  });
}

/** Pipeline-style table: one commit (one manifest, one data file) per batch. */
async function manyFiles(files: number, rows: number) {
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

const paths = (store: MemoryStore, suffix: string) =>
  [...store.objects.keys()].filter((path) => path.endsWith(suffix));

describe('archive metadata allocation budget', () => {
  it('reads a snapshot of many small files without accumulating per-file metadata charges', async () => {
    // Each data file costs one manifest descriptor batch (~150 KB charged) and
    // one footer; charging both for the whole read put 60 files past 8 MiB.
    // (60 data files + 60 manifests + the list stay under the 128-file budget.)
    const files = 60;
    const f = await manyFiles(files, 2);
    const result = await readSnapshotRecords({
      table: await f.catalog.loadTable(),
      store: f.store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: 1793000005000,
    });
    expect(result.records).toHaveLength(files * 2);
  });

  it('charges a footer by its bytes and elements and gives it back when the file is closed', async () => {
    const f = await manyFiles(1, 5);
    const [parquet] = paths(f.store, '.parquet');
    const bytes = f.store.objects.get(parquet)?.bytes ?? new Uint8Array();
    const footerLength = new DataView(
      bytes.buffer,
      bytes.byteOffset + bytes.byteLength - 8,
      4
    ).getUint32(0, true);
    const footer = bytes.subarray(bytes.byteLength - 8 - footerLength);
    const elements = measureParquetFooter(footer);
    expect(elements).toBeGreaterThan(100);
    const charge = parquetFooterRetainedBytes(footer.byteLength, elements);
    expect(charge).toBeLessThan(footer.byteLength * 32);
    const resolver = resolverFor(f.store);
    const file = await resolver.openParquet(parquet, bytes.byteLength);
    expect(resolver.metadataReserved()).toBe(charge);
    // Opening a cached file charges nothing more.
    await resolver.openParquet(parquet, bytes.byteLength);
    expect(resolver.metadataReserved()).toBe(charge);
    expect(Number(file.metadata.num_rows)).toBe(5);
    resolver.closeParquet(parquet);
    expect(resolver.metadataReserved()).toBe(0);
    // Closing an unknown or already closed path is a no-op.
    resolver.closeParquet(parquet);
    resolver.closeParquet('missing.parquet');
    expect(resolver.metadataReserved()).toBe(0);
  });

  it("keeps an open file's footer and index charges while another file is closed", async () => {
    const f = await manyFiles(2, 5);
    const [first, second] = paths(f.store, '.parquet');
    const object = (path: string) => f.store.objects.get(path)?.bytes ?? new Uint8Array();
    const resolver = resolverFor(f.store);
    // The fixture writer emits no page indexes; a page header is the Thrift
    // struct readIndex charges in their place (its accounting is what is tested).
    const thriftRange = (path: string, file: Awaited<ReturnType<typeof resolver.openParquet>>) => {
      const column = file.metadata.row_groups[0].columns[0].meta_data;
      const start = Number(column?.dictionary_page_offset ?? column?.data_page_offset);
      const { headerBytes } = safeParquetHeader(object(path).subarray(start));
      return { start, length: headerBytes };
    };
    const a = await resolver.openParquet(first, object(first).byteLength);
    const afterA = resolver.metadataReserved();
    const rangeA = thriftRange(first, a);
    await a.readIndex(rangeA.start, rangeA.length);
    const withIndex = resolver.metadataReserved();
    expect(withIndex).toBeGreaterThan(afterA);
    // The same index range is charged once.
    await a.readIndex(rangeA.start, rangeA.length);
    expect(resolver.metadataReserved()).toBe(withIndex);
    const b = await resolver.openParquet(second, object(second).byteLength);
    const withB = resolver.metadataReserved();
    expect(withB).toBeGreaterThan(withIndex);
    const rangeB = thriftRange(second, b);
    await b.readIndex(rangeB.start, rangeB.length);
    expect(resolver.metadataReserved()).toBeGreaterThan(withB);
    resolver.closeParquet(second);
    // Only the first file's footer and index remain charged.
    expect(resolver.metadataReserved()).toBe(withIndex);
  });

  it('charges nothing for a file whose footer fails validation or decoding', async () => {
    const f = await manyFiles(1, 5);
    const [parquet] = paths(f.store, '.parquet');
    const found = f.store.objects.get(parquet);
    if (!found) throw new Error('missing fixture');
    const resolver = resolverFor(f.store);
    // Declared footer longer than the file: refused before anything is charged.
    const oversized = Uint8Array.from(found.bytes);
    new DataView(oversized.buffer, oversized.byteLength - 8, 4).setUint32(
      0,
      oversized.byteLength,
      true
    );
    f.store.objects.set(parquet, { ...found, bytes: oversized });
    await expect(resolver.openParquet(parquet, oversized.byteLength)).rejects.toThrow(
      'Parquet footer budget exceeded'
    );
    expect(resolver.metadataReserved()).toBe(0);
    // Valid Thrift but a wrong trailing magic: charged, then the decoder
    // refuses it and the charge is rolled back with the failed open.
    const unmagic = Uint8Array.from(found.bytes);
    unmagic.set([0x58, 0x58, 0x58, 0x58], unmagic.byteLength - 4);
    f.store.objects.set(parquet, { ...found, bytes: unmagic });
    await expect(resolver.openParquet(parquet, unmagic.byteLength)).rejects.toThrow();
    expect(resolver.metadataReserved()).toBe(0);
    // The charge is checked before decoding: with less budget left than the
    // footer needs, the same object fails on the budget, not in the decoder.
    const footerLength = new DataView(unmagic.buffer, unmagic.byteLength - 8, 4).getUint32(0, true);
    const footer = unmagic.subarray(unmagic.byteLength - 8 - footerLength);
    const charge = parquetFooterRetainedBytes(footer.byteLength, measureParquetFooter(footer));
    const starved = resolverFor(f.store);
    starved.reserveMetadata(8 * 1024 * 1024 - charge + 1);
    await expect(starved.openParquet(parquet, unmagic.byteLength)).rejects.toThrow(
      'Archive metadata allocation budget exceeded'
    );
    // Failed opens are not cached: the repaired object can be opened again.
    f.store.objects.set(parquet, found);
    const file = await resolver.openParquet(parquet, found.bytes.byteLength);
    expect(Number(file.metadata.num_rows)).toBe(5);
  });
});
