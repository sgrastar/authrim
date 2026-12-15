import { renderPortableMigrationSql } from '@authrim/ar-lib-core/control-plane';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyTenantMigrationSchema,
  inspectTenantMigrationSchema,
  orderTenantMigrationTables,
  type TenantMigrationTableSchema,
} from '../tenant-placement-migration-inventory';

const ROOT_DIR = fileURLToPath(new URL('../../../../', import.meta.url));
const MIGRATIONS_ROOT = join(ROOT_DIR, 'migrations');

function renderSql(sql: string): string {
  return renderPortableMigrationSql(sql, 'sqlite');
}

function currentStreamSchema(streamId: 'core-d1' | 'pii-d1'): TenantMigrationTableSchema[] {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys = OFF');
    const directory = join(MIGRATIONS_ROOT, streamId === 'core-d1' ? 'core' : 'pii', 'd1');
    const baseline = `001_0_5_0_${streamId === 'core-d1' ? 'core' : 'pii'}_baseline.sql`;
    const deltas = readdirSync(directory)
      .filter(
        (file) =>
          file.endsWith('.sql') &&
          !file.startsWith('001_') &&
          !file.includes('_0_4_') &&
          !file.includes('_0_5_0_')
      )
      .sort();
    const files = [baseline, ...deltas];
    for (const file of files) {
      database.exec(renderSql(readFileSync(join(directory, file), 'utf8')));
    }
    const tables = database
      .prepare(
        `SELECT name
         FROM sqlite_schema
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name`
      )
      .all() as Array<{ name: string }>;
    return tables.map(({ name }) => ({
      name,
      columns: (
        database.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all() as Array<{
          name: string;
          pk: number;
        }>
      ).map((column) => ({
        name: column.name,
        primaryKeyPosition: column.pk,
      })),
      foreignKeys: (
        database
          .prepare(`PRAGMA foreign_key_list("${name.replaceAll('"', '""')}")`)
          .all() as Array<{
          from: string;
          table: string;
          to: string;
        }>
      ).map((foreignKey) => ({
        column: foreignKey.from,
        parentTable: foreignKey.table,
        parentColumn: foreignKey.to,
      })),
    }));
  } finally {
    database.close();
  }
}

