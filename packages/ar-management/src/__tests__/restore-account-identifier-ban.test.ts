// The identifier write ban of a deleted account (admin_coordination_state, namespace
// account_identifier_write) is exported with the tenant's users and restored as is. Without its
// Phase 8 registration a backup that selects the users must fail instead of dropping the ban.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabaseSync, type SQLiteDatabase, type SQLInputValue } from './test-sqlite';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  accountIdentifierWriteBanStatement,
  accountIdentifierWriteGuard,
  writeIdentifierImportBatch,
} from '@authrim/ar-lib-core/services/account-identifier-write-ban';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import {
  resolveInstalledSqliteDatasets,
  selectInstalledSqliteDatasets,
  type PlannedInstalledSqliteDataset,
} from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import { PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-modules';
import { createPhase8SqliteInspectionPolicies } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-references';
import { persistSqliteTenantDatasetPlanPage } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-plan';
import { readBackupSqliteDatabaseSchema } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-schema-reader';
import { sqliteSnapshotRowInsert } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-row-codec';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotPageQuery,
  sqliteSnapshotTriggers,
} from '@authrim/ar-lib-core/services/tenant-portability/sqlite-snapshot';
import { sqliteSnapshotStartStatement } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-capture-plan';
import { planPhase8InstalledSqliteResources } from '../tenant-backup-phase8-plan-loader';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const DATASET_ID = 'admin.admin_coordination_state.users';
const tenantKey = 'target-tenant-key';
const usersOnly = {
  settings: false,
  users: true,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 30 as const },
};

type Family = 'core' | 'pii' | 'admin';

function renderSqliteMigration(sql: string): string {
  return sql
    .replaceAll(
      '__AUTHRIM_NOW_PRECISE_EPOCH_MILLISECONDS__',
      "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))"
    )
    .replaceAll('__AUTHRIM_NOW_EPOCH_MILLISECONDS__', '(unixepoch() * 1000)')
    .replaceAll('__AUTHRIM_NOW_EPOCH_SECONDS__', 'unixepoch()');
}

function freshDatabase(family: Family): SQLiteDatabase {
  const database = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(`${root}migrations/${family}/d1`))
    database.exec(renderSqliteMigration(sql));
  database.exec('PRAGMA foreign_keys = ON');
  return database;
}

function readAdapter(database: SQLiteDatabase) {
  const values = (params: unknown[]) => params.map((value) => value as SQLInputValue);
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      return database.prepare(sql).all(...values(params)) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      return (database.prepare(sql).get(...values(params)) as T | undefined) ?? null;
    },
  };
}

function run(database: SQLiteDatabase, statement: { sql: string; params?: unknown[] }) {
  return database.prepare(statement.sql).run(...((statement.params ?? []) as SQLInputValue[]));
}

