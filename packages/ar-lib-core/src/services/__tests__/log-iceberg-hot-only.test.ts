import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertLogIcebergRemoteConfig, resolveLogIcebergConfig } from '../log-iceberg-config';
import { emitLogIcebergRow, prepareLogIcebergRowWrite } from '../log-iceberg-emitter';
import { countLogIcebergDataset, readLogIcebergDataset } from '../log-iceberg-read';
import { exportLogIcebergBatch } from '../log-iceberg-export';
import { createLogIcebergCatalog } from '../log-iceberg-catalog';
import { probeLogIcebergReadiness } from '../log-iceberg-readiness';
import { prepareLogIcebergRetentionScope } from '../log-iceberg-retention-scope';
import { adminAuditReceiptStatement, confirmAdminAuditReceipt } from '../admin-audit-receipts';
import { logProducerFixture } from './log-iceberg-producer-fixture';

vi.mock('@authrim/ar-lib-logging/iceberg/capabilities', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg/capabilities')>()),
  LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
}));

const REMOTE_KEYS = [
  'AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID',
  'AUTHRIM_LOG_ARCHIVE_BUCKET',
  'AUTHRIM_LOG_ARCHIVE_CATALOG_URI',
  'AUTHRIM_LOG_ARCHIVE_WAREHOUSE',
  'AUTHRIM_LOG_ARCHIVE_NAMESPACE',
  'AUTHRIM_LOG_ARCHIVE_TABLE',
  'AUTHRIM_LOG_ARCHIVE_TABLE_UUID',
  'AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT',
] as const;

const dispose: (() => void)[] = [];
afterEach(() => {
  dispose.splice(0).forEach((close) => close());
  vi.unstubAllGlobals();
});

async function hotOnlyFixture(options: { separateAdmin?: boolean } = {}) {
  const f = await logProducerFixture('scheduled', options);
  dispose.push(() => f.close());
  const env = {
    ...f.env,
    LOG_ARCHIVE_WRITER: undefined,
    AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
    ISSUER_URL: 'https://auth.example.test',
  };
  for (const name of [
    ...REMOTE_KEYS,
    'AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS',
    'AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES',
  ] as const)
    delete env[name];
  return { ...f, env, hot: resolveLogIcebergConfig(env) };
}

