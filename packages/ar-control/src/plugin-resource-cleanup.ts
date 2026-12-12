import {
  activeWorkerDeployment,
  assertControlPlaneRecordIsSecretFree,
  buildRemovingWorkerBindingsSettingsPatch,
  ensureManagedPluginResourceDeleted,
  verifyWorkerSettingsBindingsRemoved,
  type ControlPluginResourceCleanupRequest,
  type ControlPluginResourceCleanupView,
} from '@authrim/ar-lib-core/control-plane';
import { derivePluginInstallationId } from '@authrim/ar-lib-core';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type {
  ControlD1ApiClient,
  ControlKvApiClient,
  ControlR2ApiClient,
  ControlWorkersApiClient,
} from './control-api-clients';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_HOST_BINDING = /^PRES_(?:D1|KV|R2)_[A-F0-9]{24}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DRAIN_SECONDS = 30 * 60;
const LEASE_SECONDS = 15 * 60;
const RETRY_SECONDS = 30;
const RETRY_BUDGET_SECONDS = 2 * 60 * 60;

type CleanupState = ControlPluginResourceCleanupView['state'];

interface ResourceRow {
  plugin_resource_id: string;
  operation_id: string;
  resource_kind: 'd1' | 'kv_namespace' | 'r2_bucket';
  logical_resource_id: string;
  binding_name: string;
  deterministic_name: string;
  lifecycle_mode: 'managed' | 'existing';
  provider_resource_id: string | null;
  provider_name: string | null;
  desired_spec_json: string;
  lifecycle_generation: number;
}

interface RawBindingRow {
  service_name: string | null;
  status: string;
  payload_json: string;
}

interface RawCleanupTargetRow {
  operation_id: string;
  environment_id: string;
  subject_id: string | null;
  service_name: string | null;
  status: string;
  expected_source_version_id: string | null;
  previous_deployment_id: string | null;
  previous_restore_settings_json: string | null;
  not_before_at: number | null;
  last_error_code: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  payload_json: string;
}

interface CleanupRow {
  operation_id: string;
  environment_id: string;
  plugin_installation_id: string;
  tenant_id: string;
  plugin_id: string;
  source_operation_id: string;
  lifecycle_generation: number;
  reason: 'uninstall' | 'canceled_pre_activation';
  state: CleanupState;
  worker_script_name: string | null;
  binding_names_json: string;
  binding_presence_required: number;
  delete_managed_resources: boolean;
  quarantined_at: number | null;
  expected_source_version_id: string | null;
  previous_deployment_id: string | null;
  previous_restore_settings_json: string | null;
  drain_not_before: number | null;
  last_error_code: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  managed_resource_count: number;
  detached_resource_count: number;
  raw_payload_json: string;
}

interface RawCleanupItemRow {
  operation_id: string;
  target_key: string;
  subject_id: string | null;
  secondary_key: string | null;
  binding_ref: string | null;
  observed_resource_id: string | null;
  status: 'pending' | 'quarantined' | 'deleting' | 'deleted' | 'detached' | 'blocked';
  payload_json: string;
}

interface CleanupItemRow {
  operation_id: string;
  plugin_resource_id: string;
  resource_kind: 'd1' | 'kv_namespace' | 'r2_bucket';
  lifecycle_mode: 'managed' | 'existing';
  provider_resource_id: string;
  provider_name: string;
  ownership_fingerprint: string;
  delete_provider_resource: number;
  state: 'pending' | 'quarantined' | 'deleting' | 'deleted' | 'detached' | 'blocked';
  raw_payload_json: string;
}

interface DesiredSpec {
  ownershipFingerprint: string;
  ownership: 'authrim_managed' | 'external_reference';
  deleteProviderResource: boolean;
}

interface DeploymentLease {
  environmentId: string;
  workerScriptName: string;
  operationId: string;
  fencingToken: number;
  expectedSourceVersionId: string;
}

export interface PluginResourceCleanupClients {
  d1: Pick<ControlD1ApiClient, 'getD1Database' | 'deleteD1Database'>;
  kv: Pick<ControlKvApiClient, 'listKvNamespaces' | 'deleteKvNamespace'>;
  r2: Pick<ControlR2ApiClient, 'listR2Buckets' | 'deleteR2Bucket'>;
  workers: Pick<
    ControlWorkersApiClient,
    'getWorkerSettings' | 'patchWorkerSettings' | 'listWorkerDeployments'
  >;
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function fromDbCleanupStatus(status: string): CleanupState {
  if (status === 'completed' || status === 'succeeded') return 'succeeded';
  return status as CleanupState;
}

function parseCleanupItemRow(raw: RawCleanupItemRow): CleanupItemRow {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    } else {
      throw new Error('control_plugin_cleanup_item_invalid');
    }
  } catch {
    throw new Error('control_plugin_cleanup_item_invalid');
  }
  const lifecycleMode = payload.lifecycleMode === 'existing' ? 'existing' : 'managed';
  const deleteProvider =
    payload.deleteProviderResource === undefined
      ? lifecycleMode === 'managed'
        ? 1
        : 0
      : payload.deleteProviderResource === true || payload.deleteProviderResource === 1
        ? 1
        : 0;
  return {
    operation_id: raw.operation_id,
    plugin_resource_id: raw.target_key,
    resource_kind: (raw.secondary_key ?? 'd1') as CleanupItemRow['resource_kind'],
    lifecycle_mode: lifecycleMode,
    provider_resource_id: raw.observed_resource_id ?? '',
    provider_name:
      typeof payload.providerName === 'string'
        ? payload.providerName
        : typeof payload.deterministicName === 'string'
          ? payload.deterministicName
          : '',
    ownership_fingerprint:
      typeof payload.ownershipFingerprint === 'string' ? payload.ownershipFingerprint : '',
    delete_provider_resource: deleteProvider,
    state: raw.status,
    raw_payload_json: raw.payload_json,
  };
}

