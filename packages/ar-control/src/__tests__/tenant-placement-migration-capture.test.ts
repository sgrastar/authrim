import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTenantMigrationCapturePlan } from '../tenant-placement-migration-capture';
import type { TenantMigrationTableInventory } from '../tenant-placement-migration-inventory';

const CONSOLIDATED_CAPTURE_DDL = `
CREATE TABLE core_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN ('shard_metadata', 'schema_metadata', 'runtime_probe', 'guest_mutation_epoch', 'dynamic_group_epoch', 'policy_rules_version', 'refresh_token_shard_config', 'profile_registry', 'did_document_cache', 'consent_retention_permit', 'directory_release_advisory', 'tenant_placement_capture', 'migration_state', 'key_manager_state', 'end_user_credential_enrolment')),
  state_key TEXT NOT NULL,
  status TEXT,
  epoch_or_version INTEGER NOT NULL DEFAULT 0,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT,
  value_json TEXT CHECK (value_json IS NULL OR (json_valid(value_json) AND json_type(value_json) = 'object')),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);
CREATE UNIQUE INDEX idx_core_coordination_one_active_capture
  ON core_coordination_state(scope_id, namespace)
  WHERE namespace = 'tenant_placement_capture' AND status IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE TABLE core_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  outbox_kind TEXT NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration')),
  topic TEXT NOT NULL DEFAULT 'core.event',
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  subject_type TEXT,
  subject_id TEXT,
  operation_id TEXT,
  plugin_installation_id TEXT,
  dedupe_key TEXT,
  sequence_number INTEGER,
  route_generation INTEGER,
  route_schema_version INTEGER,
  hmac_key_generation INTEGER,
  fencing_token INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('prepared', 'queued', 'pending', 'leased', 'locked', 'processing', 'retry', 'waiting_retry', 'succeeded', 'delivered', 'applied', 'blocked', 'failed', 'dead_letter', 'dead_lettered', 'canceled', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  next_attempt_at INTEGER,
  lease_owner TEXT,
  claim_token TEXT,
  lease_expires_at INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  metadata_json TEXT CHECK (metadata_json IS NULL OR (json_valid(metadata_json) AND json_type(metadata_json) = 'object')),
  last_error_code TEXT,
  last_error_detail TEXT,
  completed_at INTEGER,
  dead_lettered_at INTEGER,
  canceled_at INTEGER,
  delete_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const inventory: TenantMigrationTableInventory[] = [
  {
    table: 'tenants',
    columns: [
      { name: 'id', primaryKeyPosition: 1 },
      { name: 'tenant_key', primaryKeyPosition: 0 },
      { name: 'name', primaryKeyPosition: 0 },
    ],
    primaryKey: ['id'],
    ownership: { kind: 'tenant_row', column: 'id' },
    disposition: 'migrate',
  },
  {
    table: 'users',
    columns: [
      { name: 'id', primaryKeyPosition: 1 },
      { name: 'tenant_id', primaryKeyPosition: 0 },
      { name: 'display_name', primaryKeyPosition: 0 },
    ],
    primaryKey: ['id'],
    ownership: { kind: 'tenant_column', column: 'tenant_id' },
    disposition: 'migrate',
  },
  {
    table: 'consent_statements',
    columns: [
      { name: 'id', primaryKeyPosition: 1 },
      { name: 'tenant_id', primaryKeyPosition: 0 },
    ],
    primaryKey: ['id'],
    ownership: { kind: 'tenant_column', column: 'tenant_id' },
    disposition: 'migrate',
  },
  {
    table: 'consent_statement_versions',
    columns: [
      { name: 'id', primaryKeyPosition: 1 },
      { name: 'statement_id', primaryKeyPosition: 0 },
      { name: 'status', primaryKeyPosition: 0 },
    ],
    primaryKey: ['id'],
    ownership: {
      kind: 'parent',
      foreignKeyColumn: 'statement_id',
      parentTable: 'consent_statements',
      parentKeyColumn: 'id',
      parentTenantColumn: 'tenant_id',
    },
    disposition: 'migrate',
  },
];

describe('tenant placement migration capture triggers', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE tenants (
        id TEXT PRIMARY KEY,
        tenant_key TEXT NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        display_name TEXT NOT NULL
      );
      CREATE TABLE consent_statements (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL
      );
      CREATE TABLE consent_statement_versions (
        id TEXT PRIMARY KEY,
        statement_id TEXT NOT NULL,
        status TEXT NOT NULL,
        FOREIGN KEY (statement_id) REFERENCES consent_statements(id)
      );
    `);
    database.exec(CONSOLIDATED_CAPTURE_DDL);
    database
      .prepare('INSERT INTO tenants (id, tenant_key, name) VALUES (?, ?, ?)')
      .run('tenant-a', 'tenant-key-a', 'Tenant A');
    database
      .prepare('INSERT INTO tenants (id, tenant_key, name) VALUES (?, ?, ?)')
      .run('tenant-b', 'tenant-key-b', 'Tenant B');
  });

  afterEach(() => database.close());

  async function install(): Promise<void> {
    const plan = await buildTenantMigrationCapturePlan({
      operationId: 'placement-migration:test-a',
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      sourceShardId: 'shared-users-jp-1',
      migrationGeneration: 2,
      fencingToken: 7,
      inventory,
      now: 100,
    });
    for (const query of plan.install) {
      if (query.params) database.prepare(query.sql).run(...(query.params as string[]));
      else database.exec(query.sql);
    }
  }

  it('records only the migrating tenant mutation in the same local transaction', async () => {
    await install();

    database.exec('BEGIN IMMEDIATE');
    database
      .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
      .run('user-a-rolled-back', 'tenant-a', 'Rolled Back');
    database.exec('ROLLBACK');
    expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM core_event_outbox WHERE outbox_kind = 'tenant_placement_migration'"
        )
        .get()
    ).toEqual({ count: 0 });

    database
      .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
      .run('user-a', 'tenant-a', 'User A');
    database
      .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
      .run('user-b', 'tenant-b', 'User B');

    const rows = database
      .prepare(
        `SELECT tenant_id, fencing_token, payload_json
           FROM core_event_outbox
          WHERE outbox_kind = 'tenant_placement_migration'
          ORDER BY sequence_number`
      )
      .all() as Array<{ tenant_id: string; fencing_token: number; payload_json: string }>;
    expect(
      rows.map((row) => ({
        tenant_id: row.tenant_id,
        fencing_token: row.fencing_token,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      }))
    ).toEqual([
      {
        tenant_id: 'tenant-a',
        fencing_token: 7,
        payload: {
          table_name: 'users',
          mutation_kind: 'upsert',
          mutation_key_json: { id: 'user-a' },
          row_json: { id: 'user-a', tenant_id: 'tenant-a', display_name: 'User A' },
        },
      },
    ]);
  });

  it('captures indirectly owned rows through their authoritative parent', async () => {
    await install();
    database
      .prepare('INSERT INTO consent_statements (id, tenant_id) VALUES (?, ?)')
      .run('stmt-a', 'tenant-a');
    database
      .prepare(
        `INSERT INTO consent_statement_versions (id, statement_id, status)
         VALUES (?, ?, ?)`
      )
      .run('version-a', 'stmt-a', 'active');

    const rows = database
      .prepare(
        `SELECT payload_json
           FROM core_event_outbox
          WHERE outbox_kind = 'tenant_placement_migration'
          ORDER BY sequence_number`
      )
      .all() as Array<{ payload_json: string }>;
    expect(
      rows.map((row) => {
        const payload = JSON.parse(row.payload_json) as {
          table_name: string;
          mutation_kind: string;
        };
        return { table_name: payload.table_name, mutation_kind: payload.mutation_kind };
      })
    ).toEqual([
      { table_name: 'consent_statements', mutation_kind: 'upsert' },
      { table_name: 'consent_statement_versions', mutation_kind: 'upsert' },
    ]);
  });

  it('write-fences only the migrating tenant and leaves co-resident tenants available', async () => {
    await install();
    database
      .prepare(
        `UPDATE core_coordination_state
            SET status = 'write_fenced', updated_at = ?
          WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
            AND state_key = ? AND fencing_token = ?`
      )
      .run(110, 'tenant-a', 'placement-migration:test-a', 7);

    expect(() =>
      database
        .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
        .run('user-a', 'tenant-a', 'User A')
    ).toThrow('tenant_placement_migration_write_fenced');
    expect(() =>
      database
        .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
        .run('user-b', 'tenant-b', 'User B')
    ).not.toThrow();
  });

  it('keeps NULL columns past the 24th in the captured row (no json_patch merge)', async () => {
    const columns = Array.from({ length: 30 }, (_, index) => `c${index}`);
    database.exec(
      `CREATE TABLE wide (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, ${columns
        .map((column) => `${column} TEXT`)
        .join(', ')})`
    );
    const plan = await buildTenantMigrationCapturePlan({
      operationId: 'placement-migration:test-wide',
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      sourceShardId: 'shared-users-jp-1',
      migrationGeneration: 2,
      fencingToken: 7,
      inventory: [
        {
          table: 'wide',
          columns: [
            { name: 'id', primaryKeyPosition: 1 },
            { name: 'tenant_id', primaryKeyPosition: 0 },
            ...columns.map((name) => ({ name, primaryKeyPosition: 0 })),
          ],
          primaryKey: ['id'],
          ownership: { kind: 'tenant_column', column: 'tenant_id' },
          disposition: 'migrate',
        },
      ],
      now: 100,
    });
    for (const query of plan.install) {
      if (query.params) database.prepare(query.sql).run(...(query.params as string[]));
      else database.exec(query.sql);
    }
    // c0 and c29 set, every other column NULL (including several after the 24th).
    database
      .prepare('INSERT INTO wide (id, tenant_id, c0, c29) VALUES (?, ?, ?, ?)')
      .run('w1', 'tenant-a', 'first', 'last');
    const row = database
      .prepare(
        `SELECT payload_json FROM core_event_outbox WHERE outbox_kind = 'tenant_placement_migration'`
      )
      .get() as { payload_json: string };
    const captured = (JSON.parse(row.payload_json) as { row_json: Record<string, unknown> })
      .row_json;
    expect(Object.keys(captured).sort()).toEqual(['id', 'tenant_id', ...columns].sort());
    expect(captured).toMatchObject({ id: 'w1', c0: 'first', c29: 'last', c25: null, c28: null });
  });
});
