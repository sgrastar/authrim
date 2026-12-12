import {
  assertControlPlaneRecordIsSecretFree,
  managedPluginResourceName,
  type ControlPluginDynamicWorkerBindingView,
  type ControlPluginDynamicWorkerDesiredStatePlan,
  type ControlPluginDynamicWorkerObservedStateRequest,
  type ControlPluginDynamicWorkerResourcePreparation,
  type ControlPluginDynamicWorkerStateView,
  type ControlPluginResourceSelection,
  type ControlPluginResourceView,
} from '@authrim/ar-lib-core/control-plane';
import { derivePluginInstallationId } from '@authrim/ar-lib-core';
import { parsePluginHostInterfaceBindings } from '@authrim/ar-lib-core/services/plugin-host-interface-contract';
import type { D1PreparedStatement } from '@cloudflare/workers-types';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const RAW_DATA_BINDING =
  /^(?:DB(?:_PII|_ADMIN)?|CONTROL_DB|LOOKUP_DB|PLUGIN_RUNNER_DB|[A-Z][A-Z0-9_]*_TDB_.+)$/u;
const CLOUDFLARE_TOKEN_BINDING = /^(?:CLOUDFLARE|CF)_.+_(?:API_)?TOKEN$/u;
const SAFE_LOGICAL_RESOURCE = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_MIGRATION_STREAM = /^[a-z0-9][a-z0-9._/-]{0,199}$/u;

interface SourceRow {
  capability_manifest_digest: string;
  aggregate_json: string;
  review_state: 'auto_registered' | 'approved' | 'flagged' | 'rejected';
}

interface RawExternalBindingRow {
  service_key: string;
  binding_name: string;
  binding_kind: string;
  target_identifier: string | null;
  desired_spec_json: string;
}

interface BindingRow {
  worker_reference: string;
  binding_name: string;
  binding_kind: string;
  capability: string;
  capability_scope: string;
}

interface ExistingPluginResourceRow {
  logical_resource_id: string;
  provider_resource_id: string;
  provider_name: string;
}

interface DesiredPluginResourceRow extends ExistingPluginResourceRow {
  resource_id: string;
  operation_id: string;
  lifecycle_mode: 'managed' | 'existing';
  desired_spec_json: string;
  status: 'pending' | 'provisioning' | 'ready' | 'active' | 'failed' | 'deleting' | 'deleted';
  lifecycle_generation: number;
  migration_state: string | null;
}

interface ActiveMigrationReleaseRow {
  stream_id: string;
  release_id: string;
  manifest_digest: string;
  manifest_object_key: string;
}

interface AggregateBinding {
  name: string;
  kind: string;
  capability: string;
  scope: string;
  reason: unknown;
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function exactRecord(
  input: unknown,
  keys: readonly string[],
  code: string
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(code);
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error(code);
  }
  return value;
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function desiredRequest(input: unknown): {
  tenantId: string;
  pluginId: string;
  enabled: boolean;
  resourceSelections: ControlPluginResourceSelection[];
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('control_plugin_desired_state_invalid');
  }
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (
    (keys.join(',') !== 'enabled,pluginId,tenantId' &&
      keys.join(',') !== 'enabled,pluginId,resourceSelections,tenantId') ||
    (value.resourceSelections !== undefined && !Array.isArray(value.resourceSelections))
  ) {
    throw new Error('control_plugin_desired_state_invalid');
  }
  if (typeof value.enabled !== 'boolean') throw new Error('control_plugin_desired_state_invalid');
  const selectionIds = new Set<string>();
  const resourceSelections = (value.resourceSelections ?? []).map((entry) => {
    const selection = exactRecord(
      entry,
      ['logicalResourceId', 'mode', 'providerResourceId', 'providerName'],
      'control_plugin_resource_selection_invalid'
    );
    if (
      typeof selection.logicalResourceId !== 'string' ||
      !SAFE_LOGICAL_RESOURCE.test(selection.logicalResourceId) ||
      selection.mode !== 'existing' ||
      selectionIds.has(selection.logicalResourceId)
    ) {
      throw new Error('control_plugin_resource_selection_invalid');
    }
    selectionIds.add(selection.logicalResourceId);
    return {
      logicalResourceId: selection.logicalResourceId,
      mode: 'existing' as const,
      providerResourceId: safeId(
        selection.providerResourceId,
        'control_plugin_resource_selection_invalid'
      ),
      providerName: safeId(selection.providerName, 'control_plugin_resource_selection_invalid'),
    };
  });
  return {
    tenantId: safeId(value.tenantId, 'control_plugin_tenant_invalid'),
    pluginId: safeId(value.pluginId, 'control_plugin_id_invalid'),
    enabled: value.enabled,
    resourceSelections,
  };
}

