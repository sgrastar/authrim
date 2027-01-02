import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type {
  AdminAuditLogCreateInput,
  AdminAuthContext,
  DatabaseAdapter,
  Env,
} from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openCoreStore, sqliteAdapterFor } from './helpers/core-schema-sqlite';
import { DatabaseSync, type SQLInputValue, type SQLiteDatabase } from './test-sqlite';

/**
 * Starting and cancelling a tenant deletion on the two databases it is spread over, each with its
 * real current schema: the platform database (`env.DB`: `tenants`, and no `admin_jobs` table) and
 * DB_ADMIN (`admin_jobs`, the route state). No transaction spans them, so what is tested is what
 * each request leaves behind when the other write is refused or fails, and when another request
 * runs between its statements.
 */
const hooks = vi.hoisted(() => ({
  onAudit: null as null | (() => void),
  onPublish: null as null | (() => void),
  d1Adapters: 0,
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  // The bindings of this test are adapters over SQLite already.
  createD1Adapter: (source: DatabaseAdapter) => {
    hooks.d1Adapters += 1;
    return source;
  },
  createAuditLogFromContext: async () => {},
  // What the validation job of a resume checks besides the two databases: a healthy tenant.
  resolveAuthCorePersistenceAdapterFromEnv: async () => ({
    queryOne: async (_sql: string, params: unknown[] = []) => ({
      scope_id: params[0],
      state_key: params[1],
    }),
    query: async () => [],
    execute: async () => ({ success: true, rowsAffected: 1 }),
  }),
  emitRuntimeLogRecords: async () => ({ tenantKey: 'tk', targetResults: [] }),
  // The real one needs PostgreSQL and the log store: here a record is its receipt row, kept with
  // its action and result in the clear.
  AdminAuditLogRepository: class {
    async prepareAuditLog(row: AdminAuditLogCreateInput) {
      return {
        statements: [
          {
            sql: `INSERT INTO admin_audit_log (id, tenant_id, event_kind, action, result, receipt_hmac, created_at)
                  VALUES (?, ?, 'receipt', ?, ?, ?, ?)`,
            params: [row.id, row.tenant_id, row.action, row.result, 'a'.repeat(64), Date.now()],
            expectedRowsAffected: 1,
          },
        ],
        confirm: async () => undefined,
      };
    }
  },
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-emitter', () => ({
  prepareLogIcebergRowWrite: () => ({ record: {}, dispatch: async () => undefined }),
}));
vi.mock('@authrim/ar-lib-core/services/admin-audit-receipts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core/services/admin-audit-receipts')>()),
  confirmAdminAuditReceipt: async () => undefined,
}));
vi.mock('../log-read-adapter', () => ({
  createLogReadAdapter: () => ({ adapter: { queryOne: async () => null } }),
}));
vi.mock('../admin-shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-shared')>()),
  writeAdminAuditLog: async () => {
    hooks.onAudit?.();
    return 'audit-1';
  },
}));
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));
vi.mock('../tenant-runtime-registry-route-state', () => ({
  // Stands in for the publication (its real transition is covered by the real-transition test).
  publishTenantRuntimeRegistryReactivation: async (env: Env, options: { tenantId: string }) => {
    hooks.onPublish?.();
    await (env.DB_ADMIN as unknown as DatabaseAdapter).execute(
      "UPDATE admin_coordination_state SET value_json = json_set(value_json, '$.route_status', 'active') WHERE namespace = 'runtime_cache_generation' AND scope_id = ?",
      [options.tenantId]
    );
    return { routeStatus: 'active' };
  },
}));

import { processGenericAdminJobNow } from '../admin-job-executor';
import { tenantLastWriteOlderThanLease } from '../tenant-deletion-job-predicate';
import {
  adminTenantDeleteHandler,
  adminTenantDeletionCancelHandler,
  adminTenantResumeHandler,
  adminTenantSetDefaultHandler,
  adminTenantUpdateHandler,
} from '../admin-tenants';

const ADMIN_MIGRATIONS = resolve(
  fileURLToPath(new URL('../../../../', import.meta.url)),
  'migrations/admin/d1'
);
/** The clock of every test (only `Date` is faked). */
const NOW = 1_800_000_000;
const LEASE_SECONDS = 120;
const FAILED_JOB = '11111111-2222-4333-8444-555555555555';
const VALIDATION_JOB = 'validation-job';

type Role = 'core' | 'admin';
interface Statement {
  role: Role;
  sql: string;
}
/** Runs around every statement (a batch is one) of both databases. */
type Around = (statement: Statement, run: () => Promise<unknown>) => Promise<unknown>;

interface World {
  core: SQLiteDatabase;
  admin: SQLiteDatabase;
  env: Record<string, unknown>;
  around: Around | null;
  /** Writes that did not move the version of `second` forward although they changed its row. */
  versionFaults: string[];
}

const tenantOf = (world: World, id = 'second') =>
  world.core
    .prepare('SELECT lifecycle_state, is_default, updated_at FROM tenants WHERE id = ?')
    .get(id) as { lifecycle_state: string; is_default: number; updated_at: number };

/**
 * A batch as the PostgreSQL adapter runs it: a statement that did not change the rows it expects
 * rolls the whole batch back. (`sqliteAdapterFor` ignores `expectedRowsAffected`; the D1 adapter
 * throws the same error, but only after D1 has committed.)
 */
function checkedBatch(db: SQLiteDatabase, statements: Parameters<DatabaseAdapter['batch']>[0]) {
  db.exec('BEGIN');
  try {
    const results = statements.map(({ sql, params, expectedRowsAffected }) => {
      const rowsAffected = Number(
        db.prepare(sql).run(...((params ?? []) as SQLInputValue[])).changes
      );
      if (expectedRowsAffected !== undefined && expectedRowsAffected !== rowsAffected) {
        throw new Error('database_batch_rows_affected_mismatch');
      }
      return { rows: [], success: true, rowsAffected };
    });
    db.exec('COMMIT');
    return results;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function instrument(world: World, role: Role, db: SQLiteDatabase): DatabaseAdapter {
  const inner = sqliteAdapterFor(db);
  const observed = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    const checked = async () => {
      const before = tenantOf(world);
      const result = await run();
      const after = tenantOf(world);
      if (
        JSON.stringify(before) !== JSON.stringify(after) &&
        after.updated_at <= before.updated_at
      ) {
        world.versionFaults.push(sql);
      }
      return result;
    };
    return (await (world.around ? world.around({ role, sql }, checked) : checked())) as T;
  };
  return {
    ...inner,
    query: (sql: string, params?: unknown[]) => observed(sql, () => inner.query(sql, params)),
    queryOne: (sql: string, params?: unknown[]) => observed(sql, () => inner.queryOne(sql, params)),
    execute: (sql: string, params?: unknown[]) => observed(sql, () => inner.execute(sql, params)),
    batch: (statements: Parameters<DatabaseAdapter['batch']>[0]) =>
      observed(statements.map(({ sql }) => sql).join(';\n'), async () =>
        checkedBatch(db, statements)
      ),
  } as DatabaseAdapter;
}

interface Seed {
  lifecycle?: string;
  /** Seconds before NOW the tenant was last written. */
  age?: number;
  /** A failed deletion job that left the route quarantined under its id. */
  failed?: boolean | { progress: object };
  /** Its route state (`null`: none recorded). */
  route?: 'active' | 'quarantined' | null;
  /** An accepted resume whose validation job has not run. */
  resumed?: boolean;
  /** Status of another, active deletion job. */
  active?: 'pending' | 'processing';
}

/** The DDL the migrations of a database end with (running them for every world is slow). */
function currentSchema(migrated: SQLiteDatabase): string[] {
  const rows = migrated
    .prepare(
      "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
    )
    .all() as { sql: string }[];
  migrated.close();
  return rows.map(({ sql }) => sql);
}
let schemas: Record<Role, string[]> | null = null;
function openEmpty(role: Role): SQLiteDatabase {
  if (!schemas) {
    const admin = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS)) admin.exec(sql);
    schemas = { core: currentSchema(openCoreStore('other').db), admin: currentSchema(admin) };
  }
  const db = new DatabaseSync(':memory:');
  for (const sql of schemas[role]) db.exec(sql);
  return db;
}