function hydrateCleanupRow(
  raw: RawCleanupTargetRow,
  items: readonly RawCleanupItemRow[]
): CleanupRow {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  let managedCount = 0;
  let detachedCount = 0;
  for (const rawItem of items) {
    const item = parseCleanupItemRow(rawItem);
    if (item.lifecycle_mode === 'managed') managedCount += 1;
    else detachedCount += 1;
  }
  const bindingNamesJson =
    typeof payload.bindingNamesJson === 'string'
      ? payload.bindingNamesJson
      : Array.isArray(payload.bindingNames)
        ? JSON.stringify(payload.bindingNames)
        : '[]';
  const bindingPresenceRequired =
    payload.bindingPresenceRequired === true || payload.bindingPresenceRequired === 1 ? 1 : 0;
  return {
    operation_id: raw.operation_id,
    environment_id: raw.environment_id,
    plugin_installation_id: raw.subject_id ?? '',
    tenant_id: typeof payload.tenantId === 'string' ? payload.tenantId : '',
    plugin_id: typeof payload.pluginId === 'string' ? payload.pluginId : '',
    source_operation_id:
      typeof payload.sourceOperationId === 'string' ? payload.sourceOperationId : '',
    lifecycle_generation: Number(payload.cleanupGeneration ?? payload.lifecycleGeneration ?? 1),
    reason: payload.reason === 'canceled_pre_activation' ? 'canceled_pre_activation' : 'uninstall',
    state: fromDbCleanupStatus(raw.status),
    worker_script_name: raw.service_name,
    binding_names_json: bindingNamesJson,
    binding_presence_required: bindingPresenceRequired,
    delete_managed_resources: payload.deleteManagedResources !== false,
    quarantined_at: typeof payload.quarantinedAt === 'number' ? payload.quarantinedAt : null,
    expected_source_version_id: raw.expected_source_version_id,
    previous_deployment_id: raw.previous_deployment_id,
    previous_restore_settings_json: raw.previous_restore_settings_json,
    drain_not_before: raw.not_before_at,
    last_error_code: raw.last_error_code,
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
    completed_at: raw.completed_at,
    managed_resource_count: managedCount,
    detached_resource_count: detachedCount,
    raw_payload_json: raw.payload_json,
  };
}

function parseRequest(input: unknown): ControlPluginResourceCleanupRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('control_plugin_cleanup_request_invalid');
  }
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(',');
  if (
    keys !== 'idempotencyKey,pluginId,reason,requestedById,tenantId' &&
    keys !== 'idempotencyKey,pluginId,reason,requestedById,sourceOperationId,tenantId'
  ) {
    throw new Error('control_plugin_cleanup_request_invalid');
  }
  if (
    typeof value.pluginId !== 'string' ||
    !SAFE_PLUGIN_ID.test(value.pluginId) ||
    (value.reason !== 'uninstall' && value.reason !== 'canceled_pre_activation') ||
    (value.reason === 'canceled_pre_activation') !== (value.sourceOperationId !== undefined)
  ) {
    throw new Error('control_plugin_cleanup_request_invalid');
  }
  return {
    tenantId: safeId(value.tenantId, 'control_plugin_cleanup_request_invalid'),
    pluginId: value.pluginId,
    reason: value.reason,
    requestedById: safeId(value.requestedById, 'control_plugin_cleanup_request_invalid'),
    idempotencyKey: safeId(value.idempotencyKey, 'control_plugin_cleanup_request_invalid'),
    ...(value.sourceOperationId === undefined
      ? {}
      : {
          sourceOperationId: safeId(
            value.sourceOperationId,
            'control_plugin_cleanup_request_invalid'
          ),
        }),
  };
}

function parseDesiredSpec(row: ResourceRow): DesiredSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.desired_spec_json);
  } catch {
    throw new Error('control_plugin_cleanup_desired_spec_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('control_plugin_cleanup_desired_spec_invalid');
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.ownershipFingerprint !== 'string' ||
    !SHA256.test(value.ownershipFingerprint) ||
    (value.ownership !== 'authrim_managed' && value.ownership !== 'external_reference') ||
    typeof value.deleteProviderResource !== 'boolean' ||
    (row.lifecycle_mode === 'managed') !== (value.ownership === 'authrim_managed') ||
    (row.lifecycle_mode === 'managed') !== value.deleteProviderResource
  ) {
    throw new Error('control_plugin_cleanup_desired_spec_invalid');
  }
  return value as unknown as DesiredSpec;
}

function parseBindingNames(serialized: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  if (!Array.isArray(parsed) || parsed.length > 16) {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  const names = parsed.map((value) => {
    if (typeof value !== 'string' || !SAFE_HOST_BINDING.test(value)) {
      throw new Error('control_plugin_cleanup_binding_plan_invalid');
    }
    return value;
  });
  if (new Set(names).size !== names.length) {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  return names.sort();
}

function bindingNamesFromMap(serialized: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  const resources = (parsed as Record<string, unknown>).resources;
  if (!Array.isArray(resources) || resources.length > 16) {
    throw new Error('control_plugin_cleanup_binding_plan_invalid');
  }
  return parseBindingNames(
    JSON.stringify(
      resources.map((entry) =>
        entry && typeof entry === 'object' && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).hostBindingRef
          : null
      )
    )
  );
}

async function digest(parts: readonly unknown[]): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(parts))
  );
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function view(row: CleanupRow): ControlPluginResourceCleanupView {
  const result: ControlPluginResourceCleanupView = {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    pluginInstallationId: row.plugin_installation_id,
    tenantId: row.tenant_id,
    pluginId: row.plugin_id,
    sourceOperationId: row.source_operation_id,
    lifecycleGeneration: Number(row.lifecycle_generation),
    reason: row.reason,
    state: row.state,
    drainNotBefore: row.drain_not_before,
    managedResourceCount: Number(row.managed_resource_count),
    detachedResourceCount: Number(row.detached_resource_count),
    lastErrorCode: row.last_error_code,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at,
  };
  assertControlPlaneRecordIsSecretFree(result);
  return result;
}

