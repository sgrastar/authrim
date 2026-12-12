import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudflareControlApiClient,
  CloudflareD1Query,
} from '@authrim/ar-lib-core/control-plane';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { executeSetupPluginCleanupOperator } from '../core/plugin-control-cleanup-operator-executor.js';
import type { PendingPluginControlCleanupOperation } from '../core/control-operator-operations.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const FINGERPRINT = 'a'.repeat(64);
type SqlValue = string | number | null | Uint8Array;

function queryResult(sql: string, statement: StatementSync, params: readonly unknown[] = []) {
  const values = params as SqlValue[];
  if (/^\s*(SELECT|WITH|PRAGMA)/iu.test(sql) || /\bRETURNING\b/iu.test(sql)) {
    return { success: true, results: statement.all(...values), meta: { changes: 0 } };
  }
  const result = statement.run(...values);
  return { success: true, results: [], meta: { changes: Number(result.changes) } };
}

function notFound(): Error & { status: number } {
  return Object.assign(new Error('not_found'), { status: 404 });
}

describe('setup plugin cleanup operator executor', () => {
  let database: DatabaseSync;
  let managedD1: { uuid: string; name: string } | null;
  const deleteD1 = vi.fn();
  const deleteKv = vi.fn();

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    database.exec('PRAGMA foreign_keys = ON');
    managedD1 = { uuid: 'managed-d1-id', name: 'managed-d1-name' };
    deleteD1.mockReset().mockImplementation(async () => {
      managedD1 = null;
    });
    deleteKv.mockReset();
    const cleanupPayload = JSON.stringify({
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      sourceOperationId: 'source-op',
      cleanupGeneration: 1,
      lifecycleGeneration: 1,
      reason: 'canceled_pre_activation',
      bindingNames: [],
      bindingPresenceRequired: false,
      deleteManagedResources: true,
    });
    const managedItemPayload = JSON.stringify({
      logicalResourceId: 'state',
      deterministicName: 'managed-d1-name',
      providerName: 'managed-d1-name',
      lifecycleMode: 'managed',
      lifecycleGeneration: 1,
      ownershipFingerprint: FINGERPRINT,
      deleteProviderResource: true,
    });
    const existingItemPayload = JSON.stringify({
      logicalResourceId: 'cache',
      deterministicName: 'external-kv-name',
      providerName: 'external-kv-name',
      lifecycleMode: 'existing',
      lifecycleGeneration: 1,
      ownershipFingerprint: 'b'.repeat(64),
      deleteProviderResource: false,
    });
    database.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
      ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, completed_at, updated_at
      ) VALUES (
        'source-op', 'test', 'provision_plugin_resources', 'source-op', 'canceled',
        'admin', 1, 1, 1, 1
      );
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, last_error_code, last_error_redacted,
        created_at, updated_at
      ) VALUES (
        'cleanup-op', 'test', 'cleanup_plugin_resources', 'cleanup-op', 'blocked',
        'admin', 0, 'operator_action_required', 'operator_action_required', 100, 100
      );
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_scope, origin_operation_id,
        plugin_installation_id, tenant_id, resource_kind, logical_id, binding_name,
        deterministic_name, ownership_fingerprint, lifecycle_mode, lifecycle_generation,
        provider_create_state, provider_resource_id, provider_name,
        provider_identity_checkpointed_at, desired_spec_json, provisioning_state,
        created_at, updated_at
      ) VALUES
        ('managed-resource', 'test', 'plugin', 'plugin_install_instance', 'source-op',
         'installation-a', 'tenant-a', 'd1', 'state', 'PLUGIN_STATE',
         'managed-d1-name', '${FINGERPRINT}', 'managed', 1,
         'identified', 'managed-d1-id', 'managed-d1-name', 100,
         '${JSON.stringify({
           ownershipFingerprint: FINGERPRINT,
           ownership: 'authrim_managed',
           deleteProviderResource: true,
         })}', 'active', 100, 100),
        ('existing-resource', 'test', 'plugin', 'plugin_install_instance', 'source-op',
         'installation-a', 'tenant-a', 'kv_namespace', 'cache', 'PLUGIN_CACHE',
         'external-kv-name', '${'b'.repeat(64)}', 'existing', 1,
         'not_started', 'external-kv-id', 'external-kv-name', NULL,
         '${JSON.stringify({
           ownershipFingerprint: 'b'.repeat(64),
           ownership: 'external_reference',
           deleteProviderResource: false,
         })}', 'active', 100, 100);
      INSERT INTO control_operation_targets (
        operation_id, target_kind, target_key, environment_id, service_name,
        subject_id, status, payload_json, created_at, updated_at
      ) VALUES (
        'cleanup-op', 'plugin_cleanup', 'plugin_cleanup', 'test', NULL,
        'installation-a', 'requested', '${cleanupPayload}', 100, 100
      );
      INSERT INTO control_operation_targets (
        operation_id, target_kind, target_key, environment_id, subject_id,
        secondary_key, binding_ref, observed_resource_id, status, payload_json,
        created_at, updated_at
      ) VALUES
        ('cleanup-op', 'plugin_cleanup_item', 'managed-resource', 'test', 'installation-a',
         'd1', 'PLUGIN_STATE', 'managed-d1-id', 'pending', '${managedItemPayload}', 100, 100),
        ('cleanup-op', 'plugin_cleanup_item', 'existing-resource', 'test', 'installation-a',
         'kv_namespace', 'PLUGIN_CACHE', 'external-kv-id', 'pending', '${existingItemPayload}', 100, 100);
      INSERT INTO control_operation_targets (
        operation_id, target_kind, target_key, environment_id, display_order,
        status, last_error_code, last_error_redacted, created_at, updated_at
      ) VALUES
        ('cleanup-op', 'step', 'remove_plugin_resource_bindings', 'test', 10, 'blocked',
         'operator_action_required', 'operator_action_required', 100, 100),
        ('cleanup-op', 'step', 'plugin_resource_quarantine_drain', 'test', 20, 'queued',
         NULL, NULL, 100, 100),
        ('cleanup-op', 'step', 'delete_managed_plugin_resources', 'test', 30, 'queued',
         NULL, NULL, 100, 100);
    `);
  });

  afterEach(() => database.close());

  function apiClient(): CloudflareControlApiClient {
    const value = {
      async queryD1(_databaseId: string, sql: string, params: unknown[] = []) {
        return [queryResult(sql, database.prepare(sql), params)];
      },
      async queryD1Batch(_databaseId: string, queries: readonly CloudflareD1Query[]) {
        database.exec('BEGIN IMMEDIATE');
        try {
          const result = queries.map((query) =>
            queryResult(query.sql, database.prepare(query.sql), query.params ?? [])
          );
          database.exec('COMMIT');
          return result;
        } catch (error) {
          if (database.isTransaction) database.exec('ROLLBACK');
          throw error;
        }
      },
      async getD1Database() {
        if (!managedD1) throw notFound();
        return managedD1;
      },
      deleteD1Database: deleteD1,
      listKvNamespaces: vi.fn(async () => [{ id: 'external-kv-id', title: 'external-kv-name' }]),
      deleteKvNamespace: deleteKv,
      listR2Buckets: vi.fn(async () => []),
      deleteR2Bucket: vi.fn(),
      listWorkerDeployments: vi.fn(),
      getWorkerSettings: vi.fn(),
      patchWorkerSettings: vi.fn(),
    };
    return value as unknown as CloudflareControlApiClient;
  }

  function operation(overrides: Partial<PendingPluginControlCleanupOperation> = {}) {
    return {
      operationId: 'cleanup-op',
      environmentId: 'test',
      operationKind: 'cleanup_plugin_resources',
      status: 'blocked',
      lastErrorCode: 'operator_action_required',
      attemptCount: 0,
      createdAt: 100,
      updatedAt: 100,
      pluginInstallationId: 'installation-a',
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      sourceOperationId: 'source-op',
      lifecycleGeneration: 1,
      reason: 'canceled_pre_activation',
      state: 'requested',
      workerScriptName: null,
      bindingNames: [],
      bindingPresenceRequired: false,
      drainNotBefore: null,
      currentStep: 'binding',
      resources: [
        {
          pluginResourceId: 'managed-resource',
          kind: 'd1',
          lifecycleMode: 'managed',
          providerResourceId: 'managed-d1-id',
          providerName: 'managed-d1-name',
          ownershipFingerprint: FINGERPRINT,
          deleteProviderResource: true,
          state: 'pending',
        },
        {
          pluginResourceId: 'existing-resource',
          kind: 'kv_namespace',
          lifecycleMode: 'existing',
          providerResourceId: 'external-kv-id',
          providerName: 'external-kv-name',
          ownershipFingerprint: 'b'.repeat(64),
          deleteProviderResource: false,
          state: 'pending',
        },
      ],
      ...overrides,
    } satisfies PendingPluginControlCleanupOperation;
  }

  it('uses the canonical quarantine, deletes managed resources, and detaches existing ones', async () => {
    const client = apiClient();
    await expect(
      executeSetupPluginCleanupOperator({
        controlDatabaseId: 'control-id',
        operation: operation(),
        client,
        executionId: 'test-a',
        now: () => 100,
      })
    ).resolves.toEqual({
      operationId: 'cleanup-op',
      state: 'awaiting_quarantine',
      errorCode: null,
      nextAttemptAt: 1900,
    });
    expect(deleteD1).not.toHaveBeenCalled();

    await expect(
      executeSetupPluginCleanupOperator({
        controlDatabaseId: 'control-id',
        operation: operation({
          state: 'quarantined',
          currentStep: 'quarantine',
          drainNotBefore: 1900,
          resources: operation().resources.map((item) => ({ ...item, state: 'quarantined' })),
        }),
        client,
        executionId: 'test-waiting',
        now: () => 1000,
      })
    ).resolves.toEqual({
      operationId: 'cleanup-op',
      state: 'awaiting_quarantine',
      errorCode: null,
      nextAttemptAt: 1900,
    });
    expect(
      database
        .prepare(
          `SELECT status, next_attempt_at, last_error_code
             FROM control_operations WHERE operation_id = 'cleanup-op'`
        )
        .get()
    ).toEqual({
      status: 'blocked',
      next_attempt_at: 1900,
      last_error_code: 'operator_action_required',
    });
    expect(
      database
        .prepare(
          `SELECT status, next_attempt_at, last_error_code
             FROM control_operation_targets
            WHERE operation_id = 'cleanup-op'
              AND target_kind = 'step'
              AND target_key = 'plugin_resource_quarantine_drain'`
        )
        .get()
    ).toEqual({
      status: 'blocked',
      next_attempt_at: 1900,
      last_error_code: 'operator_action_required',
    });
    expect(deleteD1).not.toHaveBeenCalled();

    await expect(
      executeSetupPluginCleanupOperator({
        controlDatabaseId: 'control-id',
        operation: operation({
          state: 'quarantined',
          currentStep: 'quarantine',
          drainNotBefore: 1900,
          resources: operation().resources.map((item) => ({ ...item, state: 'quarantined' })),
        }),
        client,
        executionId: 'test-b',
        now: () => 1900,
      })
    ).resolves.toMatchObject({ state: 'succeeded' });

    expect(deleteD1).toHaveBeenCalledWith('managed-d1-id');
    expect(deleteKv).not.toHaveBeenCalled();
    const cleanupItems = (
      database
        .prepare(
          `SELECT status, payload_json
             FROM control_operation_targets
            WHERE operation_id = 'cleanup-op' AND target_kind = 'plugin_cleanup_item'`
        )
        .all() as Array<{ status: string; payload_json: string }>
    )
      .map((row) => ({
        lifecycle_mode: (JSON.parse(row.payload_json) as { lifecycleMode: string }).lifecycleMode,
        state: row.status,
      }))
      .sort((left, right) => left.lifecycle_mode.localeCompare(right.lifecycle_mode));
    expect(cleanupItems).toEqual([
      { lifecycle_mode: 'existing', state: 'detached' },
      { lifecycle_mode: 'managed', state: 'deleted' },
    ]);
    expect(
      database
        .prepare(`SELECT status FROM control_operations WHERE operation_id = 'cleanup-op'`)
        .get()
    ).toEqual({ status: 'succeeded' });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_resources WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('returns and persists only stable codes when a provider error contains a secret', async () => {
    const client = apiClient();
    await executeSetupPluginCleanupOperator({
      controlDatabaseId: 'control-id',
      operation: operation(),
      client,
      executionId: 'test-a',
      now: () => 100,
    });
    deleteD1.mockRejectedValueOnce(new Error('provider sk_live_unexpected_secret'));

    await expect(
      executeSetupPluginCleanupOperator({
        controlDatabaseId: 'control-id',
        operation: operation({
          state: 'quarantined',
          currentStep: 'quarantine',
          drainNotBefore: 1900,
          resources: operation().resources.map((item) => ({ ...item, state: 'quarantined' })),
        }),
        client,
        executionId: 'test-b',
        now: () => 1900,
      })
    ).rejects.toThrow('control_plugin_cleanup_operator_provider_failed');

    expect(
      JSON.stringify(database.prepare('SELECT * FROM control_operations').all())
    ).not.toContain('sk_live_unexpected_secret');
    expect(
      database
        .prepare(
          `SELECT status, last_error_code FROM control_operations WHERE operation_id = 'cleanup-op'`
        )
        .get()
    ).toEqual({ status: 'blocked', last_error_code: 'operator_action_required' });
  });
});
