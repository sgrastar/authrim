import { describe, expect, it, vi } from 'vitest';
import { LOG_ARCHIVE_SCHEMA_VERSION } from '@authrim/ar-lib-logging/iceberg/capabilities';
import { logArchiveTenantBucket } from '@authrim/ar-lib-logging/iceberg';

vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  readSnapshotNewestFirst: () => Promise.reject(new Error('the file reader must not run')),
  readSnapshotRecords: () => Promise.reject(new Error('the file reader must not run')),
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
    created_s: Math.floor(body.at / 1000),
  }),
  decryptProtectedLogIcebergDetail: async ({ record }: { record: { event_id: string } }) => ({
    event: record.event_id,
  }),
}));

import {
  LogIcebergSnapshotExpiredError,
  archiveColdSqlSource,
  createLogIcebergReadPort,
} from '../log-iceberg-read';
import { DAY_MS, encodeColdDayMarkerKey, runsVersion } from '../log-iceberg-cold-read';

const TENANT_KEY = `t_${'A'.repeat(32)}`;
const D0 = 1_792_972_800_000; // a UTC midnight
const config = {
  mode: 'pipeline',
  localStagingOnly: false,
  tableUuid: 'hot-u',
  generation: 'g',
  accountId: 'a'.repeat(32),
  bucket: 'hot-bucket',
  namespace: 'authrim',
  table: 'logs_v1',
};
const row = (id: string, at: number) => ({
  schema_version: LOG_ARCHIVE_SCHEMA_VERSION,
  storage_generation: 'g',
  event_id: id,
  tenant_key: TENANT_KEY,
  source_dataset: 'core.audit_log',
  log_type: 'a',
  event_at: at,
  ingested_at: at,
  expires_at: null,
  action: null,
  result: null,
  severity: null,
  reason_code: null,
  request_id: null,
  subject_id: null,
  client_id: null,
  resource_id: null,
  detail_ciphertext: 'c',
  detail_key_version: '1',
  payload_hmac: 'a'.repeat(64),
});
const coldRow = (id: string, at: number) => ({
  ...row(id, at),
  event_at: new Date(at).toISOString(),
});

/** Completed days: one UTC midnight each. Hot answers the integer SQL, cold the timestamp SQL. */
function setup(
  completeDays: number[],
  hotRows: ReturnType<typeof row>[],
  coldRows: ReturnType<typeof coldRow>[],
  verify?: () => Promise<void>
) {
  const hot = vi.fn(async (_sql: string) => hotRows as Record<string, unknown>[]);
  const cold = vi.fn(async (_sql: string) => coldRows as Record<string, unknown>[]);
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
    config as never,
    {
      catalog: {
        loadTable: async () => ({ metadata: { snapshots: [{ 'snapshot-id': 7 }] } }),
      } as never,
      store: () => ({}) as never,
      tenantKey: async () => TENANT_KEY,
      sql: { query: hot },
      coldSql: {
        client: { query: cold },
        namespace: 'cold_ns',
        table: 'cold_logs',
        tableUuid: 'cold-u',
        ...(verify ? { verify } : {}),
      },
      admin: {
        query: async () => completeDays.map((day) => ({ state_key: encodeColdDayMarkerKey(day) })),
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 0 }),
      } as never,
    }
  );
  return { port, hot, cold };
}
const scope = { tenantId: 'tenant-a', sourceDataset: 'core.audit_log', now: 1_800_000_000_000 };
const page = {
  ...scope,
  limit: 10,
  timestamp: { column: 'created_at', unit: 'milliseconds' as const },
};
const version = (days: number[]) =>
  `r2sql.${runsVersion(
    days.map((day) => ({ from: day, to: day + DAY_MS })),
    0,
    Number.MAX_SAFE_INTEGER
  )}`;

