import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import { d1Over } from './sqlite-d1';

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

/** A D1 facade with the sessions API over node:sqlite. */
export function sessionD1(database: DatabaseSync): D1Database {
  const base = d1Over(database);
  return Object.assign(Object.create(base) as D1Database, {
    prepare: base.prepare.bind(base),
    batch: base.batch.bind(base),
    withSession: () => base,
  });
}

/** One active shared-pool tenant with a source shard for each required data role. */
export function seedPlacementTenant(database: DatabaseSync): void {
  database.exec(`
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
    INSERT INTO control_tenant_shard_assignments (
      environment_id, record_kind, tenant_id, data_role, residency_partition,
      shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
      source_operation_id, idempotency_key, activated_at, created_at, updated_at
    ) VALUES (
      'env-test', 'placement_policy', 'tenant-a', '__policy__', 'jp',
      '__policy__', 1, 'active', 'shared_pool', 'default',
      'tenant-create-a', 'tenant-create-a', 1, 1, 1
    );
    INSERT INTO control_operations (
      operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, completed_at, updated_at
    ) VALUES (
      'fixture-shards', 'env-test', 'tenant_shard_provision', 'fixture-shards',
      'succeeded', 'setup', 1, 1, 1, 1
    );
  `);
  for (const [index, role] of [
    'tenant_core/default',
    'tenant_core/users',
    'tenant_pii',
  ].entries()) {
    const shardId = `shared-${index + 1}`;
    database
      .prepare(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, logical_id,
           deterministic_name, ownership_fingerprint, provisioning_state,
           origin_operation_id, provider_create_state, provider_resource_id,
           provider_identity_checkpointed_at, observed_state, observed_at,
           created_at, updated_at
         ) VALUES (?, 'env-test', 'managed', 'd1', ?, ?, ?, 'active', 'fixture-shards',
                   'identified', ?, 1, 'present', 1, 1, 1)`
      )
      .run(
        `desired-${index + 1}`,
        `logical-${index + 1}`,
        `database-${index + 1}`,
        `fingerprint-${index + 1}`,
        `provider-database-${index + 1}`
      );
    database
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
        shardId,
        role,
        `logical-${index + 1}`,
        `TDB_SHARED_${index + 1}`,
        `desired-${index + 1}`
      );
    database
      .prepare(
        `INSERT INTO control_tenant_shard_assignments (
           environment_id, record_kind, tenant_id, data_role, residency_policy_id,
           residency_partition, shard_id, assignment_generation, state,
           source_operation_id, is_write_primary, created_at, activated_at, updated_at
         ) VALUES ('env-test', 'shard_assignment', 'tenant-a', ?, 'default', 'jp', ?, 1, 'active',
                   'tenant-create-a', ?, 1, 1, 1)`
      )
      .run(role, shardId, role === 'tenant_core/default' ? 1 : 0);
  }
}

/** The consolidated control schema with one migratable shared-pool tenant. */
export function placementDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
    database.exec(sql);
  }
  database.exec('PRAGMA foreign_keys = ON');
  seedPlacementTenant(database);
  return database;
}
