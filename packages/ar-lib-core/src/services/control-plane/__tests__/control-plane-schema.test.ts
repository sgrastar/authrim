import {
  readCurrentStreamSql,
  readMigrationSource,
} from '../../../../../../test/helpers/migration-source.mjs';

import { DatabaseSync } from 'node:sqlite';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url));

function migration(path: string): string {
  return readMigrationSource(dirname(resolve(REPO_ROOT, path)), basename(path))
    .replaceAll('__AUTHRIM_NOW_EPOCH_SECONDS__', '1')
    .replaceAll('__AUTHRIM_NOW_EPOCH_MILLISECONDS__', '1000');
}

function controlDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
    db.exec(sql);
  }
  db.exec(
    `INSERT INTO control_environments (
       environment_id, environment_name, issuer, resource_policy_json, created_at, updated_at
     ) VALUES (
       'env-1', 'test', 'urn:authrim:control:env-1',
       '{"maxConcurrentProvisioning":2,"maxReadySpares":2,"maxDbResources":1000,"dailyDbCreateBudget":20,"targetAccountCount":100000}',
       1, 1
     );
     INSERT INTO control_operations (
       operation_id, environment_id, operation_kind, idempotency_key,
       requested_by_type, created_at, updated_at
     ) VALUES (
       'op-1', 'env-1', 'bootstrap', 'bootstrap-1', 'setup', 1, 1
     );`
  );
  return db;
}