describe('R2 SQL reads the hot and the cold table', () => {
  it('reads the newest hot part, then the completed day from the cold table (bucket + timestamp)', async () => {
    const { port, hot, cold } = setup(
      [D0],
      [row('h1', D0 + 2 * DAY_MS)],
      [coldRow('c1', D0 + 1000)]
    );
    const result = await port.readNewestFirstPage({ ...page, limit: 5 });
    expect(result?.rows.map((r) => r.id)).toEqual(['h1', 'c1']);
    expect(result?.snapshotId).toBe(version([D0]));
    const bucket = await logArchiveTenantBucket(TENANT_KEY);
    const coldSql = cold.mock.calls[0][0];
    expect(coldSql).toContain('FROM cold_ns.cold_logs');
    expect(coldSql).toContain(`tenant_bucket = ${bucket}`);
    expect(coldSql).toContain(`event_at >= TIMESTAMP '${new Date(D0).toISOString()}'`);
    const hotSql = hot.mock.calls[0][0];
    expect(hotSql).toContain('FROM authrim.logs_v1');
    expect(hotSql).not.toContain('tenant_bucket');
    expect(hotSql).toContain(`event_at >= ${D0 + DAY_MS}`);
  });

  it('skips the cold table while the hot part fills the page', async () => {
    const { port, cold } = setup(
      [D0],
      [row('h2', D0 + 3 * DAY_MS), row('h1', D0 + 2 * DAY_MS)],
      [coldRow('c1', D0 + 1000)]
    );
    const result = await port.readNewestFirstPage({ ...page, limit: 1 });
    expect(result?.rows.map((r) => r.id)).toEqual(['h2']);
    expect(result?.hasMore).toBe(true);
    expect(cold).not.toHaveBeenCalled();
  });

  it('answers 410 when the completed days changed, or the cursor is another engine’s', async () => {
    const { port } = setup([D0], [], []);
    for (const snapshotId of ['0', 'c1.-.-.x', '12345', version([D0, D0 + DAY_MS])])
      await expect(port.readNewestFirstPage({ ...page, snapshotId })).rejects.toBeInstanceOf(
        LogIcebergSnapshotExpiredError
      );
    await expect(
      port.readNewestFirstPage({ ...page, snapshotId: version([D0]) })
    ).resolves.toMatchObject({ snapshotId: version([D0]) });
  });

  it('reads a window from both tables and counts it from the rows', async () => {
    const { port, hot, cold } = setup([D0], [row('h1', D0 + 2 * DAY_MS)], [coldRow('c1', D0 + 5)]);
    const result = await port.readDataset({ ...scope, fromMs: D0 - 1, toMs: D0 + 3 * DAY_MS });
    expect(result.rows.map((r) => r.id).sort()).toEqual(['c1', 'h1']);
    expect(hot).toHaveBeenCalled();
    expect(cold).toHaveBeenCalled();
    const count = await port.countDataset({ ...scope, fromMs: D0 - 1, toMs: D0 + 3 * DAY_MS });
    expect(count.count).toBe(2);
  });

  it('looks for an event in the hot table first, and only then in the completed days', async () => {
    const found = setup([D0], [row('e', D0 + 2 * DAY_MS)], [coldRow('e', D0 + 5)]);
    await found.port.loadProtectedDetail({ ...scope, eventId: 'e' });
    expect(found.cold).not.toHaveBeenCalled();
    const missing = setup([D0], [], [coldRow('e', D0 + 5)]);
    await missing.port.loadProtectedDetail({ ...scope, eventId: 'e' });
    expect(missing.cold).toHaveBeenCalledTimes(1);
  });

  it('reads the hot table alone while no day is complete', async () => {
    const { port, cold } = setup([], [row('h1', D0)], []);
    const result = await port.readNewestFirstPage({ ...page });
    expect(result?.rows.map((r) => r.id)).toEqual(['h1']);
    expect(cold).not.toHaveBeenCalled();
  });
});

describe('the cold table identity', () => {
  it('is proven before the first cold query, and a failed proof stops the read', async () => {
    const order: string[] = [];
    const ok = setup([D0], [], [coldRow('c1', D0 + 5)], async () => {
      order.push('verify');
    });
    ok.cold.mockImplementation(async () => {
      order.push('query');
      return [coldRow('c1', D0 + 5)] as Record<string, unknown>[];
    });
    await ok.port.readNewestFirstPage({ ...page });
    expect(order[0]).toBe('verify');
    const bad = setup([D0], [], [coldRow('c1', D0 + 5)], async () => {
      throw new Error('log_archive_cold_table_changed');
    });
    await expect(bad.port.readNewestFirstPage({ ...page })).rejects.toThrow(
      'log_archive_cold_table_changed'
    );
    expect(bad.cold).not.toHaveBeenCalled();
    // The hot-only part of a read never needs the proof.
    const hotOnly = setup([D0], [row('h', D0 + 2 * DAY_MS)], [], async () => {
      throw new Error('must not run');
    });
    await expect(hotOnly.port.readNewestFirstPage({ ...page, limit: 1 })).resolves.toBeTruthy();
  });
});

describe('the cold R2 SQL source', () => {
  const coldEnv = {
    AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: 'b'.repeat(32),
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: 'cold-bucket',
    AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: `https://catalog.cloudflarestorage.com/${'b'.repeat(32)}/cold-bucket`,
    AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: `${'b'.repeat(32)}_cold-bucket`,
    AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: 'cold_ns',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE: 'cold_logs',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: 'cold-u',
    AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: 'f',
    LOG_ARCHIVE_COLD: {},
    LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'w',
  };
  it('is absent without a cold archive, needs a token, and prefers its own', () => {
    expect(archiveColdSqlSource({})).toBeUndefined();
    expect(() => archiveColdSqlSource(coldEnv as never)).toThrow(
      'log_iceberg_r2_sql_credentials_unavailable'
    );
    for (const tokens of [
      { LOG_ARCHIVE_R2_SQL_READ_TOKEN: 'hot' },
      { LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN: 'cold' },
    ])
      expect(archiveColdSqlSource({ ...coldEnv, ...tokens })).toMatchObject({
        namespace: 'cold_ns',
        table: 'cold_logs',
        tableUuid: 'cold-u',
      });
  });
});
