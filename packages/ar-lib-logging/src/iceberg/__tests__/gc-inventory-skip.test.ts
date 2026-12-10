import { describe, expect, it, vi } from 'vitest';
import { avroWrite } from 'icebird/avro';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import {
  inventorySnapshotArtifactsPage,
  type IcebergSnapshotInventoryCursor,
} from '../gc-proof.js';
import { MemoryCatalog, MemoryStore, LOCATION } from './fixtures.js';

/**
 * Snapshots of one table share almost all manifests. The caller can say which manifests it
 * already holds in full; those are then neither opened nor returned.
 */
const manifestPath = (m: number) => `${LOCATION}/metadata/skip-${m}.avro`;
const filePath = (m: number, i: number) => `${LOCATION}/data/skip-${m}-${i}.parquet`;
const LIST = `${LOCATION}/metadata/skip-list.avro`;

async function fixture(entries: number[]) {
  const catalog = new MemoryCatalog();
  const reads: string[] = [];
  const store = new (class extends MemoryStore {
    override async read(path: string, maximumBytes: number): Promise<Uint8Array> {
      reads.push(path);
      return super.read(path, maximumBytes);
    }
  })();
  const list = new ByteWriter();
  await avroWrite({
    writer: list,
    schema: { type: 'record', name: 'list', fields: [{ name: 'manifest_path', type: 'string' }] },
    records: entries.map((_, m) => ({ manifest_path: manifestPath(m) })),
  });
  await store.putImmutable(LIST, list.getBytes(), 'list');
  for (let m = 0; m < entries.length; m++) {
    const writer = new ByteWriter();
    await avroWrite({
      writer,
      schema: {
        type: 'record',
        name: 'manifest',
        fields: [
          { name: 'status', type: 'int' },
          {
            name: 'data_file',
            type: { type: 'record', name: 'file', fields: [{ name: 'file_path', type: 'string' }] },
          },
        ],
      },
      records: Array.from({ length: entries[m] }, (_, i) => ({
        status: 1,
        data_file: { file_path: filePath(m, i) },
      })),
    });
    await store.putImmutable(manifestPath(m), writer.getBytes(), 'manifest');
  }
  catalog.metadata['last-sequence-number'] = 1;
  catalog.metadata['current-snapshot-id'] = 1;
  catalog.metadata.snapshots = [
    {
      'snapshot-id': 1,
      'sequence-number': 1,
      'timestamp-ms': 1793000000000,
      'manifest-list': LIST,
      summary: { operation: 'append' },
    },
  ];
  const page = async (
    held: (path: string) => boolean,
    cursor?: IcebergSnapshotInventoryCursor,
    asked: string[][] = []
  ) =>
    inventorySnapshotArtifactsPage({
      table: await catalog.loadTable(),
      store,
      snapshotId: '1',
      cursor,
      inventoried: async (paths) => {
        asked.push(paths);
        return new Set(paths.filter(held));
      },
    });
  return { reads, page };
}

