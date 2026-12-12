import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { D1ControlRepository } from '../repository';
import { controlDatabase, d1Over } from './support/sqlite-d1';

let database: DatabaseSync;
let repository: D1ControlRepository;

beforeEach(() => {
  database = controlDatabase({ foreignKeys: true });
  repository = new D1ControlRepository(d1Over(database));
});

function environment(input: {
  id: string;
  name: string;
  state?: string;
  enabled?: number;
  ownership?: string;
  capability?: string;
}): void {
  database
    .prepare(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at,
         automatic_provisioning_enabled, provisioning_token_ownership,
         provisioning_capability_state
       ) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`
    )
    .run(
      input.id,
      input.name,
      `urn:authrim:control:${input.id}`,
      input.state ?? 'active',
      input.enabled ?? 0,
      input.ownership ?? 'none',
      input.capability ?? 'disabled'
    );
}

describe('hasReadyAutomaticProvisioning', () => {
  it('is false without any environment', async () => {
    await expect(repository.hasReadyAutomaticProvisioning()).resolves.toBe(false);
  });

  it.each([
    ['active account ready', 'active', 1, 'account', 'ready', true],
    ['creating account ready', 'creating', 1, 'account', 'ready', true],
    ['quarantining', 'quarantining', 1, 'account', 'ready', false],
    ['quarantined', 'quarantined', 1, 'account', 'ready', false],
    ['disabled lifecycle', 'disabled', 1, 'account', 'ready', false],
    ['automatic off', 'active', 0, 'user', 'ready', false],
    ['no token ownership', 'active', 0, 'none', 'ready', false],
    ['capability pending', 'active', 1, 'user', 'pending', false],
    ['capability blocked', 'active', 1, 'account', 'blocked', false],
    ['capability disabled', 'active', 1, 'account', 'disabled', false],
  ])('%s', async (_name, state, enabled, ownership, capability, expected) => {
    environment({ id: 'env-1', name: 'one', state, enabled, ownership, capability });
    await expect(repository.hasReadyAutomaticProvisioning()).resolves.toBe(expected);
  });

  it('is true when only one of several environments is ready', async () => {
    environment({ id: 'env-1', name: 'one' });
    environment({
      id: 'env-2',
      name: 'two',
      enabled: 1,
      ownership: 'account',
      capability: 'ready',
    });
    await expect(repository.hasReadyAutomaticProvisioning()).resolves.toBe(true);
  });
});

describe('listActiveEnvironments', () => {
  it('lists creating and active environments, longest name first then alphabetically', async () => {
    environment({ id: 'env-a', name: 'bb' });
    environment({ id: 'env-b', name: 'a', state: 'creating' });
    environment({ id: 'env-c', name: 'ccc' });
    environment({ id: 'env-d', name: 'aa' });
    environment({ id: 'env-e', name: 'zzzz', state: 'quarantined' });
    environment({ id: 'env-f', name: 'yyyyy', state: 'disabled' });
    environment({ id: 'env-g', name: 'xxxxxx', state: 'quarantining' });
    await expect(repository.listActiveEnvironments()).resolves.toEqual([
      { environment_id: 'env-c', environment_name: 'ccc', lifecycle_state: 'active' },
      { environment_id: 'env-d', environment_name: 'aa', lifecycle_state: 'active' },
      { environment_id: 'env-a', environment_name: 'bb', lifecycle_state: 'active' },
      { environment_id: 'env-b', environment_name: 'a', lifecycle_state: 'creating' },
    ]);
  });

  it('is empty without active environments', async () => {
    await expect(repository.listActiveEnvironments()).resolves.toEqual([]);
  });
});

function ensureEnvironment(id: string): void {
  database
    .prepare(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
       ) VALUES (?, ?, ?, 'active', 1, 1)
       ON CONFLICT (environment_id) DO NOTHING`
    )
    .run(id, id, `urn:authrim:control:${id}`);
}

function partition(input: {
  environment?: string;
  policy?: string;
  name: string;
  status?: string;
  domain?: string | null;
  jurisdiction?: string | null;
  hint?: string | null;
}): void {
  const env = input.environment ?? 'env-1';
  ensureEnvironment(env);
  database
    .prepare(
      `INSERT INTO control_residency_partitions (
         environment_id, residency_policy_id, residency_partition, jurisdiction, location_hint,
         status, created_at, updated_at, lookup_capacity_domain_id
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)`
    )
    .run(
      env,
      input.policy ?? 'policy-1',
      input.name,
      input.jurisdiction ?? null,
      input.hint ?? null,
      input.status ?? 'active',
      input.domain ?? null
    );
}

