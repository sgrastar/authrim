import { types as pgTypes } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const queries = vi.hoisted(() => [] as string[]);
/** A connection whose peer never answers: it ends only once its socket is destroyed. */
const peer = vi.hoisted(() => ({ silent: false, destroyed: 0 }));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    constructor(readonly config: Record<string, unknown>) {
      created.push(config);
    }
    async connect() {}
    async query(sql: string) {
      queries.push(sql);
      return { rows: [{ n: 1 }], rowCount: 1 };
    }
    on() {
      return this;
    }
    private closed: (() => void) | undefined;
    readonly connection = {
      stream: {
        destroy: () => {
          peer.destroyed += 1;
          this.closed?.();
        },
      },
    };
    async end() {
      if (peer.silent)
        await new Promise<void>((resolve) => {
          this.closed = resolve;
        });
    }
  }
  return { ...actual, Client: FakeClient, Pool: actual.Pool };
});

import { createServingConnectionBudget } from '../startup/connection-budget';
import { boundedClient } from '../startup/load-activated-tenant';
import {
  AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL,
  AWS_ADMIN_TRANSACTION_TIMEOUT_SQL,
  AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  createAwsAdminDatabaseAdapter,
  createAwsAdminTypeParsers,
  ROLE_CONNECTION_MAX_IDLE_MS,
} from './admin-database';

describe('createAwsAdminTypeParsers', () => {
  const parsers = createAwsAdminTypeParsers();

  it('parses int8 text to a number', () => {
    expect(parsers.getTypeParser(20, 'text')('42')).toBe(42);
    expect(parsers.getTypeParser(20)('-9007199254740991')).toBe(-9007199254740991);
  });

  it('refuses an int8 that is not a safe integer', () => {
    expect(() => parsers.getTypeParser(20, 'text')('9007199254740993')).toThrow(
      'admin_database_unsafe_integer'
    );
  });

  it('parses int8 arrays element by element, keeping NULL', () => {
    expect(parsers.getTypeParser(1016, 'text')('{1,NULL,3}')).toEqual([1, null, 3]);
    expect(() => parsers.getTypeParser(1016, 'text')('{9007199254740993}')).toThrow(
      'admin_database_unsafe_integer'
    );
  });

  it('keeps the nesting and the NULLs of a multi-dimensional int8 array', () => {
    const parse = parsers.getTypeParser(1016, 'text');
    expect(parse('{{NULL}}')).toEqual([[null]]);
    expect(parse('{{1},{2}}')).toEqual([[1], [2]]);
    expect(parse('{{1,2},{3,-4}}')).toEqual([
      [1, 2],
      [3, -4],
    ]);
    expect(parse('{}')).toEqual([]);
    expect(() => parse('{{1},{9007199254740993}}')).toThrow('admin_database_unsafe_integer');
  });

  it('parses negative values and both safe-integer bounds', () => {
    const parse = parsers.getTypeParser(20, 'text');
    expect(parse('-5')).toBe(-5);
    expect(parse('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parse('-9007199254740991')).toBe(Number.MIN_SAFE_INTEGER);
    expect(() => parse('-9007199254740992')).toThrow('admin_database_unsafe_integer');
  });

  it('leaves every other type to the default parser', () => {
    for (const oid of [16, 23, 25, 1114, 1184, 1700]) {
      expect(parsers.getTypeParser(oid, 'text')).toBe(pgTypes.getTypeParser(oid, 'text'));
    }
    expect(parsers.getTypeParser(20, 'binary')).toBe(pgTypes.getTypeParser(20, 'binary'));
  });
});

describe('connections', () => {
  beforeEach(() => {
    created.length = 0;
    queries.length = 0;
  });

  it('bounds every transaction of an admin connection before its first statement', async () => {
    expect(AWS_ADMIN_TRANSACTION_TIMEOUT_SQL).toBe('SET transaction_timeout = 60000');
    const adapter = createAwsAdminDatabaseAdapter('postgres://u:p@h/db?sslmode=verify-full');
    await adapter.queryOne('SELECT 1');
    expect(queries).toEqual([
      AWS_ADMIN_TRANSACTION_TIMEOUT_SQL,
      AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL,
      'SELECT 1',
    ]);
    await adapter.close();
  });

  it('lets the server close a session only long after a running instance would replace it', () => {
    expect(AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL).toBe('SET idle_session_timeout = 300000');
    expect(ROLE_CONNECTION_MAX_IDLE_MS).toBe(60_000);
  });

  it('bounds each statement too when asked (the m5_users writer connections), after the transaction bound', async () => {
    expect(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS).toBe(6875);
    const adapter = createAwsAdminDatabaseAdapter('postgres://u:p@h/db?sslmode=verify-full', {
      statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
    });
    await adapter.queryOne('SELECT 1');
    expect(queries).toEqual([
      AWS_ADMIN_TRANSACTION_TIMEOUT_SQL,
      AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL,
      'SET statement_timeout = 6875',
      'SELECT 1',
    ]);
    await adapter.close();
    for (const statementTimeoutMs of [0, -1, 1.5, Number.NaN])
      expect(() =>
        createAwsAdminDatabaseAdapter('postgres://u:p@h/db?sslmode=verify-full', {
          statementTimeoutMs,
        })
      ).toThrow('admin_database_statement_timeout_invalid');
  });

  it('within a budget, frees the slot of a connection whose peer never answers its close', async () => {
    vi.useFakeTimers();
    try {
      const budget = createServingConnectionBudget({ reserved: 1, limit: 2 });
      const open = (role: string) =>
        createAwsAdminDatabaseAdapter(`postgres://${role}:p@h/db?sslmode=verify-full`, { budget });
      await open('a').query('SELECT 1');
      peer.silent = true;
      const next = open('b').query('SELECT 2');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(created).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(peer.destroyed).toBe(1);
      expect(created.map((config) => config.connectionString)).toEqual([
        'postgres://a:p@h/db?sslmode=verify-full',
        'postgres://b:p@h/db?sslmode=verify-full',
      ]);
    } finally {
      peer.silent = false;
      vi.useRealTimers();
    }
  });

  it('only the admin factory gets its own type parsers; the existing path keeps strings', async () => {
    await boundedClient('postgres://u:p@h/db?sslmode=verify-full').connect();
    expect(created[0]).not.toHaveProperty('types');
    expect(created[0]).toMatchObject({ connectionTimeoutMillis: 5_000 });

    const adapter = createAwsAdminDatabaseAdapter('postgres://u:p@h/db?sslmode=verify-full');
    await adapter.queryOne('SELECT 1');
    const config = created[1];
    expect(config).toMatchObject({
      connectionString: 'postgres://u:p@h/db?sslmode=verify-full',
      connectionTimeoutMillis: 5_000,
    });
    const types = config.types as { getTypeParser(oid: number): (v: string) => unknown };
    expect(types.getTypeParser(20)('7')).toBe(7);
    // No process-wide change: the default pg parser still yields strings.
    const defaultParser: (value: string) => unknown = pgTypes.getTypeParser(20, 'text') as (
      value: string
    ) => unknown;
    expect(defaultParser('7')).toBe('7');
    await adapter.close();
  });
});
