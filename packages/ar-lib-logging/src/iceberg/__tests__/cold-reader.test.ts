import { describe, expect, it } from 'vitest';
import { ColdIcebergWriter } from '../cold-writer.js';
import {
  ColdArchiveReader,
  ColdSnapshotUnavailableError,
  coldRowToRecord,
} from '../cold-reader.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import { logArchiveTenantBucket } from '../tenant-bucket.js';
import { IcebergBudgetError, type IcebergTableMetadata } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

const DAY = 1_792_972_800_000; // 2026-10-26T00:00:00Z, a UTC midnight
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

/** Finds `count` distinct tenant keys that all fall into the same bucket. */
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

const HOUR = 3_600_000;
const BUDGET = () => ({ maxFiles: 50, maxBytes: 64 * 1024 * 1024, deadline: Date.now() + 60_000 });
const row = (tenant: string, id: string, at: number, extra: Record<string, unknown> = {}) =>
  record({ tenant_key: tenant, event_id: id, event_at: at, ...extra });

async function fixture() {
  const { bucket, keys } = await tenantsInOneBucket(2);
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
  let n = 0;
  const append = (dayStartMs: number, records: ReturnType<typeof row>[]) =>
    writer.appendChunk({
      batchId: `cold_${(n += 1)}`,
      fence: journal.activeFence,
      bucket,
      dayStartMs,
      records,
    });
  const reader = new ColdArchiveReader({ catalog, store });
  return { bucket, keys, catalog, store, append, reader };
}