describe('getResidencyPartition', () => {
  it('derives the lookup capacity domain when none is stored', async () => {
    partition({ name: 'jp', hint: 'apac' });
    await expect(repository.getResidencyPartition('env-1', 'policy-1', 'jp')).resolves.toEqual({
      residency_policy_id: 'policy-1',
      residency_partition: 'jp',
      lookup_capacity_domain_id: 'lookup:policy-1:jp',
      jurisdiction: null,
      location_hint: 'apac',
    });
  });

  it('prefers the stored lookup capacity domain and reports the jurisdiction', async () => {
    partition({ name: 'eu', domain: 'domain-eu', jurisdiction: 'eu' });
    await expect(
      repository.getResidencyPartition('env-1', 'policy-1', 'eu')
    ).resolves.toMatchObject({
      lookup_capacity_domain_id: 'domain-eu',
      jurisdiction: 'eu',
      location_hint: null,
    });
  });

  it('ignores disabled partitions and other scopes', async () => {
    partition({ name: 'off', status: 'disabled' });
    partition({ name: 'other-env', environment: 'env-2' });
    partition({ name: 'other-policy', policy: 'policy-2' });
    await expect(repository.getResidencyPartition('env-1', 'policy-1', 'off')).resolves.toBeNull();
    await expect(
      repository.getResidencyPartition('env-1', 'policy-1', 'other-env')
    ).resolves.toBeNull();
    await expect(
      repository.getResidencyPartition('env-1', 'policy-1', 'other-policy')
    ).resolves.toBeNull();
    await expect(
      repository.getResidencyPartition('env-1', 'policy-1', 'missing')
    ).resolves.toBeNull();
  });
});

function placementPolicy(tenant: string, state: string): void {
  ensureEnvironment('env-1');
  database
    .prepare(
      `INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_partition,
         shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
         source_operation_id, idempotency_key, activated_at, created_at, updated_at
       ) VALUES ('env-1', 'placement_policy', ?, '__policy__', 'default', '__policy__',
                 4, ?, 'shared_pool', 'policy-1', 'op', ?, ?, 1, 1)`
    )
    .run(tenant, state, `idem-${tenant}`, state === 'provisioning' ? null : 1);
}

function ensureShardForPartition(partitionName: string): string {
  ensureEnvironment('env-1');
  const shardId = `shard-${partitionName}`;
  const resourceId = `res-${partitionName}`;
  database
    .prepare(
      `INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, created_at, updated_at
       ) VALUES ('op-seed', 'env-1', 'provision_shard', 'idem-op-seed', 'running', 'setup', 1, 1)
       ON CONFLICT (operation_id) DO NOTHING`
    )
    .run();
  database
    .prepare(
      `INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, provisioning_state, origin_operation_id, created_at, updated_at
       ) VALUES (?, 'env-1', 'managed', 'd1', ?, ?, 'ready', 'op-seed', 1, 1)
       ON CONFLICT (resource_id) DO NOTHING`
    )
    .run(resourceId, `logical-${partitionName}`, `db-${partitionName}`);
  database
    .prepare(
      `INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, isolation_mode, residency_policy_id,
         residency_partition, generation, logical_shard_id, binding_ref,
         desired_resource_id, status, created_at, updated_at
       ) VALUES (?, 'env-1', 'tenant_core/default', 'shared_pool', 'policy-1',
                 ?, 1, ?, ?, ?, 'active', 1, 1)
       ON CONFLICT (shard_id) DO NOTHING`
    )
    .run(
      shardId,
      partitionName,
      `logical-${partitionName}`,
      `TDB_${partitionName.toUpperCase()}`,
      resourceId
    );
  return shardId;
}

function allocation(tenant: string, partitionName: string, state: string, id: string): void {
  const shardId = ensureShardForPartition(partitionName);
  database
    .prepare(
      `INSERT INTO control_tenant_allocations (
         allocation_id, environment_id, allocation_kind, tenant_id, account_key,
         data_role, residency_partition, shard_id, route_generation,
         reservation_state, idempotency_key, reserved_until,
         created_at, committed_at, released_at, updated_at
       ) VALUES (?, 'env-1', 'tenant_default', ?, NULL, 'tenant_core/default', ?, ?, 1,
                 ?, ?, 100, 1, ?, ?, 1)`
    )
    .run(
      id,
      tenant,
      partitionName,
      shardId,
      state,
      `idem-${id}`,
      state === 'committed' ? 1 : null,
      state === 'released' ? 1 : null
    );
}

