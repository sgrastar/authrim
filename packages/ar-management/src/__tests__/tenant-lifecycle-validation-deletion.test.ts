import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue, type SQLiteDatabase } from './test-sqlite';

/**
 * The real validation-job executor (the job that completes an accepted resume / unfreeze /
 * restore-validate) on real SQLite databases: the tenant inventory (no `admin_jobs` table), and
 * DB_ADMIN with the validation and the deletion jobs. A deletion that started after the reactivation was accepted wins: the
 * validation job must not set the tenant back to `active`, nor enable its caches.
 */
const lifecycleAudit = vi.hoisted(() => ({
  prepare: vi.fn(),
  confirm: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-emitter', () => ({
  prepareLogIcebergRowWrite: lifecycleAudit.prepare,
}));
vi.mock('@authrim/ar-lib-core/services/admin-audit-receipts', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core/services/admin-audit-receipts')>()),
  confirmAdminAuditReceipt: lifecycleAudit.confirm,
}));

const probe = vi.hoisted(() => ({
  tenantDb: {
    queryOne: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM core_coordination_state'))
        return { scope_id: params[0], state_key: params[1] };
      if (sql.includes('SELECT 1 AS ok')) return { ok: 1 };
      return { count: 1 };
    },
    query: async () => [],
    execute: async () => ({ success: true, rowsAffected: 1 }),
  },
}));

vi.mock('../log-read-adapter', () => ({
  createLogReadAdapter: () => ({ adapter: { queryOne: async () => ({ id: 'audit-1' }) } }),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveAuthCorePersistenceAdapterFromEnv: async () => probe.tenantDb,
    emitRuntimeLogRecords: async () => ({ tenantKey: 'tk', targetResults: [] }),
  };
});

import { processGenericAdminJobNow } from '../admin-job-executor';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function sqliteAdapter(db: SQLiteDatabase): DatabaseAdapter {
  const adapter = {
    query: async (sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params),
    queryOne: async (sql: string, params: SQLInputValue[] = []) =>
      db.prepare(sql).get(...params) ?? null,
    execute: async (sql: string, params: SQLInputValue[] = []) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...params).changes),
    }),
    batch: async () => [],
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(adapter),
    isHealthy: async () => ({ healthy: true }),
    getType: () => 'sqlite',
    close: () => undefined,
  } as unknown as DatabaseAdapter;
  return adapter;
}

const ACCEPTED_AT = 1_000_000;

function setup() {
  const inventory = new DatabaseSync(':memory:');
  inventory.exec(`
    CREATE TABLE tenants (
      id TEXT PRIMARY KEY, lifecycle_state TEXT NOT NULL, is_default INTEGER DEFAULT 0,
      default_tenant_guard TEXT, updated_at INTEGER
    );
  `);
  inventory
    .prepare(
      "INSERT INTO tenants (id, lifecycle_state, updated_at) VALUES ('tenant-a', 'suspended', ?)"
    )
    .run(ACCEPTED_AT);
  const admin = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1'))) {
    admin.exec(sql);
  }
  admin
    .prepare(
      `INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, created_by, created_at, updated_at, attempt_count, max_attempts)
       VALUES ('val-1', 'tenant-a', 'tenants/lifecycle-validation', 'pending', ?, 'admin-1', ?, ?, 0, 3)`
    )
    .run(
      JSON.stringify({
        command: 'resume',
        validation_kind: 'resume',
        source_state: 'suspended',
        target_state: 'active',
        reason: 'recovering',
        idempotency_key: 'k1',
        accepted_at: ACCEPTED_AT,
        actor_id: 'admin-1',
      }),
      ACCEPTED_AT,
      ACCEPTED_AT
    );
  const kv = {
    get: vi.fn(async () =>
      JSON.stringify({ 'tenant.allowed_identifiers': 'https://tenant-a.op.example.com' })
    ),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
  const env = {
    BASE_DOMAIN: 'op.example.com',
    AUTHRIM_CONFIG: kv,
    DB: sqliteAdapter(inventory),
    DB_ADMIN: sqliteAdapter(admin),
  } as never;
  return { inventory, admin, kv, env };
}

const logger = { info: vi.fn(), error: vi.fn() };
const tenant = (db: SQLiteDatabase) =>
  db.prepare("SELECT lifecycle_state FROM tenants WHERE id = 'tenant-a'").get();
const job = (db: SQLiteDatabase) =>
  db.prepare("SELECT status, progress FROM admin_jobs WHERE id = 'val-1'").get() as {
    status: string;
    progress: string;
  };

