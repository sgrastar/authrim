import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import type { ControlService } from '../service';
import { buildTenantMigrationCapturePlan } from '../tenant-placement-migration-capture';
import type { TenantMigrationTableInventory } from '../tenant-placement-migration-inventory';
import {
  TENANT_PLACEMENT_SOURCE_RETENTION_SECONDS,
  TenantPlacementMigrationService,
  parsePlacementMigrationCheckpoint,
  parsePlacementShardCursorEnvelope,
} from '../tenant-placement-migration';
import { TenantPlacementMigrationReconciler } from '../tenant-placement-migration-reconciler';
import type { TenantMigrationTransferExecutor } from '../tenant-placement-migration-transfer';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
type SqlValue = string | number | bigint | null | Uint8Array;

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('required_test_value_missing');
  return value;
}

function values(input: readonly unknown[] = []): SqlValue[] {
  return input.map((value) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new Error('unsupported_test_sql_value');
  });
}

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly bound: SqlValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.bound) as T | undefined) ?? null;
  }

  async all<T>() {
    return {
      success: true,
      results: this.statement.all(...this.bound) as T[],
      meta: { changes: 0 },
    };
  }

  async run() {
    return this.executeRun();
  }

  executeRun() {
    const result = this.statement.run(...this.bound);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...bound: unknown[]): BoundStatement {
    return new BoundStatement(this.statement, values(bound));
  }
}

