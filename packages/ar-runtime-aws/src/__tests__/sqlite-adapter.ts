// An in-memory SQLite DatabaseAdapter stand-in for unit-level integration tests (the same shape as
// admin/admin-http.integration.test.ts's). Not a test file itself.
import { createRequire } from 'node:module';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';

type SQLInputValue = null | number | bigint | string | Uint8Array;
export interface SQLiteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: SQLInputValue[]): { changes: number | bigint };
    get(...params: SQLInputValue[]): unknown;
    all(...params: SQLInputValue[]): unknown[];
  };
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => SQLiteDatabase;
};

/** `filename`: for a database more than one connection opens. */
export function openSqlite(filename = ':memory:'): SQLiteDatabase {
  return new DatabaseSync(filename);
}

/** The log store's PostgreSQL clock (log-iceberg-lease.ts) and SQLite's, byte for byte. */
const POSTGRES_DB_NOW = 'CAST(EXTRACT(EPOCH FROM clock_timestamp())*1000 AS BIGINT)';
const SQLITE_DB_NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000)";

/**
 * `type`: what the adapter reports; the AWS data ports accept only PostgreSQL connections. Since a
 * `postgres` adapter gets the log store's PostgreSQL clock expression, that one expression is
 * rewritten to SQLite's, and the row lock of a batch's first SELECT and the transaction's advisory
 * lock are left out (SQLite's one writer holds the whole database); nothing else is translated.
 */
export function sqliteAdapter(
  db: SQLiteDatabase,
  type = 'postgres'
): DatabaseAdapter & { close(): Promise<void> } {
  const bind = (params: unknown[] = []) => params.map((value) => (value ?? null) as SQLInputValue);
  const sqlite = db;
  db = {
    exec: (sql: string) => sqlite.exec(sql),
    prepare: (sql: string) =>
      sqlite.prepare(
        sql
          .replaceAll(POSTGRES_DB_NOW, SQLITE_DB_NOW)
          .replace(/^(SELECT .*) FOR UPDATE$/u, '$1')
          .replace(/^SELECT pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)$/u, 'SELECT ?')
      ),
  };
  const adapter = {
    async query(sql: string, params?: unknown[]) {
      return db.prepare(sql).all(...bind(params));
    },
    async queryOne(sql: string, params?: unknown[]) {
      return db.prepare(sql).get(...bind(params)) ?? null;
    },
    async execute(sql: string, params?: unknown[]) {
      const result = db.prepare(sql).run(...bind(params));
      return { rowsAffected: Number(result.changes), success: true };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(adapter);
    },
    // Atomic, like the PostgreSQL adapter.
    async batch(
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const item of statements) {
          const rowsAffected = Number(db.prepare(item.sql).run(...bind(item.params)).changes);
          if (item.expectedRowsAffected !== undefined && rowsAffected !== item.expectedRowsAffected)
            throw new Error('database_batch_rows_affected_mismatch');
          results.push({ rowsAffected, success: true });
        }
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async isHealthy() {
      return { healthy: true, latencyMs: 1, type: 'sqlite' };
    },
    getType: () => type,
    async close() {},
  };
  return adapter as unknown as DatabaseAdapter & { close(): Promise<void> };
}
