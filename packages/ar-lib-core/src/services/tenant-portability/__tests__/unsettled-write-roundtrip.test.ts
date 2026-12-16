import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import { SavedGroupInputReader } from '../../dynamic-groups/inputs';
import { withGroupInputWrite } from '../../dynamic-groups/write-boundary';
import { inventoryBackupSchemas } from '../../../../../../scripts/tenant-backup/schema-inventory';
import { TENANT_DATASET_POLICIES } from '../dataset-registry';
import { sqliteSnapshotStartStatement } from '../sqlite-capture-plan';
import { sqliteSnapshotRowInsert } from '../sqlite-row-codec';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotPageQuery,
  sqliteSnapshotTriggers,
} from '../sqlite-snapshot';

function adapter(db: DatabaseSync): DatabaseAdapter {
  return {
    getType: () => 'd1',
    async execute(sql: string, params: unknown[] = []) {
      const result = db.prepare(sql).run(...(params as SQLInputValue[]));
      return { success: true, rowsAffected: Number(result.changes) };
    },
    async query<T>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) ?? null) as T | null;
    },
    // All the statements or none, as a D1 batch.
    async batch(statements: Array<{ sql: string; params?: unknown[] }>) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => ({
          success: true,
          rowsAffected: Number(
            db.prepare(statement.sql).run(...((statement.params ?? []) as SQLInputValue[])).changes
          ),
        }));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as DatabaseAdapter;
}

