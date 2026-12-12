import { describe, expect, it, vi } from 'vitest';

interface NfOptions {
  limit: number;
  eventAtFrom?: number;
  eventAtTo?: number;
  after?: { at: number; id: string };
  snapshotId?: string;
}
const nf = vi.hoisted(() => vi.fn<(options: NfOptions) => Promise<unknown>>());
const rs = vi.hoisted(() => vi.fn<(options: NfOptions) => Promise<unknown>>());
const cs = vi.hoisted(() => vi.fn<(options: NfOptions) => Promise<unknown>>());
vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  readSnapshotNewestFirst: nf,
  readSnapshotRecords: rs,
  countSnapshotRecords: cs,
}));
vi.mock('../log-iceberg-catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../log-iceberg-catalog')>()),
  validateLogIcebergTable: async () => {},
}));
vi.mock('../log-iceberg-erasure-filter', () => ({
  filterUnErasedLogIcebergRecords: async (_a: unknown, _t: string, rows: unknown[]) => rows,
}));
vi.mock('../log-iceberg-core-publication', () => ({
  filterPublishedCoreLogRecords: async (_a: unknown, _t: string, rows: unknown[]) => rows,
}));
vi.mock('../log-iceberg-record', () => ({
  decryptLogIcebergRecord: async (record: { event_id: string; event_at: number }) => ({
    id: record.event_id,
    at: record.event_at,
  }),
}));
vi.mock('../log-iceberg-row-codec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../log-iceberg-row-codec')>()),
  decodeLogIcebergRow: (body: { id: string; at: number }) => ({
    id: body.id,
    tenant_id: 'tenant-a',
    created_at: body.at,
  }),
  decryptProtectedLogIcebergDetail: async ({ record }: { record: { event_id: string } }) => ({
    event: record.event_id,
  }),
}));

import {
  createLogIcebergReadPort,
  LogIcebergSnapshotExpiredError,
  type LogIcebergReadScope,
} from '../log-iceberg-read';
import {
  DAY_MS,
  encodeColdDayMarkerKey,
  encodeCompositePin,
  mergeDays,
  parseCompositePin,
  planSegments,
  runsVersion,
  WINDOW_END,
  type ColdReadSource,
} from '../log-iceberg-cold-read';
import { ColdSnapshotUnavailableError } from '@authrim/ar-lib-logging/iceberg';

const D0 = 1_792_972_800_000; // a UTC midnight
const pipeline = { mode: 'pipeline', localStagingOnly: false, tableUuid: 'hot-u', generation: 'g' };
const rec = (id: string, at: number) => ({
  event_id: id,
  event_at: at,
  expires_at: null,
  tenant_key: 'key-a',
  source_dataset: 'core.audit_log',
});
const hotPage = (records: ReturnType<typeof rec>[], hasMore = false) => ({
  tableUuid: 'hot-u',
  snapshotId: '7',
  sequenceNumber: 1,
  records,
  hasMore,
  filesRead: 1,
  filesTotal: 1,
  filesSkipped: 0,
  filesDictionarySkipped: 0,
  dictionaryFallbacks: 0,
  meter: { requests: 1, bytes: 10, summaryCacheHits: 0, summaryLaneMs: 0, dictionaryLaneMs: 0 },
});

