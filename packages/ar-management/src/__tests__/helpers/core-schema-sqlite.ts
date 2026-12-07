import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';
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
  for (const file of [
    '001_0_5_0_core_baseline.sql',
    '009_consent_policies_removed.sql',
    '010_information_release_consent.sql',
    '012_oauth_client_enabled.sql',
    '011_saml_sp_release_consent.sql',
    '015_end_user_groups.sql',
    '016_invitation_group.sql',
    '017_service_group_scim_membership_inputs.sql',
    '018_remove_organizations.sql',
    '019_dynamic_publication_unknown_groups.sql',
    '020_relationship_userset_relation.sql',
    '021_check_resource_registry.sql',
    '023_client_webauthn_related_origins.sql',
  ]) {
    db.exec(renderPortableMigrationSql(readMigrationSource(CORE_MIGRATIONS, file), 'sqlite'));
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