function observedRequest(input: unknown): ControlPluginDynamicWorkerObservedStateRequest {
  const value = exactRecord(
    input,
    [
      'installationId',
      'tenantId',
      'pluginId',
      'state',
      'configVersion',
      'pinnedVersionDigest',
      'resourceSelections',
    ],
    'control_plugin_observed_state_invalid'
  );
  if (
    (value.state !== 'enabled' && value.state !== 'disabled') ||
    !Number.isSafeInteger(value.configVersion) ||
    (value.configVersion as number) < 1 ||
    (value.configVersion as number) > 2_147_483_647 ||
    (value.pinnedVersionDigest !== null &&
      (typeof value.pinnedVersionDigest !== 'string' || !SHA256.test(value.pinnedVersionDigest))) ||
    (value.state === 'enabled' && value.pinnedVersionDigest === null)
  ) {
    throw new Error('control_plugin_observed_state_invalid');
  }
  return {
    installationId: safeId(value.installationId, 'control_plugin_installation_invalid'),
    tenantId: safeId(value.tenantId, 'control_plugin_tenant_invalid'),
    pluginId: safeId(value.pluginId, 'control_plugin_id_invalid'),
    state: value.state,
    configVersion: value.configVersion as number,
    pinnedVersionDigest: value.pinnedVersionDigest,
    resourceSelections: desiredRequest({
      tenantId: value.tenantId,
      pluginId: value.pluginId,
      enabled: value.state === 'enabled',
      resourceSelections: value.resourceSelections,
    }).resourceSelections,
  };
}

function parseAggregateResources(
  policy: Record<string, unknown>,
  selections: readonly ControlPluginResourceSelection[]
): ControlPluginResourceView[] {
  if (!Array.isArray(policy.resources) || policy.resources.length > 16) {
    throw new Error('control_plugin_manifest_resource_invalid');
  }
  const byLogicalId = new Map(
    selections.map((selection) => [selection.logicalResourceId, selection])
  );
  const logicalIds = new Set<string>();
  const bindingNames = new Set<string>();
  const resources = policy.resources.map((entry) => {
    const resource = exactRecord(
      entry,
      [
        'schemaVersion',
        'logicalResourceId',
        'binding',
        'kind',
        'scope',
        'access',
        'provisioning',
        'migrationStream',
      ],
      'control_plugin_manifest_resource_invalid'
    );
    const provisioning = exactRecord(
      resource.provisioning,
      ['defaultMode', 'allowExisting'],
      'control_plugin_manifest_resource_invalid'
    );
    if (
      resource.schemaVersion !== 1 ||
      typeof resource.logicalResourceId !== 'string' ||
      !SAFE_LOGICAL_RESOURCE.test(resource.logicalResourceId) ||
      typeof resource.binding !== 'string' ||
      !SAFE_BINDING.test(resource.binding) ||
      RAW_DATA_BINDING.test(resource.binding) ||
      CLOUDFLARE_TOKEN_BINDING.test(resource.binding) ||
      !['d1', 'kv_namespace', 'r2_bucket'].includes(String(resource.kind)) ||
      resource.scope !== 'tenant' ||
      !['read_only', 'read_write'].includes(String(resource.access)) ||
      provisioning.defaultMode !== 'managed' ||
      typeof provisioning.allowExisting !== 'boolean' ||
      (resource.kind === 'd1') !==
        (typeof resource.migrationStream === 'string' &&
          SAFE_MIGRATION_STREAM.test(resource.migrationStream)) ||
      (resource.kind !== 'd1' && resource.migrationStream !== null) ||
      logicalIds.has(resource.logicalResourceId) ||
      bindingNames.has(resource.binding)
    ) {
      throw new Error('control_plugin_manifest_resource_invalid');
    }
    logicalIds.add(resource.logicalResourceId);
    bindingNames.add(resource.binding);
    const selection = byLogicalId.get(resource.logicalResourceId);
    if (selection && provisioning.allowExisting !== true) {
      throw new Error('control_plugin_existing_resource_forbidden');
    }
    byLogicalId.delete(resource.logicalResourceId);
    return {
      schemaVersion: 1 as const,
      logicalResourceId: resource.logicalResourceId,
      binding: resource.binding,
      kind: resource.kind as ControlPluginResourceView['kind'],
      scope: 'tenant' as const,
      access: resource.access as ControlPluginResourceView['access'],
      lifecycleMode: selection ? ('existing' as const) : ('managed' as const),
      allowExisting: provisioning.allowExisting,
      migrationStream: resource.migrationStream as string | null,
      providerResourceId: selection?.providerResourceId ?? null,
      providerName: selection?.providerName ?? null,
    };
  });
  if (byLogicalId.size > 0) throw new Error('control_plugin_resource_selection_unknown');
  return resources.sort((left, right) =>
    left.logicalResourceId.localeCompare(right.logicalResourceId)
  );
}

