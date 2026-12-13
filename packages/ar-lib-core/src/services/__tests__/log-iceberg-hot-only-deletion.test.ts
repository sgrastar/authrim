import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLogIcebergConfig } from '../log-iceberg-config';
import { emitLogIcebergRow } from '../log-iceberg-emitter';
import { eraseLogIcebergSubject } from '../log-iceberg-subject-erasure';
import {
  LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE,
  expireLogIcebergHotOnlyRecords,
  purgeLogIcebergHotOnlyTenants,
  requestLogIcebergHotOnlyTenantPurge,
  runLogIcebergHotOnlyExpiry,
  runLogIcebergHotOnlyTenantPurge,
} from '../log-iceberg-hot-only-deletion';
import { TenantBackupMutationDeferredError } from '../tenant-portability/covered-mutation';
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
const SUBJECT = '008fdf61-b30f-4b8a-97a5-16b9c5c8bdbd';
const OTHER_SUBJECT = '7d0c1a52-6f3e-4b8a-9c2d-1e5f4a3b2c1d';

const dispose: (() => void)[] = [];
afterEach(() => {
  dispose.splice(0).forEach((close) => close());
  vi.unstubAllGlobals();
});

async function fixture(kind: 'hot_only' | 'local_staging' = 'hot_only') {
  const f = await logProducerFixture('scheduled');
  dispose.push(() => f.close());
  const env = {
    ...f.env,
    LOG_ARCHIVE_WRITER: undefined,
    ...(kind === 'hot_only'
      ? { AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled', ISSUER_URL: 'https://auth.example.test' }
      : { AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY: 'true', ISSUER_URL: 'http://localhost:8787' }),
  };
  for (const name of REMOTE_KEYS) delete env[name];
  if (kind === 'hot_only') {
    delete env.AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS;
    delete env.AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES;
  }
  const config = resolveLogIcebergConfig(env);
  const write = (
    tenantId: string,
    id: string,
    expiresAt: number | null,
    subjectId?: string
  ): Promise<unknown> =>
    emitLogIcebergRow(env, {
      tenantId,
      sourceDataset: subjectId ? 'pii.pii_log' : 'core.operational_logs',
      logType: subjectId ? 'pii' : 'operational',
      eventAt: f.now - 1000,
      ingestedAt: f.now - 1000,
      expiresAt,
      ...(subjectId ? { overview: { subject_id: subjectId } } : {}),
      row: { id, tenant_id: tenantId, action: 'hot.write', metadata_json: 'private' },
    });
  const records = () =>
    f.db
      .prepare(
        "SELECT tenant_id,event_id FROM log_iceberg_records WHERE record_kind='record' ORDER BY tenant_id,event_id"
      )
      .all()
      .map((row) => `${String(row.tenant_id)}/${String(row.event_id)}`);
  const receipts = () =>
    f.db
      .prepare(
        "SELECT state,COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt' GROUP BY state ORDER BY state"
      )
      .all()
      .map((row) => `${String(row.state)}:${Number(row.n)}`);
  return { ...f, env, config, write, records, receipts };
}

describe('hot-only expiry', () => {
  it('deletes only records whose expiry has passed, keeps records with none, and tombstones their receipts', async () => {
    const f = await fixture();
    const past = Date.now() - 60_000;
    await f.write('tenant-a', 'a-expired', past);
    await f.write('tenant-a', 'a-future', Date.now() + 86_400_000);
    await f.write('tenant-a', 'a-audit', null);
    await f.write('tenant-b', 'b-expired', past);
    expect(f.records()).toEqual([
      'tenant-a/a-audit',
      'tenant-a/a-expired',
      'tenant-a/a-future',
      'tenant-b/b-expired',
    ]);
    expect(await runLogIcebergHotOnlyExpiry(f.env)).toEqual({
      removed: 2,
      failed: 0,
      deferred: 0,
      complete: true,
    });
    expect(f.records()).toEqual(['tenant-a/a-audit', 'tenant-a/a-future']);
    expect(f.receipts()).toEqual(['erased:2', 'staged:2']);
    // Idempotent; a late retry of an expired event is not written again.
    expect(await runLogIcebergHotOnlyExpiry(f.env)).toEqual({
      removed: 0,
      failed: 0,
      deferred: 0,
      complete: true,
    });
    await f.write('tenant-a', 'a-expired', past).catch(() => undefined);
    expect(f.records()).toEqual(['tenant-a/a-audit', 'tenant-a/a-future']);
  });

  it('keeps a tenant whose backup permit is deferred and still expires the others', async () => {
    const f = await fixture();
    const past = Date.now() - 60_000;
    await f.write('tenant-a', 'a-expired', past);
    await f.write('tenant-b', 'b-expired', past);
    const admin = f.env.DB_ADMIN as never;
    const result = await expireLogIcebergHotOnlyRecords(f.config, {
      admin,
      cover: async (tenantId, run) => {
        if (tenantId === 'tenant-a') throw new TenantBackupMutationDeferredError();
        return run();
      },
    });
    expect(result).toEqual({ removed: 1, failed: 0, deferred: 1, complete: false });
    expect(f.records()).toEqual(['tenant-a/a-expired']);
  });

  it('is refused outside hot-only: local staging and the remote archive keep their own lifecycle', async () => {
    const local = await fixture('local_staging');
    await local.write('tenant-a', 'local-expired', Date.now() - 60_000);
    const ports = {
      admin: local.env.DB_ADMIN as never,
      cover: <T>(_: string, run: () => Promise<T>) => run(),
    };
    await expect(expireLogIcebergHotOnlyRecords(local.config, ports)).rejects.toThrow(
      'log_iceberg_hot_only_required'
    );
    await expect(purgeLogIcebergHotOnlyTenants(local.config, ports)).rejects.toThrow(
      'log_iceberg_hot_only_required'
    );
    await expect(
      requestLogIcebergHotOnlyTenantPurge(local.config, local.env.DB_ADMIN as never, 'tenant-a')
    ).rejects.toThrow('log_iceberg_hot_only_required');
    await expect(runLogIcebergHotOnlyExpiry(local.env)).rejects.toThrow(
      'log_iceberg_hot_only_required'
    );
    expect(local.records()).toEqual(['tenant-a/local-expired']);
  });
});

describe('hot-only tenant purge', () => {
  it('deletes every record of the requested tenant only, once, and completes the request', async () => {
    const f = await fixture();
    for (let i = 0; i < 40; i++)
      await f.write('tenant-a', `a-${String(i).padStart(2, '0')}`, i % 2 ? null : Date.now() + 1e9);
    await f.write('tenant-b', 'b-kept', null);
    const admin = f.env.DB_ADMIN as never;
    expect(await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a')).toBe(1);
    expect(await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a')).toBe(0);
    const request = () =>
      f.db
        .prepare('SELECT tenant_id,status,purge_state FROM admin_jobs WHERE job_type=?')
        .all(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE);
    expect(request()).toEqual([
      { tenant_id: 'tenant-a', status: 'pending', purge_state: 'requested' },
    ]);
    expect(await runLogIcebergHotOnlyTenantPurge(f.env)).toEqual({
      removed: 40,
      failed: 0,
      deferred: 0,
      completed: 1,
      complete: true,
    });
    expect(f.records()).toEqual(['tenant-b/b-kept']);
    expect(request()).toEqual([
      { tenant_id: 'tenant-a', status: 'completed', purge_state: 'completed' },
    ]);
    expect(f.receipts()).toEqual(['erased:40', 'staged:1']);
    expect(await runLogIcebergHotOnlyTenantPurge(f.env)).toEqual({
      removed: 0,
      failed: 0,
      deferred: 0,
      completed: 0,
      complete: true,
    });
  });

  it('keeps a request open while the permit is refused and finishes it on a later run', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'a-1', null);
    const admin = f.env.DB_ADMIN as never;
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    let refuse = true;
    const ports = {
      admin,
      cover: async <T>(_: string, run: () => Promise<T>) => {
        if (refuse) throw new TenantBackupMutationDeferredError();
        return run();
      },
    };
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports)).toMatchObject({
      removed: 0,
      failed: 0,
      deferred: 1,
      complete: false,
    });
    expect(f.records()).toEqual(['tenant-a/a-1']);
    refuse = false;
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports)).toMatchObject({
      removed: 1,
      completed: 1,
      complete: true,
    });
    expect(f.records()).toEqual([]);
  });
});

