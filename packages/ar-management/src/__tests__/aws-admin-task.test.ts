/**
 * The AWS Admin API's scheduled tick (spec S6 PR 2b 7.3), over simulated stages on a simulated
 * clock: the order and absolute deadlines, the admission arithmetic under a backlog in every stage
 * (7.3a tests (d) and (g)), the leftover order, a failing stage, and the unfinished-unit record
 * (test (h)). The stages' own loops are the shared ones (their deadline checks are tested with
 * them); here each simulated stage checks its deadline before each unit, as they do.
 */
import { describe, expect, it, vi } from 'vitest';
import { createLookupBlindIndexes, type Env } from '@authrim/ar-lib-core';
import type { AccountLifecycleAuditStore } from '@authrim/ar-lib-core';
import {
  AWS_ADMIN_TASK_BOUNDS_MS,
  AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS,
  AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY,
  AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY,
  AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT,
  AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT,
  AWS_ADMIN_TASK_UNIT_KEY,
  AWS_ADMIN_TASK_FIRST_PLACE_MS,
  AWS_ADMIN_TASK_WAITING_KEY,
  AWS_ADMIN_TASK_STATEMENT_CAP_MS,
  createAwsAdminTaskStages,
  isAwsAdminTaskEvent,
  runAwsAdminTaskTick,
  settleAccountLifecycleIntentsUntil,
  sweepExpiredStateUntil,
  type AwsAdminTaskStages,
  type AwsAdminTaskStateStore,
  type AwsAdminTaskStateSweep,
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

/**
 * The state reads of one position, as createAwsAdminTaskStages makes them (a stage that is not here
 * has none); compared with the real ones in 'the position reads of the simulated stages'.
 */
const POSITION_READS: Partial<Record<string, number>> = {
  // The tenant cursor and, within a tenant, the row cursor of its PII store.
  prune: 2,
  recovery: 2,
  settlement: 1,
  'consent-projection': 1,
  'platform-maintenance': 2,
};
/** The same without tenants: prune reads the row cursor alone. */
const SINGLE_TENANT_POSITION_READS: typeof POSITION_READS = { ...POSITION_READS, prune: 1 };

/** A state store whose every read and write is one statement. */
function chargedState(statement: () => void) {
  const state = memoryState();
  return {
    values: state.values,
    get: async (key: string) => {
      statement();
      return state.get(key);
    },
    put: async (key: string, value: string) => {
      statement();
      return state.put(key, value);
    },
  };
}

/** A simulated clock and backlog; each unit advances the clock by its worst-case cost. */
function simulation(input: {
  statementMs: number;
  pruneRows: number;
  recoveryItems: number;
  routingRows: number;
  /** Lifecycle intents without an outcome (0 when not given). */
  settlementIntents?: number;
  /** Passkey route rows left prepared (0 when not given). */
  credentialRows?: number;
}) {
  let now = START;
  const clock = () => now;
  const s = input.statementMs;
  const backlog = {
    ...input,
    settlementIntents: input.settlementIntents ?? 0,
    credentialRows: input.credentialRows ?? 0,
  };
  const done = {
    prune: 0,
    recovery: 0,
    'credential-publication': 0,
    routing: 0,
    settlement: 0,
    'state-sweep': 0,
  };
  let events_ = 1;
  const calls: Array<{ stage: string; startedAt: number; deadlineMs: number }> = [];
  const stages: AwsAdminTaskStages = {
    async prune({ deadlineMs }) {
      calls.push({ stage: 'prune', startedAt: now - START, deadlineMs: deadlineMs - START });
      now += 2 * s; // the row cursor, the page SELECT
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
    async 'credential-publication'({ deadlineMs }) {
      calls.push({
        stage: 'credential-publication',
        startedAt: now - START,
        deadlineMs: deadlineMs - START,
      });
      now += s; // the page read
      let units = 0;
      while (backlog.credentialRows > 0 && now < deadlineMs && units < 50) {
        now += 9 * s; // ≈ 9 statements of one row (left pending for routing)
        backlog.credentialRows -= 1;
        backlog.routingRows += 1;
        units += 1;
      }
      done['credential-publication'] += units;
      return { units, failed: 0, more: backlog.credentialRows > 0 };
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
    async settlement({ deadlineMs }) {
      calls.push({ stage: 'settlement', startedAt: now - START, deadlineMs: deadlineMs - START });
      now += s; // the cursor
      let units = 0;
      while (backlog.settlementIntents > 0 && now < deadlineMs) {
        now += 13 * s; // ≈ 13 statements of one intent, the cursor write included
        backlog.settlementIntents -= 1;
        units += 1;
      }
      if (backlog.settlementIntents === 0) now += s; // the empty page read
      done.settlement += units;
      return { units, failed: 0, more: now >= deadlineMs && backlog.settlementIntents > 0 };
    },
    position: async (stage) => {
      now += s * (SINGLE_TENANT_POSITION_READS[stage] ?? 0);
      return `${stage}:${String((done as Record<string, number>)[stage] ?? 0)}`;
    },
  };
  const state = chargedState(() => {
    now += s;
  });
  return { stages, clock, done, calls, state, now: () => now - START };
}

function tick(
  stages: AwsAdminTaskStages,
  clock: () => number,
  state: AwsAdminTaskStateStore = memoryState()
) {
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

describe('the consent projection of a tick', () => {
  function stages(more = false) {
    const ran: Array<[string, number]> = [];
    let now = START;
    const stage =
      (name: string, takes = 0) =>
      async ({ deadlineMs }: { deadlineMs: number }) => {
        ran.push([name, deadlineMs - START]);
        now += takes;
        return { units: 1, failed: 0, more: name === 'consent-projection' && more };
      };
    return {
      ran,
      clock: () => now,
      build: (settlementTakes: number, projectionTakes = 0): AwsAdminTaskStages => ({
        settlement: stage('settlement', settlementTakes),
        'consent-projection': stage('consent-projection', projectionTakes),
        'state-sweep': stage('state-sweep'),
        position: async () => '',
      }),
    };
  }

  it('gets one slice after settlement and the state sweep', async () => {
    const sim = stages();
    const result = await tick(sim.build(1_000), sim.clock);
    expect(sim.ran).toEqual([
      ['settlement', AWS_ADMIN_TASK_BOUNDS_MS.settlementItems],
      ['state-sweep', AWS_ADMIN_TASK_BOUNDS_MS.stateSweepPages],
      ['consent-projection', 1_000 + AWS_ADMIN_TASK_BOUNDS_MS.consentProjectionSlice],
    ]);
    expect(result['consent-projection']).toEqual({ units: 1, failed: 0, skipped_for_time: false });
  });

  it('is cut by its slice, and says that work is left', async () => {
    const sim = stages(true);
    const result = await tick(sim.build(0, 61_000), sim.clock);
    expect(result['consent-projection'].skipped_for_time).toBe(true);
    expect(sim.ran.map(([name]) => name)).toEqual([
      'settlement',
      'state-sweep',
      'consent-projection',
    ]);
  });

  it('starts no job a tick could not finish', async () => {
    const late = stages();
    await tick(late.build(AWS_ADMIN_TASK_BOUNDS_MS.consentProjectionStart - 1), late.clock);
    expect(late.ran.at(-1)).toEqual([
      'consent-projection',
      AWS_ADMIN_TASK_BOUNDS_MS.consentProjectionItems,
    ]);
    const tooLate = stages();
    const result = await tick(
      tooLate.build(AWS_ADMIN_TASK_BOUNDS_MS.consentProjectionStart),
      tooLate.clock
    );
    expect(tooLate.ran.map(([name]) => name)).not.toContain('consent-projection');
    expect(result['consent-projection'].skipped_for_time).toBe(true);
  });

  it('ends its last job and the bookkeeping after it within the tick, every statement at the cap', async () => {
    let now = START;
    const statement = (count = 1) => {
      now += count * AWS_ADMIN_TASK_STATEMENT_CAP_MS;
    };
    let jobs = 0;
    await tick(
      {
        'consent-projection': async ({ deadlineMs }) => {
          now = deadlineMs - 1;
          statement(AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS);
          jobs += 1;
          statement(2); // a state connection, the cursor
          return { units: 1, failed: 0, more: true };
        },
        settlement: async () => {
          // The unit record cleared, then the projection's position and unit record: just in time.
          now = START + AWS_ADMIN_TASK_BOUNDS_MS.consentProjectionStart - 1;
          statement(-3);
          return { units: 1, failed: 0, more: false };
        },
        position: async (stage) => {
          statement(POSITION_READS[stage] ?? 0);
          return '';
        },
      },
      () => now,
      chargedState(statement)
    );
    expect(jobs).toBe(1);
    expect(now - START).toBeLessThanOrEqual(AWS_ADMIN_TASK_BOUNDS_MS.tick);
    // A tick may start 45 s after the function did, which has 900 s.
    expect(45_000 + now - START).toBeLessThan(900_000);
  });

  const waiting = (state: { values: Map<string, string> }) =>
    (state.values.get(AWS_ADMIN_TASK_WAITING_KEY) ?? '').split(',').filter(Boolean);

  /**
   * Ticks over one state store in which every statement takes `statementMs`, those of the tick's
   * own bookkeeping included, and every stage has work that never runs out. Each stage counts the
   * statements before its first unit as the real one runs them where tenants are served.
   */
  function backlogged(
    statementMs: number,
    options: {
      /** Statements of one routing row. */
      publication?: number;
      /** Routing starts its last row 1 ms before its bound. */
      lastRowLate?: boolean;
      failingIntents?: boolean;
      /** Stages that are not there. */
      without?: readonly string[];
    } = {}
  ) {
    let now = START;
    let ran: string[] = [];
    const statement = (count = 1) => {
      now += count * statementMs;
    };
    const units = (deadlineMs: number, statements: number) => {
      let done = 0;
      while (now < deadlineMs) {
        statement(statements);
        done += 1;
      }
      return done;
    };
    const all: AwsAdminTaskStages = {
      async prune({ deadlineMs }) {
        ran.push('prune');
        statement(4); // the tenant cursor, the tenants, the row cursor, the rows
        const done = units(deadlineMs, 1);
        statement(2); // the row cursor and the tenant cursor
        return { units: done, failed: 0, more: true };
      },
      async recovery({ deadlineMs }) {
        ran.push('recovery');
        statement(2); // the cursor, the page
        return { units: units(deadlineMs, 51), failed: 0, more: true };
      },
      async 'credential-publication'({ deadlineMs }) {
        ran.push('credential-publication');
        statement(); // the page
        return { units: units(deadlineMs, 9), failed: 0, more: true };
      },
      async routing({ deadlineMs }) {
        ran.push('routing');
        statement(); // the check for waiting rows
        if (options.lastRowLate) now = Math.max(now, deadlineMs - 1);
        const done = units(deadlineMs, options.publication ?? 35);
        statement(); // the closing check
        return { units: done, failed: 0, more: true };
      },
      async settlement({ deadlineMs }) {
        ran.push('settlement');
        statement(); // the cursor
        const done = units(deadlineMs, 13);
        return options.failingIntents
          ? { units: 0, failed: done, more: true }
          : { units: done, failed: 0, more: true };
      },
      async 'consent-projection'({ deadlineMs, firstJobDeadlineMs = deadlineMs }) {
        ran.push('consent-projection');
        statement(7); // past its last tenant, from the first again
        let done = 0;
        while (now < (done === 0 ? firstJobDeadlineMs : deadlineMs)) {
          statement(AWS_ADMIN_TASK_CONSENT_JOB_STATEMENTS);
          done += 1;
        }
        statement(2); // a state connection, the cursor
        return { units: done, failed: 0, more: true };
      },
      async 'state-sweep'({ deadlineMs, clock, firstJobDeadlineMs }) {
        ran.push('state-sweep');
        const page = (kind: string, removed: number) => async () => {
          statement();
          swept.add(kind);
          return removed;
        };
        return sweepExpiredStateUntil({
          sweep: {
            expiredCodes: async () => {
              statement(13);
              now += Math.min(10_000, 10 * statementMs);
              return { attempted: 5, pending: 0, failed: 0, deletedCodes: 5, deletedAdmissions: 5 };
            },
            revokedTokens: page('revokedTokens', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
            sessionClients: page('sessionClients', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
            refreshFamilies: page('refreshFamilies', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
            transientState: page('transientState', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
            rateLimitCounters: page('rateLimitCounters', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
            replayRecords: page('replayRecords', AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT),
          },
          deadlineMs,
          firstRoundDeadlineMs: firstJobDeadlineMs,
          clock,
        });
      },
      async 'platform-maintenance'({ deadlineMs }) {
        ran.push('platform-maintenance');
        const keptFree = deadlineMs - now >= 20_000 ? 7_000 : 0;
        statement(); // where its rotation stands
        return { units: units(deadlineMs - keptFree, 1), failed: 0, more: true };
      },
      position: async (stage) => {
        statement(POSITION_READS[stage] ?? 0);
        return '';
      },
    };
    const swept = new Set<string>();
    const stages = Object.fromEntries(
      Object.entries(all).filter(([name]) => !options.without?.includes(name))
    ) as unknown as AwsAdminTaskStages;
    const state = chargedState(statement);
    return {
      values: state.values,
      swept,
      run: async () => {
        now = START;
        ran = [];
        const result = await tick(stages, () => now, state);
        return { ran, result, tookMs: now - START };
      },
    };
  }

  const NAMES = [
    'prune',
    'recovery',
    'credential-publication',
    'routing',
    'settlement',
    'consent-projection',
    'state-sweep',
    'platform-maintenance',
  ] as const;

  /** The most ticks in a row that each stage was without a turn, over `count` ticks. */
  async function longestWaits(ticks: ReturnType<typeof backlogged>, count: number) {
    const idle: Record<string, number> = {};
    const longest: Record<string, number> = {};
    let tookMs = 0;
    for (let index = 0; index < count; index += 1) {
      const run = await ticks.run();
      tookMs = Math.max(tookMs, run.tookMs);
      for (const name of NAMES) {
        const { units, failed } = run.result[name];
        idle[name] = units + failed > 0 ? 0 : (idle[name] ?? 0) + 1;
        longest[name] = Math.max(longest[name] ?? 0, idle[name] ?? 0);
      }
    }
    return { longest, tookMs };
  }

  // Every statement at the cap, intents that never run out, consent jobs, platform maintenance and
  // expired snapshots all waiting: maintenance's statements alone take prune's start past 60 s.
  it('keeps pruning while the projection and platform maintenance wait for the start of ticks', async () => {
    const ticks = backlogged(AWS_ADMIN_TASK_STATEMENT_CAP_MS, {
      without: ['credential-publication', 'state-sweep'],
    });
    const { longest, tookMs } = await longestWaits(ticks, 16);
    // Settlement has a turn in every tick; the other five share the first place.
    expect(longest.settlement).toBe(0);
    for (const name of [
      'prune',
      'recovery',
      'routing',
      'consent-projection',
      'platform-maintenance',
    ])
      expect(longest[name], name).toBeLessThanOrEqual(5);
    // The plan's end and the last bookkeeping: well before the function's timeout.
    expect(tookMs).toBeLessThanOrEqual(
      AWS_ADMIN_TASK_BOUNDS_MS.tick + 2 * AWS_ADMIN_TASK_STATEMENT_CAP_MS
    );
  });

  it.each([
    ['every statement at the cap', AWS_ADMIN_TASK_STATEMENT_CAP_MS, {}, 7],
    ['at the cap, intents that keep failing', 6_875, { failingIntents: true }, 7],
    // Each publication ends after settlement's start: it waits for the first place as well.
    [
      'at the cap, publications longer than planned',
      6_875,
      { publication: 57, lastRowLate: true },
      8,
    ],
    ['statements of a second', 1_000, {}, 4],
    ['fast statements', 10, {}, 4],
  ])('gives every stage a turn with a backlog in each: %s', async (_name, ms, options, most) => {
    const ticks = backlogged(ms, options);
    const { longest } = await longestWaits(ticks, 24);
    for (const name of NAMES) expect(longest[name], name).toBeLessThanOrEqual(most);
    expect(ticks.swept.size).toBe(6);
  });

  it.each([
    ['a publication of six index entries', 44 + 4 * 13],
    ['a removal of 64', 64 * 13],
  ])(
    'runs a job in the first place after ticks with %s, at the cap',
    async (_name, publication) => {
      const ticks = backlogged(AWS_ADMIN_TASK_STATEMENT_CAP_MS, { publication, lastRowLate: true });
      const before = await ticks.run();
      expect(before.result['consent-projection'].units).toBe(0);
      expect(waiting(ticks)).toContain('consent-projection');
      for (let index = 0; index < 8; index += 1) {
        const next = waiting(ticks)[0];
        const { ran, result } = await ticks.run();
        expect(ran[0]).toBe(next);
        if (next !== 'consent-projection') continue;
        expect(result['consent-projection'].units).toBe(1);
        expect(result.routing.units).toBeGreaterThan(0);
        return;
      }
      expect.unreachable();
    }
  );

  it('takes the first place once, whatever came of it, and nothing waits after a tick with time', async () => {
    for (const fail of [true, false]) {
      const state = memoryState();
      state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'consent-projection');
      const ran: string[] = [];
      await tick(
        {
          settlement: async () => {
            ran.push('settlement');
            return { units: 1, failed: 0, more: false };
          },
          'consent-projection': async () => {
            ran.push('consent-projection');
            if (fail) throw new Error('unavailable');
            return { units: 0, failed: 0, more: false };
          },
          position: async () => '',
        },
        () => START,
        state
      );
      expect(ran).toEqual(['consent-projection', 'settlement']);
      expect(waiting(state)).toEqual([]);
    }
  });

  it('goes on with what its first slice left where the tick has time', async () => {
    const sim = stages(true);
    const state = memoryState();
    state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'consent-projection');
    await tick(sim.build(1_000), sim.clock, state);
    expect(sim.ran.map(([name]) => name)).toEqual([
      'consent-projection',
      'settlement',
      'state-sweep',
      'consent-projection',
    ]);
    expect(sim.ran[0]?.[1]).toBe(AWS_ADMIN_TASK_FIRST_PLACE_MS['consent-projection'].slice);
  });

  it('ignores a name it does not know among the waiting stages', async () => {
    const sim = stages();
    const state = memoryState();
    state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'other,prune,consent-projection');
    await tick(sim.build(1_000), sim.clock, state);
    expect(sim.ran[0]?.[0]).toBe('consent-projection');
  });

  it('gives every stage the first place in turn when each tick is cut inside the same stage', async () => {
    const state = memoryState();
    const names = ['prune', 'recovery', 'routing', 'settlement', 'consent-projection'] as const;
    const firsts: Array<string | undefined> = [];
    for (let index = 0; index < 6; index += 1) {
      const ran: string[] = [];
      // The function's timeout inside recovery: this tick's promise never settles.
      await new Promise<void>((cut) => {
        const turn = (name: string) => async () => {
          ran.push(name);
          if (name === 'recovery') {
            cut();
            return new Promise<never>(() => undefined);
          }
          return { units: 1, failed: 0, more: false };
        };
        void tick(
          {
            ...Object.fromEntries(names.map((name) => [name, turn(name)])),
            position: async () => '',
          },
          () => START,
          state
        );
      });
      firsts.push(ran[0]);
    }
    // The first tick has no stage waiting; then each has the first place once.
    expect(firsts[0]).toBe('prune');
    expect([...firsts.slice(1)].sort()).toEqual([...names].sort());
  });

  it.each([
    ['tenants', { BASE_DOMAIN: 'id.example.test', DB: {} }, POSITION_READS],
    ['a single tenant', {}, SINGLE_TENANT_POSITION_READS],
  ])('has the position reads of the simulated stages, with %s', async (_name, env, reads) => {
    const state = memoryState();
    state.values.set(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY, 'tenant-a');
    const built = createAwsAdminTaskStages({
      env: {
        ...env,
        ACCOUNT_STORES: { activeSources: async () => [{ bindingRef: 'PII', store: {} }] },
      } as unknown as Env,
      tenantId: 'default',
      state,
      log: log(),
    });
    for (const name of NAMES) {
      state.get.mockClear();
      await built.position(name);
      expect(state.get.mock.calls.length, name).toBe(reads[name] ?? 0);
    }
  });

  it.each([
    ['a runtime that serves tenants', { BASE_DOMAIN: 'id.example.test' }, 'function'],
    ['one that serves a single tenant', {}, 'undefined'],
  ])('is there for %s', (_name, env, type) => {
    const built = createAwsAdminTaskStages({
      env: env as unknown as Env,
      tenantId: 'default',
      state: memoryState(),
      log: log(),
    });
    expect(typeof built['consent-projection']).toBe(type);
  });
});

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
  it('runs prune, recovery, routing and settlement in that order with absolute deadlines from its start', async () => {
    const sim = simulation({
      statementMs: 10,
      pruneRows: 3,
      recoveryItems: 1,
      routingRows: 2,
      settlementIntents: 2,
    });
    const result = await tick(sim.stages, sim.clock, sim.state);
    expect(sim.calls.map((call) => [call.stage, call.deadlineMs])).toEqual([
      ['prune', AWS_ADMIN_TASK_BOUNDS_MS.pruneRows],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems],
      ['credential-publication', AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      // The routing call found work: called again (the published rows' lifecycle events) until a
      // call finds none left.
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['settlement', AWS_ADMIN_TASK_BOUNDS_MS.settlementItems],
    ]);
    expect(sim.done).toEqual({
      prune: 3,
      recovery: 1,
      'credential-publication': 0,
      routing: 2,
      settlement: 2,
      'state-sweep': 0,
    });
    // No state sweep was handed to the tick: the stage is not run.
    expect(result['state-sweep']).toEqual({ units: 0, failed: 0, skipped_for_time: false });
    expect(result).toMatchObject({
      prune: { units: 3, skipped_for_time: false },
      recovery: { units: 1, skipped_for_time: false },
      routing: { skipped_for_time: false },
      settlement: { units: 2, skipped_for_time: false },
      unfinished_repeats: 0,
    });
  });

  it.each([
    ['every statement at the 6.875 s bound', 6_875],
    ['every statement at 6.5 s', 6_500],
  ])(
    'with a backlog in every stage and %s, each stage completes a unit or waits, and the tick ends by its plan',
    async (_name, statementMs) => {
      // Test (d)/(g): 1,000 expired snapshots, 50 deletions, 500 publication rows, and 200
      // lifecycle intents without an outcome.
      const sim = simulation({
        statementMs,
        pruneRows: 1_000,
        recoveryItems: 50,
        routingRows: 500,
        settlementIntents: 200,
      });
      const result = await tick(sim.stages, sim.clock, sim.state);
      expect(sim.done.prune).toBeGreaterThanOrEqual(1);
      expect(sim.done.recovery).toBeGreaterThanOrEqual(1);
      expect(sim.done.settlement).toBeGreaterThanOrEqual(1);
      // Recovery's last item may end just before routing's start: routing then waits.
      const waits = sim.state.values.get(AWS_ADMIN_TASK_WAITING_KEY)?.split(',') ?? [];
      expect(waits.includes('routing')).toBe(sim.done.routing === 0);
      // The clearing of the unit record and the saving of the waiting stages come after the plan.
      expect(sim.now()).toBeLessThanOrEqual(AWS_ADMIN_TASK_BOUNDS_MS.tick + 2 * statementMs);
      // Every stage was cut short with work left.
      expect(result.prune.skipped_for_time).toBe(true);
      expect(result.recovery.skipped_for_time).toBe(true);
      expect(result.routing.skipped_for_time).toBe(true);
      expect(result.settlement.skipped_for_time).toBe(true);
      // Each stage started its first call before its bound.
      const first = (stage: string) => sim.calls.find((call) => call.stage === stage);
      expect(first('prune')?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.pruneRows);
      expect(first('recovery')?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems);
      expect(first('routing')?.startedAt ?? 0).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.routingStart);
      expect(first('settlement')?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.settlementStart);
    }
  );

  it('gives leftover time to routing, then (after settlement) recovery, then prune', async () => {
    // Fast statements: every stage's first call ends early, with work left only in prune (one page
    // of 100 rows per call).
    const sim = simulation({ statementMs: 1, pruneRows: 250, recoveryItems: 0, routingRows: 0 });
    await tick(sim.stages, sim.clock, sim.state);
    expect(sim.calls.map((call) => call.stage)).toEqual([
      'prune',
      'recovery',
      'credential-publication',
      'routing',
      // Leftover: routing again (its call found one lifecycle event), settlement's first chance,
      // no recovery left, then prune takes pages until its pass ends.
      'routing',
      'settlement',
      'prune',
      'prune',
    ]);
    expect(sim.calls.slice(6).map((call) => call.deadlineMs)).toEqual([
      AWS_ADMIN_TASK_BOUNDS_MS.leftoverPruneRows,
      AWS_ADMIN_TASK_BOUNDS_MS.leftoverPruneRows,
    ]);
    expect(sim.done.prune).toBe(250);
  });

  it('gives recovery the time routing and settlement left, up to 489 s', async () => {
    const sim = simulation({ statementMs: 1_000, pruneRows: 0, recoveryItems: 50, routingRows: 0 });
    const result = await tick(sim.stages, sim.clock, sim.state);
    expect(sim.calls.map((call) => [call.stage, call.deadlineMs])).toEqual([
      ['prune', AWS_ADMIN_TASK_BOUNDS_MS.pruneRows],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.recoveryItems],
      ['credential-publication', AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['routing', AWS_ADMIN_TASK_BOUNDS_MS.routingRows],
      ['settlement', AWS_ADMIN_TASK_BOUNDS_MS.settlementItems],
      ['recovery', AWS_ADMIN_TASK_BOUNDS_MS.leftoverRecoveryItems],
    ]);
    // The first call's items (≈ 51 s each) started before 116 s; the leftover call added more,
    // each started before 489 s.
    expect(sim.done.recovery).toBeGreaterThan(Math.ceil(116 / 51));
    expect(sim.now()).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.leftoverRecoveryItems + 51 * S);
    expect(result.recovery.skipped_for_time).toBe(true);
  });

  it('readies prepared passkey routes before routing, which publishes them in the same tick', async () => {
    const sim = simulation({
      statementMs: 10,
      pruneRows: 0,
      recoveryItems: 0,
      routingRows: 0,
      credentialRows: 3,
    });
    const result = await tick(sim.stages, sim.clock, sim.state);
    expect(sim.done['credential-publication']).toBe(3);
    expect(sim.done.routing).toBe(3);
    const stages = sim.calls.map((call) => call.stage);
    expect(stages.indexOf('credential-publication')).toBeLessThan(stages.indexOf('routing'));
    expect(result['credential-publication']).toMatchObject({ units: 3, skipped_for_time: false });
  });

  it("keeps routing's first chance: credential publication never starts a row it cannot end before 467 s", async () => {
    for (const statementMs of [6_875, 6_500]) {
      const sim = simulation({
        statementMs,
        pruneRows: 0,
        recoveryItems: 5,
        routingRows: 500,
        credentialRows: 500,
      });
      await tick(sim.stages, sim.clock, sim.state);
      const routing = sim.calls.find((call) => call.stage === 'routing');
      expect(routing?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.routingStart);
      const credential = sim.calls.find((call) => call.stage === 'credential-publication');
      if (credential) {
        expect(credential.startedAt).toBeLessThan(
          AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationStart
        );
      }
    }
    // The bounds leave one row (62 s) and the unit record's clearing (7 s) before routing starts,
    // and the stage's bookkeeping and page read (21 s) before its first row.
    expect(AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationRows + 62 * S + 7 * S).toBeLessThanOrEqual(
      AWS_ADMIN_TASK_BOUNDS_MS.routingStart
    );
    expect(AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationStart + 21 * S).toBeLessThanOrEqual(
      AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationRows
    );
  });

  it('does not start credential publication at or after 377 s, and marks it skipped for time', async () => {
    let now = START;
    const credential = vi.fn();
    const stages: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: async () => {
        now = START + AWS_ADMIN_TASK_BOUNDS_MS.credentialPublicationStart;
        return { units: 1, failed: 0, more: false };
      },
      'credential-publication': credential,
      routing: async () => ({ units: 0, failed: 0, more: false }),
      settlement: async () => ({ units: 0, failed: 0, more: false }),
      position: async () => '',
    };
    const result = await tick(stages, () => now);
    expect(credential).not.toHaveBeenCalled();
    expect(result['credential-publication'].skipped_for_time).toBe(true);
    expect(result.routing.skipped_for_time).toBe(false);
  });

  it('does not start routing at or after 467 s, and marks it skipped for time', async () => {
    let now = START;
    const routing = vi.fn();
    const stages: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: async () => {
        now = START + AWS_ADMIN_TASK_BOUNDS_MS.routingStart;
        return { units: 1, failed: 0, more: false };
      },
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing,
      settlement: async () => ({ units: 0, failed: 0, more: false }),
      position: async () => '',
    };
    const result = await tick(stages, () => now);
    expect(routing).not.toHaveBeenCalled();
    expect(result.routing.skipped_for_time).toBe(true);
  });

  it('does not start settlement at or after 736 s, and marks it skipped for time', async () => {
    let now = START;
    const settlement = vi.fn();
    const stages: AwsAdminTaskStages = {
      prune: async () => ({ units: 0, failed: 0, more: false }),
      recovery: async () => ({ units: 0, failed: 0, more: false }),
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing: async () => {
        now = START + AWS_ADMIN_TASK_BOUNDS_MS.settlementStart;
        return { units: 1, failed: 0, more: false };
      },
      settlement,
      position: async () => '',
    };
    const result = await tick(stages, () => now);
    expect(settlement).not.toHaveBeenCalled();
    expect(result.settlement.skipped_for_time).toBe(true);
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
      'credential-publication': async () => {
        order.push('credential-publication');
        throw new Error('passkey_route_recovery_options_invalid');
      },
      routing: async () => {
        order.push('routing');
        throw new Error('directory_routing_unavailable');
      },
      settlement: async () => {
        order.push('settlement');
        return { units: 1, failed: 0, more: false };
      },
      position: async () => '',
    };
    const state = memoryState();
    const result = await tick(stages, () => START, state);
    expect(order).toEqual(['prune', 'recovery', 'credential-publication', 'routing', 'settlement']);
    expect(result['credential-publication'].error).toBe('passkey_route_recovery_options_invalid');
    expect(result.routing.error).toBe('directory_routing_unavailable');
    expect(result.settlement).toMatchObject({ units: 1 });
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
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing: async () => ({ units: 0, failed: 0, more: false }),
      settlement: async () => ({ units: 0, failed: 0, more: false }),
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
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing: async () => ({ units: 0, failed: 0, more: false }),
      settlement: async () => ({ units: 0, failed: 0, more: false }),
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
      'credential-publication': ok('credential-publication'),
      routing: ok('routing'),
      settlement: ok('settlement'),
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
    expect(order).toEqual(['recovery', 'credential-publication', 'settlement']);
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
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing: () => new Promise<never>(() => undefined),
      settlement: async () => ({ units: 0, failed: 0, more: false }),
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
      recovery: async () => {
        order.push('recovery');
        return { units: 0, failed: 0, more: false };
      },
      'credential-publication': async () => ({ units: 0, failed: 0, more: false }),
      routing: async () => ({ units: 0, failed: 0, more: false }),
      settlement: async () => ({ units: 0, failed: 0, more: false }),
      position: async () => {
        now += 6_500; // a slow position read
        return '';
      },
    };
    const state = memoryState();
    await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: log(),
      startedAtMs: START,
      nowMs: () => now,
      stages,
    });
    // Not at its usual place; in the time left at the end of the tick instead.
    expect(order).toEqual(['recovery', 'prune']);
    expect(state.values.get(AWS_ADMIN_TASK_UNIT_KEY)).toBe('');
  });
});

