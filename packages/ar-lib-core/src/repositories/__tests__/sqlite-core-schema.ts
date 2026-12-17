import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  listMigrationSourceFiles,
  listMigrationsAfterFreshBaseline,
  readMigrationSource,
} from '../../../../../test/helpers/migration-source.mjs';
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { renderPortableMigrationSql } from '../../migrations/sql-portability';

const MIGRATIONS = {
  control: new URL('../../../../../migrations/control/d1/', import.meta.url),
  core: new URL('../../../../../migrations/core/d1/', import.meta.url),
  pii: new URL('../../../../../migrations/pii/d1/', import.meta.url),
  admin: new URL('../../../../../migrations/admin/d1/', import.meta.url),
};

/** What a fresh install applies after the 0.5.0 baseline: later release deltas, then additions. */
function migrationsAfterBaseline(migrations: URL): string[] {
  return listMigrationsAfterFreshBaseline(migrations, '0.5.0');
}

type SqlValue = string | number | null;
const values = (params: unknown[] = []) =>
  params.map((value): SqlValue => (value === undefined ? null : (value as SqlValue)));

/** The executable D1 schema, so a statement naming a column the table lacks fails here. */
export function sqliteAdapter(
  plane: keyof typeof MIGRATIONS = 'core',
  through = Infinity,
  /** With the fresh-install path: stop before the first file at or after this name */
  stopBefore?: string
): {
  db: DatabaseSync;
  adapter: DatabaseAdapter;
} {
  const db = new DatabaseSync(':memory:');
  const migrations = MIGRATIONS[plane];
  let files: string[];
  if (Number.isFinite(through)) {
    const allFiles = listMigrationSourceFiles(migrations);
    const stopIndex = allFiles.findIndex((name) => Number(name.split('_')[0]) > through);
    files = stopIndex >= 0 ? allFiles.slice(0, stopIndex) : allFiles;
  } else {
    files = [`001_0_5_0_${plane}_baseline.sql`, ...migrationsAfterBaseline(migrations)].filter(
      (name) => stopBefore === undefined || name < stopBefore
    );
  }
  for (const file of files) {
    db.exec(renderPortableMigrationSql(readMigrationSource(migrations, file), 'sqlite'));
  }
  return { db, adapter: adapterOver(db) };
}

/**
 * The fresh-install Core schema migrated once per process (per test file under vitest's
 * isolation) into a file; every call opens its own copy. The migrations are the slow part, a file
 * copy is not. `db.close()` also deletes the copy.
 */
let templateDirectory: string | null = null;
let templatePath: string | null = null;
let templateCopies = 0;

export function sqliteCoreFromTemplate(): { db: DatabaseSync; adapter: DatabaseAdapter } {
  if (templatePath === null) {
    templateDirectory = mkdtempSync(join(tmpdir(), 'authrim-core-template-'));
    templatePath = join(templateDirectory, 'template.sqlite');
    const migrations = MIGRATIONS.core;
    const template = new DatabaseSync(templatePath);
    for (const file of ['001_0_5_0_core_baseline.sql', ...migrationsAfterBaseline(migrations)]) {
      template.exec(renderPortableMigrationSql(readMigrationSource(migrations, file), 'sqlite'));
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
  return { db, adapter: adapterOver(db) };
}

function adapterOver(db: DatabaseSync): DatabaseAdapter {
  const run = (statement: PreparedStatement) => {
    const changes = Number(db.prepare(statement.sql).run(...values(statement.params)).changes);
    return { success: true, rowsAffected: changes };
  };
  const adapter = {
    async transaction<T>(fn: (tx: DatabaseAdapter) => Promise<T>) {
      return fn(adapter);
    },
    isHealthy: async () => ({ healthy: true, latencyMs: 0, type: 'd1' }),
    close: async () => db.close(),
    getType: () => 'd1' as const,
    async query(sql: string, params?: unknown[]) {
      return db.prepare(sql).all(...values(params));
    },
    async queryOne(sql: string, params?: unknown[]) {
      return db.prepare(sql).get(...values(params)) ?? null;
    },
    async execute(sql: string, params?: unknown[]) {
      return run({ sql, params });
    },
    async batch(statements: PreparedStatement[]) {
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
  } as unknown as DatabaseAdapter;
  return adapter;
}

/**
 * A subject's Core row, as account creation writes it. K3 writers (passkeys, role assignments,
 * group memberships, dynamic-group revisions) write only for a subject whose row exists and is
 * not deleting or deleted.
 */
export function seedSubjectAccount(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  lifecycleState: 'active' | 'suspended' | 'locked' | 'deleting' | 'deleted' = 'active'
): void {
  db.prepare(
    `INSERT INTO identity_accounts(id, tenant_id, user_id, account_type, lifecycle_state,
      registration_state, directory_publication_state, created_at, updated_at)
     VALUES (?, ?, ?, 'user', ?, 'registered', 'active', 1, 1)`
  ).run(`acc:${tenantId}:${userId}`, tenantId, userId, lifecycleState);
}
