import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TenantPlacementMigrationService } from '../tenant-placement-migration';
import { placementDatabase, sessionD1 } from './support/placement-migration-fixtures';

describe('tenant placement migration operation', () => {
  let database: DatabaseSync;
  let service: TenantPlacementMigrationService;

  beforeEach(() => {
    database = placementDatabase();
    service = new TenantPlacementMigrationService(sessionD1(database), () => 100);
  });

  afterEach(() => database.close());

  const request = {
    tenantId: 'tenant-a',
    targetIsolationPolicy: 'tenant_exclusive' as const,
    idempotencyKey: 'placement-request-a',
    requestedById: 'admin-a',
  };

  it('starts from the complete active shared source set and marks policy migrating', async () => {
    const result = await service.start('env-test', request);

    expect(result).toMatchObject({
      tenantId: 'tenant-a',
      state: 'planning',
      sourceIsolationPolicy: 'shared_pool',
      targetIsolationPolicy: 'tenant_exclusive',
      sourcePolicyGeneration: 1,
      targetPolicyGeneration: 2,
      writeFenceState: 'inactive',
      canCancel: true,
    });
    expect(result.shards).toHaveLength(3);
    expect(result.shards.every((shard) => shard.state === 'target_pending')).toBe(true);
    expect(
      database
        .prepare(
          `SELECT isolation_policy, assignment_generation, state
             FROM control_tenant_shard_assignments
            WHERE record_kind = 'placement_policy' AND tenant_id = 'tenant-a'`
        )
        .get()
    ).toEqual({
      isolation_policy: 'shared_pool',
      assignment_generation: 1,
      state: 'migrating',
    });
    expect(
      database
        .prepare(
          `SELECT operation_id, target_isolation_policy, target_route_generation
             FROM control_tenant_placement_migrations
            WHERE tenant_id = 'tenant-a'`
        )
        .get()
    ).toEqual({
      operation_id: result.operationId,
      target_isolation_policy: 'tenant_exclusive',
      target_route_generation: 2,
    });
  });

  it('returns the same operation after idempotent response loss retry', async () => {
    const first = await service.start('env-test', request);
    const second = await service.start('env-test', request);

    expect(second.operationId).toBe(first.operationId);
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM control_tenant_placement_migrations').get()
    ).toEqual({ count: 1 });
  });

  it('blocks another migration while the tenant policy already has a pending target', async () => {
    await service.start('env-test', request);

    await expect(
      service.start('env-test', { ...request, idempotencyKey: 'placement-request-b' })
    ).rejects.toThrow('control_tenant_placement_migration_source_invalid');
  });

  it('refuses to move the baseline default tenant', async () => {
    await expect(service.start('env-test', { ...request, tenantId: 'default' })).rejects.toThrow(
      'control_tenant_placement_default_tenant_unsupported'
    );
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM control_tenant_placement_migrations').get()
    ).toEqual({ count: 0 });
  });

  it('blocks start when any required data role is absent', async () => {
    database
      .prepare(
        `DELETE FROM control_tenant_shard_assignments
          WHERE record_kind = 'shard_assignment'
            AND tenant_id = 'tenant-a' AND data_role = 'tenant_pii'`
      )
      .run();

    await expect(service.start('env-test', request)).rejects.toThrow(
      'control_tenant_placement_migration_source_incomplete'
    );
  });

  it('cancels before cutover and restores the shared policy atomically', async () => {
    const started = await service.start('env-test', request);
    const canceled = await service.cancel('env-test', {
      operationId: started.operationId,
      requestedById: 'admin-a',
      idempotencyKey: 'cancel-a',
    });

    expect(canceled).toMatchObject({ state: 'canceled', canCancel: false });
    expect(
      database
        .prepare(
          `SELECT isolation_policy, assignment_generation, state
             FROM control_tenant_shard_assignments
            WHERE record_kind = 'placement_policy' AND tenant_id = 'tenant-a'`
        )
        .get()
    ).toEqual({
      isolation_policy: 'shared_pool',
      assignment_generation: 1,
      state: 'active',
    });
    expect(
      database
        .prepare('SELECT status FROM control_operations WHERE operation_id = ?')
        .get(started.operationId)
    ).toEqual({ status: 'canceled' });
  });
});
