import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { insertTenant, openCoreDatabase } from './helpers/core-database';
import { d1OverSqlite } from './helpers/d1-over-sqlite';
import { DatabaseSync, type SQLiteDatabase } from './test-sqlite';

/**
 * The tenant deletion job on two real SQLite databases with the real schemas: the platform database
 * (`env.DB`, the `tenants` inventory, which has no `admin_jobs`) and DB_ADMIN (the jobs). Once the
 * purge has run the platform row must end up `deleted` even when the tenant's own store is another
 * database. Replaced: the signed route publication, Lookup, the shard purge, the administrator
 * purge and Control.
 */
const state = vi.hoisted(() => ({
  purged: [] as string[],
  preserved: [] as string[][],
  markStoreDeleted: null as null | ((tenantId: string) => void),
}));
const spies = vi.hoisted(() => ({ inventory: vi.fn(), finalize: vi.fn(), route: vi.fn() }));

vi.mock('../tenant-deletion-lookup-cleanup', () => ({
  disableTenantLookupDirectory: vi.fn(),
}));
vi.mock('../tenant-runtime-registry-route-state', () => ({
  publishTenantRuntimeRegistryRouteState: spies.route,
}));
vi.mock('../tenant-deletion-authoritative-purge', () => ({
  purgeTenantAuthoritativeShards: async (
    _env: unknown,
    _rows: unknown,
    tenantId: string,
    preserveJobIds: string[]
  ) => {
    state.purged.push(tenantId);
    state.preserved.push(preserveJobIds);
    state.markStoreDeleted?.(tenantId);
  },
}));
vi.mock('../tenant-deletion-admin-accounts', () => ({
  purgeTenantHomedAdmins: async () => ({ removed: 0, kept: [] }),
  createTenantAdminPurgeAuditWriter: () => vi.fn(),
}));

import { deleteTenantAdminJobs, processPendingTenantDeletionJobs } from '../tenant-deletion-jobs';

const TARGET = 'target-tenant';
const BACKUP_ID = 'tenant-delete-backup:job-1';
/** Far ahead of any clock: what a tenant row holds after writes that outran it. */
const AHEAD = 9_999_999_000;

function openAdminDatabase(): SQLiteDatabase {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(
    new URL('../../../../migrations/admin/d1/', import.meta.url)
  )) {
    db.exec(sql);
  }
  return db;
}

function addTenant(
  db: SQLiteDatabase,
  id: string,
  lifecycleState: string,
  options: { isDefault?: boolean; updatedAt?: number } = {}
): void {
  insertTenant(db, id);
  db.prepare(
    `UPDATE tenants SET lifecycle_state = ?, is_default = ?, default_tenant_guard = ?, updated_at = ?
      WHERE id = ?`
  ).run(
    lifecycleState,
    options.isDefault ? 1 : 0,
    options.isDefault ? 'default' : null,
    options.updatedAt ?? 1,
    id
  );
}

const tenantRow = (db: SQLiteDatabase, id = TARGET) =>
  db.prepare('SELECT lifecycle_state, updated_at FROM tenants WHERE id = ?').get(id) as {
    lifecycle_state: string;
    updated_at: number;
  };
const lifecycle = (db: SQLiteDatabase, id = TARGET) => tenantRow(db, id).lifecycle_state;

const logger = { info: vi.fn(), error: vi.fn() };

let platform: SQLiteDatabase;
let admin: SQLiteDatabase;
let store: SQLiteDatabase;
/** Every SQL text prepared on the platform database through `env.DB`. */
let coreSql: string[];
/** Runs before each statement of the platform database. */
let beforeCore: ((sql: string) => void) | null;
/** Runs before each statement of the admin database. */
let beforeAdmin: ((sql: string) => void) | null;
let env: Env;

function inventory(finalized: boolean): void {
  spies.inventory.mockImplementation(async ({ tenantId, operationId }: Record<string, string>) => ({
    environmentId: 'test',
    tenantId,
    operationId,
    state: finalized ? 'finalized' : 'ready',
    lookupShards: [],
    tenantShards: [],
  }));
}

function addDeletionJob(config: Record<string, unknown> = { skip_backup: true }): void {
  admin
    .prepare(
      `INSERT INTO admin_jobs (id, tenant_id, tenant_key, control_operation_id, job_type, status,
         config, created_at, updated_at)
       VALUES ('job-1', 'operator-tenant', ?, 'job-1', 'tenants/delete', 'pending', ?, 1, 1)`
    )
    .run(TARGET, JSON.stringify({ tenant_id: TARGET, ...config }));
}

