import {
  CloudflareControlApiError,
  activeWorkerDeployment,
  ensureWorkerBindingsPatched,
  pluginResourceHostBindingRef,
  verifyWorkerSettingsRestoreIntent,
  type CloudflareWorkerBinding,
  type CloudflareWorkerDeployment,
  type CloudflareWorkerSettings,
  type WorkerBindingPatchLease,
  type WorkerBindingPatchState,
} from '@authrim/ar-lib-core/control-plane';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { ControlEnv, RuntimeSmokeServiceBinding } from './types';
import {
  consumeServiceBindingInvocation,
  type ServiceBindingInvocationBudget,
} from './service-binding-invocation-budget';

const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_LOGICAL_RESOURCE = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;
const SAFE_HOST_BINDING = /^PRES_(?:D1|KV|R2)_[A-F0-9]{24}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_RESOURCES = 16;
const RETRY_SECONDS = 15;
const STABILIZATION_SECONDS = 30;
const LEASE_SECONDS = 15 * 60;
const GENERIC_FAILURE_CODE = 'plugin_resource_binding_reconciliation_failed';
const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'plugin_resource_binding_activation_prerequisite_invalid',
  'plugin_resource_binding_activation_reflection_failed',
  'plugin_resource_binding_group_invalid',
  'plugin_resource_binding_map_invalid',
  'plugin_resource_binding_newer_deployment_detected',
  'plugin_resource_binding_patch_result_missing',
  'plugin_resource_binding_plan_invalid',
  'plugin_resource_binding_plan_mismatch',
  'plugin_resource_binding_provider_identity_missing',
  'plugin_resource_binding_restore_invalid',
  'plugin_resource_binding_rollback_failed',
  'plugin_resource_binding_runner_inventory_invalid',
  'plugin_resource_binding_smoke_mismatch',
  'plugin_resource_binding_spec_invalid',
  'plugin_resource_binding_stabilization_smoke_failed',
  'control_worker_active_deployment_ambiguous',
  'control_worker_concurrent_deployment_detected',
  'control_worker_restore_settings_missing',
  'control_worker_restore_settings_invalid',
]);
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'plugin_resource_binding_smoke_unavailable',
  'plugin_resource_binding_smoke_failed',
  'control_service_binding_invocation_budget_exhausted',
  'control_worker_active_deployment_missing',
  'control_worker_deployment_lease_busy',
  'control_worker_deployment_lease_lost',
  'control_worker_patch_propagating',
  'control_worker_settings_preservation_failed',
  'control_worker_source_version_changed',
]);

type ResourceKind = 'd1' | 'kv_namespace' | 'r2_bucket';
type ResourceAccess = 'read_only' | 'read_write';

interface CandidateRow {
  operation_id: string;
  environment_id: string;
  environment_name: string;
  operation_status: string;
  plugin_installation_id: string;
  tenant_id: string;
  resource_kind: ResourceKind;
  logical_resource_id: string;
  binding_name: string;
  lifecycle_mode: 'managed' | 'existing';
  provider_resource_id: string | null;
  provider_name: string | null;
  provider_create_state: 'not_started' | 'issued' | 'identified' | 'legacy_unverified';
  provider_creation_date: string | null;
  provider_ownership_marker_key: string | null;
  provider_ownership_id: string | null;
  provider_identity_checkpointed_at: number | null;
  desired_spec_json: string;
  status: string;
  migration_state: string | null;
  migration_operation_id: string | null;
}

interface InventoryRow {
  worker_script_name: string | null;
}

interface RawTargetRow {
  operation_id: string;
  target_key: string;
  environment_id: string;
  environment_name: string;
  service_name: string | null;
  subject_id: string | null;
  status: PluginResourceBindingTarget['state'];
  expected_source_version_id: string | null;
  previous_deployment_id: string | null;
  patch_result_version_id: string | null;
  patch_result_deployment_id: string | null;
  previous_restore_settings_json: string | null;
  smoke_attempt_count: number;
  consecutive_smoke_successes: number;
  not_before_at: number | null;
  last_error_code: string | null;
  payload_json: string;
}

interface DesiredSpec {
  pluginId: string;
  binding: string;
  kind: ResourceKind;
  access: ResourceAccess;
  ownershipFingerprint: string;
  capabilityManifestDigest: string;
}

export interface PluginResourceMapEntry {
  logicalResourceId: string;
  binding: string;
  hostBindingRef: string;
  kind: ResourceKind;
  access: ResourceAccess;
  ownershipFingerprint: string;
}

interface PluginResourceMap {
  schemaVersion: 1;
  pluginId: string;
  capabilityManifestDigest: string;
  resources: PluginResourceMapEntry[];
}

export interface PluginResourceBindingTarget {
  operationId: string;
  environmentId: string;
  environmentName: string;
  pluginInstallationId: string;
  tenantId: string;
  workerScriptName: string;
  desiredBindingsJson: string;
  resourceMapJson: string;
  state:
    | 'pending'
    | 'settings_patched'
    | 'smoke_verifying'
    | 'stabilizing'
    | 'succeeded'
    | 'rollback_required'
    | 'rolled_back'
    | 'blocked';
  expectedSourceVersionId: string | null;
  previousDeploymentId: string | null;
  patchResultVersionId: string | null;
  patchResultDeploymentId: string | null;
  previousRestoreSettingsJson: string | null;
  smokeAttemptCount: number;
  consecutiveSmokeSuccesses: number;
  stabilizationNotBefore: number | null;
  lastErrorCode: string | null;
}

interface DeploymentLease extends WorkerBindingPatchLease {
  environmentId: string;
  workerScriptName: string;
  ownerOperationId: string;
  fencingToken: number;
  leaseExpiresAt: number;
  patchResultVersionId: string | null;
  patchResultDeploymentId: string | null;
}

interface RawLeaseRow {
  environment_id: string;
  lease_key: string;
  owner_id: string;
  operation_id: string | null;
  fencing_token: number;
  lease_expires_at: number;
  expected_source_version_id: string | null;
  previous_deployment_id: string | null;
  patch_result_version_id: string | null;
  patch_result_deployment_id: string | null;
  mutation_started: number;
  checkpoint_json: string;
}

interface WorkerSettingsApi {
  getWorkerSettings(scriptName: string): Promise<CloudflareWorkerSettings>;
  patchWorkerSettings(
    scriptName: string,
    settings: CloudflareWorkerSettings
  ): Promise<CloudflareWorkerSettings>;
  listWorkerDeployments(scriptName: string): Promise<CloudflareWorkerDeployment[]>;
}

export interface PluginResourceBindingReconcilerResult {
  attempted: number;
  succeeded: number;
  deferred: number;
  blocked: number;
}

function parseJsonRecord(serialized: string, code: string): Record<string, unknown> {
  if (new TextEncoder().encode(serialized).byteLength > 1024 * 1024) throw new Error(code);
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error(code);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  return value as Record<string, unknown>;
}

