import { describe, expect, it, vi } from 'vitest';
import { ColdIcebergWriter } from '../cold-writer.js';
import { ColdTableReader } from '../cold-keys.js';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
} from '../cold-schema.js';
import {
  COLD_TRANSFER_SCOPE_COST,
  transferColdDay,
  type ColdTransferMarker,
  type ColdTransferPorts,
  type ColdTransferScope,
} from '../cold-transfer.js';
import type { LogArchiveRecord } from '../schema.js';
import type { IcebergTableMetadata } from '../types.js';
import { LOCATION, MemoryCatalog, MemoryJournal, MemoryStore, record } from './fixtures.js';

const DAY = 1_792_972_800_000; // 2026-10-26T00:00:00Z
const COLD_UUID = 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806';

function coldMetadata(): IcebergTableMetadata {
  return {
    'format-version': 2,
    'table-uuid': COLD_UUID,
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

function fixture(hot: Map<string, LogArchiveRecord[]>, scopes: ColdTransferScope[]) {
  const erased = new Set<string>();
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
  const reader = new ColdTableReader({ catalog, store });
  const markers = new Map<number, ColdTransferMarker & { done?: boolean }>();
  const recopies: Array<{ day: number; coldRows: number }> = [];
  let appends = 0;
  const ports: ColdTransferPorts = {
    scopes: async (after, limit) => scopes.filter((s) => s.id > after).slice(0, limit),
    readHotDay: async function* (scope) {
      yield hot.get(scope.id) ?? [];
    },
    recheck: async (_scope, rows) => rows.filter((row) => !erased.has(row.event_id)),
    coldKeys: (bucket, day) => reader.keys(bucket, day),
    coldDayCount: (day) => reader.dayRecordCount(day),
    appendChunk: async ({ storageGeneration, ...input }) => {
      expect(storageGeneration).toBe('new-generation');
      appends++;
      return writer.appendChunk(input);
    },
    assertFence: async () => {},
    fenceToken: () => journal.activeFence,
    markers: {
      begin: async (day) => {
        const existing = markers.get(day) ?? {
          state: 'copying' as const,
          rowsExpected: 0,
          cursor: '',
        };
        markers.set(day, existing);
        return existing;
      },
      progress: async (day, cursor, rowsExpected) => {
        markers.set(day, { state: 'copying', rowsExpected, cursor });
      },
      complete: async (day, rowsExpected) => {
        markers.set(day, { state: 'complete', rowsExpected, cursor: '' });
      },
      recopied: async (day, coldRows) => {
        const current = markers.get(day)!;
        markers.set(day, { ...current, rowsExpected: coldRows });
        recopies.push({ day, coldRows });
      },
    },
  };
  return { ports, markers, catalog, erased, recopies, appends: () => appends };
}

const rowOf = (tenant: string, id: string, dataset = 'core.event_log', at = DAY + 1000) =>
  record({ tenant_key: tenant, source_dataset: dataset, event_id: id, event_at: at });
const options = () => ({
  dayStartMs: DAY,
  coldTableUuid: COLD_UUID,
  deadline: Date.now() + 60_000,
});

describe('transferColdDay', () => {
  const scopes = [
    { id: 'a', tenantKey: 't_tenantone', sourceDataset: 'core.event_log' },
    { id: 'b', tenantKey: 't_tenanttwo', sourceDataset: 'core.event_log' },
  ];
  const hot = () =>
    new Map([
      ['a', [rowOf('t_tenantone', 'e1'), rowOf('t_tenantone', 'e2', 'core.event_log', DAY + 9)]],
      ['b', [rowOf('t_tenanttwo', 'e3')]],
    ]);

  it('copies a day and completes it only when the cold table holds exactly those rows', async () => {
    const f = fixture(hot(), scopes);
    const result = await transferColdDay(f.ports, options());
    expect(result).toMatchObject({
      status: 'complete',
      rowsExpected: 3,
      appended: 3,
      alreadyPresent: 0,
    });
    expect(f.markers.get(DAY)).toMatchObject({ state: 'complete', rowsExpected: 3 });
  });

  it('appends nothing when run again, and only the missing rows when late rows appear', async () => {
    const source = hot();
    const f = fixture(source, scopes);
    await transferColdDay(f.ports, options());
    const commits = f.catalog.commitCount;
    expect(await transferColdDay(f.ports, options())).toMatchObject({
      status: 'complete',
      appended: 0,
      alreadyPresent: 3,
    });
    expect(f.catalog.commitCount).toBe(commits);
    source.get('a')!.push(rowOf('t_tenantone', 'late'));
    expect(await transferColdDay(f.ports, options())).toMatchObject({
      status: 'complete',
      rowsExpected: 4,
      appended: 1,
      alreadyPresent: 3,
    });
  });

  describe('late-row pass (recopy)', () => {
    it('copies only the rows that arrived late, keeps the day complete and counts them', async () => {
      const source = hot();
      const f = fixture(source, scopes);
      await transferColdDay(f.ports, options());
      // The pass is handed only what reached the hot table since the day was read.
      const late = new Map([['a', [rowOf('t_tenantone', 'late')]]]);
      f.ports.readHotDay = async function* (scope) {
        yield late.get(scope.id) ?? [];
      };
      const states: string[] = [];
      const begin = f.ports.markers.begin;
      f.ports.markers.begin = async (day) => {
        const marker = await begin(day);
        states.push(marker.state);
        return marker;
      };
      const coldDayCount = vi.fn(f.ports.coldDayCount);
      f.ports.coldDayCount = coldDayCount;
      const result = await transferColdDay(f.ports, { ...options(), recopy: true });
      expect(result).toMatchObject({ status: 'complete', appended: 1, alreadyPresent: 0 });
      expect(states).toEqual(['complete']);
      expect(f.markers.get(DAY)).toMatchObject({ state: 'complete', rowsExpected: 4, cursor: '' });
      expect(f.recopies).toEqual([{ day: DAY, coldRows: 4 }]);
      // The cold day total is recorded, not compared with this pass's few rows (a cut pass that
      // had appended is not lost from it: it is read from the cold table).
      expect(coldDayCount).toHaveBeenCalledTimes(1);
      // A second pass over the same rows (a rewritten manifest is read again) adds nothing.
      expect(await transferColdDay(f.ports, { ...options(), recopy: true })).toMatchObject({
        status: 'complete',
        appended: 0,
        alreadyPresent: 1,
      });
      expect(f.markers.get(DAY)?.rowsExpected).toBe(4);
    });

    it('does not mark a cut pass as done, and refuses a day that is not complete', async () => {
      const f = fixture(hot(), scopes);
      await expect(transferColdDay(f.ports, { ...options(), recopy: true })).rejects.toThrow(
        'Cold recopy needs a complete day'
      );
      await transferColdDay(f.ports, options());
      const result = await transferColdDay(f.ports, {
        ...options(),
        deadline: Date.now() - 1,
        recopy: true,
      });
      expect(result.status).toBe('partial');
      expect(f.recopies).toEqual([]);
    });

    it('leaves out a row erased since it arrived', async () => {
      const f = fixture(hot(), scopes);
      await transferColdDay(f.ports, options());
      f.ports.readHotDay = async function* () {
        yield [rowOf('t_tenantone', 'late-erased')];
      };
      f.erased.add('late-erased');
      expect(await transferColdDay(f.ports, { ...options(), recopy: true })).toMatchObject({
        appended: 0,
      });
    });
  });

  it('resumes from the cursor after a partial run without re-appending', async () => {
    const f = fixture(hot(), scopes);
    let calls = 0;
    const original = f.ports.assertFence;
    f.ports.assertFence = async () => {
      if (++calls === 4) throw new Error('scheduled_task_lease_lost');
      await original();
    };
    await expect(transferColdDay(f.ports, options())).rejects.toThrow('scheduled_task_lease_lost');
    expect(f.markers.get(DAY)?.state).toBe('copying');
    f.ports.assertFence = original;
    const result = await transferColdDay(f.ports, options());
    expect(result.status).toBe('complete');
    // One chunk per scope: the finished scope was not appended again.
    expect(f.appends()).toBe(2);
  });

  it('keeps the day open when the cold table holds fewer rows than were read', async () => {
    const f = fixture(hot(), scopes);
    f.ports.coldDayCount = async () => 2;
    expect(await transferColdDay(f.ports, options())).toMatchObject({
      status: 'mismatch',
      rowsExpected: 3,
      coldRows: 2,
    });
    expect(f.markers.get(DAY)?.state).toBe('copying');
    // The checkpoint is dropped: the day is read again (the cold clean-up may have removed rows).
    expect(f.markers.get(DAY)).toMatchObject({ cursor: '', rowsExpected: 0 });
  });

  it('completes when the cold table holds more (rows expired or erased since were not removed yet)', async () => {
    const f = fixture(hot(), scopes);
    f.ports.coldDayCount = async () => 5;
    expect((await transferColdDay(f.ports, options())).status).toBe('complete');
  });

  it('leaves out a row erased between the read and the append, and does not count it', async () => {
    const f = fixture(hot(), scopes);
    f.erased.add('e2');
    expect(await transferColdDay(f.ports, options())).toMatchObject({
      status: 'complete',
      rowsExpected: 2,
      appended: 2,
    });
  });

  it('copies rows of different storage generations in separate chunks, unchanged', async () => {
    const source = hot();
    source.set('a', [
      { ...rowOf('t_tenantone', 'g1'), storage_generation: 'new-generation' },
      { ...rowOf('t_tenantone', 'g2'), storage_generation: 'other-generation' },
      { ...rowOf('t_tenantone', 'g3'), storage_generation: 'new-generation' },
    ]);
    const f = fixture(source, scopes);
    const generations: string[] = [];
    const inner = f.ports.appendChunk;
    f.ports.appendChunk = async (input) => {
      generations.push(`${input.storageGeneration}:${input.records.length}`);
      if (input.storageGeneration !== 'new-generation') return {} as never;
      return inner(input);
    };
    await transferColdDay(f.ports, options()).catch(() => undefined);
    expect(generations).toContain('other-generation:1');
    expect(generations).toContain('new-generation:2');
  });

  it('stops at the deadline with a partial result', async () => {
    const f = fixture(hot(), scopes);
    const result = await transferColdDay(f.ports, { ...options(), deadline: Date.now() - 1 });
    expect(result.status).toBe('partial');
    expect(f.markers.get(DAY)?.state).toBe('copying');
  });

  it('does not move past a scope whose reader stopped quietly at the deadline', async () => {
    const f = fixture(hot(), scopes);
    const deadline = Date.now() + 60_000;
    f.ports.readHotDay = async function* (scope) {
      yield hot().get(scope.id) ?? [];
      // The deadline passes before the reader reaches the rest of the scope, and it just returns.
      options.deadline = Date.now() - 1;
    };
    const options = { dayStartMs: DAY, coldTableUuid: COLD_UUID, deadline };
    const result = await transferColdDay(f.ports, options);
    expect(result.status).toBe('partial');
    expect(f.markers.get(DAY)).toMatchObject({ state: 'copying', cursor: '' });
  });

  it('checks every chunk again, so a subject erased while an earlier chunk was written is left out', async () => {
    const source = new Map([
      [
        'a',
        [
          { ...rowOf('t_tenantone', 'x1'), storage_generation: 'new-generation' },
          { ...rowOf('t_tenantone', 'x2'), storage_generation: 'other-generation' },
        ],
      ],
    ]);
    const f = fixture(source, scopes);
    const inner = f.ports.appendChunk;
    f.ports.appendChunk = async (input) => {
      // The second chunk's row is erased while the first one is being written.
      f.erased.add('x2');
      return inner(input);
    };
    const result = await transferColdDay(f.ports, options());
    expect(result).toMatchObject({ appended: 1, rowsExpected: 1 });
  });

  it('starts no further chunk once the deadline has passed', async () => {
    const source = new Map([
      [
        'a',
        [
          { ...rowOf('t_tenantone', 'y1'), storage_generation: 'new-generation' },
          { ...rowOf('t_tenantone', 'y2'), storage_generation: 'other-generation' },
        ],
      ],
    ]);
    const f = fixture(source, scopes);
    const run = { dayStartMs: DAY, coldTableUuid: COLD_UUID, deadline: Date.now() + 60_000 };
    const inner = f.ports.appendChunk;
    f.ports.appendChunk = async (input) => {
      const receipt = await inner(input);
      run.deadline = Date.now() - 1;
      return receipt;
    };
    expect((await transferColdDay(f.ports, run)).status).toBe('partial');
    expect(f.appends()).toBe(1);
  });

  it('stops appending once the per-run row allowance is used, and finishes the day next time', async () => {
    const f = fixture(hot(), scopes);
    const first = await transferColdDay(f.ports, {
      ...options(),
      budget: { remaining: 2 + COLD_TRANSFER_SCOPE_COST },
    });
    expect(first.status).toBe('partial');
    expect(f.markers.get(DAY)?.state).toBe('copying');
    const second = await transferColdDay(f.ports, options());
    expect(second.status).toBe('complete');
    expect(second).toMatchObject({ rowsExpected: 3 });
  });

  it('refuses a day that is not a UTC midnight', async () => {
    const f = fixture(hot(), scopes);
    await expect(transferColdDay(f.ports, { ...options(), dayStartMs: DAY + 1 })).rejects.toThrow();
  });
});
