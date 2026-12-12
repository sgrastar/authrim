import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { getControlStorageTopology } from '../storage-topology';

type SqliteValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqliteValue[]
  ) {}

  execute() {
    return {
      success: true,
      results: this.statement.all(...this.values),
      meta: { changes: 0 },
    };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...values: unknown[]): BoundStatement {
    return new BoundStatement(
      this.statement,
      values.map((value) => {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          value === null ||
          value instanceof Uint8Array
        ) {
          return value;
        }
        throw new Error('unsupported_test_sqlite_value');
      })
    );
  }
}

function d1(database: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return new PreparedStatement(database.prepare(sql));
    },
    async batch(statements: unknown[]) {
      return statements.map((statement) => {
        if (!(statement instanceof BoundStatement)) throw new Error('invalid_test_statement');
        return statement.execute();
      });
    },
  } as unknown as D1Database;
}

describe('Control storage topology', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec('PRAGMA foreign_keys = ON');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    const resourcePolicyJson = JSON.stringify({
      maxConcurrentProvisioning: 2,
      maxReadySpares: 1,
      maxDbResources: 100,
      dailyDbCreateBudget: 50,
      targetAccountCount: 500,
    });
    const capacityMetricsJson = JSON.stringify({
      observedAccountCount: 1,
      storageBytes: 4096,
    });
    database.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state,
        resource_policy_json, created_at, updated_at
      ) VALUES (
        'env-test', 'test', 'urn:authrim:control:env-test', 'active',
        '${resourcePolicyJson}', 1, 1
      );
      INSERT INTO control_residency_partitions (
        environment_id, residency_policy_id, residency_partition, status, created_at, updated_at
      ) VALUES ('env-test', 'default-policy', 'default', 'active', 1, 1);
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, started_at, completed_at, updated_at
      ) VALUES
        ('op-users', 'env-test', 'provision_shard', 'users', 'succeeded', 'setup', 1, 10, 11, 20, 20),
        ('op-lookup', 'env-test', 'provision_shard', 'lookup', 'succeeded', 'setup', 1, 12, 13, 21, 21),
        ('op-pending', 'env-test', 'provision_shard', 'pending', 'queued', 'scheduler', 0, 30, NULL, NULL, 30);
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, logical_id,
        resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
        desired_state, provisioning_state, origin_operation_id, create_started_at,
        observed_resource_id, provider_create_state, provider_resource_id, provider_name,
        provider_identity_checkpointed_at, observed_state, observed_spec_json, observed_at,
        created_at, updated_at
      ) VALUES
        ('desired-users', 'env-test', 'managed', 'd1', 'users-1', 'platform', NULL,
         'test-authrim-tenant-users-db-a', 'fingerprint', 'present', 'active',
         'op-users', 11, 'observed-users', 'identified', 'provider-users',
         'test-authrim-tenant-users-db-a', 20, 'present', '{}', 20, 10, 20),
        ('desired-lookup', 'env-test', 'managed', 'd1', 'lookup-1', 'platform', NULL,
         'test-authrim-lookup-db', 'fingerprint', 'present', 'active',
         'op-lookup', 13, 'observed-lookup', 'identified', 'provider-lookup',
         'test-authrim-lookup-db', 21, 'present', '{}', 21, 12, 21),
        ('desired-pending', 'env-test', 'managed', 'd1', 'pii-2', 'tenant', 'tenant-b',
         'test-authrim-tenant-pii-db-b', 'fingerprint', 'present', 'requested',
         'op-pending', NULL, NULL, 'not_started', NULL, NULL, NULL, NULL, NULL, NULL, 30, 30);
      INSERT INTO control_tenant_shards (
        shard_id, environment_id, data_role, residency_policy_id, residency_partition,
        generation, logical_shard_id, binding_ref, desired_resource_id,
        isolation_mode, owner_tenant_id, status,
        capacity_initialized, target_account_count, allocated_account_count,
        health_status, allocation_status, capacity_metrics_json, capacity_checked_at,
        created_at, updated_at
      ) VALUES
        ('shard-users', 'env-test', 'tenant_core/users', 'default-policy', 'default',
         1, 'users-1', 'TEST_USERS_1', 'desired-users', 'shared_pool', NULL, 'active',
         1, 500, 1, 'healthy', 'open', '${capacityMetricsJson}', 20, 10, 20),
        ('shard-pending', 'env-test', 'tenant_pii', 'default-policy', 'default',
         1, 'pii-2', 'TEST_PII_2', 'desired-pending', 'dedicated_tenant', 'tenant-b',
         'ready', 0, 500, 0, 'healthy', 'closed', '{}', NULL, 30, 30);
      INSERT INTO control_tenant_shard_assignments (
        environment_id, record_kind, tenant_id, data_role, residency_policy_id,
        residency_partition, shard_id, assignment_generation, state, isolation_policy,
        source_operation_id, idempotency_key, is_write_primary,
        created_at, activated_at, updated_at
      ) VALUES
        ('env-test', 'placement_policy', 'tenant-a', '__policy__', 'default-policy',
         'default', '__policy__', 1, 'active', 'shared_pool', 'op-users', 'tenant-a',
         0, 10, 20, 20),
        ('env-test', 'placement_policy', 'tenant-b', '__policy__', 'default-policy',
         'default', '__policy__', 1, 'provisioning', 'tenant_exclusive',
         'op-pending', 'tenant-b', 0, 30, NULL, 30),
        ('env-test', 'shard_assignment', 'tenant-a', 'tenant_core/users', 'default-policy',
         'default', 'shard-users', 1, 'active', NULL, 'op-users', NULL, 1, 20, 20, 20);
      INSERT INTO control_tenant_allocations (
        allocation_id, environment_id, allocation_kind, tenant_id, account_key, data_role,
        residency_partition, shard_id, reservation_state, idempotency_key,
        reserved_until, created_at, committed_at, updated_at
      ) VALUES (
        'allocation-a', 'env-test', 'account_route', 'tenant-a', '${'a'.repeat(64)}',
        'tenant_core/users', 'default', 'shard-users', 'committed', 'account-a',
        20, 20, 20, 20
      );
      INSERT INTO control_lookup_shards (
        lookup_shard_id, environment_id, residency_policy_id, residency_partition,
        lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
        capacity_weight, created_at, updated_at
      ) VALUES (
        'lookup-a', 'env-test', 'default-policy', 'default',
        'lookup:default-policy:default', 'TEST_LOOKUP_1',
        'desired-lookup', 'active', 1, 12, 21
      );
      INSERT INTO control_lookup_bucket_assignments (
        environment_id, virtual_bucket, lookup_shard_id, assignment_generation, state, updated_at
      ) VALUES ('env-test', 0, 'lookup-a', 1, 'active', 21);
      INSERT INTO control_coordination_state (
        scope_id, namespace, state_key, updated_at
      ) VALUES ('env-test', 'db_create_budget:0', 'op-pending', 30);
    `);
  });

  afterEach(() => database.close());

  it('returns redacted provider, tenant, capacity, spare, and operation aggregates', async () => {
    const topology = await getControlStorageTopology({
      database: d1(database),
      environmentId: 'env-test',
      generatedAt: 40,
      providerDatabases: [
        { uuid: 'provider-users', name: 'test-authrim-tenant-users-db-a', file_size: 4096 },
        { uuid: 'provider-lookup', name: 'test-authrim-lookup-db', file_size: 2048 },
        { uuid: 'platform-fixed', name: 'test-authrim-control-db', file_size: 1024 },
        { uuid: 'unrelated', name: 'other-authrim-control-db', file_size: 1024 },
      ],
    });

    expect(topology.summary).toEqual({
      providerInventoryAvailable: true,
      providerD1Count: 3,
      controlManagedD1Count: 3,
      tenantShardCount: 2,
      lookupShardCount: 1,
      activeTenantShardCount: 1,
      readySpareCount: 1,
      provisioningD1Count: 1,
      failedD1Count: 0,
      accountCount: 1,
      inFlightOperationCount: 1,
      blockedOperationCount: 0,
    });
    expect(topology.policy).toMatchObject({
      dailyD1CreateBudget: 50,
      dailyD1CreateUsed: 1,
      dailyD1CreateRemaining: 49,
    });
    expect(topology.tenants).toEqual([
      expect.objectContaining({ tenantId: 'tenant-a', accountCount: 1, assignedShardCount: 1 }),
      expect.objectContaining({ tenantId: 'tenant-b', accountCount: 0, assignedShardCount: 0 }),
    ]);
    expect(topology.tenantShards[0]).toMatchObject({
      shardId: 'shard-users',
      providerDatabaseId: 'provider-users',
      allocatedAccountCount: 1,
      activeAssignmentCount: 1,
    });
    expect(topology.lookupShards[0]).toMatchObject({
      lookupShardId: 'lookup-a',
      activeBucketCount: 1,
    });
    expect(topology.operations.map((operation) => operation.operationId)).toEqual([
      'op-pending',
      'op-lookup',
      'op-users',
    ]);
    expect(JSON.stringify(topology)).not.toContain('account_id_blind_digest');
    expect(JSON.stringify(topology)).not.toContain('idempotency_key');
  });

  it('keeps Control topology available when provider inventory is unavailable', async () => {
    const topology = await getControlStorageTopology({
      database: d1(database),
      environmentId: 'env-test',
      generatedAt: 40,
      providerDatabases: null,
    });

    expect(topology.summary.providerInventoryAvailable).toBe(false);
    expect(topology.summary.providerD1Count).toBeNull();
    expect(topology.providerDatabases).toEqual([]);
    expect(topology.summary.controlManagedD1Count).toBe(3);
  });

  it('keeps all-operation aggregates accurate when the recent table is capped at 100 rows', async () => {
    database.exec(
      `UPDATE control_environments
          SET resource_policy_json = '${JSON.stringify({
            maxConcurrentProvisioning: 2,
            maxReadySpares: 1,
            maxDbResources: 1000,
            dailyDbCreateBudget: 50,
            targetAccountCount: 500,
          })}'
        WHERE environment_id = 'env-test'`
    );
    const insertOperation = database.prepare(
      `INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, created_at, completed_at, updated_at
       ) VALUES (?, 'env-test', 'provision_shard', ?, 'succeeded', 'scheduler', 1, ?, ?, ?)`
    );
    const insertDesired = database.prepare(
      `INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, ownership_fingerprint, desired_state, provisioning_state,
         origin_operation_id, provider_create_state, provider_resource_id,
         provider_identity_checkpointed_at, created_at, updated_at
       ) VALUES (?, 'env-test', 'managed', 'd1', ?, ?, ?, 'present', 'ready', ?,
                 'identified', ?, ?, ?, ?)`
    );
    for (let index = 0; index < 100; index += 1) {
      const operationId = `op-new-${index}`;
      const desiredId = `desired-new-${index}`;
      const timestamp = 100 + index;
      insertOperation.run(operationId, `new-${index}`, timestamp, timestamp, timestamp);
      insertDesired.run(
        desiredId,
        `logical-new-${index}`,
        `test-authrim-new-${index}`,
        `fingerprint-${index}`,
        operationId,
        `database-new-${index}`,
        timestamp,
        timestamp,
        timestamp
      );
    }
    database.exec(
      `UPDATE control_operations
          SET status = 'blocked', last_error_code = 'control_d1_resource_limit',
              completed_at = 30, updated_at = 30
        WHERE operation_id = 'op-pending'`
    );

    const topology = await getControlStorageTopology({
      database: d1(database),
      environmentId: 'env-test',
      generatedAt: 300,
      providerDatabases: null,
    });

    expect(topology.operations).toHaveLength(100);
    expect(topology.operations.some((operation) => operation.operationId === 'op-pending')).toBe(
      false
    );
    expect(topology.summary.blockedOperationCount).toBe(1);
    expect(topology.summary.inFlightOperationCount).toBe(0);
    expect(topology.summary.provisioningD1Count).toBe(0);
  });
});