describe('the record a tick leaves in the log', () => {
  const NAMES = [
    'prune',
    'recovery',
    'credential-publication',
    'routing',
    'settlement',
    'consent-projection',
    'state-sweep',
    'platform-maintenance',
  ] as const;
  const worked = { units: 1, failed: 0, skipped_for_time: false };

  function everyStage(): AwsAdminTaskStages {
    const call = async () => ({ units: 1, failed: 0, more: false });
    return {
      ...(Object.fromEntries(NAMES.map((name) => [name, call])) as Omit<
        AwsAdminTaskStages,
        'position'
      >),
      position: async () => '',
    };
  }

  async function record(
    stages: AwsAdminTaskStages,
    clock: () => number = () => START,
    state = memoryState()
  ) {
    const logger = log();
    await runAwsAdminTaskTick({
      env: {} as Env,
      tenantId: 'default',
      state,
      log: logger,
      startedAtMs: START,
      nowMs: clock,
      stages,
    });
    const call = logger.info.mock.calls.find(([name]) => name === 'admin_task_tick_completed');
    return call?.[1] as Record<string, unknown>;
  }

  it('reports every stage, the one that took the first place and that none waits', async () => {
    const state = memoryState();
    state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'state-sweep');
    expect(await record(everyStage(), () => START, state)).toEqual({
      ...Object.fromEntries(NAMES.map((name) => [name, worked])),
      unfinished_repeats: 0,
      absent_stages: [],
      first_stage: 'state-sweep',
      waiting_stages: [],
      waiting_stages_saved: true,
    });
  });

  it('says so when the list left waiting could not be saved', async () => {
    const state = memoryState();
    state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'state-sweep');
    const put = state.put;
    let writes = 0;
    // The save at the start of the tick goes through; the one at its end does not.
    state.put = (async (key: string, value: string) => {
      writes += 1;
      if (key === AWS_ADMIN_TASK_WAITING_KEY && writes > 1) throw new Error('unavailable');
      return put(key, value);
    }) as typeof state.put;
    const written = await record(everyStage(), () => START, state);
    expect(written.waiting_stages).toEqual([]);
    expect(written.waiting_stages_saved).toBe(false);
    // What the next tick reads is the list saved at the start, not the one reported.
    expect(state.values.get(AWS_ADMIN_TASK_WAITING_KEY)).not.toBe('');
  });

  it('marks a stage skipped for time and lists it as waiting', async () => {
    let now = START;
    const stages = everyStage();
    stages.routing = async () => {
      now = START + AWS_ADMIN_TASK_BOUNDS_MS.settlementStart;
      return { units: 1, failed: 0, more: false };
    };
    const written = await record(stages, () => now);
    expect(written.settlement).toEqual({ units: 0, failed: 0, skipped_for_time: true });
    expect(written.first_stage).toBeNull();
    expect(written.waiting_stages).toEqual(['settlement', 'state-sweep', 'consent-projection']);
    expect(written.absent_stages).toEqual([]);
  });

  it('tells a stage the tick does not have from one with nothing to do', async () => {
    const stages = everyStage();
    delete stages['consent-projection'];
    stages.settlement = async () => ({ units: 0, failed: 0, more: false });
    const written = await record(stages);
    const idle = { units: 0, failed: 0, skipped_for_time: false };
    expect(written['consent-projection']).toEqual(idle);
    expect(written.settlement).toEqual(idle);
    expect(written.absent_stages).toEqual(['consent-projection']);
    expect(written.waiting_stages).toEqual([]);
  });
});