const job = (id = 'job-1') =>
  admin
    .prepare(
      `SELECT status, error_message, progress, attempt_count, next_run_at, tenant_id, job_type,
              created_by
         FROM admin_jobs WHERE id = ?`
    )
    .get(id) as {
    status: string;
    error_message: string | null;
    progress: string;
    attempt_count: number;
    next_run_at: number | null;
    tenant_id: string;
    job_type: string;
    created_by: string;
  };
const stage = () => (JSON.parse(job().progress) as { stage: string }).stage;
const run = () => processPendingTenantDeletionJobs(env, logger);

beforeEach(() => {
  vi.clearAllMocks();
  state.purged = [];
  state.preserved = [];
  platform = openCoreDatabase();
  store = openCoreDatabase();
  admin = openAdminDatabase();
  state.markStoreDeleted = (tenantId) => {
    store.prepare("UPDATE tenants SET lifecycle_state = 'deleted' WHERE id = ?").run(tenantId);
  };
  addTenant(store, TARGET, 'deleting');
  coreSql = [];
  beforeCore = null;
  beforeAdmin = null;
  const coreSource = d1OverSqlite(platform);
  const adminSource = d1OverSqlite(admin);
  env = {
    DB: {
      ...coreSource,
      prepare: (sql: string) => {
        coreSql.push(sql);
        beforeCore?.(sql);
        return coreSource.prepare(sql);
      },
      exec: (sql: string) => {
        coreSql.push(sql);
        return coreSource.exec(sql);
      },
    },
    DB_ADMIN: {
      ...adminSource,
      prepare: (sql: string) => {
        beforeAdmin?.(sql);
        return adminSource.prepare(sql);
      },
    },
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    CONTROL: {
      getTenantDeletionInventory: spies.inventory,
      finalizeTenantDeletionControlState: spies.finalize,
    },
  } as unknown as Env;
  // Published long ago: no quarantine drain to wait for.
  spies.route.mockImplementation(async () => ({ publishedAt: '2000-01-01T00:00:00.000Z' }));
  spies.finalize.mockImplementation(async ({ tenantId, operationId }: Record<string, string>) => ({
    environmentId: 'test',
    tenantId,
    operationId,
    state: 'finalized',
    finalizedAt: 1_700_000_000,
  }));
  inventory(false);
});

describe('the platform row of a deleted tenant', () => {
  beforeEach(() => addDeletionJob());

  it('ends as deleted when the tenant store is another database', async () => {
    addTenant(platform, TARGET, 'deleting');

    await run();

    expect(state.purged).toEqual([TARGET]);
    expect(job().status).toBe('completed');
    expect(lifecycle(store)).toBe('deleted');
    expect(lifecycle(platform)).toBe('deleted');
  });

  it('ends as deleted on the resume branch of a finalized deletion', async () => {
    addTenant(platform, TARGET, 'suspended');
    inventory(true);

    await run();

    expect(state.purged).toEqual([]);
    expect(job().status).toBe('completed');
    expect(lifecycle(platform)).toBe('deleted');
  });

  it('is never changed when it is the default tenant', async () => {
    addTenant(platform, TARGET, 'active', { isDefault: true });

    await run();

    expect(job()).toMatchObject({
      status: 'failed',
      error_message: 'tenant_deletion_target_is_default',
    });
    expect(state.purged).toEqual([]);
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'active', updated_at: 1 });
    expect(platform.prepare('SELECT is_default FROM tenants').get()).toEqual({ is_default: 1 });
  });

  it('leaves an unrelated platform tenant alone', async () => {
    addTenant(platform, TARGET, 'deleting');
    addTenant(platform, 'other-tenant', 'active');

    await run();

    expect(lifecycle(platform)).toBe('deleted');
    expect(tenantRow(platform, 'other-tenant')).toEqual({
      lifecycle_state: 'active',
      updated_at: 1,
    });
  });

  it('stays correct when the platform database is the tenant store itself', async () => {
    addTenant(platform, TARGET, 'deleting');
    state.markStoreDeleted = (tenantId) => {
      platform.prepare("UPDATE tenants SET lifecycle_state = 'deleted' WHERE id = ?").run(tenantId);
    };

    await run();

    expect(job().status).toBe('completed');
    expect(lifecycle(platform)).toBe('deleted');
  });

  it('is idempotent: a row already deleted stays deleted without an error', async () => {
    addTenant(platform, TARGET, 'deleted');

    await run();

    expect(logger.error).not.toHaveBeenCalled();
    expect(job().status).toBe('completed');
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleted', updated_at: 1 });
  });
});