describe('AUTHRIM_LOG_ARCHIVE_HOT_ONLY configuration', () => {
  it('yields the no-archive shape for a non-localhost deployment, with no export or retention', async () => {
    const f = await hotOnlyFixture();
    expect(f.hot).toEqual({
      mode: 'scheduled',
      localStagingOnly: true,
      hotOnly: true,
      generation: f.config.generation,
      schemaVersion: 1,
      activatedAt: f.config.activatedAt,
      dbRetentionDays: null,
      exportIntervalMinutes: null,
      accountId: null,
      bucket: null,
      catalogUri: null,
      warehouse: null,
      namespace: null,
      table: null,
      tableUuid: null,
      physicalFingerprint: null,
    });
    // The issuer plays no part: the mode is an explicit deployment choice.
    expect(resolveLogIcebergConfig({ ...f.env, ISSUER_URL: undefined })).toMatchObject({
      hotOnly: true,
    });
  });

  it('fails closed on every mixture and on a value other than enabled', async () => {
    const f = await hotOnlyFixture();
    const overrides: Record<string, string>[] = [
      { AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'true' },
      { AUTHRIM_LOG_ARCHIVE_HOT_ONLY: '' },
      { AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'ENABLED' },
      { AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline' },
      { AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY: 'true', ISSUER_URL: 'http://localhost:8787' },
      { AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7' },
      { AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '10' },
      ...REMOTE_KEYS.map((name) => ({ [name]: String(f.config[remoteField(name)]) })),
    ];
    for (const override of overrides)
      expect(
        () => resolveLogIcebergConfig({ ...f.env, ...override }),
        JSON.stringify(override)
      ).toThrow('log_iceberg_configuration_invalid');
    // The shared generation/schema/activation checks still apply.
    for (const override of [
      { AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: 'short' },
      { AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '2' },
      { AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-01-01' },
    ])
      expect(() => resolveLogIcebergConfig({ ...f.env, ...override })).toThrow(
        'log_iceberg_configuration_invalid'
      );
    expect(() =>
      resolveLogIcebergConfig({ ...f.env, AUTHRIM_LOG_ARCHIVE_MODE: undefined })
    ).toThrow('log_iceberg_configuration_required');
  });

  it('keeps the localhost rule of local staging and the remote configuration unchanged', async () => {
    const f = await hotOnlyFixture();
    const local = {
      ...f.env,
      AUTHRIM_LOG_ARCHIVE_HOT_ONLY: undefined,
      AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY: 'true',
      AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
      AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '10',
    };
    expect(() => resolveLogIcebergConfig(local)).toThrow('log_iceberg_configuration_invalid');
    const localConfig = resolveLogIcebergConfig({ ...local, ISSUER_URL: 'http://localhost:8787' });
    expect(localConfig).toMatchObject({ localStagingOnly: true, dbRetentionDays: 7 });
    expect('hotOnly' in localConfig).toBe(false);
    expect(() => assertLogIcebergRemoteConfig(localConfig)).toThrow(
      'log_iceberg_local_cold_archive_not_connected'
    );
    const remote = resolveLogIcebergConfig(
      (await logProducerFixture('scheduled').then((g) => (dispose.push(() => g.db.close()), g))).env
    );
    expect(remote.localStagingOnly).toBeUndefined();
    expect('hotOnly' in remote).toBe(false);
  });
});

function remoteField(name: (typeof REMOTE_KEYS)[number]) {
  return {
    AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: 'accountId',
    AUTHRIM_LOG_ARCHIVE_BUCKET: 'bucket',
    AUTHRIM_LOG_ARCHIVE_CATALOG_URI: 'catalogUri',
    AUTHRIM_LOG_ARCHIVE_WAREHOUSE: 'warehouse',
    AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'namespace',
    AUTHRIM_LOG_ARCHIVE_TABLE: 'table',
    AUTHRIM_LOG_ARCHIVE_TABLE_UUID: 'tableUuid',
    AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: 'physicalFingerprint',
  }[name] as 'accountId';
}

describe('hot-only runtime', () => {
  it('writes and reads encrypted hot rows, never calls out, and refuses every archive operation by name', async () => {
    const f = await hotOnlyFixture();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await emitLogIcebergRow(f.env, {
      tenantId: 'tenant-a',
      sourceDataset: 'core.operational_logs',
      logType: 'operational',
      eventAt: f.now,
      ingestedAt: f.now - 30 * 86400000,
      expiresAt: null,
      row: {
        id: 'hot-event',
        tenant_id: 'tenant-a',
        action: 'hot.write',
        metadata_json: 'private hot payload',
      },
    });
    expect(
      JSON.stringify(
        f.db.prepare("SELECT parts_json FROM log_iceberg_records WHERE record_kind='record'").all()
      )
    ).not.toContain('private hot payload');
    const scope = { tenantId: 'tenant-a', sourceDataset: 'core.operational_logs', now: f.now };
    const result = await readLogIcebergDataset(f.env, scope);
    expect(result).toMatchObject({
      hasArchive: false,
      consistency: 'local_hot_only',
      pendingDeliveries: 0,
    });
    expect(result.rows.map((row) => row.metadata_json)).toEqual(['private hot payload']);
    expect(await countLogIcebergDataset(f.env, scope)).toMatchObject({
      count: 1,
      atLeast: false,
      hasArchive: false,
    });
    for (const refuse of [
      () => exportLogIcebergBatch(f.hot, f.ports),
      async () => createLogIcebergCatalog(f.env, f.hot),
      () =>
        probeLogIcebergReadiness(f.env, {
          attemptId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          startedAt: new Date(f.now).toISOString(),
          deploymentFingerprint: 'dd'.repeat(32),
        }),
    ])
      await expect(refuse()).rejects.toThrow('log_iceberg_hot_only_archive_not_provided');
    // No retention job row: it only serves the remote archive's GC, which never runs here.
    expect(
      await prepareLogIcebergRetentionScope(f.hot, {
        tenantId: 'tenant-a',
        tenantKey: 'key-a',
        sourceDataset: 'core.operational_logs',
      })
    ).toEqual([]);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM admin_jobs').get()?.n).toBe(0);
    expect(f.objects.size).toBe(0);
    expect(f.queueMessages).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('co-commits a prepared write with the business batch and the admin audit receipt', async () => {
    const f = await hotOnlyFixture({ separateAdmin: true });
    f.adminDb.exec('CREATE TABLE business_state(id TEXT NOT NULL PRIMARY KEY,value TEXT NOT NULL)');
    const prepared = await prepareLogIcebergRowWrite(f.env, f.adminAdapter, {
      tenantId: 'tenant-a',
      sourceDataset: 'admin.admin_audit_log',
      logType: 'admin_audit',
      eventAt: f.now,
      expiresAt: null,
      ingestedAt: f.now,
      row: { id: 'audit-hot-1', tenant_id: 'tenant-a', action: 'user.update' },
    });
    await f.adminAdapter.batch([
      { sql: 'INSERT INTO business_state VALUES(?,?)', params: ['b-1', 'value'] },
      ...prepared.statements,
      adminAuditReceiptStatement(prepared.record, 'tenant-a'),
    ]);
    await confirmAdminAuditReceipt(f.adminAdapter, prepared.record, 'tenant-a');
    expect(f.adminDb.prepare('SELECT COUNT(*) AS n FROM admin_jobs').get()?.n).toBe(0);
    expect((await f.rows('admin.admin_audit_log')).map((row) => [row.id, row.action])).toEqual([
      ['audit-hot-1', 'user.update'],
    ]);
  });
});
