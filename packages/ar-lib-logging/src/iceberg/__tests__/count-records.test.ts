import { describe, expect, it } from 'vitest';
import { ByteWriter } from 'hyparquet-writer/src/bytewriter.js';
import { prepareAppend, stageSnapshotForAppend } from 'icebird/src/write/stage.js';
import { safeReadResolver } from '../read-buffer.js';
import {
  countSnapshotRecords,
  LOG_ARCHIVE_COUNT_LIMITS,
  readSnapshotRecords,
  type SnapshotReadOptions,
} from '../reader.js';
import { IcebergBudgetError, type LogArchiveRecord } from '../index.js';
import { LOCATION, MemoryCatalog, MemoryStore, record } from './fixtures.js';

const NOW = 1793000005000;

/**
 * A table whose rows carry a large encrypted detail: `files * rows * detailBytes` of ciphertext,
 * well over the 8 MiB a materializing read may retain, spread over two tenants.
 */
async function bulkyTable(files: number, rows: number, detailBytes: number) {
  const catalog = new MemoryCatalog();
  const store = new MemoryStore();
  const resolver = {
    reader: (path: string) =>
      safeReadResolver({
        store,
        maxFiles: 128,
        maxBytes: 64 << 20,
        maxFileBytes: 16 << 20,
        maxRows: 100_000,
        deadline: Date.now() + 60_000,
        filters: new Map(),
      }).reader(path),
    writer: (path: string) => {
      const writer = new ByteWriter();
      return Object.assign(writer, {
        finish: async () => store.putImmutable(path, writer.getBytes(), path),
      });
    },
  };
  const detail = 'x'.repeat(detailBytes);
  for (let f = 0; f < files; f++) {
    const records = Array.from({ length: rows }, (_, i) => ({
      ...record({
        event_id: `e-${f}-${i}`,
        // Every third row belongs to another tenant, so the tenant predicate has work to do.
        tenant_key: i % 3 === 2 ? 'tenant-other' : 'tenant-test',
        subject_id: `subject-${i % 5}`,
        detail_ciphertext: detail,
      }),
      // Rows of file 0 are a day older than the rest; one row per file has expired.
      event_at: BigInt(1793000000000 - (f === 0 ? 86_400_000 : 0) + i),
      ingested_at: 1793000001000n,
      expires_at: i === 0 ? BigInt(NOW - 1) : null,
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

function scope(table: Awaited<ReturnType<MemoryCatalog['loadTable']>>, store: MemoryStore) {
  return {
    table,
    store,
    tenantKey: 'tenant-test',
    sourceDatasets: ['core.event_log'],
    nowMs: NOW,
  } satisfies SnapshotReadOptions;
}

describe('countSnapshotRecords', () => {
  it('counts a window a materializing read cannot retain, reading only the count columns', async () => {
    // 3 files x 600 rows x 6 KiB ciphertext = 10.5 MiB of detail; 2 of 3 rows are the tenant's.
    const f = await bulkyTable(3, 600, 6 * 1024);
    const table = await f.catalog.loadTable();
    await expect(readSnapshotRecords(scope(table, f.store))).rejects.toBeInstanceOf(
      IcebergBudgetError
    );
    const seen: LogArchiveRecord[] = [];
    let pages = 0;
    const result = await countSnapshotRecords({
      ...scope(table, f.store),
      onRecords: (rows) => {
        pages++;
        expect(rows.length).toBeLessThanOrEqual(128);
        seen.push(...rows);
      },
    });
    expect(result.complete).toBe(true);
    expect(result.snapshotId).toBe(table.metadata['current-snapshot-id']?.toString());
    // The tenant's rows, expired ones included (the caller applies expiry as it merges).
    expect(seen).toHaveLength(3 * 400);
    expect(seen.every((row) => row.tenant_key === 'tenant-test')).toBe(true);
    expect(seen.filter((row) => row.expires_at !== null)).toHaveLength(3);
    expect(pages).toBeGreaterThan(1);
    // What a count needs is real; the detail and the other columns are placeholders.
    const first = seen.find((row) => row.event_id === 'e-1-3');
    expect(first).toMatchObject({
      source_dataset: 'core.event_log',
      event_at: 1793000000003,
      subject_id: 'subject-3',
      payload_hmac: 'a'.repeat(64),
      detail_ciphertext: 'position-only',
      // The generation is real: restore holds are matched on it.
      storage_generation: 'new-generation',
      log_type: 'count-only',
      ingested_at: 0,
      action: null,
    });
    // Writing and reading 10 MiB of Parquet takes longer than the default on a CI runner.
  }, 60_000);

  it('applies the event-time window and stops when the visitor says so', async () => {
    const f = await bulkyTable(3, 300, 64);
    const table = await f.catalog.loadTable();
    const windowed: LogArchiveRecord[] = [];
    const complete = await countSnapshotRecords({
      ...scope(table, f.store),
      // File 0 is a day older: only files 1 and 2 are in the window.
      eventAtFrom: 1793000000000,
      onRecords: (rows) => {
        windowed.push(...rows);
      },
    });
    expect(complete.complete).toBe(true);
    expect(windowed).toHaveLength(2 * 200);
    expect(windowed.every((row) => row.event_at >= 1793000000000)).toBe(true);

    let delivered = 0;
    const stopped = await countSnapshotRecords({
      ...scope(table, f.store),
      onRecords: async (rows) => {
        delivered += rows.length;
        return delivered < 150;
      },
    });
    expect(stopped.complete).toBe(false);
    expect(delivered).toBeGreaterThanOrEqual(150);
    expect(delivered).toBeLessThan(3 * 200);
  });

  it('reads files in parallel but hands pages over one at a time, with the serial result', async () => {
    const f = await bulkyTable(5, 300, 64);
    const table = await f.catalog.loadTable();
    const ids = async (concurrency: number) => {
      const seen: string[] = [];
      let inFlight = 0;
      let overlapped = false;
      const result = await countSnapshotRecords({
        ...scope(table, f.store),
        concurrency,
        onRecords: async (rows) => {
          if (++inFlight > 1) overlapped = true;
          await new Promise((resolve) => setTimeout(resolve, 1));
          seen.push(...rows.map((row) => row.event_id));
          inFlight--;
        },
      });
      expect(result.complete).toBe(true);
      expect(overlapped).toBe(false);
      return seen.sort();
    };
    const serial = await ids(1);
    expect(serial).toHaveLength(5 * 200);
    expect(await ids(4)).toEqual(serial);
  });

  it('stops before listing the whole table when the caller has enough', async () => {
    const f = await bulkyTable(5, 300, 64);
    const table = await f.catalog.loadTable();
    // Five candidate files over a four-file budget: a full scan fails loudly...
    await expect(
      countSnapshotRecords({
        ...scope(table, f.store),
        concurrency: 1,
        limits: { maxFiles: 4 },
        onRecords: () => {},
      })
    ).rejects.toBeInstanceOf(IcebergBudgetError);
    // ...but a caller that stops on its first page never reaches the files past the budget.
    const stopped = await countSnapshotRecords({
      ...scope(table, f.store),
      concurrency: 1,
      limits: { maxFiles: 4 },
      onRecords: () => false,
    });
    expect(stopped.complete).toBe(false);
  });

  it('keeps the counting budgets within their own ceiling and fails loudly beyond it', async () => {
    const f = await bulkyTable(1, 30, 64);
    const table = await f.catalog.loadTable();
    await expect(
      countSnapshotRecords({
        ...scope(table, f.store),
        limits: { maxRows: LOG_ARCHIVE_COUNT_LIMITS.maxRows + 1 },
        onRecords: () => {},
      })
    ).rejects.toThrow('Invalid archive read budget');
    // A byte budget smaller than the table is exhaustion, never a short count.
    await expect(
      countSnapshotRecords({
        ...scope(table, f.store),
        limits: { maxBytes: 1 },
        onRecords: () => {},
      })
    ).rejects.toBeInstanceOf(IcebergBudgetError);
  });
});