describe('a deletion whose job is only in the admin database', () => {
  it('completes end to end and sends no statement about admin_jobs to the platform database', async () => {
    expect(
      platform.prepare("SELECT name FROM sqlite_master WHERE name = 'admin_jobs'").all()
    ).toEqual([]);
    addTenant(platform, TARGET, 'deleting');
    addDeletionJob({});

    await run(); // requests the backup
    await run(); // waits for it
    admin.prepare("UPDATE admin_jobs SET status = 'completed' WHERE id = ?").run(BACKUP_ID);
    await run(); // purges and completes

    expect(logger.error).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ status: 'completed', error_message: null });
    expect(stage()).toBe('completed');
    expect(lifecycle(platform)).toBe('deleted');
    // The recorder saw the run's statements, and none of them is about the jobs.
    expect(coreSql.some((sql) => sql.startsWith('UPDATE tenants'))).toBe(true);
    for (const sql of coreSql) expect(sql).not.toMatch(/admin_jobs/iu);
  });

  it('sends none on the failure paths either', async () => {
    addTenant(platform, TARGET, 'deleting');
    addDeletionJob();
    spies.inventory.mockRejectedValue(new Error('control down'));

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      admin.prepare('UPDATE admin_jobs SET next_run_at = NULL').run();
      await run();
      expect(job()).toMatchObject({
        status: attempt < 3 ? 'pending' : 'failed',
        attempt_count: attempt,
      });
    }

    expect(lifecycle(platform)).toBe('suspended');
    expect(coreSql.length).toBeGreaterThan(0);
    for (const sql of coreSql) expect(sql).not.toMatch(/admin_jobs/iu);
  });
});

describe('the backup before the purge', () => {
  beforeEach(() => {
    addTenant(platform, TARGET, 'deleting');
    addDeletionJob({});
  });
  const endBackup = (status: string) =>
    admin.prepare('UPDATE admin_jobs SET status = ? WHERE id = ?').run(status, BACKUP_ID);

  it('is created in the admin database, and the deletion waits for it, then continues', async () => {
    await run();
    expect(job(BACKUP_ID)).toMatchObject({
      status: 'pending',
      tenant_id: TARGET,
      job_type: 'tenant-database/export',
      created_by: 'job-1',
    });
    expect(job().status).toBe('pending');
    expect(stage()).toBe('backup_requested');

    for (const status of ['pending', 'processing']) {
      endBackup(status);
      await run();
      expect(job().status).toBe('pending');
      expect(stage()).toBe('backup_waiting');
    }
    expect(spies.inventory).not.toHaveBeenCalled();
    expect(state.purged).toEqual([]);
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleting', updated_at: 1 });

    endBackup('completed');
    await run();
    expect(job().status).toBe('completed');
    expect(state.purged).toEqual([TARGET]);
    expect(state.preserved).toEqual([['job-1', BACKUP_ID]]);
    // The backup outlives the tenant's other jobs.
    expect(job(BACKUP_ID).status).toBe('completed');
  });

  it.each(['failed', 'partial_failure'])(
    'fails the deletion without a retry when it ended as %s',
    async (status) => {
      await run();
      endBackup(status);
      await run();

      expect(job()).toMatchObject({
        status: 'failed',
        error_message: 'tenant_deletion_backup_job_failed',
        attempt_count: 1,
        next_run_at: null,
      });
      expect(lifecycle(platform)).toBe('suspended');
      expect(state.purged).toEqual([]);

      // Nothing picks it up again.
      await run();
      expect(job().attempt_count).toBe(1);
    }
  );
});

