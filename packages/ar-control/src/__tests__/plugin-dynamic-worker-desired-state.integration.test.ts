import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginDynamicWorkerDesiredStateService } from '../plugin-dynamic-worker-desired-state';
import {
  MANIFEST_DIGEST,
  VERSION_DIGEST,
  aggregate,
  d1,
  seededDatabase,
} from './support/plugin-dynamic-fixtures';

describe('PluginDynamicWorkerDesiredStateService', () => {
  let database: DatabaseSync;
  let service: PluginDynamicWorkerDesiredStateService;

  beforeEach(() => {
    database = seededDatabase();
    service = new PluginDynamicWorkerDesiredStateService(d1(database), () => 1_800_000_000);
  });

  afterEach(() => database.close());

  it('derives an approved tenant-scoped plan without provider resource inputs', async () => {
    const plan = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
    });

    expect(plan).toMatchObject({
      environmentId: 'test',
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
      capabilityManifestDigest: MANIFEST_DIGEST,
      bindings: [
        {
          name: 'TENANT_PROFILE',
          interface: 'authrim.account_metadata.v1',
          scope: 'tenant',
        },
      ],
    });
    expect(plan.installationId).toMatch(/^plugin-installation-v1-[a-f0-9]{64}$/u);
  });

  it('atomically reflects Runner state and remains idempotent', async () => {
    const plan = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
    });
    const input = {
      installationId: plan.installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'enabled' as const,
      configVersion: 2,
      pinnedVersionDigest: VERSION_DIGEST,
      resourceSelections: [],
    };

    const first = await service.sync('test', input);
    const second = await service.sync('test', input);

    expect(second).toEqual(first);
    expect(
      database
        .prepare(
          `SELECT desired_spec_json, observed_spec_json, desired_state AS status
             FROM control_service_bindings
            WHERE binding_scope = 'plugin_dynamic'`
        )
        .get()
    ).toMatchObject({ status: 'active' });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_operations
          WHERE operation_kind = 'sync_plugin_dynamic_worker_bindings'`
        )
        .get()
    ).toEqual({ count: 1 });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_audit_events
          WHERE event_type = 'plugin.dynamic_worker.bindings.synced'`
        )
        .get()
    ).toEqual({ count: 1 });
  });

  it('marks all installation bindings deleted when Runner disables the plugin', async () => {
    const plan = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
    });
    await service.sync('test', {
      installationId: plan.installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'enabled',
      configVersion: 1,
      pinnedVersionDigest: VERSION_DIGEST,
      resourceSelections: [],
    });
    database
      .prepare(
        `UPDATE control_service_inventory
            SET status = 'disabled', review_state = 'flagged', reviewed_by = 'reviewer',
                reviewed_at = 2
          WHERE record_kind = 'external_source'
            AND inventory_key = 'plugin_manifest:plugin-a'`
      )
      .run();
    await expect(
      service.plan('test', { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true })
    ).rejects.toThrow('control_plugin_manifest_unavailable');

    const disabled = await service.sync('test', {
      installationId: plan.installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'disabled',
      configVersion: 1,
      pinnedVersionDigest: null,
      resourceSelections: [],
    });

    expect(disabled.bindingStatus).toBe('deleted');
    expect(
      database
        .prepare(
          `SELECT desired_state FROM control_service_bindings WHERE binding_scope = 'plugin_dynamic'`
        )
        .get()
    ).toEqual({ desired_state: 'disabled' });
  });

  it('defaults resources to managed and supports an explicit non-owned existing reference', async () => {
    const resources = [
      {
        schemaVersion: 1,
        logicalResourceId: 'plugin-state',
        binding: 'PLUGIN_STATE',
        kind: 'd1',
        scope: 'tenant',
        access: 'read_write',
        provisioning: { defaultMode: 'managed', allowExisting: true },
        migrationStream: 'plugin/plugin-a/state',
      },
    ];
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

    const managed = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
    });
    expect(managed.resources).toEqual([
      expect.objectContaining({ logicalResourceId: 'plugin-state', lifecycleMode: 'managed' }),
    ]);

    const resourceSelections = [
      {
        logicalResourceId: 'plugin-state',
        mode: 'existing' as const,
        providerResourceId: 'existing-db-id',
        providerName: 'existing-plugin-state',
      },
    ];
    const existing = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
      resourceSelections,
    });
    expect(existing.resources).toEqual([
      expect.objectContaining({
        lifecycleMode: 'existing',
        providerResourceId: 'existing-db-id',
        providerName: 'existing-plugin-state',
      }),
    ]);

    const prepared = await service.prepare('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
      resourceSelections,
    });
    expect(prepared.readiness).toBe('pending');
    expect(prepared.operationId).toMatch(/^op_plugin_resources_[a-f0-9]{32}$/u);
    await expect(
      service.getPreparation('test', {
        tenantId: 'tenant-a',
        pluginId: 'plugin-a',
        enabled: true,
      })
    ).resolves.toMatchObject({
      operationId: prepared.operationId,
      readiness: 'pending',
      resources: [
        expect.objectContaining({
          lifecycleMode: 'existing',
          providerResourceId: 'existing-db-id',
        }),
      ],
    });
    await expect(
      service.sync('test', {
        installationId: existing.installationId,
        tenantId: 'tenant-a',
        pluginId: 'plugin-a',
        state: 'enabled',
        configVersion: 1,
        pinnedVersionDigest: VERSION_DIGEST,
        resourceSelections,
      })
    ).rejects.toThrow('control_plugin_resources_not_ready');
    database
      .prepare(
        `UPDATE control_resources
            SET provisioning_state = 'active',
                migration_state = 'ready',
                migration_expected_file_count = 0,
                migration_applied_file_count = 0,
                migration_completed_at = 2,
                updated_at = 2
          WHERE resource_class = 'plugin'
            AND plugin_installation_id = ?`
      )
      .run(existing.installationId);

    await expect(
      service.getPreparation('test', {
        tenantId: 'tenant-a',
        pluginId: 'plugin-a',
        enabled: true,
      })
    ).resolves.toMatchObject({ operationId: prepared.operationId, readiness: 'ready' });

    await service.sync('test', {
      installationId: existing.installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'enabled',
      configVersion: 1,
      pinnedVersionDigest: VERSION_DIGEST,
      resourceSelections,
    });
    const reflected = database
      .prepare(
        `SELECT lifecycle_mode, provider_resource_id, provider_name,
                provisioning_state AS status, desired_spec_json
           FROM control_resources
          WHERE resource_class = 'plugin'`
      )
      .get() as Record<string, unknown>;
    expect(reflected).toMatchObject({
      lifecycle_mode: 'existing',
      provider_resource_id: 'existing-db-id',
      provider_name: 'existing-plugin-state',
      status: 'active',
    });
    expect(JSON.parse(String(reflected.desired_spec_json))).toMatchObject({
      ownership: 'external_reference',
      deleteProviderResource: false,
    });

    await service.sync('test', {
      installationId: existing.installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'disabled',
      configVersion: 1,
      pinnedVersionDigest: null,
      resourceSelections: [],
    });
    expect(
      database
        .prepare(
          `SELECT lifecycle_mode, provider_resource_id, provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({
      lifecycle_mode: 'existing',
      provider_resource_id: 'existing-db-id',
      status: 'active',
    });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_operations
            WHERE operation_kind = 'provision_plugin_resources'`
        )
        .get()
    ).toEqual({ count: 1 });
    expect(
      database
        .prepare(
          `SELECT migration_stream_id AS stream_id,
                  migration_release_id AS release_id,
                  migration_manifest_digest AS manifest_digest,
                  migration_state AS state
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({
      stream_id: 'plugin/plugin-a/state',
      release_id: '0.4.0',
      manifest_digest: 'f'.repeat(64),
      state: 'ready',
    });
  });

  it('rejects existing-resource selection unless the manifest explicitly allows it', async () => {
    const resources = [
      {
        schemaVersion: 1,
        logicalResourceId: 'plugin-cache',
        binding: 'PLUGIN_CACHE',
        kind: 'kv_namespace',
        scope: 'tenant',
        access: 'read_write',
        provisioning: { defaultMode: 'managed', allowExisting: false },
        migrationStream: null,
      },
    ];
    database
      .prepare(
        `UPDATE control_service_inventory
            SET payload_json = ?
          WHERE record_kind = 'external_source'
            AND inventory_key = 'plugin_manifest:plugin-a'`
      )
      .run(aggregate(undefined, resources));

    await expect(
      service.plan('test', {
        tenantId: 'tenant-a',
        pluginId: 'plugin-a',
        enabled: true,
        resourceSelections: [
          {
            logicalResourceId: 'plugin-cache',
            mode: 'existing',
            providerResourceId: 'existing-kv-id',
            providerName: 'existing-plugin-cache',
          },
        ],
      })
    ).rejects.toThrow('control_plugin_existing_resource_forbidden');
  });

  it('fails closed on wrong-tenant installation identity and does not mutate desired state', async () => {
    const plan = await service.plan('test', {
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      enabled: true,
    });

    await expect(
      service.sync('test', {
        installationId: plan.installationId,
        tenantId: 'tenant-b',
        pluginId: 'plugin-a',
        state: 'enabled',
        configVersion: 1,
        pinnedVersionDigest: VERSION_DIGEST,
        resourceSelections: [],
      })
    ).rejects.toThrow('control_plugin_installation_mismatch');
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_service_bindings WHERE binding_scope = 'plugin_dynamic'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('fails closed when the registered binding projection differs from the manifest aggregate', async () => {
    database
      .prepare(
        `UPDATE control_service_bindings
            SET binding_name = 'ACCOUNT_METADATA'
          WHERE binding_scope = 'external_capability'`
      )
      .run();

    await expect(
      service.plan('test', { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true })
    ).rejects.toThrow('control_plugin_manifest_binding_mismatch');
  });

  it('rejects flagged manifests and raw tenant database bindings', async () => {
    database
      .prepare(
        `UPDATE control_service_inventory
            SET review_state = 'flagged', reviewed_by = 'reviewer', reviewed_at = 2
          WHERE record_kind = 'external_source'
            AND inventory_key = 'plugin_manifest:plugin-a'`
      )
      .run();
    await expect(
      service.plan('test', { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true })
    ).rejects.toThrow('control_plugin_manifest_unavailable');

    database
      .prepare(
        `UPDATE control_service_inventory
            SET review_state = 'auto_registered', reviewed_by = NULL, reviewed_at = NULL,
                payload_json = ?
          WHERE record_kind = 'external_source'
            AND inventory_key = 'plugin_manifest:plugin-a'`
      )
      .run(aggregate([{ name: 'DB', interface: 'authrim.account_metadata.v1' }]));
    database
      .prepare(
        `UPDATE control_service_bindings SET binding_name = 'DB'
          WHERE binding_scope = 'external_capability'`
      )
      .run();
    await expect(
      service.plan('test', { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true })
    ).rejects.toThrow('control_plugin_manifest_binding_invalid');
  });
});
