import { describe, expect, it, vi } from 'vitest';
import { types as pgTypes } from 'pg';
import { D1Adapter } from '../adapters/d1-adapter';
import { PostgresAdapter } from '../adapters/postgres-adapter';
import {
  POSTGRES_INT8_ARRAY_OID,
  POSTGRES_INT8_OID,
  createPostgresSafeInt8TypeParsers,
} from '../adapters/postgres-types';
import { sqlCountBigInt, sqlSumBigInt } from '../../migrations/sql-portability';
import type { TransactionContext } from '../adapter';

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

describe('PostgresAdapter', () => {
  it('converts question-mark placeholders to postgres placeholders', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ count: 1 }], rowCount: 1 });
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://user:pass@example.com:5432/authrim',
      clientFactory: async () => ({
        query,
        end: async () => undefined,
      }),
    });

    const result = await adapter.queryOne<{ count: number }>(
      'SELECT COUNT(*) as count FROM event_log WHERE tenant_id = ? AND event_type = ?',
      ['tenant-1', 'auth.login']
    );

    expect(result?.count).toBe(1);
    expect(query).toHaveBeenCalledWith(
      'SELECT COUNT(*) as count FROM event_log WHERE tenant_id = $1 AND event_type = $2',
      ['tenant-1', 'auth.login']
    );
  });

  it('wraps batch operations in a transaction', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://user:pass@example.com:5432/authrim',
      clientFactory: async () => ({
        query,
        end: async () => undefined,
      }),
    });

    await adapter.batch([
      { sql: 'INSERT INTO event_log (id, tenant_id) VALUES (?, ?)', params: ['evt-1', 'tenant-1'] },
      { sql: 'DELETE FROM event_log WHERE id = ?', params: ['evt-1'] },
    ]);

    expect(query.mock.calls[0]?.[0]).toBe('BEGIN');
    expect(query.mock.calls[1]?.[0]).toBe('INSERT INTO event_log (id, tenant_id) VALUES ($1, $2)');
    expect(query.mock.calls[2]?.[0]).toBe('DELETE FROM event_log WHERE id = $1');
    expect(query.mock.calls[3]?.[0]).toBe('COMMIT');
  });

  it('keeps concurrent transactions and ordinary reads and writes outside an active transaction', async () => {
    const entered = signal();
    const proceed = signal();
    const calls: string[] = [];
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => ({
        async query(sql) {
          calls.push(sql);
          return { rows: [], rowCount: 1 };
        },
        async end() {},
      }),
    });
    const first = adapter.transaction(async (tx) => {
      await tx.execute('INSERT hold');
      entered.resolve();
      await proceed.promise;
      await tx.execute('INSERT event');
    });
    await entered.promise;
    const second = adapter.transaction((tx) => tx.execute('DELETE account'));
    const write = adapter.execute('INSERT ordinary');
    const health = adapter.isHealthy();
    await Promise.resolve();
    expect(calls).toEqual(['BEGIN', 'INSERT hold']);
    proceed.resolve();
    await Promise.all([first, second, write, health]);
    expect(calls).toEqual([
      'BEGIN',
      'INSERT hold',
      'INSERT event',
      'COMMIT',
      'BEGIN',
      'DELETE account',
      'COMMIT',
      'INSERT ordinary',
      'SELECT 1',
    ]);
  });

  it('rolls back failed evidence before admitting a queued operation on the connection', async () => {
    const entered = signal();
    const proceed = signal();
    const calls: string[] = [];
    let connections = 0;
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => {
        const id = ++connections;
        return {
          async query(sql: string) {
            calls.push(`${id}:${sql}`);
            if (sql === 'INSERT event') throw new Error('synthetic_evidence_failure');
            return { rows: [], rowCount: 1 };
          },
          async end() {
            calls.push(`${id}:end`);
          },
        };
      },
    });
    const first = adapter.transaction(async (tx) => {
      await tx.execute('INSERT hold');
      entered.resolve();
      await proceed.promise;
      await tx.execute('INSERT event');
    });
    const rejected = expect(first).rejects.toThrow('synthetic_evidence_failure');
    await entered.promise;
    const second = adapter.transaction((tx) => tx.execute('DELETE account'));
    proceed.resolve();
    await Promise.all([rejected, second]);
    expect(calls).toEqual([
      '1:BEGIN',
      '1:INSERT hold',
      '1:INSERT event',
      '1:ROLLBACK',
      '1:BEGIN',
      '1:DELETE account',
      '1:COMMIT',
    ]);
  });

  it.each(['BEGIN', 'COMMIT'])(
    'discards an uncertain %s without replaying the callback',
    async (stage) => {
      const calls: string[] = [];
      const callback = vi.fn(async (tx: TransactionContext) => tx.execute('INSERT hold'));
      const adapter = new PostgresAdapter({
        connectionString: 'postgres://synthetic',
        clientFactory: () => ({
          async query(sql) {
            calls.push(sql);
            if (sql === stage) throw new Error('synthetic_lost_acknowledgement');
            if (sql === 'ROLLBACK') throw new Error('synthetic_rollback_failure');
            return { rows: [], rowCount: 1 };
          },
          async end() {
            calls.push('end');
          },
        }),
      });
      await expect(adapter.transaction(callback)).rejects.toThrow('synthetic_lost_acknowledgement');
      expect(callback).toHaveBeenCalledTimes(stage === 'BEGIN' ? 0 : 1);
      expect(calls.at(-2)).toBe('ROLLBACK');
      expect(calls.at(-1)).toBe('end');
      expect(calls.filter((sql) => sql === 'BEGIN')).toHaveLength(1);
    }
  );

  it('rejects escaped transaction contexts after the callback releases its lease', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => ({ query, async end() {} }),
    });
    let saved: TransactionContext | undefined;
    await adapter.transaction(async (tx) => {
      saved = tx;
    });
    await expect(saved?.execute('INSERT late')).rejects.toThrow(
      'postgres_transaction_context_closed'
    );
    expect(query.mock.calls.map(([sql]) => String(sql))).toEqual(['BEGIN', 'COMMIT']);
  });

  it('does not commit a swallowed database failure or an unfinished statement', async () => {
    const entered = signal();
    const proceed = signal();
    const calls: string[] = [];
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => ({
        async query(sql) {
          calls.push(sql);
          if (sql === 'INSERT event') {
            entered.resolve();
            await proceed.promise;
            throw new Error('synthetic_event_failure');
          }
          return { rows: [], rowCount: 1 };
        },
        async end() {},
      }),
    });
    const operation = adapter.transaction(async (tx) => {
      void tx.execute('INSERT event').catch(() => undefined);
    });
    const rejected = expect(operation).rejects.toThrow('synthetic_event_failure');
    await entered.promise;
    expect(calls).toEqual(['BEGIN', 'INSERT event']);
    proceed.resolve();
    await rejected;
    expect(calls).toEqual(['BEGIN', 'INSERT event', 'ROLLBACK']);
  });

  it('waits for an active transaction before closing its connection', async () => {
    const entered = signal();
    const proceed = signal();
    const calls: string[] = [];
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => ({
        async query(sql) {
          calls.push(sql);
          return { rows: [], rowCount: 1 };
        },
        async end() {
          calls.push('end');
        },
      }),
    });
    const operation = adapter.transaction(async () => {
      entered.resolve();
      await proceed.promise;
    });
    await entered.promise;
    const close = adapter.close();
    await Promise.resolve();
    expect(calls).toEqual(['BEGIN']);
    proceed.resolve();
    await Promise.all([operation, close]);
    expect(calls).toEqual(['BEGIN', 'COMMIT', 'end']);
  });

  it('rolls back an atomic batch when expectedRowsAffected is not met and returns RETURNING rows on success', async () => {
    const calls: string[] = [];
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: () => ({
        async query<T = unknown>(sql: string) {
          calls.push(sql);
          if (sql.startsWith('UPDATE anchor_fail')) {
            return { rows: [] as T[], rowCount: 0 };
          }
          if (sql.startsWith('UPDATE anchor_ok')) {
            return { rows: [{ version: 2 }] as T[], rowCount: 1 };
          }
          return { rows: [] as T[], rowCount: 1 };
        },
        async end() {},
      }),
    });

    await expect(
      adapter.batch([
        {
          sql: 'UPDATE anchor_fail SET version = version + 1 WHERE id = ?',
          params: ['a1'],
          expectedRowsAffected: 1,
        },
        { sql: 'INSERT INTO outbox (id) VALUES (?)', params: ['e1'] },
      ])
    ).rejects.toThrow('database_batch_rows_affected_mismatch');

    expect(calls).toEqual([
      'BEGIN',
      'UPDATE anchor_fail SET version = version + 1 WHERE id = $1',
      'ROLLBACK',
    ]);

    calls.length = 0;
    const results = await adapter.batchWithResults<{ version: number }>([
      {
        sql: 'UPDATE anchor_ok SET version = version + 1 WHERE id = ? RETURNING version',
        params: ['a1'],
        expectedRowsAffected: 1,
      },
      { sql: 'INSERT INTO outbox (id) VALUES (?)', params: ['e1'], expectedRowsAffected: 1 },
    ]);
    expect(results[0]?.rows).toEqual([{ version: 2 }]);
    expect(results[0]?.rowsAffected).toBe(1);
    expect(results[1]?.rowsAffected).toBe(1);
    expect(calls).toEqual([
      'BEGIN',
      'UPDATE anchor_ok SET version = version + 1 WHERE id = $1 RETURNING version',
      'INSERT INTO outbox (id) VALUES ($1)',
      'COMMIT',
    ]);
  });
});