describe("the tenant's version (`updated_at`) under the processor's writes", () => {
  beforeEach(() => addDeletionJob());

  it('moves forward when the deletion fails and the stored value is ahead of the clock', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: AHEAD });
    spies.inventory.mockRejectedValue(new Error('control down'));

    await run();

    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'suspended', updated_at: AHEAD + 1 });
  });

  it('moves forward when the platform row is marked deleted and the value is ahead of the clock', async () => {
    addTenant(platform, TARGET, 'suspended', { updatedAt: AHEAD });
    inventory(true); // the one tenant write of this branch is the `deleted` mark

    await run();

    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleted', updated_at: AHEAD + 1 });
  });

  it('moves forward with each write inside one second', async () => {
    const now = 1_800_000_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now * 1000);
      addTenant(platform, TARGET, 'deleting', { updatedAt: now });
      await run();
    } finally {
      vi.useRealTimers();
    }
    // Suspended before the quarantine (+1), then marked deleted (+1).
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleted', updated_at: now + 2 });
  });

  it('takes the clock when the stored value is behind it', async () => {
    const before = Math.floor(Date.now() / 1000);
    addTenant(platform, TARGET, 'suspended', { updatedAt: 1 });
    inventory(true);

    await run();

    expect(tenantRow(platform).updated_at).toBeGreaterThanOrEqual(before);
    expect(tenantRow(platform).updated_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

describe('a job that carries the tenant version its acceptance wrote', () => {
  const VERSION = 1_700_000_000;
  const NOW = 1_800_000_000;
  const ACCEPTANCE_READ = 'SELECT lifecycle_state, updated_at FROM tenants WHERE id = ?';
  const config = () =>
    JSON.parse(
      (
        admin.prepare("SELECT config FROM admin_jobs WHERE id = 'job-1'").get() as {
          config: string;
        }
      ).config
    ) as Record<string, unknown>;
  const acceptanceReads = () => coreSql.filter((sql) => sql === ACCEPTANCE_READ).length;
  const wholeTenantRow = () => platform.prepare('SELECT * FROM tenants WHERE id = ?').get(TARGET);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('proceeds when it matches, recording the check before any tenant write, and does not check again', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    addDeletionJob({ skip_backup: true, tenant_version: VERSION });
    spies.route.mockImplementation(async () => ({ publishedAt: new Date().toISOString() }));
    const verifiedAtTenantWrite: unknown[] = [];
    beforeCore = (sql) => {
      if (/^\s*UPDATE tenants/u.test(sql)) verifiedAtTenantWrite.push(config().acceptance_verified);
    };

    await run(); // suspends the tenant, then waits for the quarantine drain

    expect(acceptanceReads()).toBe(1);
    expect(verifiedAtTenantWrite).toEqual([true]);
    expect(job().status).toBe('pending');
    expect(stage()).toBe('quarantine_draining');
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'suspended', updated_at: NOW });

    // The tenant is no longer as accepted, by this job's own write: that is not looked at again.
    vi.setSystemTime((NOW + 31 * 60) * 1000);
    await run();

    expect(acceptanceReads()).toBe(1);
    expect(logger.error).not.toHaveBeenCalled();
    expect(job().status).toBe('completed');
    expect(lifecycle(platform)).toBe('deleted');
  });

  it.each([
    // For example its name was edited since.
    ['a later', VERSION + 50],
    // Another writer stored the clock, which was below the version.
    ['an earlier', VERSION - 50],
  ])('completes when the tenant is still deleting at %s version', async (_name, updatedAt) => {
    addTenant(platform, TARGET, 'deleting', { updatedAt });
    addDeletionJob({ skip_backup: true, tenant_version: VERSION });

    await run();

    expect(acceptanceReads()).toBe(1);
    expect(logger.error).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ status: 'completed', error_message: null });
    // The job keeps the version it was accepted with.
    expect(config()).toMatchObject({ tenant_version: VERSION, acceptance_verified: true });
    expect(state.purged).toEqual([TARGET]);
    expect(lifecycle(platform)).toBe('deleted');
  });

  it.each<[string, { state: string; updatedAt: number } | null]>([
    ['active at the same version', { state: 'active', updatedAt: VERSION }],
    ['active again', { state: 'active', updatedAt: VERSION + 1 }],
    ['suspended at the same version', { state: 'suspended', updatedAt: VERSION }],
    ['suspended again', { state: 'suspended', updatedAt: VERSION + 1 }],
    ['not in the inventory', null],
  ])('fails at once and touches nothing when the tenant is %s', async (_name, tenant) => {
    if (tenant) addTenant(platform, TARGET, tenant.state, { updatedAt: tenant.updatedAt });
    // With a backup to request, so that a job going on would leave one.
    addDeletionJob({ tenant_version: VERSION });
    const before = wholeTenantRow();

    await run();

    expect(job()).toMatchObject({
      status: 'failed',
      error_message: 'tenant_deletion_acceptance_superseded',
      attempt_count: 1,
      next_run_at: null,
    });
    expect(config().acceptance_verified).toBeUndefined();
    expect(wholeTenantRow()).toEqual(before);
    expect(coreSql.filter((sql) => !/^\s*SELECT/u.test(sql))).toEqual([]);
    expect(spies.route).not.toHaveBeenCalled();
    expect(spies.inventory).not.toHaveBeenCalled();
    expect(state.purged).toEqual([]);
    expect(admin.prepare('SELECT id FROM admin_jobs').all()).toEqual([{ id: 'job-1' }]);

    // Nothing picks it up again.
    await run();
    expect(job().attempt_count).toBe(1);
  });

  it('retries, leaving the tenant as it is, when the check cannot be recorded', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    addDeletionJob({ skip_backup: true, tenant_version: VERSION });
    const before = wholeTenantRow();
    admin.exec(
      `CREATE TRIGGER no_record BEFORE UPDATE OF config ON admin_jobs
       BEGIN SELECT RAISE(ABORT, 'unavailable'); END`
    );

    await run();

    expect(job()).toMatchObject({ status: 'pending', attempt_count: 1 });
    expect(wholeTenantRow()).toEqual(before);
    expect(spies.route).not.toHaveBeenCalled();

    admin.exec('DROP TRIGGER no_record');
    vi.setSystemTime((NOW + 60) * 1000);
    await run();
    expect(job().status).toBe('completed');
    expect(lifecycle(platform)).toBe('deleted');
  });

  it.each(['deleting', 'suspended', 'active'])(
    'is not checked for a job without the version (tenant %s)',
    async (lifecycleState) => {
      addTenant(platform, TARGET, lifecycleState, { updatedAt: VERSION });
      addDeletionJob();

      await run();

      expect(acceptanceReads()).toBe(0);
      expect(job().status).toBe('completed');
      expect(lifecycle(platform)).toBe('deleted');
      expect(config()).not.toHaveProperty('tenant_version');
      expect(config()).not.toHaveProperty('acceptance_verified');
    }
  );

  it('keeps the version and the record of the check through every rewrite of the config', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    addDeletionJob({ tenant_version: VERSION });
    spies.route.mockImplementation(async () => ({ publishedAt: new Date().toISOString() }));
    const kept = { tenant_id: TARGET, tenant_version: VERSION, acceptance_verified: true };

    await run();
    expect(stage()).toBe('backup_requested');
    expect(config()).toMatchObject({ ...kept, backup_job_id: BACKUP_ID });

    admin.prepare("UPDATE admin_jobs SET status = 'completed' WHERE id = ?").run(BACKUP_ID);
    await run();
    expect(stage()).toBe('quarantine_draining');
    expect(config()).toMatchObject({
      ...kept,
      backup_job_id: BACKUP_ID,
      quarantine_started_at: NOW,
    });

    vi.setSystemTime((NOW + 31 * 60) * 1000);
    await run();
    expect(job().status).toBe('completed');
    expect(config()).toMatchObject({
      ...kept,
      backup_job_id: BACKUP_ID,
      quarantine_started_at: NOW,
      marker_aware: true,
      destructive_started_at: NOW + 31 * 60,
    });
    expect(acceptanceReads()).toBe(1);
  });
});

