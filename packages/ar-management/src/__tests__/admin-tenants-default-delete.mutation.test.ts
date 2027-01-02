/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- admin API response bodies and hono/vi fakes are untyped in these route tests */
/**
 * Mutation-focused tests for the tenant inventory handlers: list, update, set-default and
 * delete. Each asserts the status, the body, the SQL and parameters written and what is left
 * unwritten when a request is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stepUp = vi.hoisted(() => ({ gate: vi.fn(async (): Promise<Response | null> => null) }));
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: stepUp.gate,
  refuseAdminFreshAuth: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async () =>
  (await import('./helpers/admin-tenants-mutation-harness')).buildCoreMock()
);
vi.mock('../single-tenant-guard', () => ({
  createSingleTenantMutationError: vi.fn(
    () => new Response(JSON.stringify({ error: 'single_tenant_mode' }), { status: 409 })
  ),
  ensureSupportedTenantId: vi.fn(async (): Promise<Response | null> => null),
  getSingleTenantId: vi.fn(() => 'default'),
  isSingleTenantMode: vi.fn(() => false),
}));
vi.mock('../tenant-region-shard-policy', () => ({
  ensureTenantProvisioningRegionShardConfig: vi.fn(),
  ensureTenantRegionShardConfig: vi.fn(),
}));
vi.mock('../tenant-deletion-cancel', () => ({
  cancelTenantDeletion: vi.fn(async () => new Response('{"cancelled":true}', { status: 202 })),
}));

import {
  createAuditLogFromContext,
  deleteTenantExistsCache,
  putTenantExistsCache,
} from '@authrim/ar-lib-core';
import {
  adminTenantDeleteHandler,
  adminTenantDeletionCancelHandler,
  adminTenantGetHandler,
  adminTenantSetDefaultHandler,
} from '../admin-tenants';
import { cancelTenantDeletion } from '../tenant-deletion-cancel';
import { ensureSupportedTenantId, isSingleTenantMode } from '../single-tenant-guard';
import {
  adapters,
  createAdapter,
  createContext,
  createTenantRow,
  type MockAdapter,
} from './helpers/admin-tenants-mutation-harness';
import { must } from './helpers/must';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

type Handler = (c: never) => Promise<Response>;

/** The platform database has no `admin_jobs` table. */
function refuseJobSql(sql: string) {
  if (sql.includes('admin_jobs')) throw new Error(`no such table: admin_jobs (${sql})`);
}

const TENANT_COLUMNS =
  'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants';

async function run(
  handler: unknown,
  body: Record<string, unknown> = {},
  env: Record<string, unknown> = {},
  params: Record<string, string> = {},
  auth?: Record<string, unknown>
) {
  const response = await (handler as Handler)(createContext(body, env, params, auth) as never);
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, body: json, response };
}

const TENANT_ADMIN = {
  userId: 'tenant-admin',
  roles: ['ar_tenant_admin'],
  globalRoles: [],
  tenantScope: ['tenant-a', 'tenant-b'],
  permissions: [],
};

beforeEach(() => {
  adapters.defaultAdapter = null;
  adapters.tenantAdapters.clear();
  adapters.adminAdapter = null;
  adapters.lifecycleJobsAdapter = null;
  vi.clearAllMocks();
  vi.mocked(isSingleTenantMode).mockReturnValue(false);
  vi.mocked(ensureSupportedTenantId).mockResolvedValue(null);
  stepUp.gate.mockResolvedValue(null);
});