function open(seed: Seed = {}): World {
  const core = openEmpty('core');
  const admin = openEmpty('admin');
  const world: World = { core, admin, env: {}, around: null, versionFaults: [] };
  core
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, lifecycle_state, is_default, default_tenant_guard, created_at, updated_at)
       VALUES ('default', 'default', 'key-default', 'Default', 'active', 1, 'default', 1, 1)`
    )
    .run();
  core
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, lifecycle_state, is_default, created_at, updated_at)
       VALUES ('second', 'second', 'key-second', 'Second', ?, 0, 1, ?)`
    )
    .run(seed.lifecycle ?? 'active', NOW - (seed.age ?? 1000));
  if (seed.failed) {
    const mark = typeof seed.failed === 'object' ? seed.failed.progress : null;
    addJob(world, FAILED_JOB, 'failed', NOW - 5000, {
      error: mark ? 'tenant_deletion_cancelled' : 'tenant_deletion_step_failed',
      progress: mark,
    });
    const route = seed.route === undefined ? 'quarantined' : seed.route;
    if (route) {
      admin
        .prepare(
          "INSERT INTO admin_coordination_state (namespace, scope_id, state_key, epoch_or_version, value_json, updated_at) VALUES ('runtime_cache_generation', 'second', 'runtime_registry', 2, ?, 1)"
        )
        .run(
          JSON.stringify({
            route_status: route,
            quarantine_deny_generation: 1,
            route_state_operation_id: FAILED_JOB,
          })
        );
    }
  }
  if (seed.resumed) {
    admin
      .prepare(
        `INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, created_by, created_at, updated_at, attempt_count, max_attempts)
         VALUES (?, 'second', 'tenants/lifecycle-validation', 'pending', ?, 'admin-1', ?, ?, 0, 3)`
      )
      .run(
        VALIDATION_JOB,
        JSON.stringify({
          command: 'resume',
          validation_kind: 'resume',
          source_state: 'suspended',
          target_state: 'active',
          reason: 'recovering it',
          idempotency_key: 'key-1',
          accepted_at: NOW - 20,
          actor_id: 'admin-1',
        }),
        NOW - 20,
        NOW - 20
      );
  }
  if (seed.active) addJob(world, 'active-job', seed.active, NOW - 10);
  world.env = bindings(world);
  return world;
}

function bindings(world: World): World['env'] {
  return {
    BASE_DOMAIN: 'op.example.com',
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    DB: instrument(world, 'core', world.core),
    DB_ADMIN: instrument(world, 'admin', world.admin),
    CONTROL: {
      getTenantDeletionInventory: async ({ tenantId, operationId }: Record<string, string>) => ({
        environmentId: 'test',
        tenantId,
        operationId,
        state: 'ready',
        lookupShards: [{ lookupShardId: 'l1', bindingRef: 'L1', status: 'active' }],
        tenantShards: [],
      }),
    },
  };
}

function addJob(
  world: World,
  id: string,
  status: string,
  at: number,
  options: { error?: string; progress?: object | null } = {}
) {
  world.admin
    .prepare(
      `INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, tenant_key, control_operation_id, error_message, progress, current_step, created_by, created_at, updated_at)
       VALUES (?, 'default', 'tenants/delete', ?, ?, 'second', ?, ?, ?, ?, 'admin-1', ?, ?)`
    )
    .run(
      id,
      status,
      JSON.stringify({ tenant_id: 'second', marker_aware: true }),
      id,
      options.error ?? null,
      options.progress ? JSON.stringify(options.progress) : null,
      options.error === 'tenant_deletion_cancelled'
        ? ((options.progress as { stage?: string } | null | undefined)?.stage ?? null)
        : null,
      at,
      at
    );
}

const AUTH: AdminAuthContext = {
  userId: 'machine-9',
  actorId: 'machine-9',
  actorType: 'machine',
  authMethod: 'machine_access_token',
  roles: [],
  tenantScope: ['*'],
  permissions: ['admin:*', 'admin:step_up_exempt:tenant.delete'],
  globalPermissions: ['admin:*', 'admin:step_up_exempt:tenant.delete'],
};

interface Answer {
  status: number;
  body: Record<string, unknown>;
}
type Request = (world: World) => Promise<Answer>;