function controlD1(database: DatabaseSync): D1Database {
  const session = {
    prepare(sql: string) {
      return new PreparedStatement(database.prepare(sql));
    },
  };
  return {
    ...session,
    withSession: () => session,
    async batch(statements: unknown[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => {
          if (!(statement instanceof BoundStatement)) throw new Error('invalid_test_statement');
          return statement.executeRun();
        });
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

class SqliteTransferExecutor implements TenantMigrationTransferExecutor {
  constructor(private readonly databases: ReadonlyMap<string, DatabaseSync>) {}

  async queryD1(databaseId: string, sql: string, params?: unknown[]) {
    const database = this.databases.get(databaseId);
    if (!database) throw new Error('test_database_missing');
    const statement = database.prepare(sql);
    if (/^\s*(?:SELECT|PRAGMA)\b/iu.test(sql)) {
      return [{ success: true, results: statement.all(...values(params)) }];
    }
    const result = statement.run(...values(params));
    return [{ success: true, results: [], meta: { changes: Number(result.changes) } }];
  }

  async queryD1Batch(databaseId: string, batch: readonly { sql: string; params?: unknown[] }[]) {
    const results = [];
    for (const query of batch) {
      results.push(...(await this.queryD1(databaseId, query.sql, query.params)));
    }
    return results;
  }
}

const inventories: ReadonlyArray<{
  role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  table: TenantMigrationTableInventory;
  create: string;
  insert: string;
}> = [
  {
    role: 'tenant_core/default',
    table: {
      table: 'tenants',
      columns: [
        { name: 'id', primaryKeyPosition: 1 },
        { name: 'tenant_key', primaryKeyPosition: 0 },
        { name: 'name', primaryKeyPosition: 0 },
        { name: 'is_default', primaryKeyPosition: 0 },
        { name: 'default_tenant_guard', primaryKeyPosition: 0 },
      ],
      primaryKey: ['id'],
      ownership: { kind: 'tenant_row', column: 'id' },
      disposition: 'migrate',
      foreignKeys: [],
    },
    create: `CREATE TABLE tenants (id TEXT PRIMARY KEY, tenant_key TEXT NOT NULL, name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0, default_tenant_guard TEXT)`,
    insert: "INSERT INTO tenants VALUES ('tenant-a', 'tenant-key-a', 'Tenant A', 0, NULL)",
  },
  {
    role: 'tenant_core/users',
    table: {
      table: 'identity_accounts',
      columns: [
        { name: 'id', primaryKeyPosition: 1 },
        { name: 'tenant_id', primaryKeyPosition: 0 },
        { name: 'display_name', primaryKeyPosition: 0 },
      ],
      primaryKey: ['id'],
      ownership: { kind: 'tenant_column', column: 'tenant_id' },
      disposition: 'migrate',
      foreignKeys: [],
    },
    create:
      'CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, display_name TEXT NOT NULL)',
    insert: "INSERT INTO identity_accounts VALUES ('account-a', 'tenant-a', 'Account A')",
  },
  {
    role: 'tenant_pii',
    table: {
      table: 'users_pii',
      columns: [
        { name: 'id', primaryKeyPosition: 1 },
        { name: 'tenant_id', primaryKeyPosition: 0 },
        { name: 'email', primaryKeyPosition: 0 },
      ],
      primaryKey: ['id'],
      ownership: { kind: 'tenant_column', column: 'tenant_id' },
      disposition: 'migrate',
      foreignKeys: [],
    },
    create:
      'CREATE TABLE users_pii (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL)',
    insert: "INSERT INTO users_pii VALUES ('user-a', 'tenant-a', 'a@example.test')",
  },
];

describe('tenant placement migration verification and write fence', () => {
  let control: DatabaseSync;
  let physical: Map<string, DatabaseSync>;
  let reconciler: TenantPlacementMigrationReconciler;

  beforeEach(async () => {
    control = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      control.exec(sql);
    }
    control.exec('PRAGMA foreign_keys = ON');
    control.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state,
        resource_policy_json, created_at, updated_at
      ) VALUES (
        'env-test', 'test', 'urn:authrim:control:env-test', 'active',
        '{"maxConcurrentProvisioning":10,"maxReadySpares":10,"maxDbResources":100,"dailyDbCreateBudget":100,"targetAccountCount":100000}',
        1, 1
      );
      INSERT INTO control_residency_partitions (
        environment_id, residency_policy_id, residency_partition, status, created_at, updated_at
      ) VALUES ('env-test', 'default', 'jp', 'active', 1, 1);
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, completed_at, updated_at
      ) VALUES (
        'op-seed', 'env-test', 'tenant_shard_provision', 'op-seed',
        'succeeded', 'setup', 1, 1, 1, 1
      ), (
        'op-migration', 'env-test', 'tenant_placement_migration', 'op-migration',
        'running', 'admin', 1, 1, NULL, 1
      );
      INSERT INTO control_tenant_shard_assignments (
        environment_id, record_kind, tenant_id, data_role, residency_partition,
        shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
        source_operation_id, idempotency_key, activated_at, created_at, updated_at
      ) VALUES (
        'env-test', 'placement_policy', 'tenant-a', '__policy__', 'jp',
        '__policy__', 1, 'migrating', 'shared_pool', 'default',
        'tenant-create-a', 'tenant-create-a', 1, 1, 2
      );
    `);

    physical = new Map();
    const captureSql = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/ar-control/src/__tests__/fixtures/tenant-placement-migration-capture.sql'
      ),
      'utf8'
    );
    for (const [index, fixture] of inventories.entries()) {
      const sourceId = `source-db-${index}`;
      const targetId = `target-db-${index}`;
      const source = new DatabaseSync(':memory:');
      const target = new DatabaseSync(':memory:');
      source.exec(captureSql);
      source.exec(fixture.create);
      target.exec(fixture.create);
      source.exec(fixture.insert);
      target.exec(fixture.insert);
      physical.set(sourceId, source);
      physical.set(targetId, target);

      control
        .prepare(
          `INSERT INTO control_resources (
             resource_id, environment_id, resource_class, resource_kind, logical_id,
             deterministic_name, ownership_fingerprint, provisioning_state,
             origin_operation_id, provider_create_state, provider_resource_id,
             provider_name, provider_identity_checkpointed_at,
             observed_state, observed_at, created_at, updated_at
           ) VALUES (?, 'env-test', 'managed', 'd1', ?, ?, ?, 'active', 'op-seed',
                     'identified', ?, ?, 1, 'present', 1, 1, 1)`
        )
        .run(
          `source-desired-${index}`,
          `source-shard-${index}`,
          `source-shard-${index}-db`,
          `source-shard-${index}-owner`,
          sourceId,
          `source-shard-${index}-db`
        );
      control
        .prepare(
          `INSERT INTO control_tenant_shards (
             shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
             residency_policy_id, residency_partition, generation, logical_shard_id,
             binding_ref, desired_resource_id, status, capacity_initialized,
             allocation_status, created_at, updated_at
           ) VALUES (?, 'env-test', ?, 'shared_pool', NULL, 'default', 'jp', 1, ?, ?, ?,
                     'active', 1, 'open', 1, 1)`
        )
        .run(
          `source-shard-${index}`,
          fixture.role,
          `source-shard-${index}`,
          `TDB_SOURCE_${index}`,
          `source-desired-${index}`
        );
      control
        .prepare(
          `INSERT INTO control_tenant_shard_assignments (
             environment_id, record_kind, tenant_id, data_role, residency_policy_id,
             residency_partition, shard_id, assignment_generation, state,
             source_operation_id, is_write_primary, created_at, activated_at, updated_at
           ) VALUES ('env-test', 'shard_assignment', 'tenant-a', ?, 'default', 'jp', ?, 1, 'active',
                     'tenant-create-a', ?, 1, 1, 1)`
        )
        .run(fixture.role, `source-shard-${index}`, fixture.role === 'tenant_core/default' ? 1 : 0);
    }
    control.exec(`
      INSERT INTO control_tenant_allocations (
        allocation_id, environment_id, allocation_kind, tenant_id, account_key, data_role,
        residency_partition, shard_id, reservation_state, idempotency_key, route_generation,
        reserved_until, created_at, committed_at, updated_at
      ) VALUES (
        'default-allocation-a', 'env-test', 'tenant_default', 'tenant-a', NULL,
        'tenant_core/default', 'jp', 'source-shard-0', 'committed', 'default-allocation-a',
        1, 9999, 1, 1, 1
      ), (
        'account-users-a', 'env-test', 'account_route', 'tenant-a', 'digest-a',
        'tenant_core/users', 'jp', 'source-shard-1', 'committed',
        'tenant_core/users:account-a', 1, 9999, 1, 1, 1
      ), (
        'account-pii-a', 'env-test', 'account_route', 'tenant-a', 'digest-a',
        'tenant_pii', 'jp', 'source-shard-2', 'committed',
        'tenant_pii:account-a', 1, 9999, 1, 1, 1
      );
    `);

    const checkpointJson = JSON.stringify({
      phase: 'verifying',
      writeFenceState: 'inactive',
      inventoryDigest: 'a'.repeat(64),
      inventoryVerifiedAt: 1,
    });
    control.exec(`
      INSERT INTO control_tenant_placement_migrations (
        operation_id, environment_id, tenant_id, source_isolation_policy,
        target_isolation_policy, residency_policy_id, residency_partition,
        state, source_route_generation, target_route_generation,
        authoritative_checkpoint_json, created_at, updated_at
      ) VALUES (
        'op-migration', 'env-test', 'tenant-a', 'shared_pool', 'tenant_exclusive',
        'default', 'jp', 'verifying', 1, 2, '${checkpointJson}', 1, 1
      );
    `);

    const executor = new SqliteTransferExecutor(physical);
    for (const [index, fixture] of inventories.entries()) {
      control
        .prepare(
          `INSERT INTO control_resources (
             resource_id, environment_id, resource_class, resource_kind, logical_id,
             deterministic_name, ownership_fingerprint, provisioning_state,
             origin_operation_id, provider_create_state, provider_resource_id,
             provider_name, provider_identity_checkpointed_at,
             observed_state, observed_at, created_at, updated_at
           ) VALUES (?, 'env-test', 'managed', 'd1', ?, ?, ?, 'active', 'op-seed',
                     'identified', ?, ?, 2, 'present', 2, 2, 2)`
        )
        .run(
          `target-desired-${index}`,
          `target-shard-${index}`,
          `target-shard-${index}-db`,
          `target-shard-${index}-owner`,
          `target-db-${index}`,
          `target-shard-${index}-db`
        );
      control
        .prepare(
          `INSERT INTO control_tenant_shards (
             shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
             residency_policy_id, residency_partition, generation, logical_shard_id,
             binding_ref, desired_resource_id, status, capacity_initialized,
             allocation_status, created_at, updated_at
           ) VALUES (?, 'env-test', ?, 'dedicated_tenant', 'tenant-a', 'default', 'jp', 2, ?, ?, ?,
                     'active', 1, 'open', 2, 2)`
        )
        .run(
          `target-shard-${index}`,
          fixture.role,
          `target-shard-${index}`,
          `TDB_TARGET_${index}`,
          `target-desired-${index}`
        );
      control
        .prepare(
          `INSERT INTO control_tenant_shard_assignments (
             environment_id, record_kind, tenant_id, data_role, residency_policy_id,
             residency_partition, shard_id, assignment_generation, state,
             source_operation_id, is_write_primary, created_at, updated_at
           ) VALUES ('env-test', 'shard_assignment', 'tenant-a', ?, 'default', 'jp', ?, 2, 'pending',
                     'op-migration', 0, 2, 2)`
        )
        .run(fixture.role, `target-shard-${index}`);

      const inventoryJson = JSON.stringify([
        {
          table_name: fixture.table.table,
          ownership_kind: fixture.table.ownership.kind,
          disposition: 'migrate',
          primary_key_json: JSON.stringify(fixture.table.primaryKey),
          columns_json: JSON.stringify(fixture.table.columns),
          foreign_keys_json: '[]',
          ownership_json: JSON.stringify(fixture.table.ownership),
          columns_digest: 'b'.repeat(64),
          observed_at: 2,
        },
      ]);
      const cursorJson = JSON.stringify({
        substate: 'verifying',
        residencyPolicyId: 'default',
        residencyPartition: 'jp',
        captureFencingToken: 7,
        captureInstalledAt: 2,
        lastObservedSourceSequence: 0,
        lastAppliedSourceSequence: 0,
        rowCountsRecorded: true,
        tableCursor: {
          phase: 'preliminary',
          tableIndex: 0,
          cursor: null,
          rowCount: 0,
          checksum: '0'.repeat(64),
          baselineSequence: 0,
        },
      });
      control
        .prepare(
          `INSERT INTO control_tenant_placement_migration_shards (
             operation_id, environment_id, tenant_id, data_role,
             source_shard_id, source_assignment_generation,
             target_shard_id, target_assignment_generation, state, cursor_json,
             inventory_json, inventory_verified_at, created_at, updated_at
           ) VALUES (
             'op-migration', 'env-test', 'tenant-a', ?, ?, 1, ?, 2,
             'copying', ?, ?, 2, 2, 2
           )`
        )
        .run(
          fixture.role,
          `source-shard-${index}`,
          `target-shard-${index}`,
          cursorJson,
          inventoryJson
        );

      const plan = await buildTenantMigrationCapturePlan({
        operationId: 'op-migration',
        tenantId: 'tenant-a',
        tenantKey: 'tenant-key-a',
        sourceShardId: `source-shard-${index}`,
        migrationGeneration: 2,
        fencingToken: 7,
        inventory: [fixture.table],
        now: 2,
      });
      await executor.queryD1Batch(`source-db-${index}`, plan.install);
    }

    reconciler = new TenantPlacementMigrationReconciler(
      controlD1(control),
      {} as ControlService,
      executor,
      () => 100
    );
  });

  afterEach(() => {
    control.close();
    for (const database of physical.values()) database.close();
  });

  it('reaches cutover-ready only after all roles are verified and fenced', async () => {
    for (let index = 0; index < 20; index += 1) await reconciler.reconcile(1);

    const migRow = control
      .prepare(
        `SELECT state, authoritative_checkpoint_json
           FROM control_tenant_placement_migrations WHERE operation_id = 'op-migration'`
      )
      .get() as { state: string; authoritative_checkpoint_json: string };
    expect({
      migration_state: migRow.state,
      write_fence_state: parsePlacementMigrationCheckpoint(migRow.authoritative_checkpoint_json)
        .writeFenceState,
    }).toEqual({ migration_state: 'cutover_ready', write_fence_state: 'active' });

    const shardRows = control
      .prepare(
        `SELECT data_role, state, cursor_json, source_row_count, copied_row_count
           FROM control_tenant_placement_migration_shards ORDER BY data_role`
      )
      .all() as Array<{
      data_role: string;
      state: string;
      cursor_json: string;
      source_row_count: number;
      copied_row_count: number;
    }>;
    expect(
      shardRows.map((entry) => ({
        data_role: entry.data_role,
        shard_state: parsePlacementShardCursorEnvelope(entry.cursor_json).substate,
        source_row_count: entry.source_row_count,
        target_row_count: entry.copied_row_count,
      }))
    ).toEqual([
      {
        data_role: 'tenant_core/default',
        shard_state: 'write_fenced',
        source_row_count: 1,
        target_row_count: 1,
      },
      {
        data_role: 'tenant_core/users',
        shard_state: 'write_fenced',
        source_row_count: 1,
        target_row_count: 1,
      },
      {
        data_role: 'tenant_pii',
        shard_state: 'write_fenced',
        source_row_count: 1,
        target_row_count: 1,
      },
    ]);

    const ready = await new TenantPlacementMigrationService(controlD1(control), () => 109).get(
      'env-test',
      'op-migration'
    );
    expect(ready?.shards[0]).toMatchObject({
      sourceAssignmentGeneration: 1,
      target: {
        shardId: 'target-shard-0',
        assignmentGeneration: 2,
        routeGeneration: 2,
        bindingRef: 'TDB_TARGET_0',
        databaseId: 'target-db-0',
        databaseName: 'target-shard-0-db',
      },
    });
    expect(ready).toMatchObject({ routeCutoverStarted: false, canCancel: true });

    const migrationService = new TenantPlacementMigrationService(controlD1(control), () => 109);
    const routeCutover = await migrationService.beginRouteCutover('env-test', {
      operationId: 'op-migration',
      requestedById: 'admin-a',
      idempotencyKey: 'route-cutover-a',
    });
    expect(routeCutover).toMatchObject({ routeCutoverStarted: true, canCancel: false });
    expect(
      control
        .prepare(
          `SELECT event_type, actor_id, redacted_payload_json
             FROM control_audit_events
            WHERE operation_id = 'op-migration'
              AND event_type = 'tenant_placement_migration.route_cutover_started'`
        )
        .get()
    ).toEqual({
      event_type: 'tenant_placement_migration.route_cutover_started',
      actor_id: 'admin-a',
      redacted_payload_json: '{}',
    });

    const committed = await new TenantPlacementMigrationService(
      controlD1(control),
      () => 110
    ).commitCutover('env-test', {
      operationId: 'op-migration',
      requestedById: 'admin-a',
      idempotencyKey: 'cutover-a',
    });
    expect(committed).toMatchObject({ state: 'cutover_committed', canCancel: false });
    expect(
      control
        .prepare(
          `SELECT isolation_policy, assignment_generation, state
             FROM control_tenant_shard_assignments
            WHERE record_kind = 'placement_policy' AND tenant_id = 'tenant-a'`
        )
        .get()
    ).toEqual({
      isolation_policy: 'tenant_exclusive',
      assignment_generation: 2,
      state: 'active',
    });
    expect(
      control
        .prepare(
          `SELECT data_role, shard_id
             FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'
            ORDER BY data_role`
        )
        .all()
    ).toEqual([
      { data_role: 'tenant_core/users', shard_id: 'target-shard-1' },
      { data_role: 'tenant_pii', shard_id: 'target-shard-2' },
    ]);
    expect(
      control
        .prepare(
          `SELECT state, COUNT(*) AS count
             FROM control_tenant_shard_assignments
            WHERE record_kind = 'shard_assignment'
            GROUP BY state ORDER BY state`
        )
        .all()
    ).toEqual([
      { state: 'active', count: 3 },
      { state: 'draining', count: 3 },
    ]);

    const finalized = await new TenantPlacementMigrationService(controlD1(control), () => 111, {
      sourceD1: new SqliteTransferExecutor(physical),
    }).finalizeCutover('env-test', {
      operationId: 'op-migration',
      requestedById: 'admin-a',
      idempotencyKey: 'finalize-a',
    });
    expect(finalized).toMatchObject({
      state: 'source_quarantined',
      writeFenceState: 'released',
      routeCutoverStarted: false,
      canCancel: false,
    });
    expect(
      control
        .prepare(
          "SELECT COUNT(*) AS count FROM control_leases WHERE lease_kind = 'directory_rewrite'"
        )
        .get()
    ).toEqual({ count: 0 });

    const usersSource = required(physical.get('source-db-1'));
    expect(() =>
      usersSource
        .prepare("UPDATE identity_accounts SET display_name = 'blocked' WHERE id = 'account-a'")
        .run()
    ).toThrow('tenant_placement_migration_write_fenced');
    usersSource
      .prepare(
        "INSERT INTO identity_accounts VALUES ('account-b', 'tenant-b', 'Other tenant remains writable')"
      )
      .run();
    expect(
      usersSource.prepare("SELECT display_name FROM identity_accounts WHERE id = 'account-b'").get()
    ).toEqual({ display_name: 'Other tenant remains writable' });

    await expect(
      new TenantPlacementMigrationService(controlD1(control), () => 112).approvePurge('env-test', {
        operationId: 'op-migration',
        requestedById: 'admin-a',
        idempotencyKey: 'purge-too-early',
      })
    ).rejects.toThrow('control_tenant_placement_migration_purge_not_allowed');

    const purgeNow = 111 + TENANT_PLACEMENT_SOURCE_RETENTION_SECONDS + 1;
    const approved = await new TenantPlacementMigrationService(
      controlD1(control),
      () => purgeNow
    ).approvePurge('env-test', {
      operationId: 'op-migration',
      requestedById: 'admin-a',
      idempotencyKey: 'purge-a',
    });
    expect(approved).toMatchObject({ state: 'purge_pending', canApprovePurge: false });
    expect(
      control
        .prepare(
          `SELECT event_type, actor_type, actor_id, redacted_payload_json
             FROM control_audit_events
            WHERE event_type = 'tenant_placement_migration.source_purge_approved'`
        )
        .get()
    ).toEqual({
      event_type: 'tenant_placement_migration.source_purge_approved',
      actor_type: 'admin',
      actor_id: 'admin-a',
      redacted_payload_json: '{}',
    });

    const purgeReconciler = new TenantPlacementMigrationReconciler(
      controlD1(control),
      {} as ControlService,
      new SqliteTransferExecutor(physical),
      () => purgeNow + 1
    );
    for (let index = 0; index < 20; index += 1) await purgeReconciler.reconcile(1);

    expect(
      control
        .prepare(
          `SELECT state, completed_at
             FROM control_tenant_placement_migrations WHERE operation_id = 'op-migration'`
        )
        .get()
    ).toEqual({
      state: 'completed',
      completed_at: purgeNow + 1,
    });
    expect(
      control
        .prepare(
          `SELECT state, COUNT(*) AS count
             FROM control_tenant_placement_migration_shards GROUP BY state`
        )
        .get()
    ).toEqual({ state: 'source_retired', count: 3 });
    expect(
      control
        .prepare(
          `SELECT state, COUNT(*) AS count
             FROM control_tenant_shard_assignments
            WHERE record_kind = 'shard_assignment'
            GROUP BY state ORDER BY state`
        )
        .all()
    ).toEqual([
      { state: 'active', count: 3 },
      { state: 'retired', count: 3 },
    ]);
    expect(required(physical.get('source-db-0')).prepare('SELECT * FROM tenants').all()).toEqual(
      []
    );
    expect(
      usersSource.prepare('SELECT id, tenant_id FROM identity_accounts ORDER BY id').all()
    ).toEqual([{ id: 'account-b', tenant_id: 'tenant-b' }]);
    expect(required(physical.get('source-db-2')).prepare('SELECT * FROM users_pii').all()).toEqual(
      []
    );
    expect(required(physical.get('target-db-0')).prepare('SELECT id FROM tenants').all()).toEqual([
      { id: 'tenant-a' },
    ]);
    expect(
      control
        .prepare(
          `SELECT event_type, actor_type, actor_id, redacted_payload_json
             FROM control_audit_events
            WHERE event_type = 'tenant_placement_migration.source_purge_complete'`
        )
        .get()
    ).toEqual({
      event_type: 'tenant_placement_migration.source_purge_complete',
      actor_type: 'system',
      actor_id: 'control-worker',
      redacted_payload_json: '{}',
    });
  });

  it('rejects route cutover while another directory rewrite owns the environment lease', async () => {
    for (let index = 0; index < 20; index += 1) await reconciler.reconcile(1);
    await expect(
      new TenantPlacementMigrationService(controlD1(control), () => 109).commitCutover('env-test', {
        operationId: 'op-migration',
        requestedById: 'admin-a',
        idempotencyKey: 'cutover-without-route-lease',
      })
    ).rejects.toThrow('control_tenant_placement_migration_route_lease_required');
    control.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, updated_at
      ) VALUES (
        'lookup-rewrite', 'env-test', 'lookup_bucket_migration', 'lookup-rewrite',
        'running', 'scheduler', 1, 100, 100
      );
      INSERT INTO control_leases (
        environment_id, lease_kind, lease_key, operation_id, operation_kind, owner_id,
        fencing_token, checkpoint_json, lease_expires_at, mutation_started, updated_at
      ) VALUES (
        'env-test', 'directory_rewrite', 'singleton', 'lookup-rewrite',
        'lookup_bucket_migration', 'lookup-worker', 1, '{}', 500, 1, 100
      );
    `);

    await expect(
      new TenantPlacementMigrationService(controlD1(control), () => 109).beginRouteCutover(
        'env-test',
        {
          operationId: 'op-migration',
          requestedById: 'admin-a',
          idempotencyKey: 'route-cutover-conflict',
        }
      )
    ).rejects.toThrow('control_tenant_placement_migration_route_lease_conflict');
  });

  it('fails closed on a stable target mismatch before starting the write fence', async () => {
    required(physical.get('target-db-2'))
      .prepare("UPDATE users_pii SET email = 'wrong@example.test' WHERE id = 'user-a'")
      .run();

    for (let index = 0; index < 12; index += 1) await reconciler.reconcile(1);

    const migRow = control
      .prepare(
        `SELECT state, authoritative_checkpoint_json, last_error_code
           FROM control_tenant_placement_migrations WHERE operation_id = 'op-migration'`
      )
      .get() as {
      state: string;
      authoritative_checkpoint_json: string;
      last_error_code: string | null;
    };
    expect({
      migration_state: migRow.state,
      write_fence_state: parsePlacementMigrationCheckpoint(migRow.authoritative_checkpoint_json)
        .writeFenceState,
      last_error_code: migRow.last_error_code,
    }).toEqual({
      migration_state: 'blocked',
      write_fence_state: 'inactive',
      last_error_code: 'control_tenant_placement_verification_mismatch',
    });
  });
});
