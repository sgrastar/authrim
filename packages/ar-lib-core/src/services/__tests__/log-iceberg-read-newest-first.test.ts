import { describe, expect, it, vi } from 'vitest';

interface NfOptions {
  limit: number;
  skewMs: number;
  eventAtFrom?: number;
  eventAtTo?: number;
  after?: { at: number; id: string };
  snapshotId?: string;
  sourceDataset: string;
  equals?: Record<string, string[]>;
  dictionarySkip?: boolean;
}
const nf = vi.hoisted(() => vi.fn<(options: NfOptions) => Promise<unknown>>());
vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  readSnapshotNewestFirst: nf,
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
    // A deliberately different instant for the mismatch case.
    created_at: body.id === 'skewed' ? body.at + 1 : body.at,
    created_s: Math.floor(body.at / 1000),
  }),
}));

import {
  createLogIcebergReadPort,
  LogIcebergOrderMismatchError,
  LogIcebergSnapshotExpiredError,
} from '../log-iceberg-read';

const pipeline = { mode: 'pipeline', localStagingOnly: false, tableUuid: 'u', generation: 'g' };
function port(config: object = pipeline, env: Record<string, string> = {}, extra: object = {}) {
  return createLogIcebergReadPort(
    {
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: '11'.repeat(32) },
      }),
      LOG_ARCHIVE_CONTENT_HMAC_KEY: '22'.repeat(32),
      OBJECT_ENCRYPTION_ROOT_KEY: '11'.repeat(32),
      ...env,
    },
    config as never,
    {
      catalog: {
        loadTable: async () => ({ metadata: { snapshots: [{ 'snapshot-id': 7 }] } }),
      } as never,
      store: () => ({}) as never,
      tenantKey: async () => 'key-a',
      ...extra,
      admin: {
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 2 }),
      } as never,
    }
  );
}
const input = {
  tenantId: 'tenant-a',
  sourceDataset: 'core.audit_log',
  now: 1_800_000_000_000,
  limit: 51,
  timestamp: { column: 'created_at', unit: 'milliseconds' as const },
};
const rec = (id: string, at: number) => ({ event_id: id, event_at: at, expires_at: null });
const page = (records: ReturnType<typeof rec>[], hasMore = false) => ({
  tableUuid: 'u',
  snapshotId: '7',
  sequenceNumber: 1,
  records,
  hasMore,
  filesRead: 1,
  filesTotal: 3,
  filesSkipped: 4,
  filesDictionarySkipped: 5,
  dictionaryFallbacks: 6,
  meter: { requests: 7, bytes: 8, summaryCacheHits: 9, summaryLaneMs: 10, dictionaryLaneMs: 11 },
});

