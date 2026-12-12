import type { DatabaseSync } from 'node:sqlite';
import { vi, type Mock } from 'vitest';
import { derivePluginInstallationId } from '@authrim/ar-lib-core';
import type {
  CloudflareWorkerDeployment,
  CloudflareWorkerSettings,
} from '@authrim/ar-lib-core/control-plane';
import { PluginResourceCleanupService } from '../../plugin-resource-cleanup';
import { d1 } from './plugin-dynamic-fixtures';
import { controlDatabase } from './sqlite-d1';

export const FINGERPRINT = 'a'.repeat(64);
export const D1_BINDING = 'PRES_D1_AAAAAAAAAAAAAAAAAAAAAAAA';
export const KV_BINDING = 'PRES_KV_BBBBBBBBBBBBBBBBBBBBBBBB';

export const oldDeployment: CloudflareWorkerDeployment = {
  id: 'deployment-old',
  created_on: '2026-08-01T00:00:00.000Z',
  source: 'api',
  strategy: 'percentage',
  versions: [{ percentage: 100, version_id: 'version-old' }],
};
export const newDeployment: CloudflareWorkerDeployment = {
  id: 'deployment-new',
  created_on: '2026-08-01T00:01:00.000Z',
  source: 'api',
  strategy: 'percentage',
  versions: [{ percentage: 100, version_id: 'version-new' }],
};

export interface CleanupWorld {
  database: DatabaseSync;
  installationId: string;
  now: { value: number };
  clients: {
    d1: { getD1Database: Mock; deleteD1Database: Mock };
    kv: { listKvNamespaces: Mock; deleteKvNamespace: Mock };
    r2: { listR2Buckets: Mock; deleteR2Bucket: Mock };
    workers: {
      getWorkerSettings: Mock<(name: string) => Promise<CloudflareWorkerSettings>>;
      patchWorkerSettings: Mock<
        (name: string, settings: CloudflareWorkerSettings) => Promise<CloudflareWorkerSettings>
      >;
      listWorkerDeployments: Mock<(name: string) => Promise<CloudflareWorkerDeployment[]>>;
    };
  };
  service: (providerDeletionEnabled?: boolean) => PluginResourceCleanupService;
}

/** A blocked provisioning operation owning one managed D1 and one external KV resource. */
export async function cleanupWorld(): Promise<CleanupWorld> {
  const database = controlDatabase({ foreignKeys: true });
  const installationId = await derivePluginInstallationId({
    environmentId: 'test',
    tenantId: 'tenant-a',
    pluginId: 'plugin-a',
    purpose: 'dynamic-plugin',
  });
  database.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
    ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
    INSERT INTO control_operations (
      operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, started_at, completed_at, updated_at
    ) VALUES ('source-op', 'test', 'provision_plugin_resources', 'source-op', 'blocked',
      'admin', 1, 1, 1, NULL, 1);`);
  const insert = database.prepare(
    `INSERT INTO control_resources (
       resource_id, environment_id, resource_class, resource_kind, resource_scope,
       logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
       ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
       provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
       provider_create_state, provider_resource_id, provider_name,
       provider_identity_checkpointed_at, created_at, updated_at
     ) VALUES (
       ?, 'test', 'plugin', ?, 'tenant', ?, 'tenant-a', ?, ?, ?, ?, ?, 1, 'present',
       'active', 'source-op', ?, '{}', ?, ?, ?, ?, 1, 1
     )`
  );
  insert.run(
    'resource-managed',
    'd1',
    'state',
    installationId,
    'PLUGIN_STATE',
    'managed-d1-name',
    FINGERPRINT,
    'managed',
    JSON.stringify({
      pluginId: 'plugin-a',
      ownershipFingerprint: FINGERPRINT,
      ownership: 'authrim_managed',
      deleteProviderResource: true,
    }),
    'identified',
    'managed-d1-id',
    'managed-d1-name',
    1
  );
  insert.run(
    'resource-existing',
    'kv_namespace',
    'cache',
    installationId,
    'PLUGIN_CACHE',
    'external-kv-name',
    'b'.repeat(64),
    'existing',
    JSON.stringify({
      pluginId: 'plugin-a',
      ownershipFingerprint: 'b'.repeat(64),
      ownership: 'external_reference',
      deleteProviderResource: false,
    }),
    'not_started',
    'external-kv-id',
    'external-kv-name',
    null
  );
  const now = { value: 100 };
  const clients = {
    d1: {
      getD1Database: vi.fn(async () => {
        throw Object.assign(new Error('not_found'), { status: 404 });
      }),
      deleteD1Database: vi.fn(),
    },
    kv: { listKvNamespaces: vi.fn(async () => []), deleteKvNamespace: vi.fn() },
    r2: { listR2Buckets: vi.fn(async () => []), deleteR2Bucket: vi.fn() },
    workers: {
      getWorkerSettings: vi.fn(async () => ({})),
      patchWorkerSettings: vi.fn(async () => ({})),
      listWorkerDeployments: vi.fn(async () => [oldDeployment]),
    },
  };
  return {
    database,
    installationId,
    now,
    clients,
    service: (enabled = true) =>
      new PluginResourceCleanupService(d1(database), clients, () => now.value, enabled),
  };
}

/** Registers the runner worker and a succeeded binding reconciliation naming the given host bindings. */
export function seedBindingReconciliation(
  world: CleanupWorld,
  options: { hostBindings?: unknown[]; state?: string; map?: string } = {}
): void {
  const hostBindings = options.hostBindings ?? [D1_BINDING, KV_BINDING];
  world.database.exec(`
    INSERT INTO control_service_inventory (
      environment_id, record_kind, inventory_key, service_name, package_name,
      deployment_target, capability_manifest_digest, source_manifest_path,
      source_manifest_hash, generated_artifact_hash, source_kind, source_reference,
      status, review_state, operation_id, actor_id, created_at, updated_at
    ) VALUES (
      'test', 'service', 'authrim-test-plugin-runner', 'authrim-test-plugin-runner',
      '@authrim/ar-plugin-runner', 'test',
      '${'c'.repeat(64)}', 'manifest.json', '${'d'.repeat(64)}', '${'e'.repeat(64)}',
      'core_manifest', '@authrim/ar-plugin-runner', 'active', 'auto_registered',
      'source-op', 'test', 1, 1
    );`);
  const resourceMapJson =
    options.map ??
    JSON.stringify({
      schemaVersion: 1,
      resources: hostBindings.map((hostBindingRef) => ({ hostBindingRef })),
    });
  world.database
    .prepare(
      `INSERT INTO control_operation_targets (
         operation_id, target_kind, target_key, environment_id, service_name,
         subject_id, status, expected_source_version_id, previous_deployment_id,
         patch_result_version_id, patch_result_deployment_id, previous_restore_settings_json,
         smoke_attempt_count, consecutive_smoke_successes, not_before_at,
         payload_json, created_at, updated_at, completed_at
       ) VALUES (
         'source-op', 'plugin_binding_reconciliation', ?, 'test', 'authrim-test-plugin-runner',
         ?, ?, 'version-old', 'deployment-old', 'version-bound', 'deployment-bound', '{}',
         3, 3, 1, ?, 1, 1, 1
       )`
    )
    .run(
      world.installationId,
      world.installationId,
      options.state ?? 'succeeded',
      JSON.stringify({
        tenantId: 'tenant-a',
        desiredBindingsJson: '[]',
        resourceMapJson,
        bindingGeneration: 1,
      })
    );
}
