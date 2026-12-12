import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg';

interface CountOptions {
  eventAtFrom?: number;
  eventAtTo?: number;
  tenantKey: string;
  onRecords: (rows: readonly LogArchiveRecord[]) => Promise<boolean | void> | boolean | void;
}
const mocks = vi.hoisted(() => ({
  count: vi.fn<(options: CountOptions) => Promise<{ complete: boolean }>>(),
  countTenant:
    vi.fn<
      (
        scope: unknown,
        onRecords: (rows: readonly LogArchiveRecord[]) => Promise<boolean | void> | boolean | void
      ) => Promise<void>
    >(),
  scan: vi.fn(),
  erased: vi.fn<(records: LogArchiveRecord[]) => LogArchiveRecord[]>((rows) => rows),
  published: vi.fn<(records: LogArchiveRecord[]) => LogArchiveRecord[]>((rows) => rows),
}));
vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  countSnapshotRecords: mocks.count,
  readSnapshotRecords: mocks.scan,
}));
vi.mock('../log-iceberg-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../log-iceberg-store')>()),
  SqlLogIcebergRecordStore: class {
    countTenant = mocks.countTenant;
  },
}));
vi.mock('../log-iceberg-catalog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../log-iceberg-catalog')>()),
  validateLogIcebergTable: async () => {},
}));
vi.mock('../log-iceberg-erasure-filter', () => ({
  filterUnErasedLogIcebergRecords: async (_a: unknown, _t: string, rows: LogArchiveRecord[]) =>
    mocks.erased(rows),
}));
vi.mock('../log-iceberg-core-publication', () => ({
  filterPublishedCoreLogRecords: async (_a: unknown, _t: string, rows: LogArchiveRecord[]) =>
    mocks.published(rows),
}));

import {
  createLogIcebergReadPort,
  LOG_ICEBERG_COUNT_DEADLINE_MS,
  LOG_ICEBERG_COUNT_MAX_ROWS,
} from '../log-iceberg-read';

const NOW = 1_800_000_000_000;
const config = {
  mode: 'pipeline',
  localStagingOnly: false,
  tableUuid: 'uuid-1',
  generation: 'g1',
} as never;
function port(overrides: { sql?: unknown; tenantKey?: string; mode?: 'scheduled' } = {}) {
  return createLogIcebergReadPort(
    {
      LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
        schema_version: 1,
        current_version: 1,
        roots: { 1: '11'.repeat(32) },
      }),
      LOG_ARCHIVE_CONTENT_HMAC_KEY: '22'.repeat(32),
      OBJECT_ENCRYPTION_ROOT_KEY: '11'.repeat(32),
    },
    overrides.mode ? ({ ...(config as object), mode: overrides.mode } as never) : config,
    {
      catalog: { loadTable: async () => ({ metadata: { snapshots: [] } }) } as never,
      store: () => ({}) as never,
      tenantKey: async () => overrides.tenantKey ?? 'key-a',
      admin: {
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 3 }),
      } as never,
      ...(overrides.sql ? { sql: overrides.sql as never } : {}),
    }
  );
}
const scope = { tenantId: 'tenant-a', sourceDataset: 'core.audit_log', now: NOW };
function row(event_id: string, overrides: Partial<LogArchiveRecord> = {}): LogArchiveRecord {
  return {
    schema_version: 1,
    storage_generation: 'count-only',
    event_id,
    tenant_key: 'key-a',
    source_dataset: 'core.audit_log',
    log_type: 'count-only',
    event_at: NOW - 1000,
    ingested_at: 0,
    expires_at: null,
    action: null,
    result: null,
    severity: null,
    reason_code: null,
    request_id: null,
    subject_id: null,
    client_id: null,
    resource_id: null,
    detail_ciphertext: 'position-only',
    detail_key_version: '1',
    payload_hmac: 'a'.repeat(64),
    ...overrides,
  };
}
/** The reader delivers these pages, then reports whether the visitor let it finish. */
function deliver(pages: LogArchiveRecord[][]) {
  mocks.count.mockImplementation(async (options) => {
    for (const page of pages)
      if ((await options.onRecords(page)) === false) return { complete: false };
    return { complete: true };
  });
}