describe('ColdArchiveReader', () => {
  it('reads one tenant of a shared bucket, newest first across days, and nobody else', async () => {
    const f = await fixture();
    const [mine, other] = f.keys;
    await f.append(DAY, [
      row(mine, 'a1', DAY + HOUR),
      row(mine, 'a2', DAY + 2 * HOUR),
      row(other, 'x1', DAY + 3 * HOUR),
    ]);
    await f.append(DAY + 86_400_000, [
      row(mine, 'b1', DAY + 86_400_000 + HOUR),
      row(mine, 'other-dataset', DAY + 86_400_000 + 2 * HOUR, { source_dataset: 'core.other' }),
    ]);
    const opened = await f.reader.open();
    const page = await opened.readSegment({
      tenantKey: mine,
      sourceDataset: 'core.event_log',
      limit: 10,
      budget: BUDGET(),
    });
    expect(page.records.map((r) => r.event_id)).toEqual(['b1', 'a2', 'a1']);
    expect(page.hasMore).toBe(false);
    expect(page.filesRead).toBe(2);
  });

  it('cuts pages by the (event_at, event_id) position and reports hasMore exactly', async () => {
    const f = await fixture();
    const [mine] = f.keys;
    await f.append(DAY, [
      row(mine, 'a', DAY + HOUR),
      row(mine, 'b', DAY + HOUR),
      row(mine, 'c', DAY + 2 * HOUR),
    ]);
    await f.append(DAY + 86_400_000, [row(mine, 'd', DAY + 86_400_000 + HOUR)]);
    const opened = await f.reader.open();
    const read = (limit: number, after?: { at: number; id: string }) =>
      opened.readSegment({
        tenantKey: mine,
        sourceDataset: 'core.event_log',
        limit,
        ...(after ? { after } : {}),
        budget: BUDGET(),
      });
    const first = await read(2);
    expect(first.records.map((r) => r.event_id)).toEqual(['d', 'c']);
    expect(first.hasMore).toBe(true);
    const last = first.records[1];
    const second = await read(2, { at: last.event_at, id: last.event_id });
    expect(second.records.map((r) => r.event_id)).toEqual(['b', 'a']);
    // Ended exactly on the last row: nothing is older.
    expect(second.hasMore).toBe(false);
    // Same instant, smaller id only.
    const tie = await read(5, { at: DAY + HOUR, id: 'b' });
    expect(tie.records.map((r) => r.event_id)).toEqual(['a']);
  });

  it('honours the window, the equals filters and the file budget', async () => {
    const f = await fixture();
    const [mine] = f.keys;
    await f.append(DAY, [
      row(mine, 'a', DAY + HOUR, { action: 'login' }),
      row(mine, 'b', DAY + 2 * HOUR, { action: 'logout' }),
      row(mine, 'c', DAY + 3 * HOUR, { action: 'login' }),
    ]);
    await f.append(DAY + 86_400_000, [row(mine, 'd', DAY + 86_400_000 + HOUR)]);
    const opened = await f.reader.open();
    const base = { tenantKey: mine, sourceDataset: 'core.event_log', limit: 10 };
    const windowed = await opened.readSegment({
      ...base,
      fromMs: DAY + 2 * HOUR,
      toMs: DAY + 3 * HOUR + 1,
      budget: BUDGET(),
    });
    expect(windowed.records.map((r) => r.event_id)).toEqual(['c', 'b']);
    const equal = await opened.readSegment({
      ...base,
      equals: { action: ['login'] },
      budget: BUDGET(),
    });
    expect(equal.records.map((r) => r.event_id)).toEqual(['c', 'a']);
    await expect(
      opened.readSegment({ ...base, budget: { ...BUDGET(), maxFiles: 1 } })
    ).rejects.toThrow(IcebergBudgetError);
  });

  it('applies an event id before the row limit and keeps only the newest rows of a day', async () => {
    const f = await fixture();
    const [mine] = f.keys;
    await f.append(
      DAY,
      Array.from({ length: 40 }, (_, i) =>
        row(mine, `e${String(i).padStart(2, '0')}`, DAY + i * 1000)
      )
    );
    const opened = await f.reader.open();
    const base = { tenantKey: mine, sourceDataset: 'core.event_log', budget: BUDGET() };
    const one = await opened.readSegment({ ...base, limit: 1, eventId: 'e03' });
    expect(one.records.map((r) => r.event_id)).toEqual(['e03']);
    expect(one.hasMore).toBe(false);
    const top = await opened.readSegment({ ...base, limit: 3 });
    expect(top.records.map((r) => r.event_id)).toEqual(['e39', 'e38', 'e37']);
    expect(top.hasMore).toBe(true);
  });

  it('pins a snapshot: later copies stay invisible, an expired pin is refused', async () => {
    const f = await fixture();
    const [mine] = f.keys;
    await f.append(DAY, [row(mine, 'a', DAY + HOUR)]);
    const first = await f.reader.open();
    expect(first.snapshotId).not.toBeNull();
    await f.append(DAY + 86_400_000, [row(mine, 'b', DAY + 86_400_000 + HOUR)]);
    const pinned = await f.reader.open(first.snapshotId ?? undefined);
    expect(pinned.snapshotId).toBe(first.snapshotId);
    const page = await pinned.readSegment({
      tenantKey: mine,
      sourceDataset: 'core.event_log',
      limit: 10,
      budget: BUDGET(),
    });
    expect(page.records.map((r) => r.event_id)).toEqual(['a']);
    await expect(f.reader.open('999999')).rejects.toBeInstanceOf(ColdSnapshotUnavailableError);
  });

  it("pins an empty table as snapshot '0': still empty reads, a copy since is refused", async () => {
    const f = await fixture();
    const opened = await f.reader.open('0');
    expect(opened.snapshotId).toBeNull();
    await f.append(DAY, [row(f.keys[0], 'a', DAY + HOUR)]);
    await expect(f.reader.open('0')).rejects.toBeInstanceOf(ColdSnapshotUnavailableError);
  });

  it('an empty table has no snapshot and no rows', async () => {
    const f = await fixture();
    const opened = await f.reader.open();
    expect(opened.snapshotId).toBeNull();
    const page = await opened.readSegment({
      tenantKey: f.keys[0],
      sourceDataset: 'core.event_log',
      limit: 5,
      budget: BUDGET(),
    });
    expect(page).toMatchObject({ records: [], hasMore: false });
  });
});

describe('coldRowToRecord', () => {
  it('turns the timestamp column into milliseconds and the long columns into numbers', () => {
    const base = record({ event_at: DAY + 5, ingested_at: DAY + 9, expires_at: DAY + 99 });
    const converted = coldRowToRecord({
      ...base,
      event_at: new Date(DAY + 5),
      ingested_at: BigInt(DAY + 9),
      expires_at: BigInt(DAY + 99),
      tenant_bucket: 3,
    });
    expect(converted.event_at).toBe(DAY + 5);
    expect(converted.ingested_at).toBe(DAY + 9);
    expect(converted.expires_at).toBe(DAY + 99);
    expect(Object.keys(converted)).not.toContain('tenant_bucket');
  });
});
