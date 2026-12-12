import { describe, expect, it, vi } from 'vitest';

interface ScanOptions {
  eventAtFrom?: number;
  providerIngestedAtFrom?: number;
  dataManifestsAddedFrom?: number;
}
const scan = vi.hoisted(() => vi.fn<(options: ScanOptions) => Promise<{ records: never[] }>>());
const lastOptions = (): ScanOptions | undefined => scan.mock.calls.at(-1)?.[0];
vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  readSnapshotRecords: scan,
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

import { createLogIcebergReadPort, LOG_ICEBERG_READ_WINDOW_MARGIN_MS } from '../log-iceberg-read';

const config = {
  mode: 'pipeline',
  localStagingOnly: false,
  tableUuid: 'uuid-1',
  generation: 'g1',
} as never;
function port(env: Record<string, string> = {}) {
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
    config,
    {
      catalog: { loadTable: async () => ({ metadata: { snapshots: [] } }) } as never,
      store: () => ({}) as never,
      tenantKey: async () => 'key-a',
      admin: {
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 0 }),
      } as never,
    }
  );
}
const scope = { tenantId: 'tenant-a', sourceDataset: 'core.audit_log', now: 1_800_000_000_000 };

describe('readDataset passes the window bound to the Pipeline scan', () => {
  it('bounds a windowed read and leaves the response shape unchanged', async () => {
    scan.mockResolvedValue({ records: [] });
    const fromMs = scope.now - 86_400_000;
    const result = await port().readDataset({ ...scope, fromMs, toMs: scope.now });
    expect(result).toMatchObject({ rows: [], hasArchive: false, consistency: 'eventual' });
    const options = lastOptions();
    expect(options?.eventAtFrom).toBe(fromMs);
    expect(options?.providerIngestedAtFrom).toBe(fromMs - LOG_ICEBERG_READ_WINDOW_MARGIN_MS);
    expect(options?.dataManifestsAddedFrom).toBe(fromMs - LOG_ICEBERG_READ_WINDOW_MARGIN_MS);
  });
  it('reads a sender-timestamped dataset in full', async () => {
    scan.mockResolvedValue({ records: [] });
    await port().readDataset({
      ...scope,
      sourceDataset: 'diagnostic.diagnostic_log',
      fromMs: scope.now - 86_400_000,
    });
    expect(lastOptions()).not.toHaveProperty('providerIngestedAtFrom');
    expect(lastOptions()).not.toHaveProperty('dataManifestsAddedFrom');
  });
  it('does not bound reads without a window or by event id', async () => {
    scan.mockResolvedValue({ records: [] });
    await port().readDataset(scope);
    await port().readDataset({ ...scope, fromMs: scope.now - 1000, eventId: 'e1' });
    for (const [options] of scan.mock.calls.slice(-2)) {
      expect(options).not.toHaveProperty('providerIngestedAtFrom');
      expect(options).not.toHaveProperty('dataManifestsAddedFrom');
    }
  });
  it('honours the env margin override and its off switch', async () => {
    scan.mockResolvedValue({ records: [] });
    const fromMs = scope.now - 86_400_000;
    await port({ AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS: '3600000' }).readDataset({
      ...scope,
      fromMs,
    });
    expect(lastOptions()?.providerIngestedAtFrom).toBe(fromMs - 3_600_000);
    await port({ AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS: 'off' }).readDataset({
      ...scope,
      fromMs,
    });
    expect(lastOptions()).not.toHaveProperty('providerIngestedAtFrom');
  });
});