async function send(
  world: World,
  method: 'DELETE' | 'PATCH' | 'POST',
  path: string,
  body?: object
): Promise<Answer> {
  const app = new Hono<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>();
  app.use('*', async (c, next) => {
    c.set('adminAuth', AUTH);
    c.set('tenantId' as never, 'default' as never);
    await next();
  });
  app.patch('/tenants/:id', (c) => adminTenantUpdateHandler(c as never));
  app.delete('/tenants/:id', (c) => adminTenantDeleteHandler(c as never));
  app.post('/tenants/:id/set-default', (c) => adminTenantSetDefaultHandler(c as never));
  app.post('/tenants/:id/cancel', (c) => adminTenantDeletionCancelHandler(c as never));
  app.post('/tenants/:id/resume', (c) => adminTenantResumeHandler(c as never));
  const response = await app.request(
    `/tenants/second${path}`,
    {
      method,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    world.env
  );
  // An error the handler does not catch is answered by Hono, in plain text.
  const json = response.headers.get('Content-Type')?.includes('application/json');
  return {
    status: response.status,
    body: json ? await response.json<Record<string, unknown>>() : {},
  };
}

const del: Request = (world) => send(world, 'DELETE', '');
const setDefault: Request = (world) => send(world, 'POST', '/set-default');
const rename: Request = (world) => send(world, 'PATCH', '', { name: 'Renamed' });
const cancel: Request = (world) => send(world, 'POST', '/cancel', { reason: 'abandoned' });
const resume: Request = (world) =>
  send(world, 'POST', '/resume', {
    expected_state: 'suspended',
    expected_updated_at: tenantOf(world).updated_at,
    reason: 'recovering it',
  });

/**
 * Runs the validation job of an accepted resume: 200 when it activated the tenant, 409 when it
 * ended superseded, 500 when it is to be retried or failed.
 */
const validate: Request = async (world) => {
  const puts: string[] = [];
  await processGenericAdminJobNow(
    {
      ...world.env,
      AUTHRIM_CONFIG: {
        get: async () =>
          JSON.stringify({ 'tenant.allowed_identifiers': 'https://second.op.example.com' }),
        put: async (key: string) => void puts.push(key),
        delete: async () => undefined,
      },
    } as unknown as Env,
    { info: () => undefined, error: () => undefined },
    'second',
    VALIDATION_JOB
  );
  const job = world.admin
    .prepare('SELECT status, progress FROM admin_jobs WHERE id = ?')
    .get(VALIDATION_JOB) as { status: string; progress: string | null };
  return {
    status: { completed: 200, partial_failure: 409 }[job.status] ?? 500,
    body: { progress: job.progress, cached: puts.includes('v1:tenant-exists:second') },
  };
};

interface JobRow {
  id: string;
  status: string;
  config: string;
  error_message: string | null;
  progress: string | null;
  current_step: string | null;
  tenant_key: string | null;
  control_operation_id: string | null;
}
const deletionJobs = (world: World) =>
  world.admin
    .prepare(
      "SELECT id, status, config, error_message, progress, current_step, tenant_key, control_operation_id FROM admin_jobs WHERE job_type = 'tenants/delete' ORDER BY created_at, id"
    )
    .all() as JobRow[];
const activeJobs = (world: World) =>
  deletionJobs(world).filter((job) => ['pending', 'processing'].includes(job.status));
const versionIn = (job: JobRow) =>
  (JSON.parse(job.config) as { tenant_version?: number }).tenant_version;
const stageOf = (job: JobRow) =>
  (JSON.parse(job.progress ?? '{}') as { stage?: string }).stage ?? null;
const cancelling = (world: World) =>
  deletionJobs(world).filter(
    (job) => job.error_message === 'tenant_deletion_cancelled' && stageOf(job) !== 'cancelled'
  );

/** The statement that keeps the deletion job. */
const isJobInsert = ({ role, sql }: Statement) =>
  role === 'admin' && sql.includes('INSERT INTO admin_jobs') && sql.includes('WHERE NOT EXISTS');
const isMoveToDeleting = ({ role, sql }: Statement) =>
  role === 'core' && sql.includes("SET lifecycle_state = 'deleting'");

/** Runs `action` once, right before the first statement `match` accepts. */
function before(world: World, match: (s: Statement) => boolean, action: () => unknown) {
  world.around = async (statement, run) => {
    if (match(statement)) {
      world.around = null;
      await action();
    }
    return run();
  };
}

beforeEach(() => {
  hooks.onAudit = null;
  hooks.onPublish = null;
  hooks.d1Adapters = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the SQL of the deletion path', () => {
  const SOURCE = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const codeOf = (file: string) =>
    readFileSync(resolve(SOURCE, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  it('reads no JSON in the database', () => {
    const files = readdirSync(SOURCE).filter((file) => /^tenant-deletion-.*\.ts$/.test(file));
    expect(files).toContain('tenant-deletion-cancel.ts');
    for (const file of files) expect(codeOf(file), file).not.toMatch(/json_(extract|set)/i);
    expect(codeOf('admin-tenants.ts')).not.toMatch(/json_(extract|set)\s*\(\s*(config|progress)/i);
  });
});

describe('whether the last write of a tenant is older than a request can live', () => {
  it.each([
    [NOW - LEASE_SECONDS - 1, true],
    [NOW - LEASE_SECONDS, true],
    [NOW - LEASE_SECONDS + 1, false],
    [NOW, false],
    [NOW + 60, false],
    [NOW + LEASE_SECONDS, false],
    // Too far ahead of the clock to tell a time.
    [NOW + LEASE_SECONDS + 1, true],
    [NOW * 1000, true],
  ])('a version of %d: %s', (version, old) => {
    expect(tenantLastWriteOlderThanLease(version, NOW)).toBe(old);
  });
});

describe('accepting a deletion over two databases', () => {
  it('works with a platform database that has no admin_jobs table: job in DB_ADMIN, tenant deleting', async () => {
    const world = open();
    expect(
      world.core.prepare("SELECT name FROM sqlite_master WHERE name = 'admin_jobs'").all()
    ).toEqual([]);
    const answer = await del(world);
    expect(answer).toMatchObject({ status: 202, body: { status: 'pending' } });
    expect(tenantOf(world)).toEqual({
      lifecycle_state: 'deleting',
      is_default: 0,
      updated_at: NOW,
    });
    expect(deletionJobs(world)).toHaveLength(1);
    expect(deletionJobs(world)[0]).toMatchObject({
      id: answer.body.job_id,
      status: 'pending',
      tenant_key: 'second',
      control_operation_id: answer.body.job_id,
      current_step: null,
    });
    expect(JSON.parse(deletionJobs(world)[0].config)).toEqual({
      tenant_id: 'second',
      marker_aware: true,
      tenant_version: NOW,
    });
  });

  it('records in the job the version the tenant was moved to, also when that runs ahead of the clock', async () => {
    const world = open({ age: -50 });
    expect((await del(world)).status).toBe(202);
    expect(tenantOf(world).updated_at).toBe(NOW + 51);
    expect(versionIn(deletionJobs(world)[0])).toBe(NOW + 51);
  });

  it.each(['active', 'suspended', 'frozen', 'migration_read_only'])(
    'refuses a %s tenant that has an active deletion job, leaving its row untouched (409)',
    async (lifecycle) => {
      for (const active of ['pending', 'processing'] as const) {
        const world = open({ lifecycle, active });
        const untouched = tenantOf(world);
        expect(await del(world)).toMatchObject({
          status: 409,
          body: { error: 'tenant_state_changed' },
        });
        expect(tenantOf(world)).toEqual(untouched);
        expect(deletionJobs(world).map((job) => job.id)).toEqual(['active-job']);
      }
    }
  );

  it.each(['active', 'suspended', 'frozen', 'migration_read_only'])(
    'leaves a %s tenant deleting when another deletion job became active before the INSERT (409)',
    async (lifecycle) => {
      const world = open({ lifecycle });
      before(world, isJobInsert, () => addJob(world, 'active-job', 'pending', NOW));
      expect(await del(world)).toMatchObject({
        status: 409,
        body: { error: 'tenant_state_changed' },
      });
      // The tenant is that job's: not moved back into service.
      expect(tenantOf(world)).toEqual({
        lifecycle_state: 'deleting',
        is_default: 0,
        updated_at: NOW,
      });
      expect(deletionJobs(world).map((job) => job.id)).toEqual(['active-job']);
      expect(world.versionFaults).toEqual([]);
    }
  );

  it('moves the tenant back when the INSERT was refused by an incomplete cancel, no job being active (409)', async () => {
    const world = open({
      lifecycle: 'suspended',
      failed: { progress: { stage: 'cancelling', cancelling_at: NOW - 3600 } },
    });
    expect(await del(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    // Moved to `deleting` at NOW, and back one version later.
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });
    expect(activeJobs(world)).toEqual([]);
    expect(world.versionFaults).toEqual([]);
  });

  it('a job INSERT that throws and was not applied moves the tenant back (500)', async () => {
    const world = open({ lifecycle: 'suspended' });
    world.around = async (statement, run) => {
      if (isJobInsert(statement)) throw new Error('DB_ADMIN unavailable');
      return run();
    };
    expect((await del(world)).status).toBe(500);
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });
    expect(deletionJobs(world)).toEqual([]);
  });

  it('a job INSERT that throws but was applied is accepted (202)', async () => {
    const world = open();
    world.around = async (statement, run) => {
      const result = await run();
      if (isJobInsert(statement)) throw new Error('response lost');
      return result;
    };
    const answer = await del(world);
    expect(answer.status).toBe(202);
    expect(tenantOf(world).lifecycle_state).toBe('deleting');
    expect(activeJobs(world).map((job) => job.id)).toEqual([answer.body.job_id]);
  });

  it.each([true, false])(
    'a job INSERT that throws and cannot be looked up leaves the tenant deleting (applied: %s), and the request can be repeated',
    async (applied) => {
      const world = open();
      let failed = false;
      world.around = async (statement, run) => {
        if (failed && statement.role === 'admin') throw new Error('DB_ADMIN unavailable');
        if (!isJobInsert(statement)) return run();
        failed = true;
        if (applied) await run();
        throw new Error('response lost');
      };
      expect((await del(world)).status).toBe(500);
      expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'deleting', updated_at: NOW });
      expect(activeJobs(world)).toHaveLength(applied ? 1 : 0);

      world.around = null;
      // At once it may still be a request between its two writes; after the lease it is not.
      expect((await del(world)).status).toBe(400);
      vi.setSystemTime((NOW + LEASE_SECONDS) * 1000);
      expect((await del(world)).status).toBe(applied ? 400 : 202);
      expect(tenantOf(world).lifecycle_state).toBe('deleting');
      expect(activeJobs(world)).toHaveLength(1);
    }
  );

  it('whatever single statement fails, applied or not, no job is kept for a tenant that is not deleting, and a repeat after the lease ends with exactly one job', async () => {
    let statements = 0;
    for (const applied of [false, true]) {
      for (let position = 0; ; position += 1) {
        vi.setSystemTime(NOW * 1000);
        const world = open();
        let index = 0;
        let hit = false;
        world.around = async (_statement, run) => {
          if (index++ !== position) return run();
          hit = true;
          if (applied) await run();
          throw new Error('response lost');
        };
        await del(world);
        if (!hit) break;
        statements += 1;
        world.around = null;
        const label = `statement ${position}, applied ${applied}`;
        if (activeJobs(world).length > 0) {
          expect(tenantOf(world).lifecycle_state, label).toBe('deleting');
        }
        vi.setSystemTime((NOW + LEASE_SECONDS + 5) * 1000);
        await del(world);
        expect(tenantOf(world).lifecycle_state, label).toBe('deleting');
        expect(activeJobs(world), label).toHaveLength(1);
        expect(world.versionFaults, label).toEqual([]);
      }
    }
    // The tenant read, the route read, the two writes: each failed both ways at least.
    expect(statements).toBeGreaterThanOrEqual(8);
  });
});

