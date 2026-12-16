import type { DatabaseSync } from 'node:sqlite';
import type { TenantDisasterRecoveryService } from '../../tenant-disaster-recovery';

const HASH = 'a'.repeat(64);

/** Seeds one active tenant with a single shard, route and release on the consolidated control schema. */
export function seedTenantDr(database: DatabaseSync): void {
  database.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, lifecycle_state,
      resource_policy_json, created_at, updated_at
    ) VALUES (
      'env-test', 'test', 'urn:authrim:control:env-test', 'active',
      '{"maxConcurrentProvisioning":2,"maxReadySpares":2,"maxDbResources":1000,"dailyDbCreateBudget":20,"targetAccountCount":100000}',
      1, 1
    );
    INSERT INTO control_operations (
      operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, requested_by_id, attempt_count, created_at, completed_at, updated_at
    ) VALUES ('seed-op', 'env-test', 'provision_shard', 'seed', 'succeeded',
      'setup', 'setup', 1, 1, 1, 1);
    INSERT INTO control_residency_partitions (
      environment_id, residency_policy_id, residency_partition, location_hint,
      status, created_at, updated_at
    ) VALUES ('env-test', 'default', 'apac', 'apac', 'active', 1, 1);
    INSERT INTO control_tenant_shard_assignments (
      environment_id, record_kind, tenant_id, data_role, residency_partition,
      shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
      source_operation_id, idempotency_key, activated_at, created_at, updated_at
    ) VALUES (
      'env-test', 'placement_policy', 'tenant-a', '__policy__', 'apac',
      '__policy__', 1, 'active', 'tenant_exclusive', 'default',
      'seed-op', 'policy-a', 1, 1, 1
    );
    INSERT INTO control_resources (
      resource_id, environment_id, resource_class, resource_kind, logical_id, resource_scope,
      tenant_id, deterministic_name, ownership_fingerprint, provisioning_state,
      origin_operation_id, provider_create_state, provider_resource_id,
      provider_name, provider_identity_checkpointed_at, observed_state, observed_at,
      created_at, updated_at
    ) VALUES (
      'desired-a', 'env-test', 'managed', 'd1', 'logical-a', 'tenant', 'tenant-a',
      'authrim-test-tenant-a-core', '${HASH}', 'active', 'seed-op',
      'identified', '11111111-1111-4111-8111-111111111111',
      'authrim-test-tenant-a-core', 1, 'present', 1, 1, 1
    );
    INSERT INTO control_tenant_shards (
      shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
      residency_policy_id, residency_partition, generation, logical_shard_id,
      binding_ref, desired_resource_id, location_hint, status,
      capacity_initialized, allocation_status, created_at, updated_at
    ) VALUES (
      'shard-a', 'env-test', 'tenant_core/default', 'dedicated_tenant', 'tenant-a',
      'default', 'apac', 7, 'logical-a', 'TENANT_A_CORE', 'desired-a', 'apac',
      'active', 1, 'open', 1, 1
    );
    INSERT INTO control_tenant_shard_assignments (
      environment_id, record_kind, tenant_id, data_role, residency_policy_id,
      residency_partition, shard_id, assignment_generation, state,
      source_operation_id, is_write_primary, created_at, activated_at, updated_at
    ) VALUES (
      'env-test', 'shard_assignment', 'tenant-a', 'tenant_core/default', 'default',
      'apac', 'shard-a', 3, 'active', 'seed-op', 1, 1, 1, 1
    );
    INSERT INTO control_registry_publications (
      environment_id, publication_kind, subject_key, tenant_id, generation,
      secondary_generation, status, payload_json, updated_at
    ) VALUES (
      'env-test', 'tenant_route_state', 'tenant-a', 'tenant-a', 7, 1, 'active',
      '{"targets":[{"shardId":"shard-a","bindingRef":"TENANT_A_CORE"}],"tenantLifecycleState":"active"}',
      1
    );
    INSERT INTO control_migration_release_catalog (
      environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
      state, registered_by_operation_id, registered_at, activated_at
    ) VALUES (
      'env-test', 'core-d1', '0.4.0-test', '${HASH}',
      'releases/0.4.0-test/${HASH}/manifest.json', 'active', 'seed-op', 1, 1
    );
    INSERT INTO control_service_inventory (
      environment_id, record_kind, inventory_key, service_name, package_name,
      deployment_target, capability_manifest_digest, source_manifest_path,
      source_manifest_hash, generated_artifact_hash, source_kind, source_reference,
      requires_tenant_core_default, status, operation_id, actor_id, created_at, updated_at
    ) VALUES (
      'env-test', 'service', 'test-ar-auth', 'test-ar-auth', '@authrim/ar-auth',
      'worker', '${HASH}', 'packages/ar-auth/capability.json', '${HASH}', '${HASH}',
      'core_manifest', 'packages/ar-auth', 1, 'active', 'seed-op', 'setup', 1, 1
    );
  `);
}

type Recovery = Awaited<ReturnType<TenantDisasterRecoveryService['start']>>;

export function evidence(view: Recovery) {
  return view.targets.map((entry) => ({
    shardId: entry.shardId,
    providerDatabaseId: entry.providerDatabaseId,
    shardGeneration: entry.shardGeneration,
    bindingRef: entry.bindingRef,
    releaseId: entry.releaseId,
    manifestDigest: entry.manifestDigest,
  }));
}

export const START = {
  tenantId: 'tenant-a',
  requestedById: 'admin-a',
  reasonCode: 'operator_disaster_recovery' as const,
  idempotencyKey: 'dr-a',
};

export const REGISTRY_DIGEST = 'c'.repeat(64);

/** Runs the (empty) deletion reassert stage that follows the migration verification. */
export async function completeDeletionReassert(
  service: TenantDisasterRecoveryService,
  environmentId = 'env-test'
): Promise<Recovery> {
  const work = await service.claimNextDeletionReassert(environmentId, {
    ownerId: 'reassert-owner',
  });
  if (!work) throw new Error('test_reassert_not_claimable');
  return service.completeDeletionReassert(environmentId, {
    operationId: work.operationId,
    ownerId: work.ownerId,
    fencingToken: work.fencingToken,
  });
}

/** Walks a started recovery through restore, migration and lookup reprojection to the smoke stage. */
export async function advanceToSmoke(
  service: TenantDisasterRecoveryService,
  tick: (seconds: number) => number
): Promise<Recovery> {
  let recovery = await service.start('env-test', START);
  await service.observeDeny('env-test', {
    operationId: recovery.operationId,
    runtimeGeneration: 12,
    denyRegistryGeneration: 4,
  });
  const now = tick(1800);
  await service.reconcileDrain('env-test');
  recovery = await service.confirmRestore('env-test', {
    operationId: recovery.operationId,
    restoreReferenceDigest: 'b'.repeat(64),
    restoredAt: now - 5,
    requestedById: 'admin-a',
    idempotencyKey: 'restore-a',
  });
  recovery = await service.recordVerification('env-test', {
    operationId: recovery.operationId,
    stage: 'migration',
    pinnedRouteGeneration: 7,
    targets: evidence(recovery),
  });
  recovery = await completeDeletionReassert(service);
  const stages = [
    'cleanup',
    'retire_deleted',
    'account_id',
    'email_exact',
    'external_core',
    'external_pii',
    'verify',
  ];
  let work = await service.claimLookupReprojection('env-test', {
    operationId: recovery.operationId,
    ownerId: 'owner-a',
    registryDigest: REGISTRY_DIGEST,
    lookupShardCount: 1,
  });
  for (let index = 0; index < stages.length; index += 1) {
    const last = index === stages.length - 1;
    await service.checkpointLookupReprojection('env-test', {
      operationId: work.operationId,
      ownerId: work.ownerId,
      fencingToken: work.fencingToken,
      registryDigest: REGISTRY_DIGEST,
      lookupShardCount: 1,
      stage: stages[index] as 'cleanup',
      nextStage: (last ? 'verify' : stages[index + 1]) as 'cleanup',
      targetIndex: last ? 1 : 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
      projectedRowsDelta: 0,
      verifiedRowsDelta: 0,
    });
    work = await service.claimLookupReprojection('env-test', {
      operationId: work.operationId,
      ownerId: 'owner-a',
      registryDigest: REGISTRY_DIGEST,
      lookupShardCount: 1,
    });
  }
  return service.completeLookupReprojection('env-test', {
    operationId: work.operationId,
    ownerId: work.ownerId,
    fencingToken: work.fencingToken,
    registryDigest: REGISTRY_DIGEST,
  });
}

/** Marks the service binding reconciliation and its three steps as fully succeeded. */
export function completeBindingWork(database: DatabaseSync, operationId: string, now: number) {
  database
    .prepare(
      `UPDATE control_operation_targets
          SET status = 'succeeded', expected_source_version_id = 'version-a',
              previous_restore_settings_json = '{}', completed_at = ?, updated_at = ?
        WHERE operation_id = ? AND target_kind = 'service_binding_reconciliation'`
    )
    .run(now, now, operationId);
  for (const status of ['running', 'succeeded']) {
    database
      .prepare(
        `UPDATE control_operation_targets
            SET status = ?, started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step'
            AND target_key IN ('reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings')`
      )
      .run(status, now, now, operationId);
  }
}