describe('tenant set-default', () => {
  function setup(
    options: {
      state?: string;
      rows?: number;
      batchError?: Error;
      deleting?: boolean;
      updated?: unknown;
    } = {}
  ) {
    adapters.defaultAdapter = createAdapter((sql, _params, op) => {
      refuseJobSql(sql);
      if (
        op === 'queryOne' &&
        sql === 'SELECT id, lifecycle_state, updated_at FROM tenants WHERE id = ?'
      ) {
        return options.state === 'missing'
          ? null
          : { id: 'second', lifecycle_state: options.state ?? 'active', updated_at: 10 };
      }
      if (op === 'queryOne' && sql === `${TENANT_COLUMNS} WHERE id = ?`) {
        return 'updated' in options
          ? options.updated
          : createTenantRow('second', { is_default: 1 });
      }
      return null;
    });
    // Like the real adapters, refuses a statement that did not change the rows it expects.
    adapters.defaultAdapter.batch = vi.fn(
      async (statements: Array<{ expectedRowsAffected?: number }>) => {
        if (options.batchError) throw options.batchError;
        return statements.map(({ expectedRowsAffected }, index) => {
          const rowsAffected = index === 1 ? (options.rows ?? 1) : 1;
          if (expectedRowsAffected !== undefined && expectedRowsAffected !== rowsAffected) {
            throw new Error('database_batch_rows_affected_mismatch');
          }
          return { rows: [], success: true, rowsAffected };
        });
      }
    );
    adapters.lifecycleJobsAdapter = createAdapter((sql, _params, op) =>
      op === 'queryOne' && sql.startsWith('SELECT 1 AS found') && options.deleting
        ? { found: 1 }
        : null
    );
    return adapters.defaultAdapter;
  }

  it('answers 404 for a missing tenant and 400 for one that is not active', async () => {
    setup({ state: 'missing' });
    const missing = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(missing.status).toBe(404);
    for (const state of ['suspended', 'provisioning', 'deleting']) {
      const adapter = setup({ state });
      const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(400);
      expect(result.body.details).toEqual({
        variables: { field: 'id', reason: 'Cannot set a non-active tenant as default' },
      });
      expect(adapter.batch).not.toHaveBeenCalled();
    }
  });

  it('refuses in single-tenant mode', async () => {
    vi.mocked(isSingleTenantMode).mockReturnValue(true);
    const adapter = setup();
    const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ error: 'single_tenant_mode' });
    expect(adapter.calls).toHaveLength(0);
  });

  it('moves the default in one guarded batch and answers the new default', async () => {
    const adapter = setup();
    const before = Math.floor(Date.now() / 1000);
    const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id: 'second', is_default: true });
    const [statements] = adapter.batch.mock.calls[0] as unknown as [
      Array<{ sql: string; params: unknown[] }>,
    ];
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('SET is_default = 0, default_tenant_guard = NULL');
    expect(statements[0].sql).toContain('WHERE is_default = 1');
    expect(statements[0].sql).toContain("lifecycle_state = 'active' AND updated_at = ?");
    expect(statements[0].sql).toContain(
      'updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END'
    );
    const version = statements[1].params[1];
    expect(statements[0].params).toEqual([version, version, 'second', 'second', 10]);
    expect(statements[1].sql).toContain('SET is_default = 1, default_tenant_guard = ?');
    expect(statements[1].sql).toContain("lifecycle_state = 'active' AND updated_at = ?");
    expect(statements[1].params).toEqual(['default', expect.any(Number), 'second', 10]);
    expect(Number(statements[1].params[1])).toBeGreaterThanOrEqual(before);
    for (const statement of statements) refuseJobSql(statement.sql);
    // The deletion jobs are read in DB_ADMIN, before the batch.
    const jobs = must(adapters.lifecycleJobsAdapter);
    expect(jobs.calls).toHaveLength(1);
    expect(jobs.calls[0].params[0]).toBe('second');
    expect(jobs.queryOne.mock.invocationCallOrder[0]).toBeLessThan(
      adapter.batch.mock.invocationCallOrder[0]
    );
    expect(createAuditLogFromContext).toHaveBeenCalledWith(
      expect.anything(),
      'tenant.set_default',
      'tenant',
      'second',
      { tenant_id: 'second' }
    );
  });

  it('answers 409 deletion in progress when DB_ADMIN has an active deletion job, writing nothing', async () => {
    const adapter = setup({ deleting: true });
    const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      error: 'tenant_deletion_in_progress',
      error_description: 'The tenant has a deletion in progress; it cannot become the default',
    });
    expect(adapter.batch).not.toHaveBeenCalled();
    expect(createAuditLogFromContext).not.toHaveBeenCalled();
  });

  it('answers 409 state changed when the batch matched nothing at the version read', async () => {
    setup({ rows: 0 });
    const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      error: 'tenant_state_changed',
      error_description: 'The tenant is no longer active; the default tenant was not changed',
    });
  });

  it('treats a batch that changed more than one row as not applied', async () => {
    setup({ rows: 2 });
    expect((await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' })).status).toBe(409);
  });

  it('answers 500, not 409, when the batch fails for any other reason', async () => {
    setup({ batchError: new Error('D1_ERROR: database_batch_rows_affected_mismatch is not it') });
    const result = await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(500);
    expect(result.body).not.toMatchObject({ error: 'tenant_state_changed' });
  });

  it('answers 500 when the new default cannot be read back, or the database fails', async () => {
    setup({ updated: null });
    expect((await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' })).status).toBe(500);
    adapters.defaultAdapter = createAdapter(() => {
      throw new Error('db down');
    });
    expect((await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' })).status).toBe(500);
  });

  it('is refused for a scoped administrator and by the single-tenant guard', async () => {
    const adapter = setup();
    expect(
      (await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' }, TENANT_ADMIN)).status
    ).toBe(403);
    vi.mocked(ensureSupportedTenantId).mockResolvedValue(new Response('{}', { status: 404 }));
    expect((await run(adminTenantSetDefaultHandler, {}, {}, { id: 'second' })).status).toBe(404);
    expect(adapter.batch).not.toHaveBeenCalled();
  });
});

describe('tenant delete', () => {
  const rowFor = (extra: Record<string, unknown> = {}) => ({
    id: 'second',
    is_default: 0,
    lifecycle_state: 'active',
    updated_at: 10,
    ...extra,
  });

  interface DeleteSetup {
    /** Rows the move to `deleting` matches. */
    moved?: number;
    /** Rows the job INSERT adds, or the error it throws. */
    inserted?: number | Error;
    /** What the lookup of the job by id after a thrown INSERT finds. */
    kept?: boolean | Error;
    /** DB_ADMIN has an active deletion job (`after-move`: only once the tenant was written). */
    active?: boolean | 'after-move';
    /** DB_ADMIN has a deletion job whose cancel is incomplete. */
    cancelling?: boolean;
  }

  function setup(row: unknown = rowFor(), options: DeleteSetup = {}) {
    const core = createAdapter((sql, _params, op) => {
      refuseJobSql(sql);
      if (
        op === 'queryOne' &&
        sql === 'SELECT id, is_default, lifecycle_state, updated_at FROM tenants WHERE id = ?'
      ) {
        return row;
      }
      if (op === 'execute' && sql.includes("SET lifecycle_state = 'deleting'")) {
        return { rowsAffected: options.moved ?? 1 };
      }
      return null;
    });
    const jobs = createAdapter((sql, params, op) => {
      if (op === 'queryOne' && sql.startsWith('SELECT 1 AS found')) {
        const active =
          options.active === 'after-move'
            ? core.calls.some((call) => call.op === 'execute')
            : options.active;
        return active ? { found: 1 } : null;
      }
      if (op === 'query' && sql.startsWith('SELECT id, status, config, progress, error_message')) {
        return options.cancelling
          ? [
              {
                id: 'cancelling-job',
                status: 'failed',
                config: JSON.stringify({ tenant_id: 'second' }),
                progress: JSON.stringify({ stage: 'cancelling' }),
                error_message: 'tenant_deletion_cancelled',
                created_at: 1,
              },
            ]
          : [];
      }
      if (op === 'queryOne' && sql.startsWith('SELECT id FROM admin_jobs WHERE id = ?')) {
        if (options.kept instanceof Error) throw options.kept;
        return options.kept ? { id: params[0] } : null;
      }
      if (op === 'execute' && sql.includes('INSERT INTO admin_jobs')) {
        if (options.inserted instanceof Error) throw options.inserted;
        return { rowsAffected: options.inserted ?? 1 };
      }
      return null;
    });
    adapters.defaultAdapter = core;
    adapters.lifecycleJobsAdapter = jobs;
    return { core, jobs };
  }

  const executes = (adapter: MockAdapter) => adapter.calls.filter((call) => call.op === 'execute');

  it('refuses the primary and the deployment default tenant before reading anything', async () => {
    const { core, jobs } = setup();
    const primary = await run(adminTenantDeleteHandler, {}, {}, { id: 'default' });
    expect(primary.status).toBe(400);
    expect(primary.body.details).toEqual({
      variables: { field: 'id', reason: 'Cannot delete the primary tenant' },
    });
    const deploymentDefault = await run(
      adminTenantDeleteHandler,
      {},
      { DEFAULT_TENANT_ID: 'home' },
      { id: 'home' }
    );
    expect(deploymentDefault.status).toBe(409);
    expect(deploymentDefault.body).toEqual({
      error: 'default_tenant_protected',
      error_description: 'The deployment default tenant cannot be deleted',
    });
    expect(core.calls).toHaveLength(0);
    expect(jobs.calls).toHaveLength(0);
  });

  it('answers 404 for a missing tenant', async () => {
    setup(null);
    const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'gone' });
    expect(result.status).toBe(404);
    expect(result.body.details).toEqual({ variables: { resource: 'tenant' } });
    expect(stepUp.gate).not.toHaveBeenCalled();
  });

  it('refuses the tenant flagged as default and tenants in internal states', async () => {
    setup(rowFor({ is_default: 1 }));
    const flagged = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(flagged.body.details).toEqual({
      variables: { field: 'id', reason: 'Cannot delete the default tenant' },
    });
    for (const state of ['provisioning', 'deleting', 'deleted', 'restore_pending']) {
      // `deleting` is refused while its deletion job is active.
      const { core, jobs } = setup(rowFor({ lifecycle_state: state }), { active: true });
      const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(400);
      expect(result.body.details).toEqual({
        variables: {
          field: 'lifecycle_state',
          reason: 'Lifecycle state requires a dedicated operation',
        },
      });
      expect(executes(core)).toHaveLength(0);
      expect(executes(jobs)).toHaveLength(0);
    }
    for (const state of ['active', 'suspended', 'frozen', 'migration_read_only']) {
      setup(rowFor({ lifecycle_state: state }));
      expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(202);
    }
  });

  it('returns the step-up refusal and queues nothing', async () => {
    stepUp.gate.mockResolvedValue(new Response('{"error":"step_up_required"}', { status: 401 }));
    const { core, jobs } = setup();
    const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(401);
    expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
      operation: 'tenant.delete',
      targetTenantId: 'second',
      targetIds: ['second'],
    });
    expect(executes(core)).toHaveLength(0);
    expect(executes(jobs)).toHaveLength(0);
  });

  it('queues the deletion, answers 202 with the job and drops the tenant from the cache', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const { core, jobs } = setup();
      const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(202);
      expect(result.body).toEqual({
        job_id: expect.any(String),
        status: 'pending',
        estimated_completion: 1767225600 + 3600,
      });
      expect(executes(core)).toHaveLength(1);
      const [move] = executes(core);
      expect(move.sql).toContain("SET lifecycle_state = 'deleting'");
      expect(move.sql).toContain('is_default = 0 AND default_tenant_guard IS NULL');
      expect(move.sql).toContain('lifecycle_state = ? AND updated_at = ?');
      expect(move.params).toEqual([1767225600, 'second', 'active', 10]);
      expect(executes(jobs)).toHaveLength(1);
      const [insert] = executes(jobs);
      expect(insert.params.slice(0, 10)).toEqual([
        result.body.job_id,
        'default',
        'tenants/delete',
        'pending',
        '{"stage":"queued"}',
        '{"tenant_id":"second","marker_aware":true,"tenant_version":1767225600}',
        'platform-admin',
        1767225600,
        1767225600,
        1767225600 + 3600,
      ]);
      expect(insert.sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM admin_jobs');
      // The tenant moves first, its job is kept second.
      expect(core.execute.mock.invocationCallOrder[0]).toBeLessThan(
        jobs.execute.mock.invocationCallOrder[0]
      );
      // Dropped right after the move, before the job is kept, and once more on success.
      const drops = vi.mocked(deleteTenantExistsCache).mock;
      expect(drops.calls.map((args) => args[1])).toEqual(['second', 'second']);
      expect(drops.invocationCallOrder[0]).toBeGreaterThan(
        core.execute.mock.invocationCallOrder[0]
      );
      expect(drops.invocationCallOrder[0]).toBeLessThan(jobs.execute.mock.invocationCallOrder[0]);
      expect(drops.invocationCallOrder[1]).toBeGreaterThan(
        jobs.execute.mock.invocationCallOrder[0]
      );
      expect(putTenantExistsCache).not.toHaveBeenCalled();
      expect(createAuditLogFromContext).toHaveBeenCalledWith(
        expect.anything(),
        'tenant.delete_queued',
        'tenant',
        'second',
        expect.objectContaining({ tenant_id: 'second', job_id: result.body.job_id })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves the version past the tenant’s own when that runs ahead of the clock; the job keeps the clock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const { core, jobs } = setup(rowFor({ updated_at: 1767225600 + 50 }));
      expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(202);
      expect(executes(core)[0].params).toEqual([
        1767225600 + 51,
        'second',
        'active',
        1767225600 + 50,
      ]);
      expect(executes(jobs)[0].params.slice(7, 9)).toEqual([1767225600, 1767225600]);
      // The job acts on the tenant at the version the move wrote.
      expect(JSON.parse(String(executes(jobs)[0].params[5])).tenant_version).toBe(1767225600 + 51);
    } finally {
      vi.useRealTimers();
    }
  });

  const STATE_CHANGED = {
    error: 'tenant_state_changed',
    error_description:
      'The tenant became the default, changed state, or already has a deletion queued; deletion was not started',
  };
  const expectMovedBack = (core: MockAdapter, state: string) => {
    const [move, back, ...rest] = executes(core);
    expect(rest).toHaveLength(0);
    const version = Number(move.params[0]);
    expect(back.sql).toContain("lifecycle_state = 'deleting' AND updated_at = ?");
    expect(back.params).toEqual([state, version + 1, 'second', version]);
  };
  const expectNotAccepted = () => {
    expect(createAuditLogFromContext).not.toHaveBeenCalled();
    expect(deleteTenantExistsCache).not.toHaveBeenCalled();
  };

  /** The tenant moved, so its cache entry is gone; nothing else tells of the request. */
  const expectMovedNotAccepted = () => {
    expect(createAuditLogFromContext).not.toHaveBeenCalled();
    expect(vi.mocked(deleteTenantExistsCache).mock.calls.map((args) => args[1])).toEqual([
      'second',
    ]);
    expect(putTenantExistsCache).not.toHaveBeenCalled();
    vi.mocked(deleteTenantExistsCache).mockClear();
  };

  it('answers 409 when the guarded update matched no row, queueing nothing', async () => {
    for (const moved of [0, 2]) {
      const { core, jobs } = setup(rowFor(), { moved });
      const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(409);
      expect(result.body).toEqual(STATE_CHANGED);
      expect(executes(core)).toHaveLength(1);
      expect(executes(jobs)).toHaveLength(0);
      expectNotAccepted();
    }
  });

  it.each<[string, string, DeleteSetup]>([
    ['suspended', 'an active deletion job', { active: true }],
    ['active', 'an active deletion job', { active: true }],
    ['deleting', 'an incomplete cancel', { cancelling: true }],
  ])(
    'refuses a %s tenant with %s before any write, spending no step-up',
    async (lifecycle_state, _why, options) => {
      const { core, jobs } = setup(rowFor({ lifecycle_state }), options);
      const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(409);
      expect(result.body).toEqual(STATE_CHANGED);
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect(executes(core)).toHaveLength(0);
      expect(executes(jobs)).toHaveLength(0);
      expectNotAccepted();
    }
  );

  it('moves the tenant back and answers 409 when the job row was not inserted', async () => {
    const { core } = setup(rowFor({ lifecycle_state: 'frozen' }), { inserted: 0 });
    const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(result.body).toEqual(STATE_CHANGED);
    expectMovedBack(core, 'frozen');
    expectMovedNotAccepted();
  });

  it('leaves the tenant deleting and answers 409 when the job row was refused by another active job', async () => {
    const { core, jobs } = setup(rowFor(), { inserted: 0, active: 'after-move' });
    const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(result.body).toEqual(STATE_CHANGED);
    expect(executes(core)).toHaveLength(1);
    expect(executes(jobs)).toHaveLength(1);
    expectMovedNotAccepted();
  });

  it('a failing cache does not stop the deletion right after the move', async () => {
    vi.mocked(deleteTenantExistsCache).mockRejectedValueOnce(new Error('kv down'));
    const { jobs } = setup();
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(202);
    expect(executes(jobs)).toHaveLength(1);
  });

  it('a job INSERT that throws: absent moves the tenant back (500), kept is accepted (202), unknown leaves it deleting (500)', async () => {
    const inserted = new Error('response lost');
    const absent = setup(rowFor(), { inserted, kept: false });
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(500);
    expectMovedBack(absent.core, 'active');
    expectMovedNotAccepted();

    const unknown = setup(rowFor(), { inserted, kept: new Error('unreadable') });
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(500);
    expect(executes(unknown.core)).toHaveLength(1);
    expectMovedNotAccepted();

    const kept = setup(rowFor(), { inserted, kept: true });
    const accepted = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(accepted.status).toBe(202);
    expect(executes(kept.core)).toHaveLength(1);
    expect(accepted.body.job_id).toBe(executes(kept.jobs)[0].params[0]);
    expect(createAuditLogFromContext).toHaveBeenCalledTimes(1);
  });

  it('refuses a tenant that turned deleting less than 120 s ago before any write, spending no step-up', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const at = (age: number) =>
        setup(rowFor({ lifecycle_state: 'deleting', updated_at: 1767225600 - age }));
      const { core, jobs } = at(119);
      const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
      expect(result.status).toBe(400);
      expect(result.body.details).toEqual({
        variables: {
          field: 'lifecycle_state',
          reason: 'Lifecycle state requires a dedicated operation',
        },
      });
      expect(stepUp.gate).not.toHaveBeenCalled();
      expect(executes(core)).toHaveLength(0);
      expect(executes(jobs)).toHaveLength(0);
      expectNotAccepted();

      at(120);
      expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues again for a tenant left deleting with no active job, and never moves that one back', async () => {
    const requeued = setup(rowFor({ lifecycle_state: 'deleting' }));
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(202);
    expect(executes(requeued.core)[0].params.slice(2)).toEqual(['deleting', 10]);
    expect(executes(requeued.jobs)).toHaveLength(1);

    const refused = setup(rowFor({ lifecycle_state: 'deleting' }), { inserted: 0 });
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(409);
    expect(executes(refused.core)).toHaveLength(1);
  });

  it('answers 500 when the database fails, and is refused for a scoped administrator', async () => {
    adapters.defaultAdapter = createAdapter(() => {
      throw new Error('db down');
    });
    expect((await run(adminTenantDeleteHandler, {}, {}, { id: 'second' })).status).toBe(500);
    setup();
    expect(
      (await run(adminTenantDeleteHandler, {}, {}, { id: 'second' }, TENANT_ADMIN)).status
    ).toBe(403);
  });
});