describe('requesting a deletion again', () => {
  it('queues the job of a tenant left deleting without one, once its last write is 120 s old', async () => {
    const world = open({ lifecycle: 'deleting', age: LEASE_SECONDS });
    const answer = await del(world);
    expect(answer.status).toBe(202);
    expect(activeJobs(world).map((job) => job.id)).toEqual([answer.body.job_id]);
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'deleting', updated_at: NOW });
  });

  it('queues it too when its version is far ahead of the clock (milliseconds), and not when it is a little ahead', async () => {
    const world = open({ lifecycle: 'deleting', age: NOW - NOW * 1000 });
    const answer = await del(world);
    expect(answer.status).toBe(202);
    expect(activeJobs(world).map((job) => job.id)).toEqual([answer.body.job_id]);
    expect(tenantOf(world)).toMatchObject({
      lifecycle_state: 'deleting',
      updated_at: NOW * 1000 + 1,
    });

    const near = open({ lifecycle: 'deleting', age: -60 });
    const untouched = tenantOf(near);
    expect((await del(near)).status).toBe(400);
    expect(tenantOf(near)).toEqual(untouched);
    expect(deletionJobs(near)).toEqual([]);
  });

  it('refuses it inside that time as any deleting tenant, writing nothing: a delete may be between its two writes', async () => {
    const world = open({ lifecycle: 'deleting', age: LEASE_SECONDS - 1 });
    const untouched = tenantOf(world);
    const refused = await del(world);
    const active = await del(open({ lifecycle: 'deleting', active: 'pending' }));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe(active.body.error);
    expect(tenantOf(world)).toEqual(untouched);
    expect(deletionJobs(world)).toEqual([]);
  });

  it('is refused before any write while a cancel of the tenant is incomplete', async () => {
    const world = open({
      lifecycle: 'deleting',
      failed: { progress: { stage: 'cancelling', cancelling_at: NOW - 3600 } },
    });
    const untouched = tenantOf(world);
    expect(await del(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(tenantOf(world)).toEqual(untouched);
    expect(activeJobs(world)).toEqual([]);
  });

  it.each<[string, Seed, Request, number, string | null]>([
    ['a delete of a deleting tenant', { lifecycle: 'deleting' }, del, 400, null],
    ['a delete', { lifecycle: 'suspended' }, del, 409, 'tenant_state_changed'],
    ['a resume', { lifecycle: 'suspended' }, resume, 409, 'tenant_deletion_in_progress'],
    ['a set-default', {}, setDefault, 409, 'tenant_deletion_in_progress'],
    [
      'a cancel',
      { lifecycle: 'suspended', failed: true },
      cancel,
      409,
      'tenant_deletion_in_progress',
    ],
    [
      'the validation of an accepted resume',
      { lifecycle: 'suspended', resumed: true },
      validate,
      409,
      null,
    ],
  ])(
    'does not take a job processing for hours for an abandoned one: %s is refused',
    async (_name, seed, request, status, error) => {
      const world = open(seed);
      addJob(world, 'old', 'processing', NOW - 7 * 60 * 60);
      const tenant = tenantOf(world);
      const jobs = deletionJobs(world);
      const answer = await request(world);
      expect(answer.status).toBe(status);
      if (error) expect(answer.body.error).toBe(error);
      expect(tenantOf(world)).toEqual(tenant);
      expect(deletionJobs(world)).toEqual(jobs);
    }
  );

  it.each(['pending', 'processing'] as const)(
    'refuses a deleting tenant whose job is %s, without a second job',
    async (active) => {
      const world = open({ lifecycle: 'deleting', active });
      const untouched = tenantOf(world);
      expect((await del(world)).status).toBe(400);
      expect(deletionJobs(world).map((job) => job.id)).toEqual(['active-job']);
      expect(tenantOf(world)).toEqual(untouched);
    }
  );

  it('does not move the tenant back when the job of a repeated request cannot be kept', async () => {
    const world = open({ lifecycle: 'deleting' });
    world.around = async (statement, run) => {
      if (isJobInsert(statement)) throw new Error('DB_ADMIN unavailable');
      return run();
    };
    expect((await del(world)).status).toBe(500);
    expect(tenantOf(world).lifecycle_state).toBe('deleting');
  });
});