describe('several deletion jobs of one tenant', () => {
  const V1 = 1_700_000_000;
  const V2 = V1 + 10;
  /** Queued behind the others, and not due, so that a run claims only the jobs under test. */
  const NOT_DUE = 9_999_999_999;

  function addJob(
    id: string,
    config: Record<string, unknown>,
    options: { status?: string; queuedAt?: number; nextRunAt?: number; maxAttempts?: number } = {}
  ): void {
    admin
      .prepare(
        `INSERT INTO admin_jobs (id, tenant_id, tenant_key, control_operation_id, job_type, status,
           config, next_run_at, max_attempts, created_at, updated_at)
         VALUES (?, 'operator-tenant', ?, ?, 'tenants/delete', ?, ?, ?, ?, 1, ?)`
      )
      .run(
        id,
        (config.tenant_id as string | undefined) ?? TARGET,
        id,
        options.status ?? 'pending',
        JSON.stringify({ tenant_id: TARGET, ...config }),
        options.nextRunAt ?? null,
        options.maxAttempts ?? 3,
        options.queuedAt ?? 1
      );
  }

  beforeEach(() => addTenant(platform, TARGET, 'deleting', { updatedAt: V2 }));

  it.each([
    ['the earlier acceptance first', 1, 2],
    ['the later acceptance first', 2, 1],
  ])(
    'the job of the later acceptance goes on and the other ends superseded, queued %s',
    async (_name, earlierQueuedAt, laterQueuedAt) => {
      // Both ask for a backup, so the later one is still active, and the tenant `deleting`, when
      // the earlier one is looked at second.
      addJob('job-v1', { tenant_version: V1 }, { queuedAt: earlierQueuedAt });
      addJob('job-v2', { tenant_version: V2 }, { queuedAt: laterQueuedAt });
      const backupId = 'tenant-delete-backup:job-v2';

      await run();

      expect(job('job-v1')).toMatchObject({
        status: 'failed',
        error_message: 'tenant_deletion_acceptance_superseded',
        attempt_count: 1,
        next_run_at: null,
      });
      expect(job('job-v2')).toMatchObject({ status: 'pending', error_message: null });
      // The superseded job left the tenant alone and asked for no backup.
      expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleting', updated_at: V2 });
      expect(
        admin.prepare("SELECT id FROM admin_jobs WHERE job_type = 'tenant-database/export'").all()
      ).toEqual([{ id: backupId }]);

      admin.prepare("UPDATE admin_jobs SET status = 'completed' WHERE id = ?").run(backupId);
      await run();
      expect(job('job-v2').status).toBe('completed');
      expect(job('job-v1').status).toBe('failed');
      expect(state.purged).toEqual([TARGET]);
      expect(lifecycle(platform)).toBe('deleted');
    }
  );

  it('the job already verified goes on when a later acceptance appears, and that one ends superseded', async () => {
    const backupId = 'tenant-delete-backup:job-v1';
    addJob('job-v1', { tenant_version: V1 });
    await run(); // verified, and waiting for its backup
    expect(job('job-v1').status).toBe('pending');

    addJob('job-v2', { tenant_version: V2 });
    await run();

    expect(job('job-v2')).toMatchObject({
      status: 'failed',
      error_message: 'tenant_deletion_acceptance_superseded',
      attempt_count: 1,
      next_run_at: null,
    });
    expect(job('job-v1')).toMatchObject({ status: 'pending', error_message: null });
    expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleting', updated_at: V2 });
    expect(
      admin.prepare("SELECT id FROM admin_jobs WHERE job_type = 'tenant-database/export'").all()
    ).toEqual([{ id: backupId }]);

    admin.prepare("UPDATE admin_jobs SET status = 'completed' WHERE id = ?").run(backupId);
    await run();
    expect(job('job-v1').status).toBe('completed');
    expect(job('job-v2').status).toBe('failed');
    expect(state.purged).toEqual([TARGET]);
    expect(lifecycle(platform)).toBe('deleted');
  });

  describe('another job of the tenant, by its status and the age of its last write', () => {
    const NOW = 1_800_000_000;
    const STALE_SECONDS = 6 * 60 * 60;
    const VERIFIED_EARLIER = { tenant_version: V1 - 10, acceptance_verified: true };
    const HIGHER_VERSION = { tenant_version: V2 };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW * 1000);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['a processing, verified job just written', VERIFIED_EARLIER, 'processing', 0],
      ['a processing, verified job at the limit', VERIFIED_EARLIER, 'processing', STALE_SECONDS],
      ['a processing job of a higher version just written', HIGHER_VERSION, 'processing', 0],
      [
        'a processing job of a higher version at the limit',
        HIGHER_VERSION,
        'processing',
        STALE_SECONDS,
      ],
      ['a pending, verified job of any age', VERIFIED_EARLIER, 'pending', NOW - 1],
      ['a pending job of a higher version of any age', HIGHER_VERSION, 'pending', NOW - 1],
    ])('supersedes: %s', async (_name, otherConfig, status, age) => {
      addJob('job-v1', { skip_backup: true, tenant_version: V1 });
      addJob(
        'job-other',
        { skip_backup: true, ...otherConfig },
        { status, queuedAt: NOW - age, nextRunAt: NOT_DUE }
      );

      await run();

      expect(job('job-v1')).toMatchObject({
        status: 'failed',
        error_message: 'tenant_deletion_acceptance_superseded',
      });
      expect(job('job-other').status).toBe(status);
      expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleting', updated_at: V2 });
      expect(spies.route).not.toHaveBeenCalled();
    });

    it.each([
      ['verified', VERIFIED_EARLIER],
      ['of a higher version', HIGHER_VERSION],
    ])(
      'a processing job %s whose worker died is put back first, and is then the one that acts',
      async (_name, otherConfig) => {
        addJob('job-v1', { skip_backup: true, tenant_version: V1 });
        addJob(
          'job-other',
          { skip_backup: true, ...otherConfig },
          { status: 'processing', queuedAt: NOW - STALE_SECONDS - 1 }
        );

        await run();

        expect(job('job-v1')).toMatchObject({
          status: 'failed',
          error_message: 'tenant_deletion_acceptance_superseded',
        });
        expect(job('job-other')).toMatchObject({ status: 'completed', attempt_count: 1 });
        expect(state.purged).toEqual([TARGET]);
        expect(lifecycle(platform)).toBe('deleted');
      }
    );

    it.each([
      ['verified', VERIFIED_EARLIER],
      ['of a higher version', HIGHER_VERSION],
    ])(
      'does not supersede: a processing job %s whose worker died, out of attempts',
      async (_name, otherConfig) => {
        addJob('job-v1', { skip_backup: true, tenant_version: V1 });
        addJob(
          'job-other',
          { skip_backup: true, ...otherConfig },
          { status: 'processing', queuedAt: NOW - STALE_SECONDS - 1, maxAttempts: 1 }
        );

        await run();

        expect(job('job-v1')).toMatchObject({ status: 'completed', error_message: null });
        expect(job('job-other')).toMatchObject({
          status: 'failed',
          error_message: 'tenant_deletion_worker_lost',
        });
        expect(lifecycle(platform)).toBe('deleted');
      }
    );

    it.each([
      ['verified', VERIFIED_EARLIER],
      ['of a higher version', HIGHER_VERSION],
    ])(
      'supersedes: a processing job %s whose worker died, not put back yet',
      async (_name, otherConfig) => {
        addJob('job-v1', { skip_backup: true, tenant_version: V1 });
        // Five older ones of other tenants take the places of this pass.
        for (let i = 1; i <= 5; i += 1) {
          addJob(
            `lost-${i}`,
            { tenant_id: `gone-${i}`, tenant_version: 1 },
            { status: 'processing', queuedAt: i }
          );
        }
        addJob(
          'job-other',
          { skip_backup: true, ...otherConfig },
          { status: 'processing', queuedAt: NOW - STALE_SECONDS - 1 }
        );

        await run();

        // It counts as active whatever its age: a later pass puts it back, and it acts then.
        expect(job('job-v1')).toMatchObject({
          status: 'failed',
          error_message: 'tenant_deletion_acceptance_superseded',
        });
        expect(job('job-other')).toMatchObject({ status: 'processing', attempt_count: 0 });
        expect(tenantRow(platform)).toEqual({ lifecycle_state: 'deleting', updated_at: V2 });

        await run();
        expect(job('job-other')).toMatchObject({ status: 'completed', attempt_count: 1 });
        expect(lifecycle(platform)).toBe('deleted');
      }
    );
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a failed job with a higher version', { tenant_version: V2 }, 'failed'],
    ['a completed job with a higher version', { tenant_version: V2 }, 'completed'],
    [
      'an active job of another tenant with a higher version',
      { tenant_id: 'other-tenant', tenant_version: V2 },
      'pending',
    ],
    ['a failed job that was verified', { tenant_version: V2, acceptance_verified: true }, 'failed'],
    [
      'a completed job that was verified',
      { tenant_version: V2, acceptance_verified: true },
      'completed',
    ],
    [
      'an active, verified job of another tenant',
      { tenant_id: 'other-tenant', tenant_version: V2, acceptance_verified: true },
      'pending',
    ],
    ['an active, unverified job with a lower version', { tenant_version: V1 - 10 }, 'pending'],
    ['an active job without a version', {}, 'pending'],
  ])('is not superseded by %s', async (_name, otherConfig, status) => {
    addJob('job-v1', { skip_backup: true, tenant_version: V1 });
    addJob('job-other', { skip_backup: true, ...otherConfig }, { status, nextRunAt: NOT_DUE });

    await run();

    expect(job('job-v1')).toMatchObject({ status: 'completed', error_message: null });
    expect(job('job-other').status).toBe(status);
    expect(lifecycle(platform)).toBe('deleted');
  });

  it('a job without a version is not superseded by one that has it', async () => {
    addJob('job-plain', { skip_backup: true });
    addJob('job-v2', { skip_backup: true, tenant_version: V2 }, { nextRunAt: NOT_DUE });

    await run();

    expect(job('job-plain')).toMatchObject({ status: 'completed', error_message: null });
    expect(job('job-v2').status).toBe('pending');
    expect(lifecycle(platform)).toBe('deleted');
  });
});