describe('the settlement stage loop', () => {
  const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const intent = (user: string, n: number) => `account-lifecycle-intent:${user}:${UUID(n)}`;
  /** Intents without an outcome (created long ago), listed as the Admin store lists them. */
  function store(ids: string[]) {
    const sorted = [...ids].sort();
    const result = {
      commit: vi.fn(),
      exists: vi.fn(async () => false),
      pendingIntents: vi.fn(async (input: { after?: string; limit: number }) => {
        return sorted
          .filter((id) => id > (input.after ?? ''))
          .slice(0, input.limit)
          .map((id) => ({ id, tenant_id: 'default' }));
      }),
    };
    return result satisfies AccountLifecycleAuditStore;
  }

  it('takes one intent per unit, saves the cursor after each, and clears it at the end', async () => {
    const ids = [intent('user-a', 1), intent('user-b', 2), intent('user-c', 3)];
    const audit = store(ids);
    const state = memoryState();
    const cursors: string[] = [];
    state.put.mockImplementation(async (key: string, value: string) => {
      if (key === AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY) cursors.push(value);
      state.values.set(key, value);
    });
    const resolveCore = vi.fn(async (_tenant: string, user: string) => {
      // One account no store holds (passed over), one whose Core fails (counted as failed).
      if (user === 'user-b') throw new Error('rbac_account_store_ambiguous');
      return null;
    });
    const run = await settleAccountLifecycleIntentsUntil({
      store: audit,
      resolveCore,
      state,
      deadlineMs: START + 60 * S,
      clock: () => START,
    });
    expect(run).toEqual({ units: 3, failed: 1, more: false });
    // One page of one intent per unit, plus the empty page that ends the pass.
    expect(audit.pendingIntents).toHaveBeenCalledTimes(4);
    expect(audit.pendingIntents.mock.calls.map(([input]) => input.limit)).toEqual([1, 1, 1, 1]);
    expect(resolveCore.mock.calls.map(([, user]) => user)).toEqual(['user-a', 'user-b', 'user-c']);
    expect(cursors).toEqual([...ids, '']);
  });

  it('checks its deadline before each unit and resumes from the saved cursor', async () => {
    const ids = [intent('user-a', 1), intent('user-b', 2), intent('user-c', 3)];
    const audit = store(ids);
    const state = memoryState();
    let now = START;
    const resolveCore = vi.fn(async () => {
      now += 30 * S; // a slow unit
      return null;
    });
    const first = await settleAccountLifecycleIntentsUntil({
      store: audit,
      resolveCore,
      state,
      deadlineMs: START + 40 * S,
      clock: () => now,
    });
    // The first unit started before the deadline, the second too (at 30 s), the third not.
    expect(first).toEqual({ units: 2, failed: 0, more: true });
    expect(state.values.get(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY)).toBe(ids[1]);
    const second = await settleAccountLifecycleIntentsUntil({
      store: audit,
      resolveCore,
      state,
      deadlineMs: now + 60 * S,
      clock: () => now,
    });
    expect(second).toEqual({ units: 1, failed: 0, more: false });
    expect(resolveCore).toHaveBeenCalledTimes(3);
    expect(state.values.get(AWS_ADMIN_TASK_SETTLEMENT_CURSOR_KEY)).toBe('');
  });

  it('does nothing past its deadline and leaves an empty pass without a cursor write', async () => {
    const state = memoryState();
    const late = await settleAccountLifecycleIntentsUntil({
      store: store([intent('user-a', 1)]),
      resolveCore: vi.fn(),
      state,
      deadlineMs: START,
      clock: () => START,
    });
    expect(late).toEqual({ units: 0, failed: 0, more: true });
    const empty = await settleAccountLifecycleIntentsUntil({
      store: store([]),
      resolveCore: vi.fn(),
      state,
      deadlineMs: START + S,
      clock: () => START,
    });
    expect(empty).toEqual({ units: 0, failed: 0, more: false });
    expect(state.put).not.toHaveBeenCalled();
  });
});