function target(row: RawTargetRow): PluginResourceBindingTarget {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  const desiredBindingsJson =
    typeof payload.desiredBindingsJson === 'string'
      ? payload.desiredBindingsJson
      : payload.desiredBindings !== undefined
        ? JSON.stringify(payload.desiredBindings)
        : '';
  const resourceMapJson =
    typeof payload.resourceMapJson === 'string'
      ? payload.resourceMapJson
      : payload.resourceMap !== undefined
        ? JSON.stringify(payload.resourceMap)
        : '';
  return {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    pluginInstallationId: row.subject_id ?? row.target_key,
    tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : '',
    workerScriptName: row.service_name ?? '',
    desiredBindingsJson,
    resourceMapJson,
    state: row.status,
    expectedSourceVersionId: row.expected_source_version_id,
    previousDeploymentId: row.previous_deployment_id,
    patchResultVersionId: row.patch_result_version_id,
    patchResultDeploymentId: row.patch_result_deployment_id,
    previousRestoreSettingsJson: row.previous_restore_settings_json,
    smokeAttemptCount: Number(row.smoke_attempt_count),
    consecutiveSmokeSuccesses: Number(row.consecutive_smoke_successes),
    stabilizationNotBefore: row.not_before_at,
    lastErrorCode: row.last_error_code,
  };
}

function parseLeaseMutationStartedAt(checkpointJson: string): number | null {
  try {
    const parsed = JSON.parse(checkpointJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = (parsed as { mutationStartedAt?: unknown }).mutationStartedAt;
      if (Number.isSafeInteger(value)) return value as number;
    }
  } catch {
    // Default to null on empty/unrecognized checkpoint JSON.
  }
  return null;
}

function lease(row: RawLeaseRow): DeploymentLease {
  return {
    environmentId: row.environment_id,
    workerScriptName: row.lease_key,
    ownerOperationId: row.operation_id ?? row.owner_id,
    fencingToken: Number(row.fencing_token),
    leaseExpiresAt: Number(row.lease_expires_at),
    expectedSourceVersionId: row.expected_source_version_id ?? '',
    previousDeploymentId: row.previous_deployment_id,
    patchResultVersionId: row.patch_result_version_id,
    patchResultDeploymentId: row.patch_result_deployment_id,
    mutationStarted: row.mutation_started === 1,
    mutationStartedAt: parseLeaseMutationStartedAt(row.checkpoint_json),
  };
}

function desiredSpec(row: CandidateRow): DesiredSpec {
  const value = parseJsonRecord(row.desired_spec_json, 'plugin_resource_binding_spec_invalid');
  if (
    typeof value.pluginId !== 'string' ||
    !SAFE_PLUGIN_ID.test(value.pluginId) ||
    value.binding !== row.binding_name ||
    value.kind !== row.resource_kind ||
    (value.access !== 'read_only' && value.access !== 'read_write') ||
    typeof value.ownershipFingerprint !== 'string' ||
    !SHA256.test(value.ownershipFingerprint) ||
    typeof value.capabilityManifestDigest !== 'string' ||
    !SHA256.test(value.capabilityManifestDigest)
  ) {
    throw new Error('plugin_resource_binding_spec_invalid');
  }
  return value as unknown as DesiredSpec;
}

export { pluginResourceHostBindingRef } from '@authrim/ar-lib-core/control-plane';

function desiredBinding(row: CandidateRow, hostBindingRef: string): CloudflareWorkerBinding {
  if (!row.provider_resource_id || !row.provider_name) {
    throw new Error('plugin_resource_binding_provider_identity_missing');
  }
  if (row.resource_kind === 'd1') {
    return { name: hostBindingRef, type: 'd1', database_id: row.provider_resource_id };
  }
  if (row.resource_kind === 'kv_namespace') {
    return { name: hostBindingRef, type: 'kv_namespace', namespace_id: row.provider_resource_id };
  }
  return { name: hostBindingRef, type: 'r2_bucket', bucket_name: row.provider_name };
}

function parseDesiredBindings(serialized: string): CloudflareWorkerBinding[] {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error('plugin_resource_binding_plan_invalid');
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_RESOURCES) {
    throw new Error('plugin_resource_binding_plan_invalid');
  }
  const names = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('plugin_resource_binding_plan_invalid');
    }
    const binding = entry as CloudflareWorkerBinding;
    if (
      typeof binding.name !== 'string' ||
      !SAFE_HOST_BINDING.test(binding.name) ||
      names.has(binding.name) ||
      !['d1', 'kv_namespace', 'r2_bucket'].includes(binding.type)
    ) {
      throw new Error('plugin_resource_binding_plan_invalid');
    }
    if (
      (binding.type === 'd1' && typeof binding.database_id !== 'string') ||
      (binding.type === 'kv_namespace' && typeof binding.namespace_id !== 'string') ||
      (binding.type === 'r2_bucket' && typeof binding.bucket_name !== 'string')
    ) {
      throw new Error('plugin_resource_binding_plan_invalid');
    }
    names.add(binding.name);
    return binding;
  });
}

function parseResourceMap(serialized: string): PluginResourceMap {
  const value = parseJsonRecord(serialized, 'plugin_resource_binding_map_invalid');
  if (
    Object.keys(value).sort().join(',') !==
      'capabilityManifestDigest,pluginId,resources,schemaVersion' ||
    value.schemaVersion !== 1 ||
    typeof value.pluginId !== 'string' ||
    !SAFE_PLUGIN_ID.test(value.pluginId) ||
    typeof value.capabilityManifestDigest !== 'string' ||
    !SHA256.test(value.capabilityManifestDigest) ||
    !Array.isArray(value.resources) ||
    value.resources.length < 1 ||
    value.resources.length > MAX_RESOURCES
  ) {
    throw new Error('plugin_resource_binding_map_invalid');
  }
  const logicalIds = new Set<string>();
  const bindings = new Set<string>();
  const hostBindings = new Set<string>();
  const resources = value.resources.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('plugin_resource_binding_map_invalid');
    }
    const resource = entry as Record<string, unknown>;
    if (
      Object.keys(resource).sort().join(',') !==
        'access,binding,hostBindingRef,kind,logicalResourceId,ownershipFingerprint' ||
      typeof resource.logicalResourceId !== 'string' ||
      !SAFE_LOGICAL_RESOURCE.test(resource.logicalResourceId) ||
      typeof resource.binding !== 'string' ||
      !SAFE_BINDING.test(resource.binding) ||
      typeof resource.hostBindingRef !== 'string' ||
      !SAFE_HOST_BINDING.test(resource.hostBindingRef) ||
      (resource.kind !== 'd1' &&
        resource.kind !== 'kv_namespace' &&
        resource.kind !== 'r2_bucket') ||
      (resource.access !== 'read_only' && resource.access !== 'read_write') ||
      typeof resource.ownershipFingerprint !== 'string' ||
      !SHA256.test(resource.ownershipFingerprint) ||
      pluginResourceHostBindingRef(resource.kind, resource.ownershipFingerprint) !==
        resource.hostBindingRef ||
      logicalIds.has(resource.logicalResourceId) ||
      bindings.has(resource.binding) ||
      hostBindings.has(resource.hostBindingRef)
    ) {
      throw new Error('plugin_resource_binding_map_invalid');
    }
    logicalIds.add(resource.logicalResourceId);
    bindings.add(resource.binding);
    hostBindings.add(resource.hostBindingRef);
    return resource as unknown as PluginResourceMapEntry;
  });
  return {
    schemaVersion: 1,
    pluginId: value.pluginId,
    capabilityManifestDigest: value.capabilityManifestDigest,
    resources,
  };
}