describe('PostgresAdapter connection replacement', () => {
  type Listener = (error: unknown) => void;
  /** Connections in the order they were opened, each with its statements and `error` listener. */
  function connections(run: (sql: string, index: number) => Promise<void> | void = () => {}) {
    const opened: Array<{ calls: string[]; lose: Listener; ended: number }> = [];
    let clock = 0;
    const onIdle = vi.fn();
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      now: () => clock,
      maxIdleMs: 60_000,
      onIdle,
      clientFactory: () => {
        const index = opened.length;
        const connection = {
          calls: [] as string[],
          lose: (() => {
            throw new Error('no listener');
          }) as Listener,
          ended: 0,
        };
        opened.push(connection);
        return {
          async query<T = unknown>(sql: string) {
            connection.calls.push(sql);
            await run(sql, index);
            return { rows: [] as T[], rowCount: 0 };
          },
          async end() {
            connection.ended += 1;
            throw new Error('synthetic_end_failure');
          },
          on(_event: 'error', listener: Listener) {
            connection.lose = listener;
          },
        };
      },
    });
    return { adapter, opened, onIdle, advance: (ms: number) => (clock += ms) };
  }

  it('drops and ends the cached connection on its error event, and reconnects', async () => {
    const { adapter, opened } = connections();
    await adapter.query('SELECT 1');
    expect(() => opened[0].lose(new Error('Connection terminated unexpectedly'))).not.toThrow();
    expect(opened[0].ended).toBe(1);
    expect(adapter.idleSince()).toBeNull();
    await adapter.query('SELECT 2');
    expect(opened.map((item) => item.calls)).toEqual([['SELECT 1'], ['SELECT 2']]);
    // A late event of the old connection leaves the new one alone.
    opened[0].lose(new Error('read ECONNRESET'));
    await adapter.query('SELECT 3');
    expect(opened).toHaveLength(2);
  });

  it.each([
    ['a terminated client', new Error('Connection terminated unexpectedly')],
    [
      'a client that is not queryable',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    ['a reset socket', Object.assign(new Error('read'), { code: 'ECONNRESET' })],
    ['an idle session timeout', Object.assign(new Error('terminating'), { code: '57P05' })],
    ['an administrator command', Object.assign(new Error('terminating'), { code: '57P01' })],
  ])('replaces the connection after %s without repeating the statement', async (_name, error) => {
    const { adapter, opened } = connections((sql) => {
      if (sql === 'LOST') throw error;
    });
    await expect(adapter.execute('LOST')).rejects.toBe(error);
    expect(opened.map((item) => item.calls)).toEqual([['LOST']]);
    expect(opened[0].ended).toBe(1);
    await adapter.queryOne('SELECT 1');
    expect(opened.map((item) => item.calls)).toEqual([['LOST'], ['SELECT 1']]);
  });

  it.each(['23505', '42P01', '40001', '57014', '53300', '08P01'])(
    'keeps the connection after the statement error %s',
    async (code) => {
      const { adapter, opened } = connections((sql) => {
        if (sql === 'BAD') throw Object.assign(new Error('Connection terminated'), { code });
      });
      await expect(adapter.query('BAD')).rejects.toMatchObject({ code });
      await adapter.query('SELECT 1');
      expect(opened).toHaveLength(1);
      expect(opened[0].ended).toBe(0);
    }
  );

  it('replaces a connection idle for longer than the limit, and no other', async () => {
    const { adapter, opened, advance } = connections();
    await adapter.query('SELECT 1');
    advance(60_000);
    await adapter.query('SELECT 2');
    advance(60_001);
    await adapter.query('SELECT 3');
    expect(opened.map((item) => item.calls)).toEqual([['SELECT 1', 'SELECT 2'], ['SELECT 3']]);
    expect(opened[0].ended).toBe(1);
    // Time spent inside a transaction is not idle time.
    await adapter.transaction(async (tx) => {
      await tx.query('SELECT 4');
      advance(120_000);
      await tx.query('SELECT 5');
    });
    await adapter.query('SELECT 6');
    expect(opened).toHaveLength(2);
  });

  it('has no idle limit unless one is given', async () => {
    const factory = vi.fn(() => ({
      query: async <T = unknown>() => ({ rows: [] as T[], rowCount: 0 }),
      end: async () => undefined,
    }));
    let clock = 0;
    const adapter = new PostgresAdapter({
      connectionString: 'postgres://synthetic',
      clientFactory: factory,
      now: () => clock,
    });
    await adapter.query('SELECT 1');
    clock = Number.MAX_SAFE_INTEGER;
    await adapter.query('SELECT 1');
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('is idle, and lets its connection go, only between operations', async () => {
    const { adapter, opened, onIdle, advance } = connections();
    expect(adapter.idleSince()).toBeNull();
    expect(await adapter.dropIdleConnection()).toBe(false);
    advance(5);
    await adapter.transaction(async (tx) => {
      await tx.query('SELECT 1');
      expect(adapter.idleSince()).toBeNull();
      expect(await adapter.dropIdleConnection()).toBe(false);
      expect(onIdle).not.toHaveBeenCalled();
    });
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(adapter.idleSince()).toBe(5);
    expect(await adapter.dropIdleConnection()).toBe(true);
    expect(opened[0].ended).toBe(1);
    await adapter.query('SELECT 2');
    expect(opened).toHaveLength(2);
  });
});

describe('createPostgresSafeInt8TypeParsers & D1 non-retrying batch', () => {
  it('normalizes BIGINT 0/1 flags, timestamps, and nested int8[] arrays to safe JS numbers without mutating pg.types', () => {
    const parsers = createPostgresSafeInt8TypeParsers(pgTypes);
    const parseInt8 = parsers.getTypeParser(POSTGRES_INT8_OID, 'text');
    const parseInt8Array = parsers.getTypeParser(POSTGRES_INT8_ARRAY_OID, 'text');

    expect(parseInt8('0')).toBe(0);
    expect(Boolean(parseInt8('0'))).toBe(false);
    expect(parseInt8('1')).toBe(1);
    expect(Boolean(parseInt8('1'))).toBe(true);
    expect(parseInt8('-9007199254740991')).toBe(Number.MIN_SAFE_INTEGER);
    expect(parseInt8('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseInt8Array('{0,1,NULL,-42}')).toEqual([0, 1, null, -42]);
    expect(parseInt8Array('{{1,NULL},{0,7}}')).toEqual([
      [1, null],
      [0, 7],
    ]);

    // Unsafe integers and malformed inputs must fail closed.
    expect(() => parseInt8('9007199254740992')).toThrow('postgres_bigint_exceeds_safe_integer');
    expect(() => parseInt8('-9007199254740992')).toThrow('postgres_bigint_exceeds_safe_integer');
    expect(() => parseInt8('12.34')).toThrow('postgres_bigint_invalid_syntax');
    expect(() => parseInt8Array('{9007199254740992}')).toThrow(
      'postgres_bigint_exceeds_safe_integer'
    );

    // Process-wide pgTypes must remain untouched (still returns strings by default).
    expect(
      (pgTypes.getTypeParser(POSTGRES_INT8_OID, 'text') as (value: string) => unknown)('0')
    ).toBe('0');
    // NUMERIC (OID 1700) remains untouched; callers cast SUM to BIGINT in SQL.
    expect(parsers.getTypeParser(1700, 'text')('12345')).toBe('12345');
    expect(sqlSumBigInt('bytes_written')).toBe('CAST(COALESCE(SUM(bytes_written), 0) AS BIGINT)');
    expect(sqlCountBigInt()).toBe('CAST(COUNT(*) AS BIGINT)');
  });

  it('disables automatic D1 retries when BatchOptions.retry is false and returns batch rows', async () => {
    let attempts = 0;
    const fakeD1 = {
      prepare(sql: string) {
        return {
          sql,
          bind(...params: unknown[]) {
            return {
              sql,
              params,
              first: async () => null,
              run: async () => ({ success: true }),
              all: async () => ({ success: true, results: [] }),
              raw: async () => [],
            };
          },
          first: async () => null,
          run: async () => ({ success: true }),
          all: async () => ({ success: true, results: [] }),
          raw: async () => [],
        };
      },
      async batch() {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('D1_ERROR: database is locked');
        }
        return [{ success: true, results: [{ id: 'row-1' }], meta: { changes: 1 } }];
      },
      async exec() {
        return { count: 0, duration: 0 };
      },
    };

    const adapter = new D1Adapter({
      db: fakeD1,
      retryConfig: { maxRetries: 2, initialDelayMs: 1 },
    });

    await expect(
      adapter.batch([{ sql: 'INSERT INTO t (id) VALUES (?)', params: ['row-1'] }], { retry: false })
    ).rejects.toThrow('database is locked');
    expect(attempts).toBe(1);

    const results = await adapter.batchWithResults<{ id: string }>(
      [
        {
          sql: 'INSERT INTO t (id) VALUES (?) RETURNING id',
          params: ['row-1'],
          expectedRowsAffected: 1,
        },
      ],
      { retry: false }
    );
    expect(attempts).toBe(2);
    expect(results[0]?.rows).toEqual([{ id: 'row-1' }]);
    expect(results[0]?.rowsAffected).toBe(1);
  });
});