/** The sweep's kinds that remove rows, by the name the simulation records their calls under. */
type RowKind = 'tokens' | 'sessions' | 'families' | 'transient' | 'counters' | 'replays';
/** One round of pages when no kind has more: every kind asked once, in the sweep's order. */
const ONE_ROUND = ['codes', 'tokens', 'sessions', 'families', 'transient', 'counters', 'replays'];

/** A state database with expired rows of each kind; each call costs `ms`. */
function stateSweep(
  input: {
    codes: number;
    tokens: number;
    sessions: number;
    /** Codes whose revocations stay pending however often they are tried. */
    stuck?: number;
    ms: number;
    clock: { now: number };
  } & Partial<Record<Exclude<RowKind, 'tokens' | 'sessions'>, number>>
) {
  const left = {
    families: 0,
    transient: 0,
    counters: 0,
    replays: 0,
    ...input,
    stuck: input.stuck ?? 0,
  };
  const calls: string[] = [];
  const rowKind = (name: RowKind) =>
    vi.fn(async (limit: number) => {
      calls.push(name);
      expect(limit).toBe(AWS_ADMIN_TASK_STATE_SWEEP_ROW_LIMIT);
      input.clock.now += input.ms;
      const removed = Math.min(limit, left[name]);
      left[name] -= removed;
      return removed;
    });
  const sweep: AwsAdminTaskStateSweep = {
    expiredCodes: vi.fn(async ({ limit, budgetMs }: { limit: number; budgetMs: number }) => {
      calls.push('codes');
      expect(limit).toBe(AWS_ADMIN_TASK_STATE_SWEEP_CODE_LIMIT);
      expect(budgetMs).toBeGreaterThanOrEqual(0);
      expect(budgetMs).toBeLessThanOrEqual(10_000);
      input.clock.now += input.ms;
      const attempted = Math.min(limit, left.stuck);
      const deletedCodes = Math.min(limit, left.codes);
      left.codes -= deletedCodes;
      return { attempted, pending: attempted, failed: 0, deletedCodes, deletedAdmissions: 0 };
    }),
    revokedTokens: rowKind('tokens'),
    sessionClients: rowKind('sessions'),
    refreshFamilies: rowKind('families'),
    transientState: rowKind('transient'),
    rateLimitCounters: rowKind('counters'),
    replayRecords: rowKind('replays'),
  };
  return { sweep, calls, left };
}

