import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../../ar-lib-core/dist/migrations/sql-portability';
import { DatabaseSync, type SQLInputValue, type SQLiteDatabase } from '../test-sqlite';

const CORE_MIGRATIONS = new URL('../../../../../migrations/core/d1/', import.meta.url);

/**
 * A Core store with every executable D1 migration applied (so a statement naming a column a
 * table lacks, or a row a foreign key refuses, fails here as in D1), seeded with `tenantId`.
 * Separate stores stand in for separate D1 databases: the tenant metadata database and each
 * account database.
 */
export function openCoreStore(tenantId = 'tenant-a'): {
  db: SQLiteDatabase;
  adapter: DatabaseAdapter;
} {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(CORE_MIGRATIONS)) {
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  }
  db.prepare(
    `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1)`
  ).run(tenantId, `code-${tenantId}`, `key-${tenantId}`, `Tenant ${tenantId}`);
  return { db, adapter: sqliteAdapterFor(db) };
}

export function sqliteAdapterFor(db: SQLiteDatabase): DatabaseAdapter {
  const values = (params: unknown[] = []) =>
    params.map((value) => (value === undefined ? null : value) as SQLInputValue);
  const run = (statement: PreparedStatement) => ({
    success: true,
    rowsAffected: Number(db.prepare(statement.sql).run(...values(statement.params)).changes),
  });
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...values(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...values(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => run({ sql, params }),
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map(run);
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async <T>(fn: (tx: DatabaseAdapter) => Promise<T>) => fn(adapter),
    isHealthy: async () => ({ healthy: true, latencyMs: 0 }),
    getType: () => 'sqlite',
    close: async () => undefined,
  } as unknown as DatabaseAdapter;
  return adapter;
}

/**
 * A subject's Core row, as account creation writes it. K3 writers (passkeys, role assignments,
 * group memberships, dynamic-group revisions) write only for a subject whose row exists and is
 * not deleting or deleted.
 */
export function seedSubjectAccount(
  db: SQLiteDatabase,
  tenantId: string,
  userId: string,
  lifecycleState: 'active' | 'suspended' | 'locked' | 'deleting' | 'deleted' = 'active'
): void {
  db.prepare(
    `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
       registration_state, directory_publication_state, created_at, updated_at)
     VALUES (?, ?, ?, 'user', ?, 'registered', 'active', 1, 1)`
  ).run(`account:${tenantId}:${userId}`, tenantId, userId, lifecycleState);
}

/**
 * Like `openCoreStore`, but the migrated database is built once per process (per test file under
 * vitest's isolation) into a file, and every call opens its own copy of that file: the migrations
 * are the slow part, a file copy is not. `db.close()` is wrapped to delete the copy.
 */
let templateDirectory: string | null = null;
let templatePath: string | null = null;
let templateCopies = 0;

export function openTemplatedCoreStore(tenantId = 'tenant-a'): {
  db: SQLiteDatabase;
  adapter: DatabaseAdapter;
} {
  if (templatePath === null) {
    templateDirectory = mkdtempSync(join(tmpdir(), 'authrim-core-template-'));
    templatePath = join(templateDirectory, 'template.sqlite');
    const template = new DatabaseSync(templatePath);
    for (const sql of readCurrentStreamSql(CORE_MIGRATIONS)) {
      template.exec(renderPortableMigrationSql(sql, 'sqlite'));
    }
    template.close();
  }
  templateCopies += 1;
  const copyPath = join(templateDirectory as string, `copy-${templateCopies}.sqlite`);
  copyFileSync(templatePath, copyPath);
  const db = new DatabaseSync(copyPath);
  const close = db.close.bind(db);
  db.close = () => {
    close();
    rmSync(copyPath, { force: true });
  };
  db.prepare(
    `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1)`
  ).run(tenantId, `code-${tenantId}`, `key-${tenantId}`, `Tenant ${tenantId}`);
  return { db, adapter: sqliteAdapterFor(db) };
}