describe('tenant handlers: route wiring', () => {
  it('requires the tenant id path parameter', async () => {
    adapters.defaultAdapter = createAdapter(() => null);
    await expect(run(adminTenantGetHandler, {}, {}, {})).rejects.toThrow(
      'tenant_path_parameter_missing:id'
    );
    await expect(run(adminTenantDeleteHandler, {}, {}, {})).rejects.toThrow(
      'tenant_path_parameter_missing:id'
    );
  });

  it('refuses reading a tenant to a scoped administrator', async () => {
    adapters.defaultAdapter = createAdapter(() => createTenantRow('second'));
    const result = await run(adminTenantGetHandler, {}, {}, { id: 'second' }, TENANT_ADMIN);
    expect(result.status).toBe(403);
    expect(adapters.defaultAdapter.calls).toHaveLength(0);
  });

  it('stops a delete at the single-tenant guard before reading the tenant', async () => {
    adapters.defaultAdapter = createAdapter(() => null);
    vi.mocked(ensureSupportedTenantId).mockResolvedValue(new Response('{"e":1}', { status: 409 }));
    const result = await run(adminTenantDeleteHandler, {}, {}, { id: 'second' });
    expect(result.status).toBe(409);
    expect(adapters.defaultAdapter.calls).toHaveLength(0);
    expect(stepUp.gate).not.toHaveBeenCalled();
  });

  it('hands the deletion cancel route to the cancel service with the same context', async () => {
    const c = createContext({}, {}, { id: 'second' });
    const response = await adminTenantDeletionCancelHandler(c as never);
    expect(response.status).toBe(202);
    expect(cancelTenantDeletion).toHaveBeenCalledWith(c);
  });
});