describe('Control D1 schema', () => {
  it('consolidates Control to 26 cloud-neutral trigger-free and view-free tables', () => {
    const db = controlDatabase();
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual([
      'control_audit_events',
      'control_backup_boundaries',
      'control_coordination_state',
      'control_disaster_recovery_operations',
      'control_environments',
      'control_governance_projections',
      'control_key_states',
      'control_leases',
      'control_lookup_bucket_assignments',
      'control_lookup_shards',
      'control_migration_release_catalog',
      'control_operation_targets',
      'control_operations',
      'control_registry_publications',
      'control_release_migration_rollouts',
      'control_release_migration_targets',
      'control_residency_partitions',
      'control_resources',
      'control_service_bindings',
      'control_service_inventory',
      'control_tenant_allocations',
      'control_tenant_placement_migration_shards',
      'control_tenant_placement_migrations',
      'control_tenant_shard_assignments',
      'control_tenant_shards',
      'migration_metadata',
    ]);
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all();
    const views = db.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all();
    expect(triggers).toEqual([]);
    expect(views).toEqual([]);
    db.close();
  });

  it('keeps the built-in Lookup capacity domain explicit without constraining operator domains', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_residency_partitions (
         environment_id, residency_policy_id, residency_partition,
         lookup_capacity_domain_id, created_at, updated_at
       ) VALUES
         ('env-1', 'builtin:residency:default', 'default',
          'lookup:builtin:residency:default:default', 1, 1),
         ('env-1', 'operator:regional', 'apac', NULL, 1, 1);`
    );

    expect(
      db
        .prepare(
          `SELECT residency_policy_id, residency_partition, lookup_capacity_domain_id
             FROM control_residency_partitions
            ORDER BY residency_policy_id`
        )
        .all()
    ).toEqual([
      {
        residency_policy_id: 'builtin:residency:default',
        residency_partition: 'default',
        lookup_capacity_domain_id: 'lookup:builtin:residency:default:default',
      },
      {
        residency_policy_id: 'operator:regional',
        residency_partition: 'apac',
        lookup_capacity_domain_id: null,
      },
    ]);
    db.close();
  });

  it('materializes service binding reconciliation targets for tenant and Lookup shards via CONTROL_ENSURE_WORKER_BINDING_TARGETS_SQL', async () => {
    const { CONTROL_ENSURE_WORKER_BINDING_TARGETS_SQL } = await import('../worker-binding-engine');
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key,
         status, requested_by_type, created_at, updated_at
       ) VALUES
         ('op-prov-lookup', 'env-1', 'provision_shard', 'prov-lookup', 'running', 'reconciler', 1, 1),
         ('op-prov-tenant', 'env-1', 'provision_shard', 'prov-tenant', 'running', 'reconciler', 1, 1);
       INSERT INTO control_service_inventory (
         environment_id, record_kind, inventory_key, service_name, package_name,
         deployment_target, requires_tenant_core_default, requires_lookup,
         status, review_state, created_at, updated_at
       ) VALUES
         ('env-1', 'service', 'test-ar-management', 'test-ar-management', '@authrim/ar-management',
          'default', 0, 1, 'active', 'auto_registered', 1, 1),
         ('env-1', 'service', 'test-ar-auth', 'test-ar-auth', '@authrim/ar-auth',
          'default', 1, 1, 'active', 'auto_registered', 1, 1);
       INSERT INTO control_residency_partitions (
         environment_id, residency_policy_id, residency_partition, created_at, updated_at
       ) VALUES ('env-1', 'policy-1', 'default', 1, 1);
       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, ownership_fingerprint, provisioning_state, origin_operation_id,
         provider_create_state, provider_resource_id, provider_identity_checkpointed_at,
         migration_operation_id, migration_state, created_at, updated_at
       ) VALUES
         ('resource-lookup-extra', 'env-1', 'managed', 'd1', 'lookup-extra', 'lookup-extra',
          'lookup-extra-fp', 'ready', 'op-prov-lookup', 'identified', 'database-extra', 1,
          'op-prov-lookup', 'ready', 1, 1),
         ('resource-tenant-1', 'env-1', 'managed', 'd1', 'tenant-default-1', 'tenant-default-1',
          'tenant-fp', 'ready', 'op-prov-tenant', 'identified', 'database-tenant-1', 1,
          'op-prov-tenant', 'ready', 1, 1);
       INSERT INTO control_lookup_shards (
         lookup_shard_id, environment_id, residency_policy_id, residency_partition,
         binding_ref, desired_resource_id, status, created_at, updated_at
       ) VALUES (
         'lookup-extra', 'env-1', 'policy-1', 'default', 'TDB_LOOKUP_EXTRA_LOOKUP',
         'resource-lookup-extra', 'ready', 1, 1
       );
       INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, residency_policy_id, residency_partition,
         generation, logical_shard_id, binding_ref, desired_resource_id, status, created_at, updated_at
       ) VALUES (
         'tenant-shard-1', 'env-1', 'tenant_core/default', 'policy-1', 'default', 1,
         'tenant-default-1', 'TENANT_DEFAULT_1', 'resource-tenant-1', 'ready', 1, 1
       );`
    );

    db.prepare(CONTROL_ENSURE_WORKER_BINDING_TARGETS_SQL).run(2, 2);

    expect(
      db
        .prepare(
          `SELECT operation_id, service_name, binding_ref, secondary_key, observed_resource_id
             FROM control_operation_targets
            WHERE target_kind = 'service_binding_reconciliation'
            ORDER BY operation_id, service_name`
        )
        .all()
    ).toEqual([
      {
        operation_id: 'op-prov-lookup',
        service_name: 'test-ar-auth',
        binding_ref: 'TDB_LOOKUP_EXTRA_LOOKUP',
        secondary_key: 'lookup',
        observed_resource_id: 'database-extra',
      },
      {
        operation_id: 'op-prov-lookup',
        service_name: 'test-ar-management',
        binding_ref: 'TDB_LOOKUP_EXTRA_LOOKUP',
        secondary_key: 'lookup',
        observed_resource_id: 'database-extra',
      },
      {
        operation_id: 'op-prov-tenant',
        service_name: 'test-ar-auth',
        binding_ref: 'TENANT_DEFAULT_1',
        secondary_key: 'tenant_core/default',
        observed_resource_id: 'database-tenant-1',
      },
    ]);
    db.close();
  });

  it('preserves typed service bindings including pipelines and rejects unknown binding kinds', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_service_bindings (
         environment_id, binding_scope, service_key, binding_name, service_name,
         binding_kind, desired_spec_json, created_at, updated_at
       ) VALUES
         ('env-1', 'service', 'test-ar-plugin-runner', 'PLUGIN_LOADER', 'test-ar-plugin-runner',
          'worker_loader', '{}', 1, 1),
         ('env-1', 'service', 'test-ar-plugin-runner', 'LOG_ARCHIVE_STREAM', 'test-ar-plugin-runner',
          'pipelines', '{"stream":"stream-immutable-id"}', 2, 2);`
    );
    expect(
      db
        .prepare(
          `SELECT binding_name, binding_kind, desired_spec_json
             FROM control_service_bindings
            WHERE binding_scope = 'service' AND service_key = 'test-ar-plugin-runner'
            ORDER BY binding_name`
        )
        .all()
    ).toEqual([
      {
        binding_name: 'LOG_ARCHIVE_STREAM',
        binding_kind: 'pipelines',
        desired_spec_json: '{"stream":"stream-immutable-id"}',
      },
      { binding_name: 'PLUGIN_LOADER', binding_kind: 'worker_loader', desired_spec_json: '{}' },
    ]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() =>
      db.exec(
        `INSERT INTO control_service_bindings (
           environment_id, binding_scope, service_key, binding_name, service_name,
           binding_kind, desired_spec_json, created_at, updated_at
         ) VALUES (
           'env-1', 'service', 'test-ar-plugin-runner', 'UNKNOWN', 'test-ar-plugin-runner',
           'worker_loader_unknown', '{}', 1, 1
         );`
      )
    ).toThrow();
    db.close();
  });

  it('keeps Automatic provisioning authority metadata internally consistent', () => {
    const db = controlDatabase();
    expect(() =>
      db.exec(
        `UPDATE control_environments
            SET automatic_provisioning_enabled = 1,
                provisioning_token_ownership = 'none',
                provisioning_capability_state = 'ready'
          WHERE environment_id = 'env-1';`
      )
    ).toThrow();
    db.exec(
      `UPDATE control_environments
          SET automatic_provisioning_enabled = 1,
              provisioning_token_ownership = 'none',
              provisioning_capability_state = 'pending'
        WHERE environment_id = 'env-1';
       UPDATE control_environments
          SET provisioning_token_ownership = 'account',
              provisioning_token_management = 'setup',
              provisioning_capability_state = 'ready',
              provisioning_capability_checked_at = 2,
              provisioning_authority_json = '{"childTokens":[{"resourceClass":"d1"},{"resourceClass":"workers"}],"secretGenerationDeploymentId":"deployment:test","secretGenerationVersionId":"version:test"}'
        WHERE environment_id = 'env-1';`
    );
    expect(
      db
        .prepare(
          `SELECT automatic_provisioning_enabled, provisioning_token_ownership,
                  provisioning_capability_state, provisioning_capability_checked_at
             FROM control_environments WHERE environment_id = 'env-1'`
        )
        .get()
    ).toEqual({
      automatic_provisioning_enabled: 1,
      provisioning_token_ownership: 'account',
      provisioning_capability_state: 'ready',
      provisioning_capability_checked_at: 2,
    });
    db.close();
  });

  it('enforces operation completion timestamps and step progress bounds', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_operation_targets (
         operation_id, target_kind, target_key, environment_id, status,
         progress_current, progress_total, created_at, updated_at
       ) VALUES ('op-1', 'step', 'create_d1', 'env-1', 'queued', 0, 2, 1, 1);`
    );
    expect(() =>
      db.exec(
        `UPDATE control_operations SET status = 'succeeded', updated_at = 2
          WHERE operation_id = 'op-1';`
      )
    ).toThrow();
    expect(() =>
      db.exec(
        `UPDATE control_operation_targets
            SET progress_current = 3, progress_total = 2, updated_at = 2
          WHERE operation_id = 'op-1' AND target_kind = 'step' AND target_key = 'create_d1';`
      )
    ).toThrow();
    db.exec(
      `UPDATE control_operations
          SET status = 'succeeded', completed_at = 3, updated_at = 3
        WHERE operation_id = 'op-1';`
    );
    db.close();
  });

  it('enforces managed resource identity and operation idempotency', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, ownership_fingerprint, origin_operation_id, created_at, updated_at
       ) VALUES ('r-1', 'env-1', 'managed', 'd1', 'core-users-1', 'test-core-users-1', 'fp-1', 'op-1', 1, 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, logical_id,
           deterministic_name, ownership_fingerprint, origin_operation_id, created_at, updated_at
         ) VALUES ('r-2', 'env-1', 'managed', 'd1', 'core-users-1', 'different-name', 'fp-2', 'op-1', 1, 1);`
      )
    ).toThrow();
    expect(() =>
      db.exec(
        `INSERT INTO control_operations (
           operation_id, environment_id, operation_kind, idempotency_key,
           requested_by_type, created_at, updated_at
         ) VALUES ('op-2', 'env-1', 'retry', 'bootstrap-1', 'scheduler', 1, 1);`
      )
    ).toThrow();
    db.close();
  });

  it('rejects cross-environment operation and resource references', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, created_at, updated_at
       ) VALUES ('env-2', 'other', 'urn:authrim:control:env-2', 1, 1);
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key,
         requested_by_type, created_at, updated_at
       ) VALUES ('op-env-2', 'env-2', 'bootstrap', 'bootstrap-2', 'setup', 1, 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, logical_id,
           deterministic_name, ownership_fingerprint, origin_operation_id, created_at, updated_at
         ) VALUES ('r-invalid-op', 'env-1', 'managed', 'd1', 'invalid-op', 'test-invalid-op',
                   'fp-invalid', 'op-env-2', 1, 1);`
      )
    ).toThrow();
    db.close();
  });

  it('rejects invalid release catalog, lease rollback, and duplicate active signing-key states', () => {
    const db = controlDatabase();
    db.exec(
      `INSERT INTO control_migration_release_catalog (
         environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
         state, registered_by_operation_id, registered_at, activated_at
       ) VALUES ('env-1', 'control-d1', 'release-1', '${'a'.repeat(64)}',
                 'releases/release-1/${'a'.repeat(64)}/manifest.json',
                 'active', 'op-1', 1, 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_migration_release_catalog (
           environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
           state, registered_by_operation_id, registered_at, activated_at
         ) VALUES ('env-1', 'control-d1', 'release-2', '${'b'.repeat(64)}',
                   'releases/release-2/${'b'.repeat(64)}/manifest.json',
                   'active', 'op-1', 1, 1);`
      )
    ).toThrow();

    expect(() =>
      db.exec(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id,
           fencing_token, lease_expires_at, mutation_started, rollback_verified_at, updated_at
         ) VALUES ('env-1', 'directory_rewrite', 'singleton', 'worker-a', 'op-1', 1, 10, 1, 5, 1);`
      )
    ).toThrow();

    const validPublicJwkJson = JSON.stringify({
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'A'.repeat(43),
      alg: 'EdDSA',
    });
    db.exec(
      `INSERT INTO control_key_states (
         environment_id, record_kind, state_key, key_purpose, slot, key_id,
         key_fingerprint, state, payload_json, updated_at
       ) VALUES ('env-1', 'signing_key', 'smoke_rpc:a', 'smoke_rpc', 'a', 'smoke-a',
                 'fp-a', 'active', '${validPublicJwkJson}', 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_key_states (
           environment_id, record_kind, state_key, key_purpose, slot, key_id,
           key_fingerprint, state, payload_json, updated_at
         ) VALUES ('env-1', 'signing_key', 'smoke_rpc:b', 'smoke_rpc', 'b', 'smoke-b',
                   'fp-b', 'active', '${validPublicJwkJson}', 1);`
      )
    ).toThrow();
    db.close();
  });

  it('requires complete Runtime Registry publication material when active', () => {
    const db = controlDatabase();
    expect(() =>
      db.exec(
        `INSERT INTO control_registry_publications (
           environment_id, publication_kind, subject_key, generation, status,
           registry_object_key, updated_at
         ) VALUES ('env-1', 'tenant_runtime_publication', 'pub-1', 1, 'active',
                   'registry/1.jws', 1);`
      )
    ).toThrow();
    db.close();
  });

  it('applies the resumable read-replication rollout schema and permits one active rollout', () => {
    const db = controlDatabase();
    const lookupColumns = db
      .prepare('PRAGMA table_info(control_lookup_shards)')
      .all() as Array<{ name: string }>;
    const tenantColumns = db.prepare('PRAGMA table_info(control_tenant_shards)').all() as Array<{
      name: string;
    }>;
    expect(lookupColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'read_replication_mode',
        'observed_replication_state',
        'replication_checked_at',
        'replication_error_code',
      ])
    );
    expect(tenantColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['replication_checked_at', 'replication_error_code'])
    );
    db.exec(
      `INSERT INTO control_operation_targets (
         operation_id, target_kind, target_key, environment_id, status, created_at, updated_at
       ) VALUES ('op-1', 'read_replication_rollout', 'rollout', 'env-1', 'applying', 1, 1);
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key,
         requested_by_type, created_at, updated_at
       ) VALUES ('op-2', 'env-1', 'read_replication_rollout', 'read-replication-2',
                 'admin', 2, 2);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, status, created_at, updated_at
         ) VALUES ('op-2', 'read_replication_rollout', 'rollout', 'env-1', 'queued', 2, 2);`
      )
    ).toThrow();
    db.close();
  });

  it('contains no columns capable of storing provider tokens or private signing keys', () => {
    const db = controlDatabase();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const columnNames = tables.flatMap((table) =>
      (db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map(
        (column) => column.name.toLowerCase()
      )
    );
    expect(
      columnNames.some((name) => /api_token|private_jwk|hmac_key_body|raw_email/.test(name))
    ).toBe(false);
    db.close();
  });

  it('rejects malformed or private signing JWK material at the database boundary', () => {
    const db = controlDatabase();
    for (const publicJwkJson of [
      'not-json',
      JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), d: 'private' }),
      JSON.stringify({ kty: 'oct', k: 'symmetric' }),
      JSON.stringify({ kty: 'RSA', n: 'modulus', e: 'AQAB' }),
      JSON.stringify({ kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) }),
      JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'too-short' }),
    ]) {
      expect(() =>
        db
          .prepare(
            `INSERT INTO control_key_states (
               environment_id, record_kind, state_key, key_purpose, slot, key_id,
               key_fingerprint, state, payload_json, updated_at
             ) VALUES ('env-1', 'signing_key', 'smoke_rpc:a', 'smoke_rpc', 'a', 'key-a',
                       'fingerprint', 'staged', ?, 1)`
          )
          .run(publicJwkJson)
      ).toThrow();
    }
    db.prepare(
      `INSERT INTO control_key_states (
         environment_id, record_kind, state_key, key_purpose, slot, key_id,
         key_fingerprint, state, payload_json, updated_at
       ) VALUES ('env-1', 'signing_key', 'smoke_rpc:a', 'smoke_rpc', 'a', 'valid-key',
                 'fingerprint', 'staged', ?, 1)`
    ).run(JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), alg: 'EdDSA' }));
    db.close();
  });

  it('requires checkpointed provider resource identity when provider_create_state is identified', () => {
    const db = controlDatabase();
    expect(() =>
      db.exec(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, logical_id,
           deterministic_name, ownership_fingerprint, origin_operation_id,
           provider_create_state, created_at, updated_at
         ) VALUES ('r-1', 'env-1', 'managed', 'd1', 'core-1', 'test-core-1', 'fp-1', 'op-1',
                   'identified', 1, 1);`
      )
    ).toThrow();
    db.close();
  });
});

function lookupDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
    db.exec(sql);
  }
  return db;
}

describe('Lookup D1 schema', () => {
  it('consolidates Lookup to 7 trigger-free tables and seeds coordination cursors', () => {
    const db = lookupDatabase();
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual([
      'lookup_bucket_counters',
      'lookup_coordination_state',
      'lookup_discovery_otp_challenges',
      'lookup_identifier_claims',
      'lookup_identifiers',
      'lookup_tenant_aliases',
      'migration_metadata',
    ]);
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all() as Array<{ name: string }>;
    expect(triggers).toEqual([]);

    const cursors = db
      .prepare(
        `SELECT scope_id, namespace, state_key, value_json
           FROM lookup_coordination_state
          WHERE namespace = 'directory_job_cursor'
          ORDER BY state_key`
      )
      .all();
    expect(cursors).toEqual([
      {
        scope_id: '__shard__',
        namespace: 'directory_job_cursor',
        state_key: 'bucket_counter_reconciliation',
        value_json: '{"next_bucket":0}',
      },
      {
        scope_id: '__shard__',
        namespace: 'directory_job_cursor',
        state_key: 'hmac_reindex',
        value_json: '{}',
      },
      {
        scope_id: '__shard__',
        namespace: 'directory_job_cursor',
        state_key: 'routing_outbox',
        value_json: '{}',
      },
    ]);
    expect(() =>
      db.exec(
        `INSERT INTO lookup_coordination_state (
           scope_id, namespace, state_key, value_json, lease_owner, updated_at
         ) VALUES ('__shard__', 'directory_job_cursor', 'routing_outbox', '{}', 'worker-1', 1);`
      )
    ).toThrow();
    db.close();
  });

  it('enforces the three-state activation gate and tenant-scoped uniqueness authority', () => {
    const db = lookupDatabase();
    const identifierSql = `INSERT INTO lookup_identifiers (
      virtual_bucket, index_kind, normalization_version, hmac_key_generation,
      identifier_blind_digest, tenant_id, account_id, route_schema_version,
      account_route_generation, required_binding_route_generation, residency_policy_id,
      route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
      created_at, updated_at
    ) VALUES (1, 'email_exact', 1, 1, 'digest', 'tenant-1', 'account-1', 1, 1, 1,
      'residency-1', '{}', 'creating', 'pending', 'active', 1, 1);`;
    expect(() => db.exec(identifierSql)).toThrow();

    db.exec(
      identifierSql.replace("'creating', 'pending'", "'active', 'active'") +
        `INSERT INTO lookup_identifier_claims (
          claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
          hmac_key_generation, identifier_blind_digest, claim_id, account_id,
          claim_state, operation_id, created_at, updated_at
        ) VALUES ('reservation', 1, 'tenant-1', 'email_exact', 1, 1, 'digest', '',
                  'account-1', 'reserved', 'op-1', 1, 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO lookup_identifier_claims (
          claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
          hmac_key_generation, identifier_blind_digest, claim_id, account_id,
          claim_state, operation_id, created_at, updated_at
        ) VALUES ('reservation', 1, 'tenant-1', 'email_exact', 1, 1, 'digest', '',
                  'account-2', 'reserved', 'op-2', 1, 1);`
      )
    ).toThrow();
    expect(() =>
      db.exec(
        `INSERT INTO lookup_identifier_claims (
          claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
          hmac_key_generation, identifier_blind_digest, claim_id, account_id,
          claim_state, operation_id, created_at, updated_at
        ) VALUES ('reservation', 1, 'tenant-1', 'email_exact', 1, 1, 'digest-released', '',
                  'account-1', 'released', 'op-3', 1, 1);`
      )
    ).toThrow();
    db.close();
  });

  it('allows only one live tenant alias owner per exact alias digest without hidden counter triggers', () => {
    const db = lookupDatabase();
    const insert = (tenantId: string, lifecycleState: 'pending' | 'active' | 'disabled') =>
      db
        .prepare(
          `INSERT INTO lookup_tenant_aliases (
             virtual_bucket, alias_kind, alias_sha256_digest, tenant_id,
             route_schema_version, route_projection_json, tenant_lifecycle_state,
             runtime_route_status, lifecycle_state, created_at, updated_at
           ) VALUES (1, 'tenant_code', 'digest', ?, 1, '{}', 'active', 'active', ?, 1, 1)`
        )
        .run(tenantId, lifecycleState);
    insert('tenant-1', 'pending');
    expect(() => insert('tenant-2', 'active')).toThrow();
    db.exec(
      `UPDATE lookup_tenant_aliases SET lifecycle_state = 'disabled', disabled_at = 2
        WHERE tenant_id = 'tenant-1'`
    );
    expect(() => insert('tenant-2', 'active')).not.toThrow();
    const counter = db
      .prepare(
        `SELECT estimated_active_identifier_count, estimated_active_alias_count
           FROM lookup_bucket_counters
          WHERE virtual_bucket = 1`
      )
      .get();
    expect(counter).toEqual({
      estimated_active_identifier_count: 0,
      estimated_active_alias_count: 0,
    });
    db.close();
  });

  it('stores discovery challenges without raw email or domain indexes and enforces NOT NULL virtual_bucket', () => {
    const db = lookupDatabase();
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table'").all() as Array<{
      sql: string;
    }>;
    const serialized = schema
      .map((row) => row.sql)
      .join('\n')
      .toLowerCase();
    expect(serialized).not.toContain('raw_email');
    expect(serialized).not.toContain('email_domain');
    expect(serialized).toContain('email_blind_digest');

    const indexSql = (
      db
        .prepare(
          `SELECT sql FROM sqlite_master
            WHERE type = 'index' AND tbl_name = 'lookup_discovery_otp_challenges' AND sql IS NOT NULL`
        )
        .all() as Array<{ sql: string }>
    )
      .map((row) => row.sql)
      .join('\n');
    expect(indexSql).not.toMatch(/\bDESC\b/iu);

    expect(() =>
      db.exec(
        `INSERT INTO lookup_discovery_otp_challenges (
           challenge_id, normalization_version, email_blind_digest, hmac_key_generation,
           otp_verifier, attempt_limit, expires_at, created_at, updated_at, virtual_bucket
         ) VALUES ('challenge-null-bucket', 1, 'digest', 1, 'verifier', 5, 200, 100, 100, NULL);`
      )
    ).toThrow(/NOT NULL constraint failed: lookup_discovery_otp_challenges\.virtual_bucket/u);
    db.close();
  });

  it('keeps replacement authority in PII and only blind verification gates in Lookup', () => {
    const oldHash = 'a'.repeat(64);
    const newHash = 'b'.repeat(64);
    const verifier = 'c'.repeat(64);
    const idempotencyHash = 'd'.repeat(64);
    const fingerprint = 'e'.repeat(64);
    const oldDigest = 'f'.repeat(64);
    const newDigest = '0'.repeat(64);
    const pii = new DatabaseSync(':memory:');
    pii.exec(migration('migrations/pii/d1/001_0_5_0_pii_baseline.sql'));
    const insertChallenge = (reauthenticatedAt: number) =>
      pii
        .prepare(
          `INSERT INTO identity_identifier_replacement_challenges (
             challenge_id, tenant_id, account_id, identifier_kind, normalized_value_json,
             value_sha256, otp_verifier, attempt_limit, expires_at, consumed_at,
             initiating_session_ref, recent_reauth_verified_at, created_at, updated_at
           ) VALUES ('challenge-1', 'tenant-1', 'account-1', 'email_exact', ?, ?, ?, 5,
                     1600, 1100, 'session-1', ?, 1000, 1000)`
        )
        .run(JSON.stringify('new@example.test'), newHash, verifier, reauthenticatedAt);
    expect(() => insertChallenge(699)).toThrow();
    expect(() => insertChallenge(700)).not.toThrow();
    pii.exec(
      `INSERT INTO identity_identifier_replacement_operations (
         operation_id, tenant_id, account_id, identifier_kind, authority,
         idempotency_key_sha256, request_fingerprint_sha256, challenge_id,
         initiating_session_ref, outbox_id, retry_budget_expires_at, created_at, updated_at
       ) VALUES ('replacement-1', 'tenant-1', 'account-1', 'email_exact', 'self_service',
                 '${idempotencyHash}', '${fingerprint}', 'challenge-1', 'session-1',
                 'outbox-1', 8200, 1000, 1000);
       INSERT INTO identity_identifier_replacement_history (
         operation_id, old_value_json, new_value_json, old_value_sha256, new_value_sha256,
         normalization_version, actor_ref, authority_evidence_json,
         verification_evidence_json, created_at
       ) VALUES ('replacement-1', '"old@example.test"', '"new@example.test"',
                 '${oldHash}', '${newHash}', 1, 'account-1', '{}', '{}', 1000);
       INSERT INTO identity_identifier_replacement_projections (
         operation_id, identifier_side, hmac_key_generation, normalization_version,
         virtual_bucket, blind_digest, created_at, updated_at
       ) VALUES
         ('replacement-1', 'old', 1, 1, 10, '${oldDigest}', 1000, 1000),
         ('replacement-1', 'new', 1, 1, 11, '${newDigest}', 1000, 1000);
       INSERT INTO identity_identifier_replacement_outbox (
         outbox_id, operation_id, tenant_id, account_id, event_kind, payload_json,
         created_at, updated_at
       ) VALUES ('outbox-1', 'replacement-1', 'tenant-1', 'account-1',
                 'identifier_replacement',
                 '{"operationId":"replacement-1","tenantId":"tenant-1","accountId":"account-1","projections":[]}',
                 1000, 1000);`
    );
    expect(() =>
      pii.exec(
        `UPDATE identity_identifier_replacement_history
            SET new_value_json = '"tampered@example.test"'
          WHERE operation_id = 'replacement-1'`
      )
    ).toThrow('identifier_replacement_history_immutable');
    expect(() =>
      pii.exec(
        `UPDATE identity_identifier_replacement_history
            SET old_value_json = NULL, new_value_json = NULL, raw_values_erased_at = 1200
          WHERE operation_id = 'replacement-1'`
      )
    ).toThrow('identifier_replacement_history_immutable');
    pii.exec(
      `UPDATE identity_identifier_replacement_operations
          SET state = 'canceled', updated_at = 1200
        WHERE operation_id = 'replacement-1'`
    );
    expect(() =>
      pii.exec(
        `UPDATE identity_identifier_replacement_history
            SET old_value_json = NULL, new_value_json = NULL, raw_values_erased_at = 1200
          WHERE operation_id = 'replacement-1'`
      )
    ).not.toThrow();
    pii.close();

    const db = lookupDatabase();
    db.exec(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, old_virtual_bucket, old_blind_digest,
         created_at, updated_at
       ) VALUES ('replacement', 11, 'tenant-1', 'email_exact', 1, 1, '${newDigest}',
                 'replacement-1', 'account-1', 'pending', 'replacement-1', 10, '${oldDigest}',
                 1000, 1000);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO lookup_identifier_claims (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, old_virtual_bucket, old_blind_digest,
           created_at, updated_at
         ) VALUES ('replacement', 12, 'tenant-1', 'email_exact', 1, 1, '${'1'.repeat(64)}',
                   'replacement-1', 'account-1', 'pending', 'replacement-1', 10, '${oldDigest}',
                   1000, 1000);`
      )
    ).toThrow();
    const replacementSchema = String(
      (
        db
          .prepare(
            `SELECT sql FROM sqlite_master
              WHERE type = 'table' AND name = 'lookup_identifier_claims'`
          )
          .get() as { sql?: string } | undefined
      )?.sql ?? ''
    ).toLowerCase();
    expect(replacementSchema).not.toContain('recent_reauth');
    expect(replacementSchema).not.toContain('otp_challenge');
    expect(replacementSchema).not.toContain('session_ref');
    expect(replacementSchema).toContain('blind_digest');
    db.close();
  });
  it('constrains service inventory drift evidence and finding uniqueness', () => {
    const db = controlDatabase();
    expect(() =>
      db.exec(
        `INSERT INTO control_service_inventory (
           environment_id, record_kind, inventory_key, finding_id, service_name,
           status, payload_json, created_at, updated_at
         ) VALUES ('env-1', 'drift_finding', 'test-extra:actual_only', 'finding-invalid-json',
                   'test-extra', 'open', '{', 10, 10);`
      )
    ).toThrow();
    expect(() =>
      db.exec(
        `INSERT INTO control_service_inventory (
           environment_id, record_kind, inventory_key, finding_id, service_name,
           status, payload_json, created_at, updated_at
         ) VALUES ('env-1', 'drift_finding', 'test-extra:actual_only', 'finding-invalid-status',
                   'test-extra', 'invalid_status', '{}', 10, 10);`
      )
    ).toThrow();
    db.exec(
      `INSERT INTO control_service_inventory (
         environment_id, record_kind, inventory_key, finding_id, service_name,
         status, payload_json, created_at, updated_at
       ) VALUES ('env-1', 'drift_finding', 'test-extra:actual_only', 'finding-1',
                 'test-extra', 'open', '{"severity":"warning","firstObservedAt":10,"lastObservedAt":10}', 10, 10);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO control_service_inventory (
           environment_id, record_kind, inventory_key, finding_id, service_name,
           status, payload_json, created_at, updated_at
         ) VALUES ('env-1', 'drift_finding', 'test-other:actual_only', 'finding-1',
                   'test-other', 'open', '{}', 10, 10);`
      )
    ).toThrow();
    db.close();
  });

  it('keeps external capability review evidence coherent', () => {
    const db = controlDatabase();
    expect(() =>
      db.exec(
        `INSERT INTO control_service_inventory (
           environment_id, record_kind, inventory_key, source_kind, source_manifest_path,
           source_manifest_hash, capability_manifest_digest, review_state,
           operation_id, payload_json, created_at, updated_at
         ) VALUES (
           'env-1', 'external_source', 'plugin_manifest:plugin-1', 'plugin_manifest',
           'plugins/one/manifest.json', '${'a'.repeat(64)}', '${'b'.repeat(64)}',
           'approved', 'op-1', '{}', 1, 1
         );`
      )
    ).toThrow();
    db.exec(
      `INSERT INTO control_service_inventory (
         environment_id, record_kind, inventory_key, source_kind, source_manifest_path,
         source_manifest_hash, capability_manifest_digest, review_state,
         operation_id, payload_json, created_at, updated_at
       ) VALUES (
         'env-1', 'external_source', 'extension_manifest:extension-1', 'extension_manifest',
         'authrim.extension-capabilities.json', '${'a'.repeat(64)}', '${'b'.repeat(64)}',
         'auto_registered', 'op-1', '{}', 1, 1
       );`
    );
    db.close();
  });
});

describe('tenant and plugin outbox schemas', () => {
  it('keeps account routing and plugin delivery separate and fixes retention periods', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(migration('migrations/core/d1/001_0_5_0_core_baseline.sql'));
    db.exec(
      `INSERT INTO plugin_hook_outbox (
         outbox_id, tenant_id, plugin_installation_id, capability, event_type,
         event_version, idempotency_key, payload_json, created_at, updated_at
       ) VALUES ('outbox-1', 'tenant-1', 'plugin-1', 'after_create', 'account.created',
         1, 'idem-1', '{}', 1, 1);
       UPDATE plugin_hook_outbox
          SET status = 'locked', attempt_no = 1, claim_owner = 'runner-1',
              claim_token = 'claim-1', lease_until = 20, updated_at = 2
        WHERE outbox_id = 'outbox-1';
       UPDATE plugin_hook_outbox
          SET status = 'succeeded', claim_owner = NULL, claim_token = NULL,
              lease_until = NULL, succeeded_at = 10, delete_after = 604810, updated_at = 10
        WHERE outbox_id = 'outbox-1';`
    );
    db.exec(
      `INSERT INTO plugin_hook_outbox (
         outbox_id, tenant_id, plugin_installation_id, capability, event_type,
         event_version, idempotency_key, payload_json, created_at, updated_at
       ) VALUES ('outbox-2', 'tenant-1', 'plugin-1', 'after_create', 'account.created',
         1, 'idem-2', '{}', 1, 1);
       UPDATE plugin_hook_outbox
          SET status = 'locked', attempt_no = 1, claim_owner = 'runner-1',
              claim_token = 'claim-2', lease_until = 20, updated_at = 2
        WHERE outbox_id = 'outbox-2';`
    );
    expect(() =>
      db.exec(
        `UPDATE plugin_hook_outbox
            SET status = 'dead_letter', claim_owner = NULL, claim_token = NULL,
                lease_until = NULL, dead_lettered_at = 10, delete_after = 100, updated_at = 10
          WHERE outbox_id = 'outbox-2';`
      )
    ).toThrow();
    const outboxes = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%outbox'")
          .all() as Array<{ name: string }>
      ).map(({ name }) => name)
    );
    expect(outboxes.has('account_routing_outbox')).toBe(true);
    expect(outboxes.has('plugin_hook_outbox')).toBe(true);
    expect(outboxes.has('identifier_change_notification_outbox')).toBe(false);
    db.close();
  });

  it('enforces plugin outbox claim fencing and state transitions', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(migration('migrations/core/d1/001_0_5_0_core_baseline.sql'));
    db.exec(
      `INSERT INTO plugin_hook_outbox (
         outbox_id, tenant_id, plugin_installation_id, capability, event_type,
         event_version, idempotency_key, payload_json, created_at, updated_at
       ) VALUES (
         'outbox-claim', 'tenant-1', 'plugin-1', 'notifier.email', 'account.created',
         1, 'idem-claim', '{"account_ref":"account-1"}', 100, 100
       );`
    );
    expect(() =>
      db.exec(
        `UPDATE plugin_hook_outbox
            SET status = 'locked', claim_owner = 'runner-1', claim_token = 'claim-1',
                lease_until = 200, attempt_no = 2, updated_at = 101
          WHERE outbox_id = 'outbox-claim';`
      )
    ).toThrow();
    db.exec(
      `UPDATE plugin_hook_outbox
          SET status = 'locked', claim_owner = 'runner-1', claim_token = 'claim-1',
              lease_until = 200, attempt_no = 1, updated_at = 101
        WHERE outbox_id = 'outbox-claim';`
    );
    expect(() =>
      db.exec(
        `UPDATE plugin_hook_outbox
            SET claim_token = 'claim-2', updated_at = 102
          WHERE outbox_id = 'outbox-claim';`
      )
    ).toThrow();
    db.exec(
      `UPDATE plugin_hook_outbox
          SET lease_until = 210, updated_at = 102
        WHERE outbox_id = 'outbox-claim';
       UPDATE plugin_hook_outbox
          SET claim_owner = 'runner-2', claim_token = 'claim-2',
              lease_until = 250, attempt_no = 2, updated_at = 211
        WHERE outbox_id = 'outbox-claim';`
    );
    expect(
      db
        .prepare(
          `SELECT claim_owner, claim_token, attempt_no
             FROM plugin_hook_outbox WHERE outbox_id = 'outbox-claim'`
        )
        .get()
    ).toEqual({ claim_owner: 'runner-2', claim_token: 'claim-2', attempt_no: 2 });
    db.exec(
      `UPDATE plugin_hook_outbox
          SET status = 'waiting_retry', claim_owner = NULL, claim_token = NULL,
              lease_until = NULL, next_attempt_at = 300,
              last_error_code = 'provider_unavailable', updated_at = 102
        WHERE outbox_id = 'outbox-claim';`
    );
    expect(() =>
      db.exec(
        `UPDATE plugin_hook_outbox
            SET status = 'succeeded', next_attempt_at = NULL, succeeded_at = 103,
                delete_after = 604903, updated_at = 103
          WHERE outbox_id = 'outbox-claim';`
      )
    ).toThrow();
    db.close();
  });

  it('allows only one pending or running plugin sweep in plugin_coordination_state', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(migration('migrations/plugin-runner/d1/001_0_5_0_plugin_runner_baseline.sql'));
    db.exec(migration('migrations/plugin-runner/d1/003_consolidate_snapshot_boundaries.sql'));
    db.exec(migration('migrations/plugin-runner/d1/004_consolidate_plugin_runner_schema.sql'));
    db.exec(
      `INSERT INTO plugin_coordination_state (
         scope_id, namespace, state_key, correlation_id, value_json, updated_at
       ) VALUES ('__runner__', 'full_sweep', 'sweep-1', 'active', '{"state":"pending"}', 1);`
    );
    expect(() =>
      db.exec(
        `INSERT INTO plugin_coordination_state (
           scope_id, namespace, state_key, correlation_id, value_json, updated_at
         ) VALUES ('__runner__', 'full_sweep', 'sweep-2', 'active', '{"state":"running"}', 2);`
      )
    ).toThrow();
    db.exec(
      `UPDATE plugin_coordination_state
          SET correlation_id = NULL, value_json = '{"state":"completed"}',
              last_completed_at = 2, updated_at = 2
        WHERE scope_id = '__runner__' AND namespace = 'full_sweep' AND state_key = 'sweep-1';
       INSERT INTO plugin_coordination_state (
         scope_id, namespace, state_key, correlation_id, value_json, updated_at
       ) VALUES ('__runner__', 'full_sweep', 'sweep-2', 'active', '{"state":"running"}', 2);`
    );
    db.close();
  });
});
