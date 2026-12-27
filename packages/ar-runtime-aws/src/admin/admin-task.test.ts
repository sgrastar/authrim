// The admin task function's entry and handler (spec S6 PR 2b 7.2): which role takes which
// event, when the tick runs at all, its per-tick deployment and cursor store, and its log lines.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AwsAdminRuntime } from './admin-env';
import type { AwsAdminChallengeKeyStore } from './admin-webauthn-challenge-store';
import {
  AWS_ADMIN_TASK_STATE_TTL_MS,
  createAwsAdminTaskHandler,
  createAwsAdminTaskLog,
  createAwsAdminTaskStateStore,
  createAwsAdminTaskStateSweep,
  createAwsLambdaEntry,
  type AwsAdminTaskDeployment,
} from './admin-task';

const TASK_EVENT = { authrimTask: 'admin-recovery', version: 1 };
const API_EVENT = { version: '2.0', rawPath: '/health/ready', requestContext: { http: {} } };

function memoryState(): AwsAdminChallengeKeyStore & { values: Map<string, unknown[]> } {
  const values = new Map<string, unknown[]>();
  return {
    values,
    putKey: vi.fn(async (input: Parameters<AwsAdminChallengeKeyStore['putKey']>[0]) => {
      values.set(input.key, [input.tenantId, input.value, input.ttlMs]);
    }),
    getKey: vi.fn(
      async (input: Parameters<AwsAdminChallengeKeyStore['getKey']>[0]) =>
        (values.get(input.key)?.[1] as string | undefined) ?? null
    ),
    deleteKey: vi.fn(async () => true),
  };
}

function deployment(profile: string, mode = 'read_write') {
  const close = vi.fn(async () => undefined);
  const state = memoryState();
  const loaded: AwsAdminTaskDeployment = {
    tenantId: 'default',
    admin: { config: { profile, mode, origin: 'https://admin.example.test' } } as AwsAdminRuntime,
    state,
    close,
  };
  return { loaded, close, state };
}

