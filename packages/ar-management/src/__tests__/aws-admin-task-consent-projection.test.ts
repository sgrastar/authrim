// The scheduled task's consent projection over a real SQLite Core database: finished jobs are
// cleared, not deleted, and the pass resumes, stops at its deadline and passes failures over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enqueueStatementConsentProjection,
  ensureStatementConsentTenantGuard,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  AWS_ADMIN_TASK_CONSENT_PROJECTION_CURSOR_KEY as CURSOR,
  projectConsentStatementsUntil,
} from '../aws-admin-task-consent-projection';
import { AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS } from '../aws-admin-task';
import { projectStatementConsentJobPage } from '../statement-consent-projection-jobs';
import { openCoreStore } from './helpers/core-schema-sqlite';

type Store = ReturnType<typeof openCoreStore>;
let store: Store;
let core: DatabaseAdapter;
let executed: string[];
let state: Map<string, string>;
let refused: Set<string>;
const warn = vi.fn();

beforeEach(() => {
  store = openCoreStore('tenant-a');
  executed = [];
  core = {
    ...store.adapter,
    getType: () => 'd1',
    execute: async (sql: string, params?: unknown[]) => {
      executed.push(sql);
      return store.adapter.execute(sql, params);
    },
  };
  state = new Map();
  refused = new Set();
  warn.mockReset();
});
afterEach(() => store.db.close());

