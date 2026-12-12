import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudflareWorkerSettings } from '@authrim/ar-lib-core/control-plane';
import {
  PluginResourceBindingReconciler,
  pluginResourceHostBindingRef,
} from '../plugin-resource-binding-reconciler';
import { handoffPluginResourceOperationsToSetup } from '../plugin-resource-operator-handoff';
import type { ControlEnv } from '../types';
import { controlDatabase, d1Over } from './support/sqlite-d1';

const OPERATION_ID = 'op-plugin-resources-a';
const INSTALLATION_ID = 'installation-a';
const FINGERPRINTS = {
  d1: 'a'.repeat(64),
  kv_namespace: 'b'.repeat(64),
  r2_bucket: 'c'.repeat(64),
};

const oldDeployment = {
  id: 'deployment-old',
  created_on: '2026-08-01T00:00:00.000Z',
  source: 'api',
  strategy: 'percentage' as const,
  versions: [{ percentage: 100, version_id: 'version-old' }],
};

const newDeployment = {
  id: 'deployment-new',
  created_on: '2026-08-01T00:00:01.000Z',
  source: 'api',
  strategy: 'percentage' as const,
  versions: [{ percentage: 100, version_id: 'version-new' }],
};

describe('PluginResourceBindingReconciler', () => {
  let database: DatabaseSync;
  let now: number;
  let smoke: ReturnType<
    typeof vi.fn<
      (input: unknown) => Promise<{
        operationId: string;
        installationId: string;
        observedVersionId: string;
        resourceCount: number;
      }>
    >
  >;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
    now = 100;
    const digest = '1'.repeat(64);
    database
      .prepare(
        `INSERT INTO control_environments (
           environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
         ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1)`
      )
      .run();
    database
      .prepare(
        `INSERT INTO control_operations (
           operation_id, environment_id, operation_kind, idempotency_key, status,
           requested_by_type, attempt_count, release_id, release_stream_id,
           release_manifest_digest, release_pinned_at, release_pins_json,
           created_at, started_at, updated_at
         ) VALUES (
           ?, 'test', 'provision_plugin_resources', 'plugin-resources:a',
           'running', 'admin', 1, 'release-a', 'plugin/plugin-a/state',
           ?, 1, ?, 1, 1, 1
         )`
      )
      .run(
        OPERATION_ID,
        digest,
        JSON.stringify([
          {
            streamId: 'plugin/plugin-a/state',
            releaseId: 'release-a',
            manifestDigest: digest,
            pinnedAt: 1,
          },
        ])
      );
    database.exec(`
      INSERT INTO control_service_inventory (
        environment_id, record_kind, inventory_key, service_name, package_name,
        deployment_target, capability_manifest_digest, source_manifest_path,
        source_manifest_hash, generated_artifact_hash, source_kind, source_reference,
        status, operation_id, actor_id, created_at, updated_at
      ) VALUES (
        'test', 'service', 'test-ar-plugin-runner', 'test-ar-plugin-runner',
        '@authrim/ar-plugin-runner', 'test-ar-plugin-runner', '${'d'.repeat(64)}',
        'packages/ar-plugin-runner/authrim.worker-capabilities.json',
        '${'e'.repeat(64)}', '${'f'.repeat(64)}', 'core_manifest',
        '@authrim/ar-plugin-runner', 'active', '${OPERATION_ID}', 'setup', 1, 1
      );
      INSERT INTO control_migration_release_catalog (
        environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
        state, registered_by_operation_id, registered_at, activated_at
      ) VALUES (
        'test', 'plugin/plugin-a/state', 'release-a', '${digest}',
        'releases/release-a/${digest}/manifest.json', 'active',
        '${OPERATION_ID}', 1, 1
      );
    `);
    for (const resource of [
      {
        id: 'resource-d1',
        logical: 'state',
        binding: 'PLUGIN_STATE',
        kind: 'd1',
        access: 'read_write',
        providerId: 'database-a',
        providerName: 'database-a-name',
      },
      {
        id: 'resource-kv',
        logical: 'cache',
        binding: 'PLUGIN_CACHE',
        kind: 'kv_namespace',
        access: 'read_only',
        providerId: 'namespace-a',
        providerName: 'namespace-a-name',
      },
      {
        id: 'resource-r2',
        logical: 'objects',
        binding: 'PLUGIN_OBJECTS',
        kind: 'r2_bucket',
        access: 'read_write',
        providerId: 'bucket-a-name',
        providerName: 'bucket-a-name',
      },
    ] as const) {
      const fingerprint = FINGERPRINTS[resource.kind];
      const stepPrefix = `plugin_resource_${fingerprint.slice(0, 20)}`;
      database
        .prepare(
          `INSERT INTO control_resources (
             resource_id, environment_id, resource_class, resource_kind, resource_scope,
             logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
             ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
             provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
             provider_create_state, provider_resource_id, provider_name,
             provider_creation_date, provider_ownership_marker_key, provider_ownership_id,
             provider_identity_checkpointed_at,
             migration_stream_id, migration_release_id, migration_manifest_digest,
             migration_operation_id, migration_state, migration_expected_file_count,
             migration_applied_file_count, migration_completed_at,
             created_at, updated_at
           ) VALUES (
             ?, 'test', 'plugin', ?, 'tenant', ?, 'tenant-a', ?, ?, ?, ?, 'managed', 1, 'present',
             'ready', ?, ?, '{}', 'identified', ?, ?, ?, ?, ?, 1,
             ?, ?, ?, ?, ?, ?, ?, ?,
             1, 1
           )`
        )
        .run(
          resource.id,
          resource.kind,
          resource.logical,
          INSTALLATION_ID,
          resource.binding,
          resource.providerName,
          fingerprint,
          OPERATION_ID,
          JSON.stringify({
            pluginId: 'plugin-a',
            binding: resource.binding,
            kind: resource.kind,
            access: resource.access,
            ownershipFingerprint: fingerprint,
            capabilityManifestDigest: '9'.repeat(64),
          }),
          resource.providerId,
          resource.providerName,
          resource.kind === 'r2_bucket' ? '2026-08-31T00:00:00.000Z' : null,
          resource.kind === 'r2_bucket' ? '.authrim/ownership/test' : null,
          resource.kind === 'r2_bucket' ? 'ownership-test' : null,
          resource.kind === 'd1' ? 'plugin/plugin-a/state' : null,
          resource.kind === 'd1' ? 'release-a' : null,
          resource.kind === 'd1' ? digest : null,
          resource.kind === 'd1' ? OPERATION_ID : null,
          resource.kind === 'd1' ? 'ready' : null,
          resource.kind === 'd1' ? 1 : null,
          resource.kind === 'd1' ? 1 : 0,
          resource.kind === 'd1' ? 1 : null
        );
      for (const [suffix, order, status] of [
        ['provider', 0, 'succeeded'],
        ['migration', 10, resource.kind === 'd1' ? 'succeeded' : 'skipped'],
        ['binding', 20, 'queued'],
      ] as const) {
        database
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, created_at, updated_at
             ) VALUES (?, 'step', ?, 'test', ?, ?, 1, 1)`
          )
          .run(OPERATION_ID, `${stepPrefix}_${suffix}`, order, status);
      }
    }
    smoke = vi.fn(async (input: unknown) => {
      const value = input as {
        operationId: string;
        installationId: string;
        expectedVersionId: string;
        resources: unknown[];
      };
      return {
        operationId: value.operationId,
        installationId: value.installationId,
        observedVersionId: value.expectedVersionId,
        resourceCount: value.resources.length,
      };
    });
  });

  afterEach(() => database.close());

  function env(): ControlEnv {
    return {
      CONTROL_DB: d1Over(database),
      MIGRATION_RELEASES: {} as ControlEnv['MIGRATION_RELEASES'],
      CLOUDFLARE_ACCOUNT_ID: 'account-a',
      SMOKE_AR_PLUGIN_RUNNER: {
        smokeTenantBinding: vi.fn(),
        smokePluginResourceBindings: smoke,
      },
    };
  }

  function reflectedBindings() {
    return [
      {
        name: pluginResourceHostBindingRef('d1', FINGERPRINTS.d1),
        type: 'd1',
        database_id: 'database-a',
      },
      {
        name: pluginResourceHostBindingRef('kv_namespace', FINGERPRINTS.kv_namespace),
        type: 'kv_namespace',
        namespace_id: 'namespace-a',
      },
      {
        name: pluginResourceHostBindingRef('r2_bucket', FINGERPRINTS.r2_bucket),
        type: 'r2_bucket',
        bucket_name: 'bucket-a-name',
      },
    ].sort((left, right) => left.name.localeCompare(right.name));
  }

  it('activates all resources only after three smokes and a delayed final smoke', async () => {
    const bindings = reflectedBindings();
    const api = {
      listWorkerDeployments: vi.fn(async () => [oldDeployment]),
      getWorkerSettings: vi.fn(async () => ({ bindings, compatibility_date: '2026-08-01' })),
      patchWorkerSettings: vi.fn(),
    };
    const reconciler = new PluginResourceBindingReconciler(d1Over(database), api, env(), () => now);

    await expect(reconciler.reconcile()).resolves.toEqual({
      attempted: 1,
      succeeded: 0,
      deferred: 1,
      blocked: 0,
    });
    expect(smoke).toHaveBeenCalledTimes(3);
    expect(api.patchWorkerSettings).not.toHaveBeenCalled();
    expect(
      database
        .prepare(
          `SELECT status AS state, consecutive_smoke_successes,
                  not_before_at AS stabilization_not_before
             FROM control_operation_targets
            WHERE target_kind = 'plugin_binding_reconciliation'`
        )
        .get()
    ).toEqual({
      state: 'stabilizing',
      consecutive_smoke_successes: 3,
      stabilization_not_before: 130,
    });
    expect(
      database
        .prepare(
          `SELECT DISTINCT provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([{ status: 'ready' }]);

    now = 131;
    await expect(reconciler.reconcile()).resolves.toEqual({
      attempted: 1,
      succeeded: 1,
      deferred: 0,
      blocked: 0,
    });
    expect(smoke).toHaveBeenCalledTimes(4);
    expect(
      database
        .prepare(
          `SELECT DISTINCT provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([{ status: 'active' }]);
    expect(database.prepare(`SELECT status FROM control_operations`).get()).toEqual({
      status: 'succeeded',
    });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_leases WHERE lease_kind = 'service_deployment'`
        )
        .get()
    ).toEqual({ count: 0 });
    const serializedSmoke = JSON.stringify(smoke.mock.calls);
    expect(serializedSmoke).not.toContain('database-a');
    expect(serializedSmoke).not.toContain('namespace-a');
    expect(serializedSmoke).not.toContain('bucket-a-name');
  });

  it('blocks an old-writer R2 row that lacks immutable ownership evidence', async () => {
    database
      .prepare(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, resource_scope,
           logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
           ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_create_state, provider_resource_id, provider_name, created_at, updated_at
         ) VALUES (
           'resource-r2-unverified', 'test', 'plugin', 'r2_bucket', 'tenant',
           'legacy-objects', 'tenant-a', ?, 'PLUGIN_LEGACY_OBJECTS', 'legacy-bucket-name',
           ?, 'managed', 1, 'present', 'provisioning', ?, ?, '{}',
           'legacy_unverified', 'legacy-bucket-name', 'legacy-bucket-name', 1, 1
         )`
      )
      .run(
        INSTALLATION_ID,
        '4'.repeat(64),
        OPERATION_ID,
        JSON.stringify({
          pluginId: 'plugin-a',
          binding: 'PLUGIN_LEGACY_OBJECTS',
          kind: 'r2_bucket',
          access: 'read_write',
          ownershipFingerprint: '4'.repeat(64),
          capabilityManifestDigest: '9'.repeat(64),
        })
      );
    const api = {
      listWorkerDeployments: vi.fn(),
      getWorkerSettings: vi.fn(),
      patchWorkerSettings: vi.fn(),
    };
    const reconciler = new PluginResourceBindingReconciler(d1Over(database), api, env(), () => now);

    await expect(reconciler.reconcile()).resolves.toEqual({
      attempted: 0,
      succeeded: 0,
      deferred: 0,
      blocked: 0,
    });
    expect(
      database.prepare(`SELECT status, last_error_code FROM control_operations`).get()
    ).toEqual({
      status: 'blocked',
      last_error_code: 'plugin_resource_provider_checkpoint_invalid',
    });
    expect(api.patchWorkerSettings).not.toHaveBeenCalled();
  });

  it('patches D1, KV, and R2 bindings together while preserving existing settings', async () => {
    const bindings = reflectedBindings();
    let listCount = 0;
    const api = {
      listWorkerDeployments: vi.fn(async () => {
        listCount += 1;
        return listCount < 3 ? [oldDeployment] : [newDeployment, oldDeployment];
      }),
      getWorkerSettings: vi
        .fn()
        .mockResolvedValueOnce({
          bindings: [{ name: 'PLUGIN_LOADER', type: 'worker_loader' }],
          compatibility_date: '2026-08-01',
          observability: { enabled: true },
        })
        .mockResolvedValueOnce({
          bindings: [{ name: 'PLUGIN_LOADER', type: 'worker_loader' }, ...bindings],
          compatibility_date: '2026-08-01',
          observability: { enabled: true },
        }),
      patchWorkerSettings: vi.fn(
        async (_scriptName: string, _settings: CloudflareWorkerSettings) => ({ bindings })
      ),
    };
    const reconciler = new PluginResourceBindingReconciler(d1Over(database), api, env(), () => now);

    await expect(reconciler.reconcile()).resolves.toMatchObject({ deferred: 1, blocked: 0 });
    expect(api.patchWorkerSettings).toHaveBeenCalledTimes(1);
    const patchedSettings = api.patchWorkerSettings.mock.calls[0]?.[1];
    expect(patchedSettings).toMatchObject({
      compatibility_date: '2026-08-01',
      observability: { enabled: true },
    });
    expect(
      patchedSettings?.bindings?.some(
        (binding) => binding.name === 'PLUGIN_LOADER' && binding.type === 'inherit'
      )
    ).toBe(true);
    for (const expectedBinding of bindings) {
      expect(
        patchedSettings?.bindings?.some(
          (binding) => JSON.stringify(binding) === JSON.stringify(expectedBinding)
        )
      ).toBe(true);
    }
    expect(
      database
        .prepare(
          `SELECT status AS state, patch_result_version_id
             FROM control_operation_targets
            WHERE target_kind = 'plugin_binding_reconciliation'`
        )
        .get()
    ).toEqual({ state: 'stabilizing', patch_result_version_id: 'version-new' });
  });

  it('does not call Cloudflare while Automatic provisioning is off and a patch is pending', async () => {
    const api = {
      listWorkerDeployments: vi.fn(),
      getWorkerSettings: vi.fn(),
      patchWorkerSettings: vi.fn(),
    };
    const reconciler = new PluginResourceBindingReconciler(
      d1Over(database),
      api,
      env(),
      () => now,
      false
    );

    await expect(reconciler.reconcile()).resolves.toMatchObject({ deferred: 1, blocked: 0 });
    expect(api.listWorkerDeployments).not.toHaveBeenCalled();
    expect(api.getWorkerSettings).not.toHaveBeenCalled();
    expect(api.patchWorkerSettings).not.toHaveBeenCalled();
    expect(smoke).not.toHaveBeenCalled();
  });

  it('adopts a response-lost settings patch without issuing a second mutation', async () => {
    const bindings = reflectedBindings();
    let mutated = false;
    const api = {
      listWorkerDeployments: vi.fn(async () =>
        mutated ? [newDeployment, oldDeployment] : [oldDeployment]
      ),
      getWorkerSettings: vi.fn(async () =>
        mutated
          ? {
              bindings: [{ name: 'PLUGIN_LOADER', type: 'worker_loader' }, ...bindings],
              compatibility_date: '2026-08-01',
            }
          : {
              bindings: [{ name: 'PLUGIN_LOADER', type: 'worker_loader' }],
              compatibility_date: '2026-08-01',
            }
      ),
      patchWorkerSettings: vi.fn(async () => {
        mutated = true;
        throw new Error('response_lost');
      }),
    };
    const reconciler = new PluginResourceBindingReconciler(d1Over(database), api, env(), () => now);

    await expect(reconciler.reconcile()).resolves.toMatchObject({ deferred: 1, blocked: 0 });
    expect(api.patchWorkerSettings).toHaveBeenCalledTimes(1);
    expect(
      database
        .prepare(
          `SELECT mutation_started, expected_source_version_id, previous_deployment_id
             FROM control_leases
            WHERE lease_kind = 'service_deployment'`
        )
        .get()
    ).toEqual({
      mutation_started: 1,
      expected_source_version_id: 'version-old',
      previous_deployment_id: 'deployment-old',
    });

    now = 130;
    await expect(reconciler.reconcile()).resolves.toMatchObject({ succeeded: 1, blocked: 0 });
    expect(api.patchWorkerSettings).toHaveBeenCalledTimes(1);
    expect(smoke).toHaveBeenCalledTimes(4);
    expect(
      database
        .prepare(
          `SELECT status AS state, patch_result_version_id
             FROM control_operation_targets
            WHERE target_kind = 'plugin_binding_reconciliation'`
        )
        .get()
    ).toEqual({ state: 'succeeded', patch_result_version_id: 'version-new' });
  });

  it('blocks activation when Runner reflects a different resource contract', async () => {
    smoke.mockImplementation(async (input: unknown) => {
      const value = input as {
        operationId: string;
        installationId: string;
        expectedVersionId: string;
      };
      return {
        operationId: value.operationId,
        installationId: value.installationId,
        observedVersionId: value.expectedVersionId,
        resourceCount: 2,
      };
    });
    const bindings = reflectedBindings();
    const reconciler = new PluginResourceBindingReconciler(
      d1Over(database),
      {
        listWorkerDeployments: vi.fn(async () => [oldDeployment]),
        getWorkerSettings: vi.fn(async () => ({ bindings })),
        patchWorkerSettings: vi.fn(),
      },
      env(),
      () => now
    );

    await expect(reconciler.reconcile()).resolves.toEqual({
      attempted: 1,
      succeeded: 0,
      deferred: 0,
      blocked: 1,
    });
    expect(database.prepare(`SELECT status FROM control_operations`).get()).toEqual({
      status: 'blocked',
    });
    expect(
      database
        .prepare(
          `SELECT DISTINCT provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .all()
    ).toEqual([{ status: 'ready' }]);
  });

  it('hands the first incomplete plugin resource step to setup when automation is off', async () => {
    database
      .prepare(
        `UPDATE control_operations
            SET status = 'waiting_retry', lock_owner = NULL, lock_expires_at = NULL,
                last_error_code = 'plugin_resource_provider_request_failed', next_attempt_at = ?
          WHERE operation_id = ?`
      )
      .run(now, OPERATION_ID);

    await expect(handoffPluginResourceOperationsToSetup(d1Over(database), now)).resolves.toBe(1);

    expect(
      database
        .prepare(`SELECT status, last_error_code FROM control_operations WHERE operation_id = ?`)
        .get(OPERATION_ID)
    ).toEqual({ status: 'blocked', last_error_code: 'operator_action_required' });
    const blocked = database
      .prepare(
        `SELECT target_key AS step_key, status, last_error_code
           FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'step' AND status = 'blocked'`
      )
      .all(OPERATION_ID);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({
      status: 'blocked',
      last_error_code: 'operator_action_required',
    });
    expect(
      database
        .prepare(
          `SELECT event_type, redacted_payload_json FROM control_audit_events
            WHERE operation_id = ? AND event_type = 'plugin.resources.operator_handoff'`
        )
        .get(OPERATION_ID)
    ).toEqual({
      event_type: 'plugin.resources.operator_handoff',
      redacted_payload_json:
        '{"reason":"operator_action_required","operationKind":"provision_plugin_resources"}',
    });
  });

  it('hands off only operations that require an unavailable optional resource class', async () => {
    database
      .prepare(
        `UPDATE control_resources
            SET provisioning_state = 'pending'
          WHERE resource_id = 'resource-kv'`
      )
      .run();
    const providerStep = `plugin_resource_${FINGERPRINTS.kv_namespace.slice(0, 20)}_provider`;
    database
      .prepare(
        `DELETE FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'step' AND target_key = ?`
      )
      .run(OPERATION_ID, providerStep);
    database
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, display_order,
           status, attempt_count, next_attempt_at, last_error_code, last_error_redacted,
           created_at, updated_at
         ) VALUES (?, 'step', ?, 'test', 0, 'waiting_retry', 1, ?,
                   'plugin_resource_provider_request_failed',
                   'plugin_resource_provider_request_failed', ?, ?)`
      )
      .run(OPERATION_ID, providerStep, now + 900, now, now);
    database
      .prepare(
        `UPDATE control_operations
            SET status = 'waiting_retry', lock_owner = NULL, lock_expires_at = NULL,
                last_error_code = 'plugin_resource_provider_request_failed', next_attempt_at = ?
          WHERE operation_id = ?`
      )
      .run(now + 900, OPERATION_ID);

    await expect(
      handoffPluginResourceOperationsToSetup(d1Over(database), now, {
        resourceKinds: ['r2_bucket'],
      })
    ).resolves.toBe(0);
    expect(database.prepare(`SELECT status FROM control_operations`).get()).toEqual({
      status: 'waiting_retry',
    });

    await expect(
      handoffPluginResourceOperationsToSetup(d1Over(database), now, {
        resourceKinds: ['kv_namespace'],
      })
    ).resolves.toBe(1);
    expect(
      database.prepare(`SELECT status, last_error_code FROM control_operations`).get()
    ).toEqual({ status: 'blocked', last_error_code: 'operator_action_required' });
  });
});
