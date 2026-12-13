import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLogIcebergConfig } from '../log-iceberg-config';
import { emitLogIcebergRow, prepareLogIcebergRowWrite } from '../log-iceberg-emitter';
import { eraseLogIcebergSubject, eraseLogIcebergSubjectPage } from '../log-iceberg-subject-erasure';
import {
  LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE,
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

  it('rotates through the tenants, so tenants that stay deferred cannot starve a later one', async () => {
    const f = await fixture();
    const past = Date.now() - 60_000;
    const tenants = Array.from({ length: 10 }, (_, i) => `tenant-${String(i).padStart(2, '0')}`);
    for (const [i, tenantId] of tenants.entries())
      f.db
        .prepare(
          `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,tenant_key,source_dataset,event_id,state,event_at,expires_at,payload_hmac,created_at)
           VALUES(?,'record',?,?,'core.operational_logs',?,'published',?,?,?,?)`
        )
        .run(
          String(i).padStart(64, 'a'),
          tenantId,
          `key-${tenantId}`,
          `e-${i}`,
          past,
          past,
          'b'.repeat(64),
          past
        );
    const visits: string[] = [];
    const ports = {
      admin: f.env.DB_ADMIN as never,
      cover: async <T>(tenantId: string, run: () => Promise<T>) => {
        visits.push(tenantId);
        // The first eight tenant IDs stay deferred for good.
        if (tenants.indexOf(tenantId) < 8) throw new TenantBackupMutationDeferredError();
        return run();
      },
    };
    expect(await expireLogIcebergHotOnlyRecords(f.config, ports)).toEqual({
      removed: 0,
      failed: 0,
      deferred: 8,
      complete: false,
    });
    expect(visits).toEqual(tenants.slice(0, 8));
    visits.length = 0;
    // The next run starts after the last tenant visited: the ninth and tenth are reached.
    expect(await expireLogIcebergHotOnlyRecords(f.config, ports)).toMatchObject({
      removed: 2,
      deferred: 6,
      complete: false,
    });
    expect(visits).toEqual([...tenants.slice(8), ...tenants.slice(0, 6)]);
    expect(f.records()).toEqual(tenants.slice(0, 8).map((tenantId, i) => `${tenantId}/e-${i}`));
    expect(
      f.db
        .prepare('SELECT tenant_id,cursor_json FROM admin_jobs WHERE job_type=?')
        .all(LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE)
    ).toEqual([{ tenant_id: 'platform', cursor_json: JSON.stringify({ after: 'tenant-05' }) }]);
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

describe('hot-only tenant purge fence', () => {
  it('keeps a purged tenant out for good: a late write with a fresh event id stores nothing', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'a-1', null);
    await f.write('tenant-b', 'b-1', null);
    const admin = f.env.DB_ADMIN as never;
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    // Requested, not yet run: already fenced.
    await f.write('tenant-a', 'a-requested', null);
    expect(f.records()).toEqual(['tenant-a/a-1', 'tenant-b/b-1']);
    expect(await runLogIcebergHotOnlyTenantPurge(f.env)).toMatchObject({
      completed: 1,
      complete: true,
    });
    // Completed: still fenced, and the next run finds nothing to do.
    await f.write('tenant-a', 'a-late', null);
    await f.write('tenant-b', 'b-2', null);
    expect(f.records()).toEqual(['tenant-b/b-1', 'tenant-b/b-2']);
    // A co-committed write that requires its record: both record statements are refused (on an
    // engine that checks `expectedRowsAffected`, D1 and PostgreSQL, the whole batch rolls back).
    const prepared = await prepareLogIcebergRowWrite(
      f.env,
      f.env.DB_ADMIN as never,
      {
        tenantId: 'tenant-a',
        sourceDataset: 'core.operational_logs',
        logType: 'operational',
        eventAt: f.now,
        ingestedAt: f.now,
        expiresAt: null,
        row: { id: 'a-co-commit', tenant_id: 'tenant-a', action: 'hot.write', metadata_json: 'x' },
      },
      undefined,
      { requireRecordWritten: true }
    );
    expect(prepared.statements.map((statement) => statement.expectedRowsAffected)).toEqual([1, 1]);
    const results = await (
      f.env.DB_ADMIN as { batch(s: unknown[]): Promise<{ rowsAffected: number }[]> }
    ).batch(prepared.statements);
    expect(results.map((result) => result.rowsAffected)).toEqual([0, 0]);
    expect(f.records()).toEqual(['tenant-b/b-1', 'tenant-b/b-2']);
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE tenant_id='tenant-a' AND record_kind='event_receipt' AND state='staged'"
        )
        .get()
    ).toEqual({ n: 0 });
  });

  it('completes a purge only after the write fence grace has passed since its request', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'a-1', null);
    const admin = f.env.DB_ADMIN as never;
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    const ports = (fenceGraceMs: number) => ({
      admin,
      cover: <T>(_: string, run: () => Promise<T>) => run(),
      fenceGraceMs,
    });
    // Within the grace: the records go, the request stays open and is revisited.
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports(3_600_000))).toEqual({
      removed: 1,
      failed: 0,
      deferred: 0,
      completed: 0,
      complete: false,
    });
    expect(f.records()).toEqual([]);
    const state = () =>
      f.db
        .prepare('SELECT purge_state FROM admin_jobs WHERE job_type=?')
        .all(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE);
    expect(state()).toEqual([{ purge_state: 'requested' }]);
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports(3_600_000))).toMatchObject({
      completed: 0,
      complete: false,
    });
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports(0))).toMatchObject({
      completed: 1,
      complete: true,
    });
    expect(state()).toEqual([{ purge_state: 'completed' }]);
  });
});

describe('hot-only subject erasure', () => {
  it('completes an erasure only after the write fence grace has passed since its deny', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'pii-1', null, SUBJECT);
    const unused = () => {
      throw new Error('hot_only_must_not_reach_the_archive');
    };
    const erase = (fenceGraceMs: number) =>
      eraseLogIcebergSubjectPage(
        f.config,
        {
          admin: f.env.DB_ADMIN as never,
          catalog: { loadTable: unused, commit: unused },
          store: unused,
          fenceGraceMs,
        },
        {
          tenantId: 'tenant-a',
          sourceDataset: 'pii.pii_log',
          subjectId: SUBJECT,
          tenantKey: 'key-a',
        }
      );
    expect(await erase(3_600_000)).toEqual({ complete: false, removed: 1 });
    expect(f.records()).toEqual([]);
    expect(
      f.db
        .prepare("SELECT state FROM log_iceberg_governance WHERE governance_kind='subject_erasure'")
        .all()
    ).toEqual([{ state: 'pending' }]);
    expect(await erase(0)).toEqual({ complete: true, removed: 1 });
  });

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
