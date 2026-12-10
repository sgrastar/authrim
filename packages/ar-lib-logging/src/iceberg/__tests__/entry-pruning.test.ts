import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduledIcebergWriter } from '../writer.js';
import { readSnapshotRecords, verifySnapshotBatch } from '../reader.js';
import {
  LOCATION,
  pipelineMetadata,
  MemoryCatalog,
  MemoryJournal,
  MemoryStore,
  record,
} from './fixtures.js';

const DAY = 86_400_000;
const T = 1793000000000;

function fixture() {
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
  const parquet = () => [...store.objects.keys()].filter((key) => key.endsWith('.parquet'));
  const scan = async (extra: object) => {
    const read = vi.spyOn(store, 'read');
    const found = await readSnapshotRecords({
      table: await catalog.loadTable(),
      store,
      tenantKey: 'tenant-test',
      sourceDatasets: ['core.event_log'],
      nowMs: T,
      ...extra,
    });
    const paths = read.mock.calls.map(([path]) => String(path));
    read.mockRestore();
    return {
      ids: found.records.map((row) => row.event_id).sort(),
      files: [...new Set(paths.filter((path) => path.endsWith('.parquet')))],
    };
  };
  return { catalog, store, writer, parquet, scan };
}

describe('data files inside an opened manifest', () => {
  afterEach(() => vi.useRealTimers());

  it('skips a file of another ingest day although its manifest also holds the wanted day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T + 5 * DAY);
    const f = fixture();
    // One commit, one manifest, two data files: one per provider ingest day.
    await f.writer.appendBatch({
      batchId: 'two-days',
      fence: 'fence-1',
      records: [
        record({ event_id: 'old-day', event_at: T, ingested_at: T }),
        record({ event_id: 'new-day', event_at: T + 3 * DAY, ingested_at: T + 3 * DAY }),
      ],
    });
    expect([...f.store.objects.keys()].filter((key) => key.endsWith('-m0.avro'))).toHaveLength(1);
    expect(f.parquet()).toHaveLength(2);
    const all = await f.scan({});
    expect(all.ids).toEqual(['new-day', 'old-day']);
    expect(all.files).toHaveLength(2);
    const bounded = await f.scan({ providerIngestedAtFrom: T + 2 * DAY });
    expect(bounded.ids).toEqual(['new-day']);
    expect(bounded.files).toHaveLength(1);
    const upper = await f.scan({ providerIngestedAtTo: T + DAY });
    expect(upper.ids).toEqual(['old-day']);
    expect(upper.files).toHaveLength(1);
  });

  it('skips a same-day file by its ingest-time bounds only when the caller asks for it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = fixture();
    const HOUR = 3_600_000;
    for (const [id, at] of [
      ['morning', T + HOUR],
      ['evening', T + 9 * HOUR],
    ] as const) {
      vi.setSystemTime(at + 1000);
      await f.writer.appendBatch({
        batchId: id,
        fence: 'fence-1',
        records: [record({ event_id: id, event_at: at, ingested_at: at })],
      });
    }
    const window = { providerIngestedAtFrom: T, providerIngestedAtTo: T + 2 * HOUR };
    // Same partition day: without the bounds both files are opened, the row filter decides.
    const plain = await f.scan(window);
    expect(plain.ids).toEqual(['morning']);
    expect(plain.files).toHaveLength(2);
    const bounds = await f.scan({ ...window, providerIngestedBoundsPruning: true });
    expect(bounds.ids).toEqual(['morning']);
    expect(bounds.files).toHaveLength(1);
  });

  it('proves a record inside the window and reports one outside it as missing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T + DAY);
    const f = fixture();
    const wanted = record({ event_id: 'wanted', event_at: T, ingested_at: T });
    await f.writer.appendBatch({ batchId: 'one', fence: 'fence-1', records: [wanted] });
    const table = await f.catalog.loadTable();
    const prove = (extra: object) =>
      verifySnapshotBatch({
        table,
        store: f.store,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        snapshotId: String(table.metadata['current-snapshot-id']),
        nowMs: T,
        expectedRecords: [wanted],
        providerIngestedBoundsPruning: true,
        ...extra,
      });
    await expect(
      prove({ providerIngestedAtFrom: T - 1000, providerIngestedAtTo: T + 1000 })
    ).resolves.toMatchObject({ snapshotId: String(table.metadata['current-snapshot-id']) });
    await expect(prove({ providerIngestedAtFrom: T + 1000 })).rejects.toThrow(
      'Archive verification record missing'
    );
  });
});