describe('a deletion job left processing by a worker that died', () => {
  const NOW = 1_800_000_000;
  const STALE_SECONDS = 6 * 60 * 60;
  const VERSION = 1_700_000_000;
  const OPERATION = '11111111-2222-4333-8444-555555555555';
  const REQUEUE = /SET status = 'pending', attempt_count = \?, next_run_at = NULL/u;
  const GIVE_UP =
    /SET status = 'failed', error_message = \?, attempt_count = \?, next_run_at = NULL/u;

  const wholeJob = () => admin.prepare("SELECT * FROM admin_jobs WHERE id = 'job-1'").get();
  const wholeTenant = () => platform.prepare('SELECT * FROM tenants WHERE id = ?').get(TARGET);
  function leaveProcessing(
    config: Record<string, unknown>,
    options: { age?: number; attempts?: number } = {}
  ): void {
    addDeletionJob(config);
    admin
      .prepare(
        `UPDATE admin_jobs SET status = 'processing', started_at = ?, updated_at = ?,
           attempt_count = ?, control_operation_id = ?
          WHERE id = 'job-1'`
      )
      .run(
        NOW - (options.age ?? STALE_SECONDS + 1),
        NOW - (options.age ?? STALE_SECONDS + 1),
        options.attempts ?? 0,
        (config.operation_id as string | undefined) ?? 'job-1'
      );
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is put back, and the same pass completes the deletion', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    leaveProcessing({ skip_backup: true, tenant_version: VERSION });

    await run();

    expect(logger.error).not.toHaveBeenCalled();
    expect(job()).toMatchObject({ status: 'completed', attempt_count: 1, error_message: null });
    expect(state.purged).toEqual([TARGET]);
    expect(lifecycle(platform)).toBe('deleted');
  });

  it('goes on from its config, under the same operation id, when it had started the quarantine', async () => {
    addTenant(platform, TARGET, 'suspended', { updatedAt: VERSION + 5 });
    leaveProcessing({
      skip_backup: true,
      operation_id: OPERATION,
      tenant_version: VERSION,
      acceptance_verified: true,
      quarantine_started_at: NOW - STALE_SECONDS - 60,
    });

    await run();

    expect(job()).toMatchObject({ status: 'completed', attempt_count: 1 });
    const routes = spies.route.mock.calls.map(
      (call) => call[1] as { routeStatus: string; operationId: string }
    );
    expect(routes.map((route) => route.routeStatus)).toEqual(['quarantined', 'disabled']);
    for (const calls of [
      routes,
      spies.inventory.mock.calls.map((call) => call[0] as { operationId: string }),
      spies.finalize.mock.calls.map((call) => call[0] as { operationId: string }),
    ]) {
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.operationId === OPERATION)).toBe(true);
    }
    expect(lifecycle(platform)).toBe('deleted');
  });

  it.each([0, STALE_SECONDS])('is not touched %i seconds after its last write', async (age) => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    leaveProcessing({ skip_backup: true, tenant_version: VERSION }, { age });
    const before = [wholeJob(), wholeTenant()];

    await run();

    expect([wholeJob(), wholeTenant()]).toEqual(before);
    expect(state.purged).toEqual([]);
  });

  it('ends failed when it has no attempt left, and leaves the tenant deleting', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    leaveProcessing({ skip_backup: true, tenant_version: VERSION }, { attempts: 2 });
    const tenantBefore = wholeTenant();

    await run();

    expect(wholeJob()).toMatchObject({
      status: 'failed',
      error_message: 'tenant_deletion_worker_lost',
      attempt_count: 3,
      next_run_at: null,
      completed_at: NOW,
      updated_at: NOW,
      // Not cancelled, and found by the columns a cancel looks it up with.
      current_step: null,
      tenant_key: TARGET,
      control_operation_id: 'job-1',
    });
    expect(wholeTenant()).toEqual(tenantBefore);
    expect(lifecycle(platform)).toBe('deleting');
    expect(spies.route).not.toHaveBeenCalled();

    // It stays so.
    const ended = wholeJob();
    await run();
    expect(wholeJob()).toEqual(ended);
  });

  it.each([
    ['put back', 0, REQUEUE],
    ['ended', 2, GIVE_UP],
  ])('is not %s when it was written since it was read', async (_name, attempts, statement) => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    leaveProcessing({ skip_backup: true, tenant_version: VERSION }, { attempts });
    let touched = 0;
    beforeAdmin = (sql) => {
      if (!statement.test(sql)) return;
      touched += 1;
      // Its worker is alive after all.
      admin.prepare("UPDATE admin_jobs SET updated_at = ? WHERE id = 'job-1'").run(NOW - 1);
    };

    await run();

    expect(touched).toBe(1);
    expect(wholeJob()).toMatchObject({
      status: 'processing',
      attempt_count: attempts,
      updated_at: NOW - 1,
      error_message: null,
    });
    expect(lifecycle(platform)).toBe('deleting');
    expect(state.purged).toEqual([]);
  });

  it('counts one attempt however many passes see it', async () => {
    addTenant(platform, TARGET, 'deleting', { updatedAt: VERSION });
    // It waits for its backup once put back, so that it stays in the queue.
    leaveProcessing({ tenant_version: VERSION });

    await Promise.all([run(), run()]);
    expect(job()).toMatchObject({ status: 'pending', attempt_count: 1 });

    await run();
    expect(job()).toMatchObject({ status: 'pending', attempt_count: 1 });
    expect(stage()).toBe('backup_waiting');
  });
});