function parseAggregateBindings(input: {
  aggregateJson: string;
  pluginId: string;
  resourceSelections: readonly ControlPluginResourceSelection[];
}): {
  bindings: ControlPluginDynamicWorkerBindingView[];
  resources: ControlPluginResourceView[];
} {
  let aggregate: unknown;
  try {
    aggregate = JSON.parse(input.aggregateJson);
  } catch {
    throw new Error('control_plugin_manifest_invalid');
  }
  if (!aggregate || typeof aggregate !== 'object' || Array.isArray(aggregate)) {
    throw new Error('control_plugin_manifest_invalid');
  }
  const value = aggregate as Record<string, unknown>;
  const policy = value.pluginPolicy;
  const workersValue = value.workers;
  if (
    value.sourceKind !== 'plugin_manifest' ||
    value.sourceId !== input.pluginId ||
    !policy ||
    typeof policy !== 'object' ||
    Array.isArray(policy) ||
    (policy as Record<string, unknown>).backend !== 'dynamic_worker' ||
    (policy as Record<string, unknown>).resourceScope !== 'tenant' ||
    !Array.isArray(workersValue) ||
    workersValue.length !== 1
  ) {
    throw new Error('control_plugin_manifest_invalid');
  }
  const workers: unknown[] = workersValue;
  const worker = workers[0];
  if (!worker || typeof worker !== 'object' || Array.isArray(worker)) {
    throw new Error('control_plugin_manifest_invalid');
  }
  const workerRecord = worker as Record<string, unknown>;
  if (
    workerRecord.workerReference !== `plugin:${input.pluginId}` ||
    workerRecord.scriptName !== null ||
    !Array.isArray(workerRecord.bindings) ||
    workerRecord.bindings.length > 64
  ) {
    throw new Error('control_plugin_manifest_invalid');
  }
  const names = new Set<string>();
  const bindings = (workerRecord.bindings as AggregateBinding[])
    .map((binding) => {
      if (
        !binding ||
        typeof binding !== 'object' ||
        !SAFE_BINDING.test(binding.name) ||
        binding.kind !== 'plugin_interface' ||
        binding.scope !== 'tenant' ||
        binding.reason !== null ||
        RAW_DATA_BINDING.test(binding.name) ||
        CLOUDFLARE_TOKEN_BINDING.test(binding.name) ||
        names.has(binding.name)
      ) {
        throw new Error('control_plugin_manifest_binding_invalid');
      }
      names.add(binding.name);
      return { name: binding.name, interface: binding.capability, scope: 'tenant' as const };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const parsed = parsePluginHostInterfaceBindings(
    bindings,
    'control_plugin_manifest_binding_invalid'
  );
  const policyRecord = policy as Record<string, unknown>;
  const policyBindings = parsePluginHostInterfaceBindings(
    policyRecord.hostInterfaces,
    'control_plugin_manifest_binding_invalid'
  );
  if (JSON.stringify(parsed) !== JSON.stringify(policyBindings)) {
    throw new Error('control_plugin_manifest_binding_mismatch');
  }
  if (
    parsed.some((binding) => binding.interface === 'authrim.account_metadata.v1') &&
    (!Array.isArray(policyRecord.capabilities) ||
      !policyRecord.capabilities.some(
        (capability) =>
          capability &&
          typeof capability === 'object' &&
          Array.isArray((capability as Record<string, unknown>).mutationScopes) &&
          ((capability as Record<string, unknown>).mutationScopes as unknown[]).includes(
            'account.metadata.write'
          )
      ))
  ) {
    throw new Error('control_plugin_manifest_binding_invalid');
  }
  return {
    bindings: parsed,
    resources: parseAggregateResources(policyRecord, input.resourceSelections),
  };
}

function parseExternalBindingRows(
  rows: readonly RawExternalBindingRow[],
  pluginId: string
): BindingRow[] {
  const sourceKeyPrefix = `plugin_manifest:${pluginId}:`;
  return rows.map((row) => {
    let spec: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.desired_spec_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        spec = parsed as Record<string, unknown>;
      } else {
        throw new Error('control_plugin_manifest_binding_invalid');
      }
    } catch {
      throw new Error('control_plugin_manifest_binding_invalid');
    }
    const derivedWorkerRef = row.service_key.startsWith(sourceKeyPrefix)
      ? row.service_key.slice(sourceKeyPrefix.length)
      : '';
    const workerReference =
      typeof spec.workerReference === 'string' ? spec.workerReference : derivedWorkerRef;
    const capability =
      typeof spec.capability === 'string'
        ? spec.capability
        : typeof row.target_identifier === 'string'
          ? row.target_identifier
          : '';
    const capabilityScope =
      typeof spec.scope === 'string'
        ? spec.scope
        : typeof spec.capabilityScope === 'string'
          ? spec.capabilityScope
          : '';
    return {
      worker_reference: workerReference,
      binding_name: row.binding_name,
      binding_kind: row.binding_kind,
      capability,
      capability_scope: capabilityScope,
    };
  });
}