describe('the state sweep', () => {
  it('takes pages of each kind until every kind comes back short', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 12, tokens: 1_200, sessions: 3, ms: 1, clock });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.left).toMatchObject({ codes: 0, tokens: 0, sessions: 0 });
    expect(run).toEqual({ units: 12 + 1_200 + 3, failed: 0, more: false });
    // Codes: 5, 5, 2; tokens: 500, 500, 200; the others short at once, not asked again.
    expect(sim.calls).toEqual([...ONE_ROUND, 'codes', 'tokens', 'codes', 'tokens']);
  });

  it('does not loop on codes whose revocations stay pending; counts them as failed', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 0, tokens: 0, sessions: 0, stuck: 5, ms: 1, clock });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.calls).toEqual(ONE_ROUND);
    expect(run).toEqual({ units: 5, failed: 5, more: false });
  });

  it('counts the codes a page passed over as failed and does not loop on them', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 0, tokens: 0, sessions: 0, ms: 1, clock });
    vi.mocked(sim.sweep.expiredCodes).mockImplementation(async () => {
      sim.calls.push('codes');
      return { attempted: 5, pending: 0, failed: 5, deletedCodes: 0, deletedAdmissions: 0 };
    });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.calls).toEqual(ONE_ROUND);
    expect(run).toEqual({ units: 5, failed: 5, more: false });
  });

  it('runs the other kinds when the code page throws, and names the failure', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 0, tokens: 700, sessions: 3, ms: 1, clock });
    vi.mocked(sim.sweep.expiredCodes).mockImplementation(async () => {
      sim.calls.push('codes');
      throw new Error('temporarily_unavailable: authorization_code_store_unavailable');
    });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    // The failing kind is not asked again in this call; the others finish.
    expect(sim.calls).toEqual([...ONE_ROUND, 'tokens']);
    expect(sim.left).toMatchObject({ tokens: 0, sessions: 0 });
    expect(run).toEqual({
      units: 700 + 3,
      failed: 1,
      more: false,
      error: 'authorization_code_sweep_failed',
    });
  });

  it('keeps each kind independent of a failing revoked-token or session-client page', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 7, tokens: 0, sessions: 0, ms: 1, clock });
    vi.mocked(sim.sweep.revokedTokens).mockRejectedValue(new Error('store down'));
    vi.mocked(sim.sweep.sessionClients).mockRejectedValue(new Error('store down'));
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.left.codes).toBe(0);
    expect(sim.sweep.revokedTokens).toHaveBeenCalledTimes(1);
    expect(sim.sweep.sessionClients).toHaveBeenCalledTimes(1);
    expect(run).toEqual({
      units: 7,
      failed: 2,
      more: false,
      error: 'revoked_token_sweep_failed',
    });
  });

  it('checks its deadline before each page and never starts one after it', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 1_000, tokens: 0, sessions: 0, ms: 10, clock });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 75,
      clock: () => clock.now,
    });
    // One page of each kind at 0..60, codes again at 70; none at 80.
    expect(sim.calls).toEqual([...ONE_ROUND, 'codes']);
    expect(run.more).toBe(true);
  });

  it('drains the refresh families, transient state, rate limit counters and one-time token records', async () => {
    const clock = { now: 0 };
    const sim = stateSweep({
      codes: 0,
      tokens: 0,
      sessions: 0,
      families: 600,
      transient: 1_001,
      counters: 2,
      replays: 500,
      ms: 1,
      clock,
    });
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.left).toMatchObject({ families: 0, transient: 0, counters: 0, replays: 0 });
    expect(run).toEqual({ units: 600 + 1_001 + 2 + 500, failed: 0, more: false });
    // A full page asks again (replays: 500, then an empty page); a short one ends its kind.
    expect(sim.calls).toEqual([...ONE_ROUND, 'families', 'transient', 'replays', 'transient']);
  });

  it.each([
    ['refreshFamilies', 'refresh_family_sweep_failed'],
    ['transientState', 'transient_state_sweep_failed'],
    ['rateLimitCounters', 'rate_limit_sweep_failed'],
    ['replayRecords', 'replay_record_sweep_failed'],
  ] as const)('names a failing %s page and runs the other kinds on', async (kind, code) => {
    const clock = { now: 0 };
    const sim = stateSweep({ codes: 7, tokens: 501, sessions: 0, ms: 1, clock });
    vi.mocked(sim.sweep[kind]).mockRejectedValue(new Error('store down'));
    const run = await sweepExpiredStateUntil({
      sweep: sim.sweep,
      deadlineMs: 1_000,
      clock: () => clock.now,
    });
    expect(sim.left).toMatchObject({ codes: 0, tokens: 0 });
    expect(sim.sweep[kind]).toHaveBeenCalledTimes(1);
    expect(run).toEqual({ units: 7 + 501, failed: 1, more: false, error: code });
  });

  it('runs in leftover time, after leftover recovery and before leftover prune, within its bounds', async () => {
    const sim = simulation({ statementMs: 1, pruneRows: 250, recoveryItems: 0, routingRows: 0 });
    const clock = { now: 0 };
    const state = stateSweep({ codes: 7, tokens: 2, sessions: 1, ms: 1, clock });
    const calls: Array<{ startedAt: number; deadlineMs: number }> = [];
    const stages: AwsAdminTaskStages = {
      ...sim.stages,
      async 'state-sweep'({ deadlineMs, clock: tickClock }) {
        calls.push({ startedAt: tickClock() - START, deadlineMs: deadlineMs - START });
        sim.calls.push({
          stage: 'state-sweep',
          startedAt: tickClock() - START,
          deadlineMs: deadlineMs - START,
        });
        return sweepExpiredStateUntil({ sweep: state.sweep, deadlineMs, clock: tickClock });
      },
    };
    const result = await tick(stages, sim.clock, sim.state);
    expect(sim.calls.map((call) => call.stage)).toEqual([
      'prune',
      'recovery',
      'credential-publication',
      'routing',
      'routing',
      'settlement',
      'state-sweep',
      'prune',
      'prune',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.deadlineMs).toBe(AWS_ADMIN_TASK_BOUNDS_MS.stateSweepPages);
    expect(calls[0]?.startedAt).toBeLessThan(AWS_ADMIN_TASK_BOUNDS_MS.stateSweepStart);
    expect(state.left).toMatchObject({ codes: 0, tokens: 0, sessions: 0 });
    expect(result['state-sweep']).toEqual({ units: 10, failed: 0, skipped_for_time: false });
  });

  it('is skipped for time when leftover time ran out, and a failing sweep is that stage’s error only', async () => {
    // Settlement takes the time up to its last item's end.
    const late = simulation({
      statementMs: 6_875,
      pruneRows: 0,
      recoveryItems: 50,
      routingRows: 0,
      settlementIntents: 200,
    });
    const sweep = vi.fn();
    const lateResult = await tick({ ...late.stages, 'state-sweep': sweep }, late.clock, late.state);
    expect(sweep).not.toHaveBeenCalled();
    expect(lateResult['state-sweep'].skipped_for_time).toBe(true);

    const sim = simulation({ statementMs: 1, pruneRows: 0, recoveryItems: 0, routingRows: 0 });
    const result = await tick(
      {
        ...sim.stages,
        'state-sweep': async () => {
          throw new Error('aws_state_sweep_unavailable');
        },
      },
      sim.clock,
      sim.state
    );
    expect(result['state-sweep'].error).toBe('aws_state_sweep_unavailable');
    expect(result.settlement.error).toBeUndefined();
  });

  it('reports a part of the sweep that failed while keeping the units the rest did', async () => {
    const sim = simulation({ statementMs: 1, pruneRows: 0, recoveryItems: 0, routingRows: 0 });
    const result = await tick(
      {
        ...sim.stages,
        'state-sweep': async () => ({
          units: 4,
          failed: 1,
          more: false,
          error: 'authorization_code_sweep_failed',
        }),
      },
      sim.clock,
      sim.state
    );
    expect(result['state-sweep']).toEqual({
      units: 4,
      failed: 1,
      skipped_for_time: false,
      error: 'authorization_code_sweep_failed',
    });
    expect(result.settlement.error).toBeUndefined();
  });
});