describe('hot-only subject erasure', () => {
  it('physically deletes the subject and completes, keeping the deny for later writes', async () => {
    const f = await fixture();
    for (let i = 0; i < 40; i++) await f.write('tenant-a', `pii-${i}`, null, SUBJECT);
    await f.write('tenant-a', 'pii-other', null, OTHER_SUBJECT);
    await f.write('tenant-a', 'plain', null);
    const input = {
      tenantId: 'tenant-a',
      sourceDataset: 'pii.pii_log' as const,
      subjectId: SUBJECT,
    };
    expect(await eraseLogIcebergSubject(f.env, input)).toEqual({ complete: true, removed: 40 });
    expect(f.records()).toEqual(['tenant-a/pii-other', 'tenant-a/plain']);
    expect(
      f.db
        .prepare(
          "SELECT state,removed_count FROM log_iceberg_governance WHERE governance_kind='subject_erasure'"
        )
        .all()
    ).toEqual([{ state: 'completed', removed_count: 40 }]);
    // The deny stays: the subject cannot be written again, and a repeat is complete at once.
    await f.write('tenant-a', 'pii-late', null, SUBJECT);
    expect(f.records()).toEqual(['tenant-a/pii-other', 'tenant-a/plain']);
    expect(await eraseLogIcebergSubject(f.env, input)).toEqual({ complete: true, removed: 40 });
    expect(f.objects.size).toBe(0);
  });

  it('keeps local staging as it was: a durable deny, no deletion, never complete', async () => {
    const f = await fixture('local_staging');
    await f.write('tenant-a', 'pii-1', f.now + 86_400_000, SUBJECT);
    expect(
      await eraseLogIcebergSubject(f.env, {
        tenantId: 'tenant-a',
        sourceDataset: 'pii.pii_log',
        subjectId: SUBJECT,
      })
    ).toEqual({ complete: false, removed: 0 });
    expect(f.records()).toEqual(['tenant-a/pii-1']);
    expect(
      f.db
        .prepare("SELECT state FROM log_iceberg_governance WHERE governance_kind='subject_erasure'")
        .all()
    ).toEqual([{ state: 'pending' }]);
  });
});
