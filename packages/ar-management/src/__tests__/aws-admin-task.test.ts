/**
 * The AWS Admin API's scheduled tick (spec S6 PR 2b 7.3), over simulated stages on a simulated
 * clock: the order and absolute deadlines, the admission arithmetic under a backlog in every stage
 * (7.3a tests (d) and (g)), the leftover order, a failing stage, and the unfinished-unit record
 * (test (h)). The stages' own loops are the shared ones (their deadline checks are tested with
 * them); here each simulated stage checks its deadline before each unit, as they do.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  AWS_ADMIN_TASK_BOUNDS_MS,
  AWS_ADMIN_TASK_UNIT_KEY,
  isAwsAdminTaskEvent,
  runAwsAdminTaskTick,
  type AwsAdminTaskStages,
} from '../aws-admin-task';

const START = 1_900_000_000_000;
const S = 1_000;

function memoryState() {
  const values = new Map<string, string>();
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  };
}

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** A simulated clock and backlog; each unit advances the clock by its worst-case cost. */
function simulation(input: {
  statementMs: number;
  pruneRows: number;
  recoveryItems: number;
  routingRows: number;
}) {
  let now = START;
  const clock = () => now;
  const s = input.statementMs;
  const backlog = { ...input };
  const done = { prune: 0, recovery: 0, routing: 0 };
  let events_ = 1;
  const calls: Array<{ stage: string; startedAt: number; deadlineMs: number }> = [];
  const stages: AwsAdminTaskStages = {
    async prune({ deadlineMs }) {
      calls.push({ stage: 'prune', startedAt: now - START, deadlineMs: deadlineMs - START });
      now += s; // the page SELECT
      let units = 0;
      let stopped = false;
      for (let row = 0; row < Math.min(100, backlog.pruneRows); row += 1) {
        if (now >= deadlineMs) {
          stopped = true;
          break;
        }
        now += s; // one UPDATE
        units += 1;
      }
      backlog.pruneRows -= units;
      done.prune += units;
      now += s; // the cursor write
      return { units, failed: 0, more: stopped || units === 100 };
    },
    async recovery({ deadlineMs }) {
      calls.push({ stage: 'recovery', startedAt: now - START, deadlineMs: deadlineMs - START });
      now += 2 * s; // the shard and page reads
      let units = 0;
      while (backlog.recoveryItems > 0 && now < deadlineMs) {
        now += 50 * s + s; // ≈ 50 statements and the cursor write
        backlog.recoveryItems -= 1;
        units += 1;
      }
      done.recovery += units;
      return { units, failed: 0, more: now >= deadlineMs && backlog.recoveryItems > 0 };
    },
    async routing({ deadlineMs }) {
      calls.push({ stage: 'routing', startedAt: now - START, deadlineMs: deadlineMs - START });
      now += s; // the runnable check
      let units = 0;
      // Lifecycle events first: one when routing work is waiting, all of them otherwise.
      const events = backlog.routingRows > 0 ? Math.min(1, events_) : events_;
      for (let event = 0; event < events && now < deadlineMs; event += 1) {
        now += 3 * s; // claim, snapshot, complete
        events_ -= 1;
        units += 1;
      }
      while (backlog.routingRows > 0 && now < deadlineMs && units < 100) {
        now += 35 * s; // ≈ 35 statements of one publication row
        backlog.routingRows -= 1;
        events_ += 1; // its account.created event, for a later call
        done.routing += 1;
        units += 1;
      }
      now += s; // the closing runnable check
      // As the production stage: a call that did anything may have left more.
      return { units, failed: 0, more: units > 0 };
    },
    position: async (stage) => `${stage}:${String(done[stage])}`,
  };
  return { stages, clock, done, calls, now: () => now - START };
}

function tick(stages: AwsAdminTaskStages, clock: () => number, state = memoryState()) {
  return runAwsAdminTaskTick({
    env: {} as Env,
    tenantId: 'default',
    state,
    log: log(),
    startedAtMs: START,
    nowMs: clock,
    stages,
  });
}