describe('inventory of a snapshot whose manifests are partly held already', () => {
  it('neither opens nor returns a manifest the caller holds', async () => {
    const f = await fixture([3, 2, 4]);
    const page = await f.page((path) => path !== manifestPath(1));
    expect(page).toEqual({
      artifacts: [LIST, filePath(1, 0), filePath(1, 1), manifestPath(1)],
      complete: true,
    });
    expect(f.reads.filter((path) => path !== LIST)).toEqual([manifestPath(1)]);
  });

  it('returns only the manifest list when every manifest is held', async () => {
    const f = await fixture([3, 2]);
    expect(await f.page(() => true)).toEqual({ artifacts: [LIST], complete: true });
    expect(new Set(f.reads)).toEqual(new Set([LIST]));
  });

  it('returns everything when nothing is held, each manifest after its entries', async () => {
    const f = await fixture([2, 1]);
    expect((await f.page(() => false)).artifacts).toEqual([
      LIST,
      filePath(0, 0),
      filePath(0, 1),
      manifestPath(0),
      filePath(1, 0),
      manifestPath(1),
    ]);
  });

  it('finishes a manifest the cursor stopped inside, even when the caller now holds it', async () => {
    const f = await fixture([40, 1]);
    const first = await f.page(() => false);
    expect(first.complete).toBe(false);
    expect(first.artifacts).toHaveLength(32);
    expect(first.artifacts).not.toContain(manifestPath(0));
    expect(first.nextCursor).toMatchObject({ manifest: 0, entry: 31 });
    // A caller that crashed after recording part of a later page may hold the manifest row.
    const second = await f.page(() => true, first.nextCursor);
    expect(second.artifacts).toEqual([
      ...Array.from({ length: 9 }, (_, i) => filePath(0, 31 + i)),
      manifestPath(0),
    ]);
    expect(second.complete).toBe(true);
  });

  it('returns a manifest alone on the next page when the page filled at its last entry', async () => {
    // The list plus 31 entries fill the page exactly.
    const f = await fixture([31, 1]);
    const first = await f.page(() => false);
    expect(first.artifacts).toHaveLength(32);
    expect(first.artifacts).not.toContain(manifestPath(0));
    expect(first.nextCursor).toMatchObject({ manifest: 0, entry: 31 });
    const second = await f.page(() => false, first.nextCursor);
    expect(second).toEqual({
      artifacts: [manifestPath(0), filePath(1, 0), manifestPath(1)],
      complete: true,
    });
  });

  it('asks about at most 64 manifests at a time and never twice about one', async () => {
    const f = await fixture(Array.from({ length: 150 }, () => 0));
    const asked: string[][] = [];
    const page = await f.page(() => true, undefined, asked);
    expect(page).toEqual({ artifacts: [LIST], complete: true });
    // The list is read in batches of 32 records, and a question never spans two batches.
    expect(asked.map((paths) => paths.length)).toEqual([32, 32, 32, 32, 22]);
    expect(new Set(asked.flat()).size).toBe(150);
  });

  it('stops a page after passing over 1,024 held manifests and resumes behind them', async () => {
    const f = await fixture(Array.from({ length: 1030 }, () => 0));
    const first = await f.page(() => true);
    expect(first.complete).toBe(false);
    expect(first.artifacts).toEqual([LIST]);
    expect(first.nextCursor).toMatchObject({ manifest: 1024, entry: -1, listed: true });
    expect(await f.page(() => true, first.nextCursor)).toEqual({ artifacts: [], complete: true });
  });

  it('hands back a cursor when the answers are slow, instead of running into the read deadline', async () => {
    const f = await fixture(Array.from({ length: 200 }, () => 0));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let cursor: IcebergSnapshotInventoryCursor | undefined;
      const stops: number[] = [];
      for (let pages = 0; pages < 20; pages++) {
        // A question about 32 manifests takes 3.2 s on this clock: two of them pass the 5 s bound.
        const page = await f.page(() => {
          now += 100;
          return true;
        }, cursor);
        if (page.complete) break;
        cursor = page.nextCursor;
        stops.push(cursor?.manifest ?? -1);
      }
      expect(stops).toEqual([64, 128, 192]);
    } finally {
      clock.mockRestore();
    }
  });

  it('still opens the first manifest after a slow answer that it is not held', async () => {
    const f = await fixture([2]);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const page = await f.page(() => {
        now += 11_000;
        return false;
      });
      expect(page.artifacts).toEqual([LIST, filePath(0, 0), filePath(0, 1), manifestPath(0)]);
      // Past its time, the page ends behind the manifest; the next one finds nothing left.
      expect(page.nextCursor).toMatchObject({ manifest: 1, entry: -1 });
      expect(await f.page(() => false, page.nextCursor)).toEqual({ artifacts: [], complete: true });
    } finally {
      clock.mockRestore();
    }
  });

  it('still opens at most 24 manifests in one page', async () => {
    const f = await fixture(Array.from({ length: 30 }, () => 0));
    const first = await f.page(() => false);
    expect(first.complete).toBe(false);
    expect(first.artifacts).toHaveLength(25);
    expect(first.nextCursor).toMatchObject({ manifest: 24, entry: -1 });
  });
});
