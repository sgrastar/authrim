import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLogIcebergConfig } from '../log-iceberg-config';
import { emitLogIcebergRow, prepareLogIcebergRowWrite } from '../log-iceberg-emitter';
import {
  LOG_ICEBERG_HOT_ONLY_LEASE,
  eraseLogIcebergSubject,
  eraseLogIcebergSubjectPage,
  reverifyLogIcebergHotOnlySubjectErasures,
  runLogIcebergHotOnlySubjectErasureReverification,
} from '../log-iceberg-subject-erasure';
import {
  LOG_ICEBERG_HOT_ONLY_EXPIRY_CURSOR_JOB_TYPE,
  LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE,
  LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES,
  LOG_ICEBERG_HOT_ONLY_STRAGGLER_EVENT,
  expireLogIcebergHotOnlyRecords,
  purgeLogIcebergHotOnlyTenants,
  readLogIcebergHotOnlyReverificationOldestAt,
  requestLogIcebergHotOnlyTenantPurge,
  reverifyLogIcebergHotOnlyTenantPurges,
  runLogIcebergHotOnlyExpiry,
  runLogIcebergHotOnlyTenantPurge,
  runLogIcebergHotOnlyTenantPurgeReverification,
} from '../log-iceberg-hot-only-deletion';
import { LogIcebergTableLease, logIcebergDbNow } from '../log-iceberg-lease';
import { createLogIcebergWritePort } from '../log-iceberg-runtime';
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
  /**
   * Takes an event's record and receipt rows out of the store, as if its writer had not committed
   * yet; `commit()` puts them back exactly, bypassing every guard: a writer that was mid-commit
   * when a fence committed and became visible only after the fence completed.
   */
  const holdBack = (eventId: string) => {
    const record = f.db
      .prepare("SELECT * FROM log_iceberg_records WHERE record_kind='record' AND event_id=?")
      .get(eventId) as Record<string, unknown>;
    const receipt = f.db
      .prepare("SELECT * FROM log_iceberg_records WHERE record_kind='event_receipt' AND id=?")
      .get(`event_receipt:${String(record.id)}`) as Record<string, unknown>;
    expect(receipt).toMatchObject({ state: 'staged' });
    const ids = [record.id, receipt.id];
    f.db.prepare('DELETE FROM log_iceberg_records WHERE id IN (?, ?)').run(...ids);
    return {
      commit() {
        for (const row of [receipt, record]) {
          const columns = Object.keys(row);
          f.db
            .prepare(
              `INSERT INTO log_iceberg_records(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`
            )
            .run(...columns.map((column) => row[column]));
        }
      },
    };
  };
  return { ...f, env, config, write, records, receipts, holdBack };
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