const CLEANUP_TARGET_COLUMNS = `cleanup.operation_id, cleanup.environment_id, cleanup.subject_id,
  cleanup.service_name, cleanup.status, cleanup.expected_source_version_id,
  cleanup.previous_deployment_id, cleanup.previous_restore_settings_json,
  cleanup.not_before_at, cleanup.last_error_code, cleanup.created_at,
  cleanup.updated_at, cleanup.completed_at, cleanup.payload_json`;

function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^cloudflare_[a-z0-9_]+_token_required_for:/u.test(message)) {
    return 'control_plugin_cleanup_capability_unavailable';
  }
  return /^(?:control_plugin_cleanup|control_worker_deployment_lease|worker_settings)_[a-z0-9_]+$/u.test(
    message
  )
    ? message
    : 'control_plugin_cleanup_provider_failed';
}

export class PluginResourceCleanupService {
  constructor(
    private readonly database: D1Database,
    private readonly clients: PluginResourceCleanupClients,
    private readonly now: () => number = () => Math.floor(Date.now() / 1_000),
    private readonly providerDeletionEnabled = true
  ) {}

  private async loadCleanupItems(operationId: string): Promise<RawCleanupItemRow[]> {
    const result = await this.database
      .prepare(
        `SELECT operation_id, target_key, subject_id, secondary_key, binding_ref,
                observed_resource_id, status, payload_json
           FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'plugin_cleanup_item'
          ORDER BY target_key`
      )
      .bind(operationId)
      .all<RawCleanupItemRow>();
    return result.results;
  }