const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('the Lambda entry of the API and the admin task functions', () => {
  it('the API function refuses a task event without building the tick or reaching the API', async () => {
    const api = vi.fn(async () => ({ statusCode: 200 }));
    const task = vi.fn();
    const entry = createAwsLambdaEntry({ taskFunction: undefined, api: () => api, task });
    expect(task).not.toHaveBeenCalled();
    await expect(entry(TASK_EVENT)).resolves.toMatchObject({ statusCode: 400 });
    // Any event that names a task, valid or not.
    await expect(entry({ authrimTask: 'other' })).resolves.toMatchObject({
      statusCode: 400,
    });
    expect(api).not.toHaveBeenCalled();
    await expect(entry(API_EVENT as never)).resolves.toEqual({ statusCode: 200 });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('the task function builds only the task handler', () => {
    const api = vi.fn();
    const handler = vi.fn();
    const entry = createAwsLambdaEntry({
      taskFunction: 'admin-task',
      api,
      task: () => handler,
    });
    expect(entry).toBe(handler);
    expect(api).not.toHaveBeenCalled();
  });

  it('a function with any other task name refuses every event', async () => {
    const api = vi.fn();
    const task = vi.fn();
    const entry = createAwsLambdaEntry({ taskFunction: 'admin-tasks', api, task });
    await expect((entry as () => Promise<unknown>)()).rejects.toThrow('aws_task_function_unknown');
    expect(api).not.toHaveBeenCalled();
    expect(task).not.toHaveBeenCalled();
  });
});

describe('the admin task handler', () => {
  // The handler loads the Admin API module on first use (as in production); load it once here.
  beforeAll(async () => {
    await import('@authrim/ar-management/aws-admin-api');
  }, 120_000);

  it.each([
    ['an API Gateway event', API_EVENT],
    ['another task', { authrimTask: 'admin-import', version: 1 }],
    ['an extra key', { ...TASK_EVENT, force: true }],
    ['a string version', { authrimTask: 'admin-recovery', version: '1' }],
  ])('refuses %s and loads nothing', async (_name, event) => {
    const load = vi.fn();
    const tick = vi.fn();
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load,
      tick,
      log: quietLog(),
    });
    await expect(handler(event)).resolves.toEqual({ status: 'refused' });
    expect(load).not.toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();
  });

  it('is disabled outside a fresh environment, before loading anything', async () => {
    const load = vi.fn();
    const log = quietLog();
    const handler = createAwsAdminTaskHandler({ deploymentKind: undefined, load, log });
    await expect(handler(TASK_EVENT)).resolves.toEqual({ status: 'disabled' });
    expect(load).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith('admin_recovery_disabled', {
      reason: 'not_fresh_environment',
    });
  });

  it.each([
    ['m4_clients', 'read_write'],
    ['m3_directory', 'read_write'],
    ['m0', 'read_only'],
  ])(
    'is disabled under %s without a state sweep, and closes the deployment it loaded',
    async (profile, mode) => {
      const { loaded, close } = deployment(profile, mode);
      const tick = vi.fn();
      const log = quietLog();
      const handler = createAwsAdminTaskHandler({
        deploymentKind: 'fresh_environment',
        load: async () => loaded,
        tick,
        log,
      });
      await expect(handler(TASK_EVENT)).resolves.toEqual({ status: 'disabled' });
      expect(tick).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenCalledWith('admin_recovery_disabled', {
        reason: 'profile',
        profile,
      });
    }
  );

  it.each([
    ['m4_clients', 'read_write'],
    ['m0_setup', 'read_only'],
  ])(
    'runs the state sweep alone under %s: sign-in state expires whatever the Admin API writes',
    async (profile, mode) => {
      const { loaded, close, state } = deployment(profile, mode);
      const stateSweep = {
        expiredCodes: vi.fn(async () => ({
          attempted: 1,
          pending: 0,
          failed: 0,
          deletedCodes: 2,
          deletedAdmissions: 0,
        })),
        revokedTokens: vi.fn(async () => 3),
        sessionClients: vi.fn(async () => 0),
        refreshFamilies: vi.fn(async () => 1),
        transientState: vi.fn(async () => 0),
        rateLimitCounters: vi.fn(async () => 2),
        replayRecords: vi.fn(async () => 0),
      };
      const tick = vi.fn();
      const handler = createAwsAdminTaskHandler({
        deploymentKind: 'fresh_environment',
        load: async () => ({ ...loaded, stateSweep }),
        tick,
        log: quietLog(),
      });
      const outcome = await handler(TASK_EVENT);
      // The real sweep-only tick: the state-sweep stage ran, the user stages did not.
      expect(outcome).toMatchObject({
        status: 'completed',
        result: {
          'state-sweep': { units: 9, failed: 0 },
          prune: { units: 0 },
          recovery: { units: 0 },
          routing: { units: 0 },
          settlement: { units: 0 },
        },
      });
      expect(tick).not.toHaveBeenCalled();
      expect(stateSweep.expiredCodes).toHaveBeenCalledTimes(1);
      expect(stateSweep.revokedTokens).toHaveBeenCalledTimes(1);
      expect(stateSweep.sessionClients).toHaveBeenCalledTimes(1);
      for (const kind of [
        stateSweep.refreshFamilies,
        stateSweep.transientState,
        stateSweep.rateLimitCounters,
        stateSweep.replayRecords,
      ])
        expect(kind).toHaveBeenCalledTimes(1);
      // One unit record, for the sweep, cleared when it returned.
      expect(state.values.get('admin-task:admin_task_unit')?.[1]).toBe('');
      expect(close).toHaveBeenCalledTimes(1);
    }
  );

  it('runs one tick under m5_users from the invocation start, with its cursors in the state store, then closes', async () => {
    const { loaded, close, state } = deployment('m5_users');
    const tick = vi.fn(
      async (
        input: Parameters<NonNullable<Parameters<typeof createAwsAdminTaskHandler>[0]['tick']>>[0]
      ) => {
        await input.state.put('account_deletion_recovery_cursor', '{"shardId":null}');
        expect(await input.state.get('account_deletion_recovery_cursor')).toBe('{"shardId":null}');
        return { unfinished_repeats: 0 };
      }
    );
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => loaded,
      tick,
      log: quietLog(),
      nowMs: () => 1_234,
    });
    await expect(handler(TASK_EVENT)).resolves.toEqual({
      status: 'completed',
      result: { unfinished_repeats: 0 },
    });
    expect(tick).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'default', admin: loaded.admin, startedAtMs: 1_234 })
    );
    // Kept in the platform tenant's transient store, under the task's prefix, for 30 days.
    expect(state.values.get('admin-task:account_deletion_recovery_cursor')).toEqual([
      'default',
      '{"shardId":null}',
      AWS_ADMIN_TASK_STATE_TTL_MS,
    ]);
    expect(AWS_ADMIN_TASK_STATE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('hands the tick the state database sweep of the loaded deployment', async () => {
    const { loaded } = deployment('m5_users');
    const stateSweep = {
      expiredCodes: vi.fn(),
      revokedTokens: vi.fn(),
      sessionClients: vi.fn(),
      refreshFamilies: vi.fn(),
      transientState: vi.fn(),
      rateLimitCounters: vi.fn(),
      replayRecords: vi.fn(),
    };
    const tick = vi.fn(async () => ({ unfinished_repeats: 0 }));
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => ({ ...loaded, stateSweep }),
      tick,
      log: quietLog(),
    });
    await expect(handler(TASK_EVENT)).resolves.toMatchObject({ status: 'completed' });
    expect(tick).toHaveBeenCalledWith(expect.objectContaining({ stateSweep }));
  });

  it('sweeps over the PostgreSQL stores with bounded pages, each removal re-checking expiry', async () => {
    const sql: string[] = [];
    const db = {
      query: vi.fn(async (text: string, params?: unknown[]) => {
        sql.push(text);
        expect(params?.[0]).toBe(text.includes('authorization') ? 5 : 500);
        return { rows: [], rowCount: 0 };
      }),
    };
    const sweep = createAwsAdminTaskStateSweep(db as never);
    await expect(sweep.revokedTokens(500)).resolves.toBe(0);
    await expect(sweep.sessionClients(500)).resolves.toBe(0);
    await expect(sweep.refreshFamilies(500)).resolves.toBe(0);
    await expect(sweep.transientState(500)).resolves.toBe(0);
    await expect(sweep.rateLimitCounters(500)).resolves.toBe(0);
    await expect(sweep.replayRecords(500)).resolves.toBe(0);
    await expect(sweep.expiredCodes({ limit: 5, budgetMs: 1_000 })).resolves.toEqual({
      attempted: 0,
      pending: 0,
      failed: 0,
      deletedCodes: 0,
      deletedAdmissions: 0,
    });
    const removals = sql.filter((statement) => statement.includes('DELETE'));
    expect(removals).toHaveLength(7);
    for (const text of removals) {
      // The expiry is tested again on the row removed, not only where it was picked.
      expect(text).toMatch(
        /\) AND (?:expires_at_ms|delete_after_ms|reset_at_s) <= |latest_expires_at_ms <= .*IN \(/su
      );
      expect(text).not.toMatch(/ctid|FOR UPDATE|pg_advisory/u);
    }
    // A limit past the stores' own bound is refused, not widened.
    await expect(sweep.revokedTokens(10_001)).rejects.toThrow();
    for (const kind of [
      sweep.refreshFamilies,
      sweep.transientState,
      sweep.rateLimitCounters,
      sweep.replayRecords,
    ])
      await expect(kind(10_001)).rejects.toThrow();
    await expect(sweep.expiredCodes({ limit: 1_001, budgetMs: 1 })).rejects.toThrow(
      'aws_authorization_code_sweep_limit_invalid'
    );
  });

  it('fails the invocation when the tick throws, and still closes every connection', async () => {
    const { loaded, close } = deployment('m5_users');
    const log = quietLog();
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => loaded,
      tick: async () => {
        throw new Error('state_database_unavailable');
      },
      log,
    });
    await expect(handler(TASK_EVENT)).rejects.toThrow('aws_admin_task_tick_failed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith('admin_task_tick_failed', {}, expect.any(Error));
  });

  it('fails the invocation when the deployment cannot be loaded', async () => {
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => {
        throw new Error('aws_deployment_load_failed');
      },
      tick: vi.fn(),
      log: quietLog(),
    });
    await expect(handler(TASK_EVENT)).rejects.toThrow('aws_admin_task_load_failed');
  });

  const sweepOf = (connectionLimits: () => Promise<unknown>) => ({
    expiredCodes: vi.fn(async () => ({
      attempted: 0,
      pending: 0,
      failed: 0,
      deletedCodes: 0,
      deletedAdmissions: 0,
    })),
    revokedTokens: vi.fn(async () => 0),
    sessionClients: vi.fn(async () => 0),
    refreshFamilies: vi.fn(async () => 0),
    transientState: vi.fn(async () => 0),
    rateLimitCounters: vi.fn(async () => 0),
    replayRecords: vi.fn(async () => 0),
    connectionLimits: vi.fn(connectionLimits),
  });

  it("records the database's own connection limit before the tick", async () => {
    const { loaded } = deployment('m0_setup', 'read_only');
    const stateSweep = sweepOf(async () => ({ maxConnections: 189 }));
    const log = quietLog();
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => ({ ...loaded, stateSweep }) as never,
      log,
    });
    await expect(handler(TASK_EVENT)).resolves.toMatchObject({ status: 'completed' });
    expect(log.info).toHaveBeenCalledWith('admin_task_database_connections', {
      maxConnections: 189,
    });
  });

  it('runs the tick when the connection limit cannot be read', async () => {
    const { loaded } = deployment('m0_setup', 'read_only');
    const stateSweep = sweepOf(async () => {
      throw new Error('canceling statement due to statement timeout');
    });
    const log = quietLog();
    const handler = createAwsAdminTaskHandler({
      deploymentKind: 'fresh_environment',
      load: async () => ({ ...loaded, stateSweep }) as never,
      log,
    });
    await expect(handler(TASK_EVENT)).resolves.toMatchObject({ status: 'completed' });
    // The server's own text is not a code, so it stays out of the line.
    expect(log.warn).toHaveBeenCalledWith('admin_task_database_connections_unavailable', {});
    expect(stateSweep.expiredCodes).toHaveBeenCalledTimes(1);
  });
});