describe('readNewestFirstPage', () => {
  it('returns decoded rows, the last raw record and the pinned snapshot', async () => {
    nf.mockResolvedValue(page([rec('b', 200), rec('a', 100)], true));
    const result = await port().readNewestFirstPage({
      ...input,
      fromMs: 50,
      toMs: 500,
      after: { at: 300, id: 'z' },
      snapshotId: '7',
    });
    expect(result).toMatchObject({
      hasMore: true,
      last: { at: 100, id: 'a' },
      snapshotId: '7',
      consistency: 'eventual',
      pendingDeliveries: 2,
      filesRead: 1,
      filesTotal: 3,
      filesSkipped: 4,
      filesDictionarySkipped: 5,
      dictionaryFallbacks: 6,
      meter: {
        requests: 7,
        bytes: 8,
        summaryCacheHits: 9,
        summaryLaneMs: 10,
        dictionaryLaneMs: 11,
      },
    });
    expect(result?.rows.map((r) => r.id)).toEqual(['b', 'a']);
    const options = nf.mock.calls.at(-1)?.[0];
    expect(options).toMatchObject({
      limit: 51,
      eventAtFrom: 50,
      eventAtTo: 501,
      after: { at: 300, id: 'z' },
      snapshotId: '7',
      skewMs: 600_000,
    });
  });

  it('passes equality filters to the archive reader unless they are switched off', async () => {
    nf.mockResolvedValue(page([rec('a', 100)]));
    const equals = { subject_id: ['u1'], action: ['signin'] };
    await port().readNewestFirstPage({ ...input, equals });
    expect(nf.mock.calls.at(-1)?.[0]).toMatchObject({ equals });
    await port().readNewestFirstPage(input);
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('equals');
    await port(pipeline, { AUTHRIM_LOG_ARCHIVE_ROW_FILTERS: 'off' }).readNewestFirstPage({
      ...input,
      equals,
    });
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('equals');
  });

  it('asks the reader to skip files by dictionary only with a filter and while not switched off', async () => {
    nf.mockResolvedValue(page([rec('a', 100)]));
    const equals = { action: ['signin'] };
    await port().readNewestFirstPage({ ...input, equals });
    expect(nf.mock.calls.at(-1)?.[0]).toMatchObject({ dictionarySkip: true });
    await port().readNewestFirstPage(input);
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('dictionarySkip');
    await port(pipeline, { AUTHRIM_LOG_ARCHIVE_DICTIONARY_SKIP: 'off' }).readNewestFirstPage({
      ...input,
      equals,
    });
    expect(nf.mock.calls.at(-1)?.[0]).toMatchObject({ equals });
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('dictionarySkip');
    await port(pipeline, { AUTHRIM_LOG_ARCHIVE_ROW_FILTERS: 'off' }).readNewestFirstPage({
      ...input,
      equals,
    });
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('dictionarySkip');
  });

  it('hands the file summary cache to the reader unless it is switched off', async () => {
    nf.mockResolvedValue(page([rec('a', 100)]));
    const fileSummaries = { get: async () => new Map(), put: async () => {} };
    await port(pipeline, {}, { fileSummaries }).readNewestFirstPage(input);
    expect(nf.mock.calls.at(-1)?.[0]).toMatchObject({ fileSummaries });
    await port().readNewestFirstPage(input);
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('fileSummaries');
    await port(
      pipeline,
      { AUTHRIM_LOG_ARCHIVE_FILE_SUMMARIES: 'off' },
      { fileSummaries }
    ).readNewestFirstPage(input);
    expect(nf.mock.calls.at(-1)?.[0]).not.toHaveProperty('fileSummaries');
  });

  it('compares a seconds column with event_at in milliseconds', async () => {
    const seconds = { column: 'created_s', unit: 'seconds' as const };
    // created_s is event_at / 1000, so a 5_000_000 ms event is second 5000.
    nf.mockResolvedValue(page([rec('a', 5_000_000)]));
    expect(await port().readNewestFirstPage({ ...input, timestamp: seconds })).toMatchObject({
      last: { at: 5_000_000, id: 'a' },
    });
    // A sub-second event_at (5_000_500 ms) is not the whole second the view shows.
    nf.mockResolvedValue(page([rec('a', 5_000_500)]));
    await expect(
      port().readNewestFirstPage({ ...input, timestamp: seconds })
    ).rejects.toBeInstanceOf(LogIcebergOrderMismatchError);
  });

  it('refuses a row whose timestamp column is a different instant than event_at', async () => {
    nf.mockResolvedValue(page([rec('skewed', 100)]));
    await expect(port().readNewestFirstPage(input)).rejects.toBeInstanceOf(
      LogIcebergOrderMismatchError
    );
  });

  it('reports an expired snapshot instead of silently reading the latest one', async () => {
    await expect(port().readNewestFirstPage({ ...input, snapshotId: '99' })).rejects.toBeInstanceOf(
      LogIcebergSnapshotExpiredError
    );
  });

  it('returns an empty page for a table without a snapshot', async () => {
    nf.mockResolvedValue({ ...page([]), snapshotId: null });
    expect(await port().readNewestFirstPage(input)).toMatchObject({
      rows: [],
      hasMore: false,
      snapshotId: null,
    });
  });

  it('is unavailable (null) outside Pipeline mode, with pruning off, or for other datasets', async () => {
    expect(await port({ ...pipeline, mode: 'scheduled' }).readNewestFirstPage(input)).toBeNull();
    expect(
      await port({ ...pipeline, localStagingOnly: true }).readNewestFirstPage(input)
    ).toBeNull();
    expect(
      await port(pipeline, {
        AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS: 'off',
      }).readNewestFirstPage(input)
    ).toBeNull();
    expect(
      await port().readNewestFirstPage({ ...input, sourceDataset: 'diagnostic.diagnostic_log' })
    ).toBeNull();
    expect(
      await port(pipeline, { AUTHRIM_LOG_ARCHIVE_NEWEST_FIRST: 'off' }).readNewestFirstPage(input)
    ).toBeNull();
  });

  it('treats a pinned snapshot the watermark has moved past as expired, not as an incomplete read', async () => {
    const moved = createLogIcebergReadPort(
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
          loadTable: async () => ({
            metadata: {
              // 9 is current and is the watermark; the pinned 7 is an unrelated older branch.
              'current-snapshot-id': 9,
              snapshots: [
                { 'snapshot-id': 9, 'sequence-number': 5 },
                { 'snapshot-id': 7, 'sequence-number': 3 },
              ],
            },
          }),
        } as never,
        store: () => ({}) as never,
        tenantKey: async () => 'key-a',
        admin: {
          queryOne: async (sql: string) =>
            sql.includes('iceberg_watermark')
              ? { table_uuid: 'u', minimum_sequence_number: 5, snapshot_id: '9' }
              : { count: 0 },
        } as never,
      }
    );
    await expect(moved.readNewestFirstPage({ ...input, snapshotId: '7' })).rejects.toBeInstanceOf(
      LogIcebergSnapshotExpiredError
    );
  });
});