/** Completed days (marker rows), each one UTC midnight. */
function setup(completeDays: number[], cold?: Partial<ColdReadSource> & { rows?: unknown[] }) {
  const readSegment = vi.fn(
    async (input: {
      limit: number;
      fromMs?: number;
      toMs?: number;
      after?: { at: number; id: string };
    }) => {
      const rows = (cold?.rows as ReturnType<typeof rec>[] | undefined) ?? [];
      const inside = rows
        .filter(
          (row) =>
            (input.fromMs === undefined || row.event_at >= input.fromMs) &&
            (input.toMs === undefined || row.event_at < input.toMs) &&
            (!input.after ||
              row.event_at < input.after.at ||
              (row.event_at === input.after.at && row.event_id < input.after.id))
        )
        .sort((a, b) => b.event_at - a.event_at);
      return {
        records: inside.slice(0, input.limit),
        hasMore: inside.length > input.limit,
        filesRead: 1,
        bytesRead: 5,
      };
    }
  );
  const open = vi.fn(async (pinned?: string) => ({ snapshotId: pinned ?? '55', readSegment }));
  const source: ColdReadSource = {
    tableUuid: 'cold-u',
    open: cold?.open ?? (open as never),
  };
  const query = vi.fn(async () =>
    completeDays.map((day) => ({ state_key: encodeColdDayMarkerKey(day) }))
  );
  const port = createLogIcebergReadPort(
    {
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: '11'.repeat(32) },
      }),
      LOG_ARCHIVE_CONTENT_HMAC_KEY: '22'.repeat(32),
      OBJECT_ENCRYPTION_ROOT_KEY: '11'.repeat(32),
    },
    pipeline as never,
    {
      catalog: {
        loadTable: async () => ({ metadata: { snapshots: [{ 'snapshot-id': 7 }] } }),
      } as never,
      store: () => ({}) as never,
      tenantKey: async () => 'key-a',
      cold: source,
      admin: {
        query,
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 0 }),
      } as never,
    }
  );
  return { port, query, open, readSegment };
}
const scope: LogIcebergReadScope = {
  tenantId: 'tenant-a',
  sourceDataset: 'core.audit_log',
  now: 1_800_000_000_000,
};
const input = {
  ...scope,
  limit: 10,
  timestamp: { column: 'created_at', unit: 'milliseconds' as const },
};

describe('day runs and segments', () => {
  it('merges adjacent completed days and cuts the window newest first', () => {
    const runs = mergeDays([D0 + DAY_MS, D0, D0 + 3 * DAY_MS]);
    expect(runs).toEqual([
      { from: D0, to: D0 + 2 * DAY_MS },
      { from: D0 + 3 * DAY_MS, to: D0 + 4 * DAY_MS },
    ]);
    expect(planSegments(0, WINDOW_END, runs)).toEqual([
      { kind: 'hot', from: D0 + 4 * DAY_MS, to: WINDOW_END },
      { kind: 'cold', from: D0 + 3 * DAY_MS, to: D0 + 4 * DAY_MS },
      { kind: 'hot', from: D0 + 2 * DAY_MS, to: D0 + 3 * DAY_MS },
      { kind: 'cold', from: D0, to: D0 + 2 * DAY_MS },
      { kind: 'hot', from: 0, to: D0 },
    ]);
    // A window inside one completed day is cold only.
    expect(planSegments(D0 + 5, D0 + 10, runs)).toEqual([
      { kind: 'cold', from: D0 + 5, to: D0 + 10 },
    ]);
  });

  it('round-trips the composite pin and refuses a plain snapshot id', () => {
    const pin = { hot: '7', cold: null, version: runsVersion([], 0, WINDOW_END) };
    expect(parseCompositePin(encodeCompositePin(pin))).toEqual(pin);
    expect(parseCompositePin('7')).toBeNull();
    expect(parseCompositePin('c1.x.y.z')).toBeNull();
    // The digest follows the runs inside the window.
    const run = [{ from: D0, to: D0 + DAY_MS }];
    expect(runsVersion(run, 0, WINDOW_END)).not.toBe(runsVersion([], 0, WINDOW_END));
  });
});