describe('deleteTenantAdminJobs in the database that keeps the deletion job', () => {
  it("removes the tenant's other jobs and keeps the deletion job and its backup", async () => {
    const add = (id: string, tenantId: string, jobType: string, status = 'completed') =>
      admin
        .prepare(
          `INSERT INTO admin_jobs (id, tenant_id, job_type, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 1)`
        )
        .run(id, tenantId, jobType, status);
    // A deletion requested through the tenant itself: only the preserve list saves its row.
    add('job-1', TARGET, 'tenants/delete', 'processing');
    add(BACKUP_ID, TARGET, 'tenant-database/export');
    add('old-deletion', TARGET, 'tenants/delete', 'failed');
    add('validation', TARGET, 'tenants/lifecycle-validation');
    add('report', TARGET, 'reports/generate', 'pending');
    add('foreign-report', 'other-tenant', 'reports/generate');

    await deleteTenantAdminJobs(env, ensureDatabaseAdapter(env.DB_ADMIN, 'test-admin'), TARGET, [
      'job-1',
      BACKUP_ID,
    ]);

    expect(admin.prepare('SELECT id, status FROM admin_jobs ORDER BY id').all()).toEqual([
      { id: 'foreign-report', status: 'completed' },
      { id: 'job-1', status: 'processing' },
      { id: BACKUP_ID, status: 'completed' },
    ]);
  });
});
