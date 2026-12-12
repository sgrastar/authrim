import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenantPlacementMigrationService,
  parsePlacementShardCursorEnvelope,
  type PlacementMigrationCheckpoint,
} from '../tenant-placement-migration';
import { placementDatabase, sessionD1 } from './support/placement-migration-fixtures';

const E = 'env-test';
const ROLES = ['tenant_core/default', 'tenant_core/users', 'tenant_pii'] as const;
let database: DatabaseSync;
let now: number;

beforeEach(() => {
  database = placementDatabase();
  now = 100;
});
afterEach(() => database.close());

const row = (sql: string) => database.prepare(sql).get();
const all = (sql: string) => database.prepare(sql).all();
const mutation = (operationId: string, key = 'action-a') => ({
  operationId,
  requestedById: 'admin-a',
  idempotencyKey: key,
});

function provisionTargets(operationId: string): void {
  for (const [index, role] of ROLES.entries()) {
    const id = `target-${index}`;
    const cursorJson = JSON.stringify({
      substate: 'write_fenced',
      residencyPolicyId: 'default',
      residencyPartition: 'jp',
      writeFencedAt: 40,
      lastObservedSourceSequence: 0,
      lastAppliedSourceSequence: 0,
      rowCountsRecorded: true,
    });
    database.exec(`
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, logical_id, deterministic_name,
        ownership_fingerprint, provisioning_state, origin_operation_id, provider_create_state,
        provider_resource_id, provider_name, provider_identity_checkpointed_at,
        observed_state, observed_at, created_at, updated_at
      ) VALUES ('desired-${id}', '${E}', 'managed', 'd1', 'logical-${id}', 'db-${id}', 'fp-${id}',
        'active', 'fixture-shards', 'identified', 'provider-${id}', 'db-${id}', 1,
        'present', 1, 1, 1);
      INSERT INTO control_tenant_shards (
        shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
        residency_policy_id, residency_partition, generation,
        logical_shard_id, binding_ref, desired_resource_id, status,
        capacity_initialized, allocation_status, created_at, updated_at
      ) VALUES ('${id}', '${E}', '${role}', 'dedicated_tenant', 'tenant-a',
        'default', 'jp', ${5 + index}, 'logical-${id}',
        'TDB_TARGET_${index}', 'desired-${id}', 'active', 1, 'open', 1, 1);
      INSERT INTO control_tenant_shard_assignments (
        environment_id, record_kind, tenant_id, data_role, residency_policy_id, residency_partition,
        shard_id, assignment_generation, state, source_operation_id, is_write_primary,
        created_at, updated_at
      ) VALUES ('${E}', 'shard_assignment', 'tenant-a', '${role}', 'default', 'jp', '${id}',
        2, 'pending', '${operationId}', 0, 1, 1);
      UPDATE control_tenant_placement_migration_shards
         SET target_shard_id = '${id}', target_assignment_generation = 2,
             state = 'verified', verified_at = 30,
             inventory_verified_at = 20, inventory_json = '[{}]',
             source_row_count = 4, copied_row_count = 4,
             verification_digest = '${'a'.repeat(64)}',
             cursor_json = '${cursorJson}'
       WHERE data_role = '${role}'`);
  }
}

async function fenced(sourceD1?: { queryD1: ReturnType<typeof vi.fn> }) {
  const service = new TenantPlacementMigrationService(
    sessionD1(database),
    () => now,
    sourceD1 ? { sourceD1: sourceD1 as never } : {}
  );
  const started = await service.start(E, {
    tenantId: 'tenant-a',
    targetIsolationPolicy: 'tenant_exclusive',
    idempotencyKey: 'placement-a',
    requestedById: 'admin-a',
  });
  provisionTargets(started.operationId);
  const checkpoint: PlacementMigrationCheckpoint = {
    phase: 'cutover_ready',
    writeFenceState: 'active',
    writeFenceStartedAt: 40,
  };
  database.exec(`
    UPDATE control_tenant_placement_migrations
       SET state = 'cutover_ready',
           authoritative_checkpoint_json = '${JSON.stringify(checkpoint)}';
    INSERT INTO control_leases (
      environment_id, lease_kind, lease_key, operation_id, operation_kind, owner_id,
      fencing_token, checkpoint_json, lease_expires_at, mutation_started, updated_at
    ) VALUES ('${E}', 'directory_rewrite', 'singleton', '${started.operationId}',
      'tenant_placement_migration', 'owner', 1, '{}', 9999, 1, 1);
    INSERT INTO control_tenant_allocations (
      allocation_id, environment_id, allocation_kind, tenant_id, account_key, data_role,
      residency_partition, shard_id, reservation_state, idempotency_key, route_generation,
      reserved_until, created_at, committed_at, updated_at
    ) VALUES ('alloc-default', '${E}', 'tenant_default', 'tenant-a', NULL, 'tenant_core/default',
      'jp', 'shared-1', 'committed', 'alloc-default', 1, 9999, 1, 1, 1)`);
  return { service, operationId: started.operationId };
}