describe('listTenantActiveResidencies', () => {
  it('returns committed allocations of active policies on active partitions, in key order', async () => {
    partition({ name: 'us', hint: 'enam' });
    partition({ name: 'jp', hint: 'apac' });
    partition({ name: 'off', status: 'disabled' });
    placementPolicy('tenant-1', 'active');
    placementPolicy('tenant-2', 'active');
    placementPolicy('tenant-3', 'provisioning');
    allocation('tenant-1', 'us', 'committed', 'a1');
    allocation('tenant-2', 'us', 'committed', 'a2');
    await expect(repository.listTenantActiveResidencies('env-1', 'tenant-1')).resolves.toEqual([
      {
        residency_policy_id: 'policy-1',
        residency_partition: 'us',
        jurisdiction: null,
        location_hint: 'enam',
        policy_generation: 4,
      },
    ]);
    // Release a1 so we can commit a3 under idx_control_tenant_alloc_active_default if single-default,
    // or verify multiple residencies when active default index scopes per tenant.
    // Note: idx_control_tenant_alloc_active_default is UNIQUE (environment_id, tenant_id) WHERE active!
    // Check ordering across multiple tenants/policies as well:
    database.exec(`
      INSERT INTO control_residency_partitions (
        environment_id, residency_policy_id, residency_partition, location_hint, status, created_at, updated_at
      ) VALUES ('env-1', 'policy-0', 'us', 'wnam', 'active', 1, 1);
    `);
    database.exec(`
      UPDATE control_tenant_allocations SET reservation_state = 'released', released_at = 2 WHERE allocation_id = 'a1';
    `);
    allocation('tenant-1', 'jp', 'committed', 'a3');
    const jpResult = await repository.listTenantActiveResidencies('env-1', 'tenant-1');
    expect(jpResult.map((row) => row.residency_partition)).toEqual(['jp']);
  });

  it.each([
    ['reserved', 'active', 'jp'],
    ['released', 'active', 'jp'],
    ['committed', 'provisioning', 'jp'],
    ['committed', 'active', 'off'],
  ])('excludes a %s allocation with a %s policy on partition %s', async (state, policy, name) => {
    partition({ name: 'jp' });
    partition({ name: 'off', status: 'disabled' });
    placementPolicy('tenant-1', policy);
    allocation('tenant-1', name, state, 'a1');
    await expect(repository.listTenantActiveResidencies('env-1', 'tenant-1')).resolves.toEqual([]);
  });

  it('is scoped to the environment', async () => {
    partition({ name: 'jp' });
    placementPolicy('tenant-1', 'active');
    allocation('tenant-1', 'jp', 'committed', 'a1');
    await expect(repository.listTenantActiveResidencies('env-2', 'tenant-1')).resolves.toEqual([]);
  });
});

describe('hasTenantShardAssignment', () => {
  const assign = (input: {
    tenant?: string;
    role?: string;
    partition?: string;
    state: string;
    shard: string;
    generation: number;
    environment?: string;
  }) => {
    const env = input.environment ?? 'env-1';
    ensureEnvironment(env);
    database
      .prepare(
        `INSERT INTO control_tenant_shard_assignments (
           environment_id, record_kind, tenant_id, data_role, residency_policy_id,
           residency_partition, shard_id, assignment_generation, state,
           source_operation_id, is_write_primary, created_at, activated_at, retired_at, updated_at
         ) VALUES (?, 'shard_assignment', ?, ?, 'policy-1', ?, ?, ?, ?, 'op', 0, 1, ?, ?, 1)`
      )
      .run(
        env,
        input.tenant ?? 'tenant-1',
        input.role ?? 'tenant_pii',
        input.partition ?? 'jp',
        input.shard,
        input.generation,
        input.state,
        input.state === 'active' ? 1 : null,
        input.state === 'retired' || input.state === 'draining' ? 1 : null
      );
  };
  const probe = (patch: Record<string, string> = {}) =>
    repository.hasTenantShardAssignment({
      environmentId: 'env-1',
      tenantId: 'tenant-1',
      dataRole: 'tenant_pii',
      residencyPartition: 'jp',
      ...patch,
    } as never);

  it('is false without assignments', async () => {
    await expect(probe()).resolves.toBe(false);
  });

  it.each([
    ['pending', true],
    ['active', true],
    ['retired', false],
    ['draining', false],
  ])('treats a %s assignment as %s', async (state, expected) => {
    assign({ state, shard: 'shard-1', generation: 1 });
    await expect(probe()).resolves.toBe(expected);
  });

  it('matches environment, tenant, role and partition exactly', async () => {
    assign({ state: 'active', shard: 'shard-1', generation: 1 });
    await expect(probe({ environmentId: 'env-2' })).resolves.toBe(false);
    await expect(probe({ tenantId: 'tenant-2' })).resolves.toBe(false);
    await expect(probe({ dataRole: 'tenant_core/users' })).resolves.toBe(false);
    await expect(probe({ residencyPartition: 'us' })).resolves.toBe(false);
  });

  it('finds a live assignment next to retired ones', async () => {
    assign({ state: 'retired', shard: 'shard-1', generation: 1 });
    assign({ state: 'active', shard: 'shard-2', generation: 2 });
    await expect(probe()).resolves.toBe(true);
  });
});