describe('accepted reactivation vs a deletion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lifecycleAudit.prepare.mockReturnValue({ record: {}, dispatch: lifecycleAudit.dispatch });
    lifecycleAudit.dispatch.mockResolvedValue(undefined);
  });

  it('a normal accepted resume still activates the tenant and enables its cache', async () => {
    const { inventory, admin, kv, env } = setup();
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
    expect(job(admin).status).toBe('completed');
    expect(kv.put).toHaveBeenCalledWith('v1:tenant-exists:tenant-a', 'true', expect.anything());
  });

  it('a deletion that failed and re-suspended the tenant since acceptance supersedes the job', async () => {
    const { inventory, admin, kv, env } = setup();
    // Deletion started and failed transiently: the tenant is suspended again (a newer version)
    // with its deletion job pending.
    inventory
      .prepare("UPDATE tenants SET updated_at = ? WHERE id = 'tenant-a'")
      .run(ACCEPTED_AT + 5);
    admin
      .prepare(
        "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'pending', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
      )
      .run(ACCEPTED_AT - 100, Math.floor(Date.now() / 1000));
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('partial_failure');
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('a display edit between acceptance and execution does not stop the reactivation', async () => {
    const { inventory, admin, kv, env } = setup();
    inventory
      .prepare("UPDATE tenants SET updated_at = ? WHERE id = 'tenant-a'")
      .run(ACCEPTED_AT + 9);
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
    expect(job(admin).status).toBe('completed');
    expect(kv.put).toHaveBeenCalled();
  });

  it('a deletion accepted after the command supersedes it even if the deletion failed since', async () => {
    const { inventory, admin, kv, env } = setup();
    // Resume accepted at ACCEPTED_AT, then a deletion accepted a second later; its job failed and
    // left the tenant suspended again, the state the old resume started from.
    admin
      .prepare(
        "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'failed', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
      )
      .run(ACCEPTED_AT + 1, ACCEPTED_AT + 5);
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('partial_failure');
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(kv.put).not.toHaveBeenCalled();

    // A NEW resume, accepted after that deletion, activates the tenant.
    admin
      .prepare(
        `INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, created_by, created_at, updated_at, attempt_count, max_attempts)
         SELECT 'val-2', tenant_id, job_type, 'pending', json_set(config, '$.accepted_at', ?), created_by, ?, ?, 0, 3 FROM admin_jobs WHERE id = 'val-1'`
      )
      .run(ACCEPTED_AT + 20, ACCEPTED_AT + 20, ACCEPTED_AT + 20);
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-2');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
    expect(kv.put).toHaveBeenCalledWith('v1:tenant-exists:tenant-a', 'true', expect.anything());
  });

  it('compares wall-clock acceptance times: a tenant version running ahead of the clock does not hide a deletion', async () => {
    const { inventory, admin, kv, env } = setup();
    // The tenant version was T, the resume was accepted in wall-clock second T (so the job's
    // created_at, the new version, is T + 1), and a deletion was accepted in the same second T,
    // then failed and left the tenant suspended.
    const T = ACCEPTED_AT;
    admin.prepare("UPDATE admin_jobs SET created_at = ? WHERE id = 'val-1'").run(T + 1);
    admin
      .prepare(
        "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'failed', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
      )
      .run(T, T + 3);
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('an active deletion job alone blocks the activation, even at the accepted version', async () => {
    const { inventory, admin, kv, env } = setup();
    admin
      .prepare(
        "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'processing', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
      )
      .run(ACCEPTED_AT - 100, Math.floor(Date.now() / 1000));
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('partial_failure');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('a deletion accepted after its jobs were read supersedes it: the tenant version moved', async () => {
    const { inventory, admin, kv, env } = setup();
    const db = (env as { DB: DatabaseAdapter }).DB;
    const execute = db.execute.bind(db);
    let interleaved = false;
    db.execute = async (sql, params) => {
      if (!interleaved && sql.includes('UPDATE tenants SET lifecycle_state = ?')) {
        interleaved = true;
        // Accepted, failed and back to `suspended`, all before the activating statement.
        inventory
          .prepare("UPDATE tenants SET updated_at = updated_at + 2 WHERE id = 'tenant-a'")
          .run();
      }
      return execute(sql, params);
    };
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(interleaved).toBe(true);
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('partial_failure');
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('a deletion job that becomes active after its jobs were read undoes the activation, nothing cached', async () => {
    const { inventory, admin, kv, env } = setup();
    const db = (env as { DB: DatabaseAdapter }).DB;
    const execute = db.execute.bind(db);
    const states: unknown[] = [];
    db.execute = async (sql, params) => {
      if (states.length === 0) {
        // Its tenant move is hidden: the tenant is still at the version that was read.
        admin
          .prepare(
            "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'pending', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
          )
          .run(ACCEPTED_AT - 100, Math.floor(Date.now() / 1000));
      }
      const result = await execute(sql, params);
      states.push(
        inventory
          .prepare("SELECT lifecycle_state, updated_at FROM tenants WHERE id = 'tenant-a'")
          .get()
      );
      return result;
    };
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    const [activated, undone, ...rest] = states as {
      lifecycle_state: string;
      updated_at: number;
    }[];
    expect(rest).toEqual([]);
    expect(activated.lifecycle_state).toBe('active');
    expect(undone).toEqual({
      lifecycle_state: 'suspended',
      updated_at: activated.updated_at + 1,
    });
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('partial_failure');
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(job(admin).progress).toContain('tenant_changed_or_deletion_accepted');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('undoes the activation also when another writer moved only the version since', async () => {
    const { inventory, admin, kv, env } = setup();
    const { DB, DB_ADMIN } = env as { DB: DatabaseAdapter; DB_ADMIN: DatabaseAdapter };
    const execute = DB.execute.bind(DB);
    const queryOne = DB_ADMIN.queryOne.bind(DB_ADMIN);
    const version = () =>
      (
        inventory.prepare("SELECT updated_at FROM tenants WHERE id = 'tenant-a'").get() as {
          updated_at: number;
        }
      ).updated_at;
    let activated = false;
    let edited = 0;
    DB.execute = async (sql, params) => {
      const result = await execute(sql, params);
      activated = true;
      return result;
    };
    DB_ADMIN.queryOne = async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (activated && edited === 0 && sql.includes("job_type = 'tenants/delete'")) {
        inventory
          .prepare("UPDATE tenants SET updated_at = updated_at + 7 WHERE id = 'tenant-a'")
          .run();
        edited = version();
        admin
          .prepare(
            "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'pending', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
          )
          .run(ACCEPTED_AT - 100, Math.floor(Date.now() / 1000));
      }
      return queryOne<T>(sql, params);
    };
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(edited).toBeGreaterThan(0);
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(version()).toBe(edited + 1);
    expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('undoes the activation when the deletion jobs cannot be read after it; the retry activates the tenant', async () => {
    const { inventory, admin, kv, env } = setup();
    const { DB, DB_ADMIN } = env as { DB: DatabaseAdapter; DB_ADMIN: DatabaseAdapter };
    const execute = DB.execute.bind(DB);
    const queryOne = DB_ADMIN.queryOne.bind(DB_ADMIN);
    let activated: unknown = null;
    let failed = false;
    DB.execute = async (sql, params) => {
      const result = await execute(sql, params);
      activated ??= tenant(inventory);
      return result;
    };
    DB_ADMIN.queryOne = async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
      if (activated && !failed && sql.includes("job_type = 'tenants/delete'")) {
        failed = true;
        throw new Error('DB_ADMIN unavailable');
      }
      return queryOne<T>(sql, params);
    };
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(activated).toEqual({ lifecycle_state: 'active' });
    expect(failed).toBe(true);
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
    expect(job(admin).status).toBe('pending');
    expect(kv.put).not.toHaveBeenCalled();

    admin.prepare("UPDATE admin_jobs SET next_run_at = NULL WHERE id = 'val-1'").run();
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
    expect(job(admin).status).toBe('completed');
    expect(kv.put).toHaveBeenCalledWith('v1:tenant-exists:tenant-a', 'true', expect.anything());
  });

  it('a finished deletion job does not block it (a failed one that never quarantined the route: no route row)', async () => {
    const { inventory, admin, env } = setup();
    admin
      .prepare(
        "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'failed', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?)"
      )
      .run(ACCEPTED_AT - 100, Math.floor(Date.now() / 1000));
    await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
    expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
  });

  describe('a failed deletion whose route is still out of service', () => {
    const seedFailedDeletion = (
      admin: SQLiteDatabase,
      options: { routeStatus: string | null; error?: string | null; progress?: string | null }
    ) => {
      admin
        .prepare(
          "INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, error_message, progress, current_step, created_at, updated_at) VALUES ('del-1', 'default', 'tenants/delete', 'failed', '{\"tenant_id\":\"tenant-a\"}', 'tenant-a', 'del-1', ?, ?, ?, ?, ?)"
        )
        .run(
          options.error ?? null,
          options.progress ?? null,
          options.error
            ? ((JSON.parse(options.progress ?? '{}') as { stage?: string }).stage ?? null)
            : null,
          ACCEPTED_AT - 100,
          ACCEPTED_AT - 50
        );
      if (options.routeStatus) {
        admin
          .prepare(
            "INSERT INTO admin_coordination_state (namespace, scope_id, state_key, epoch_or_version, value_json, updated_at) VALUES ('runtime_cache_generation', 'tenant-a', 'runtime_registry', 2, ?, 1)"
          )
          .run(
            JSON.stringify({
              route_status: options.routeStatus,
              quarantine_deny_generation: 1,
              route_state_operation_id: '11111111-2222-4333-8444-555555555555',
            })
          );
      }
    };

    it.each(['quarantining', 'quarantined', 'disabled'])(
      'does not activate the tenant while the route is %s: the job ends superseded, nothing cached',
      async (routeStatus) => {
        const { inventory, admin, kv, env } = setup();
        seedFailedDeletion(admin, { routeStatus });
        await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
        expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
        expect(job(admin).status).toBe('partial_failure');
        expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
        expect(job(admin).progress).toContain('tenant_deletion_failed_use_cancel');
        expect(kv.put).not.toHaveBeenCalled();
      }
    );

    it('fails closed when the route cannot be read: nothing is activated', async () => {
      const { inventory, admin, kv, env } = setup();
      seedFailedDeletion(admin, { routeStatus: 'bogus' });
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
      expect(job(admin).status).not.toBe('completed');
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('activates after the deletion was cancelled (job marked, route active)', async () => {
      const { inventory, admin, kv, env } = setup();
      seedFailedDeletion(admin, {
        routeStatus: 'active',
        error: 'tenant_deletion_cancelled',
        progress: '{"stage":"cancelled"}',
      });
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
      expect(job(admin).status).toBe('completed');
      expect(kv.put).toHaveBeenCalled();
    });

    it('does not activate while the cancel is incomplete, whatever the database route says', async () => {
      for (const routeStatus of ['active', 'quarantined', null]) {
        const { inventory, admin, kv, env } = setup();
        seedFailedDeletion(admin, {
          routeStatus,
          error: 'tenant_deletion_cancelled',
          progress: '{"stage":"cancelling"}',
        });
        await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
        expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
        expect(job(admin).progress).toContain('tenant_deletion_failed_use_cancel');
        expect(kv.put).not.toHaveBeenCalled();
      }
    });

    it('undoes the activation when a cancel marked its jobs between the checks and the write', async () => {
      const { inventory, admin, kv, env } = setup();
      // The route was never quarantined, so the first check lets the activation through.
      seedFailedDeletion(admin, { routeStatus: 'active' });
      const db = (env as { DB: DatabaseAdapter }).DB;
      const execute = db.execute.bind(db);
      const states: { lifecycle_state: string; updated_at: number }[] = [];
      db.execute = async (sql, params) => {
        if (states.length === 0) {
          admin
            .prepare(
              `UPDATE admin_jobs SET error_message = 'tenant_deletion_cancelled', progress = '{"stage":"cancelling"}', current_step = 'cancelling' WHERE id = 'del-1'`
            )
            .run();
        }
        const result = await execute(sql, params);
        states.push(
          inventory
            .prepare("SELECT lifecycle_state, updated_at FROM tenants WHERE id = 'tenant-a'")
            .get() as (typeof states)[number]
        );
        return result;
      };
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(states.map((state) => state.lifecycle_state)).toEqual(['active', 'suspended']);
      expect(states[1].updated_at).toBe(states[0].updated_at + 1);
      expect(job(admin).status).toBe('partial_failure');
      expect(job(admin).progress).toContain('tenant_lifecycle_validation_superseded');
      expect(job(admin).progress).toContain('tenant_deletion_failed_use_cancel');
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('undoes the activation when that cannot be read after it: the job is retried', async () => {
      const { inventory, admin, kv, env } = setup();
      const { DB, DB_ADMIN } = env as { DB: DatabaseAdapter; DB_ADMIN: DatabaseAdapter };
      const execute = DB.execute.bind(DB);
      const query = DB_ADMIN.query.bind(DB_ADMIN);
      let activated: unknown = null;
      let failed = false;
      DB.execute = async (sql, params) => {
        const result = await execute(sql, params);
        activated ??= tenant(inventory);
        return result;
      };
      DB_ADMIN.query = async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
        if (activated && !failed && sql.includes("job_type = 'tenants/delete'")) {
          failed = true;
          throw new Error('DB_ADMIN unavailable');
        }
        return query<T>(sql, params);
      };
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(activated).toEqual({ lifecycle_state: 'active' });
      expect(failed).toBe(true);
      expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
      expect(job(admin).status).toBe('pending');
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('does not activate a completed cancel whose route is non-active', async () => {
      const { inventory, admin, kv, env } = setup();
      seedFailedDeletion(admin, {
        routeStatus: 'quarantined',
        error: 'tenant_deletion_cancelled',
        progress: '{"stage":"cancelled"}',
      });
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(tenant(inventory)).toEqual({ lifecycle_state: 'suspended' });
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('activates when the failed deletion left the route active', async () => {
      const { inventory, admin, env } = setup();
      seedFailedDeletion(admin, { routeStatus: 'active' });
      await processGenericAdminJobNow(env, logger, 'tenant-a', 'val-1');
      expect(tenant(inventory)).toEqual({ lifecycle_state: 'active' });
    });
  });
});
