import { describe, expect, it, vi } from 'vitest';
import { LOG_ARCHIVE_SCHEMA_VERSION } from '@authrim/ar-lib-logging/iceberg/capabilities';

const files = vi.hoisted(() => ({
  newestFirst: vi.fn(() => Promise.reject(new Error('the file reader must not run'))),
  window: vi.fn(() => Promise.reject(new Error('the file reader must not run'))),
}));
vi.mock('@authrim/ar-lib-logging/iceberg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-logging/iceberg')>()),
  readSnapshotNewestFirst: files.newestFirst,
  readSnapshotRecords: files.window,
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
}));

import {
  archiveQueryEngine,
  archiveSqlClient,
  createLogIcebergReadPort,
} from '../log-iceberg-read';

const TENANT_KEY = `t_${'A'.repeat(32)}`;
const config = {
  mode: 'pipeline',
  localStagingOnly: false,
  tableUuid: 'u',
  generation: 'g',
  accountId: 'a'.repeat(32),
  bucket: 'demo-log-archive',
  namespace: 'authrim',
  table: 'logs_v1',
};
const archiveRow = (id: string, at: number, tenant = TENANT_KEY) => ({
  schema_version: LOG_ARCHIVE_SCHEMA_VERSION,
  storage_generation: 'g',
  event_id: id,
  tenant_key: tenant,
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
function port(query: (sql: string) => Promise<Record<string, unknown>[]>) {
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
    config as never,
    {
      catalog: {
        loadTable: async () => ({
          metadata: { 'current-snapshot-id': 42, snapshots: [{ 'snapshot-id': 42 }] },
        }),
      } as never,
      store: () => ({}) as never,
      tenantKey: async () => TENANT_KEY,
      sql: { query },
      admin: {
        queryOne: async (sql: string) => (sql.includes('iceberg_watermark') ? null : { count: 0 }),
      } as never,
    }
  );
}
const input = {
  tenantId: 'tenant-a',
  sourceDataset: 'core.audit_log',
  now: 1_800_000_000_000,
  limit: 2,
  timestamp: { column: 'created_at', unit: 'milliseconds' as const },
};

describe('log archive read through R2 SQL', () => {
  it('pages newest first without opening any data file, and never expires a cursor', async () => {
    const query = vi.fn(async () => [
      archiveRow('c', 300),
      archiveRow('b', 200),
      archiveRow('a', 100),
    ]);
    // A cursor from a snapshot that no longer exists must not raise the expiry error here.
    const result = await port(query).readNewestFirstPage({
      ...input,
      after: { at: 400, id: 'z' },
      snapshotId: '0',
    });
    expect(result).toMatchObject({
      hasMore: true,
      last: { at: 200, id: 'b' },
      consistency: 'eventual',
      snapshotId: '0',
      filesRead: 0,
      filesTotal: 0,
    });
    expect(result?.rows.map((r) => r.id)).toEqual(['c', 'b']);
    expect(files.newestFirst).not.toHaveBeenCalled();
    const sql = (query.mock.calls[0] as unknown as [string])[0];
    expect(sql).toContain(`tenant_key = '${TENANT_KEY}'`);
    expect(sql).toContain("(event_at < 400 OR (event_at = 400 AND event_id < 'z'))");
  });

  it('reads a window through R2 SQL too (readDataset)', async () => {
    const query = vi.fn(async () => [archiveRow('a', 100)]);
    const result = await port(query).readDataset({
      tenantId: 'tenant-a',
      sourceDataset: 'core.audit_log',
      now: 1_800_000_000_000,
      fromMs: 50,
      toMs: 500,
    });
    expect(result.rows.map((r) => r.id)).toEqual(['a']);
    expect(result.hasArchive).toBe(true);
    expect(files.window).not.toHaveBeenCalled();
    expect((query.mock.calls[0] as unknown as [string])[0]).toContain(
      'event_at >= 50 AND event_at < 501'
    );
  });

  it('refuses a row of another tenant even when the engine returns one', async () => {
    const query = vi.fn(async () => [
      archiveRow('a', 100),
      archiveRow('x', 90, `t_${'B'.repeat(32)}`),
    ]);
    await expect(port(query).readNewestFirstPage(input)).rejects.toMatchObject({
      reason: 'response_invalid',
    });
  });
});

describe('archive query engine selection', () => {
  const remote = config as never;
  it('defaults to the current reader and ignores unknown values', async () => {
    expect(await archiveQueryEngine({})).toBe('current');
    expect(
      await archiveQueryEngine({ AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'surprise' } as never)
    ).toBe('current');
    expect(await archiveSqlClient({}, remote)).toBeUndefined();
  });

  it('builds a client only for r2_sql, and fails loudly without its token', async () => {
    const env = { AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql' } as never;
    expect(await archiveQueryEngine(env)).toBe('r2_sql');
    await expect(archiveSqlClient(env, remote)).rejects.toThrow(
      'log_iceberg_r2_sql_credentials_unavailable'
    );
    const withToken = { ...(env as object), LOG_ARCHIVE_R2_SQL_READ_TOKEN: 'tok' } as never;
    expect(await archiveSqlClient(withToken, remote)).toBeDefined();
  });

  it('never uses R2 SQL for a local-staging-only archive', async () => {
    const env = {
      AUTHRIM_LOG_ARCHIVE_QUERY_ENGINE: 'r2_sql',
      LOG_ARCHIVE_R2_SQL_READ_TOKEN: 'tok',
    } as never;
    expect(await archiveSqlClient(env, { localStagingOnly: true } as never)).toBeUndefined();
  });
});
