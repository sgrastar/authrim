import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  ControlAccountAllocationService,
  D1AccountAllocationRepository,
} from '../account-allocation';
import { D1ControlRepository } from '../repository';
import { TenantDefaultAllocationService } from '../tenant-default-allocation';

type SqliteValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqliteValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>() {
    return {
      success: true,
      results: this.statement.all(...this.values) as T[],
      meta: { changes: 0 },
    };
  }

  async run() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }

  executeRun() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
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

interface D1TestObserver {
  batchErrors: unknown[];
  preparedSql: string[];
}

function d1(database: DatabaseSync, observer?: D1TestObserver): D1Database {
  const binding = {
    prepare(sql: string) {
      observer?.preparedSql.push(sql);
      return new PreparedStatement(database.prepare(sql));
    },
    withSession() {
      return binding;
    },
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
        observer?.batchErrors.push(error);
        throw error;
      }
    },
  };
  return binding as unknown as D1Database;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-a',
    accountIdBlindDigest: 'a'.repeat(64),
    residencyPolicyId: 'default-policy',
    residencyPartition: 'default',
    idempotencyKey: 'create-account-a',
    dataRoles: ['tenant_core/users', 'tenant_pii'],
    ...overrides,
  };
}

describe('account route allocation', () => {
  let database: DatabaseSync;
  let service: ControlAccountAllocationService;
  let d1Observer: D1TestObserver;

  beforeEach(() => {
    database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    database.exec('PRAGMA foreign_keys = ON');
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state,
         resource_policy_json, created_at, updated_at
       ) VALUES (
         'env-test', 'test', 'urn:authrim:control:env-test', 'active',
         '{"maxConcurrentProvisioning":2,"maxReadySpares":2,"maxDbResources":100,"dailyDbCreateBudget":20,"targetAccountCount":100000}',
         1, 1
       );
       INSERT INTO control_residency_partitions (
         environment_id, residency_policy_id, residency_partition, status, created_at, updated_at
       ) VALUES ('env-test', 'default-policy', 'default', 'active', 1, 1);
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, created_at, completed_at, updated_at
       ) VALUES (
         'op-seed', 'env-test', 'provision_shard', 'seed-shards', 'succeeded',
         'setup', 1, 1, 1, 1
       );

       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, ownership_fingerprint, provisioning_state,
         origin_operation_id, desired_spec_json, provider_create_state,
         provider_resource_id, provider_identity_checkpointed_at,
         observed_state, observed_at, created_at, updated_at
       ) VALUES
         ('resource-users-a', 'env-test', 'managed', 'd1', 'users-a', 'users-a', 'fp-users-a', 'ready', 'op-seed', '{}', 'identified', 'database-users-a', 1, 'present', 1, 1, 1),
         ('resource-users-b', 'env-test', 'managed', 'd1', 'users-b', 'users-b', 'fp-users-b', 'ready', 'op-seed', '{}', 'identified', 'database-users-b', 1, 'present', 1, 1, 1),
         ('resource-pii-a', 'env-test', 'managed', 'd1', 'pii-a', 'pii-a', 'fp-pii-a', 'ready', 'op-seed', '{}', 'identified', 'database-pii-a', 1, 'present', 1, 1, 1),
         ('resource-pii-b', 'env-test', 'managed', 'd1', 'pii-b', 'pii-b', 'fp-pii-b', 'ready', 'op-seed', '{}', 'identified', 'database-pii-b', 1, 'present', 1, 1, 1),
         ('resource-default-a', 'env-test', 'managed', 'd1', 'default-a', 'default-a', 'fp-default-a', 'ready', 'op-seed', '{}', 'identified', 'database-default-a', 1, 'present', 1, 1, 1);

       INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
         residency_policy_id, residency_partition, generation, logical_shard_id,
         binding_ref, desired_resource_id, status, capacity_initialized,
         target_account_count, allocated_account_count, health_status, allocation_status,
         created_at, updated_at
       ) VALUES
         ('users-a', 'env-test', 'tenant_core/users', 'shared_pool', NULL, 'default-policy', 'default', 3,
          'users-a', 'TDB_USERS_A', 'resource-users-a', 'active', 1, 100, 50, 'healthy', 'open', 1, 1),
         ('users-b', 'env-test', 'tenant_core/users', 'shared_pool', NULL, 'default-policy', 'default', 4,
          'users-b', 'TDB_USERS_B', 'resource-users-b', 'active', 1, 100, 10, 'healthy', 'open', 1, 1),
         ('pii-a', 'env-test', 'tenant_pii', 'shared_pool', NULL, 'default-policy', 'default', 5,
          'pii-a', 'TDB_PII_A', 'resource-pii-a', 'active', 1, 10, 1, 'healthy', 'open', 1, 1),
         ('pii-b', 'env-test', 'tenant_pii', 'shared_pool', NULL, 'default-policy', 'default', 6,
          'pii-b', 'TDB_PII_B', 'resource-pii-b', 'active', 1, 100, 20, 'healthy', 'open', 1, 1),
         ('default-a', 'env-test', 'tenant_core/default', 'shared_pool', NULL, 'default-policy', 'default', 7,
          'default-a', 'TDB_DEFAULT_A', 'resource-default-a', 'active', 1, 100, 0, 'healthy', 'open', 1, 1);

       INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_partition,
         shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
         source_operation_id, idempotency_key, activated_at, created_at, updated_at
       ) VALUES
         ('env-test', 'placement_policy', 'tenant-a', '__policy__', 'default',
          '__policy__', 1, 'active', 'shared_pool', 'default-policy',
          'tenant-create-a', 'tenant-placement-a', 1, 1, 1),
         ('env-test', 'placement_policy', 'tenant-b', '__policy__', 'default',
          '__policy__', 1, 'active', 'shared_pool', 'default-policy',
          'tenant-create-b', 'tenant-placement-b', 1, 1, 1);

       INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_policy_id, residency_partition,
         shard_id, assignment_generation, state, source_operation_id, is_write_primary,
         created_at, activated_at, updated_at
       ) VALUES
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_core/users', 'default-policy', 'default',
          'users-a', 1, 'active', 'tenant-create-a', 0, 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_core/users', 'default-policy', 'default',
          'users-b', 2, 'active', 'tenant-expand-a-users', 0, 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_pii', 'default-policy', 'default',
          'pii-a', 1, 'active', 'tenant-create-a', 0, 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_pii', 'default-policy', 'default',
          'pii-b', 2, 'active', 'tenant-expand-a-pii', 0, 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_core/default', 'default-policy', 'default',
          'default-a', 1, 'active', 'tenant-create-a', 1, 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-b', 'tenant_core/default', 'default-policy', 'default',
          'default-a', 1, 'active', 'tenant-create-b', 1, 1, 1, 1);`
    );
    d1Observer = { batchErrors: [], preparedSql: [] };
    service = new ControlAccountAllocationService(
      new D1AccountAllocationRepository(d1(database, d1Observer)),
      () => 100
    );
  });

  afterEach(() => database.close());

  it('selects the least-loaded eligible shard independently per data role', async () => {
    const result = await service.allocate(request(), 'env-test');
    expect(result.targets[0].allocationId).toMatch(/^allocation_[a-f0-9]{32}$/u);
    expect(result.targets[1].allocationId).toMatch(/^allocation_[a-f0-9]{32}$/u);
    expect(result).toEqual({
      tenantId: 'tenant-a',
      residencyPolicyId: 'default-policy',
      targets: [
        {
          allocationId: result.targets[0].allocationId,
          dataRole: 'tenant_core/users',
          residencyPartition: 'default',
          shardId: 'users-b',
          bindingRef: 'TDB_USERS_B',
          routeGeneration: 4,
        },
        {
          allocationId: result.targets[1].allocationId,
          dataRole: 'tenant_pii',
          residencyPartition: 'default',
          shardId: 'pii-a',
          bindingRef: 'TDB_PII_A',
          routeGeneration: 5,
        },
      ],
    });
  });

  it('never selects a less-loaded shard outside the tenant assigned set', async () => {
    database.exec(
      `DELETE FROM control_tenant_shard_assignments
        WHERE environment_id = 'env-test' AND record_kind = 'shard_assignment'
          AND tenant_id = 'tenant-a'
          AND data_role = 'tenant_core/users' AND shard_id = 'users-b'`
    );

    const result = await service.allocate(
      request({
        accountIdBlindDigest: 'c'.repeat(64),
        idempotencyKey: 'create-account-assigned-set',
        dataRoles: ['tenant_core/users'],
      }),
      'env-test'
    );

    expect(result.targets).toEqual([
      expect.objectContaining({
        dataRole: 'tenant_core/users',
        shardId: 'users-a',
        routeGeneration: 3,
      }),
    ]);
  });

  it('assigns a ready shared spare at the headroom threshold before capacity is exhausted', async () => {
    database.exec(
      `DELETE FROM control_tenant_shard_assignments
        WHERE environment_id = 'env-test' AND record_kind = 'shard_assignment'
          AND tenant_id = 'tenant-a'
          AND ((data_role = 'tenant_core/users' AND shard_id = 'users-b')
            OR (data_role = 'tenant_pii' AND shard_id = 'pii-b'));
       INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_policy_id, residency_partition,
         shard_id, assignment_generation, state, source_operation_id,
         created_at, activated_at, updated_at
       ) VALUES (
         'env-test', 'shard_assignment', 'tenant-b', 'tenant_core/users', 'default-policy', 'default',
         'users-a', 1, 'active', 'tenant-create-b', 1, 1, 1
       );
       UPDATE control_tenant_shards SET allocated_account_count = 80 WHERE shard_id = 'users-a';
       UPDATE control_tenant_shards SET allocated_account_count = 8 WHERE shard_id = 'pii-a';
       UPDATE control_tenant_shards
          SET status = 'ready', capacity_initialized = 0, allocation_status = 'closed',
              allocated_account_count = 0
        WHERE shard_id IN ('users-b', 'pii-b');`
    );

    const threshold = await service.allocate(
      request({
        accountIdBlindDigest: 'd'.repeat(64),
        idempotencyKey: 'create-account-threshold',
      }),
      'env-test'
    );
    expect(threshold.targets).toEqual([
      expect.objectContaining({ dataRole: 'tenant_core/users', shardId: 'users-a' }),
      expect.objectContaining({ dataRole: 'tenant_pii', shardId: 'pii-a' }),
    ]);
    expect(
      database
        .prepare(
          `SELECT shard_id, status, allocation_status
             FROM control_tenant_shards
            WHERE shard_id IN ('users-a', 'users-b', 'pii-a', 'pii-b')
            ORDER BY shard_id`
        )
        .all()
    ).toEqual([
      { shard_id: 'pii-a', status: 'active', allocation_status: 'soft_closed' },
      { shard_id: 'pii-b', status: 'active', allocation_status: 'open' },
      { shard_id: 'users-a', status: 'active', allocation_status: 'soft_closed' },
      { shard_id: 'users-b', status: 'active', allocation_status: 'open' },
    ]);
    expect(
      database
        .prepare(
          `SELECT data_role, shard_id, assignment_generation, source_operation_id
             FROM control_tenant_shard_assignments
            WHERE environment_id = 'env-test' AND record_kind = 'shard_assignment'
              AND tenant_id = 'tenant-a'
              AND shard_id IN ('users-b', 'pii-b')
            ORDER BY data_role`
        )
        .all()
    ).toEqual([
      {
        data_role: 'tenant_core/users',
        shard_id: 'users-b',
        assignment_generation: 2,
        source_operation_id: 'op-seed',
      },
      {
        data_role: 'tenant_pii',
        shard_id: 'pii-b',
        assignment_generation: 2,
        source_operation_id: 'op-seed',
      },
    ]);
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count
             FROM control_tenant_shard_assignments
            WHERE environment_id = 'env-test' AND record_kind = 'shard_assignment'
              AND tenant_id = 'tenant-b'
              AND shard_id IN ('users-b', 'pii-b')`
        )
        .get()
    ).toEqual({ count: 0 });

    const afterThreshold = await service.allocate(
      request({
        accountIdBlindDigest: 'e'.repeat(64),
        idempotencyKey: 'create-account-after-threshold',
      }),
      'env-test'
    );
    expect(afterThreshold.targets).toEqual([
      expect.objectContaining({ dataRole: 'tenant_core/users', shardId: 'users-b' }),
      expect.objectContaining({ dataRole: 'tenant_pii', shardId: 'pii-b' }),
    ]);
    expect(d1Observer.batchErrors).toEqual([]);
  });

  it('assigns only a same-owner exclusive spare at the headroom threshold', async () => {
    database.exec(
      `INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_partition,
         shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
         source_operation_id, idempotency_key, activated_at, created_at, updated_at
       ) VALUES
         ('env-test', 'placement_policy', 'tenant-exclusive', '__policy__', 'default',
          '__policy__', 1, 'active', 'tenant_exclusive', 'default-policy',
          'tenant-create-exclusive', 'tenant-placement-exclusive', 1, 1, 1),
         ('env-test', 'placement_policy', 'tenant-other', '__policy__', 'default',
          '__policy__', 1, 'active', 'tenant_exclusive', 'default-policy',
          'tenant-create-other', 'tenant-placement-other', 1, 1, 1);
       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
         provisioning_state, origin_operation_id, desired_spec_json, provider_create_state,
         provider_resource_id, provider_identity_checkpointed_at,
         observed_state, observed_at, created_at, updated_at
       ) VALUES
         ('resource-exclusive-users-a', 'env-test', 'managed', 'd1', 'exclusive-users-a',
          'tenant', 'tenant-exclusive', 'exclusive-users-a', 'fp-exclusive-users-a',
          'ready', 'op-seed', '{}', 'identified', 'database-exclusive-users-a', 1, 'present', 1, 1, 1),
         ('resource-exclusive-users-b', 'env-test', 'managed', 'd1', 'exclusive-users-b',
          'tenant', 'tenant-exclusive', 'exclusive-users-b', 'fp-exclusive-users-b',
          'ready', 'op-seed', '{}', 'identified', 'database-exclusive-users-b', 1, 'present', 1, 1, 1),
         ('resource-other-users', 'env-test', 'managed', 'd1', 'other-users',
          'tenant', 'tenant-other', 'other-users', 'fp-other-users',
          'ready', 'op-seed', '{}', 'identified', 'database-other-users', 1, 'present', 1, 1, 1);
       INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
         residency_policy_id, residency_partition, generation, logical_shard_id,
         binding_ref, desired_resource_id, status, capacity_initialized,
         target_account_count, allocated_account_count, health_status, allocation_status,
         created_at, updated_at
       ) VALUES
         ('exclusive-users-a', 'env-test', 'tenant_core/users', 'dedicated_tenant', 'tenant-exclusive',
          'default-policy', 'default', 8, 'exclusive-users-a', 'TDB_EXCLUSIVE_USERS_A',
          'resource-exclusive-users-a', 'active', 1, 100, 80, 'healthy', 'open', 1, 1),
         ('exclusive-users-b', 'env-test', 'tenant_core/users', 'dedicated_tenant', 'tenant-exclusive',
          'default-policy', 'default', 9, 'exclusive-users-b', 'TDB_EXCLUSIVE_USERS_B',
          'resource-exclusive-users-b', 'ready', 0, 100, 0, 'healthy', 'closed', 1, 1),
         ('other-users', 'env-test', 'tenant_core/users', 'dedicated_tenant', 'tenant-other',
          'default-policy', 'default', 10, 'other-users', 'TDB_OTHER_USERS',
          'resource-other-users', 'ready', 0, 100, 0, 'healthy', 'closed', 1, 1);
       INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_policy_id, residency_partition,
         shard_id, assignment_generation, state, source_operation_id,
         created_at, activated_at, updated_at
       ) VALUES (
         'env-test', 'shard_assignment', 'tenant-exclusive', 'tenant_core/users',
         'default-policy', 'default', 'exclusive-users-a', 1, 'active',
         'tenant-create-exclusive', 1, 1, 1
       );`
    );

    const threshold = await service.allocate(
      request({
        tenantId: 'tenant-exclusive',
        accountIdBlindDigest: 'f'.repeat(64),
        idempotencyKey: 'create-exclusive-threshold',
        dataRoles: ['tenant_core/users'],
      }),
      'env-test'
    );
    expect(threshold.targets).toEqual([
      expect.objectContaining({ dataRole: 'tenant_core/users', shardId: 'exclusive-users-a' }),
    ]);
    expect(
      database
        .prepare(
          `SELECT shard_id, assignment_generation
             FROM control_tenant_shard_assignments
            WHERE environment_id = 'env-test' AND record_kind = 'shard_assignment'
              AND tenant_id = 'tenant-exclusive'
            ORDER BY assignment_generation`
        )
        .all()
    ).toEqual([
      { shard_id: 'exclusive-users-a', assignment_generation: 1 },
      { shard_id: 'exclusive-users-b', assignment_generation: 2 },
    ]);
  });

  it('coexists with exclusive tenants and rejects wrong-owner allocation', async () => {
    database.exec(
      `INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_partition,
         shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
         source_operation_id, idempotency_key, activated_at, created_at, updated_at
       ) VALUES (
         'env-test', 'placement_policy', 'tenant-exclusive', '__policy__', 'default',
         '__policy__', 1, 'active', 'tenant_exclusive', 'default-policy',
         'tenant-create-exclusive', 'tenant-placement-exclusive', 1, 1, 1
       );
       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
         provisioning_state, origin_operation_id, desired_spec_json, provider_create_state,
         provider_resource_id, provider_identity_checkpointed_at,
         observed_state, observed_at, created_at, updated_at
       ) VALUES (
         'resource-exclusive-users', 'env-test', 'managed', 'd1', 'exclusive-users',
         'tenant', 'tenant-exclusive', 'exclusive-users', 'fp-exclusive-users',
         'ready', 'op-seed', '{}', 'identified', 'database-exclusive-users', 1, 'present', 1, 1, 1
       );
       INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
         residency_policy_id, residency_partition, generation, logical_shard_id,
         binding_ref, desired_resource_id, status, capacity_initialized,
         target_account_count, allocated_account_count, health_status, allocation_status,
         created_at, updated_at
       ) VALUES (
         'exclusive-users', 'env-test', 'tenant_core/users', 'dedicated_tenant', 'tenant-exclusive',
         'default-policy', 'default', 8, 'exclusive-users', 'TDB_EXCLUSIVE_USERS',
         'resource-exclusive-users', 'active', 1, 100, 0, 'healthy', 'open', 1, 1
       );
       INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_policy_id, residency_partition,
         shard_id, assignment_generation, state, source_operation_id,
         created_at, activated_at, updated_at
       ) VALUES
         ('env-test', 'shard_assignment', 'tenant-exclusive', 'tenant_core/users', 'default-policy',
          'default', 'exclusive-users', 1, 'active', 'tenant-create-exclusive', 1, 1, 1),
         ('env-test', 'shard_assignment', 'tenant-a', 'tenant_core/users', 'default-policy',
          'default', 'exclusive-users', 3, 'active', 'wrong-owner', 1, 1, 1);
       UPDATE control_tenant_shards
          SET allocation_status = 'closed'
        WHERE shard_id IN ('users-a', 'users-b');`
    );

    expect(() =>
      database.exec(
        `INSERT INTO control_tenant_shards (
           shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
           residency_policy_id, residency_partition, generation, logical_shard_id,
           binding_ref, desired_resource_id, status, created_at, updated_at
         ) VALUES (
           'invalid-dedicated', 'env-test', 'tenant_core/users', 'dedicated_tenant', NULL,
           'default-policy', 'default', 99, 'invalid-dedicated', 'TDB_INVALID',
           'resource-exclusive-users', 'active', 1, 1
         )`
      )
    ).toThrow();

    await expect(
      service.allocate(request({ dataRoles: ['tenant_core/users'] }), 'env-test')
    ).rejects.toThrow('control_account_allocation_capacity_unavailable');

    await expect(
      service.allocate(
        request({
          tenantId: 'tenant-exclusive',
          accountIdBlindDigest: '9'.repeat(64),
          idempotencyKey: 'exclusive-ok',
          dataRoles: ['tenant_core/users'],
        }),
        'env-test'
      )
    ).resolves.toMatchObject({
      targets: [expect.objectContaining({ shardId: 'exclusive-users' })],
    });
  });

  it('adopts a response-loss retry without incrementing capacity twice', async () => {
    const first = await service.allocate(request(), 'env-test');
    const second = await service.allocate(request(), 'env-test');
    expect(second).toEqual(first);
    expect(
      database
        .prepare(
          `SELECT shard_id, allocated_account_count FROM control_tenant_shards
            WHERE shard_id IN ('users-b', 'pii-a') ORDER BY shard_id`
        )
        .all()
    ).toEqual([
      { shard_id: 'pii-a', allocated_account_count: 2 },
      { shard_id: 'users-b', allocated_account_count: 11 },
    ]);
    expect(database.prepare(`SELECT COUNT(*) AS count FROM control_audit_events`).get()).toEqual({
      count: 2,
    });
    const forecasts = database
      .prepare(
        `SELECT projection_key, payload_json
           FROM control_governance_projections
          WHERE projection_kind = 'account_scale_out_forecast'
          ORDER BY projection_key`
      )
      .all() as Array<{ projection_key: string; payload_json: string }>;
    expect(
      forecasts.map((entry) => {
        const payload = JSON.parse(entry.payload_json) as {
          dataRole: string;
          successfulAllocationCount: number;
        };
        return {
          data_role: payload.dataRole,
          successful_allocation_count: payload.successfulAllocationCount,
        };
      })
    ).toEqual([
      { data_role: 'tenant_core/users', successful_allocation_count: 1 },
      { data_role: 'tenant_pii', successful_allocation_count: 1 },
    ]);
  });

  it('commits both account route reservations atomically and replays idempotently', async () => {
    const allocated = await service.allocate(request(), 'env-test');
    const committed = await service.commit(request(), 'env-test');
    expect(committed).toEqual(allocated);
    expect(await service.commit(request(), 'env-test')).toEqual(committed);
    expect(
      database
        .prepare(
          `SELECT data_role, reservation_state, committed_at
             FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'
            ORDER BY data_role`
        )
        .all()
    ).toEqual([
      {
        data_role: 'tenant_core/users',
        reservation_state: 'committed',
        committed_at: 100,
      },
      { data_role: 'tenant_pii', reservation_state: 'committed', committed_at: 100 },
    ]);
    expect(database.prepare(`SELECT COUNT(*) AS count FROM control_audit_events`).get()).toEqual({
      count: 4,
    });
  });

  it('releases both uncommitted reservations atomically and restores capacity once', async () => {
    await service.allocate(request(), 'env-test');

    await service.release(request(), 'env-test');
    await service.release(request(), 'env-test');

    expect(
      database
        .prepare(
          `SELECT data_role, reservation_state, released_at
             FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'
            ORDER BY data_role`
        )
        .all()
    ).toEqual([
      {
        data_role: 'tenant_core/users',
        reservation_state: 'released',
        released_at: 100,
      },
      { data_role: 'tenant_pii', reservation_state: 'released', released_at: 100 },
    ]);
    expect(
      database
        .prepare(
          `SELECT shard_id, allocated_account_count FROM control_tenant_shards
            WHERE shard_id IN ('users-b', 'pii-a') ORDER BY shard_id`
        )
        .all()
    ).toEqual([
      { shard_id: 'pii-a', allocated_account_count: 1 },
      { shard_id: 'users-b', allocated_account_count: 10 },
    ]);
    expect(database.prepare(`SELECT COUNT(*) AS count FROM control_audit_events`).get()).toEqual({
      count: 4,
    });
    await expect(service.commit(request(), 'env-test')).rejects.toThrow(
      'control_account_allocation_commit_not_found'
    );
    await expect(service.allocate(request(), 'env-test')).rejects.toThrow(
      'control_account_allocation_idempotency_conflict'
    );
  });

  it('refuses to release committed account routes', async () => {
    await service.allocate(request(), 'env-test');
    await service.commit(request(), 'env-test');

    await expect(service.release(request(), 'env-test')).rejects.toThrow(
      'control_account_allocation_release_committed'
    );
  });

  it('fails closed when an account route commit does not match the reservation idempotency key', async () => {
    await service.allocate(request(), 'env-test');
    await expect(
      service.commit(request({ idempotencyKey: 'different-account-operation' }), 'env-test')
    ).rejects.toThrow('control_account_allocation_commit_not_found');
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route' AND reservation_state = 'committed'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('rejects idempotency reuse for another blind account digest', async () => {
    await service.allocate(request(), 'env-test');
    await expect(
      service.allocate(request({ accountIdBlindDigest: 'b'.repeat(64) }), 'env-test')
    ).rejects.toThrow('control_account_allocation_idempotency_conflict');
  });

  it('fails closed when no active healthy shard has capacity', async () => {
    database.exec(
      `UPDATE control_tenant_shards
          SET allocation_status = 'closed'
        WHERE shard_id IN ('users-a', 'users-b')`
    );
    await expect(
      service.allocate(request({ dataRoles: ['tenant_core/users'] }), 'env-test')
    ).rejects.toThrow('control_account_allocation_capacity_unavailable');
    await expect(
      service.tryAllocate(request({ dataRoles: ['tenant_core/users'] }), 'env-test')
    ).resolves.toEqual({ state: 'capacity_unavailable' });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('returns capacity unavailable without a D1 exception or partial role and retries cleanly', async () => {
    database.exec(
      `UPDATE control_tenant_shards
          SET allocation_status = 'closed'
        WHERE shard_id IN ('pii-a', 'pii-b')`
    );

    await expect(service.allocate(request(), 'env-test')).rejects.toThrow(
      'control_account_allocation_capacity_unavailable'
    );
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'`
        )
        .get()
    ).toEqual({ count: 0 });
    expect(
      database
        .prepare(
          `SELECT shard_id, allocated_account_count FROM control_tenant_shards
            WHERE shard_id IN ('users-a', 'users-b') ORDER BY shard_id`
        )
        .all()
    ).toEqual([
      { shard_id: 'users-a', allocated_account_count: 50 },
      { shard_id: 'users-b', allocated_account_count: 10 },
    ]);
    expect(database.prepare(`SELECT COUNT(*) AS count FROM control_audit_events`).get()).toEqual({
      count: 0,
    });
    expect(d1Observer.batchErrors).toEqual([]);
    expect(d1Observer.preparedSql.join('\n')).not.toContain('capacity_guard');

    database.exec(
      `UPDATE control_tenant_shards
          SET allocation_status = 'open'
        WHERE shard_id IN ('pii-a', 'pii-b')`
    );
    await expect(service.allocate(request(), 'env-test')).resolves.toMatchObject({
      targets: [
        { dataRole: 'tenant_core/users', shardId: 'users-b' },
        { dataRole: 'tenant_pii', shardId: 'pii-a' },
      ],
    });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_tenant_allocations
            WHERE allocation_kind = 'account_route'`
        )
        .get()
    ).toEqual({ count: 2 });
  });

  it('rejects a second idempotency key for an existing blind account', async () => {
    await service.allocate(request(), 'env-test');

    await expect(
      service.allocate(request({ idempotencyKey: 'different-account-operation' }), 'env-test')
    ).rejects.toThrow('control_account_allocation_idempotency_conflict');
  });

  it('rejects malformed or duplicate role requests without reflecting blind input', async () => {
    await expect(
      service.allocate(request({ accountIdBlindDigest: 'raw-account-id' }), 'env-test')
    ).rejects.toThrow('invalid_account_id_blind_digest');
    await expect(
      service.allocate(
        request({ dataRoles: ['tenant_core/users', 'tenant_core/users'] }),
        'env-test'
      )
    ).rejects.toThrow('invalid_account_route_data_roles');
  });

  it('reserves, commits, and replays one sticky tenant default route', async () => {
    const allocations = new TenantDefaultAllocationService(d1(database), () => 100);
    const request = {
      tenantId: 'tenant-a',
      residencyPolicyId: 'default-policy',
      residencyPartition: 'default',
      idempotencyKey: 'tenant-a-default-route',
    };

    const reserved = await allocations.reserve(request, 'env-test');
    expect(await allocations.reserve(request, 'env-test')).toEqual(reserved);
    expect(reserved).toMatchObject({
      tenantId: 'tenant-a',
      state: 'reserved',
      target: {
        shardId: 'default-a',
        bindingRef: 'TDB_DEFAULT_A',
        databaseId: 'database-default-a',
        routeGeneration: 7,
      },
    });
    expect(
      database
        .prepare(
          `SELECT allocated_account_count FROM control_tenant_shards WHERE shard_id = 'default-a'`
        )
        .get()
    ).toEqual({ allocated_account_count: 1 });

    const committed = await allocations.mutate(
      { allocationId: reserved.allocationId },
      'env-test',
      'commit'
    );
    expect(committed.state).toBe('committed');
    expect(
      await allocations.mutate({ allocationId: reserved.allocationId }, 'env-test', 'release')
    ).toEqual(committed);
  });

  it('releases an uncommitted tenant default reservation and restores capacity once', async () => {
    const allocations = new TenantDefaultAllocationService(d1(database), () => 100);
    const reserved = await allocations.reserve(
      {
        tenantId: 'tenant-b',
        residencyPolicyId: 'default-policy',
        residencyPartition: 'default',
        idempotencyKey: 'tenant-b-default-route',
      },
      'env-test'
    );

    const released = await allocations.mutate(
      { allocationId: reserved.allocationId },
      'env-test',
      'release'
    );
    expect(released.state).toBe('released');
    expect(
      await allocations.mutate({ allocationId: reserved.allocationId }, 'env-test', 'release')
    ).toEqual(released);
    expect(
      database
        .prepare(
          `SELECT allocated_account_count FROM control_tenant_shards WHERE shard_id = 'default-a'`
        )
        .get()
    ).toEqual({ allocated_account_count: 0 });

    const reservedAgain = await allocations.reserve(
      {
        tenantId: 'tenant-b',
        residencyPolicyId: 'default-policy',
        residencyPartition: 'default',
        idempotencyKey: 'tenant-b-default-route-retry',
      },
      'env-test'
    );
    expect(reservedAgain.state).toBe('reserved');
    expect(
      database
        .prepare(
          `SELECT allocated_account_count FROM control_tenant_shards WHERE shard_id = 'default-a'`
        )
        .get()
    ).toEqual({ allocated_account_count: 1 });
  });

  it('blocks account and tenant default allocations while shard is quarantined', async () => {
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, updated_at
      ) VALUES ('op-quarantine', 'env-test', 'quarantine_shard', 'quarantine-a', 'running', 'admin', 1, 1, 1);
      INSERT INTO control_operation_targets (
        operation_id, target_kind, target_key, environment_id, subject_id, status, created_at, updated_at
      ) VALUES
        ('op-quarantine', 'shard_quarantine', 'users-b', 'env-test', 'users-b', 'quarantined', 1, 1),
        ('op-quarantine', 'shard_quarantine', 'default-a', 'env-test', 'default-a', 'quarantined', 1, 1);
    `);

    const accountAllocated = await service.allocate(
      request({ dataRoles: ['tenant_core/users'] }),
      'env-test'
    );
    expect(accountAllocated.targets).toEqual([
      expect.objectContaining({ dataRole: 'tenant_core/users', shardId: 'users-a' }),
    ]);

    const defaultAllocations = new TenantDefaultAllocationService(d1(database), () => 100);
    await expect(
      defaultAllocations.reserve(
        {
          tenantId: 'tenant-a',
          residencyPolicyId: 'default-policy',
          residencyPartition: 'default',
          idempotencyKey: 'quarantined-default-route',
        },
        'env-test'
      )
    ).rejects.toThrow('control_tenant_default_allocation_capacity_unavailable');
  });

  it('lists only active account source shards with bounded keyset pagination', async () => {
    const repository = new D1ControlRepository(d1(database));
    await expect(repository.listAccountDirectorySourceShards('env-test', null, 1)).resolves.toEqual(
      [
        {
          shardId: 'users-a',
          bindingRef: 'TDB_USERS_A',
          residencyPartition: 'default',
          routeGeneration: 3,
        },
      ]
    );
    await expect(
      repository.listAccountDirectorySourceShards('env-test', 'users-a', 10)
    ).resolves.toEqual([
      {
        shardId: 'users-b',
        bindingRef: 'TDB_USERS_B',
        residencyPartition: 'default',
        routeGeneration: 4,
      },
    ]);
    await expect(
      repository.listAccountDirectorySourceShards('env-test', null, 101)
    ).rejects.toThrow('invalid_account_directory_source_limit');

    await expect(
      repository.listAccountRouteSourceShards('env-test', 'tenant_pii', null, 10)
    ).resolves.toEqual([
      {
        dataRole: 'tenant_pii',
        shardId: 'pii-a',
        bindingRef: 'TDB_PII_A',
        residencyPartition: 'default',
        routeGeneration: 5,
      },
      {
        dataRole: 'tenant_pii',
        shardId: 'pii-b',
        bindingRef: 'TDB_PII_B',
        residencyPartition: 'default',
        routeGeneration: 6,
      },
    ]);
    await expect(
      repository.listAccountRouteSourceShards(
        'env-test',
        'tenant_core/default' as 'tenant_core/users',
        null,
        10
      )
    ).rejects.toThrow('invalid_account_route_source_role');
  });
});
