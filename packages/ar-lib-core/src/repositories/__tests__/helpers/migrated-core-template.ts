/**
 * The Core database with every current D1 migration applied, built ONCE per test file and copied
 * per test (a full migration run per test times out in CI). Each `connect()` is an independent
 * connection to that test's copy (`PRAGMA foreign_keys = ON`), behind the real D1Adapter over a
 * D1-like binding (see `two-connection-stores.ts`: a batch commits as one transaction).
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import { ensureDatabaseAdapter } from '../../../db/adapter-source';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { d1Binding, type Connection, type Sqlite } from './two-connection-stores';

const CORE = new URL('../../../../../../migrations/core/d1/', import.meta.url);

export interface MigratedCoreTemplate {
  /** A fresh copy of the migrated database for one test. */
  copy(): MigratedCoreCopy;
  dispose(): void;
}

export interface MigratedCoreCopy {
  /** A new, independent connection to this copy. */
  connect(): Connection;
  close(): void;
}

export function buildMigratedCoreTemplate(tenantId: string): MigratedCoreTemplate {
  const dir = mkdtempSync(join(tmpdir(), 'migrated-core-'));
  const templatePath = join(dir, 'template.sqlite');
  const db = new DatabaseSync(templatePath) as Sqlite;
  for (const sql of readCurrentStreamSql(CORE)) db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  db.prepare(
    `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1)`
  ).run(tenantId, `code-${tenantId}`, `key-${tenantId}`, `Tenant ${tenantId}`);
  db.close();
  let counter = 0;
  const copies: MigratedCoreCopy[] = [];
  return {
    copy() {
      const path = join(dir, `copy-${counter++}.sqlite`);
      copyFileSync(templatePath, path);
      const open: Sqlite[] = [];
      const copy: MigratedCoreCopy = {
        connect() {
          const connection = new DatabaseSync(path) as Sqlite;
          connection.exec('PRAGMA foreign_keys = ON');
          connection.exec('PRAGMA busy_timeout = 2000');
          open.push(connection);
          return {
            db: connection,
            adapter: ensureDatabaseAdapter(d1Binding(connection) as never, 'test-core'),
          };
        },
        close() {
          for (const connection of open.splice(0)) connection.close();
        },
      };
      copies.push(copy);
      return copy;
    },
    dispose() {
      for (const copy of copies) copy.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
