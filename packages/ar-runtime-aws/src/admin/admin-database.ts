import { types as pgTypes } from 'pg';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import { LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS } from '@authrim/ar-lib-core/services/log-iceberg-lease';
import type { ServingConnectionBudget } from '../startup/connection-budget';
import { boundedClient } from '../startup/load-activated-tenant';

const INT8_OID = 20;
const INT8_ARRAY_OID = 1016;

type TypeFormat = 'text' | 'binary';
type Parser = (value: string) => unknown;
export interface AdminTypeParsers {
  getTypeParser(oid: number, format?: TypeFormat): Parser;
}

function int8ToNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('admin_database_unsafe_integer');
  return parsed;
}

type Int8Array = Array<number | null | Int8Array>;

/** An int8[] may have any number of dimensions: keep the nesting and the NULLs. */
function int8ArrayToNumbers(parsed: unknown): Int8Array {
  if (!Array.isArray(parsed)) throw new Error('admin_database_unexpected_array');
  return parsed.map((item: unknown) => {
    if (item === null) return null;
    if (Array.isArray(item)) return int8ArrayToNumbers(item);
    if (typeof item !== 'string') throw new Error('admin_database_unexpected_array');
    return int8ToNumber(item);
  });
}

/**
 * Type parsers for one connection (never `pg.types.setTypeParser`, which is process-wide): int8 and
 * int8[] become numbers, and only when the value is a safe integer. Every other OID, numeric,
 * timestamps and booleans included, goes to the base parser unchanged.
 */
export function createAwsAdminTypeParsers(base: AdminTypeParsers = pgTypes): AdminTypeParsers {
  return {
    getTypeParser(oid, format = 'text') {
      if (format !== 'text') return base.getTypeParser(oid, format);
      if (oid === INT8_OID) return int8ToNumber;
      if (oid === INT8_ARRAY_OID) {
        // Reuse the base array grammar (quoting, NULL), then convert each element.
        const parseArray = base.getTypeParser(oid, format);
        return (value) => int8ArrayToNumbers(parseArray(value));
      }
      return base.getTypeParser(oid, format);
    },
  };
}

/**
 * The session setting that bounds every transaction of an Admin connection (PostgreSQL 17+
 * `transaction_timeout`; explicit transactions and the implicit one of a single statement alike).
 * The hot-only log store's write fences rely on it: an erasure or tenant purge completes only an
 * empty pass that starts a grace derived from this same bound after its fence row
 * (log-iceberg-lease.ts `LOG_ICEBERG_WRITE_FENCE_GRACE_MS`). Set with SET after connect, not as a
 * startup option, so a connection string cannot replace it.
 */
export const AWS_ADMIN_TRANSACTION_TIMEOUT_SQL = `SET transaction_timeout = ${String(
  LOG_ICEBERG_WRITER_TRANSACTION_TIMEOUT_MS
)}`;

/**
 * The statement bound of the writer connections that create and delete users (`m5_users`): the
 * largest batch on those paths has 8 statements, one transaction under `transaction_timeout`
 * (60 s), so each statement may take 55 s / 8 and the batch still commits with 5 s to spare.
 */
export const AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS = Math.floor(55_000 / 8);

/**
 * How long a serving instance reuses a role connection nobody used. Compared when the connection is
 * next used, so it holds across the time an instance is frozen, when no timer runs.
 */
export const ROLE_CONNECTION_MAX_IDLE_MS = 60_000;

/**
 * The server closes a session that has been idle this long (PostgreSQL 14+), which frees the
 * connections of instances that stay frozen and can close nothing themselves. Well above
 * `ROLE_CONNECTION_MAX_IDLE_MS` on purpose: an instance that is running replaces the connection
 * long before the server would close it under a statement about to be sent.
 */
export const AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL = 'SET idle_session_timeout = 300000';

/** How long closing a connection may take before its socket is destroyed. */
const CLOSE_TIMEOUT_MS = 2_000;

export interface AwsAdminDatabaseOptions {
  /** `statement_timeout` of the connection, in milliseconds; none (the server's) when absent. */
  statementTimeoutMs?: number;
  /**
   * The serving instance's connection budget: every connection takes a slot of it, may be closed
   * while idle to make room, and is replaced after `ROLE_CONNECTION_MAX_IDLE_MS` without use.
   */
  budget?: ServingConnectionBudget;
}

/**
 * End `client`, waiting for a peer that never answers no longer than `CLOSE_TIMEOUT_MS`: the
 * connection's slot in the budget comes back only once it has ended.
 */
async function endWithin(client: ReturnType<typeof boundedClient>): Promise<void> {
  const timer = setTimeout(() => {
    // `pg` has no public way to force a graceful end that is already waiting.
    const { connection } = client as unknown as {
      connection?: { stream?: { destroy?(): void } };
    };
    connection?.stream?.destroy?.();
  }, CLOSE_TIMEOUT_MS);
  try {
    await client.end();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The adapter the Admin API uses for a PostgreSQL connection: the same bounded connection as the
 * core/pii adapters (connection timeout, TLS from the connection string, replication query
 * tracking), with int8/COUNT(*) returned as numbers as the D1-written Admin code expects, and every
 * transaction bounded by `AWS_ADMIN_TRANSACTION_TIMEOUT_SQL` (a server that cannot set it fails the
 * connection), and each statement by `statementTimeoutMs` when given (set the same way). The server
 * also closes the session once idle for long (`AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL`). Not assumed
 * read-only.
 */
export function createAwsAdminDatabaseAdapter(
  connectionString: string,
  options: AwsAdminDatabaseOptions = {}
): PostgresAdapter {
  const { statementTimeoutMs, budget } = options;
  if (
    statementTimeoutMs !== undefined &&
    (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1)
  )
    throw new Error('admin_database_statement_timeout_invalid');
  const types = createAwsAdminTypeParsers();
  const connect = async (url: string) => {
    const client = boundedClient(url, types);
    const end = () => (budget ? endWithin(client) : client.end());
    try {
      await client.connect();
    } catch (error) {
      // The slot is free again only once the refused connection is really closed.
      if (budget) await end().catch(() => undefined);
      throw error;
    }
    try {
      await client.query(AWS_ADMIN_TRANSACTION_TIMEOUT_SQL);
      await client.query(AWS_ADMIN_IDLE_SESSION_TIMEOUT_SQL);
      if (statementTimeoutMs !== undefined)
        await client.query(`SET statement_timeout = ${String(statementTimeoutMs)}`);
    } catch (error) {
      await end().catch(() => undefined);
      throw error;
    }
    return {
      async query<T = unknown>(sql: string, params?: unknown[]) {
        const result = await client.query(sql, params);
        return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
      },
      end,
      on: (event: 'error', listener: (error: unknown) => void) => client.on(event, listener),
    };
  };
  const clientFactory = budget ? (url: string) => budget.open(() => connect(url)) : connect;
  const adapter = new PostgresAdapter({
    connectionString,
    clientFactory,
    statementConsentClientFactory: clientFactory,
    ...(budget
      ? { maxIdleMs: ROLE_CONNECTION_MAX_IDLE_MS, onIdle: () => budget.connectionIdle() }
      : {}),
  });
  budget?.register(adapter);
  return adapter;
}
