import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginDynamicWorkerDesiredStateService } from '../plugin-dynamic-worker-desired-state';
import { d1, seededDatabase, withStateResource } from './support/plugin-dynamic-fixtures';

const INPUT = { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true };
let database: DatabaseSync;
let service: PluginDynamicWorkerDesiredStateService;

beforeEach(() => {
  database = seededDatabase();
  service = new PluginDynamicWorkerDesiredStateService(d1(database), () => 1_800_000_000);
});
afterEach(() => database.close());

const count = (sql: string) => (database.prepare(sql).get() as { n: number }).n;

describe('prepare without resources', () => {
  it('reports not_required without creating any operation', async () => {
    const result = await service.prepare('test', INPUT);
    expect(result).toMatchObject({ operationId: null, readiness: 'not_required', enabled: true });
    expect(count('SELECT COUNT(*) AS n FROM control_operations')).toBe(1);
  });

  it('refuses to prepare a disabled installation', async () => {
    await expect(service.prepare('test', { ...INPUT, enabled: false })).rejects.toThrow(
      /^control_plugin_resource_prepare_disabled$/u
    );
  });
});

describe('prepare with a managed d1 resource', () => {
  beforeEach(() => withStateResource(database));

  it('creates one queued operation, steps, pins, resource and migration state', async () => {
    const prepared = await service.prepare('test', INPUT);
    expect(prepared.readiness).toBe('pending');
    expect(prepared.operationId).toMatch(/^op_plugin_resources_[a-f0-9]{32}$/u);
    const operation = database
      .prepare(
        `SELECT status, requested_by_type, requested_by_id, attempt_count, created_at, updated_at,
                idempotency_key, release_pins_json
           FROM control_operations WHERE operation_id = ?`
      )
      .get(prepared.operationId) as Record<string, unknown>;
    expect(operation).toMatchObject({
      status: 'queued',
      requested_by_type: 'admin',
      requested_by_id: 'ar-management',
      attempt_count: 0,
      created_at: 1_800_000_000,
      updated_at: 1_800_000_000,
    });
    expect(String(operation.idempotency_key)).toMatch(/^plugin-resources:[a-f0-9]{64}$/u);
    const steps = database
      .prepare(
        `SELECT target_key AS step_key, display_order, status
           FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'step'
          ORDER BY display_order`
      )
      .all(prepared.operationId) as { step_key: string; display_order: number; status: string }[];
    expect(steps.map((step) => [step.display_order, step.status])).toEqual([
      [0, 'queued'],
      [10, 'queued'],
      [20, 'queued'],
    ]);
    expect(
      steps.map((step) => step.step_key.replace(/plugin_resource_[a-f0-9]{20}/u, 'P'))
    ).toEqual(['P_provider', 'P_migration', 'P_binding']);
    expect(JSON.parse(String(operation.release_pins_json))).toEqual([
      {
        streamId: 'plugin/plugin-a/state',
        releaseId: '0.4.0',
        manifestDigest: 'f'.repeat(64),
        pinnedAt: 1_800_000_000,
      },
    ]);
    expect(
      database
        .prepare(
          `SELECT provisioning_state AS status, lifecycle_mode, lifecycle_generation,
                  resource_kind, binding_name, resource_scope
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([
      {
        status: 'pending',
        lifecycle_mode: 'managed',
        lifecycle_generation: 1,
        resource_kind: 'd1',
        binding_name: 'PLUGIN_STATE',
        resource_scope: 'tenant',
      },
    ]);
    expect(
      database
        .prepare(
          `SELECT migration_state AS state, updated_at
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([{ state: 'requested', updated_at: 1_800_000_000 }]);
  });

  it('is idempotent and reflects the readiness of the stored resources', async () => {
    const first = await service.prepare('test', INPUT);
    const again = await service.prepare('test', INPUT);
    expect(again).toEqual(first);
    expect(count('SELECT COUNT(*) AS n FROM control_operations')).toBe(3);
    const setStatus = (status: string) =>
      database
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = ?, provider_resource_id = 'db-1', provider_name = 'name-1'
            WHERE resource_class = 'plugin'`
        )
        .run(status);
    for (const [status, readiness] of [
      ['active', 'ready'],
      ['failed', 'blocked'],
      ['provisioning', 'pending'],
      ['ready', 'pending'],
      ['deleting', 'pending'],
    ] as const) {
      setStatus(status);
      await expect(service.prepare('test', INPUT)).resolves.toMatchObject({
        operationId: first.operationId,
        readiness,
      });
    }
  });

  it('blocks while an earlier cleanup is unfinished', async () => {
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, updated_at
      ) VALUES ('cleanup-op', 'test', 'cleanup_plugin_resources', 'cleanup-1', 'queued', 'admin', 0, 1, 1);
    `);
    const installation = (await service.plan('test', INPUT)).installationId;
    database
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, subject_id,
           status, payload_json, created_at, updated_at
         ) VALUES ('cleanup-op', 'plugin_cleanup', 'plugin_cleanup', 'test', ?, 'requested', ?, 1, 1)`
      )
      .run(
        installation,
        JSON.stringify({
          tenantId: 'tenant-a',
          pluginId: 'plugin-a',
          sourceOperationId: 'manifest-op',
          cleanupGeneration: 1,
          reason: 'uninstall',
          deleteManagedResources: true,
        })
      );
    await expect(service.prepare('test', INPUT)).resolves.toMatchObject({
      operationId: 'cleanup-op',
      readiness: 'blocked',
    });
    expect(
      count("SELECT COUNT(*) AS n FROM control_resources WHERE resource_class = 'plugin'")
    ).toBe(0);
    database
      .prepare(
        `UPDATE control_operation_targets SET status = 'blocked' WHERE target_kind = 'plugin_cleanup'`
      )
      .run();
    await expect(service.prepare('test', INPUT)).resolves.toMatchObject({ readiness: 'blocked' });
  });

  it('numbers a new lifecycle after a finished cleanup', async () => {
    const installation = (await service.plan('test', INPUT)).installationId;
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, completed_at, updated_at
      ) VALUES ('cleanup-op', 'test', 'cleanup_plugin_resources', 'cleanup-1', 'succeeded', 'admin', 0, 1, 1, 1);
    `);
    database
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, subject_id,
           status, not_before_at, payload_json, created_at, updated_at, completed_at
         ) VALUES ('cleanup-op', 'plugin_cleanup', 'plugin_cleanup', 'test', ?, 'completed', 1, ?, 1, 1, 1)`
      )
      .run(
        installation,
        JSON.stringify({
          tenantId: 'tenant-a',
          pluginId: 'plugin-a',
          sourceOperationId: 'manifest-op',
          cleanupGeneration: 4,
          reason: 'uninstall',
          deleteManagedResources: true,
        })
      );
    await service.prepare('test', INPUT);
    expect(
      database
        .prepare(
          `SELECT lifecycle_generation FROM control_resources WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([{ lifecycle_generation: 5 }]);
  });

  it('requires an active migration release for the declared stream', async () => {
    database.exec('DELETE FROM control_migration_release_catalog');
    await expect(service.prepare('test', INPUT)).rejects.toThrow(
      /^control_plugin_migration_release_unavailable$/u
    );
    expect(
      count("SELECT COUNT(*) AS n FROM control_resources WHERE resource_class = 'plugin'")
    ).toBe(0);
  });

  it.each([
    [
      'a changed desired spec',
      `UPDATE control_resources SET desired_spec_json = '{}' WHERE resource_class = 'plugin'`,
      'control_plugin_resource_immutable',
    ],
    [
      'a changed lifecycle mode',
      `UPDATE control_resources SET lifecycle_mode = 'existing', provider_resource_id = 'x', provider_name = 'y' WHERE resource_class = 'plugin'`,
      'control_plugin_resource_immutable',
    ],
  ])('refuses to re-prepare after %s', async (_name, sql, code) => {
    await service.prepare('test', INPUT);
    database.exec(sql);
    await expect(service.prepare('test', INPUT)).rejects.toThrow(new RegExp(`^${code}$`, 'u'));
  });

  it('refuses a stored resource the plan no longer declares', async () => {
    await service.prepare('test', INPUT);
    database
      .prepare(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, resource_scope,
           logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
           ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_resource_id, provider_name, created_at, updated_at
         )
         SELECT 'extra-id', environment_id, 'plugin', resource_kind, resource_scope,
           'other-resource', tenant_id, plugin_installation_id, 'OTHER_BINDING', 'other-det-name',
           ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_resource_id, provider_name, created_at, updated_at
          FROM control_resources
         WHERE resource_class = 'plugin'
         LIMIT 1`
      )
      .run();
    await expect(service.prepare('test', INPUT)).rejects.toThrow(
      /^control_plugin_resource_set_immutable$/u
    );
  });

  it('refuses stored resources of different lifecycle generations', async () => {
    await service.prepare('test', INPUT);
    database
      .prepare(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, resource_scope,
           logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
           ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_resource_id, provider_name, created_at, updated_at
         )
         SELECT 'extra-id', environment_id, 'plugin', resource_kind, resource_scope,
           'other-resource', tenant_id, plugin_installation_id, 'OTHER_BINDING', 'other-det-name',
           ownership_fingerprint, lifecycle_mode, 7, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_resource_id, provider_name, created_at, updated_at
          FROM control_resources
         WHERE resource_class = 'plugin'
         LIMIT 1`
      )
      .run();
    await expect(service.prepare('test', INPUT)).rejects.toThrow(
      /^control_plugin_resource_generation_mismatch$/u
    );
  });

  it('refuses stored resources that belong to different operations', async () => {
    await service.prepare('test', INPUT);
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, updated_at
      ) VALUES ('other-op', 'test', 'provision_plugin_resources', 'other-key', 'queued', 'admin', 0, 1, 1);
    `);
    database
      .prepare(
        `UPDATE control_resources SET origin_operation_id = 'other-op' WHERE resource_class = 'plugin'`
      )
      .run();
    await expect(service.prepare('test', INPUT)).resolves.toMatchObject({
      operationId: 'other-op',
    });
  });
});