describe('countDataset', () => {
  beforeEach(() => {
    mocks.count.mockReset();
    mocks.countTenant.mockReset();
    mocks.scan.mockReset();
    mocks.erased.mockReset().mockImplementation((rows) => rows);
    mocks.published.mockReset().mockImplementation((rows) => rows);
  });

  it('counts the rows readDataset would return: filtered, unexpired and de-duplicated', async () => {
    deliver([
      [row('a'), row('b'), row('expired', { expires_at: NOW - 1 })],
      [row('a'), row('c'), row('erased', { subject_id: 's-1' })],
    ]);
    mocks.erased.mockImplementation((rows) => rows.filter((r) => r.event_id !== 'erased'));
    const result = await port().countDataset({ ...scope, fromMs: NOW - 86_400_000 });
    expect(result).toEqual({
      count: 3,
      atLeast: false,
      hasArchive: true,
      consistency: 'eventual',
      pendingDeliveries: 3,
    });
    // The window reaches the archive as readDataset's does; no row was materialized or decrypted.
    const options = mocks.count.mock.calls[0][0];
    expect(options.eventAtFrom).toBe(NOW - 86_400_000);
    expect(options.tenantKey).toBe('key-a');
    expect(mocks.scan).not.toHaveBeenCalled();
    // Every page went through the erasure and publication filters.
    expect(mocks.erased).toHaveBeenCalled();
    expect(mocks.published).toHaveBeenCalled();
  });

  it('stops at the ceiling and reports the count as a floor', async () => {
    const pages: LogArchiveRecord[][] = [];
    for (let p = 0; p < 100; p++)
      pages.push(Array.from({ length: 128 }, (_, i) => row(`e-${p}-${i}`)));
    deliver(pages);
    const result = await port().countDataset(scope);
    expect(result.count).toBe(LOG_ICEBERG_COUNT_MAX_ROWS);
    expect(result.atLeast).toBe(true);
    // The scan was stopped by the visitor, well before every page was delivered.
    expect(await mocks.count.mock.results[0].value).toEqual({ complete: false });
  });

  it('fails on two rows of one identity with different content, as a read does', async () => {
    deliver([[row('a'), row('a', { payload_hmac: 'b'.repeat(64) })]]);
    await expect(port().countDataset(scope)).rejects.toThrow(
      'log_iceberg_count_identity_collision'
    );
  });

  it('pages the hot rows of the scheduled mode through the same filters before the archive', async () => {
    mocks.countTenant.mockImplementation(async (_scope, onRecords) => {
      await onRecords([row('hot-1'), row('hot-2'), row('expired', { expires_at: NOW - 1 })]);
      await onRecords([row('hot-2')]);
    });
    deliver([[row('cold-1'), row('hot-1')]]);
    const result = await port({ mode: 'scheduled' }).countDataset(scope);
    expect(result).toMatchObject({ count: 3, atLeast: false, hasArchive: true });
    expect(mocks.countTenant).toHaveBeenCalledTimes(1);
    expect(mocks.countTenant.mock.calls[0][0]).toMatchObject({
      tenantId: 'tenant-a',
      tenantKey: 'key-a',
    });
    // The hot pages were not kept: the archive scan still ran after them.
    expect(mocks.count).toHaveBeenCalledTimes(1);
  });

  it('stops at the ceiling inside the hot rows and skips the archive', async () => {
    mocks.countTenant.mockImplementation(async (_scope, onRecords) => {
      for (let p = 0; p < 100; p++) {
        const more = await onRecords(Array.from({ length: 512 }, (_, i) => row(`h-${p}-${i}`)));
        if (more === false) return;
      }
    });
    const result = await port({ mode: 'scheduled' }).countDataset(scope);
    expect(result).toMatchObject({ count: LOG_ICEBERG_COUNT_MAX_ROWS, atLeast: true });
    expect(mocks.count).not.toHaveBeenCalled();
  });

  it('fails once the deadline passes, however many rows the filters drop', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      mocks.erased.mockImplementation(() => []);
      mocks.countTenant.mockImplementation(async (_scope, onRecords) => {
        for (let p = 0; p < 100; p++) {
          vi.advanceTimersByTime(LOG_ICEBERG_COUNT_DEADLINE_MS / 10);
          const more = await onRecords(Array.from({ length: 512 }, (_, i) => row(`h-${p}-${i}`)));
          if (more === false) return;
        }
      });
      await expect(port({ mode: 'scheduled' }).countDataset(scope)).rejects.toThrow(
        'log_iceberg_count_deadline_exceeded'
      );
      expect(mocks.count).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts an empty window as zero without an archive', async () => {
    deliver([]);
    const result = await port().countDataset(scope);
    expect(result).toMatchObject({ count: 0, atLeast: false, hasArchive: false });
  });

  it('counts through the window read on R2 SQL, where no file is scanned', async () => {
    const sql = { query: vi.fn(async () => [] as Record<string, unknown>[]) };
    mocks.scan.mockResolvedValue({ records: [] });
    // R2 SQL embeds the tenant key in SQL, so it must have the archive's exact key format.
    const result = await port({ sql, tenantKey: `t_${'A'.repeat(32)}` }).countDataset(scope);
    expect(result).toMatchObject({ count: 0, atLeast: false, hasArchive: false });
    expect(mocks.count).not.toHaveBeenCalled();
  });

  it('exposes the count as the fourth operation of the query port', () => {
    expect(Object.keys(port()).sort()).toEqual([
      'countDataset',
      'loadProtectedDetail',
      'readDataset',
      'readNewestFirstPage',
    ]);
  });
});