function validateRegisteredBindings(
  rows: readonly BindingRow[],
  pluginId: string,
  aggregateBindings: readonly ControlPluginDynamicWorkerBindingView[]
): ControlPluginDynamicWorkerBindingView[] {
  const bindings = rows
    .map((row) => {
      if (
        row.worker_reference !== `plugin:${pluginId}` ||
        row.binding_kind !== 'plugin_interface' ||
        row.capability_scope !== 'tenant' ||
        !SAFE_BINDING.test(row.binding_name) ||
        RAW_DATA_BINDING.test(row.binding_name) ||
        CLOUDFLARE_TOKEN_BINDING.test(row.binding_name)
      ) {
        throw new Error('control_plugin_manifest_binding_invalid');
      }
      return { name: row.binding_name, interface: row.capability, scope: 'tenant' as const };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const parsed = parsePluginHostInterfaceBindings(
    bindings,
    'control_plugin_manifest_binding_invalid'
  );
  if (JSON.stringify(parsed) !== JSON.stringify(aggregateBindings)) {
    throw new Error('control_plugin_manifest_binding_mismatch');
  }
  return parsed;
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function desiredResourceRecord(
  plan: ControlPluginDynamicWorkerDesiredStatePlan,
  resource: ControlPluginResourceView,
  lifecycleGeneration: number
) {
  const ownershipFingerprint = await sha256(
    JSON.stringify([
      'authrim-plugin-resource-ownership-v1',
      plan.environmentId,
      plan.installationId,
      plan.tenantId,
      resource.logicalResourceId,
      resource.kind,
    ])
  );
  const pluginResourceId = `plugin-resource-v1-${await sha256(
    JSON.stringify([
      plan.environmentId,
      plan.installationId,
      plan.tenantId,
      resource.logicalResourceId,
      lifecycleGeneration,
    ])
  )}`;
  const deterministicName =
    resource.lifecycleMode === 'managed'
      ? managedPluginResourceName(plan.environmentId, ownershipFingerprint, resource.kind)
      : safeId(resource.providerName, 'control_plugin_resource_selection_invalid');
  const injectionPolicy = JSON.stringify({
    schemaVersion: 1,
    binding: resource.binding,
    access: resource.access,
    wrapperRequired: true,
  });
  const desiredSpec = JSON.stringify({
    ...resource,
    pluginId: plan.pluginId,
    capabilityManifestDigest: plan.capabilityManifestDigest,
    ownership: resource.lifecycleMode === 'managed' ? 'authrim_managed' : 'external_reference',
    ownershipFingerprint,
    deleteProviderResource: resource.lifecycleMode === 'managed',
    lifecycleGeneration,
  });
  return {
    pluginResourceId,
    deterministicName,
    injectionPolicy,
    desiredSpec,
    ownershipFingerprint,
  };
}

function parseCleanupGeneration(payloadJson: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson) as unknown;
  } catch {
    return 0;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
  const record = parsed as { cleanupGeneration?: unknown; lifecycleGeneration?: unknown };
  const generation = Number(record.cleanupGeneration ?? record.lifecycleGeneration ?? 0);
  return Number.isSafeInteger(generation) && generation > 0 ? generation : 0;
}

export class PluginDynamicWorkerDesiredStateService {
  constructor(
    private readonly database: D1Database,
    private readonly now: () => number = () => Math.floor(Date.now() / 1_000)
  ) {}

  private async findActiveCleanupOperationId(
    environmentId: string,
    installationId: string
  ): Promise<string | null> {
    const cleanups = await this.database
      .prepare(
        `SELECT operation_id, status, payload_json
           FROM control_operation_targets
          WHERE environment_id = ?
            AND target_kind = 'plugin_cleanup'
            AND target_key = 'plugin_cleanup'
            AND subject_id = ?
            AND status NOT IN ('completed', 'succeeded')`
      )
      .bind(environmentId, installationId)
      .all<{ operation_id: string; status: string; payload_json: string }>();
    if (cleanups.results.length === 0) return null;
    const sorted = [...cleanups.results].sort(
      (left, right) =>
        parseCleanupGeneration(right.payload_json) - parseCleanupGeneration(left.payload_json)
    );
    return sorted[0]?.operation_id ?? null;
  }

  private async nextLifecycleGeneration(
    environmentId: string,
    installationId: string
  ): Promise<number> {
    const cleanups = await this.database
      .prepare(
        `SELECT payload_json
           FROM control_operation_targets
          WHERE environment_id = ?
            AND target_kind = 'plugin_cleanup'
            AND target_key = 'plugin_cleanup'
            AND subject_id = ?`
      )
      .bind(environmentId, installationId)
      .all<{ payload_json: string }>();
    let maxGeneration = 0;
    for (const row of cleanups.results) {
      const generation = parseCleanupGeneration(row.payload_json);
      if (generation > maxGeneration) maxGeneration = generation;
    }
    return maxGeneration + 1;
  }

  async plan(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginDynamicWorkerDesiredStatePlan> {
    const environmentId = safeId(expectedEnvironmentId, 'control_plugin_environment_invalid');
    const request = desiredRequest(input);
    const sourceKey = `plugin_manifest:${request.pluginId}`;
    const source = await this.database
      .prepare(
        `SELECT capability_manifest_digest, payload_json AS aggregate_json, review_state
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'external_source'
            AND source_kind = 'plugin_manifest'
            AND (source_reference = ? OR inventory_key = ?)
            AND (status = 'active' OR ? = 0)`
      )
      .bind(environmentId, request.pluginId, sourceKey, request.enabled ? 1 : 0)
      .first<SourceRow>();
    if (
      !source ||
      (request.enabled && (source.review_state === 'flagged' || source.review_state === 'rejected'))
    ) {
      throw new Error('control_plugin_manifest_unavailable');
    }
    if (!SHA256.test(source.capability_manifest_digest)) {
      throw new Error('control_plugin_manifest_invalid');
    }
    const installationId = await derivePluginInstallationId({
      environmentId,
      tenantId: request.tenantId,
      pluginId: request.pluginId,
      purpose: 'dynamic-plugin',
    });
    let resourceSelections = request.resourceSelections;
    if (resourceSelections.length === 0) {
      const existing = await this.database
        .prepare(
          `SELECT logical_id AS logical_resource_id, provider_resource_id, provider_name
             FROM control_resources
            WHERE environment_id = ?
              AND resource_class = 'plugin'
              AND plugin_installation_id = ?
              AND tenant_id = ?
              AND lifecycle_mode = 'existing'
              AND provisioning_state <> 'deleted'
            ORDER BY logical_id`
        )
        .bind(environmentId, installationId, request.tenantId)
        .all<ExistingPluginResourceRow>();
      resourceSelections = existing.results.map((row) => ({
        logicalResourceId: safeId(row.logical_resource_id, 'control_plugin_resource_state_invalid'),
        mode: 'existing' as const,
        providerResourceId: safeId(
          row.provider_resource_id,
          'control_plugin_resource_state_invalid'
        ),
        providerName: safeId(row.provider_name, 'control_plugin_resource_state_invalid'),
      }));
    }
    const aggregate = parseAggregateBindings({
      aggregateJson: source.aggregate_json,
      pluginId: request.pluginId,
      resourceSelections,
    });
    const registeredRaw = await this.database
      .prepare(
        `SELECT service_key, binding_name, binding_kind, target_identifier, desired_spec_json
           FROM control_service_bindings
          WHERE environment_id = ?
            AND binding_scope = 'external_capability'
            AND service_key LIKE ? ESCAPE '\\'
          ORDER BY binding_name ASC`
      )
      .bind(environmentId, `${escapeLike(sourceKey)}:%`)
      .all<RawExternalBindingRow>();
    const bindings = validateRegisteredBindings(
      parseExternalBindingRows(registeredRaw.results, request.pluginId),
      request.pluginId,
      aggregate.bindings
    );
    const result: ControlPluginDynamicWorkerDesiredStatePlan = {
      environmentId,
      tenantId: request.tenantId,
      pluginId: request.pluginId,
      installationId,
      capabilityManifestDigest: source.capability_manifest_digest,
      enabled: request.enabled,
      bindings,
      resources: aggregate.resources,
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }

  async prepare(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginDynamicWorkerResourcePreparation> {
    const plan = await this.plan(expectedEnvironmentId, input);
    if (!plan.enabled) throw new Error('control_plugin_resource_prepare_disabled');
    if (plan.resources.length === 0) {
      return { ...plan, operationId: null, readiness: 'not_required' };
    }

    const now = this.now();
    const activeCleanupOperationId = await this.findActiveCleanupOperationId(
      plan.environmentId,
      plan.installationId
    );
    if (activeCleanupOperationId) {
      return { ...plan, operationId: activeCleanupOperationId, readiness: 'blocked' };
    }
    const existing = await this.database
      .prepare(
        `SELECT resource_id,
                origin_operation_id AS operation_id,
                logical_id AS logical_resource_id,
                lifecycle_mode,
                provider_resource_id,
                provider_name,
                desired_spec_json,
                provisioning_state AS status,
                lifecycle_generation,
                migration_state
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND plugin_installation_id = ?
            AND tenant_id = ?
            AND provisioning_state <> 'deleted'
          ORDER BY logical_id`
      )
      .bind(plan.environmentId, plan.installationId, plan.tenantId)
      .all<DesiredPluginResourceRow>();
    const existingGenerations = new Set(
      existing.results.map((row) => Number(row.lifecycle_generation))
    );
    if (existingGenerations.size > 1) {
      throw new Error('control_plugin_resource_generation_mismatch');
    }
    const existingGeneration = existingGenerations.values().next().value;
    const lifecycleGeneration =
      existingGenerations.size === 1 && existingGeneration !== undefined
        ? existingGeneration
        : await this.nextLifecycleGeneration(plan.environmentId, plan.installationId);
    if (!Number.isSafeInteger(lifecycleGeneration) || lifecycleGeneration < 1) {
      throw new Error('control_plugin_resource_generation_invalid');
    }
    const existingById = new Map(existing.results.map((row) => [row.logical_resource_id, row]));
    const records = [];
    for (const resource of plan.resources) {
      const record = await desiredResourceRecord(plan, resource, lifecycleGeneration);
      const current = existingById.get(resource.logicalResourceId);
      if (
        current &&
        (current.lifecycle_mode !== resource.lifecycleMode ||
          current.desired_spec_json !== record.desiredSpec ||
          (resource.lifecycleMode === 'existing' &&
            (current.provider_resource_id !== resource.providerResourceId ||
              current.provider_name !== resource.providerName)))
      ) {
        throw new Error('control_plugin_resource_immutable');
      }
      existingById.delete(resource.logicalResourceId);
      records.push({ resource, record });
    }
    if (existingById.size > 0) throw new Error('control_plugin_resource_set_immutable');

    if (existing.results.length > 0) {
      if (existing.results.length !== plan.resources.length) {
        throw new Error('control_plugin_resource_set_immutable');
      }
      const operationIds = new Set(existing.results.map((row) => row.operation_id));
      if (operationIds.size !== 1) throw new Error('control_plugin_resource_operation_mismatch');
      const readiness = existing.results.every((row) => row.status === 'active')
        ? 'ready'
        : existing.results.some((row) => row.status === 'failed')
          ? 'blocked'
          : 'pending';
      const operationId = operationIds.values().next().value;
      if (!operationId) throw new Error('control_plugin_resource_operation_mismatch');
      const result: ControlPluginDynamicWorkerResourcePreparation = {
        ...plan,
        operationId,
        readiness,
      };
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    }

    const releases = new Map<string, ActiveMigrationReleaseRow>();
    for (const streamId of new Set(
      plan.resources.flatMap((resource) =>
        resource.kind === 'd1' && resource.migrationStream ? [resource.migrationStream] : []
      )
    )) {
      const release = await this.database
        .prepare(
          `SELECT stream_id, release_id, manifest_digest, manifest_object_key
             FROM control_migration_release_catalog
            WHERE environment_id = ? AND stream_id = ? AND state = 'active'`
        )
        .bind(plan.environmentId, streamId)
        .first<ActiveMigrationReleaseRow>();
      if (!release) throw new Error('control_plugin_migration_release_unavailable');
      releases.set(streamId, release);
    }
    const sortedReleases = [...releases.values()].sort((left, right) =>
      left.stream_id.localeCompare(right.stream_id)
    );
    const canonical = JSON.stringify([
      'authrim-control-plugin-resource-prepare-v1',
      plan.environmentId,
      plan.installationId,
      plan.capabilityManifestDigest,
      lifecycleGeneration,
      plan.resources,
      sortedReleases,
    ]);
    const digest = await sha256(canonical);
    const operationId = `op_plugin_resources_${digest.slice(0, 32)}`;
    const idempotencyKey = `plugin-resources:${digest}`;
    const releasePinsJson =
      sortedReleases.length === 0
        ? null
        : JSON.stringify(
            sortedReleases.map((release) => ({
              streamId: release.stream_id,
              releaseId: release.release_id,
              manifestDigest: release.manifest_digest,
              pinnedAt: now,
            }))
          );

    const statements: D1PreparedStatement[] = [
      this.database
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, release_pins_json,
             created_at, updated_at
           ) VALUES (?, ?, 'provision_plugin_resources', ?, 'queued',
             'admin', 'ar-management', 0, ?, ?, ?)
           ON CONFLICT(operation_id) DO NOTHING`
        )
        .bind(operationId, plan.environmentId, idempotencyKey, releasePinsJson, now, now),
    ];
    for (const [index, { resource, record }] of records.entries()) {
      const stepPrefix = `plugin_resource_${record.ownershipFingerprint.slice(0, 20)}`;
      const release =
        resource.kind === 'd1' && resource.migrationStream
          ? releases.get(resource.migrationStream)
          : undefined;
      if (resource.kind === 'd1' && resource.migrationStream && !release) {
        throw new Error('control_plugin_migration_release_unavailable');
      }
      statements.push(
        this.database
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, created_at, updated_at
             ) VALUES (?, 'step', ?, ?, ?, 'queued', 0, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(operationId, `${stepPrefix}_provider`, plan.environmentId, index * 30, now, now),
        this.database
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, created_at, updated_at
             ) VALUES (?, 'step', ?, ?, ?, ?, 0, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            operationId,
            `${stepPrefix}_migration`,
            plan.environmentId,
            index * 30 + 10,
            resource.kind === 'd1' ? 'queued' : 'skipped',
            now,
            now
          ),
        this.database
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, created_at, updated_at
             ) VALUES (?, 'step', ?, ?, ?, 'queued', 0, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            operationId,
            `${stepPrefix}_binding`,
            plan.environmentId,
            index * 30 + 20,
            now,
            now
          ),
        this.database
          .prepare(
            `INSERT INTO control_resources (
               resource_id, environment_id, resource_class, resource_kind, resource_scope,
               logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
               ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
               provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
               provider_create_state, provider_resource_id, provider_name,
               migration_stream_id, migration_release_id, migration_manifest_digest,
               migration_operation_id, migration_state, created_at, updated_at
             ) VALUES (
               ?, ?, 'plugin', ?, 'tenant',
               ?, ?, ?, ?, ?,
               ?, ?, ?, 'present',
               'pending', ?, ?, ?,
               'not_started', ?, ?,
               ?, ?, ?,
               ?, ?, ?, ?
             )
             ON CONFLICT(resource_id) DO NOTHING`
          )
          .bind(
            record.pluginResourceId,
            plan.environmentId,
            resource.kind,
            resource.logicalResourceId,
            plan.tenantId,
            plan.installationId,
            resource.binding,
            record.deterministicName,
            record.ownershipFingerprint,
            resource.lifecycleMode,
            lifecycleGeneration,
            operationId,
            record.desiredSpec,
            record.injectionPolicy,
            resource.providerResourceId,
            resource.providerName,
            release?.stream_id ?? null,
            release?.release_id ?? null,
            release?.manifest_digest ?? null,
            release ? operationId : null,
            release ? 'requested' : null,
            now,
            now
          )
      );
    }
    const auditPayload = JSON.stringify({
      resourceCount: plan.resources.length,
      managedResourceCount: plan.resources.filter(
        (resource) => resource.lifecycleMode === 'managed'
      ).length,
      existingResourceCount: plan.resources.filter(
        (resource) => resource.lifecycleMode === 'existing'
      ).length,
    });
    statements.push(
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'plugin.dynamic_worker.resources.requested', 'worker',
               'ar-management', 'plugin_installation', ?, 'attempted', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations
                WHERE operation_id = ? AND environment_id = ? AND idempotency_key = ?
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_resources_${digest.slice(0, 32)}`,
          plan.environmentId,
          operationId,
          plan.installationId,
          auditPayload,
          now,
          operationId,
          plan.environmentId,
          idempotencyKey
        )
    );
    await this.database.batch(statements);
    const reflected = await this.database
      .prepare(
        `SELECT provisioning_state AS status
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?
          ORDER BY logical_id`
      )
      .bind(plan.environmentId, operationId)
      .all<{ status: DesiredPluginResourceRow['status'] }>();
    if (reflected.results.length !== plan.resources.length) {
      throw new Error('control_plugin_resource_prepare_reflection_failed');
    }
    const readiness = reflected.results.every((row) => row.status === 'active')
      ? 'ready'
      : reflected.results.some((row) => row.status === 'failed')
        ? 'blocked'
        : 'pending';
    const result: ControlPluginDynamicWorkerResourcePreparation = {
      ...plan,
      operationId,
      readiness,
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }

  async getPreparation(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginDynamicWorkerResourcePreparation | null> {
    const plan = await this.plan(expectedEnvironmentId, input);
    if (!plan.enabled || plan.resources.length === 0) return null;
    const activeCleanupOperationId = await this.findActiveCleanupOperationId(
      plan.environmentId,
      plan.installationId
    );
    if (activeCleanupOperationId) {
      return { ...plan, operationId: activeCleanupOperationId, readiness: 'blocked' };
    }
    const rows = await this.database
      .prepare(
        `SELECT resource_id,
                origin_operation_id AS operation_id,
                logical_id AS logical_resource_id,
                lifecycle_mode,
                provider_resource_id,
                provider_name,
                desired_spec_json,
                provisioning_state AS status,
                lifecycle_generation,
                migration_state
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND plugin_installation_id = ?
            AND tenant_id = ?
            AND provisioning_state <> 'deleted'
          ORDER BY logical_id`
      )
      .bind(plan.environmentId, plan.installationId, plan.tenantId)
      .all<DesiredPluginResourceRow>();
    if (rows.results.length === 0) return null;
    if (rows.results.length !== plan.resources.length) {
      throw new Error('control_plugin_resource_set_immutable');
    }
    const byId = new Map(rows.results.map((row) => [row.logical_resource_id, row]));
    for (const resource of plan.resources) {
      const row = byId.get(resource.logicalResourceId);
      const expected = await desiredResourceRecord(
        plan,
        resource,
        Number(row?.lifecycle_generation ?? 0)
      );
      if (
        !row ||
        row.lifecycle_mode !== resource.lifecycleMode ||
        row.desired_spec_json !== expected.desiredSpec ||
        (resource.lifecycleMode === 'existing' &&
          (row.provider_resource_id !== resource.providerResourceId ||
            row.provider_name !== resource.providerName))
      ) {
        throw new Error('control_plugin_resource_immutable');
      }
      byId.delete(resource.logicalResourceId);
    }
    if (byId.size > 0) throw new Error('control_plugin_resource_set_immutable');
    const operationIds = new Set(rows.results.map((row) => row.operation_id));
    if (operationIds.size !== 1) throw new Error('control_plugin_resource_operation_mismatch');
    const readiness = rows.results.every((row) => row.status === 'active')
      ? 'ready'
      : rows.results.some((row) => row.status === 'failed')
        ? 'blocked'
        : 'pending';
    const operationId = operationIds.values().next().value;
    if (!operationId) throw new Error('control_plugin_resource_operation_mismatch');
    const result: ControlPluginDynamicWorkerResourcePreparation = {
      ...plan,
      operationId,
      readiness,
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }

  async sync(
    expectedEnvironmentId: string,
    input: unknown
  ): Promise<ControlPluginDynamicWorkerStateView> {
    const observed = observedRequest(input);
    const plan = await this.plan(expectedEnvironmentId, {
      tenantId: observed.tenantId,
      pluginId: observed.pluginId,
      enabled: observed.state === 'enabled',
      resourceSelections: observed.resourceSelections,
    });
    if (observed.installationId !== plan.installationId) {
      throw new Error('control_plugin_installation_mismatch');
    }
    if (observed.state === 'enabled' && plan.resources.length > 0) {
      const rows = await this.database
        .prepare(
          `SELECT resource_id,
                  origin_operation_id AS operation_id,
                  logical_id AS logical_resource_id,
                  lifecycle_mode,
                  provider_resource_id,
                  provider_name,
                  desired_spec_json,
                  provisioning_state AS status,
                  lifecycle_generation,
                  migration_state
             FROM control_resources
            WHERE environment_id = ?
              AND resource_class = 'plugin'
              AND plugin_installation_id = ?
              AND tenant_id = ?
              AND provisioning_state <> 'deleted'
            ORDER BY logical_id`
        )
        .bind(plan.environmentId, plan.installationId, plan.tenantId)
        .all<DesiredPluginResourceRow>();
      const byId = new Map(rows.results.map((row) => [row.logical_resource_id, row]));
      for (const resource of plan.resources) {
        const row = byId.get(resource.logicalResourceId);
        const expected = await desiredResourceRecord(
          plan,
          resource,
          Number(row?.lifecycle_generation ?? 0)
        );
        if (
          !row ||
          row.resource_id !== expected.pluginResourceId ||
          row.status !== 'active' ||
          row.lifecycle_mode !== resource.lifecycleMode ||
          row.desired_spec_json !== expected.desiredSpec ||
          !row.provider_resource_id ||
          !row.provider_name
        ) {
          throw new Error('control_plugin_resources_not_ready');
        }
        if (resource.kind === 'd1' && row.migration_state !== 'ready') {
          throw new Error('control_plugin_resources_not_ready');
        }
        byId.delete(resource.logicalResourceId);
      }
      if (byId.size > 0) throw new Error('control_plugin_resource_set_immutable');
    }
    const canonical = JSON.stringify([
      'authrim-control-plugin-dynamic-worker-sync-v1',
      plan.environmentId,
      observed.installationId,
      observed.state,
      observed.configVersion,
      observed.pinnedVersionDigest,
      plan.capabilityManifestDigest,
      plan.bindings,
      plan.resources,
    ]);
    const digest = await sha256(canonical);
    const operationId = `op_plugin_sync_${digest.slice(0, 32)}`;
    const idempotencyKey = `plugin-sync:${digest}`;
    const now = this.now();
    const bindingStatus = observed.state === 'enabled' ? 'active' : 'deleted';
    const desiredBindingState = observed.state === 'enabled' ? 'active' : 'disabled';
    const desiredSpec = JSON.stringify({
      schemaVersion: 1,
      kind: 'plugin_compute',
      pluginId: plan.pluginId,
      enabled: observed.state === 'enabled',
      capabilityManifestDigest: plan.capabilityManifestDigest,
      bindings: plan.bindings,
    });
    const observedSpec = JSON.stringify({
      schemaVersion: 1,
      runnerState: observed.state,
      configVersion: observed.configVersion,
      pinnedVersionDigest: observed.pinnedVersionDigest,
    });
    const auditPayload = JSON.stringify({
      state: observed.state,
      configVersion: observed.configVersion,
      capabilityManifestDigest: plan.capabilityManifestDigest,
      bindingCount: plan.bindings.length,
      resourceCount: plan.resources.length,
      existingResourceCount: plan.resources.filter(
        (resource) => resource.lifecycleMode === 'existing'
      ).length,
    });
    const statements: D1PreparedStatement[] = [
      this.database
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count,
             created_at, started_at, completed_at, updated_at
           ) VALUES (?, ?, 'sync_plugin_dynamic_worker_bindings', ?, 'succeeded',
             'admin', 'ar-management', 1, ?, ?, ?, ?)
           ON CONFLICT(operation_id) DO NOTHING`
        )
        .bind(operationId, plan.environmentId, idempotencyKey, now, now, now, now),
      this.database
        .prepare(
          `INSERT INTO control_service_bindings (
             environment_id, binding_scope, service_key, binding_name,
             binding_kind, desired_state, tenant_id, desired_spec_json,
             observed_spec_json, operation_id, generation, created_at, updated_at
           )
           SELECT ?, 'plugin_dynamic', ?, 'DYNAMIC_WORKER',
                  'plugin_compute', ?, ?, ?,
                  ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations
                WHERE operation_id = ? AND environment_id = ? AND idempotency_key = ?
             )
           ON CONFLICT(environment_id, binding_scope, service_key, binding_name)
           DO UPDATE SET
             desired_state = excluded.desired_state,
             tenant_id = excluded.tenant_id,
             desired_spec_json = excluded.desired_spec_json,
             observed_spec_json = excluded.observed_spec_json,
             operation_id = excluded.operation_id,
             generation = excluded.generation,
             updated_at = excluded.updated_at`
        )
        .bind(
          plan.environmentId,
          plan.installationId,
          desiredBindingState,
          plan.tenantId,
          desiredSpec,
          observedSpec,
          operationId,
          observed.configVersion,
          now,
          now,
          operationId,
          plan.environmentId,
          idempotencyKey
        ),
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'plugin.dynamic_worker.bindings.synced', 'worker', 'ar-management',
               'plugin_installation', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations
                WHERE operation_id = ? AND environment_id = ? AND idempotency_key = ?
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_sync_${digest.slice(0, 32)}`,
          plan.environmentId,
          operationId,
          plan.installationId,
          auditPayload,
          now,
          operationId,
          plan.environmentId,
          idempotencyKey
        ),
    ];
    await this.database.batch(statements);
    const reflected = await this.database
      .prepare(
        `SELECT operation_id FROM control_operations
          WHERE operation_id = ? AND environment_id = ? AND idempotency_key = ?
            AND operation_kind = 'sync_plugin_dynamic_worker_bindings' AND status = 'succeeded'`
      )
      .bind(operationId, plan.environmentId, idempotencyKey)
      .first<{ operation_id: string }>();
    if (!reflected) throw new Error('control_plugin_sync_idempotency_conflict');
    const result: ControlPluginDynamicWorkerStateView = {
      ...plan,
      operationId,
      state: observed.state,
      configVersion: observed.configVersion,
      pinnedVersionDigest: observed.pinnedVersionDigest,
      bindingStatus,
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }
}