  async request(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginResourceCleanupView | null> {
    const environmentId = safeId(
      expectedEnvironmentId,
      'control_plugin_cleanup_environment_invalid'
    );
    const request = parseRequest(input);
    const installationId = await derivePluginInstallationId({
      environmentId,
      tenantId: request.tenantId,
      pluginId: request.pluginId,
      purpose: 'dynamic-plugin',
    });
    const active = await this.getByInstallation(environmentId, installationId, true);
    if (active) {
      if (active.reason !== request.reason) {
        throw new Error('control_plugin_cleanup_request_conflict');
      }
      if (active.state === 'blocked') {
        return this.retryBlocked(active, request.requestedById, request.idempotencyKey);
      }
      return active;
    }

    const resources = await this.database
      .prepare(
        `SELECT resource_id AS plugin_resource_id,
                origin_operation_id AS operation_id,
                resource_kind,
                logical_id AS logical_resource_id,
                binding_name,
                deterministic_name,
                lifecycle_mode,
                provider_resource_id,
                provider_name,
                desired_spec_json,
                lifecycle_generation
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND plugin_installation_id = ?
            AND tenant_id = ?
            AND provisioning_state <> 'deleted'
          ORDER BY logical_id`
      )
      .bind(environmentId, installationId, request.tenantId)
      .all<ResourceRow>();
    if (resources.results.length === 0) return null;
    const sourceOperationIds = new Set(resources.results.map((row) => row.operation_id));
    const generations = new Set(resources.results.map((row) => Number(row.lifecycle_generation)));
    if (sourceOperationIds.size !== 1 || generations.size !== 1) {
      throw new Error('control_plugin_cleanup_resource_set_invalid');
    }
    const sourceOperationId = [...sourceOperationIds][0];
    const lifecycleGeneration = [...generations][0];
    if (sourceOperationId === undefined || lifecycleGeneration === undefined) {
      throw new Error('control_plugin_cleanup_resource_set_invalid');
    }
    if (request.sourceOperationId && request.sourceOperationId !== sourceOperationId) {
      throw new Error('control_plugin_cleanup_source_operation_mismatch');
    }
    const source = await this.database
      .prepare(
        `SELECT status FROM control_operations
          WHERE operation_id = ? AND environment_id = ?
            AND operation_kind = 'provision_plugin_resources'`
      )
      .bind(sourceOperationId, environmentId)
      .first<{ status: string }>();
    if (!source) throw new Error('control_plugin_cleanup_source_operation_invalid');
    if (
      request.reason === 'canceled_pre_activation' &&
      !['blocked', 'canceled'].includes(source.status)
    ) {
      throw new Error('control_plugin_cleanup_source_operation_not_canceled');
    }

    const binding = await this.database
      .prepare(
        `SELECT service_name, status, payload_json
           FROM control_operation_targets
          WHERE operation_id = ?
            AND environment_id = ?
            AND target_kind = 'plugin_binding_reconciliation'
            AND target_key = ?`
      )
      .bind(sourceOperationId, environmentId, installationId)
      .first<RawBindingRow>();
    let bindingMapJson: string | null = null;
    if (binding) {
      let parsedBindingPayload: unknown;
      try {
        parsedBindingPayload = JSON.parse(binding.payload_json) as unknown;
      } catch {
        throw new Error('control_plugin_cleanup_binding_plan_invalid');
      }
      if (
        !parsedBindingPayload ||
        typeof parsedBindingPayload !== 'object' ||
        Array.isArray(parsedBindingPayload)
      ) {
        throw new Error('control_plugin_cleanup_binding_plan_invalid');
      }
      const record = parsedBindingPayload as Record<string, unknown>;
      bindingMapJson =
        typeof record.resourceMapJson === 'string'
          ? record.resourceMapJson
          : record.resourceMap !== undefined
            ? JSON.stringify(record.resourceMap)
            : '';
    }
    const bindingNames = bindingMapJson !== null ? bindingNamesFromMap(bindingMapJson) : [];
    const bindingPresenceRequired =
      request.reason === 'uninstall' && binding?.status === 'succeeded' ? 1 : 0;
    const deleteManagedResources = resources.results.some(
      (row) => row.lifecycle_mode === 'managed'
    );
    const operationDigest = await digest([
      'authrim-plugin-resource-cleanup-v1',
      environmentId,
      installationId,
      lifecycleGeneration,
      request.reason,
      request.idempotencyKey,
    ]);
    const operationId = `op_plugin_cleanup_${operationDigest.slice(0, 32)}`;
    const now = this.now();
    const cleanupPayloadJson = JSON.stringify({
      tenantId: request.tenantId,
      pluginId: request.pluginId,
      sourceOperationId,
      reason: request.reason,
      cleanupGeneration: lifecycleGeneration,
      deleteManagedResources,
      quarantinedAt: null,
      bindingNamesJson: JSON.stringify(bindingNames),
      bindingPresenceRequired,
    });
    const statements: D1PreparedStatement[] = [
      this.database
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, created_at, updated_at
           ) VALUES (?, ?, 'cleanup_plugin_resources', ?, 'queued', 'admin', ?, 0, ?, ?)
           ON CONFLICT(operation_id) DO NOTHING`
        )
        .bind(
          operationId,
          environmentId,
          `plugin-cleanup:${request.idempotencyKey}`,
          request.requestedById,
          now,
          now
        ),
      this.database
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, service_name,
             subject_id, status, payload_json, created_at, updated_at
           )
           SELECT ?, 'plugin_cleanup', 'plugin_cleanup', ?, ?, ?, 'requested', ?, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM control_operation_targets active_cleanup
                WHERE active_cleanup.environment_id = ?
                  AND active_cleanup.target_kind = 'plugin_cleanup'
                  AND active_cleanup.subject_id = ?
                  AND active_cleanup.status NOT IN ('completed', 'failed')
             )
           ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
        )
        .bind(
          operationId,
          environmentId,
          binding?.service_name ?? null,
          installationId,
          cleanupPayloadJson,
          now,
          now,
          environmentId,
          installationId
        ),
      this.database
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, display_order,
             status, attempt_count, created_at, updated_at
           ) VALUES (?, 'step', 'remove_plugin_resource_bindings', ?, 10, 'queued', 0, ?, ?)
           ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
        )
        .bind(operationId, environmentId, now, now),
      this.database
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, display_order,
             status, attempt_count, created_at, updated_at
           ) VALUES (?, 'step', 'plugin_resource_quarantine_drain', ?, 20, 'queued', 0, ?, ?)
           ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
        )
        .bind(operationId, environmentId, now, now),
      this.database
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, display_order,
             status, attempt_count, created_at, updated_at
           ) VALUES (?, 'step', 'delete_managed_plugin_resources', ?, 30, 'queued', 0, ?, ?)
           ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
        )
        .bind(operationId, environmentId, now, now),
    ];
    for (const resource of resources.results) {
      const desired = parseDesiredSpec(resource);
      if (!resource.provider_resource_id || !resource.provider_name) continue;
      const itemPayloadJson = JSON.stringify({
        logicalResourceId: resource.logical_resource_id,
        deterministicName: resource.deterministic_name,
        providerName: resource.provider_name,
        lifecycleMode: resource.lifecycle_mode,
        lifecycleGeneration,
        ownershipFingerprint: desired.ownershipFingerprint,
        deleteProviderResource: desired.deleteProviderResource,
        deletedAt: null,
      });
      statements.push(
        this.database
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, subject_id,
               secondary_key, binding_ref, observed_resource_id, status,
               payload_json, created_at, updated_at
             ) VALUES (?, 'plugin_cleanup_item', ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            operationId,
            resource.plugin_resource_id,
            environmentId,
            installationId,
            resource.resource_kind,
            resource.binding_name,
            resource.provider_resource_id,
            itemPayloadJson,
            now,
            now
          )
      );
    }
    statements.push(
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'plugin.resources.cleanup.requested', 'admin', ?,
             'plugin_installation', ?, 'attempted', ?, ?)
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_cleanup_${operationDigest.slice(0, 32)}`,
          environmentId,
          operationId,
          request.requestedById,
          installationId,
          JSON.stringify({
            reason: request.reason,
            lifecycleGeneration,
            managedResourceCount: resources.results.filter(
              (row) => row.lifecycle_mode === 'managed' && row.provider_resource_id
            ).length,
            existingResourceCount: resources.results.filter(
              (row) => row.lifecycle_mode === 'existing'
            ).length,
          }),
          now
        )
    );
    await this.database.batch(statements);
    const reflected = await this.getByOperation(environmentId, operationId);
    if (!reflected) throw new Error('control_plugin_cleanup_request_reflection_failed');
    return reflected;
  }

  async requestCanceledProvisioning(
    expectedEnvironmentId: string,
    input: { sourceOperationId: string; requestedById: string; idempotencyKey: string }
  ): Promise<ControlPluginResourceCleanupView> {
    const environmentId = safeId(
      expectedEnvironmentId,
      'control_plugin_cleanup_environment_invalid'
    );
    const sourceOperationId = safeId(
      input.sourceOperationId,
      'control_plugin_cleanup_source_operation_invalid'
    );
    const requestedById = safeId(input.requestedById, 'control_plugin_cleanup_request_invalid');
    const idempotencyKey = safeId(input.idempotencyKey, 'control_plugin_cleanup_request_invalid');
    const rows = await this.database
      .prepare(
        `SELECT tenant_id, desired_spec_json
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?
            AND provisioning_state <> 'deleted'`
      )
      .bind(environmentId, sourceOperationId)
      .all<{ tenant_id: string | null; desired_spec_json: string }>();
    const identities = new Map<string, { tenantId: string; pluginId: string }>();
    for (const row of rows.results) {
      let pluginId: string | null = null;
      try {
        const parsed = JSON.parse(row.desired_spec_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const candidate = (parsed as { pluginId?: unknown }).pluginId;
          if (typeof candidate === 'string') pluginId = candidate;
        }
      } catch {
        throw new Error('control_plugin_cleanup_source_operation_invalid');
      }
      if (
        !row.tenant_id ||
        !SAFE_ID.test(row.tenant_id) ||
        !pluginId ||
        !SAFE_PLUGIN_ID.test(pluginId)
      ) {
        throw new Error('control_plugin_cleanup_source_operation_invalid');
      }
      identities.set(`${row.tenant_id}\0${pluginId}`, {
        tenantId: row.tenant_id,
        pluginId,
      });
    }
    const sourceResource = [...identities.values()][0];
    if (identities.size !== 1 || !sourceResource) {
      throw new Error('control_plugin_cleanup_source_operation_invalid');
    }
    const result = await this.request(environmentId, {
      tenantId: sourceResource.tenantId,
      pluginId: sourceResource.pluginId,
      reason: 'canceled_pre_activation',
      sourceOperationId,
      requestedById,
      idempotencyKey,
    });
    if (!result) throw new Error('control_plugin_cleanup_source_operation_invalid');
    return result;
  }

  async get(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginResourceCleanupView | null> {
    const environmentId = safeId(
      expectedEnvironmentId,
      'control_plugin_cleanup_environment_invalid'
    );
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('control_plugin_cleanup_lookup_invalid');
    }
    const value = input as Record<string, unknown>;
    if (Object.keys(value).sort().join(',') !== 'pluginId,tenantId') {
      throw new Error('control_plugin_cleanup_lookup_invalid');
    }
    const tenantId = safeId(value.tenantId, 'control_plugin_cleanup_lookup_invalid');
    if (typeof value.pluginId !== 'string' || !SAFE_PLUGIN_ID.test(value.pluginId)) {
      throw new Error('control_plugin_cleanup_lookup_invalid');
    }
    const installationId = await derivePluginInstallationId({
      environmentId,
      tenantId,
      pluginId: value.pluginId,
      purpose: 'dynamic-plugin',
    });
    return this.getByInstallation(environmentId, installationId, false);
  }

  async reconcile(limit = 10): Promise<number> {
    const now = this.now();
    const rows = await this.database
      .prepare(
        `SELECT ${CLEANUP_TARGET_COLUMNS}
           FROM control_operation_targets cleanup
           JOIN control_operations operation
             ON operation.operation_id = cleanup.operation_id
            AND operation.environment_id = cleanup.environment_id
          WHERE cleanup.target_kind = 'plugin_cleanup'
            AND cleanup.target_key = 'plugin_cleanup'
            AND cleanup.status IN ('requested', 'removing_bindings', 'quarantined',
                                   'deleting_resources', 'verifying_absence')
            AND operation.status IN ('queued', 'running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
          ORDER BY cleanup.created_at, cleanup.operation_id LIMIT ?`
      )
      .bind(now, Math.max(1, Math.min(25, Math.floor(limit))))
      .all<RawCleanupTargetRow>();
    let processed = 0;
    for (const rawRow of rows.results) {
      const items = await this.loadCleanupItems(rawRow.operation_id);
      const row = hydrateCleanupRow(rawRow, items);
      if (await this.reconcileOne(row)) processed += 1;
    }
    return processed;
  }

  private async reconcileOne(row: CleanupRow): Promise<boolean> {
    const now = this.now();
    const claimed = await this.database
      .prepare(
        `UPDATE control_operations
            SET status = 'running', lock_owner = 'plugin-resource-cleanup',
                lock_expires_at = ?, fencing_token = fencing_token + 1,
                attempt_count = attempt_count + 1, next_attempt_at = NULL,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND status IN ('queued', 'running', 'waiting_retry')
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            AND (lock_owner IS NULL OR lock_expires_at IS NULL OR lock_expires_at <= ?)
          RETURNING fencing_token`
      )
      .bind(now + LEASE_SECONDS, now, now, row.operation_id, row.environment_id, now, now)
      .first<{ fencing_token: number }>();
    if (!claimed) return false;
    try {
      if (row.state === 'requested' || row.state === 'removing_bindings') {
        await this.removeBindings(row);
        await this.markQuarantined(row, now);
        return true;
      }
      const drainNotBefore = row.drain_not_before;
      if (row.state === 'quarantined' && drainNotBefore !== null && now < drainNotBefore) {
        await this.wait(row, drainNotBefore, 'control_plugin_cleanup_drain_pending');
        return true;
      }
      if (!this.providerDeletionEnabled) {
        await this.block(row, 'control_destructive_operations_disabled');
        return true;
      }
      await this.deleteResources(row);
      await this.complete(row, Number(claimed.fencing_token));
      return true;
    } catch (error) {
      const code = errorCode(error);
      const permanent =
        code.includes('_invalid') ||
        code.includes('_mismatch') ||
        code.includes('_forbidden') ||
        code.includes('_disabled') ||
        code.includes('_unavailable') ||
        this.retryBudgetExpired(row);
      if (permanent) await this.block(row, code);
      else await this.wait(row, this.now() + RETRY_SECONDS, code);
      return true;
    }
  }

  private async removeBindings(row: CleanupRow): Promise<void> {
    const names = parseBindingNames(row.binding_names_json);
    if (names.length === 0) return;
    if (!row.worker_script_name || !SAFE_ID.test(row.worker_script_name)) {
      throw new Error('control_plugin_cleanup_worker_invalid');
    }
    const deployments = await this.clients.workers.listWorkerDeployments(row.worker_script_name);
    const active = activeWorkerDeployment(deployments);
    const lease = await this.acquireLease(row, active.versionId);
    if (!lease) throw new Error('control_worker_deployment_lease_busy');
    try {
      const fencedActive = activeWorkerDeployment(
        await this.clients.workers.listWorkerDeployments(row.worker_script_name)
      );
      if (fencedActive.versionId !== lease.expectedSourceVersionId) {
        throw new Error('control_plugin_cleanup_worker_source_changed');
      }
      if (!(await this.leaseIsCurrent(lease))) {
        throw new Error('control_worker_deployment_lease_lost');
      }
      const before = await this.clients.workers.getWorkerSettings(row.worker_script_name);
      const currentNames = new Set((before.bindings ?? []).map((binding) => binding.name));
      const present = names.filter((name) => currentNames.has(name));
      if (row.binding_presence_required === 1 && present.length !== names.length) {
        throw new Error('control_plugin_cleanup_binding_presence_mismatch');
      }
      if (present.length === 0) return;
      const patch = buildRemovingWorkerBindingsSettingsPatch({
        currentSettings: before,
        sourceVersionId: active.versionId,
        bindingNames: present,
      });
      await this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'removing_bindings',
                  expected_source_version_id = ?,
                  previous_deployment_id = ?,
                  previous_restore_settings_json = ?,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup'
              AND target_key = 'plugin_cleanup'
              AND status IN ('requested', 'removing_bindings')`
        )
        .bind(
          active.versionId,
          active.deploymentId,
          JSON.stringify(before),
          this.now(),
          row.operation_id
        )
        .run();
      if (!(await this.leaseIsCurrent(lease))) {
        throw new Error('control_worker_deployment_lease_lost');
      }
      try {
        await this.clients.workers.patchWorkerSettings(row.worker_script_name, patch);
      } catch (error) {
        const reflected = await this.clients.workers.getWorkerSettings(row.worker_script_name);
        if ((reflected.bindings ?? []).some((binding) => present.includes(binding.name)))
          throw error;
      }
      const reflected = await this.clients.workers.getWorkerSettings(row.worker_script_name);
      const reflectedDeployments = await this.clients.workers.listWorkerDeployments(
        row.worker_script_name
      );
      const reflectedActive = activeWorkerDeployment(reflectedDeployments);
      if (reflectedActive.versionId === active.versionId) {
        throw new Error('control_plugin_cleanup_binding_propagating');
      }
      const ordered = reflectedDeployments
        .slice()
        .sort((left, right) => Date.parse(right.created_on) - Date.parse(left.created_on));
      if (
        ordered[0]?.id !== reflectedActive.deploymentId ||
        ordered[1]?.id !== active.deploymentId
      ) {
        throw new Error('control_plugin_cleanup_concurrent_deployment');
      }
      const issues = verifyWorkerSettingsBindingsRemoved({
        before,
        after: reflected,
        bindingNames: present,
      });
      if (issues.length > 0) throw new Error('control_plugin_cleanup_binding_reflection_mismatch');
      if ((reflected.bindings ?? []).some((binding) => names.includes(binding.name))) {
        throw new Error('control_plugin_cleanup_binding_reflection_mismatch');
      }
    } finally {
      await this.releaseLease(lease);
    }
  }

  private async markQuarantined(row: CleanupRow, now: number): Promise<void> {
    const drainNotBefore = now + DRAIN_SECONDS;
    let updatedPayloadJson = row.raw_payload_json;
    try {
      const parsed = JSON.parse(row.raw_payload_json) as Record<string, unknown>;
      updatedPayloadJson = JSON.stringify({
        ...parsed,
        quarantinedAt: parsed.quarantinedAt ?? now,
      });
    } catch {
      // Keep original payload if unparseable.
    }
    await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'remove_plugin_resource_bindings'
              AND status = 'queued'`
        )
        .bind(now, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'quarantined',
                  not_before_at = ?,
                  payload_json = ?,
                  last_error_code = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup'
              AND target_key = 'plugin_cleanup'
              AND status IN ('requested', 'removing_bindings')`
        )
        .bind(drainNotBefore, updatedPayloadJson, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'quarantined', last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup_item'
              AND status = 'pending'`
        )
        .bind(now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = 'deleting', updated_at = ?
            WHERE environment_id = ?
              AND resource_class = 'plugin'
              AND plugin_installation_id = ?
              AND lifecycle_generation = ?
              AND provisioning_state <> 'deleted'`
        )
        .bind(now, row.environment_id, row.plugin_installation_id, row.lifecycle_generation),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'remove_plugin_resource_bindings'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(now, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'plugin_resource_quarantine_drain'
              AND status = 'queued'`
        )
        .bind(now, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, lock_owner = NULL,
                  lock_expires_at = NULL, last_error_code = NULL, last_error_redacted = NULL,
                  updated_at = ?
            WHERE operation_id = ? AND status = 'running'`
        )
        .bind(drainNotBefore, now, row.operation_id),
    ]);
  }

  private async deleteResources(row: CleanupRow): Promise<void> {
    const now = this.now();
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'deleting_resources', updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup'
            AND target_key = 'plugin_cleanup'
            AND status IN ('quarantined', 'deleting_resources', 'verifying_absence')`
      )
      .bind(now, row.operation_id)
      .run();
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'succeeded', completed_at = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'step'
            AND target_key = 'plugin_resource_quarantine_drain'
            AND status = 'running'`
      )
      .bind(now, now, row.operation_id)
      .run();
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'step'
            AND target_key = 'delete_managed_plugin_resources'
            AND status = 'queued'`
      )
      .bind(now, now, row.operation_id)
      .run();
    const rawItems = await this.database
      .prepare(
        `SELECT operation_id, target_key, subject_id, secondary_key, binding_ref,
                observed_resource_id, status, payload_json
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup_item'
            AND status IN ('pending', 'quarantined', 'deleting')
          ORDER BY target_key`
      )
      .bind(row.operation_id)
      .all<RawCleanupItemRow>();
    const items = rawItems.results.map(parseCleanupItemRow);
    for (const item of items) {
      if (item.lifecycle_mode === 'existing') {
        await this.markItemTerminal(item, 'detached');
        continue;
      }
      if (item.delete_provider_resource !== 1) {
        throw new Error('control_plugin_cleanup_managed_delete_forbidden');
      }
      await this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'deleting', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup_item'
              AND target_key = ?
              AND status IN ('pending', 'quarantined', 'deleting')`
        )
        .bind(this.now(), item.operation_id, item.plugin_resource_id)
        .run();
      await this.deleteManaged(item);
      await this.markItemTerminal(item, 'deleted');
    }
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'verifying_absence', updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup'
            AND target_key = 'plugin_cleanup'
            AND status = 'deleting_resources'`
      )
      .bind(this.now(), row.operation_id)
      .run();
  }

  private async deleteManaged(item: CleanupItemRow): Promise<void> {
    await ensureManagedPluginResourceDeleted({
      resource: {
        kind: item.resource_kind,
        providerResourceId: item.provider_resource_id,
        providerName: item.provider_name,
      },
      api: this.clients,
    });
  }

  private async markItemTerminal(
    item: CleanupItemRow,
    state: 'deleted' | 'detached'
  ): Promise<void> {
    const now = this.now();
    let payloadJson = item.raw_payload_json;
    if (state === 'deleted') {
      try {
        const parsed = JSON.parse(item.raw_payload_json) as Record<string, unknown>;
        payloadJson = JSON.stringify({ ...parsed, deletedAt: now });
      } catch {
        // Keep original payload if unparseable.
      }
    }
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = ?, payload_json = ?, last_error_code = NULL, completed_at = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup_item'
            AND target_key = ?
            AND status IN ('pending', 'quarantined', 'deleting')`
      )
      .bind(state, payloadJson, now, now, item.operation_id, item.plugin_resource_id)
      .run();
  }

  private async complete(row: CleanupRow, fencingToken: number): Promise<void> {
    const incomplete = await this.database
      .prepare(
        `SELECT COUNT(*) AS count
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup_item'
            AND status NOT IN ('deleted', 'detached')`
      )
      .bind(row.operation_id)
      .first<{ count: number }>();
    if (Number(incomplete?.count ?? 0) !== 0) {
      throw new Error('control_plugin_cleanup_items_incomplete');
    }
    const now = this.now();
    // Every write below holds only when this claim is current and the desired state of this
    // generation is exactly "deleting" rows (so the delete removes all of it).
    const guard = `EXISTS (
        SELECT 1 FROM control_resources
         WHERE environment_id = ?
           AND resource_class = 'plugin'
           AND plugin_installation_id = ?
           AND lifecycle_generation = ?
           AND provisioning_state = 'deleting'
      ) AND NOT EXISTS (
        SELECT 1 FROM control_resources
         WHERE environment_id = ?
           AND resource_class = 'plugin'
           AND plugin_installation_id = ?
           AND lifecycle_generation = ?
           AND provisioning_state NOT IN ('deleting', 'deleted')
      ) AND EXISTS (
        SELECT 1 FROM control_operations
         WHERE operation_id = ? AND environment_id = ? AND status = 'running'
           AND fencing_token = ?
      )`;
    const guardParams = [
      row.environment_id,
      row.plugin_installation_id,
      row.lifecycle_generation,
      row.environment_id,
      row.plugin_installation_id,
      row.lifecycle_generation,
      row.operation_id,
      row.environment_id,
      fencingToken,
    ];
    const statements: D1PreparedStatement[] = [
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'completed', last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup'
              AND target_key = 'plugin_cleanup'
              AND status IN ('deleting_resources', 'verifying_absence')
              AND ${guard}`
        )
        .bind(now, now, row.operation_id, ...guardParams),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'delete_managed_plugin_resources'
              AND status IN ('queued', 'running', 'waiting_retry')
              AND ${guard}`
        )
        .bind(now, now, row.operation_id, ...guardParams),
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'plugin.resources.cleanup.completed', 'worker', 'ar-control',
                    'plugin_installation', ?, 'succeeded', ?, ?
              WHERE ${guard}
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_cleanup_complete_${row.operation_id.slice(-48)}`,
          row.environment_id,
          row.operation_id,
          row.plugin_installation_id,
          JSON.stringify({
            reason: row.reason,
            lifecycleGeneration: row.lifecycle_generation,
          }),
          now,
          ...guardParams
        ),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', completed_at = ?, lock_owner = NULL,
                  lock_expires_at = NULL, next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ? AND status = 'running' AND ${guard}`
        )
        .bind(now, now, row.operation_id, ...guardParams),
      this.database
        .prepare(
          `DELETE FROM control_resources
            WHERE environment_id = ?
              AND resource_class = 'plugin'
              AND plugin_installation_id = ?
              AND lifecycle_generation = ?
              AND provisioning_state = 'deleting'
              AND ${guard.replace("AND status = 'running'", "AND status IN ('running', 'succeeded')")}`
        )
        .bind(
          row.environment_id,
          row.plugin_installation_id,
          row.lifecycle_generation,
          ...guardParams
        ),
    ];
    await this.database.batch(statements);
    const reflected = await this.database
      .prepare(
        `SELECT status
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'plugin_cleanup'
            AND target_key = 'plugin_cleanup'`
      )
      .bind(row.operation_id)
      .first<{ status: string }>();
    if (reflected?.status !== 'completed') {
      throw new Error('control_plugin_cleanup_desired_state_not_removed');
    }
  }

  private async wait(row: CleanupRow, nextAttemptAt: number, code: string): Promise<void> {
    const now = this.now();
    await this.database
      .prepare(
        `UPDATE control_operations
            SET status = 'waiting_retry', next_attempt_at = ?, lock_owner = NULL,
                lock_expires_at = NULL, last_error_code = ?, last_error_redacted = ?, updated_at = ?
          WHERE operation_id = ? AND status = 'running'`
      )
      .bind(nextAttemptAt, code, code, now, row.operation_id)
      .run();
  }

  private retryBudgetExpired(row: CleanupRow): boolean {
    const startedAt = row.drain_not_before ?? row.created_at;
    return this.now() - startedAt >= RETRY_BUDGET_SECONDS;
  }

  private async block(row: CleanupRow, code: string): Promise<void> {
    const now = this.now();
    await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL,
                  last_error_code = ?, last_error_redacted = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(code, code, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_cleanup'
              AND target_key = 'plugin_cleanup'
              AND status NOT IN ('completed', 'succeeded')`
        )
        .bind(code, now, row.operation_id),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, lock_owner = NULL,
                  lock_expires_at = NULL, last_error_code = ?, last_error_redacted = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(code, code, now, row.operation_id),
    ]);
  }

  private async retryBlocked(
    cleanup: ControlPluginResourceCleanupView,
    requestedById: string,
    idempotencyKey: string
  ): Promise<ControlPluginResourceCleanupView> {
    const now = this.now();
    const nextState = cleanup.drainNotBefore === null ? 'requested' : 'quarantined';
    const idempotencyDigest = await digest([idempotencyKey]);
    const eventId = `audit_plugin_cleanup_retry_${cleanup.operationId.slice(-32)}_${idempotencyDigest.slice(0, 16)}`;
    await this.database.batch([
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'plugin.resources.cleanup.retry_requested', 'admin', ?,
             'plugin_installation', ?, 'attempted', ?, ?)
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          eventId,
          cleanup.environmentId,
          cleanup.operationId,
          requestedById,
          cleanup.pluginInstallationId,
          JSON.stringify({
            idempotencyDigest,
            previousErrorCode: cleanup.lastErrorCode,
          }),
          now
        ),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = ?, last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND environment_id = ?
              AND target_kind = 'plugin_cleanup'
              AND target_key = 'plugin_cleanup'
              AND status = 'blocked'
              AND EXISTS (SELECT 1 FROM control_audit_events WHERE event_id = ?)`
        )
        .bind(nextState, now, cleanup.operationId, cleanup.environmentId, eventId),
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND status = 'blocked'
              AND target_key = CASE WHEN ? = 'requested'
                THEN 'remove_plugin_resource_bindings'
                WHEN ? = 'quarantined' THEN 'delete_managed_plugin_resources'
                ELSE target_key END
              AND EXISTS (SELECT 1 FROM control_audit_events WHERE event_id = ?)`
        )
        .bind(now, now, cleanup.operationId, nextState, nextState, eventId),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = 'running', next_attempt_at = NULL, lock_owner = NULL,
                  lock_expires_at = NULL, last_error_code = NULL, last_error_redacted = NULL,
                  updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (SELECT 1 FROM control_audit_events WHERE event_id = ?)`
        )
        .bind(now, cleanup.operationId, cleanup.environmentId, eventId),
    ]);
    const reflected = await this.getByOperation(cleanup.environmentId, cleanup.operationId);
    if (!reflected || reflected.state !== nextState) {
      throw new Error('control_plugin_cleanup_retry_conflict');
    }
    return reflected;
  }

  private async acquireLease(
    row: CleanupRow,
    expectedSourceVersionId: string
  ): Promise<DeploymentLease | null> {
    const workerScriptName = row.worker_script_name;
    if (!workerScriptName) throw new Error('control_plugin_cleanup_worker_invalid');
    const now = this.now();
    const lease = await this.database
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id,
           operation_kind, fencing_token, lease_expires_at, expected_source_version_id,
           mutation_started, checkpoint_json, updated_at
         ) VALUES (?, 'service_deployment', ?, ?, ?, 'cleanup_plugin_resources', 1, ?, ?, 1, '{}', ?)
         ON CONFLICT(environment_id, lease_kind, lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           operation_id = excluded.operation_id,
           operation_kind = excluded.operation_kind,
           fencing_token = control_leases.fencing_token + 1,
           lease_expires_at = excluded.lease_expires_at,
           expected_source_version_id = excluded.expected_source_version_id,
           mutation_started = 1,
           updated_at = excluded.updated_at
         WHERE control_leases.owner_id = excluded.owner_id
            OR control_leases.lease_expires_at <= ?
         RETURNING fencing_token`
      )
      .bind(
        row.environment_id,
        workerScriptName,
        row.operation_id,
        row.operation_id,
        now + LEASE_SECONDS,
        expectedSourceVersionId,
        now,
        now
      )
      .first<{ fencing_token: number }>();
    return lease
      ? {
          environmentId: row.environment_id,
          workerScriptName,
          operationId: row.operation_id,
          fencingToken: Number(lease.fencing_token),
          expectedSourceVersionId,
        }
      : null;
  }

  private async releaseLease(lease: DeploymentLease): Promise<void> {
    await this.database
      .prepare(
        `DELETE FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND owner_id = ?
            AND fencing_token = ?`
      )
      .bind(lease.environmentId, lease.workerScriptName, lease.operationId, lease.fencingToken)
      .run();
  }

  private async leaseIsCurrent(lease: DeploymentLease): Promise<boolean> {
    const row = await this.database
      .prepare(
        `SELECT 1 AS active
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND owner_id = ?
            AND fencing_token = ?
            AND lease_expires_at > ?`
      )
      .bind(
        lease.environmentId,
        lease.workerScriptName,
        lease.operationId,
        lease.fencingToken,
        this.now()
      )
      .first<{ active: number }>();
    return row?.active === 1;
  }

  private async getByOperation(
    environmentId: string,
    operationId: string
  ): Promise<ControlPluginResourceCleanupView | null> {
    const raw = await this.database
      .prepare(
        `SELECT ${CLEANUP_TARGET_COLUMNS}
           FROM control_operation_targets cleanup
          WHERE cleanup.environment_id = ?
            AND cleanup.operation_id = ?
            AND cleanup.target_kind = 'plugin_cleanup'
            AND cleanup.target_key = 'plugin_cleanup'`
      )
      .bind(environmentId, operationId)
      .first<RawCleanupTargetRow>();
    if (!raw) return null;
    const items = await this.loadCleanupItems(raw.operation_id);
    return view(hydrateCleanupRow(raw, items));
  }

  private async getByInstallation(
    environmentId: string,
    installationId: string,
    onlyActive: boolean
  ): Promise<ControlPluginResourceCleanupView | null> {
    const rows = await this.database
      .prepare(
        `SELECT ${CLEANUP_TARGET_COLUMNS}
           FROM control_operation_targets cleanup
          WHERE cleanup.environment_id = ?
            AND cleanup.target_kind = 'plugin_cleanup'
            AND cleanup.target_key = 'plugin_cleanup'
            AND cleanup.subject_id = ?
            ${onlyActive ? "AND cleanup.status NOT IN ('completed', 'succeeded')" : ''}`
      )
      .bind(environmentId, installationId)
      .all<RawCleanupTargetRow>();
    if (rows.results.length === 0) return null;
    const hydrated: CleanupRow[] = [];
    for (const raw of rows.results) {
      const items = await this.loadCleanupItems(raw.operation_id);
      hydrated.push(hydrateCleanupRow(raw, items));
    }
    hydrated.sort(
      (left, right) =>
        right.lifecycle_generation - left.lifecycle_generation || right.created_at - left.created_at
    );
    const first = hydrated[0];
    return first ? view(first) : null;
  }
}