describe('multi-tenant prune resilience', () => {
  it('continues past a failing tenant so subsequent tenants are pruned without head-of-line blocking', async () => {
    const visitedTenants: string[] = [];
    const baseAdapter = {
      getType: () => 'postgres' as const,
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      close: vi.fn(),
    };
    const coreAdapter = {
      ...baseAdapter,
      query: vi.fn(async () => [{ id: 'alpha' }, { id: 'bravo' }, { id: 'charlie' }]),
    };
    const piiAdapterFor = (tenantId: string) => ({
      ...baseAdapter,
      query: vi.fn(async () => {
        visitedTenants.push(tenantId);
        if (tenantId === 'alpha') {
          throw new Error('pii_tenant_alpha_corrupt_snapshot');
        }
        return [];
      }),
    });
    const env = {
      BASE_DOMAIN: 'id.example.test',
      DB: coreAdapter,
      ACCOUNT_STORES: {
        byBindingRef: vi.fn(),
        activeSources: vi.fn(async (tenantId: string) => [
          {
            dataRole: 'tenant_pii' as const,
            residencyPartition: 'default',
            shardId: 'pii-0',
            bindingRef: 'DB_PII',
            routeGeneration: 1,
            store: piiAdapterFor(tenantId),
          },
        ]),
        boundCoreSources: vi.fn(async () => []),
        lookupForBucket: vi.fn(),
      },
    } as unknown as Env;
    const state = memoryState();
    const logger = log();
    const stages = createAwsAdminTaskStages({
      env,
      tenantId: 'default',
      state,
      log: logger,
    });
    const run = await stages.prune({
      deadlineMs: START + 30 * S,
      clock: () => START,
    });
    expect(visitedTenants).toEqual(['alpha', 'bravo', 'charlie']);
    expect(run).toEqual({ units: 0, failed: 1, more: true });
    expect(state.values.get(AWS_ADMIN_TASK_PRUNE_TENANT_CURSOR_KEY)).toBeUndefined();
  });
});

describe('recovery stage abandoned registration clean-up', () => {
  it('clears registration_pending marks for already-proven accounts on AWS ACCOUNT_STORES using the task state cursor store', async () => {
    const clearedUsers: string[] = [];
    const baseAdapter = {
      getType: () => 'postgres' as const,
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      close: vi.fn(),
    };
    const indexes = await createLookupBlindIndexes('account_id', 'account:user-proven-1', [
      { generation: 1, secret: new Uint8Array(32).fill(7) },
    ]);
    const publicationPayloadJson = JSON.stringify({
      operationId: 'op-proven-1',
      tenantId: 'alpha',
      accountId: 'account:user-proven-1',
      idempotencyKey: 'idem-proven-1',
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'global-default',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'platform-core-default',
            bindingRef: 'PLATFORM_TDB_DEFAULT',
            requiredBindingRouteGeneration: 1,
          },
          {
            dataRole: 'tenant_pii',
            residencyPartition: 'default',
            shardId: 'platform-pii-default',
            bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
            requiredBindingRouteGeneration: 1,
          },
        ],
      },
      indexes,
    });
    const coreAdapter = {
      ...baseAdapter,
      query: vi.fn(async (sql: string) => {
        // 1. Account deletion recovery prepared-removal scan: none
        if (sql.includes('FROM core_event_outbox')) return [];
        // 2. Active tenants in multi-tenant mode
        if (sql.includes('SELECT id FROM tenants')) return [{ id: 'alpha' }];
        // 3. Expired registration_pending rows
        if (sql.includes('registration_pending_created_at <> 0')) {
          return [
            {
              user_id: 'user-proven-1',
              flow: 'passkey',
              created_at: 1_000,
              expires_at: 2_000,
            },
          ];
        }
        return [];
      }),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT COUNT(*) AS n FROM identity_accounts')) return { n: 0 };
        if (sql.includes('JOIN core_event_outbox outbox')) {
          return {
            id: 'account:user-proven-1',
            user_id: 'user-proven-1',
            tenant_id: 'alpha',
            account_type: 'user',
            lifecycle_state: 'active',
            display_label: null,
            created_at: 1_000,
            account_route_generation: 1,
            directory_publication_state: 'active',
            payload_json: publicationPayloadJson,
          };
        }
        if (sql.includes('FROM identity_accounts WHERE tenant_id = ? AND user_id = ?')) {
          return {
            id: 'account:user-proven-1',
            registration_state: 'registered',
            lifecycle_state: 'active',
            directory_publication_state: 'active',
            // Already signed in -> proven() returns true and drops the pending mark!
            last_login_at: 1_800_000_000_000,
            metadata_json: null,
            account_route_generation: 1,
            updated_at: 1_800_000_000_000,
          };
        }
        // unpublishedCreation check on core_event_outbox -> published
        if (sql.includes("event_type = 'account_created'")) return null;
        return null;
      }),
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SET registration_pending_flow = NULL')) {
          if (typeof params?.[1] === 'string') clearedUsers.push(params[1]);
          return { rowsAffected: 1, success: true };
        }
        return { rowsAffected: 0, success: true };
      }),
    };
    const piiAdapter = {
      ...baseAdapter,
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => ({ owner_id: 'user-proven-1' })),
      execute: vi.fn(async () => ({ rowsAffected: 0, success: true })),
    };
    const lookupKey = 'A'.repeat(43);
    const env = {
      BASE_DOMAIN: 'id.example.test',
      DB: coreAdapter,
      SETTINGS: { get: vi.fn(async () => null) },
      CONTROL: {
        listAccountDirectorySourceShards: vi.fn(
          async ({ afterShardId }: { afterShardId: string | null }) =>
            afterShardId === null
              ? [
                  {
                    shardId: 'platform-core-default',
                    bindingRef: 'PLATFORM_TDB_DEFAULT',
                    residencyPartition: 'default',
                    routeGeneration: 1,
                  },
                ]
              : []
        ),
      },
      LOOKUP_HMAC_KEYS: {
        load: vi.fn(async () => ({
          environmentId: 'test',
          activeWriteGeneration: 1,
          writeKeys: [{ generation: 1, secret: new Uint8Array(32).fill(7) }],
          readKeys: [{ generation: 1, secret: new Uint8Array(32).fill(7) }],
          retiredGenerations: new Set<number>(),
          keyIdByGeneration: new Map([[1, lookupKey]]),
        })),
      },
      RUNTIME_DATA_PORTS: {
        coreDbForTenant: () => coreAdapter,
        accountDirectoryRead: {
          resolveExactIdentifier: vi.fn(async () => ({
            status: 'resolved',
            accountId: 'account:user-proven-1',
            accountRouteGeneration: 1,
            routeProjection: {
              schemaVersion: 1,
              accountRouteGeneration: 1,
              residencyPolicyId: 'global-default',
              targets: [
                {
                  dataRole: 'tenant_core/users',
                  residencyPartition: 'default',
                  shardId: 'platform-core-default',
                  bindingRef: 'PLATFORM_TDB_DEFAULT',
                  requiredBindingRouteGeneration: 1,
                },
                {
                  dataRole: 'tenant_pii',
                  residencyPartition: 'default',
                  shardId: 'platform-pii-default',
                  bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
                  requiredBindingRouteGeneration: 1,
                },
              ],
            },
          })),
        },
      },
      ACCOUNT_STORES: {
        byBindingRef: vi.fn((ref: string) => {
          if (ref === 'PLATFORM_TDB_DEFAULT') return coreAdapter;
          if (ref === 'PLATFORM_TDB_PII_DEFAULT') return piiAdapter;
          return null;
        }),
        activeSources: vi.fn(async (_tenantId: string, role: string) =>
          role === 'tenant_core/users'
            ? [
                {
                  dataRole: 'tenant_core/users' as const,
                  residencyPartition: 'default',
                  shardId: 'platform-core-default',
                  bindingRef: 'PLATFORM_TDB_DEFAULT',
                  routeGeneration: 1,
                  store: coreAdapter,
                },
              ]
            : [
                {
                  dataRole: 'tenant_pii' as const,
                  residencyPartition: 'default',
                  shardId: 'platform-pii-default',
                  bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
                  routeGeneration: 1,
                  store: piiAdapter,
                },
              ]
        ),
        lookupForBucket: vi.fn(),
      },
    } as unknown as Env;

    const state = memoryState();
    const stages = createAwsAdminTaskStages({
      env,
      tenantId: 'default',
      state,
      log: log(),
    });
    const run = await stages.recovery({
      deadlineMs: START + 30 * S,
      clock: () => START,
    });
    expect(clearedUsers).toEqual(['user-proven-1']);
    expect(run).toEqual({ units: 1, failed: 0, more: false });
    expect(
      [...state.values.keys()].some((k) => k.startsWith('jobs:registration-cleanup:shard-cursor:'))
    ).toBe(true);
  });
});