describe('tenant placement migration inventory', () => {
  it('classifies every table in the current core migration stream', () => {
    const result = classifyTenantMigrationSchema(
      'tenant_core/users',
      currentStreamSchema('core-d1')
    );

    expect(result).toMatchObject({ state: 'ready', blockedReasons: [] });
    expect(result.tables).toHaveLength(81);
    for (const table of [
      'core_coordination_state',
      'core_event_outbox',
      'core_snapshot_boundaries',
      'migration_metadata',
    ]) {
      expect(result.tables.find((entry) => entry.table === table)).toMatchObject({
        disposition: 'retain_target_local',
        ownership: { kind: 'shard_local' },
      });
    }
    expect(result.tables.find((table) => table.table === 'tenants')?.ownership).toEqual({
      kind: 'tenant_row',
      column: 'id',
    });
    expect(result.tables.find((table) => table.table === 'identity_accounts')?.ownership).toEqual({
      kind: 'tenant_column',
      column: 'tenant_id',
    });
    const ordered = orderTenantMigrationTables(result.tables).map(({ table }) => table);
    expect(ordered).not.toContain('core_coordination_state');
    expect(ordered).not.toContain('core_event_outbox');
    expect(ordered).not.toContain('core_snapshot_boundaries');
    expect(ordered).toContain('core_audit_events');
    expect(ordered).toContain('credential_issuance_settings');
    expect(ordered).toContain('config_change_history');
    expect(ordered).toContain('directory_connectors');
    expect(ordered).toContain('external_identity_providers');
    expect(ordered).toContain('guest_accounts');
    expect(ordered).toContain('idempotency_records');
    expect(ordered).toContain('identity_onboarding_operations');
    expect(ordered).toContain('protocol_release_consents');
    expect(ordered).toContain('security_findings');
    expect(ordered).toContain('subject_verifications');
    expect(ordered).toContain('tenant_domains');
    expect(ordered).toContain('vc_interaction_sessions');
  }, 15_000);

  it('classifies every table in the current PII migration stream', () => {
    const result = classifyTenantMigrationSchema('tenant_pii', currentStreamSchema('pii-d1'));

    expect(result).toMatchObject({ state: 'ready', blockedReasons: [] });
    for (const table of ['pii_coordination_state', 'pii_snapshot_boundaries']) {
      expect(result.tables.find((entry) => entry.table === table)).toMatchObject({
        disposition: 'retain_target_local',
        ownership: { kind: 'shard_local' },
      });
    }
    const ordered = orderTenantMigrationTables(result.tables).map(({ table }) => table);
    expect(ordered).not.toContain('pii_coordination_state');
    expect(ordered).toContain('pii_erasure_tombstones');
    expect(result.tables.find(({ table }) => table === 'pii_erasure_tombstones')).toMatchObject({
      disposition: 'migrate',
      ownership: { kind: 'tenant_column', column: 'tenant_id' },
    });
    expect(result.tables.find((table) => table.table === 'subject_identifiers')?.ownership).toEqual(
      {
        kind: 'tenant_column',
        column: 'tenant_id',
      }
    );
    expect(result.tables.find((table) => table.table === 'account_pii_records')?.ownership).toEqual(
      {
        kind: 'tenant_column',
        column: 'tenant_id',
      }
    );
  }, 15_000);

  it('does not classify a Guest epoch from the wrong database family as tenant data', () => {
    for (const [dataRole, name] of [
      ['tenant_core/users', 'guest_pii_mutation_epoch'],
      ['tenant_pii', 'guest_core_mutation_epoch'],
    ] as const)
      expect(
        classifyTenantMigrationSchema(dataRole, [
          {
            name,
            columns: [
              { name: 'id', primaryKeyPosition: 1 },
              { name: 'revision', primaryKeyPosition: 0 },
            ],
          },
        ])
      ).toMatchObject({
        state: 'blocked',
        blockedReasons: [`tenant_migration_table_unclassified:${name}`],
      });
  });

  it('blocks an unclassified table and a broken foreign key', () => {
    const unknown = classifyTenantMigrationSchema('tenant_core/users', [
      {
        name: 'custom_extension_rows',
        columns: [{ name: 'id', primaryKeyPosition: 1 }],
      },
    ]);
    expect(unknown).toMatchObject({
      state: 'blocked',
      blockedReasons: ['tenant_migration_table_unclassified:custom_extension_rows'],
    });

    const brokenForeignKey = classifyTenantMigrationSchema('tenant_core/users', [
      {
        name: 'child_rows',
        columns: [
          { name: 'id', primaryKeyPosition: 1 },
          { name: 'tenant_id', primaryKeyPosition: 0 },
          { name: 'parent_id', primaryKeyPosition: 0 },
        ],
        foreignKeys: [{ column: 'parent_id', parentTable: 'missing_parent', parentColumn: 'id' }],
      },
    ]);
    expect(brokenForeignKey).toMatchObject({
      state: 'blocked',
      blockedReasons: ['tenant_migration_table_foreign_key_invalid:child_rows'],
    });
  });

  it('rejects unsafe schema identifiers before constructing PRAGMA statements', async () => {
    const executor = {
      queryD1: vi.fn(async () => [
        { success: true, results: [{ name: 'users; DROP TABLE tenants' }] },
      ]),
      queryD1Batch: vi.fn(async () => []),
    };

    await expect(inspectTenantMigrationSchema(executor, 'database-a')).rejects.toThrow(
      'tenant_migration_schema_identifier_invalid'
    );
    expect(executor.queryD1Batch).not.toHaveBeenCalled();
  });

  it('accepts the D1 column limit and rejects a table above it', async () => {
    const inspect = (columnCount: number) =>
      inspectTenantMigrationSchema(
        {
          queryD1: vi.fn(async () => [{ success: true, results: [{ name: 'wide_table' }] }]),
          queryD1Batch: vi.fn(async () => [
            {
              success: true,
              results: Array.from({ length: columnCount }, (_, index) => ({
                name: `column_${index}`,
                pk: index === 0 ? 1 : 0,
              })),
            },
            { success: true, results: [] },
          ]),
        },
        'database-a'
      );

    await expect(inspect(100)).resolves.toHaveLength(1);
    await expect(inspect(101)).rejects.toThrow('tenant_migration_schema_columns_invalid');
  });

  it('rejects a dependency cycle instead of using an unsafe backfill order', () => {
    const table = (name: string, parentTable: string) => ({
      table: name,
      columns: [{ name: 'id', primaryKeyPosition: 1 }],
      primaryKey: ['id'],
      ownership: { kind: 'tenant_row' as const, column: 'id' as const },
      disposition: 'migrate' as const,
      foreignKeys: [{ column: 'id', parentTable, parentColumn: 'id' }],
    });

    expect(() =>
      orderTenantMigrationTables([table('alpha', 'beta'), table('beta', 'alpha')])
    ).toThrow('tenant_migration_table_dependency_cycle');
  });
});