describe('hot-only re-verification of completed write fences', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const coverAll = <T>(_: string, run: () => Promise<T>) => run();
  const stragglerEvents = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter((call) => String(call[0]).includes(LOG_ICEBERG_HOT_ONLY_STRAGGLER_EVENT))
      .length;

  it('removes a record that became visible behind a completed tenant purge, keeping it completed', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'a-1', null);
    await f.write('tenant-a', 'a-mid-commit', null);
    await f.write('tenant-b', 'b-1', null);
    const late = f.holdBack('a-mid-commit');
    const admin = f.env.DB_ADMIN as never;
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    expect(await runLogIcebergHotOnlyTenantPurge(f.env)).toMatchObject({
      removed: 1,
      completed: 1,
    });
    // The mid-commit writer becomes visible after the purge completed.
    late.commit();
    expect(f.records()).toEqual(['tenant-a/a-mid-commit', 'tenant-b/b-1']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await runLogIcebergHotOnlyTenantPurgeReverification(f.env)).toEqual({
      verified: 1,
      stragglers: 1,
      failed: 0,
      deferred: 0,
    });
    expect(stragglerEvents(warn)).toBe(1);
    expect(f.records()).toEqual(['tenant-b/b-1']);
    expect(f.receipts()).toEqual(['erased:2', 'staged:1']);
    expect(
      f.db
        .prepare('SELECT status,purge_state FROM admin_jobs WHERE job_type=?')
        .all(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE)
    ).toEqual([{ status: 'completed', purge_state: 'completed' }]);
    // Idempotent: the next visit finds nothing and logs nothing.
    warn.mockClear();
    expect(await runLogIcebergHotOnlyTenantPurgeReverification(f.env)).toEqual({
      verified: 1,
      stragglers: 0,
      failed: 0,
      deferred: 0,
    });
    expect(stragglerEvents(warn)).toBe(0);
  });

  it('removes a copy that became visible behind a completed subject erasure, keeping it completed', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'pii-1', null, SUBJECT);
    await f.write('tenant-a', 'pii-mid-commit', null, SUBJECT);
    await f.write('tenant-a', 'pii-other', null, OTHER_SUBJECT);
    const late = f.holdBack('pii-mid-commit');
    const input = {
      tenantId: 'tenant-a',
      sourceDataset: 'pii.pii_log' as const,
      subjectId: SUBJECT,
    };
    expect(await eraseLogIcebergSubject(f.env, input)).toEqual({ complete: true, removed: 1 });
    late.commit();
    expect(f.records()).toEqual(['tenant-a/pii-mid-commit', 'tenant-a/pii-other']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await runLogIcebergHotOnlySubjectErasureReverification(f.env)).toEqual({
      verified: 1,
      stragglers: 1,
      failed: 0,
      deferred: 0,
    });
    expect(stragglerEvents(warn)).toBe(1);
    expect(f.records()).toEqual(['tenant-a/pii-other']);
    const erasure = () =>
      f.db
        .prepare(
          "SELECT state,removed_count FROM log_iceberg_governance WHERE governance_kind='subject_erasure'"
        )
        .all();
    expect(erasure()).toEqual([{ state: 'completed', removed_count: 2 }]);
    // The erasure still reports complete, and the lease is released.
    expect(await eraseLogIcebergSubject(f.env, input)).toEqual({ complete: true, removed: 2 });
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) AS n FROM admin_coordination_state WHERE namespace='scheduled_task_lease'"
        )
        .get()
    ).toEqual({ n: 0 });
  });

  it('visits every completed fence in rotation, least recently verified first', async () => {
    const f = await fixture();
    const admin = f.env.DB_ADMIN as never;
    const tenants = ['tenant-1', 'tenant-2', 'tenant-3', 'tenant-4', 'tenant-5'];
    for (const tenantId of tenants)
      await requestLogIcebergHotOnlyTenantPurge(f.config, admin, tenantId);
    expect(await purgeLogIcebergHotOnlyTenants(f.config, { admin, cover: coverAll })).toMatchObject(
      { completed: 5 }
    );
    // Distinct past verification times (the database clock has one-second steps on SQLite).
    for (const [i, tenantId] of tenants.entries())
      f.db
        .prepare('UPDATE admin_jobs SET updated_at=? WHERE job_type=? AND tenant_id=?')
        .run(i + 1, LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, tenantId);
    const visits: string[][] = [];
    const run = async () => {
      const visited: string[] = [];
      visits.push(visited);
      return reverifyLogIcebergHotOnlyTenantPurges(f.config, {
        admin,
        cover: (tenantId, work) => {
          visited.push(tenantId);
          return work();
        },
      });
    };
    // One run visits every completed fence once, least recently verified first.
    expect(await run()).toMatchObject({ verified: 5, failed: 0 });
    expect(visits[0]).toEqual(tenants);
    // Each was moved to the back: the next run visits each once again, none twice.
    expect(await run()).toMatchObject({ verified: 5, failed: 0 });
    expect(new Set(visits[1])).toEqual(new Set(tenants));
    expect(visits[1]).toHaveLength(5);

    // The same rotation for completed erasures.
    for (const subject of [SUBJECT, OTHER_SUBJECT])
      expect(
        await eraseLogIcebergSubject(f.env, {
          tenantId: 'tenant-a',
          sourceDataset: 'pii.pii_log',
          subjectId: subject,
        })
      ).toMatchObject({ complete: true });
    f.db
      .prepare(
        "UPDATE log_iceberg_governance SET updated_at=CASE WHEN subject_id=? THEN 1 ELSE 2 END WHERE governance_kind='subject_erasure'"
      )
      .run(OTHER_SUBJECT);
    const erasureVisit = async () => {
      const before = f.db
        .prepare(
          "SELECT subject_id FROM log_iceberg_governance WHERE governance_kind='subject_erasure' ORDER BY updated_at,id LIMIT 1"
        )
        .get() as { subject_id: string };
      await reverifyLogIcebergHotOnlySubjectErasures(f.config, { admin, cover: coverAll });
      return before.subject_id;
    };
    expect(await erasureVisit()).toBe(OTHER_SUBJECT);
    // Both were visited (two per run), and both moved to the back (touched by the database clock).
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) AS n FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND updated_at>2"
        )
        .get()
    ).toEqual({ n: 2 });
  });

  it("keeps requested work and re-verification apart: neither takes the other's turn", async () => {
    const f = await fixture();
    const admin = f.env.DB_ADMIN as never;
    const done = Array.from({ length: 9 }, (_, i) => `tenant-done-${i}`);
    for (const tenantId of done)
      await requestLogIcebergHotOnlyTenantPurge(f.config, admin, tenantId);
    await purgeLogIcebergHotOnlyTenants(f.config, { admin, cover: coverAll });
    await purgeLogIcebergHotOnlyTenants(f.config, { admin, cover: coverAll });
    await f.write('tenant-a', 'open-1', null);
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    const visited: string[] = [];
    const ports = {
      admin,
      cover: <T>(tenantId: string, run: () => Promise<T>) => {
        visited.push(tenantId);
        return run();
      },
    };
    // Re-verification never visits, touches or completes a requested purge.
    expect(await reverifyLogIcebergHotOnlyTenantPurges(f.config, ports)).toMatchObject({
      verified: 9,
    });
    expect(visited).not.toContain('tenant-a');
    expect(f.records()).toEqual(['tenant-a/open-1']);
    // The requested purge is served first by its own call, however many fences are completed.
    visited.length = 0;
    expect(await purgeLogIcebergHotOnlyTenants(f.config, ports)).toMatchObject({
      removed: 1,
      completed: 1,
      complete: true,
    });
    expect(visited).toEqual(['tenant-a']);
  });

  it('moves a failing or deferred fence to the back without changing its state', async () => {
    const f = await fixture();
    const admin = f.env.DB_ADMIN as never;
    for (const tenantId of ['tenant-1', 'tenant-2', 'tenant-3'])
      await requestLogIcebergHotOnlyTenantPurge(f.config, admin, tenantId);
    await purgeLogIcebergHotOnlyTenants(f.config, { admin, cover: coverAll });
    for (const [i, tenantId] of ['tenant-1', 'tenant-2', 'tenant-3'].entries())
      f.db
        .prepare('UPDATE admin_jobs SET updated_at=? WHERE job_type=? AND tenant_id=?')
        .run(i + 1, LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, tenantId);
    expect(
      await reverifyLogIcebergHotOnlyTenantPurges(f.config, {
        admin,
        cover: async (tenantId, work) => {
          if (tenantId === 'tenant-1') throw new TenantBackupMutationDeferredError();
          if (tenantId === 'tenant-2') throw new Error('boom');
          return work();
        },
      })
    ).toEqual({ verified: 1, stragglers: 0, failed: 1, deferred: 1 });
    // All three moved to the back (the database clock), still completed.
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) AS n FROM admin_jobs WHERE job_type=? AND status='completed' AND purge_state='completed' AND updated_at>3"
        )
        .get(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE)
    ).toEqual({ n: 3 });
  });

  /** Completes a purge request for each tenant directly, verified at past times 1, 2, ... */
  const completedPurges = async (
    f: Awaited<ReturnType<typeof fixture>>,
    tenants: readonly string[]
  ) => {
    const admin = f.env.DB_ADMIN as never;
    for (const [i, tenantId] of tenants.entries()) {
      await requestLogIcebergHotOnlyTenantPurge(f.config, admin, tenantId);
      f.db
        .prepare(
          "UPDATE admin_jobs SET status='completed',purge_state='completed',updated_at=? WHERE job_type=? AND tenant_id=?"
        )
        .run(i + 1, LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, tenantId);
    }
  };
  /** A deadline clock: each fence visit takes one tick. */
  const tickingClock = () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    return {
      deadline: (visits: number) => clock + visits,
      cover:
        (visited: string[]) =>
        <T>(tenantId: string, run: () => Promise<T>) => {
          visited.push(tenantId);
          clock++;
          return run();
        },
    };
  };

  it('moves a fence to the back after every visit, so two with many stragglers never starve a third', async () => {
    const f = await fixture();
    await f.write('tenant-a', 'template', null);
    const template = f.db
      .prepare(
        "SELECT * FROM log_iceberg_records WHERE record_kind='record' AND tenant_id='tenant-a'"
      )
      .get() as Record<string, unknown>;
    await completedPurges(f, ['tenant-1', 'tenant-2', 'tenant-3']);
    // More stragglers behind tenant-1 and tenant-2 than one bounded visit deletes (4 x 32).
    const columns = Object.keys(template);
    const insert = f.db.prepare(
      `INSERT INTO log_iceberg_records(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`
    );
    for (const tenantId of ['tenant-1', 'tenant-2'])
      for (let i = 0; i < 200; i++) {
        const row: Record<string, unknown> = {
          ...template,
          id: `${tenantId}-${String(i).padStart(4, '0')}`,
          tenant_id: tenantId,
          event_id: `${tenantId}-${i}`,
        };
        insert.run(...columns.map((column) => row[column]));
      }
    const clock = tickingClock();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const admin = f.env.DB_ADMIN as never;
    const visits: string[][] = [];
    // Time for two visits per run.
    const run = async () => {
      const visited: string[] = [];
      visits.push(visited);
      return reverifyLogIcebergHotOnlyTenantPurges(
        f.config,
        { admin, cover: clock.cover(visited) },
        { deadline: clock.deadline(2) }
      );
    };
    expect(await run()).toEqual({ verified: 0, stragglers: 256, failed: 0, deferred: 0 });
    expect(visits[0]).toEqual(['tenant-1', 'tenant-2']);
    // Both used all their batches and still have records, yet the third fence comes next.
    expect(await run()).toEqual({ verified: 2, stragglers: 72, failed: 0, deferred: 0 });
    expect(visits[1]).toEqual(['tenant-3', 'tenant-1']);
  });

  it('visits at most the per-run cap of fences, and stops at the deadline', async () => {
    const f = await fixture();
    const tenants = Array.from(
      { length: LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES + 2 },
      (_, i) => `tenant-${String(i).padStart(3, '0')}`
    );
    await completedPurges(f, tenants);
    const clock = tickingClock();
    const admin = f.env.DB_ADMIN as never;
    const capped: string[] = [];
    expect(
      await reverifyLogIcebergHotOnlyTenantPurges(f.config, { admin, cover: clock.cover(capped) })
    ).toMatchObject({ verified: LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES });
    expect(capped).toEqual(tenants.slice(0, LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES));
    // The two left over come first in the next run, which the deadline cuts after three visits.
    const cut: string[] = [];
    expect(
      await reverifyLogIcebergHotOnlyTenantPurges(
        f.config,
        { admin, cover: clock.cover(cut) },
        { deadline: clock.deadline(3) }
      )
    ).toMatchObject({ verified: 3 });
    expect(cut.slice(0, 2)).toEqual(tenants.slice(LOG_ICEBERG_HOT_ONLY_REVERIFY_FENCES));
    expect(cut).toHaveLength(3);
  });

  it('counts an erasure visit skipped for a busy lease as deferred, and stops there', async () => {
    const f = await fixture();
    for (const subject of [SUBJECT, OTHER_SUBJECT])
      expect(
        await eraseLogIcebergSubject(f.env, {
          tenantId: 'tenant-a',
          sourceDataset: 'pii.pii_log',
          subjectId: subject,
        })
      ).toMatchObject({ complete: true });
    const admin = f.env.DB_ADMIN as never;
    const running = new LogIcebergTableLease(
      admin,
      LOG_ICEBERG_HOT_ONLY_LEASE,
      logIcebergDbNow(admin)
    );
    expect(await running.acquire()).toBe(true);
    const visited: string[] = [];
    expect(
      await reverifyLogIcebergHotOnlySubjectErasures(f.config, {
        admin,
        cover: (tenantId, work) => {
          visited.push(tenantId);
          return work();
        },
      })
    ).toEqual({ verified: 0, stragglers: 0, failed: 0, deferred: 1 });
    expect(visited).toHaveLength(1);
    await running.release();
    expect(
      await reverifyLogIcebergHotOnlySubjectErasures(f.config, { admin, cover: coverAll })
    ).toEqual({ verified: 2, stragglers: 0, failed: 0, deferred: 0 });
  });

  it('reads when the least recently re-verified completed fence was last visited', async () => {
    const f = await fixture();
    const admin = f.env.DB_ADMIN as never;
    expect(await readLogIcebergHotOnlyReverificationOldestAt(admin)).toBeNull();
    await completedPurges(f, ['tenant-1', 'tenant-2']);
    f.db
      .prepare('UPDATE admin_jobs SET updated_at=updated_at+5000 WHERE job_type=?')
      .run(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE);
    // A requested purge is not a completed fence.
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-open');
    f.db
      .prepare('UPDATE admin_jobs SET updated_at=0 WHERE job_type=? AND tenant_id=?')
      .run(LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, 'tenant-open');
    expect(await readLogIcebergHotOnlyReverificationOldestAt(admin)).toBe(5001);
    expect(
      await eraseLogIcebergSubject(f.env, {
        tenantId: 'tenant-a',
        sourceDataset: 'pii.pii_log',
        subjectId: SUBJECT,
      })
    ).toMatchObject({ complete: true });
    f.db
      .prepare(
        "UPDATE log_iceberg_governance SET updated_at=4000 WHERE governance_kind='subject_erasure'"
      )
      .run();
    expect(await readLogIcebergHotOnlyReverificationOldestAt(admin)).toBe(4000);
    // A visit moves the oldest forward.
    await reverifyLogIcebergHotOnlySubjectErasures(f.config, { admin, cover: coverAll });
    expect(await readLogIcebergHotOnlyReverificationOldestAt(admin)).toBe(5001);
  });

  it('is refused outside hot-only', async () => {
    const local = await fixture('local_staging');
    const ports = { admin: local.env.DB_ADMIN as never, cover: coverAll };
    await expect(reverifyLogIcebergHotOnlyTenantPurges(local.config, ports)).rejects.toThrow(
      'log_iceberg_hot_only_required'
    );
    await expect(reverifyLogIcebergHotOnlySubjectErasures(local.config, ports)).rejects.toThrow(
      'log_iceberg_hot_only_required'
    );
  });
});

