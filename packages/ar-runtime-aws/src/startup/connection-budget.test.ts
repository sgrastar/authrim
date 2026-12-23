import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import {
  AWS_CONNECTION_BUDGET_EXHAUSTED,
  CONNECTION_BUDGET_WAIT_MS,
  SERVING_INSTANCE_CONNECTION_BUDGET,
  createServingConnectionBudget,
} from './connection-budget';

/** Fake role adapters over real `PostgresAdapter`s, counting the clients open at any moment. */
function harness(options: { reserved?: number; limit?: number; waitMs?: number } = {}) {
  const budget = createServingConnectionBudget({ reserved: 1, ...options });
  const open = new Set<string>();
  const connected: string[] = [];
  const failing = new Set<string>();
  let peak = 0;
  let clock = 0;
  const blocked = new Map<string, Promise<void>>();
  const role = (name: string) => {
    const connect = async () => {
      if (failing.has(name)) throw new Error('refused');
      connected.push(name);
      open.add(name);
      peak = Math.max(peak, open.size);
      return {
        async query<T>(sql: string) {
          if (sql === 'SLOW') await blocked.get(name);
          return { rows: [] as T[], rowCount: 0 };
        },
        async end() {
          await Promise.resolve();
          open.delete(name);
        },
      };
    };
    const adapter = new PostgresAdapter({
      connectionString: `postgres://${name}@db/x`,
      clientFactory: () => budget.open(connect),
      now: () => ++clock,
      onIdle: () => budget.connectionIdle(),
    });
    budget.register(adapter);
    return adapter;
  };
  const block = (name: string) => {
    let release!: () => void;
    blocked.set(
      name,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    return release;
  };
  return { budget, role, block, open, connected, failing, peak: () => peak };
}

const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

afterEach(() => vi.useRealTimers());

describe('serving connection budget', () => {
  it('never holds more than the budget, the reserved state connection included', async () => {
    const h = harness();
    const roles = Array.from({ length: 20 }, (_, i) => h.role(`r${i}`));
    for (let round = 0; round < 3; round += 1)
      await Promise.all(roles.map((role) => role.query('SELECT 1')));
    expect(h.peak()).toBe(SERVING_INSTANCE_CONNECTION_BUDGET - 1);
    expect(h.open.size).toBe(SERVING_INSTANCE_CONNECTION_BUDGET - 1);
  });

  it('closes the idle connection used least recently', async () => {
    const h = harness({ limit: 4 });
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(h.role);
    await a.query('SELECT 1');
    await b.query('SELECT 1');
    await c.query('SELECT 1');
    await a.query('SELECT 1');
    await d.query('SELECT 1');
    expect([...h.open].sort()).toEqual(['a', 'c', 'd']);
    // The evicted role comes back over its own connection.
    await b.query('SELECT 1');
    expect(h.connected).toEqual(['a', 'b', 'c', 'd', 'b']);
    expect([...h.open].sort()).toEqual(['a', 'b', 'd']);
  });

  it('never closes a connection in an operation or a transaction, idle in between or not', async () => {
    const h = harness({ limit: 3 });
    const [a, b, c] = ['a', 'b', 'c'].map(h.role);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const release = h.block('b');
    const transaction = a.transaction(() => held);
    const slow = b.query('SLOW');
    await settle();
    const waiting = c.query('SELECT 1');
    await settle();
    expect([...h.open].sort()).toEqual(['a', 'b']);
    // Ending the transaction makes `a` idle, and its place goes to the waiting newcomer.
    finish();
    await transaction;
    await waiting;
    expect([...h.open].sort()).toEqual(['b', 'c']);
    release();
    await slow;
    expect(h.peak()).toBe(2);
  });

  it('serves waiting newcomers in order', async () => {
    const h = harness({ limit: 2 });
    const release = h.block('a');
    const slow = h.role('a').query('SLOW');
    await settle();
    const rest = ['b', 'c', 'd'].map((name) => h.role(name).query('SELECT 1'));
    release();
    await Promise.all([slow, ...rest]);
    expect(h.connected).toEqual(['a', 'b', 'c', 'd']);
    expect(h.peak()).toBe(1);
  });

  it('gives up with a code after the wait, and leaves no slot behind', async () => {
    vi.useFakeTimers();
    const h = harness({ limit: 2 });
    const release = h.block('a');
    const slow = h.role('a').query('SLOW');
    await vi.advanceTimersByTimeAsync(0);
    const b = h.role('b');
    const refused = expect(b.query('SELECT 1')).rejects.toThrow(AWS_CONNECTION_BUDGET_EXHAUSTED);
    await vi.advanceTimersByTimeAsync(CONNECTION_BUDGET_WAIT_MS);
    await refused;
    release();
    await slow;
    await b.query('SELECT 1');
    expect([...h.open]).toEqual(['b']);
  });

  it('gives a slot back when connecting fails and when a connection is closed', async () => {
    const h = harness({ limit: 2 });
    h.failing.add('a');
    const a = h.role('a');
    const b = h.role('b');
    await expect(a.query('SELECT 1')).rejects.toThrow('refused');
    await expect(a.query('SELECT 1')).rejects.toThrow('refused');
    await b.query('SELECT 1');
    await b.close();
    expect(h.open.size).toBe(0);
    h.failing.clear();
    await a.query('SELECT 1');
    expect([...h.open]).toEqual(['a']);
  });

  it('counts one slot once however often the client is ended', async () => {
    const budget = createServingConnectionBudget({ reserved: 1, limit: 2, waitMs: 5 });
    const client = () => Promise.resolve({ end: async () => undefined });
    const first = await budget.open(client);
    await Promise.all([first.end(), first.end()]);
    await budget.open(client);
    await expect(budget.open(client)).rejects.toThrow(AWS_CONNECTION_BUDGET_EXHAUSTED);
  });

  it('refuses a budget the reserved connections already fill', () => {
    expect(() => createServingConnectionBudget({ reserved: 8 })).toThrow(
      'aws_connection_budget_invalid'
    );
  });
});
