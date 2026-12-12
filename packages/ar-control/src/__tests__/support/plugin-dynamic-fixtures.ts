import type { DatabaseSync } from 'node:sqlite';
import { controlDatabase, d1Over } from './sqlite-d1';

export const MANIFEST_DIGEST = 'a'.repeat(64);
export const VERSION_DIGEST = 'b'.repeat(64);

export function d1(database: DatabaseSync): D1Database {
  return d1Over(database);
}

export function aggregate(
  bindings = [{ name: 'TENANT_PROFILE', interface: 'authrim.account_metadata.v1' }],
  resources: unknown[] = []
) {
  return JSON.stringify({
    sourceKind: 'plugin_manifest',
    sourceId: 'plugin-a',
    sourceManifestPath: 'plugins/plugin-a/authrim.plugin-worker-capabilities.json',
    sourceManifestHash: 'c'.repeat(64),
    capabilityManifestDigest: MANIFEST_DIGEST,
    provenance: null,
    pluginPolicy: {
      backend: 'dynamic_worker',
      resourceScope: 'tenant',
      visibility: 'tenant',
      capabilities: [{ mutationScopes: ['account.metadata.write'] }],
      credentials: [],
      egressAllowedHosts: [],
      workerArtifact: {
        sourceBundlePath: 'plugins/plugin-a/worker.json',
        codeSha256: 'd'.repeat(64),
        codeObjectKey: `plugins/plugin-a/${'d'.repeat(64)}.json`,
        size: 100,
      },
      hostInterfaces: bindings.map((binding) => ({ ...binding, scope: 'tenant' })),
      resources,
    },
    workers: [
      {
        workerReference: 'plugin:plugin-a',
        scriptName: null,
        bindings: bindings.map((binding) => ({
          name: binding.name,
          kind: 'plugin_interface',
          capability: binding.interface,
          scope: 'tenant',
          reason: null,
        })),
      },
    ],
  });
}

export function seededDatabase(): DatabaseSync {
  const database = controlDatabase({ foreignKeys: true });
  database.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
    ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
    INSERT INTO control_operations (
      operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, completed_at, updated_at
    ) VALUES (
      'manifest-op', 'test', 'register_external_capabilities', 'manifest-a', 'succeeded',
      'setup', 1, 1, 1, 1
    );
  `);
  database
    .prepare(
      `INSERT INTO control_service_inventory (
         environment_id, record_kind, inventory_key, source_kind, source_reference,
         source_manifest_path, source_manifest_hash, capability_manifest_digest,
         payload_json, status, review_state, operation_id, created_at, updated_at
       ) VALUES ('test', 'external_source', 'plugin_manifest:plugin-a', 'plugin_manifest', 'plugin-a',
         ?, ?, ?, ?, 'active', 'auto_registered', 'manifest-op', 1, 1)`
    )
    .run(
      'plugins/plugin-a/authrim.plugin-worker-capabilities.json',
      'c'.repeat(64),
      MANIFEST_DIGEST,
      aggregate()
    );
  database
    .prepare(
      `INSERT INTO control_service_bindings (
         environment_id, binding_scope, service_key, binding_name, service_name,
         binding_kind, desired_state, target_identifier, desired_spec_json,
         created_at, updated_at
       ) VALUES (
         'test', 'external_capability', 'plugin_manifest:plugin-a:plugin:plugin-a',
         'TENANT_PROFILE', NULL, 'plugin_interface', 'present',
         'authrim.account_metadata.v1', ?, 1, 1
       )`
    )
    .run(
      JSON.stringify({
        sourceKind: 'plugin_manifest',
        sourceId: 'plugin-a',
        workerReference: 'plugin:plugin-a',
        capability: 'authrim.account_metadata.v1',
        scope: 'tenant',
        reason: null,
      })
    );
  return database;
}

export const STATE_RESOURCE = {
  schemaVersion: 1,
  logicalResourceId: 'plugin-state',
  binding: 'PLUGIN_STATE',
  kind: 'd1',
  scope: 'tenant',
  access: 'read_write',
  provisioning: { defaultMode: 'managed', allowExisting: true },
  migrationStream: 'plugin/plugin-a/state',
};

/** Declares the d1 resource and activates its migration release. */
export function withStateResource(
  database: DatabaseSync,
  resources: unknown[] = [STATE_RESOURCE]
): void {
  database
    .prepare(
      `UPDATE control_service_inventory
          SET payload_json = ?
        WHERE record_kind = 'external_source'
          AND inventory_key = 'plugin_manifest:plugin-a'`
    )
    .run(aggregate(undefined, resources));
  database.exec(`
    INSERT INTO control_operations (
      operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, completed_at, updated_at
    ) VALUES (
      'plugin-release-op', 'test', 'register_migration_release', 'plugin-release', 'succeeded',
      'setup', 1, 1, 1, 1
    );
    INSERT INTO control_migration_release_catalog (
      environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
      state, registered_by_operation_id, registered_at, activated_at
    ) VALUES (
      'test', 'plugin/plugin-a/state', '0.4.0', '${'f'.repeat(64)}',
      'releases/0.4.0/${'f'.repeat(64)}/manifest.json',
      'active', 'plugin-release-op', 1, 1
    );
  `);
}