describe('two requests interleaved', () => {
  interface Outcome {
    label: string;
    world: World;
    first: Answer;
    second: Answer;
  }

  /**
   * Runs the two requests with every pair of switches: `first` up to some statement (reads and
   * writes of both databases), `second` up to some statement, the rest of `first`, the rest of
   * `second`. That includes each of them running whole inside the other, and one after the other.
   */
  async function interleave(seed: Seed, first: Request, second: Request): Promise<Outcome[]> {
    const outcomes: Outcome[] = [];
    for (let i = 0; ; i += 1) {
      let firstPaused = true;
      for (let j = 1; ; j += 1) {
        const world = open(seed);
        const one = actor(world, i);
        const two = actor(world, j);
        const firstAnswer = first(one.world);
        firstPaused = await one.pausedOrDone(firstAnswer);
        const secondAnswer = second(two.world);
        const secondPaused = await two.pausedOrDone(secondAnswer);
        one.release();
        const answered = await firstAnswer;
        two.release();
        outcomes.push({
          label: `first to ${one.at()}, second to ${two.at()}`,
          world,
          first: answered,
          second: await secondAnswer,
        });
        if (!secondPaused) break;
      }
      if (!firstPaused) return outcomes;
    }
  }

  /** The world as one request uses it: its statements stop after `budget` until released. */
  function actor(world: World, budget: number) {
    let left = budget;
    let at = 'its end';
    let release = (): void => undefined;
    const released = new Promise<void>((done) => (release = done));
    let pause = (): void => undefined;
    const paused = new Promise<true>((done) => (pause = () => done(true)));
    const gate: Around = async (statement, run) => {
      if (left === 0) {
        at = `${statement.role} ${statement.sql.trim().slice(0, 70)}`;
        pause();
        await released;
      }
      left -= 1;
      return run();
    };
    const own: World = { ...world, around: gate };
    own.env = bindings(own);
    return {
      world: own,
      pausedOrDone: (answer: Promise<Answer>) =>
        Promise.race([paused, answer.then(() => false as const)]),
      release: () => release(),
      at: () => at,
    };
  }

  /** What holds after any two requests none of whose writes threw. */
  function expectConsistent({ label, world, first, second }: Outcome, deletes: Answer[]) {
    const tenant = tenantOf(world);
    const active = activeJobs(world);
    expect([first.status, second.status], label).not.toContain(500);
    expect(world.versionFaults, label).toEqual([]);
    // Every accepted deletion has its job, and there is never a second one.
    expect(active.length, label).toBeLessThanOrEqual(1);
    expect(
      active.map((job) => job.id),
      label
    ).toEqual(deletes.filter(({ status }) => status === 202).map(({ body }) => body.job_id));
    // A tenant is `deleting` exactly when it has an active job.
    expect(tenant.lifecycle_state === 'deleting', label).toBe(active.length === 1);
    if (active.length > 0) {
      expect(tenant.is_default, label).toBe(0);
      // The job carries the version of its acceptance; the tenant's only moves forward.
      expect(versionIn(active[0]), label).toEqual(expect.any(Number));
      expect(versionIn(active[0]), label).toBeLessThanOrEqual(tenant.updated_at);
      expect(cancelling(world), label).toEqual([]);
    }
  }
  const statuses = (outcomes: Outcome[]) =>
    new Set(outcomes.map(({ first, second }) => `${first.status}/${second.status}`));

  it.each<[string, Seed]>([
    ['an active tenant', {}],
    ['a suspended tenant with a failed deletion', { lifecycle: 'suspended', failed: true }],
    ['a tenant left deleting without a job', { lifecycle: 'deleting' }],
  ])('delete and delete of %s: exactly one job', async (_name, seed) => {
    const outcomes = await interleave(seed, del, del);
    for (const outcome of outcomes) {
      expectConsistent(outcome, [outcome.first, outcome.second]);
      expect(activeJobs(outcome.world), outcome.label).toHaveLength(1);
    }
    // Both the earlier and the later request win somewhere.
    expect(statuses(outcomes)).toContain('409/202');
    expect(statuses(outcomes)).toContain('202/400');
  });

  it('a delete that runs between the two writes of another is refused, and the other is accepted', async () => {
    const world = open();
    let inner: Answer | null = null;
    before(world, isJobInsert, async () => {
      expect(tenantOf(world).lifecycle_state).toBe('deleting');
      inner = await del(world);
    });
    const outer = await del(world);
    expect(outer.status).toBe(202);
    expect(inner).toMatchObject({ status: 400 });
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'deleting', updated_at: NOW });
    expect(activeJobs(world).map((job) => job.id)).toEqual([outer.body.job_id]);
    expect(versionIn(activeJobs(world)[0])).toBe(NOW);
  });

  const CANCELLABLE: [string, Seed][] = [
    ['a suspended tenant', { lifecycle: 'suspended', failed: true }],
    ['a tenant left deleting without a job', { lifecycle: 'deleting', failed: true }],
  ];

  it.each(CANCELLABLE)('a cancel during a delete of %s', async (_name, seed) => {
    const outcomes = await interleave(seed, del, cancel);
    for (const outcome of outcomes) {
      expectConsistent(outcome, [outcome.first]);
      expect(cancelling(outcome.world), outcome.label).toEqual([]);
    }
    expect(statuses(outcomes)).toContain('409/200');
    expect(statuses(outcomes)).toContain('202/409');
  });

  it.each(CANCELLABLE)('a delete during a cancel of %s', async (_name, seed) => {
    const outcomes = await interleave(seed, cancel, del);
    for (const outcome of outcomes) {
      expectConsistent(outcome, [outcome.second]);
      expect(cancelling(outcome.world), outcome.label).toEqual([]);
    }
    expect(statuses(outcomes)).toContain('409/202');
    // Marked and not yet finished: the delete is refused and the cancel completes.
    expect(statuses(outcomes)).toContain('200/409');
  });

  it('a set-default during a delete, and a delete during a set-default: never a default tenant with a deletion job', async () => {
    const during = await interleave({}, del, setDefault);
    for (const outcome of during) expectConsistent(outcome, [outcome.first]);
    expect(statuses(during)).toContain('409/200');

    const around = await interleave({}, setDefault, del);
    for (const outcome of around) {
      expectConsistent(outcome, [outcome.second]);
      // Whoever lost, exactly one tenant is the default.
      const defaults = outcome.world.core
        .prepare('SELECT COUNT(*) AS n FROM tenants WHERE is_default = 1')
        .get() as { n: number };
      expect(defaults.n, outcome.label).toBe(1);
    }
    expect(statuses(around)).toContain('409/202');
  });

  it('a resume during a delete, and a delete during a resume: never a resumed tenant with a deletion job', async () => {
    const seed: Seed = { lifecycle: 'suspended' };
    const during = await interleave(seed, del, resume);
    for (const outcome of during) expectConsistent(outcome, [outcome.first]);
    expect(statuses(during)).toContain('409/202');
    expect(statuses(during)).toContain('202/409');

    const around = await interleave(seed, resume, del);
    for (const outcome of around) expectConsistent(outcome, [outcome.second]);
    expect(statuses(around)).toContain('409/202');
  });

  it.each<[string, Seed['failed']]>([
    ['not marked', true],
    [
      'whose mark has outlived its lease',
      { progress: { stage: 'cancelling', cancelling_at: NOW - 3600, cancelled_by: 'admin-1' } },
    ],
  ])('two cancels of a failed deletion %s: never both complete it', async (_name, failed) => {
    const outcomes = await interleave({ lifecycle: 'suspended', failed }, cancel, cancel);
    for (const { label, world, first, second } of outcomes) {
      const answers = [first, second];
      expect([200, 409], label).toEqual(expect.arrayContaining(answers.map((a) => a.status)));
      const completed = answers.filter((a) => a.status === 200 && !a.body.already_cancelled);
      expect(completed.length, label).toBeLessThanOrEqual(1);
      expect(tenantOf(world).lifecycle_state, label).toBe('suspended');
      expect(world.versionFaults, label).toEqual([]);
      if (completed.length === 1) {
        expect(cancelling(world), label).toEqual([]);
        continue;
      }
      // Each stopped the other: a repeat completes it, at the latest once the lease has passed.
      vi.setSystemTime((NOW + LEASE_SECONDS + 10) * 1000);
      expect((await cancel(world)).status, label).toBe(200);
      expect(cancelling(world), label).toEqual([]);
      vi.setSystemTime(NOW * 1000);
    }
    expect(statuses(outcomes)).toContain('200/409');
    expect(statuses(outcomes)).toContain('409/200');
  });

  it('takes a stale mark over only as it was read: the cancel that took it first keeps it', async () => {
    const world = open({
      lifecycle: 'suspended',
      failed: { progress: { stage: 'cancelling', cancelling_at: NOW - 3600, cancelled_by: 'x' } },
    });
    const taken = JSON.stringify({ stage: 'cancelling', cancelling_at: NOW - 1800 });
    before(
      world,
      ({ role, sql }) => role === 'admin' && sql.startsWith('UPDATE admin_jobs'),
      () => world.admin.prepare('UPDATE admin_jobs SET progress = ?').run(taken)
    );
    expect(await cancel(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(deletionJobs(world).map((job) => [job.progress, job.current_step])).toEqual([
      [taken, 'cancelling'],
    ]);
  });

  const CANCELLED_WHILE_RESUMED: [string, Seed][] = [
    ['active', { route: 'active' }],
    ['not recorded', { route: null }],
    ['quarantined', { route: 'quarantined' }],
  ];

  function expectOneWinner(
    { label, world }: Pick<Outcome, 'label' | 'world'>,
    cancelled: Answer,
    validated: Answer
  ) {
    const { lifecycle_state: state } = tenantOf(world);
    expect([cancelled.status, validated.status], label).not.toContain(500);
    expect(world.versionFaults, label).toEqual([]);
    expect(cancelling(world), label).toEqual([]);
    // Active, and cached as such, exactly when the validation job says it activated it.
    expect(state, label).toBe(validated.status === 200 ? 'active' : 'suspended');
    expect(validated.body.cached, label).toBe(validated.status === 200);
  }

  /** One request that runs in as many pieces as asked: `to(stop)` runs it up to a statement. */
  function stepped(world: World, request: Request) {
    let stop: (statement: Statement) => boolean = () => false;
    let stopped = (): void => undefined;
    let go = (): void => undefined;
    let answer: Promise<Answer> | null = null;
    const own: World = {
      ...world,
      around: async (statement, run) => {
        if (stop(statement)) {
          await new Promise<void>((resume) => {
            go = resume;
            stopped();
          });
        }
        return run();
      },
    };
    own.env = bindings(own);
    /** True when it stopped before a statement `next` accepts, false when it was answered. */
    const to = (next: typeof stop) =>
      new Promise<boolean>((done, failed) => {
        stop = next;
        stopped = () => done(true);
        if (answer) go();
        else answer = request(own);
        answer.then(() => done(false), failed);
      });
    return {
      to,
      answered: async (): Promise<Answer> => {
        await to(() => false);
        return answer as unknown as Promise<Answer>;
      },
    };
  }
  /** Stops before the statement that comes after `count` more. */
  const after = (count: number) => {
    let left = count;
    return () => left-- === 0;
  };

  it.each(CANCELLED_WHILE_RESUMED)(
    'a cancel and the validation of an accepted resume (route %s): never an active tenant with a job still marked cancelling',
    async (_route, { route }) => {
      const seed: Seed = { lifecycle: 'suspended', failed: true, route, resumed: true };
      const during = await interleave(seed, cancel, validate);
      for (const outcome of during) expectOneWinner(outcome, outcome.first, outcome.second);
      const around = await interleave(seed, validate, cancel);
      for (const outcome of around) expectOneWinner(outcome, outcome.second, outcome.first);
      const all = [
        ...during,
        ...around.map((outcome) => ({ ...outcome, first: outcome.second, second: outcome.first })),
      ];
      // The cancel (first) and the validation (second) each win somewhere.
      expect(statuses(all)).toContain('200/409');
      if (route !== 'quarantined') {
        expect(statuses(all)).toContain('409/200');
      }
    }
  );

  it('a validation that read the tenant after the write of a cancel and before its marks, at every further boundary of both', async () => {
    let undone = 0;
    for (let i = 0, validating = true; validating; i += 1) {
      for (let j = 0, marking = true; marking; j += 1) {
        const world = open({
          lifecycle: 'suspended',
          failed: true,
          route: 'active',
          resumed: true,
        });
        const one = stepped(world, cancel);
        const two = stepped(world, validate);
        const isMark = ({ role, sql }: Statement) =>
          role === 'admin' && /^UPDATE admin_jobs\s+SET error_message = \?/.test(sql);
        expect(await one.to(isMark)).toBe(true);
        validating = await two.to(after(i));
        // From its marks on (the first statement to run is the marking batch).
        marking = await one.to(after(j));
        const validated = await two.answered();
        const cancelled = await one.answered();
        const label = `validation to ${i}, cancel to ${j} past its marks`;
        expectOneWinner({ label, world }, cancelled, validated);
        // Seen after the activating write only, which was undone: written (+1) and back (+2).
        if (
          String(validated.body.progress).includes('tenant_deletion_failed_use_cancel') &&
          tenantOf(world).updated_at === NOW + 2
        ) {
          undone += 1;
        }
      }
    }
    expect(undone).toBeGreaterThan(0);
  });

  it.each(CANCELLED_WHILE_RESUMED)(
    'a cancel and a resume command (route %s): the tenant stays suspended, no job marked cancelling',
    async (_route, { route }) => {
      const seed: Seed = { lifecycle: 'suspended', failed: true, route };
      const outcomes = [
        ...(await interleave(seed, cancel, resume)),
        ...(await interleave(seed, resume, cancel)),
      ];
      for (const { label, world, first, second } of outcomes) {
        expect([first.status, second.status], label).not.toContain(500);
        expect(world.versionFaults, label).toEqual([]);
        expect(cancelling(world), label).toEqual([]);
        expect(tenantOf(world).lifecycle_state, label).toBe('suspended');
      }
    }
  );

  it('a resume undoes its write when a cancel marked its jobs between its first look and the write', async () => {
    const world = open({ lifecycle: 'suspended', failed: true, route: 'active' });
    before(
      world,
      ({ role, sql }) =>
        role === 'core' && sql.startsWith('UPDATE tenants SET lifecycle_state = ?'),
      () =>
        world.admin
          .prepare(
            "UPDATE admin_jobs SET error_message = 'tenant_deletion_cancelled', progress = ?, current_step = 'cancelling' WHERE id = ?"
          )
          .run(JSON.stringify({ stage: 'cancelling', cancelling_at: NOW }), FAILED_JOB)
    );
    expect(await resume(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_deletion_failed_use_cancel' },
    });
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });
    // No validation job.
    expect(world.admin.prepare('SELECT id FROM admin_jobs').all()).toEqual([{ id: FAILED_JOB }]);
    expect(world.versionFaults).toEqual([]);
  });

  it('two deletes during an incomplete cancel are both refused, and the tenant is not left deleting', async () => {
    const world = open({
      lifecycle: 'suspended',
      failed: { progress: { stage: 'cancelling', cancelling_at: NOW - 3600 } },
    });
    let inner: Answer | null = null;
    before(world, isJobInsert, async () => {
      // Finds the tenant `deleting` with no job, and is refused before it writes anything.
      const moved = tenantOf(world);
      inner = await del(world);
      expect(tenantOf(world)).toEqual(moved);
    });
    expect((await del(world)).status).toBe(409);
    expect(inner).toMatchObject({ status: 400 });
    expect(activeJobs(world)).toEqual([]);
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });

    expect((await cancel(world)).status).toBe(200);
    expect(cancelling(world)).toEqual([]);
  });

  it('a resume undoes its write also when another writer moved only the version since', async () => {
    const world = open({ lifecycle: 'suspended' });
    let written = false;
    world.around = async (statement, run) => {
      if (written && statement.role === 'admin') {
        world.around = null;
        addJob(world, 'active-job', 'pending', NOW);
        world.core
          .prepare("UPDATE tenants SET updated_at = updated_at + 7 WHERE id = 'second'")
          .run();
      }
      const result = await run();
      if (statement.role === 'core' && statement.sql.startsWith('UPDATE tenants')) written = true;
      return result;
    };
    expect(await resume(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_deletion_in_progress' },
    });
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 8 });
    expect(world.versionFaults).toEqual([]);
  });

  it('a resume undoes its write when the jobs cannot be read after it, and fails', async () => {
    const world = open({ lifecycle: 'suspended' });
    let written = false;
    world.around = async (statement, run) => {
      if (written && statement.role === 'admin') throw new Error('DB_ADMIN unavailable');
      const result = await run();
      if (statement.role === 'core' && statement.sql.startsWith('UPDATE tenants')) written = true;
      return result;
    };
    expect((await resume(world)).status).toBe(500);
    expect(written).toBe(true);
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });
    expect(world.admin.prepare('SELECT id FROM admin_jobs').all()).toEqual([]);

    world.around = null;
    expect((await resume(world)).status).toBe(202);
  });

  it('a resume undoes its write when a deletion job became active between its first look and the write', async () => {
    const world = open({ lifecycle: 'suspended' });
    before(
      world,
      ({ role, sql }) =>
        role === 'core' && sql.startsWith('UPDATE tenants SET lifecycle_state = ?'),
      () => addJob(world, 'active-job', 'pending', NOW)
    );
    expect(await resume(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_deletion_in_progress' },
    });
    // Written at NOW, undone one version later; no validation job.
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW + 1 });
    expect(world.admin.prepare('SELECT id FROM admin_jobs').all()).toEqual([{ id: 'active-job' }]);
    expect(world.versionFaults).toEqual([]);
  });
});

