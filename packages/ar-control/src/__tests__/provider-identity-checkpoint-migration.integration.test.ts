import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

describe('provider identity checkpoint migration', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec('PRAGMA foreign_keys = ON');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    const resourcePolicyJson = JSON.stringify({
      maxConcurrentProvisioning: 2,
      maxReadySpares: 2,
      maxDbResources: 100,
      dailyDbCreateBudget: 20,
      targetAccountCount: 100000,
    });
    database.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state,
        resource_policy_json, created_at, updated_at
      ) VALUES (
        'env-test', 'test', 'urn:authrim:control:env-test', 'active',
        '${resourcePolicyJson}', 1, 1
      );
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, completed_at, updated_at
      ) VALUES
        ('op-generic', 'env-test', 'provision_shard', 'generic', 'succeeded',
         'scheduler', 1, 10, 20, 20),
        ('op-plugin-d1', 'env-test', 'plugin_resource_provision', 'plugin-d1', 'succeeded',
         'scheduler', 1, 10, 20, 20),
        ('op-plugin-r2', 'env-test', 'plugin_resource_provision', 'plugin-r2', 'succeeded',
         'scheduler', 1, 10, 20, 20);
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, resource_scope,
        logical_id, deterministic_name, ownership_fingerprint, provisioning_state,
        origin_operation_id, observed_resource_id, provider_create_state,
        provider_resource_id, provider_name, provider_identity_checkpointed_at,
        observed_state, observed_at, created_at, updated_at
      ) VALUES (
        'desired-generic', 'env-test', 'managed', 'd1', 'platform',
        'users:jp:1', 'authrim-test-users-1', '${'a'.repeat(64)}', 'active',
        'op-generic', 'observed-generic', 'identified',
        'database-uuid', 'authrim-test-users-1', 20, 'present', 20, 10, 20
      );
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, resource_scope,
        origin_operation_id, plugin_installation_id, tenant_id, logical_id,
        binding_name, deterministic_name, lifecycle_mode, provider_resource_id,
        provider_name, provider_create_state, provider_creation_date,
        provider_ownership_marker_key, provider_ownership_id,
        provider_identity_checkpointed_at, provisioning_state, created_at, updated_at
      ) VALUES
        ('plugin-d1', 'env-test', 'plugin', 'd1', 'plugin_install_instance',
         'op-plugin-d1', 'plugin-a', 'tenant-a', 'database', 'PLUGIN_DB',
         'authrim-plugin-database', 'managed', 'plugin-database-uuid',
         'authrim-plugin-database', 'identified', NULL, NULL, NULL, 20, 'active', 10, 20),
        ('plugin-r2', 'env-test', 'plugin', 'r2_bucket', 'plugin_install_instance',
         'op-plugin-r2', 'plugin-a', 'tenant-a', 'objects', 'PLUGIN_BUCKET',
         'authrim-plugin-bucket', 'managed', 'authrim-plugin-bucket',
         'authrim-plugin-bucket', 'identified', '2026-08-01T00:00:00.000Z',
         '.authrim/ownership.json', '${'b'.repeat(64)}', 20, 'ready', 10, 20);
    `);
  });

  afterEach(() => database.close());

  it('loads exact provider evidence from the current consolidated control schema', () => {
    expect(
      database
        .prepare(
          `SELECT provider_create_state, provider_resource_id,
                  provider_identity_checkpointed_at, provisioning_state
             FROM control_resources WHERE resource_id = 'desired-generic'`
        )
        .get()
    ).toEqual({
      provider_create_state: 'identified',
      provider_resource_id: 'database-uuid',
      provider_identity_checkpointed_at: 20,
      provisioning_state: 'active',
    });
    expect(
      database
        .prepare(
          `SELECT provider_create_state, provider_identity_checkpointed_at,
                  provisioning_state AS status
             FROM control_resources WHERE resource_id = 'plugin-d1'`
        )
        .get()
    ).toEqual({
      provider_create_state: 'identified',
      provider_identity_checkpointed_at: 20,
      status: 'active',
    });
    expect(
      database
        .prepare(
          `SELECT provider_create_state, provider_creation_date,
                  provider_ownership_marker_key, provider_ownership_id,
                  provisioning_state AS status
             FROM control_resources WHERE resource_id = 'plugin-r2'`
        )
        .get()
    ).toEqual({
      provider_create_state: 'identified',
      provider_creation_date: '2026-08-01T00:00:00.000Z',
      provider_ownership_marker_key: '.authrim/ownership.json',
      provider_ownership_id: 'b'.repeat(64),
      status: 'ready',
    });
  });

  it('transitions in-progress managed and plugin resources from not_started to identified', () => {
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, updated_at
      ) VALUES
        ('op-old-generic', 'env-test', 'provision_shard', 'old-generic', 'running',
         'scheduler', 1, 30, 30),
        ('op-old-plugin', 'env-test', 'plugin_resource_provision', 'old-plugin', 'running',
         'scheduler', 1, 30, 30);
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind,
        logical_id, deterministic_name, ownership_fingerprint, provisioning_state,
        origin_operation_id, created_at, updated_at
      ) VALUES (
        'desired-old', 'env-test', 'managed', 'd1', 'users:jp:old',
        'authrim-test-users-old', '${'b'.repeat(64)}', 'creating',
        'op-old-generic', 30, 30
      );
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, resource_scope,
        origin_operation_id, plugin_installation_id, tenant_id, logical_id,
        binding_name, deterministic_name, lifecycle_mode, provisioning_state,
        created_at, updated_at
      ) VALUES (
        'plugin-old-r2', 'env-test', 'plugin', 'r2_bucket', 'plugin_install_instance',
        'op-old-plugin', 'plugin-old', 'tenant-old', 'objects', 'PLUGIN_BUCKET',
        'authrim-plugin-old-bucket', 'managed', 'provisioning', 30, 30
      );
    `);

    expect(
      database
        .prepare(
          `SELECT provider_create_state FROM control_resources
            WHERE resource_id = 'desired-old'`
        )
        .get()
    ).toEqual({ provider_create_state: 'not_started' });
    database.exec(`
      UPDATE control_resources
         SET observed_resource_id = 'observed-old',
             provider_create_state = 'identified',
             provider_resource_id = 'old-database-uuid',
             provider_name = 'authrim-test-users-old',
             provider_identity_checkpointed_at = 31,
             observed_state = 'present',
             observed_at = 31,
             provisioning_state = 'ready',
             updated_at = 31
       WHERE resource_id = 'desired-old';
    `);
    expect(
      database
        .prepare(
          `SELECT provider_create_state, provider_resource_id,
                  provider_identity_checkpointed_at
             FROM control_resources WHERE resource_id = 'desired-old'`
        )
        .get()
    ).toEqual({
      provider_create_state: 'identified',
      provider_resource_id: 'old-database-uuid',
      provider_identity_checkpointed_at: 31,
    });
    expect(
      database
        .prepare(
          `SELECT provider_create_state, provider_identity_checkpointed_at
             FROM control_resources
            WHERE resource_id = 'plugin-old-r2'`
        )
        .get()
    ).toEqual({
      provider_create_state: 'not_started',
      provider_identity_checkpointed_at: null,
    });
  });

  it('rejects incomplete identified checkpoints via consolidated schema CHECK constraints', () => {
    expect(() =>
      database.exec(`
        UPDATE control_resources
           SET provider_create_state = 'identified',
               provider_identity_checkpointed_at = NULL
         WHERE resource_id = 'desired-generic';
      `)
    ).toThrow(/CHECK constraint failed/u);
    expect(() =>
      database.exec(`
        UPDATE control_resources
           SET provider_create_state = 'identified',
               provider_resource_id = NULL
         WHERE resource_id = 'plugin-r2';
      `)
    ).toThrow(/CHECK constraint failed/u);
  });

  it('enforces unique non-deleted provider resource identity and supports existing lifecycle mode', () => {
    expect(() =>
      database.exec(`
        INSERT INTO control_resources (
          resource_id, environment_id, resource_class, resource_kind,
          logical_id, deterministic_name, ownership_fingerprint, provisioning_state,
          origin_operation_id, provider_create_state, provider_resource_id,
          provider_identity_checkpointed_at, created_at, updated_at
        ) VALUES (
          'desired-duplicate-id', 'env-test', 'managed', 'd1', 'users:jp:dup',
          'authrim-test-users-dup', '${'c'.repeat(64)}', 'ready',
          'op-generic', 'identified', 'database-uuid', 40, 40, 40
        );
      `)
    ).toThrow(/UNIQUE constraint failed/u);
    expect(() =>
      database.exec(`
        INSERT INTO control_resources (
          resource_id, environment_id, resource_class, resource_kind, resource_scope,
          origin_operation_id, plugin_installation_id, tenant_id, logical_id,
          binding_name, deterministic_name, lifecycle_mode, provider_resource_id,
          provider_name, provisioning_state, created_at, updated_at
        ) VALUES (
          'plugin-existing-r2', 'env-test', 'plugin', 'r2_bucket', 'plugin_install_instance',
          'op-plugin-r2', 'plugin-c', 'tenant-c', 'objects', 'PLUGIN_BUCKET_EXISTING',
          'bucket-existing', 'existing', 'bucket-existing',
          'bucket-existing', 'ready', 40, 40
        );
      `)
    ).not.toThrow();
  });
});
