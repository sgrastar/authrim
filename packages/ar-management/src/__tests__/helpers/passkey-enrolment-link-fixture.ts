/**
 * A migrated Core database (SQLite, foreign keys on) behind the DatabaseAdapter port, with one
 * end user, for the passkey enrolment link route tests.
 */
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { DatabaseSync, type SQLInputValue, type SQLiteDatabase } from '../test-sqlite';

export const TENANT = 'tenant-a';
export const USER = 'user-1';
export const ACCOUNT_ID = 'account-1';
export const METADATA_JSON = '{"status":"active","lifecycle_version":1}';

export interface CoreFixture {
  db: SQLiteDatabase;
  adapter: DatabaseAdapter;
}

export function openCore(): CoreFixture {
  const db = new DatabaseSync(':memory:');
  const migrations = new URL('../../../../../migrations/core/d1/', import.meta.url);
  for (const sql of readCurrentStreamSql(migrations)) db.exec(sql);
  db.exec('PRAGMA foreign_keys=ON');
  const values = (params: unknown[] = []) =>
    params.map((value) => (value === undefined ? null : value) as SQLInputValue);
  const execute = (statement: PreparedStatement) => ({
    success: true,
    rowsAffected: Number(db.prepare(statement.sql).run(...values(statement.params)).changes),
  });
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...values(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...values(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => execute({ sql, params }),
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map(execute);
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async (operation: (tx: DatabaseAdapter) => Promise<unknown>) => {
      db.exec('BEGIN');
      try {
        const result = await operation(adapter);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    isHealthy: async () => ({ healthy: true, latencyMs: 0, type: 'sqlite' }),
    getType: () => 'sqlite',
    close: async () => db.close(),
  } as DatabaseAdapter;
  return { db, adapter };
}

export function seedAccount(
  db: SQLiteDatabase,
  options: { lifecycle?: string; userId?: string; accountId?: string } = {}
): void {
  db.prepare(
    `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
       metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
     VALUES (?, ?, 'user', ?, ?, ?, 1, 1, 'active', 3)`
  ).run(
    options.accountId ?? ACCOUNT_ID,
    TENANT,
    options.lifecycle ?? 'active',
    options.userId ?? USER,
    METADATA_JSON
  );
}

export function seedPasskey(db: SQLiteDatabase, userId = USER): void {
  db.prepare(
    `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, public_key, counter, created_at)
     VALUES (?, ?, ?, ?, 'pk', 0, 1)`
  ).run(`existing-${crypto.randomUUID()}`, TENANT, userId, `cred-${crypto.randomUUID()}`);
}

export interface LinkRow {
  status: string;
  epoch_or_version: number;
  correlation_id: string | null;
  expires_at: number | null;
  value_json: string;
}

export function linkRow(db: SQLiteDatabase, userId = USER): LinkRow | undefined {
  return db
    .prepare(
      `SELECT status, epoch_or_version, correlation_id, expires_at, value_json
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'end_user_credential_enrolment' AND state_key = ?`
    )
    .get(TENANT, `user:${userId}`) as LinkRow | undefined;
}

/** Every text in every table of the database, for "this secret is stored nowhere" checks. */
export function everyStoredText(db: SQLiteDatabase): string {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  return tables
    .flatMap(({ name }) =>
      (db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>).map((row) =>
        JSON.stringify(row)
      )
    )
    .join('\n');
}

export function completedMarkers(db: SQLiteDatabase): number {
  return Number(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM idempotency_records WHERE method = 'INTERNAL_ACCOUNT_LIFECYCLE_WRITE' AND status = 'completed'"
        )
        .get() as { n: number }
    ).n
  );
}
