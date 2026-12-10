import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScheduledIcebergWriter } from '../writer.js';
import { readSnapshotPage } from '../reader.js';
import {
  LOCATION,
  pipelineMetadata,
  MemoryCatalog,
  MemoryJournal,
  MemoryStore,
  record,
} from './fixtures.js';

const legacy = vi.hoisted(() => ({ on: false }));
vi.mock('icebird/src/prune.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('icebird/src/prune.js')>();
  return {
    ...original,
    // `legacy.on` reads as the code did before data files were skipped by partition.
    partitionMightMatch: (...args: Parameters<typeof original.partitionMightMatch>) =>
      legacy.on || original.partitionMightMatch(...args),
  };
});

const DAY = 86_400_000;
const T = 1793000000000;

describe('a page cursor issued before data files were skipped by partition', () => {
  afterEach(() => {
    vi.useRealTimers();
    legacy.on = false;
  });
  it('resumes although it stopped inside a file that is now skipped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T + 5 * DAY);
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
    // One manifest, two data files: two rows of an old ingest day, one row of a later day.
    await writer.appendBatch({
      batchId: 'two-days',
      fence: 'fence-1',
      records: [
        record({ event_id: 'old-1', event_at: T, ingested_at: T }),
        record({ event_id: 'old-2', event_at: T + 1, ingested_at: T + 1 }),
        record({ event_id: 'new-day', event_at: T + 3 * DAY, ingested_at: T + 3 * DAY }),
      ],
    });
    const table = await catalog.loadTable();
    const page = (cursor?: Awaited<ReturnType<typeof readSnapshotPage>>['nextCursor']) =>
      readSnapshotPage({
        table,
        store,
        tenantKey: 'tenant-test',
        sourceDatasets: ['core.event_log'],
        nowMs: T,
        providerIngestedAtFrom: T + 2 * DAY,
        pageSize: 1,
        ...(cursor ? { cursor } : {}),
      });
    const ids: string[] = [];
    legacy.on = true;
    let cursor = (await page()).nextCursor;
    // Find a cursor that stopped inside a file, with that file's column offsets.
    for (let i = 0; i < 8 && cursor && !(cursor.position.row > 0 && cursor.columns); i++) {
      const next = await page(cursor);
      ids.push(...next.records.map((row) => row.event_id));
      cursor = next.nextCursor;
    }
    expect(cursor?.position.row).toBeGreaterThan(0);
    expect(cursor?.columns?.length).toBeGreaterThan(0);
    expect(ids).toEqual([]);
    legacy.on = false;
    for (let i = 0; i < 8 && cursor; i++) {
      const next = await page(cursor);
      ids.push(...next.records.map((row) => row.event_id));
      cursor = next.nextCursor;
    }
    expect(ids).toEqual(['new-day']);
  });
});