describe('provisioning saga deadline check after checkpoint write', () => {
  it('yields before starting nextStep when checkpointSucceeded DB write crosses deadlineMs', async () => {
    const { runTenantProvisioningSaga } = await import('../tenant-provisioning-orchestrator');
    let pastDeadline = false;
    const checkpoints: Array<Record<string, unknown>> = [];
    const repository = {
      checkpoint: vi.fn(async (_lease: unknown, input: Record<string, unknown>) => {
        checkpoints.push(input);
        // Simulate the checkpoint DB write itself crossing the 30s deadline after `yielding` was evaluated false.
        if (input.step === 'tenant_seed' && input.nextStep === 'registry_publish') {
          pastDeadline = true;
        }
      }),
    };
    const publishRegistry = vi.fn(async () => undefined);
    const route = {
      allocationId: 'alloc-1',
      tenantId: 'delta',
      state: 'reserved',
      target: {
        shardId: 'core-0',
        dataRole: 'tenant_core/default',
        residencyPolicyId: 'global-default',
        residencyPartition: 'default',
        routeGeneration: 1,
        bindingRef: 'DB',
        databaseId: 'postgres-core-default',
        databaseName: 'core',
        allocationScope: 'shared_pool',
        ownerTenantId: null,
        assignmentGeneration: 1,
      },
    };
    await runTenantProvisioningSaga({
      env: {} as Env,
      repository: repository as never,
      lease: {
        ownerId: 'worker-1',
        fencingToken: 1,
        operation: {
          operationId: 'op-1',
          environmentId: 'env-test',
          tenantId: 'delta',
          tenantCode: 'delta',
          tenantName: 'Delta',
          tenantDescription: null,
          operationKind: 'create',
          sourceTenantId: null,
          preparationPayload: null,
          preparationResult: null,
          seedSubstep: 5,
          residencyPolicyId: 'global-default',
          residencyPartition: 'default',
          isolationPolicy: 'shared_pool',
          requestHash: 'hash-1',
          idempotencyKey: 'idem-1',
          status: 'running',
          currentStep: 'tenant_seed',
          capacityOperationIds: {},
          defaultRouteAllocation: route,
          attemptCount: 1,
          retryBudgetStartedAt: 1000,
          nextAttemptAt: null,
          lastErrorCode: null,
          fencingToken: 1,
          createdBy: 'admin-1',
          createdAt: 1000,
          startedAt: 1000,
          completedAt: null,
          updatedAt: 1000,
          steps: [],
        },
      },
      dependencies: {
        validatePlatformDraft: vi.fn(async () => undefined),
        seedTenant: vi.fn(async () => undefined),
        publishRegistry,
        smokeTenant: vi.fn(async () => undefined),
        prepareTenant: vi.fn(async () => null),
        activateLookup: vi.fn(async () => undefined),
        activateTenant: vi.fn(),
      },
      now: () => 1035,
      shouldYield: () => pastDeadline,
    });

    expect(publishRegistry).not.toHaveBeenCalled();
    expect(checkpoints).toEqual([
      {
        step: 'tenant_seed',
        nextStep: 'registry_publish',
        stepStatus: 'succeeded',
        operationStatus: 'running',
        now: 1035,
        seedSubstep: null,
      },
      {
        step: 'registry_publish',
        stepStatus: 'waiting_retry',
        operationStatus: 'waiting_retry',
        now: 1035,
        nextAttemptAt: 1035,
        errorCode: null,
      },
    ]);
  });
});