describe('composite readNewestFirstPage', () => {
  const day1 = D0 + DAY_MS;
  it('reads the newest hot part, then the completed days from the cold table, and pins both', async () => {
    nf.mockReset();
    nf.mockResolvedValueOnce(hotPage([rec('h1', day1 + 5_000)]));
    // Older than the completed day: nothing is left to read there.
    nf.mockResolvedValueOnce(hotPage([]));
    const t = setup([D0], { rows: [rec('c2', D0 + 9_000), rec('c1', D0 + 1_000)] });
    const result = await t.port.readNewestFirstPage({ ...input, limit: 3 });
    expect(result?.rows.map((r) => r.id)).toEqual(['h1', 'c2', 'c1']);
    // The page is full and an older hot part follows: the caller must ask again.
    expect(result?.hasMore).toBe(true);
    expect(result?.last).toEqual({ at: D0 + 1_000, id: 'c1' });
    const pin = parseCompositePin(result?.snapshotId ?? '');
    expect(pin).toMatchObject({ hot: '7', cold: '55' });
    // Hot is asked only for the days outside the completed one.
    expect(nf.mock.calls[0][0]).toMatchObject({ eventAtFrom: day1, limit: 3 });
    expect(nf.mock.calls[0][0].eventAtTo).toBeUndefined();
    expect(t.readSegment.mock.calls[0][0]).toMatchObject({ fromMs: D0, toMs: day1, limit: 2 });
  });

  it('continues from a cursor without touching the parts that are already behind it', async () => {
    nf.mockReset();
    nf.mockResolvedValueOnce(hotPage([rec('old', D0 - 1_000)]));
    const t = setup([D0], { rows: [rec('c2', D0 + 9_000), rec('c1', D0 + 1_000)] });
    const version = runsVersion([{ from: D0, to: D0 + DAY_MS }], 0, WINDOW_END);
    const result = await t.port.readNewestFirstPage({
      ...input,
      limit: 5,
      after: { at: D0 + 9_000, id: 'c2' },
      snapshotId: encodeCompositePin({ hot: '7', cold: '55', version }),
    });
    expect(result?.rows.map((r) => r.id)).toEqual(['c1', 'old']);
    expect(result?.hasMore).toBe(false);
    // The newer hot part is skipped; the older one reads the pinned hot snapshot.
    expect(nf).toHaveBeenCalledTimes(1);
    expect(nf.mock.calls[0][0]).toMatchObject({ snapshotId: '7', eventAtTo: D0 });
    expect(t.open).toHaveBeenCalledWith('55');
  });

  it('answers 410 when the completed days changed, the pin is the wrong kind, or the cold snapshot is gone', async () => {
    nf.mockReset();
    nf.mockResolvedValue(hotPage([]));
    const stale = encodeCompositePin({ hot: '7', cold: '55', version: 'zzzz' });
    await expect(
      setup([D0]).port.readNewestFirstPage({
        ...input,
        snapshotId: stale,
        after: { at: 1, id: 'a' },
      })
    ).rejects.toBeInstanceOf(LogIcebergSnapshotExpiredError);
    // A plain snapshot id came from the hot-only reader.
    await expect(
      setup([D0]).port.readNewestFirstPage({ ...input, snapshotId: '7', after: { at: 1, id: 'a' } })
    ).rejects.toBeInstanceOf(LogIcebergSnapshotExpiredError);
    const version = runsVersion([{ from: D0, to: D0 + DAY_MS }], 0, WINDOW_END);
    const gone = setup([D0], {
      open: async () => {
        throw new ColdSnapshotUnavailableError();
      },
    });
    await expect(
      gone.port.readNewestFirstPage({
        ...input,
        snapshotId: encodeCompositePin({ hot: '7', cold: '55', version }),
        after: { at: D0 + 5, id: 'a' },
      })
    ).rejects.toBeInstanceOf(LogIcebergSnapshotExpiredError);
  });

  it('known limitation: a row only the hot table holds for a completed day is not listed', async () => {
    // The cold transfer completed D0. A row for that day reached the hot table afterwards and was
    // never copied. The day is read from the cold table alone, so that row stays unseen until a
    // re-copy exists; the reader must not ask the hot table about the completed day at all.
    nf.mockReset();
    nf.mockImplementation(async (options) => {
      const from = options.eventAtFrom ?? 0;
      const to = options.eventAtTo ?? WINDOW_END;
      const late = rec('late-hot-only', D0 + 3_000);
      return hotPage(late.event_at >= from && late.event_at < to ? [late] : []);
    });
    const t = setup([D0], { rows: [rec('c1', D0 + 1_000)] });
    const result = await t.port.readNewestFirstPage({ ...input, limit: 10 });
    expect(result?.rows.map((r) => r.id)).toEqual(['c1']);
    for (const [options] of nf.mock.calls) {
      const from = options.eventAtFrom ?? 0;
      const to = options.eventAtTo ?? WINDOW_END;
      expect(to <= D0 || from >= D0 + DAY_MS).toBe(true);
    }
  });

  it('reads the hot table alone while no day is complete', async () => {
    nf.mockReset();
    nf.mockResolvedValueOnce(hotPage([rec('h', D0 + 1)]));
    const t = setup([]);
    const result = await t.port.readNewestFirstPage({ ...input, limit: 5 });
    expect(result?.rows.map((r) => r.id)).toEqual(['h']);
    expect(t.open).not.toHaveBeenCalled();
    expect(parseCompositePin(result?.snapshotId ?? '')).toMatchObject({ hot: '7', cold: null });
  });
});