describe('the version of the tenants a set-default writes', () => {
  it('moves forward for the old default too, when its version runs ahead of the clock', async () => {
    const world = open();
    world.core.prepare("UPDATE tenants SET updated_at = ? WHERE id = 'default'").run(NOW + 5);
    expect((await setDefault(world)).status).toBe(200);
    expect(tenantOf(world, 'default').is_default).toBe(0);
    expect(tenantOf(world, 'default').updated_at).toBeGreaterThan(NOW + 5);
  });

  it('commits nothing when only its second statement does not apply', async () => {
    const world = open();
    const tenants = () => [tenantOf(world, 'default'), tenantOf(world)];
    const atStart = tenants();
    // Stands in for a write another connection commits between the two statements (possible where
    // the statements of a batch are not isolated): the old default was cleared already.
    world.core.exec(
      `CREATE TRIGGER second_statement_matches_nothing BEFORE UPDATE ON tenants
         WHEN NEW.id = 'second' AND NEW.is_default = 1
         BEGIN SELECT RAISE(IGNORE); END`
    );
    let clearedFirst = false;
    world.core.function('note_cleared', () => {
      clearedFirst = true;
      return 1;
    });
    world.core.exec(
      `CREATE TRIGGER first_statement_applied AFTER UPDATE ON tenants
         WHEN OLD.is_default = 1 AND NEW.is_default = 0
         BEGIN SELECT note_cleared(); END`
    );
    expect(await setDefault(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(clearedFirst).toBe(true);
    expect(tenants()).toEqual(atStart);
  });
});

describe('the version a tenant update writes', () => {
  it.each([
    ['the clock, when the stored version is older', NOW - 1000, NOW],
    ['one more than the stored version, when that is the clock', NOW, NOW + 1],
    ['one more than the stored version, when that runs ahead', NOW + 5, NOW + 6],
  ])('is %s', async (_label, stored, written) => {
    const world = open();
    world.core.prepare("UPDATE tenants SET updated_at = ? WHERE id = 'second'").run(stored);
    expect((await rename(world)).status).toBe(200);
    expect(tenantOf(world).updated_at).toBe(written);
  });

  it('makes a set-default that read the tenant before it lose, in the same second too', async () => {
    const world = open({ age: 0 });
    before(
      world,
      ({ role, sql }) => role === 'core' && sql.includes('SET is_default = 1'),
      async () => expect((await rename(world)).status).toBe(200)
    );
    expect((await setDefault(world)).status).toBe(409);
    expect(tenantOf(world, 'default').is_default).toBe(1);
    expect(tenantOf(world).is_default).toBe(0);
  });

  it('is not written over a deletion accepted between its read and its write (409)', async () => {
    const world = open();
    before(
      world,
      ({ role, sql }) => role === 'core' && sql.startsWith('UPDATE tenants SET name = ?'),
      async () => {
        vi.setSystemTime((NOW + 5) * 1000);
        expect((await del(world)).status).toBe(202);
      }
    );
    expect(await rename(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(world.core.prepare("SELECT name FROM tenants WHERE id = 'second'").get()).toEqual({
      name: 'Second',
    });
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'deleting', updated_at: NOW + 5 });
    expect(activeJobs(world).map(versionIn)).toEqual([NOW + 5]);
  });

  it('leaves an accepted deletion with its job, at a version not below the job’s', async () => {
    const world = open();
    expect((await del(world)).status).toBe(202);
    const [job] = activeJobs(world);
    expect((await rename(world)).status).toBe(200);
    expect(tenantOf(world).lifecycle_state).toBe('deleting');
    expect(tenantOf(world).updated_at).toBeGreaterThan(versionIn(job) ?? Infinity);
    expect(activeJobs(world)).toEqual([job]);
  });
});

describe('a tenant update whose audit commits with it (ADMIN_DIRECTORY_AUDIT_CO_COMMIT)', () => {
  const patch =
    (name: string): Request =>
    (world) => {
      const env = { ...world.env, ADMIN_DIRECTORY_AUDIT_CO_COMMIT: 'enabled' };
      return send({ ...world, env }, 'PATCH', '', { name });
    };
  const nameOf = (world: World) =>
    (world.core.prepare("SELECT name FROM tenants WHERE id = 'second'").get() as { name: string })
      .name;
  /** The markers of the writes that committed (a write ruled out leaves a `rejected` fence). */
  const markers = (world: World) =>
    world.core
      .prepare("SELECT id FROM idempotency_records WHERE scope = 'custom' AND status = 'completed'")
      .all();
  const outcomes = (world: World) =>
    (
      world.admin
        .prepare(
          "SELECT result FROM admin_audit_log WHERE event_kind = 'receipt' AND id LIKE 'admin-directory-outcome-tenant-updated-%' ORDER BY result"
        )
        .all() as { result: string }[]
    ).map(({ result }) => result);

  it('two updates that read the same version and would write the same new one: one applies, the other leaves no marker', async () => {
    const world = open();
    let inner: Answer | null = null;
    before(
      world,
      ({ role, sql }) => role === 'core' && sql.includes('UPDATE tenants SET name = ?'),
      async () => {
        inner = await patch('Inner')(world);
      }
    );
    const outer = await patch('Outer')(world);
    expect(inner).toMatchObject({ status: 200, body: { name: 'Inner' } });
    expect(outer).toMatchObject({ status: 409, body: { error: 'tenant_state_changed' } });
    // The version both computed: the clock.
    expect(tenantOf(world).updated_at).toBe(NOW);
    expect(nameOf(world)).toBe('Inner');
    expect(markers(world)).toHaveLength(1);
    expect(outcomes(world)).toEqual(['failure', 'success']);
  });

  it('a losing update is not recorded as applied when the other commits between its marker and its write', async () => {
    const world = open();
    // Possible where the statements of a batch are not isolated (PostgreSQL, READ COMMITTED).
    world.core.exec(
      `CREATE TRIGGER other_update_commits AFTER INSERT ON idempotency_records
         WHEN NEW.status = 'completed'
         BEGIN UPDATE tenants SET name = 'Other', updated_at = updated_at + 1 WHERE id = 'second'; END`
    );
    expect((await patch('Mine')(world)).status).toBe(409);
    expect(nameOf(world)).not.toBe('Mine');
    expect(outcomes(world)).toEqual(['failure']);
    expect(markers(world)).toEqual([]);
  });
});

describe('cancelling over two databases', () => {
  it('marks no job when the tenant was written since it was read (409)', async () => {
    const world = open({ lifecycle: 'suspended', failed: true });
    const jobs = deletionJobs(world);
    hooks.onAudit = () => {
      world.core
        .prepare("UPDATE tenants SET updated_at = updated_at + 1 WHERE id = 'second'")
        .run();
    };
    const moved = tenantOf(world).updated_at + 1;
    expect(await cancel(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(deletionJobs(world)).toEqual(jobs);
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: moved });
  });

  it.each([
    ['its version', "UPDATE tenants SET updated_at = updated_at + 1 WHERE id = 'second'"],
    [
      'its state',
      "UPDATE tenants SET lifecycle_state = 'active', updated_at = updated_at + 1 WHERE id = 'second'",
    ],
  ])(
    'takes its marks back when the tenant was written (%s) between its write and its re-read (409)',
    async (_what, write) => {
      const world = open({ lifecycle: 'suspended', failed: true });
      // A second failed job, with progress of its own to restore.
      addJob(world, 'failed-2', 'failed', NOW - 4000, { progress: { stage: 'backup', done: 3 } });
      const jobs = deletionJobs(world);
      before(
        world,
        ({ role, sql }) =>
          role === 'core' && sql === 'SELECT lifecycle_state, updated_at FROM tenants WHERE id = ?',
        () => {
          // Both were marked by then.
          expect(cancelling(world)).toHaveLength(2);
          world.core.prepare(write).run();
        }
      );
      expect(await cancel(world)).toMatchObject({
        status: 409,
        body: { error: 'tenant_state_changed' },
      });
      expect(deletionJobs(world)).toEqual(jobs);
      const route = world.admin
        .prepare(
          "SELECT json_extract(value_json, '$.route_status') AS status FROM admin_coordination_state WHERE scope_id = 'second'"
        )
        .get();
      expect(route).toEqual({ status: 'quarantined' });
    }
  );

  it('marks only the jobs it read: not one of a deletion accepted and failed past its point of no return since', async () => {
    const world = open({ lifecycle: 'suspended', failed: true });
    const [j0] = deletionJobs(world);
    let j1: JobRow | undefined;
    let marked: string[] = [];
    world.around = async (statement, run) => {
      const marks =
        statement.role === 'admin' && /^UPDATE admin_jobs\s+SET error_message/.test(statement.sql);
      if (!marks) return run();
      world.around = null;
      // The cancel has moved the tenant; the deletion starts from there, and its job fails.
      const accepted = await del(world);
      expect(accepted.status).toBe(202);
      const id = accepted.body.job_id as string;
      const { config } = deletionJobs(world).find((job) => job.id === id) as JobRow;
      world.admin
        .prepare(
          "UPDATE admin_jobs SET status = 'failed', error_message = 'tenant_deletion_step_failed', config = ? WHERE id = ?"
        )
        .run(JSON.stringify({ ...JSON.parse(config), destructive_started_at: NOW }), id);
      world.core
        .prepare(
          "UPDATE tenants SET lifecycle_state = 'suspended', updated_at = updated_at + 1 WHERE id = 'second'"
        )
        .run();
      j1 = deletionJobs(world).find((job) => job.id === id);
      const result = await run();
      marked = cancelling(world).map((job) => job.id);
      return result;
    };
    expect(await cancel(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(marked).toEqual([FAILED_JOB]);
    // J0's mark was taken back, J1 never touched, the route not reactivated.
    expect(deletionJobs(world)).toEqual([j0, j1]);
    expect(
      world.admin
        .prepare(
          "SELECT json_extract(value_json, '$.route_status') AS status FROM admin_coordination_state WHERE scope_id = 'second'"
        )
        .get()
    ).toEqual({ status: 'quarantined' });
    // The cancel now sees J1 and refuses; the deletion can be requested again.
    expect((await cancel(world)).body.error).toBe('tenant_deletion_past_point_of_no_return');
    expect((await del(world)).status).toBe(202);
    expect(world.versionFaults).toEqual([]);
  });

  it('takes its marks back in one batch: all of them or, when it fails, none', async () => {
    const world = open({ lifecycle: 'suspended', failed: true });
    addJob(world, 'failed-2', 'failed', NOW - 4000);
    const restores: string[] = [];
    let marked = false;
    world.around = async (statement, run) => {
      if (marked && statement.role === 'core') {
        world.core
          .prepare("UPDATE tenants SET updated_at = updated_at + 1 WHERE id = 'second'")
          .run();
        // The second statement of the restore fails.
        world.admin.exec(
          "CREATE TRIGGER fail_restore BEFORE UPDATE ON admin_jobs WHEN OLD.id = 'failed-2' BEGIN SELECT RAISE(ABORT, 'restore failed'); END"
        );
      }
      if (marked && statement.role === 'admin' && statement.sql.startsWith('UPDATE')) {
        restores.push(statement.sql);
      }
      const result = await run();
      if (statement.role === 'admin' && statement.sql.startsWith('UPDATE')) marked = true;
      return result;
    };
    expect((await cancel(world)).status).toBe(500);
    expect(restores).toHaveLength(1);
    expect(cancelling(world)).toHaveLength(2);
  });

  it('puts a tenant left deleting to suspended once the lease has passed, and cancels its failed job', async () => {
    const world = open({ lifecycle: 'deleting', age: LEASE_SECONDS, failed: true });
    expect(await cancel(world)).toMatchObject({
      status: 200,
      body: { lifecycle_state: 'suspended', cancelled_job_id: FAILED_JOB, route_reactivated: true },
    });
    expect(tenantOf(world)).toMatchObject({ lifecycle_state: 'suspended', updated_at: NOW });
    const [job, ...rest] = deletionJobs(world);
    expect(rest).toEqual([]);
    expect(job).toMatchObject({
      status: 'failed',
      error_message: 'tenant_deletion_cancelled',
      current_step: 'cancelled',
    });
    expect(JSON.parse(job.progress ?? '')).toEqual({
      stage: 'cancelled',
      cancelling_at: NOW,
      cancelled_by: 'machine-9',
      cancelled_at: NOW,
    });
    // `env.DB` is an adapter already here, and is used as it is.
    expect(hooks.d1Adapters).toBe(0);
  });

  it('puts it back too when its version is far ahead of the clock (milliseconds), and not when it is a little ahead', async () => {
    const world = open({ lifecycle: 'deleting', age: NOW - NOW * 1000, failed: true });
    expect(await cancel(world)).toMatchObject({
      status: 200,
      body: { lifecycle_state: 'suspended', cancelled_job_id: FAILED_JOB },
    });
    expect(tenantOf(world)).toMatchObject({
      lifecycle_state: 'suspended',
      updated_at: NOW * 1000 + 1,
    });
    expect(deletionJobs(world).map(stageOf)).toEqual(['cancelled']);

    const near = open({ lifecycle: 'deleting', age: -60, failed: true });
    const untouched = tenantOf(near);
    expect(await cancel(near)).toMatchObject({
      status: 409,
      body: { error: 'tenant_deletion_in_progress' },
    });
    expect(tenantOf(near)).toEqual(untouched);
  });

  it.each([
    ['behind the clock', 1000],
    ['far ahead of it (milliseconds)', NOW - NOW * 1000],
  ])(
    'a cancel whose publication failed can be completed after its lease, the tenant version being %s',
    async (_where, age) => {
      const world = open({ lifecycle: 'suspended', age, failed: true });
      hooks.onPublish = () => {
        throw new Error('publication unavailable');
      };
      expect((await cancel(world)).status).toBe(503);
      expect(cancelling(world)).toHaveLength(1);

      hooks.onPublish = null;
      vi.setSystemTime((NOW + LEASE_SECONDS + 1) * 1000);
      expect((await cancel(world)).status).toBe(200);
      expect(cancelling(world)).toEqual([]);
    }
  );

  it('refuses a deleting tenant inside the lease: a delete may be between its two writes', async () => {
    const world = open({ lifecycle: 'deleting', age: LEASE_SECONDS - 1, failed: true });
    const jobs = deletionJobs(world);
    const tenant = tenantOf(world);
    expect(await cancel(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_deletion_in_progress' },
    });
    expect(deletionJobs(world)).toEqual(jobs);
    expect(tenantOf(world)).toEqual(tenant);
  });

  it('refuses a tenant with an active job whatever its age, and one left deleting with no failed job', async () => {
    const active = open({ lifecycle: 'deleting', failed: true, active: 'pending' });
    expect((await cancel(active)).body.error).toBe('tenant_deletion_in_progress');
    const none = open({ lifecycle: 'deleting' });
    expect((await cancel(none)).body.error).toBe('tenant_deletion_not_failed');
    expect(tenantOf(none).lifecycle_state).toBe('deleting');
  });

  it('a delete that read the tenant before the cancel is refused after it', async () => {
    const world = open({ lifecycle: 'suspended', failed: true });
    before(world, isMoveToDeleting, async () => {
      expect((await cancel(world)).status).toBe(200);
    });
    expect(await del(world)).toMatchObject({
      status: 409,
      body: { error: 'tenant_state_changed' },
    });
    expect(tenantOf(world).lifecycle_state).toBe('suspended');
    expect(activeJobs(world)).toEqual([]);
  });
});