function parseRestoreSettings(serialized: string | null): CloudflareWorkerSettings {
  return parseJsonRecord(serialized ?? '', 'plugin_resource_binding_restore_invalid');
}

function classify(error: unknown): { code: string; permanent: boolean } {
  if (error instanceof CloudflareControlApiError) {
    if (error.status === 401 || error.status === 403) {
      return { code: 'control_workers_capability_rejected', permanent: true };
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      return { code: 'plugin_resource_binding_provider_rejected', permanent: true };
    }
    return { code: 'plugin_resource_binding_provider_failed', permanent: false };
  }
  const message = error instanceof Error ? error.message : '';
  // Library messages may append a detail after ':'; only the stable head is ever persisted.
  const head = message.split(':', 1)[0] ?? '';
  if (PERMANENT_CODES.has(head)) return { code: head, permanent: true };
  if (/^worker_settings_(?:binding|bindings|payload|restore)_[a-z0-9_]{1,100}$/u.test(head)) {
    return { code: head, permanent: true };
  }
  if (TRANSIENT_CODES.has(head)) return { code: head, permanent: false };
  return {
    code: GENERIC_FAILURE_CODE,
    // Unknown messages that claim a binding-plan code are treated as plan defects, not retried.
    permanent: message.startsWith('plugin_resource_binding_') && !TRANSIENT_CODES.has(head),
  };
}

class PluginResourceBindingRepository implements WorkerBindingPatchState<
  PluginResourceBindingTarget,
  DeploymentLease