/** The Admin store as an import writes it: a batch is one transaction. */
function importAdapter(database: SQLiteDatabase): DatabaseAdapter {
  return {
    query: async (sql: string, params: unknown[] = []) =>
      database.prepare(sql).all(...(params as SQLInputValue[])),
    batch: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      database.exec('BEGIN');
      try {
        const results = statements.map((statement) => run(database, statement));
        database.exec('COMMIT');
        return results.map((result) => ({ success: true, rowsAffected: Number(result.changes) }));
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DatabaseAdapter;
}

async function phase8Plan(): Promise<PlannedInstalledSqliteDataset[]> {
  const databases = (['core', 'core', 'pii', 'admin'] as const).map((family, index) => ({
    family,
    resourceId: `${family}-db-${index}`,
    database: freshDatabase(family),
  }));
  try {
    return await planPhase8InstalledSqliteResources(
      databases.map(({ family, resourceId, database }) => ({
        resourceId,
        family,
        database: readAdapter(database),
      })),
      new AbortController().signal
    );
  } finally {
    for (const { database } of databases) database.close();
  }
}

/** A sealed in-memory execution inventory, filled by the real plan persistence. */
function memoryInventory() {
  const items: Array<{
    ordinal: number;
    item_id: string;
    payload_json: string;
    payload_digest: string;
    chain_digest: string;
  }> = [];
  return {
    async appendBatch(
      entries: readonly { ordinal: number; itemId: string; payloadJson: string }[]
    ) {
      for (const entry of entries)
        items.push({
          ordinal: entry.ordinal,
          item_id: entry.itemId,
          payload_json: entry.payloadJson,
          payload_digest: 'a'.repeat(64),
          chain_digest: 'b'.repeat(64),
        });
    },
    async headForLease() {
      return { state: 'sealed' as const, item_count: items.length };
    },
    async readPage(from: number) {
      return items.slice(from, from + 16);
    },
  };
}

async function usersExportInventory(admin: SQLiteDatabase) {
  const inventory = memoryInventory();
  const tables = await readBackupSqliteDatabaseSchema(
    readAdapter(admin),
    'admin',
    new AbortController().signal
  );
  let offset = 0;
  for (;;) {
    const page = await persistSqliteTenantDatasetPlanPage(
      {
        inventory: inventory as never,
        family: 'admin',
        resourceId: 'admin-db',
        firstOrdinal: 0,
        tables,
        selection: usersOnly,
      },
      offset
    );
    offset = page.nextEntryOffset;
    if (page.complete) break;
  }
  return inventory;
}

const lease = { tenantId: 'tenant-a', operationId: 'operation', owner: 'worker', fencingToken: 1 };

describe('restore of the account identifier write ban', () => {
  it('exports a banned account with the users and restores the ban into an empty target', async () => {
    const planned = await phase8Plan();
    const entry = planned.find(({ dataset }) => dataset.id === DATASET_ID);
    if (!entry) throw new Error('ban_dataset_missing');
    expect(entry.partitions).toEqual(['account_identifier_write']);
    expect(entry.dataset.kind).toBe('users');
    // Selected with the users, not with a settings-only or admin-only backup.
    expect(
      selectInstalledSqliteDatasets(PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS, usersOnly).map(
        ({ id }) => id
      )
    ).toContain(DATASET_ID);
    expect(
      selectInstalledSqliteDatasets(PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS, {
        ...usersOnly,
        users: false,
        settings: true,
        admin: true,
      }).map(({ id }) => id)
    ).not.toContain(DATASET_ID);

    const source = freshDatabase('admin');
    const target = freshDatabase('admin');
    try {
      // 1. A tenant with one banned account (plus another tenant's ban and a rebuild-only row).
      expect(
        run(
          source,
          accountIdentifierWriteBanStatement({ tenantId: 'tenant-a', userId: 'user-a', now: 10 })
        ).changes
      ).toBe(1);
      run(
        source,
        accountIdentifierWriteBanStatement({ tenantId: 'tenant-b', userId: 'user-b', now: 10 })
      );
      source
        .prepare(
          `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, status, updated_at)
           VALUES ('tenant-a', 'scheduled_task_lease', 'task', 'idle', 10)`
        )
        .run();
      source.exec(SQLITE_SNAPSHOT_SCHEMA);
      source.exec(sqliteSnapshotTriggers(entry.capture, 'json'));
      const start = sqliteSnapshotStartStatement(
        [entry.capture],
        'phase8-snapshot',
        'tenant-a',
        'source-tenant-key',
        'json'
      );
      expect(source.prepare(start.sql).run(...(start.params as SQLInputValue[])).changes).toBe(1);
      const rows = source
        .prepare(sqliteSnapshotPageQuery(entry.capture, 'json', entry.partitions))
        .all('phase8-snapshot', 'tenant-a', '', 100) as Array<{ row_json: string | null }>;
      const exported = rows.flatMap(({ row_json: rowJson }) => (rowJson ? [rowJson] : []));
      expect(exported).toHaveLength(1);

      // 2. Restore into an empty target through the installed Phase 8 policy.
      const policy = createPhase8SqliteInspectionPolicies(planned, {
        tenantKey,
        validateAdminEnvelope: async () => {},
        validatePhase8Envelope: async () => {},
        resolveAdminReference: async (_context, sourceAdminId) => sourceAdminId,
        resolvePluginReference: async (_context, sourceInstallationId) => sourceInstallationId,
        restoreHold: { write: async () => {}, verify: async () => {} },
      }).find(({ dataset }) => dataset.id === DATASET_ID);
      if (!policy) throw new Error('ban_policy_missing');
      expect(
        target
          .prepare(
            "SELECT COUNT(*) AS count FROM admin_coordination_state WHERE namespace = 'account_identifier_write'"
          )
          .get()
      ).toEqual({ count: 0 });
      for (const rowJson of exported) {
        const row = JSON.parse(rowJson) as Record<string, readonly [string, string | null]>;
        expect(
          await policy.inspectRow(row, {
            module: 'users',
            collection: DATASET_ID,
            tenantId: 'tenant-a',
            id: String(row.state_key[1]),
          })
        ).toEqual([]);
        const restored = sqliteSnapshotRowInsert(entry.table, entry.capture.columns, rowJson);
        target.prepare(restored.sql).run(...(restored.params as SQLInputValue[]));
      }

      // 3. The ban is present in the target, still banned.
      expect(
        target
          .prepare(
            `SELECT scope_id, namespace, state_key, status, epoch_or_version
               FROM admin_coordination_state WHERE namespace = 'account_identifier_write'
              ORDER BY scope_id, state_key`
          )
          .all()
      ).toEqual([
        {
          scope_id: 'tenant-a',
          namespace: 'account_identifier_write',
          state_key: 'user-a',
          status: 'banned',
          epoch_or_version: 1,
        },
      ]);

      // 4. An import batch naming that account: its B_w on the restored ban is a CHECK error.
      const counts = () =>
        target
          .prepare(
            `SELECT (SELECT COUNT(*) FROM mapped_identifiers) AS identifiers,
                    (SELECT COUNT(*) FROM admin_coordination_state) AS coordination`
          )
          .get();
      const before = counts();
      const row = (accountId: string) => ({ accountId, value: `value-of-${accountId}` });
      const statementsFor = (rows: ReadonlyArray<{ accountId: string; value: string }>) =>
        rows.map(({ accountId, value }) => ({
          sql: `INSERT INTO mapped_identifiers (id, tenant_id, record_kind, scope_name, account_id, identifier_value, created_at, updated_at)
                VALUES (?, 'tenant-a', 'source_value', 'staff', ?, ?, 20, 20)`,
          params: [`source:tenant-a:staff:${accountId}`, accountId, value],
        }));
      await expect(
        importAdapter(target).batch([
          ...accountIdentifierWriteGuard({ tenantId: 'tenant-a', accountIds: ['user-a'], now: 20 })
            .openStatements,
          ...statementsFor([row('user-a')]),
        ])
      ).rejects.toThrow(/CHECK constraint failed/);

      // 5. The import left nothing; the refusal split rejects the banned account's row.
      expect(counts()).toEqual(before);
      const outcome = await writeIdentifierImportBatch({
        db: importAdapter(target),
        tenantId: 'tenant-a',
        rows: [row('user-a')],
        accountIdOf: ({ accountId }) => accountId,
        statementsFor,
        now: () => 20,
      });
      expect(outcome).toEqual({ written: [], refused: [row('user-a')] });
      expect(counts()).toEqual(before);
    } finally {
      source.close();
      target.close();
    }
  }, 30_000);

  it('fails a users export whose ban partition is not registered', async () => {
    const admin = freshDatabase('admin');
    try {
      const inventory = await usersExportInventory(admin);
      const resolved = await resolveInstalledSqliteDatasets({
        inventory: inventory as never,
        lease,
        registrations: PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
      });
      expect(resolved.map(({ dataset }) => dataset.id)).toContain(DATASET_ID);
      // 6. Without the registration the selected partition has no dataset: the export fails.
      await expect(
        resolveInstalledSqliteDatasets({
          inventory: inventory as never,
          lease,
          registrations: PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.filter(
            ({ dataset }) => dataset.id !== DATASET_ID
          ),
        })
      ).rejects.toThrow('backup_installed_sqlite_dataset_invalid');
    } finally {
      admin.close();
    }
  }, 30_000);
});
