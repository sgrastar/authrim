import type { DatabaseSync } from 'node:sqlite';
import { controlDatabase, d1Over } from './sqlite-d1';

export const KEY_A = {
  generation: 1,
  keyId: 'lookup-key-1',
  slot: 'A' as const,
  fingerprint: 'a'.repeat(64),
};
export const KEY_B = {
  generation: 2,
  keyId: 'lookup-key-2',
  slot: 'B' as const,
  fingerprint: 'b'.repeat(64),
};

export function hmacD1(database: DatabaseSync): D1Database {
  return d1Over(database);
}

export function insertAuthoritativeShards(database: DatabaseSync): void {
  database.exec(
    `INSERT INTO control_operations (
       operation_id, environment_id, operation_kind, idempotency_key, status,
       requested_by_type, attempt_count, created_at, started_at, completed_at, updated_at
     ) VALUES ('bootstrap', 'test', 'bootstrap', 'bootstrap', 'succeeded',
       'setup', 1, 1, 1, 1, 1);
     UPDATE control_environments
        SET resource_policy_json = '{"max_concurrent_provisioning":2,"max_ready_spares":2,"max_d1_resources":1000,"daily_d1_create_budget":20,"target_account_count":100000}'
      WHERE environment_id = 'test';
     INSERT INTO control_residency_partitions (
       environment_id, residency_policy_id, residency_partition, status, created_at, updated_at
     ) VALUES ('test', 'builtin:residency:default', 'default', 'active', 1, 1);
     INSERT INTO control_resources (
       resource_id, environment_id, resource_class, resource_kind, logical_id,
       deterministic_name, ownership_fingerprint, provisioning_state,
       origin_operation_id, provider_create_state, provider_resource_id,
       provider_identity_checkpointed_at, created_at, updated_at
     ) VALUES
       ('resource-core', 'test', 'managed', 'd1', 'users-1', 'test-users-1', 'owner-core',
        'active', 'bootstrap', 'identified', 'database-core', 1, 1, 1),
       ('resource-pii', 'test', 'managed', 'd1', 'pii-1', 'test-pii-1', 'owner-pii',
        'active', 'bootstrap', 'identified', 'database-pii', 1, 1, 1),
       ('resource-lookup', 'test', 'managed', 'd1', 'lookup-1', 'test-lookup-1', 'owner-lookup',
        'active', 'bootstrap', 'identified', 'database-lookup', 1, 1, 1);
     INSERT INTO control_tenant_shards (
       shard_id, environment_id, data_role, residency_policy_id, residency_partition,
       generation, logical_shard_id, binding_ref, desired_resource_id,
       status, created_at, updated_at
     ) VALUES
       ('users-1', 'test', 'tenant_core/users', 'builtin:residency:default', 'default',
        1, 'users-1', 'TDB_USERS_1', 'resource-core', 'active', 1, 1),
       ('pii-1', 'test', 'tenant_pii', 'builtin:residency:default', 'default',
        1, 'pii-1', 'TDB_PII_1', 'resource-pii', 'active', 1, 1);
     INSERT INTO control_lookup_shards (
       lookup_shard_id, environment_id, residency_policy_id, residency_partition,
       lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
       created_at, updated_at
     ) VALUES (
       'lookup-1', 'test', 'builtin:residency:default', 'default',
       'lookup:builtin:residency:default:default', 'LOOKUP_DB_1',
       'resource-lookup', 'active', 1, 1
     );`
  );
}

/** A control database with one environment and the three authoritative shard kinds. */
export function hmacDatabase(): DatabaseSync {
  const database = controlDatabase({ foreignKeys: true });
  database.exec(
    `INSERT INTO control_environments (
       environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
     ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1)`
  );
  return database;
}