describe('commitCutover', () => {
  it('moves the policy, assignments, allocations and shards to the target atomically', async () => {
    const { service, operationId } = await fenced();
    now = 200;
    const committed = await service.commitCutover(E, mutation(operationId));
    expect(committed).toMatchObject({ state: 'cutover_committed', canCancel: false });
    expect(
      row(
        `SELECT isolation_policy, assignment_generation, state, updated_at
           FROM control_tenant_shard_assignments
          WHERE record_kind = 'placement_policy' AND tenant_id = 'tenant-a'`
      )
    ).toEqual({
      isolation_policy: 'tenant_exclusive',
      assignment_generation: 2,
      state: 'active',
      updated_at: 200,
    });
    expect(
      all(
        `SELECT shard_id, state, retired_at IS NOT NULL AS retired
           FROM control_tenant_shard_assignments
          WHERE record_kind = 'shard_assignment'
          ORDER BY shard_id`
      )
    ).toEqual([
      { shard_id: 'shared-1', state: 'draining', retired: 1 },
      { shard_id: 'shared-2', state: 'draining', retired: 1 },
      { shard_id: 'shared-3', state: 'draining', retired: 1 },
      { shard_id: 'target-0', state: 'active', retired: 0 },
      { shard_id: 'target-1', state: 'active', retired: 0 },
      { shard_id: 'target-2', state: 'active', retired: 0 },
    ]);
    expect(
      row(
        `SELECT shard_id, route_generation, updated_at
           FROM control_tenant_allocations
          WHERE allocation_kind = 'tenant_default'`
      )
    ).toEqual({ shard_id: 'target-0', route_generation: 5, updated_at: 200 });
    const shardRows = all(
      'SELECT state, cursor_json FROM control_tenant_placement_migration_shards'
    ) as Array<{ state: string; cursor_json: string }>;
    expect(
      shardRows.map((entry) => ({
        state: entry.state,
        cutover_committed_at: parsePlacementShardCursorEnvelope(entry.cursor_json)
          .cutoverCommittedAt,
      }))
    ).toEqual([0, 1, 2].map(() => ({ state: 'cutover_committed', cutover_committed_at: 200 })));
    expect(
      row(
        `SELECT event_type, actor_id, outcome FROM control_audit_events
          WHERE event_type = 'tenant_placement_migration.cutover_commit'`
      )
    ).toEqual({
      event_type: 'tenant_placement_migration.cutover_commit',
      actor_id: 'admin-a',
      outcome: 'succeeded',
    });
    await expect(service.commitCutover(E, mutation(operationId, 'again'))).resolves.toMatchObject({
      state: 'cutover_committed',
    });
  });

  it('requires an unexpired route lease', async () => {
    const { service, operationId } = await fenced();
    database.exec(
      "UPDATE control_leases SET lease_expires_at = 100 WHERE lease_kind = 'directory_rewrite'"
    );
    await expect(service.commitCutover(E, mutation(operationId))).rejects.toThrow(
      'control_tenant_placement_migration_route_lease_required'
    );
    database.exec("DELETE FROM control_leases WHERE lease_kind = 'directory_rewrite'");
    await expect(service.commitCutover(E, mutation(operationId))).rejects.toThrow(
      'control_tenant_placement_migration_route_lease_required'
    );
  });

  it('refuses to commit while an allocation still points at an unmapped shard', async () => {
    const { service, operationId } = await fenced();
    database.exec(`
      INSERT INTO control_tenant_allocations (
        allocation_id, environment_id, allocation_kind, tenant_id, account_key, data_role,
        residency_partition, shard_id, reservation_state, idempotency_key, route_generation,
        reserved_until, created_at, updated_at
      ) VALUES ('alloc-other', '${E}', 'account_route', 'tenant-a', '${'a'.repeat(64)}',
        'tenant_core/users', 'eu', 'shared-2', 'reserved', 'alloc-other', 1, 9999, 1, 1)`);
    await expect(service.commitCutover(E, mutation(operationId))).rejects.toThrow(
      'control_tenant_placement_migration_allocation_unmapped'
    );
    expect(
      row(
        `SELECT state FROM control_tenant_shard_assignments
          WHERE record_kind = 'placement_policy' AND tenant_id = 'tenant-a'`
      )
    ).toEqual({
      state: 'migrating',
    });
  });
});