describe('composite window reads', () => {
  it('reads a window from both tables and counts it from the rows', async () => {
    rs.mockReset();
    cs.mockReset();
    rs.mockResolvedValue({ records: [rec('h', D0 + 2 * DAY_MS)] });
    const t = setup([D0], { rows: [rec('c', D0 + 10)] });
    const result = await t.port.readDataset({ ...scope, fromMs: D0, toMs: D0 + 3 * DAY_MS });
    expect(result.rows.map((r) => r.id).sort()).toEqual(['c', 'h']);
    // The hot read starts after the completed day.
    expect(rs.mock.calls[0][0]).toMatchObject({ eventAtFrom: D0 + DAY_MS });
    const counted = await t.port.countDataset({ ...scope, fromMs: D0, toMs: D0 + 3 * DAY_MS });
    expect(counted).toMatchObject({ count: 2, atLeast: false });
    expect(cs).not.toHaveBeenCalled();
  });

  it('keeps the day exclusive for an event-id filter on a window read', async () => {
    rs.mockReset();
    rs.mockResolvedValue({ records: [rec('late-hot-only', D0 + 3_000)] });
    const t = setup([D0], { rows: [] });
    const result = await t.port.readDataset({
      ...scope,
      fromMs: D0,
      toMs: D0 + DAY_MS - 1,
      eventId: 'late-hot-only',
    });
    expect(result.rows).toEqual([]);
    expect(rs).not.toHaveBeenCalled();
  });

  it('counts with the file scan while the window holds no completed day', async () => {
    cs.mockReset();
    cs.mockResolvedValue({ count: 4, atLeast: false, hasArchive: true });
    const t = setup([]);
    await t.port.countDataset({ ...scope, fromMs: D0, toMs: D0 + DAY_MS });
    expect(cs).toHaveBeenCalledTimes(1);
  });

  it('looks for an event in the hot table first and opens the cold table only when it is missing', async () => {
    rs.mockReset();
    rs.mockResolvedValueOnce({ records: [rec('e1', D0 + 5)] });
    const found = setup([D0], { rows: [rec('e1', D0 + 5)] });
    expect(await found.port.loadProtectedDetail({ ...scope, eventId: 'e1' })).toEqual({
      event: 'e1',
    });
    expect(found.open).not.toHaveBeenCalled();

    rs.mockResolvedValueOnce({ records: [] });
    const archived = setup([D0], { rows: [rec('e1', D0 + 5)] });
    expect(await archived.port.loadProtectedDetail({ ...scope, eventId: 'e1' })).toEqual({
      event: 'e1',
    });
    expect(archived.open).toHaveBeenCalledTimes(1);
  });
});