> {
  constructor(private readonly db: D1Database) {}

  /** The engine-facing view of this repository whose blocking is fenced by the held lease. */
  holding(
    holder: DeploymentLease
  ): WorkerBindingPatchState<PluginResourceBindingTarget, DeploymentLease> {
    const fenced: WorkerBindingPatchState<PluginResourceBindingTarget, DeploymentLease> =
      Object.create(this) as PluginResourceBindingRepository;
    fenced.markBlocked = (targetValue, errorCode, now) =>
      this.markBlocked(targetValue, errorCode, now, holder);
    return fenced;
  }

  async ensurePendingTargets(now: number): Promise<void> {
    const candidates = await this.db
      .prepare(
        `SELECT resource.origin_operation_id AS operation_id,
                resource.environment_id,
                environment.environment_name,
                operation.status AS operation_status,
                resource.plugin_installation_id,
                resource.tenant_id,
                resource.resource_kind,
                resource.logical_id AS logical_resource_id,
                resource.binding_name,
                resource.lifecycle_mode,
                resource.provider_resource_id,
                resource.provider_name,
                resource.provider_create_state,
                resource.provider_creation_date,
                resource.provider_ownership_marker_key,
                resource.provider_ownership_id,
                resource.provider_identity_checkpointed_at,
                resource.desired_spec_json,
                resource.provisioning_state AS status,
                resource.migration_state,
                resource.migration_operation_id
           FROM control_resources resource
           JOIN control_operations operation
             ON operation.operation_id = resource.origin_operation_id
            AND operation.environment_id = resource.environment_id
           JOIN control_environments environment
             ON environment.environment_id = resource.environment_id
          WHERE resource.resource_class = 'plugin'
            AND operation.operation_kind = 'provision_plugin_resources'
            AND operation.status IN ('queued', 'running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
            AND resource.origin_operation_id IN (
              SELECT candidate.operation_id
                FROM control_operations candidate
               WHERE candidate.operation_kind = 'provision_plugin_resources'
                 AND candidate.status IN ('queued', 'running', 'waiting_retry')
                 AND (candidate.next_attempt_at IS NULL OR candidate.next_attempt_at <= ?)
               ORDER BY candidate.created_at, candidate.operation_id
               LIMIT 16
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets reconciliation
               WHERE reconciliation.operation_id = resource.origin_operation_id
                 AND reconciliation.target_kind = 'plugin_binding_reconciliation'
                 AND reconciliation.target_key = resource.plugin_installation_id
            )
          ORDER BY resource.origin_operation_id, resource.plugin_installation_id,
                   resource.logical_id`
      )
      .bind(now, now)
      .all<CandidateRow>();
    const groups = new Map<string, CandidateRow[]>();
    for (const row of candidates.results) {
      const key = `${row.operation_id}\0${row.plugin_installation_id}`;
      const rows = groups.get(key) ?? [];
      rows.push(row);
      groups.set(key, rows);
    }
    for (const rows of groups.values()) {
      const first = rows[0];
      if (!first || rows.length > MAX_RESOURCES) continue;
      if (
        rows.some(
          (row) =>
            row.lifecycle_mode === 'managed' &&
            (row.provider_create_state !== 'identified' ||
              row.provider_identity_checkpointed_at === null ||
              (row.resource_kind === 'r2_bucket' &&
                (!row.provider_creation_date ||
                  !row.provider_ownership_marker_key ||
                  !row.provider_ownership_id)))
        )
      ) {
        await this.blockOperation(first, 'plugin_resource_provider_checkpoint_invalid', now);
        continue;
      }
      if (
        rows.some(
          (row) =>
            row.status !== 'ready' ||
            !row.provider_resource_id ||
            !row.provider_name ||
            (row.resource_kind === 'd1' &&
              (row.migration_state !== 'ready' ||
                row.migration_operation_id !== row.operation_id)) ||
            (row.resource_kind !== 'd1' && row.migration_state !== null)
        )
      ) {
        continue;
      }
      try {
        await this.createPendingTarget(rows, now);
      } catch (error) {
        const code =
          error instanceof Error && error.message.startsWith('plugin_resource_binding_')
            ? error.message
            : 'plugin_resource_binding_group_invalid';
        await this.blockOperation(first, code, now);
      }
    }
  }

  private async createPendingTarget(rows: CandidateRow[], now: number): Promise<void> {
    const first = rows[0];
    if (!first) throw new Error('plugin_resource_binding_group_invalid');
    if (
      rows.some(
        (row) =>
          row.operation_id !== first.operation_id ||
          row.environment_id !== first.environment_id ||
          row.plugin_installation_id !== first.plugin_installation_id ||
          row.tenant_id !== first.tenant_id
      )
    ) {
      throw new Error('plugin_resource_binding_group_invalid');
    }
    const workers = await this.db
      .prepare(
        `SELECT service_name AS worker_script_name
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'service'
            AND package_name = '@authrim/ar-plugin-runner'
            AND status = 'active'
          ORDER BY service_name LIMIT 2`
      )
      .bind(first.environment_id)
      .all<InventoryRow>();
    if (workers.results.length !== 1) {
      await this.blockOperation(first, 'plugin_resource_binding_runner_inventory_invalid', now);
      return;
    }
    const worker = workers.results[0];
    if (!worker || !worker.worker_script_name) {
      await this.blockOperation(first, 'plugin_resource_binding_runner_inventory_invalid', now);
      return;
    }
    const workerScriptName = worker.worker_script_name;
    if (workerScriptName !== `${first.environment_name}-ar-plugin-runner`) {
      await this.blockOperation(first, 'plugin_resource_binding_runner_inventory_invalid', now);
      return;
    }
    const resources: PluginResourceMapEntry[] = [];
    const desiredBindings: CloudflareWorkerBinding[] = [];
    let pluginId: string | null = null;
    let capabilityManifestDigest: string | null = null;
    const logicalIds = new Set<string>();
    const bindingNames = new Set<string>();
    const hostBindings = new Set<string>();
    for (const row of rows) {
      const spec = desiredSpec(row);
      pluginId ??= spec.pluginId;
      capabilityManifestDigest ??= spec.capabilityManifestDigest;
      const hostBindingRef = pluginResourceHostBindingRef(
        row.resource_kind,
        spec.ownershipFingerprint
      );
      if (
        pluginId !== spec.pluginId ||
        capabilityManifestDigest !== spec.capabilityManifestDigest ||
        logicalIds.has(row.logical_resource_id) ||
        bindingNames.has(row.binding_name) ||
        hostBindings.has(hostBindingRef)
      ) {
        throw new Error('plugin_resource_binding_group_invalid');
      }
      logicalIds.add(row.logical_resource_id);
      bindingNames.add(row.binding_name);
      hostBindings.add(hostBindingRef);
      resources.push({
        logicalResourceId: row.logical_resource_id,
        binding: row.binding_name,
        hostBindingRef,
        kind: row.resource_kind,
        access: spec.access,
        ownershipFingerprint: spec.ownershipFingerprint,
      });
      desiredBindings.push(desiredBinding(row, hostBindingRef));
    }
    resources.sort((left, right) => left.logicalResourceId.localeCompare(right.logicalResourceId));
    desiredBindings.sort((left, right) => left.name.localeCompare(right.name));
    if (!pluginId || !capabilityManifestDigest) {
      throw new Error('plugin_resource_binding_group_invalid');
    }
    const resourceMap: PluginResourceMap = {
      schemaVersion: 1,
      pluginId,
      capabilityManifestDigest,
      resources,
    };
    const payloadJson = JSON.stringify({
      tenantId: first.tenant_id,
      desiredBindingsJson: JSON.stringify(desiredBindings),
      resourceMapJson: JSON.stringify(resourceMap),
      bindingGeneration: 1,
    });
    await this.db
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, service_name,
           subject_id, status, payload_json, created_at, updated_at
         ) VALUES (?, 'plugin_binding_reconciliation', ?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
      )
      .bind(
        first.operation_id,
        first.plugin_installation_id,
        first.environment_id,
        workerScriptName,
        first.plugin_installation_id,
        payloadJson,
        now,
        now
      )
      .run();
    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', attempt_count = attempt_count + 1,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'step'
            AND target_key LIKE 'plugin_resource_%_binding'
            AND status = 'queued'`
      )
      .bind(now, now, first.operation_id)
      .run();
  }

  private async blockOperation(row: CandidateRow, code: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE control_operations
            SET status = 'blocked', last_error_code = ?, last_error_redacted = ?, updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND status IN ('queued', 'running', 'waiting_retry')`
      )
      .bind(code, code, now, row.operation_id, row.environment_id)
      .run();
  }

  async listDueTargets(limit: number, now: number): Promise<PluginResourceBindingTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT reconciliation.operation_id,
                reconciliation.target_key,
                reconciliation.environment_id,
                environment.environment_name,
                reconciliation.service_name,
                reconciliation.subject_id,
                reconciliation.status,
                reconciliation.expected_source_version_id,
                reconciliation.previous_deployment_id,
                reconciliation.patch_result_version_id,
                reconciliation.patch_result_deployment_id,
                reconciliation.previous_restore_settings_json,
                reconciliation.smoke_attempt_count,
                reconciliation.consecutive_smoke_successes,
                reconciliation.not_before_at,
                reconciliation.last_error_code,
                reconciliation.payload_json
           FROM control_operation_targets reconciliation
           JOIN control_environments environment
             ON environment.environment_id = reconciliation.environment_id
           JOIN control_operations operation
             ON operation.operation_id = reconciliation.operation_id
            AND operation.environment_id = reconciliation.environment_id
          WHERE reconciliation.target_kind = 'plugin_binding_reconciliation'
            AND reconciliation.status IN ('pending', 'settings_patched', 'smoke_verifying',
                                          'stabilizing', 'rollback_required')
            AND operation.status IN ('queued', 'running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
            AND (reconciliation.status <> 'stabilizing'
                 OR reconciliation.not_before_at <= ?)
          ORDER BY CASE reconciliation.status
                     WHEN 'stabilizing' THEN 0
                     WHEN 'smoke_verifying' THEN 1
                     WHEN 'settings_patched' THEN 2
                     WHEN 'rollback_required' THEN 3
                     ELSE 4
                   END, reconciliation.updated_at
          LIMIT ?`
      )
      .bind(now, now, Math.max(1, Math.min(25, Math.floor(limit))))
      .all<RawTargetRow>();
    return result.results.map(target);
  }

  async acquireDeploymentLease(
    targetValue: PluginResourceBindingTarget,
    expectedSourceVersionId: string,
    now: number
  ): Promise<DeploymentLease | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id,
           operation_kind, fencing_token, lease_expires_at, expected_source_version_id,
           mutation_started, checkpoint_json, updated_at
         ) VALUES (?, 'service_deployment', ?, ?, ?, 'provision_plugin_resources', 1, ?, ?, 0, '{}', ?)
         ON CONFLICT(environment_id, lease_kind, lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           operation_id = excluded.operation_id,
           operation_kind = excluded.operation_kind,
           fencing_token = control_leases.fencing_token + 1,
           lease_expires_at = excluded.lease_expires_at,
           expected_source_version_id = CASE
             WHEN control_leases.owner_id = excluded.owner_id
              AND control_leases.mutation_started = 1
             THEN control_leases.expected_source_version_id
             ELSE excluded.expected_source_version_id END,
           mutation_started = CASE
             WHEN control_leases.owner_id = excluded.owner_id
             THEN control_leases.mutation_started ELSE 0 END,
           checkpoint_json = CASE
             WHEN control_leases.owner_id = excluded.owner_id
             THEN control_leases.checkpoint_json ELSE '{}' END,
           previous_deployment_id = CASE
             WHEN control_leases.owner_id = excluded.owner_id
             THEN control_leases.previous_deployment_id ELSE NULL END,
           patch_result_version_id = CASE
             WHEN control_leases.owner_id = excluded.owner_id
             THEN control_leases.patch_result_version_id ELSE NULL END,
           patch_result_deployment_id = CASE
             WHEN control_leases.owner_id = excluded.owner_id
             THEN control_leases.patch_result_deployment_id ELSE NULL END,
           updated_at = excluded.updated_at
         WHERE control_leases.owner_id = excluded.owner_id
            OR control_leases.lease_expires_at <= ?
         RETURNING environment_id, lease_key, owner_id, operation_id, fencing_token,
                   lease_expires_at, expected_source_version_id, previous_deployment_id,
                   patch_result_version_id, patch_result_deployment_id, mutation_started,
                   checkpoint_json`
      )
      .bind(
        targetValue.environmentId,
        targetValue.workerScriptName,
        targetValue.operationId,
        targetValue.operationId,
        now + LEASE_SECONDS,
        expectedSourceVersionId,
        now,
        now
      )
      .first<RawLeaseRow>();
    return row ? lease(row) : null;
  }

  async leaseIsCurrent(value: DeploymentLease, now: number): Promise<boolean> {
    const row = await this.db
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
        value.environmentId,
        value.workerScriptName,
        value.ownerOperationId,
        value.fencingToken,
        now
      )
      .first<{ active: number }>();
    return row?.active === 1;
  }

  async releaseDeploymentLease(value: DeploymentLease): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND owner_id = ?
            AND fencing_token = ?`
      )
      .bind(value.environmentId, value.workerScriptName, value.ownerOperationId, value.fencingToken)
      .run();
  }

  async recordAlreadySatisfied(input: {
    target: PluginResourceBindingTarget;
    lease: DeploymentLease;
    versionId: string;
    deploymentId: string;
    settingsJson: string;
    now: number;
  }): Promise<void> {
    const changed = await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'settings_patched',
                expected_source_version_id = ?,
                previous_deployment_id = ?,
                patch_result_version_id = ?,
                patch_result_deployment_id = ?,
                previous_restore_settings_json = ?,
                last_error_code = NULL,
                updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_binding_reconciliation'
            AND target_key = ?
            AND status = 'pending'
            AND EXISTS (
              SELECT 1 FROM control_leases lease
               WHERE lease.environment_id = ?
                 AND lease.lease_kind = 'service_deployment'
                 AND lease.lease_key = ?
                 AND lease.owner_id = ?
                 AND lease.fencing_token = ?
                 AND lease.lease_expires_at > ?
            )`
      )
      .bind(
        input.lease.expectedSourceVersionId,
        input.deploymentId,
        input.versionId,
        input.deploymentId,
        input.settingsJson,
        input.now,
        input.target.operationId,
        input.target.pluginInstallationId,
        input.lease.environmentId,
        input.lease.workerScriptName,
        input.lease.ownerOperationId,
        input.lease.fencingToken,
        input.now
      )
      .run();
    if (Number(changed.meta?.changes ?? 0) !== 1) {
      throw new Error('plugin_resource_binding_fence_lost');
    }
  }

  async recordPatchStarted(input: {
    target: PluginResourceBindingTarget;
    lease: DeploymentLease;
    previousDeploymentId: string;
    restoreSettingsJson: string;
    now: number;
  }): Promise<void> {
    const mutationStartedAt = input.lease.mutationStartedAt ?? input.now;
    const checkpointJson = JSON.stringify({ mutationStartedAt });
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET mutation_started = 1,
                  checkpoint_json = ?,
                  previous_deployment_id = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?`
        )
        .bind(
          checkpointJson,
          input.previousDeploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.ownerOperationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET expected_source_version_id = ?,
                  previous_deployment_id = ?,
                  previous_restore_settings_json = ?,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.lease.expectedSourceVersionId,
          input.previousDeploymentId,
          input.restoreSettingsJson,
          input.now,
          input.target.operationId,
          input.target.pluginInstallationId,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.ownerOperationId,
          input.lease.fencingToken,
          input.now
        ),
    ]);
    if (results.some((result) => Number(result.meta?.changes ?? 0) !== 1)) {
      throw new Error('plugin_resource_binding_fence_lost');
    }
  }

  async rearmPatchIntent(input: {
    target: PluginResourceBindingTarget;
    lease: DeploymentLease;
    now: number;
  }): Promise<boolean> {
    const changed = await this.db
      .prepare(
        `UPDATE control_leases
            SET mutation_started = 0,
                checkpoint_json = '{}',
                previous_deployment_id = NULL,
                updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND owner_id = ?
            AND fencing_token = ?
            AND lease_expires_at > ?
            AND mutation_started = 1
            AND patch_result_version_id IS NULL
            AND patch_result_deployment_id IS NULL`
      )
      .bind(
        input.now,
        input.lease.environmentId,
        input.lease.workerScriptName,
        input.lease.ownerOperationId,
        input.lease.fencingToken,
        input.now
      )
      .run();
    return Number(changed.meta?.changes ?? 0) === 1;
  }

  async recordPatchResult(input: {
    target: PluginResourceBindingTarget;
    lease: DeploymentLease;
    versionId: string;
    deploymentId: string;
    now: number;
  }): Promise<void> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET patch_result_version_id = ?, patch_result_deployment_id = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.ownerOperationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'settings_patched',
                  patch_result_version_id = ?,
                  patch_result_deployment_id = ?,
                  last_error_code = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.target.operationId,
          input.target.pluginInstallationId,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.ownerOperationId,
          input.lease.fencingToken,
          input.now
        ),
    ]);
    if (results.some((result) => Number(result.meta?.changes ?? 0) !== 1)) {
      throw new Error('plugin_resource_binding_fence_lost');
    }
  }

  async recordTransientError(
    targetValue: PluginResourceBindingTarget,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status NOT IN ('succeeded', 'rolled_back', 'blocked')`
        )
        .bind(errorCode, now, targetValue.operationId, targetValue.pluginInstallationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(
          nextAttemptAt,
          errorCode,
          errorCode,
          now,
          targetValue.operationId,
          targetValue.environmentId
        ),
    ]);
  }

  async markRollbackRequired(
    targetValue: PluginResourceBindingTarget,
    errorCode: string,
    now: number
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'rollback_required', last_error_code = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_binding_reconciliation'
            AND target_key = ?
            AND status NOT IN ('succeeded', 'rolled_back', 'blocked')`
      )
      .bind(errorCode, now, targetValue.operationId, targetValue.pluginInstallationId)
      .run();
  }

  async markBlocked(
    targetValue: PluginResourceBindingTarget,
    errorCode: string,
    now: number,
    holder?: DeploymentLease
  ): Promise<void> {
    // A run that lost its lease to a newer fencing token must not overwrite the newer run's state.
    const leaseGuard = holder
      ? `AND EXISTS (
           SELECT 1 FROM control_leases lease
            WHERE lease.environment_id = ?
              AND lease.lease_kind = 'service_deployment'
              AND lease.lease_key = ?
              AND lease.owner_id = ?
              AND lease.fencing_token = ?
         )`
      : '';
    const leaseParams = holder
      ? [
          holder.environmentId,
          holder.workerScriptName,
          holder.ownerOperationId,
          holder.fencingToken,
        ]
      : [];
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?,
                  last_error_redacted = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status <> 'succeeded'
              ${leaseGuard}`
        )
        .bind(
          errorCode,
          errorCode,
          now,
          targetValue.operationId,
          targetValue.environmentId,
          ...leaseParams
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE
                    WHEN expected_source_version_id IS NULL
                      OR previous_restore_settings_json IS NULL THEN status
                    ELSE 'blocked' END,
                  last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status <> 'succeeded'
              ${leaseGuard}`
        )
        .bind(
          errorCode,
          now,
          targetValue.operationId,
          targetValue.pluginInstallationId,
          ...leaseParams
        ),
    ]);
  }

  async recordSmokeSuccess(
    targetValue: PluginResourceBindingTarget,
    attempt: number,
    consecutive: number,
    stabilizationNotBefore: number | null,
    now: number
  ): Promise<void> {
    const status = consecutive === 3 ? 'stabilizing' : 'smoke_verifying';
    const changed = await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = ?,
                smoke_attempt_count = ?,
                consecutive_smoke_successes = ?,
                not_before_at = ?,
                last_error_code = NULL,
                updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'plugin_binding_reconciliation'
            AND target_key = ?
            AND smoke_attempt_count = ?
            AND consecutive_smoke_successes = ?
            AND status IN ('settings_patched', 'smoke_verifying')`
      )
      .bind(
        status,
        attempt,
        consecutive,
        stabilizationNotBefore,
        now,
        targetValue.operationId,
        targetValue.pluginInstallationId,
        attempt - 1,
        consecutive - 1
      )
      .run();
    if (Number(changed.meta?.changes ?? 0) !== 1) {
      throw new Error('plugin_resource_binding_smoke_fence_lost');
    }
  }

  async markSucceeded(
    targetValue: PluginResourceBindingTarget,
    value: DeploymentLease,
    resourceCount: number,
    now: number
  ): Promise<void> {
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded',
                  smoke_attempt_count = smoke_attempt_count + 1,
                  last_error_code = NULL,
                  completed_at = ?,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status = 'stabilizing'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          now,
          now,
          targetValue.operationId,
          targetValue.pluginInstallationId,
          value.environmentId,
          value.workerScriptName,
          value.ownerOperationId,
          value.fencingToken,
          now
        ),
      this.db
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = 'active', updated_at = ?
            WHERE origin_operation_id = ?
              AND environment_id = ?
              AND resource_class = 'plugin'
              AND plugin_installation_id = ?
              AND tenant_id = ?
              AND provisioning_state = 'ready'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets reconciliation
                 WHERE reconciliation.operation_id = ?
                   AND reconciliation.target_kind = 'plugin_binding_reconciliation'
                   AND reconciliation.target_key = ?
                   AND reconciliation.status = 'succeeded'
              )`
        )
        .bind(
          now,
          targetValue.operationId,
          targetValue.environmentId,
          targetValue.pluginInstallationId,
          targetValue.tenantId,
          targetValue.operationId,
          targetValue.pluginInstallationId
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key LIKE 'plugin_resource_%_binding'
              AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets reconciliation
                 WHERE reconciliation.operation_id = ?
                   AND reconciliation.target_kind = 'plugin_binding_reconciliation'
                   AND reconciliation.target_key = ?
                   AND reconciliation.status = 'succeeded'
              )`
        )
        .bind(
          now,
          now,
          targetValue.operationId,
          targetValue.operationId,
          targetValue.pluginInstallationId
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM control_resources resource
                 WHERE resource.origin_operation_id = ?
                   AND resource.resource_class = 'plugin'
                   AND resource.provisioning_state <> 'active'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets step
                 WHERE step.operation_id = control_operations.operation_id
                   AND step.target_kind = 'step'
                   AND step.status NOT IN ('succeeded', 'skipped')
              )`
        )
        .bind(
          now,
          now,
          targetValue.operationId,
          targetValue.environmentId,
          targetValue.operationId
        ),
      this.db
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND owner_id = ?
              AND fencing_token = ?`
        )
        .bind(
          value.environmentId,
          value.workerScriptName,
          value.ownerOperationId,
          value.fencingToken
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'plugin.resource_bindings.activated', 'worker', 'ar-control',
             'plugin_installation', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operation_targets reconciliation
                WHERE reconciliation.operation_id = ?
                  AND reconciliation.target_kind = 'plugin_binding_reconciliation'
                  AND reconciliation.target_key = ?
                  AND reconciliation.status = 'succeeded'
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_resource_bindings_${targetValue.operationId.slice(-32)}`,
          targetValue.environmentId,
          targetValue.operationId,
          targetValue.pluginInstallationId,
          JSON.stringify({ resourceCount, workerScriptName: targetValue.workerScriptName }),
          now,
          targetValue.operationId,
          targetValue.pluginInstallationId
        ),
    ];
    await this.db.batch(statements);
    const reflected = await this.db
      .prepare(
        `SELECT reconciliation.status AS state,
                operation.status AS operation_status,
                (SELECT COUNT(*) FROM control_resources resource
                  WHERE resource.origin_operation_id = reconciliation.operation_id
                    AND resource.resource_class = 'plugin'
                    AND resource.provisioning_state = 'active') AS active_count
           FROM control_operation_targets reconciliation
           JOIN control_operations operation
             ON operation.operation_id = reconciliation.operation_id
            AND operation.environment_id = reconciliation.environment_id
          WHERE reconciliation.operation_id = ?
            AND reconciliation.target_kind = 'plugin_binding_reconciliation'
            AND reconciliation.target_key = ?`
      )
      .bind(targetValue.operationId, targetValue.pluginInstallationId)
      .first<{ state: string; operation_status: string; active_count: number }>();
    if (
      reflected?.state !== 'succeeded' ||
      reflected.operation_status !== 'succeeded' ||
      Number(reflected.active_count) !== resourceCount
    ) {
      throw new Error('plugin_resource_binding_activation_reflection_failed');
    }
  }

  async activationPrerequisitesReady(
    targetValue: PluginResourceBindingTarget,
    resourceCount: number
  ): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM control_resources resource
             WHERE resource.origin_operation_id = ?
               AND resource.environment_id = ?
               AND resource.resource_class = 'plugin'
               AND resource.plugin_installation_id = ?
               AND resource.tenant_id = ?) AS total_count,
           (SELECT COUNT(*) FROM control_resources resource
             WHERE resource.origin_operation_id = ?
               AND resource.environment_id = ?
               AND resource.resource_class = 'plugin'
               AND resource.plugin_installation_id = ?
               AND resource.tenant_id = ?
               AND resource.provisioning_state = 'ready') AS ready_count,
           (SELECT COUNT(*) FROM control_operation_targets step
             WHERE step.operation_id = ?
               AND step.target_kind = 'step'
               AND step.target_key LIKE 'plugin_resource_%_binding'
               AND step.status = 'running') AS binding_count,
           (SELECT COUNT(*) FROM control_operation_targets step
             WHERE step.operation_id = ?
               AND step.target_kind = 'step'
               AND step.target_key LIKE 'plugin_resource_%'
               AND step.target_key NOT LIKE 'plugin_resource_%_binding'
               AND step.status NOT IN ('succeeded', 'skipped')) AS invalid_prior_count`
      )
      .bind(
        targetValue.operationId,
        targetValue.environmentId,
        targetValue.pluginInstallationId,
        targetValue.tenantId,
        targetValue.operationId,
        targetValue.environmentId,
        targetValue.pluginInstallationId,
        targetValue.tenantId,
        targetValue.operationId,
        targetValue.operationId
      )
      .first<{
        total_count: number;
        ready_count: number;
        binding_count: number;
        invalid_prior_count: number;
      }>();
    return (
      Number(row?.total_count) === resourceCount &&
      Number(row?.ready_count) === resourceCount &&
      Number(row?.binding_count) === resourceCount &&
      Number(row?.invalid_prior_count) === 0
    );
  }

  async markRolledBack(
    targetValue: PluginResourceBindingTarget,
    value: DeploymentLease,
    now: number
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'rolled_back',
                  last_error_code = 'plugin_resource_binding_rolled_back',
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'plugin_binding_reconciliation'
              AND target_key = ?
              AND status = 'rollback_required'`
        )
        .bind(now, targetValue.operationId, targetValue.pluginInstallationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL,
                  last_error_code = 'plugin_resource_binding_rolled_back',
                  last_error_redacted = 'plugin_resource_binding_rolled_back', updated_at = ?
            WHERE operation_id = ? AND environment_id = ?`
        )
        .bind(now, targetValue.operationId, targetValue.environmentId),
      this.db
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND owner_id = ?
              AND fencing_token = ?`
        )
        .bind(
          value.environmentId,
          value.workerScriptName,
          value.ownerOperationId,
          value.fencingToken
        ),
    ]);
  }
}

export class PluginResourceBindingReconciler {
  private readonly repository: PluginResourceBindingRepository;

  constructor(
    database: D1Database,
    private readonly api: WorkerSettingsApi,
    private readonly env: ControlEnv,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly providerMutationEnabled = true,
    private readonly serviceBindingBudget?: ServiceBindingInvocationBudget
  ) {
    this.repository = new PluginResourceBindingRepository(database);
  }

  async reconcile(limit = 10): Promise<PluginResourceBindingReconcilerResult> {
    const now = this.now();
    await this.repository.ensurePendingTargets(now);
    const targets = await this.repository.listDueTargets(limit, now);
    const result: PluginResourceBindingReconcilerResult = {
      attempted: targets.length,
      succeeded: 0,
      deferred: 0,
      blocked: 0,
    };
    for (const targetValue of targets) {
      const outcome = await this.reconcileTarget(targetValue);
      result[outcome] += 1;
    }
    return result;
  }

  private async reconcileTarget(
    targetValue: PluginResourceBindingTarget
  ): Promise<'succeeded' | 'deferred' | 'blocked'> {
    const now = this.now();
    let deploymentLease: DeploymentLease | null = null;
    try {
      const map = parseResourceMap(targetValue.resourceMapJson);
      const desiredBindings = parseDesiredBindings(targetValue.desiredBindingsJson);
      if (
        desiredBindings.length !== map.resources.length ||
        desiredBindings.some(
          (binding) => !map.resources.some((item) => item.hostBindingRef === binding.name)
        )
      ) {
        throw new Error('plugin_resource_binding_plan_mismatch');
      }
      const smoke = this.env.SMOKE_AR_PLUGIN_RUNNER;
      if (!smoke || typeof smoke.smokePluginResourceBindings !== 'function') {
        throw new Error('plugin_resource_binding_smoke_unavailable');
      }
      if (
        targetValue.state === 'settings_patched' ||
        targetValue.state === 'smoke_verifying' ||
        targetValue.state === 'stabilizing'
      ) {
        if (!targetValue.expectedSourceVersionId) {
          throw new Error('plugin_resource_binding_patch_result_missing');
        }
        deploymentLease = await this.repository.acquireDeploymentLease(
          targetValue,
          targetValue.expectedSourceVersionId,
          now
        );
        if (!deploymentLease) {
          await this.repository.recordTransientError(
            targetValue,
            'control_worker_deployment_lease_busy',
            now + RETRY_SECONDS,
            now
          );
          return 'deferred';
        }
        return await (targetValue.state === 'stabilizing'
          ? this.finishStabilization(targetValue, deploymentLease, smoke, map)
          : this.runSmokeSeries(targetValue, deploymentLease, smoke, map));
      }
      if (!this.providerMutationEnabled) return 'deferred';
      const deployments = await this.api.listWorkerDeployments(targetValue.workerScriptName);
      const active = activeWorkerDeployment(deployments);
      deploymentLease = await this.repository.acquireDeploymentLease(
        targetValue,
        targetValue.expectedSourceVersionId ?? active.versionId,
        now
      );
      if (!deploymentLease) {
        await this.repository.recordTransientError(
          targetValue,
          'control_worker_deployment_lease_busy',
          now + RETRY_SECONDS,
          now
        );
        return 'deferred';
      }
      if (targetValue.state === 'rollback_required') {
        return await this.rollback(targetValue, deploymentLease, deployments);
      }
      if (targetValue.state === 'pending') {
        const patched = await ensureWorkerBindingsPatched({
          target: targetValue,
          lease: deploymentLease,
          desiredBindings,
          deploymentsBefore: deployments,
          activeBefore: active,
          api: this.api,
          state: this.repository.holding(deploymentLease),
          now: this.now,
          retrySeconds: RETRY_SECONDS,
        });
        if (patched.state !== 'patched') return 'deferred';
        targetValue = patched.target;
      }
      return await this.runSmokeSeries(targetValue, deploymentLease, smoke, map);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'plugin_resource_binding_fence_lost' ||
          error.message === 'plugin_resource_binding_smoke_fence_lost')
      ) {
        // Another run advanced this target: leave its persisted state and the lease untouched.
        return 'deferred';
      }
      const failure = classify(error);
      if (failure.permanent) {
        await this.repository.markBlocked(
          targetValue,
          failure.code,
          now,
          // The success batch already released the lease, so this failure has no token to present.
          failure.code === 'plugin_resource_binding_activation_reflection_failed'
            ? undefined
            : (deploymentLease ?? undefined)
        );
        if (deploymentLease) await this.repository.releaseDeploymentLease(deploymentLease);
        return 'blocked';
      }
      await this.repository.recordTransientError(
        targetValue,
        failure.code,
        now + RETRY_SECONDS,
        now
      );
      if (
        deploymentLease &&
        error instanceof Error &&
        error.message === 'control_service_binding_invocation_budget_exhausted'
      ) {
        await this.repository.releaseDeploymentLease(deploymentLease);
      }
      return 'deferred';
    }
  }

  private smokeInput(
    targetValue: PluginResourceBindingTarget,
    map: PluginResourceMap,
    expectedVersionId: string
  ) {
    return {
      operationId: targetValue.operationId,
      tenantId: targetValue.tenantId,
      pluginId: map.pluginId,
      installationId: targetValue.pluginInstallationId,
      expectedVersionId,
      resources: map.resources,
    };
  }

  private async assertSmoke(
    targetValue: PluginResourceBindingTarget,
    smoke: RuntimeSmokeServiceBinding,
    map: PluginResourceMap,
    expectedVersionId: string
  ): Promise<void> {
    const smokePluginResourceBindings = smoke.smokePluginResourceBindings;
    if (!smokePluginResourceBindings) {
      throw new Error('plugin_resource_binding_smoke_unavailable');
    }
    if (!consumeServiceBindingInvocation(this.serviceBindingBudget)) {
      throw new Error('control_service_binding_invocation_budget_exhausted');
    }
    const result = await smokePluginResourceBindings(
      this.smokeInput(targetValue, map, expectedVersionId)
    );
    if (
      result.operationId !== targetValue.operationId ||
      result.installationId !== targetValue.pluginInstallationId ||
      result.observedVersionId !== expectedVersionId ||
      result.resourceCount !== map.resources.length
    ) {
      throw new Error('plugin_resource_binding_smoke_mismatch');
    }
  }

  private async runSmokeSeries(
    targetValue: PluginResourceBindingTarget,
    value: DeploymentLease,
    smoke: RuntimeSmokeServiceBinding,
    map: PluginResourceMap
  ): Promise<'deferred'> {
    if (!targetValue.patchResultVersionId) {
      throw new Error('plugin_resource_binding_patch_result_missing');
    }
    let attempt = targetValue.smokeAttemptCount;
    let consecutive = targetValue.consecutiveSmokeSuccesses;
    while (consecutive < 3) {
      if (!(await this.repository.leaseIsCurrent(value, this.now()))) {
        throw new Error('control_worker_deployment_lease_lost');
      }
      attempt += 1;
      try {
        await this.assertSmoke(targetValue, smoke, map, targetValue.patchResultVersionId);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'plugin_resource_binding_smoke_mismatch' ||
            error.message === 'control_service_binding_invocation_budget_exhausted')
        ) {
          throw error;
        }
        throw new Error('plugin_resource_binding_smoke_failed');
      }
      consecutive += 1;
      await this.repository.recordSmokeSuccess(
        targetValue,
        attempt,
        consecutive,
        consecutive === 3 ? this.now() + STABILIZATION_SECONDS : null,
        this.now()
      );
    }
    return 'deferred';
  }

  private async finishStabilization(
    targetValue: PluginResourceBindingTarget,
    value: DeploymentLease,
    smoke: RuntimeSmokeServiceBinding,
    map: PluginResourceMap
  ): Promise<'succeeded'> {
    if (!targetValue.patchResultVersionId || !targetValue.patchResultDeploymentId) {
      throw new Error('plugin_resource_binding_patch_result_missing');
    }
    if (!(await this.repository.leaseIsCurrent(value, this.now()))) {
      throw new Error('control_worker_deployment_lease_lost');
    }
    if (!(await this.repository.activationPrerequisitesReady(targetValue, map.resources.length))) {
      throw new Error('plugin_resource_binding_activation_prerequisite_invalid');
    }
    try {
      await this.assertSmoke(targetValue, smoke, map, targetValue.patchResultVersionId);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'plugin_resource_binding_smoke_mismatch' ||
          error.message === 'control_service_binding_invocation_budget_exhausted')
      ) {
        throw error;
      }
      throw new Error('plugin_resource_binding_stabilization_smoke_failed');
    }
    await this.repository.markSucceeded(targetValue, value, map.resources.length, this.now());
    return 'succeeded';
  }

  private async rollback(
    targetValue: PluginResourceBindingTarget,
    value: DeploymentLease,
    deployments: CloudflareWorkerDeployment[]
  ): Promise<'blocked' | 'deferred'> {
    const active = activeWorkerDeployment(deployments);
    if (
      !targetValue.patchResultVersionId ||
      !targetValue.patchResultDeploymentId ||
      active.versionId !== targetValue.patchResultVersionId ||
      active.deploymentId !== targetValue.patchResultDeploymentId
    ) {
      await this.repository.markBlocked(
        targetValue,
        'plugin_resource_binding_newer_deployment_detected',
        this.now(),
        value
      );
      return 'blocked';
    }
    if (!(await this.repository.leaseIsCurrent(value, this.now()))) return 'deferred';
    const restore = parseRestoreSettings(targetValue.previousRestoreSettingsJson);
    await this.api.patchWorkerSettings(targetValue.workerScriptName, restore);
    const reflected = await this.api.getWorkerSettings(targetValue.workerScriptName);
    if (
      verifyWorkerSettingsRestoreIntent({
        restoreSettings: restore,
        after: reflected,
        // A restore removes the planned bindings, so none of them may be expected afterwards.
        desiredBindings: [],
      }).length > 0
    ) {
      await this.repository.markBlocked(
        targetValue,
        'plugin_resource_binding_rollback_failed',
        this.now(),
        value
      );
      return 'blocked';
    }
    await this.repository.markRolledBack(targetValue, value, this.now());
    return 'blocked';
  }
}