describe('the admin task state store and log', () => {
  it('prefixes every key and keeps it for 30 days', async () => {
    const state = memoryState();
    const store = createAwsAdminTaskStateStore(state, 'default');
    await store.put('admin_task_unit', 'recovery:ab');
    expect(state.putKey).toHaveBeenCalledWith({
      tenantId: 'default',
      key: 'admin-task:admin_task_unit',
      value: 'recovery:ab',
      ttlMs: AWS_ADMIN_TASK_STATE_TTL_MS,
    });
    await expect(store.get('admin_task_unit')).resolves.toBe('recovery:ab');
  });

  it('writes every part of a tick record, hyphenated names and lists included', () => {
    const lines: string[] = [];
    const log = createAwsAdminTaskLog((_level, line) => lines.push(line));
    const part = { units: 1, failed: 0, skipped_for_time: false };
    const record = {
      prune: part,
      'credential-publication': part,
      'consent-projection': part,
      'state-sweep': part,
      'platform-maintenance': part,
      first_stage: 'state-sweep',
      waiting_stages: ['consent-projection', 'platform-maintenance'],
      absent_stages: [],
    };
    log.info('admin_task_tick_completed', { ...record });
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject(record);
    log.info('admin_task_tick_completed', {
      waiting_stages: ['person@example.com', { note: 'x' }, 'routing'],
    });
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({
      waiting_stages: ['[withheld]', 'routing'],
    });
  });

  it('writes counts and codes, and withholds any other text', () => {
    const lines: string[] = [];
    const log = createAwsAdminTaskLog((_level, line) => lines.push(line));
    log.info('admin_task_tick_completed', {
      prune: { units: 3, skipped_for_time: false },
      tenantId: 'default',
      email: 'person@example.com',
      note: 'free text with spaces',
    });
    log.error('Account deletion recovery item deferred', {}, new Error('person@example.com'));
    const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(first).toMatchObject({
      level: 'INFO',
      message: 'admin_task_tick_completed',
      prune: { units: 3, skipped_for_time: false },
      tenantId: 'default',
      email: '[withheld]',
      note: '[withheld]',
    });
    expect(lines.join('\n')).not.toContain('example.com');
  });
});