function tenant(id: string, lifecycle = 'active'): void {
  store.db
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, lifecycle_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1)`
    )
    .run(id, id, id, id, lifecycle);
}

/** A changed statement at `generation`, with its job. */
async function change(tenantId: string, id: string, generation: number): Promise<void> {
  store.db
    .prepare(
      `INSERT INTO consent_statements
         (id, tenant_id, slug, definition_generation, closed_generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, 1)
       ON CONFLICT (id) DO UPDATE SET definition_generation = excluded.definition_generation`
    )
    .run(id, tenantId, id, generation);
  const enqueue = enqueueStatementConsentProjection(tenantId, id, generation);
  await store.adapter.execute(enqueue.sql, enqueue.params);
}

const jobRow = (tenantId: string, id: string) =>
  store.adapter.queryOne<Record<string, unknown>>(
    `SELECT lease_owner, correlation_id, value_json, epoch_or_version FROM core_coordination_state
      WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key = ?`,
    [tenantId, `consent_projection:${id}`]
  );
const projected = async (tenantId: string, id: string) =>
  (
    await store.adapter.queryOne<{ generation: number }>(
      `SELECT epoch_or_version AS generation FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key = ?`,
      [tenantId, `statement_consent:${id}`]
    )
  )?.generation;

function run(
  options: { clock?: () => number; deadlineMs?: number; firstJobDeadlineMs?: number } = {}
) {
  return projectConsentStatementsUntil({
    env: {
      DB: core,
      ACCOUNT_STORES: {
        activeSources: async (tenantId: string) => {
          if (refused.has(tenantId)) throw new Error('unavailable');
          return [{ dataRole: 'tenant_core/users', bindingRef: 'CORE', store: core }];
        },
      },
    } as unknown as Env,
    state: {
      get: async (key) => state.get(key) ?? null,
      put: async (key, value) => void state.set(key, value),
    },
    log: { warn },
    deadlineMs: options.deadlineMs ?? 1,
    firstJobDeadlineMs: options.firstJobDeadlineMs,
    clock: options.clock ?? (() => 0),
  });
}

describe('the consent projection of the scheduled task', () => {
  it('projects every waiting change and clears its job without deleting a row', async () => {
    tenant('tenant-b');
    await change('tenant-a', 'terms', 1);
    await change('tenant-a', 'privacy', 3);
    await change('tenant-b', 'other', 2);

    await expect(run()).resolves.toEqual({ units: 3, failed: 0, more: false });

    expect(await projected('tenant-a', 'terms')).toBe(1);
    expect(await projected('tenant-a', 'privacy')).toBe(3);
    expect(await projected('tenant-b', 'other')).toBe(2);
    expect(await jobRow('tenant-a', 'terms')).toEqual({
      lease_owner: null,
      correlation_id: null,
      value_json: null,
      epoch_or_version: 1,
    });
    expect(executed.filter((sql) => /\bDELETE\b/u.test(sql))).toEqual([]);
    await expect(run()).resolves.toEqual({ units: 0, failed: 0, more: false });
  });

  it('takes a cleared job up again when its statement changes again', async () => {
    await change('tenant-a', 'terms', 1);
    await run();
    await change('tenant-a', 'terms', 2);
    expect(await jobRow('tenant-a', 'terms')).toMatchObject({ lease_owner: 'terms' });
    await expect(run()).resolves.toMatchObject({ units: 1 });
    expect(await projected('tenant-a', 'terms')).toBe(2);
    expect(await jobRow('tenant-a', 'terms')).toMatchObject({ lease_owner: null });
  });

  it('leaves a cleared job that is not taken for a consent guard of a restored database', async () => {
    await change('tenant-a', 'terms', 1);
    await run();
    store.db.exec(
      `DELETE FROM core_coordination_state WHERE state_key NOT LIKE 'consent_projection:%'`
    );
    await expect(ensureStatementConsentTenantGuard(core, 'tenant-a')).resolves.toMatchObject({
      mode: 'enforced',
    });
  });

  it('writes nothing on a job another worker cleared after it was read', async () => {
    await change('tenant-a', 'terms', 1);
    let raced = false;
    const racing = {
      ...core,
      execute: async (sql: string, params?: unknown[]) => {
        const result = await core.execute(sql, params);
        if (!raced) {
          raced = true;
          // The job has been taken: another worker finishes and clears it now.
          await projectStatementConsentJobPage(
            core,
            'tenant-a',
            [{ bindingRef: 'CORE', adapter: core }],
            4,
            { completion: 'clear' }
          );
        }
        return result;
      },
    };
    await expect(
      projectStatementConsentJobPage(
        racing,
        'tenant-a',
        [{ bindingRef: 'CORE', adapter: core }],
        4,
        { completion: 'clear' }
      )
    ).resolves.toEqual({ completed: 0, stopped: false });
    expect(await jobRow('tenant-a', 'terms')).toMatchObject({
      lease_owner: null,
      correlation_id: null,
      value_json: null,
    });
  });

  it('stops before a job at its deadline and goes on with that tenant next time', async () => {
    tenant('tenant-b');
    tenant('tenant-c');
    await change('tenant-a', 'terms', 1);
    await change('tenant-b', 'first', 1);
    await change('tenant-b', 'second', 1);
    await change('tenant-c', 'last', 1);
    // Time passes with each finished job: up after two.
    const finished = () => executed.filter((sql) => sql.includes('SET lease_owner = NULL')).length;
    await expect(run({ clock: finished, deadlineMs: 2 })).resolves.toEqual({
      units: 2,
      failed: 0,
      more: true,
    });
    expect(state.get(CURSOR)).toBe('tenant-a');
    expect(await projected('tenant-c', 'last')).toBeUndefined();

    await expect(run()).resolves.toEqual({ units: 2, failed: 0, more: false });
    expect(await projected('tenant-b', 'second')).toBe(1);
    expect(await projected('tenant-c', 'last')).toBe(1);
    expect(state.get(CURSOR)).toBe('');
  });

  it('does nothing when it starts at its deadline', async () => {
    await change('tenant-a', 'terms', 1);
    await expect(run({ deadlineMs: 0 })).resolves.toEqual({ units: 0, failed: 0, more: true });
    expect(await jobRow('tenant-a', 'terms')).toMatchObject({ lease_owner: 'terms' });
  });

  it('tries one job past its deadline where the first job has a later one', async () => {
    tenant('tenant-b');
    await change('tenant-a', 'terms', 1);
    await change('tenant-a', 'privacy', 1);
    await change('tenant-b', 'other', 1);
    // From a cursor after the last tenant: its longest way to a first job.
    state.set(CURSOR, 'tenant-z');
    const late = { clock: () => 5, deadlineMs: 5, firstJobDeadlineMs: 6 };
    await expect(run(late)).resolves.toEqual({ units: 1, failed: 0, more: true });
    await expect(run({ ...late, firstJobDeadlineMs: 5 })).resolves.toMatchObject({ units: 0 });
  });

  it('reaches its first job in the statements its first place counts, and ends that job in those the bounds count', async () => {
    tenant('tenant-b');
    await change('tenant-a', 'terms', 1);
    state.set(CURSOR, 'tenant-z');
    // Every statement as the PostgreSQL adapter sends it. The answers of the two writes the job can
    // go on without are lost, after the write was applied.
    const statements: string[] = [];
    let connectionLost = false;
    const send = (...sent: string[]) => {
      if (connectionLost)
        statements.push('connect', 'SET transaction', 'SET idle session', 'SET statement');
      connectionLost = false;
      statements.push(...sent);
    };
    const lose = () => {
      connectionLost = true;
      throw new Error('Connection terminated unexpectedly');
    };
    const counted = new Proxy(core, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (!['query', 'queryOne', 'execute', 'batch'].includes(String(name))) return value;
        return async (...args: unknown[]) => {
          const call = value as (...given: unknown[]) => Promise<unknown>;
          if (name === 'batch') {
            const writes = (args[0] as Array<{ sql: string }>).map(({ sql }) => sql);
            send('BEGIN', ...writes, 'COMMIT', 'ROLLBACK');
            await call(...args);
            return lose();
          }
          send(String(args[0]));
          const result = await call(...args);
          return /^\s*INSERT INTO core_coordination_state/u.test(String(args[0])) ? lose() : result;
        };
      },
    });
    const real = core;
    core = counted;
    try {
      await expect(run({ deadlineMs: 5, clock: () => 0 })).resolves.toMatchObject({
        units: 1,
        failed: 0,
      });
    } finally {
      core = real;
    }
    const first = statements.findIndex((sql) => /^\s*UPDATE core_coordination_state/u.test(sql));
    // Two tenant pages and the job page; the cursor's four accesses are the state store's.
    expect(first).toBe(3);
    const last = statements.findIndex((sql) => sql.includes('SET lease_owner = NULL'));
    expect(last - first + 1).toBe(AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS);
    expect(AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS).toBe(24);
  });

  it('passes a tenant over whose stores cannot be read, and keeps its job', async () => {
    tenant('tenant-b');
    await change('tenant-a', 'terms', 1);
    await change('tenant-b', 'other', 1);
    refused.add('tenant-a');
    const result = await run();
    expect(result).toMatchObject({ units: 1, more: false });
    expect(result.failed).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      'Statement consent projection store resolution remains pending',
      { tenantId: 'tenant-a', errorType: 'Error' }
    );
    expect(await projected('tenant-b', 'other')).toBe(1);
    expect(await jobRow('tenant-a', 'terms')).toMatchObject({ lease_owner: 'terms' });

    refused.clear();
    await expect(run()).resolves.toEqual({ units: 1, failed: 0, more: false });
    expect(await projected('tenant-a', 'terms')).toBe(1);
  });

  it('visits active tenants only', async () => {
    tenant('tenant-b', 'provisioning');
    await change('tenant-b', 'other', 1);
    await expect(run()).resolves.toEqual({ units: 0, failed: 0, more: false });
    expect(await jobRow('tenant-b', 'other')).toMatchObject({ lease_owner: 'other' });
  });

  it('visits more tenants than one page holds', async () => {
    for (let index = 10; index < 50; index += 1) {
      tenant(`t-${index}`);
      await change(`t-${index}`, `s-${index}`, 1);
    }
    await expect(run()).resolves.toEqual({ units: 40, failed: 0, more: false });
    expect(await projected('t-49', 's-49')).toBe(1);
  });
});