describe('the AWS admin task event', () => {
  it('accepts exactly {"authrimTask":"admin-recovery","version":1}', () => {
    expect(isAwsAdminTaskEvent({ authrimTask: 'admin-recovery', version: 1 })).toBe(true);
    expect(isAwsAdminTaskEvent(JSON.parse('{"version":1,"authrimTask":"admin-recovery"}'))).toBe(
      true
    );
  });

  it.each([
    ['another task', { authrimTask: 'admin-import', version: 1 }],
    ['another version', { authrimTask: 'admin-recovery', version: 2 }],
    ['a string version', { authrimTask: 'admin-recovery', version: '1' }],
    ['an extra key', { authrimTask: 'admin-recovery', version: 1, tenantId: 'default' }],
    ['no version', { authrimTask: 'admin-recovery' }],
    ['an API Gateway event', { version: '2.0', rawPath: '/', requestContext: {} }],
    ['an array', [{ authrimTask: 'admin-recovery', version: 1 }]],
    ['null', null],
    ['a string', 'admin-recovery'],
  ])('refuses %s', (_name, event) => {
    expect(isAwsAdminTaskEvent(event)).toBe(false);
  });
});

describe('one AWS admin task tick', () => {
  it('runs prune, recovery and routing in that order with absolute deadlines from its start', async () => {
    const sim = simulation({ statementMs: 10, pruneRows: 3, recoveryItems: 1, routingRows: 2 });
    const result = await tick(sim.stages, sim.clock);
    expect(sim.calls.map((call) => [call.stage, call.deadlineMs])).toEqual([
      ['prune', AWS_ADMIN_TASK_BOUNDS_MS.pruneRows],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      // The routing call found work: called again (the published rows' lifecycle events) until a
      // call finds none left.
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
    ]);
    expect(sim.done).toEqual({ prune: 3, recovery: 1, routing: 2 });
    expect(result).toMatchObject({
      prune: { units: 3, skipped_for_time: false },
      recovery: { units: 1, skipped_for_time: false },
      routing: { skipped_for_time: false },
      unfinished_repeats: 0,
    });
  });

  it.each([
    ['every statement at the 6.875 s bound', 6_875],
    ['every statement at 6.5 s', 6_500],
  ])(
    'with a backlog in every stage and %s, completes at least one unit of each and ends by 840 s',
    async (_name, statementMs) => {
      // Test (d)/(g): 1,000 expired snapshots, 50 deletions, 500 publication rows.
      const sim = simulation({
        statementMs,
        pruneRows: 1_000,
        recoveryItems: 50,
        routingRows: 500,
      });
      const result = await tick(sim.stages, sim.clock);
      expect(sim.done.prune).toBeGreaterThanOrEqual(1);
      expect(sim.done.recovery).toBeGreaterThanOrEqual(1);
      expect(sim.done.routing).toBeGreaterThanOrEqual(1);
      expect(sim.now()).toBeLessThanOrEqual(AWS_ADMIN_TASK_BOUNDS_MS.tick);
      // Every stage was cut short with work left.
      expect(result.prune.skipped_for_time).toBe(true);
      expect(result.recovery.skipped_for_time).toBe(true);
      expect(result.routing.skipped_for_time).toBe(true);
      // Each stage started its first call before its bound.
      const first = (stage: string) => sim.calls.find((call) => call.stage === stage);
      expect(first('prune')?.startedAt).toBeLessThan(7 * S);
      expect(first('recovery')?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems);
      expect(first('routing')?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.routingStart);
    }
  );

  it('gives leftover time to routing, then recovery, then prune', async () => {
    // Fast statements: every stage's first call ends early, with work left only in prune (one page
    // of 100 rows per call).
    const sim = simulation({ statementMs: 1, pruneRows: 250, recoveryItems: 0, routingRows: 0 });
    await tick(sim.stages, sim.clock);
    expect(sim.calls.map((call) => call.stage)).toEqual([
      'prune',
      'recovery',
      'routing',
      // Leftover: routing again (its call found one lifecycle event), no recovery left, then
      // prune takes pages until its pass ends.
      'routing',
      'prune',
      'prune',
    ]);
    expect(sim.calls.slice(4).map((call) => call.deadlineMs)).toEqual([
      AWS_ADMIN_TASK_BOUNDS_MS.leftoverPruneRows,
      AWS_ADMIN_TASK_BOUNDS_MS.leftoverPruneRows,
    ]);
    expect(sim.done.prune).toBe(250);
  });

  it('gives recovery the time routing left, up to 489 s', async () => {
    const sim = simulation({ statementMs: 1_000, pruneRows: 0, recoveryItems: 50, routingRows: 0 });
    const result = await tick(sim.stages, sim.clock);
    expect(sim.calls.map((call) => [call.stage, call.deadlineMs])).toEqual([
      ['prune', AWS_ADMIN_TASK_BOUNDS_MS.pruneRows],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.leftoverRecoveryItems],
    ]);
    // The first call's items (≈ 51 s each) started before 220 s; the leftover call added more,
    // each started before 489 s.
    expect(sim.done.recovery).toBeGreaterThan(Math.ceil(220 / 51));
    expect(sim.now()).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.leftoverRecoveryItems + 51 * S);
    expect(result.recovery.skipped_for_time).toBe(true);
  });

  it('does not start routing at or after 571 s, and marks it skipped for time', async () => {
    let now = START;
    const routing = vi.fn();
    const stages: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: async () => {
        now = START + AWS_ADMIN_TASK_BOUNDS_MS.routingStart;
        return { units: 1, failed: 0, more: false };
      },
      routing,
      position: async () => '',
    };
    const result = await tick(stages, () => now);
    expect(routing).not.toHaveBeenCalled();
    expect(result.routing.skipped_for_time).toBe(true);
  });

  it('goes on with the later stages when one throws, and names only its error code', async () => {
    const order: string[] = [];
    const stages: AwsAdminTaskStages = {
      prune: async () => {
        order.push('prune');
        throw new Error('Something with user@example.com in it');
      },
      recovery: async () => {
        order.push('recovery');
        throw new Error('account_deletion_recovery_binding_unavailable');
      },
      routing: async () => {
        order.push('routing');
        return { units: 0, failed: 0, more: false };
      },
      position: async () => '',
    };
    const state = memoryState();
    const result = await tick(stages, () => START, state);
    expect(order).toEqual(['prune', 'recovery', 'routing']);
    expect(result.prune.error).toBe('admin_task_stage_failed');
    expect(result.recovery.error).toBe('account_deletion_recovery_binding_unavailable');
    expect(JSON.stringify(result)).not.toContain('example.com');
    // Every stage cleared its unit record.
    expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toBe('');
  });

  it('counts a unit the previous tick was killed in and that it starts again (test (h))', async () => {
    const state = memoryState();
    const never = new Promise<never>(() => undefined);
    const hanging: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: () => never,
      routing: async () => ({ units: 0, failed: 0, more: false }),
      position: async (stage) => (stage === 'recovery' ? 'cursor-at-item-7' : ''),
    };
    // The first tick is killed inside its recovery item: the record stays.
    void tick(hanging, () => START, state);
    await vi.waitFor(() =>
      expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toMatch(/^recovery:/u)
    );
    const logger = log();
    const finishing: AwsAdminTaskStages = {
      ...hanging,
      recovery: async () => ({ units: 1, failed: 0, more: false }),
    };
    const second = await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: logger,
      startedAtMs: START,
      nowMs: () => START,
      stages: finishing,
    });
    expect(second.unfinished_repeats).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('admin_task_unit_unfinished', {
      stage: 'recovery',
      repeated: true,
    });
    // The record names neither the cursor nor an account.
    expect([...state.values.values()].join(' ')).not.toContain('item-7');
  });

  it('reports, without counting a repeat, a cut stage whose position moved on before the cut', async () => {
    const state = memoryState();
    let position = 'cursor-at-item-7';
    const stages: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: () => new Promise<never>(() => undefined),
      routing: async () => ({ units: 0, failed: 0, more: false }),
      position: async (stage) => (stage === 'recovery' ? position : ''),
    };
    void tick(stages, () => START, state);
    await vi.waitFor(() =>
      expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toMatch(/^recovery:/u)
    );
    // Item 7 and 8 completed before the cut, so the cursor moved: the cut is still reported.
    position = 'cursor-at-item-9';
    const logger = log();
    const second = await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: logger,
      startedAtMs: START,
      nowMs: () => START,
      stages: { ...stages, recovery: async () => ({ units: 1, failed: 0, more: false }) },
    });
    expect(second.unfinished_repeats).toBe(0);
    expect(logger.error).toHaveBeenCalledWith('admin_task_unit_unfinished', {
      stage: 'recovery',
      repeated: false,
    });
  });

  it('treats a failing position read or unit record as the failure of that stage and goes on', async () => {
    const order: string[] = [];
    const ok = (stage: string) => async () => {
      order.push(stage);
      return { units: 1, failed: 0, more: false };
    };
    const stages: AwsAdminTaskStages = {
      prune: ok('prune'),
      recovery: ok('recovery'),
      routing: ok('routing'),
      position: async (stage) => {
        if (stage === 'prune') throw new Error('aws_state_statement_timeout');
        return '';
      },
    };
    const state = memoryState();
    let clears = 0;
    state.put.mockImplementation(async (key: string, value: string) => {
      // The clearing after recovery fails once: the tick still reaches routing.
      if (value === '' && (clears += 1) === 1) throw new Error('aws_state_statement_timeout');
      // Routing's unit record cannot be saved: routing fails, without running.
      if (value.startsWith('routing:')) throw new Error('aws_state_unit_record_failed');
      state.values.set(key, value);
    });
    const logger = log();
    const result = await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: logger,
      startedAtMs: START,
      nowMs: () => START,
      stages,
    });
    expect(order).toEqual(['recovery']);
    expect(result.prune).toMatchObject({ units: 0, error: 'aws_state_statement_timeout' });
    expect(result.recovery).toMatchObject({ units: 1 });
    expect(result.recovery.error).toBeUndefined();
    expect(result.routing).toMatchObject({ units: 0, error: 'aws_state_unit_record_failed' });
    expect(logger.info).toHaveBeenCalledWith('admin_task_tick_completed', expect.anything());
    expect(logger.warn).toHaveBeenCalledWith('admin_task_unit_record_not_cleared', {
      stage: 'recovery',
    });
  });

  it('counts an unfinished routing unit once, however often routing runs in the tick', async () => {
    const state = memoryState();
    const hanging: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: async () => ({ units: 0, failed: 0, more: false }),
      routing: () => new Promise<never>(() => undefined),
      position: async () => '',
    };
    void tick(hanging, () => START, state);
    await vi.waitFor(() => expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toMatch(/^routing:/u));
    let calls = 0;
    const logger = log();
    const second = await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: logger,
      startedAtMs: START,
      nowMs: () => START,
      stages: {
        ...hanging,
        routing: async () => ({ units: 1, failed: 0, more: (calls += 1) < 3 }),
      },
    });
    expect(calls).toBe(3);
    expect(second.unfinished_repeats).toBe(1);
    expect(
      logger.error.mock.calls.filter(([message]) => message === 'admin_task_unit_unfinished')
    ).toHaveLength(1);
  });

  it('does not start a stage whose bookkeeping ran past its start bound', async () => {
    let now = START + AWS_ADMIN_TASK_BOUNDS_MS.pruneRows - 1_000;
    const order: string[] = [];
    const stages: AwsAdminTaskStages = {
      prune: async () => {
        order.push('prune');
        return { units: 0, failed: 0, more: false };
      },
      recovery: async () => ({ units: 0, failed: 0, more: false }),
      routing: async () => ({ units: 0, failed: 0, more: false }),
      position: async () => {
        now += 6_500; // a slow position read
        return '';
      },
    };
    const state = memoryState();
    const result = await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: log(),
      startedAtMs: START,
      nowMs: () => now,
      stages,
    });
    expect(order).toEqual([]);
    expect(result.prune.skipped_for_time).toBe(true);
    expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toBe('');
  });
});