describe('unsettled cross-database user writes in backup', () => {
  it('preserves the core failed-write fence through a user-only roundtrip with logs off', async () => {
    const inventory = inventoryBackupSchemas(
      fileURLToPath(new URL('../../../../../../', import.meta.url))
    );
    const stores = [
      new DatabaseSync(':memory:'),
      new DatabaseSync(':memory:'),
      new DatabaseSync(':memory:'),
      new DatabaseSync(':memory:'),
    ];
    const [core, pii, restoredCore, restoredPii] = stores;
    const coreBoundarySchema = {
      table: 'dynamic_group_evaluations',
      tenantColumn: 'tenant_id',
      columns: [
        'tenant_id',
        'eval_kind',
        'eval_key',
        'user_id',
        'binding_ref',
        'input_revision',
        'generation',
        'publication_generation',
        'rule_version',
        'core_version',
        'pii_version',
        'metadata_version',
        'epoch',
        'result_json',
        'route_version',
        'evaluated_at',
        'published_at',
        'invalidation_pending',
        'unknown_groups_json',
        'cursor_id',
        'processed',
        'failures',
        'status',
        'lease_token',
        'lease_until',
        'error_code',
        'attempts',
        'updated_at',
      ],
      primaryKey: ['tenant_id', 'eval_kind', 'eval_key'],
      uniqueKeys: [],
    };
    const piiAnchorSchema = {
      table: 'account_pii_records',
      tenantColumn: 'tenant_id',
      columns: [
        'tenant_id',
        'account_id',
        'user_id',
        'subject_id',
        'lifecycle_state',
        'claims_json',
        'custom_attributes_json',
        'version',
        'created_at',
        'updated_at',
      ],
      primaryKey: ['tenant_id', 'account_id'],
      uniqueKeys: [['tenant_id', 'user_id']],
    };
    try {
      const coreBoundaryTable = inventory.inspectedStreams
        .find((stream) => stream.id === 'core-d1')
        ?.tables.find((table) => table.name === coreBoundarySchema.table);
      expect(coreBoundaryTable).toBeDefined();
      const piiAnchorTable = inventory.inspectedStreams
        .find((stream) => stream.id === 'pii-d1')
        ?.tables.find((table) => table.name === piiAnchorSchema.table);
      expect(piiAnchorTable).toBeDefined();
      // K3: the boundary is written only for a subject with a live Core row.
      const coreTable = (name: string) =>
        inventory.inspectedStreams
          .find((stream) => stream.id === 'core-d1')
          ?.tables.find((table) => table.name === name);
      const coreSubjectTable = coreTable('identity_subjects');
      const coreAccountTable = coreTable('identity_accounts');
      expect(coreSubjectTable).toBeDefined();
      expect(coreAccountTable).toBeDefined();

      for (const db of [core, restoredCore]) {
        db.exec(`${coreBoundaryTable?.sql}; ${coreSubjectTable?.sql}; ${coreAccountTable?.sql}; CREATE TABLE fixture_values (
          tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (tenant_id, user_id));`);
      }
      for (const db of [pii, restoredPii]) {
        db.exec(`${piiAnchorTable?.sql}; CREATE TABLE fixture_values (
          tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (tenant_id, user_id));`);
      }

      core.exec("INSERT INTO fixture_values VALUES ('a','u','before')");
      core.exec(
        "INSERT INTO identity_accounts(id, tenant_id, user_id, account_type, lifecycle_state, registration_state, directory_publication_state, created_at, updated_at) VALUES ('account:u','a','u','user','active','registered','active',1,1)"
      );
      pii.exec("INSERT INTO fixture_values VALUES ('a','u','before')");
      pii.exec(
        "INSERT INTO account_pii_records(tenant_id, account_id, user_id, subject_id, lifecycle_state, claims_json, custom_attributes_json, version, created_at, updated_at) VALUES ('a','account:u','u','subject:u','active','{}','{}',1,1,1)"
      );
      await expect(
        withGroupInputWrite(adapter(core), 'a', 'u', 'profile_update', async () => {
          await adapter(core).execute(
            "UPDATE fixture_values SET value = 'after' WHERE tenant_id='a' AND user_id='u'"
          );
          throw new Error('injected_pii_write_failure');
        })
      ).rejects.toThrow('injected_pii_write_failure');
      expect(core.prepare('SELECT value FROM fixture_values').get()?.value).toBe('after');
      expect(pii.prepare('SELECT value FROM fixture_values').get()?.value).toBe('before');
      const before = new SavedGroupInputReader(
        adapter(core),
        adapter(core),
        adapter(pii),
        'a',
        'u'
      );
      await expect(before.version()).rejects.toThrow('group_input_write_unsettled');

      // Add an unrelated tenant's guard to prove the backup must not copy it by table ownership.
      core.exec(
        "INSERT INTO dynamic_group_evaluations(tenant_id,eval_kind,eval_key,user_id,binding_ref,cursor_id,status,input_revision,updated_at) VALUES ('b','user_evaluation','boundary:foreign','u','update','foreign','failed',0,1)"
      );

      const valuesSchema = {
        table: 'fixture_values',
        tenantColumn: 'tenant_id',
        columns: ['tenant_id', 'user_id', 'value'],
        primaryKey: ['tenant_id', 'user_id'],
        uniqueKeys: [],
      };
      for (const [source, target, schema, family] of [
        [core, restoredCore, coreBoundarySchema, 'core'] as const,
        [pii, restoredPii, piiAnchorSchema, 'pii'] as const,
      ]) {
        source.exec(
          `${SQLITE_SNAPSHOT_SCHEMA} ${sqliteSnapshotTriggers(schema)} ${sqliteSnapshotTriggers(valuesSchema)}`
        );
        const start = sqliteSnapshotStartStatement([schema, valuesSchema], 'capture', 'a');
        expect(source.prepare(start.sql).run(...start.params).changes).toBe(1);
        for (const row of source
          .prepare(sqliteSnapshotPageQuery(valuesSchema, 'json'))
          .all('capture', 'a', '', 100)) {
          const insert = sqliteSnapshotRowInsert(
            valuesSchema.table,
            valuesSchema.columns,
            String(row.row_json)
          );
          target.prepare(insert.sql).run(...insert.params);
        }
        const selected = TENANT_DATASET_POLICIES.some(
          (policy) =>
            policy.family === family && policy.table === schema.table && policy.kind === 'users'
        );
        if (selected) {
          for (const record of source
            .prepare(sqliteSnapshotPageQuery(schema, 'json'))
            .all('capture', 'a', '', 100)) {
            const insert = sqliteSnapshotRowInsert(
              schema.table,
              schema.columns,
              String(record.row_json)
            );
            target.prepare(insert.sql).run(...insert.params);
          }
        }
      }
      const after = new SavedGroupInputReader(
        adapter(restoredCore),
        adapter(restoredCore),
        adapter(restoredPii),
        'a',
        'u'
      );
      const boundaries = await after.unsettledWrites();
      expect(restoredCore.prepare('SELECT value FROM fixture_values').get()?.value).toBe('after');
      expect(restoredPii.prepare('SELECT value FROM fixture_values').get()?.value).toBe('before');
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]).toMatchObject({ operation: 'profile_update', status: 'failed' });
      await expect(after.version()).rejects.toThrow('group_input_write_unsettled');
      expect(
        restoredCore
          .prepare("SELECT COUNT(*) AS n FROM dynamic_group_evaluations WHERE tenant_id='b'")
          .get()?.n
      ).toBe(0);
    } finally {
      for (const db of stores) db.close();
    }
  });
});