describe('hot-only sign-in attempt reservation fence', () => {
  it('creates no reservation for a tenant with a purge request, and keeps the others', async () => {
    const f = await fixture();
    const admin = f.env.DB_ADMIN as never;
    const writer = createLogIcebergWritePort(f.env, f.config);
    const reservation = (tenantId: string, digit: string) => ({
      tenantId,
      eventId: `sia:v1:${digit.repeat(64)}`,
      failedAt: Math.floor(f.now / 1000),
      logicalHmac: 'c'.repeat(64),
    });
    const stored = () =>
      f.db
        .prepare(
          "SELECT tenant_id FROM log_iceberg_records WHERE record_kind='sign_in_attempt_receipt' ORDER BY tenant_id"
        )
        .all();
    await requestLogIcebergHotOnlyTenantPurge(f.config, admin, 'tenant-a');
    await expect(writer.reserveSignInAttempt(reservation('tenant-a', 'a'))).rejects.toThrow(
      'log_sign_in_attempt_tenant_purged'
    );
    const kept = reservation('tenant-b', 'b');
    await expect(writer.reserveSignInAttempt(kept)).resolves.toEqual({
      failedAt: kept.failedAt,
    });
    // Idempotent for the unfenced tenant.
    await expect(writer.reserveSignInAttempt(kept)).resolves.toEqual({
      failedAt: kept.failedAt,
    });
    expect(stored()).toEqual([{ tenant_id: 'tenant-b' }]);
  });
});
