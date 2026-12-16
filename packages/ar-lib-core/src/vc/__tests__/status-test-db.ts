/**
 * Test helper: a node:sqlite database with the real status_lists / issued_credentials DDL (0.5.0
 * baseline + the Token Status List migration + core migrations 008 (core_audit_events) and 010) behind the DatabaseAdapter surface the status code
 * uses. `batch` is a real transaction: a thrown statement rolls the whole batch back.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { DatabaseAdapter, ExecuteResult, PreparedStatement } from '../../db/adapter';
import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';

function findWorkspaceRoot(start: string): string {
  let current = start;
  while (current !== dirname(current)) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    current = dirname(current);
  }
  throw new Error('workspace_root_not_found');
}

const root = findWorkspaceRoot(dirname(fileURLToPath(import.meta.url)));

function readSql(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

/** `CREATE TABLE <name> (...);` out of the baseline */
function tableDdl(sql: string, table: string): string {
  const start = sql.indexOf(`CREATE TABLE ${table} (`);
  if (start < 0) throw new Error(`table_not_found:${table}`);
  return sql.slice(start, sql.indexOf('\n);', start) + 3);
}

export interface StatusTestDb {
  sqlite: DatabaseSync;
  adapter: DatabaseAdapter;
  /** Statements seen by `batch`, in order (for failure injection and assertions) */
  batches: PreparedStatement[][];
  /** Options each `batch` call was given */
  batchOptions: ({ retry?: boolean } | undefined)[];
  /** Runs before each batch is executed; may throw to simulate a failing or racing batch */
  beforeBatch?: (statements: PreparedStatement[]) => void;
}

export interface StatusTestDbOptions {
  /** Engine the adapter reports: D1 runs `batch` as a transaction, PostgreSQL via `transaction` */
  engine?: 'd1' | 'postgres';
}

export function createStatusTestDb(options: StatusTestDbOptions = {}): StatusTestDb {
  const engine = options.engine ?? 'd1';
  const sqlite = new DatabaseSync(':memory:');
  const baseline = readSql('migrations/core/d1/001_0_5_0_core_baseline.sql');
  sqlite.exec(tableDdl(baseline, 'status_lists'));
  sqlite.exec(tableDdl(baseline, 'issued_credentials'));
  // The real audit table (core migration 008), for the transition's audit rows.
  sqlite.exec(
    tableDdl(readSql('migrations/core/d1/008_consolidate_core_schema.sql'), 'core_audit_events')
  );
  sqlite.exec(
    readMigrationSource(join(root, 'migrations/core/d1'), '003_credential_status_list_formats.sql')
  );
  // Core migration 010: the issuance columns, the end-user uniqueness and the HAIP list flag.
  const issuance = readSql('migrations/core/d1/010_end_user_credential_issuance.sql');
  for (const statement of issuance.split(/;\s*\n/u)) {
    const sql = statement
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim();
    if (
      /^ALTER TABLE (issued_credentials|status_lists) /u.test(sql) ||
      /^CREATE (UNIQUE )?INDEX idx_issued_credentials_/u.test(sql)
    ) {
      sqlite.exec(`${sql};`);
    }
  }

  const bind = (values: unknown[] = []): SQLInputValue[] =>
    values.map((value) => {
      if (value === undefined) return null;
      if (value === null || typeof value === 'string' || typeof value === 'number') return value;
      throw new Error('unsupported_test_sql_value');
    });

  const run = (sql: string, values?: unknown[]): ExecuteResult => {
    const result = sqlite.prepare(sql).run(...bind(values));
    return { rowsAffected: Number(result.changes), success: true };
  };

  const db: StatusTestDb = { sqlite, batches: [], batchOptions: [], adapter: undefined as never };
  db.adapter = {
    async query<T>(sql: string, values?: unknown[]) {
      return sqlite.prepare(sql).all(...bind(values)) as T[];
    },
    async queryOne<T>(sql: string, values?: unknown[]) {
      return (sqlite.prepare(sql).get(...bind(values)) ?? null) as T | null;
    },
    async execute(sql: string, values?: unknown[]) {
      return run(sql, values);
    },
    getType() {
      return engine;
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>) {
      sqlite.exec('BEGIN');
      try {
        const out = await fn({
          query: async (sql: string, values?: unknown[]) =>
            sqlite.prepare(sql).all(...bind(values)),
          queryOne: async (sql: string, values?: unknown[]) =>
            sqlite.prepare(sql).get(...bind(values)) ?? null,
          execute: async (sql: string, values?: unknown[]) => run(sql, values),
        });
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async batch(statements: PreparedStatement[], batchOptions?: { retry?: boolean }) {
      db.batchOptions.push(batchOptions);
      db.batches.push(statements);
      db.beforeBatch?.(statements);
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => run(statement.sql, statement.params));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DatabaseAdapter;
  return db;
}