describe('platform-maintenance backup permit fencing, invitation constraint, cursor & state-sweep env', () => {
  it('clears pending_email_key when expiring invitations, defers writes when backup permits are refused, and preserves mid-tenant cursor on deadline', async () => {
    const {
      AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY,
      runAwsAdminTaskStateSweepTick,
      runAwsScheduledPlatformMaintenance,
    } = await import('../aws-admin-task');
    const executedSql: string[] = [];
    let nowMs = 1_760_000_000_000;

    const mkDb = (onExec?: () => void) => ({
      getType: () => 'postgres' as const,
      query: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id FROM tenants')) {
          return [{ id: 'acme' }, { id: 'beta' }];
        }
        return [];
      }),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        onExec?.();
        return { rowsAffected: 1, success: true };
      }),
      batch: vi.fn(async (stmts: readonly unknown[]) =>
        stmts.map(() => ({ rowsAffected: 1, success: true }))
      ),
      transaction: async <T>(fn: (tx: never) => Promise<T>) => fn(undefined as never),
      isHealthy: vi.fn(async () => ({ healthy: true, latencyMs: 1, type: 'postgres' as const })),
      close: vi.fn(async () => {}),
    });

    const stateMap = new Map<string, string>();
    const state = {
      get: async (k: string) => stateMap.get(k) ?? null,
      put: async (k: string, v: string) => {
        stateMap.set(k, v);
      },
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 1. When backup permit is refused in background, direct sweeps are deferred without failure.
    const refusedEnv = {
      DB: mkDb(),
      DB_ADMIN: mkDb(),
      TENANT_BACKUP_WRAPPING_KEY: 'required',
      CONTROL: {
        acquireEnvironmentBackupMutationPermit: vi.fn(async () => ({ admitted: false })),
        completeEnvironmentBackupMutationPermit: vi.fn(async () => {}),
        acquireTenantBackupMutationPermit: vi.fn(async () => ({ admitted: false })),
        completeTenantBackupMutationPermit: vi.fn(async () => {}),
      },
    } as never;
    const deferredRun = await runAwsScheduledPlatformMaintenance({
      env: refusedEnv,
      tenantId: 'default',
      state,
      log,
      deadlineMs: nowMs + 60_000,
      clock: () => nowMs,
      hooks: {
        drainAuditEvents: vi.fn(async () => ({ drained: 5, more: false })),
      },
    });
    expect(deferredRun.failed).toBe(0);
    expect(deferredRun.more).toBe(true);
    expect(executedSql).toHaveLength(0);

    // 2. When admitted, invitation expiry clears pending_email_key = NULL; if deadline hits during
    //    acme's Core sweep before retention runs, cursor stays at 'acme' instead of skipping to 'beta'.
    const coreDb = mkDb(() => {
      nowMs = 1_760_000_070_000; // Cross deadline right after Core sweep!
    });
    const adminDb = mkDb();
    const maintEnv = {
      BASE_DOMAIN: 'id.example.test',
      DB: coreDb,
      DB_ADMIN: adminDb,
      TENANT_BACKUP_WRAPPING_KEY: 'required',
      CONTROL: {
        acquireEnvironmentBackupMutationPermit: vi.fn(async () => ({ admitted: true })),
        completeEnvironmentBackupMutationPermit: vi.fn(async () => {}),
        acquireTenantBackupMutationPermit: vi.fn(async () => ({ admitted: true })),
        completeTenantBackupMutationPermit: vi.fn(async () => {}),
      },
    } as never;
    nowMs = 1_760_000_000_000;
    const partialRun = await runAwsScheduledPlatformMaintenance({
      env: maintEnv,
      tenantId: 'default',
      state,
      log,
      deadlineMs: 1_760_000_050_000,
      clock: () => nowMs,
    });
    expect(partialRun.failed).toBe(0);
    expect(partialRun.more).toBe(true);
    expect(executedSql.some((s) => s.includes('UPDATE admin_invitations'))).toBe(false);
    expect(
      executedSql.some((s) =>
        s.includes("WHERE status IN ('pending', 'expired', 'revoked') AND expires_at < ?")
      )
    ).toBe(true);
    expect(stateMap.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_TENANT_CURSOR_KEY)).toBe('acme');

    // 3. runAwsAdminTaskStateSweepTick uses platformMaintenance.env (dedicated maintenance role env).
    const unprivilegedEnv = {} as never;
    executedSql.splice(0);
    nowMs = 1_760_000_000_000;
    const sweepTick = await runAwsAdminTaskStateSweepTick({
      env: unprivilegedEnv,
      tenantId: 'default',
      state,
      log,
      startedAtMs: nowMs,
      nowMs: () => nowMs,
      stateSweep: {
        expiredCodes: async () => ({
          attempted: 0,
          pending: 0,
          failed: 0,
          deletedCodes: 0,
          deletedAdmissions: 0,
        }),
        revokedTokens: async () => 0,
        sessionClients: async () => 0,
        refreshFamilies: async () => 0,
        transientState: async () => 0,
        rateLimitCounters: async () => 0,
        replayRecords: async () => 0,
      },
      platformMaintenance: {
        env: {
          DB_ADMIN: mkDb(),
        } as never,
      },
    });
    expect(sweepTick['platform-maintenance'].error).toBeUndefined();
    expect(executedSql.some((s) => s.includes('DELETE FROM admin_sessions'))).toBe(true);
  });

  it('gives platform-maintenance the first place of the next tick when front stages starve it past 790 s', async () => {
    const sim1 = simulation({
      statementMs: 6_500,
      pruneRows: 1_000,
      recoveryItems: 50,
      routingRows: 500,
      settlementIntents: 200,
    });
    let platformCalls = 0;
    const stages1: AwsAdminTaskStages = {
      ...sim1.stages,
      'platform-maintenance': async ({ deadlineMs }) => {
        platformCalls += 1;
        expect(deadlineMs - START).toBeGreaterThan(0);
        return { units: 1, failed: 0, more: false };
      },
    };
    const tick1 = await tick(stages1, sim1.clock, sim1.state);
    // Tick 1: front stages finished at ~839 s (> 790 s), so platform-maintenance was skipped and waits.
    expect(platformCalls).toBe(0);
    expect(tick1['platform-maintenance'].skipped_for_time).toBe(true);
    expect(sim1.state.values.get(AWS_ADMIN_TASK_WAITING_KEY)).toContain('platform-maintenance');

    // Tick 2: continuous backlog in every front stage again, yet platform-maintenance runs FIRST
    // and each front stage still completes at least 1 unit or waits for a later tick.
    const sim2 = simulation({
      statementMs: 6_500,
      pruneRows: 1_000,
      recoveryItems: 50,
      routingRows: 500,
      settlementIntents: 200,
    });
    sim2.state.values.set(AWS_ADMIN_TASK_WAITING_KEY, 'platform-maintenance');
    let earlySlice = 0;
    const stages2: AwsAdminTaskStages = {
      ...sim2.stages,
      'platform-maintenance': async ({ deadlineMs, clock }) => {
        platformCalls += 1;
        earlySlice = deadlineMs - clock();
        return { units: 3, failed: 0, more: false };
      },
    };
    const tick2 = await tick(stages2, sim2.clock, sim2.state);
    expect(platformCalls).toBe(1);
    expect(earlySlice).toBe(AWS_ADMIN_TASK_FIRST_PLACE_MS['platform-maintenance'].slice);
    expect(tick2['platform-maintenance']).toMatchObject({ units: 3, failed: 0 });
    const waits = sim2.state.values.get(AWS_ADMIN_TASK_WAITING_KEY)?.split(',') ?? [];
    expect(waits).not.toContain('platform-maintenance');
    expect(waits.includes('prune')).toBe(tick2.prune.units === 0);
    expect(waits.includes('recovery')).toBe(sim2.done.recovery === 0);
    expect(waits.includes('routing')).toBe(sim2.done.routing === 0);
    expect(sim2.done.settlement).toBeGreaterThanOrEqual(1);
  });

  it('rotates platform-maintenance internal sub-stages across 25 s priority slices without overrunning deadlineMs or starving prune, Core/PII sweeps, or Control permit pruning', async () => {
    const { AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY, runAwsScheduledPlatformMaintenance } =
      await import('../aws-admin-task');
    const state = memoryState();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const executedSql: string[] = [];
    let nowMs = START;
    const mkDb = () => ({
      getType: () => 'postgres' as const,
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('DELETE FROM admin_sessions')) {
          nowMs += 2_000;
        } else if (sql.includes('DELETE FROM admin_')) {
          nowMs += 1_000;
        } else if (sql.includes('DELETE FROM password_reset_tokens')) {
          nowMs += 5_000;
        } else if (sql.includes('DELETE FROM idempotency_records')) {
          nowMs += 1_000;
        }
        return { rowsAffected: 1, success: true };
      }),
      batch: vi.fn(async (stmts: readonly unknown[]) =>
        stmts.map(() => ({ rowsAffected: 1, success: true }))
      ),
      transaction: async <T>(fn: (tx: never) => Promise<T>) => fn(undefined as never),
      isHealthy: vi.fn(async () => ({ healthy: true, latencyMs: 1, type: 'postgres' as const })),
      close: vi.fn(async () => {}),
    });

    let prunedControlPermits = 0;
    const env = {
      DB: mkDb(),
      DB_ADMIN: mkDb(),
    } as never;
    const hooks = {
      // Sub-stage 0 consumes up to 12 s within its passed sub-deadline (+1 s last statement).
      drainAuditEvents: vi.fn(async ({ deadlineMs: subDeadlineMs }: { deadlineMs: number }) => {
        nowMs += Math.min(12_000, Math.max(1_000, subDeadlineMs - nowMs + 1_000));
        return { drained: 50, more: true };
      }),
      // Sub-stage 1 consumes up to 10 s (crossing the 18 s effective statement-headroom boundary while staying < 25 s).
      registerRetentionScopes: vi.fn(async () => {
        nowMs += 10_000;
        return { registered: 10, more: true };
      }),
      pruneControlPermits: vi.fn(async () => {
        prunedControlPermits += 1;
        nowMs += 1_000;
        return 2;
      }),
      pruneExternalSignInStates: vi.fn(async () => 1),
    };

    const sliceBudget = AWS_ADMIN_TASK_FIRST_PLACE_MS['platform-maintenance'].slice;

    // Slice 1 (25 s budget, 18 s effective statement boundary): sub-stage 0 (12 s) + sub-stage 1 (10 s = 22 s < 25 s).
    nowMs = START;
    const slice1 = await runAwsScheduledPlatformMaintenance({
      env,
      tenantId: 'default',
      state,
      log,
      deadlineMs: START + sliceBudget,
      clock: () => nowMs,
      hooks,
    });
    expect(nowMs - START).toBeLessThan(sliceBudget);
    expect(slice1.more).toBe(true);
    expect(executedSql).toHaveLength(0);
    expect(prunedControlPermits).toBe(0);
    expect(state.values.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)).toBe('1');

    // Slice 2 (25 s budget): starts at sub-stage 1 (10 s), runs sub-stage 2 Admin sweeps (8 s -> 18 s effective cap < 25 s),
    // stopping cleanly before sub-stage 3 so the 25 s priority slice is never overrun, and rotating next start to sub-stage 3!
    const t2 = START + 900_000;
    nowMs = t2;
    const slice2 = await runAwsScheduledPlatformMaintenance({
      env,
      tenantId: 'default',
      state,
      log,
      deadlineMs: t2 + sliceBudget,
      clock: () => nowMs,
      hooks,
    });
    expect(nowMs - t2).toBeLessThan(sliceBudget);
    expect(slice2.more).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM admin_sessions'))).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM password_reset_tokens'))).toBe(false);
    expect(state.values.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)).toBe('2');

    // Slice 3 (25 s budget): resumes at sub-stage 2 (8 s), runs sub-stage 3 Core sweeps (6 s -> 14 s),
    // runs sub-stage 4 Control permit pruning (1 s -> 15 s), then sub-stage 0 (bounded to 19 s < 25 s).
    const t3 = START + 1_800_000;
    nowMs = t3;
    const slice3 = await runAwsScheduledPlatformMaintenance({
      env,
      tenantId: 'default',
      state,
      log,
      deadlineMs: t3 + sliceBudget,
      clock: () => nowMs,
      hooks,
    });
    expect(nowMs - t3).toBeLessThan(sliceBudget);
    expect(slice3.more).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM password_reset_tokens'))).toBe(true);
    expect(executedSql.some((s) => s.includes('DELETE FROM idempotency_records'))).toBe(true);
    expect(prunedControlPermits).toBe(1);
    expect(hooks.pruneExternalSignInStates).toHaveBeenCalledTimes(1);
    expect(state.values.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)).toBe('0');

    // Unstarved full window (120 s budget): all 6 sub-stages complete in one pass and reset cursor to ''.
    const t4 = START + 2_700_000;
    nowMs = t4;
    const fullWindow = await runAwsScheduledPlatformMaintenance({
      env,
      tenantId: 'default',
      state,
      log,
      deadlineMs: t4 + 120_000,
      clock: () => nowMs,
      hooks,
    });
    expect(fullWindow.failed).toBe(0);
    expect(prunedControlPermits).toBe(2);
    expect(state.values.get(AWS_ADMIN_TASK_PLATFORM_MAINTENANCE_SUBSTAGE_KEY)).toBe('');
  });
});