describe('finalizeCutover', () => {
  const capture = (cutover: unknown = 150) =>
    vi.fn(async (_id: string, sql: string, _params?: unknown[]) =>
      /^\s*UPDATE/u.test(sql)
        ? [{ success: true, results: [] }]
        : [
            {
              success: true,
              results: [{ capture_state: 'cutover_committed', cutover_committed_at: cutover }],
            },
          ]
    );

  async function committed(queryD1 = capture()) {
    const { service, operationId } = await fenced({ queryD1 });
    await service.commitCutover(E, mutation(operationId));
    return { service, operationId, queryD1 };
  }

  it('quarantines the sources, releases the fence and the lease', async () => {
    const { service, operationId, queryD1 } = await committed();
    now = 300;
    const view = await service.finalizeCutover(E, mutation(operationId, 'finalize'));
    expect(view).toMatchObject({
      state: 'source_quarantined',
      writeFenceState: 'released',
      routeCutoverStarted: false,
      sourceRetentionExpiresAt: 300 + 30 * 24 * 3600,
    });
    expect(queryD1).toHaveBeenCalled();
    const updates = queryD1.mock.calls.filter((call) => /^\s*UPDATE/u.test(String(call[1])));
    expect(updates.map((call) => call[0]).sort()).toEqual([
      'provider-database-1',
      'provider-database-2',
      'provider-database-3',
    ]);
    expect(updates[0]?.[2]).toEqual([300, 300, operationId, 'tenant-a']);
    const shardRows = all(
      'SELECT state, cursor_json FROM control_tenant_placement_migration_shards'
    ) as Array<{ state: string; cursor_json: string }>;
    expect(
      shardRows.map((entry) => parsePlacementShardCursorEnvelope(entry.cursor_json).substate)
    ).toEqual(['quarantined', 'quarantined', 'quarantined']);
    expect(
      row("SELECT COUNT(*) AS n FROM control_leases WHERE lease_kind = 'directory_rewrite'")
    ).toEqual({ n: 0 });
    expect(
      row(
        "SELECT actor_id FROM control_audit_events WHERE event_type = 'tenant_placement_migration.source_quarantine'"
      )
    ).toEqual({ actor_id: 'admin-a' });
  });

  it('fails when the source capture does not reflect the committed cutover', async () => {
    const queryD1 = vi.fn(async (_id: string, sql: string, _params?: unknown[]) =>
      /^\s*UPDATE/u.test(sql)
        ? [{ success: true, results: [] }]
        : [
            {
              success: true,
              results: [{ capture_state: 'write_fenced', cutover_committed_at: null }],
            },
          ]
    );
    const { service, operationId } = await committed(queryD1);
    await expect(service.finalizeCutover(E, mutation(operationId, 'f'))).rejects.toThrow(
      'control_tenant_placement_migration_finalize_cleanup_failed'
    );
    expect(row('SELECT state FROM control_tenant_placement_migrations')).toEqual({
      state: 'cutover_committed',
    });
  });

  it('fails when a source database is not observed', async () => {
    const { service, operationId } = await committed();
    database.exec(
      "UPDATE control_resources SET observed_state = 'missing' WHERE resource_id IN ('desired-1', 'desired-2', 'desired-3')"
    );
    await expect(service.finalizeCutover(E, mutation(operationId, 'f'))).rejects.toThrow(
      'control_tenant_placement_migration_source_incomplete'
    );
  });
});
