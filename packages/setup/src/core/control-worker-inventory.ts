import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { executeD1Command } from './cloudflare.js';
import type { AdminUiVariant } from './config.js';
import { resolveUiPackageDir } from './ui-deployment.js';
import {
  WORKER_BINDING_KINDS,
  WORKER_DATA_ROLES,
  compileDesiredWorkerInventory,
  loadWorkerCapabilityManifests,
  type DesiredWorkerInventoryRecord,
  type WorkerInventoryComponent,
} from './worker-capabilities.js';

const SAFE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_RESIDENCY_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const SAFE_SCRIPT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const SAFE_PACKAGE_NAME = /^@authrim\/(ar-[a-z0-9-]+)$/u;
const SAFE_BINDING_NAME = /^[A-Z][A-Z0-9_]*$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ALLOWED_DATA_ROLES = new Set<string>(WORKER_DATA_ROLES);
const ALLOWED_BINDING_KINDS = new Set<string>([...WORKER_BINDING_KINDS, 'secret']);

export interface ControlWorkerInventoryRegistrationPlan {
  aggregateDigest: string;
  operationId: string;
  bootstrapSql: string;
  workerSql: Array<{ workerScriptName: string; sql: string }>;
}

export interface ControlEnvironmentBootstrapInput {
  defaultResidencyPolicyId: string;
  defaultResidencyPartition?: string;
  automaticProvisioning?: boolean;
}

/**
 * Packages that deploy into another component's Worker slot. Their generated `wrangler.toml`
 * describes the slot, and their capability manifest is read from their own package.
 */
const SLOT_OF_SOURCE_PACKAGE: Readonly<Record<string, WorkerInventoryComponent>> = {
  'ar-admin-console': 'ar-admin-ui',
};

export async function compileControlWorkerInventoryFromArtifacts(input: {
  baseDir: string;
  environmentId: string;
  environmentName: string;
  components: readonly WorkerInventoryComponent[];
  artifactPaths: readonly string[];
  deploymentTarget?: string;
}): Promise<DesiredWorkerInventoryRecord[]> {
  const packageDirs: Partial<Record<WorkerInventoryComponent, string>> = {};
  const pathsByComponent = new Map(
    input.artifactPaths.map((path) => {
      const artifactName = basename(path, '.toml');
      if (artifactName !== 'wrangler') return [artifactName, path];
      const packageName = basename(dirname(path));
      const slot = SLOT_OF_SOURCE_PACKAGE[packageName];
      if (slot) packageDirs[slot] = dirname(path);
      return [slot ?? packageName, path];
    })
  );
  const manifests = await loadWorkerCapabilityManifests({
    baseDir: input.baseDir,
    components: input.components,
    packageDirs,
  });
  const generatedArtifactHashes: Record<string, string> = {};
  for (const component of input.components) {
    const path = pathsByComponent.get(component);
    if (!path) throw new Error(`worker_capability_generated_artifact_missing:${component}`);
    generatedArtifactHashes[component] = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  }
  return compileDesiredWorkerInventory({
    environmentId: input.environmentId,
    environmentName: input.environmentName,
    manifests,
    generatedArtifactHashes,
    deploymentTarget: input.deploymentTarget,
  });
}

function sqlString(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function requiredSafeIdentifier(value: string, field: string): string {
  if (!SAFE_IDENTIFIER.test(value)) throw new Error(`invalid_${field}`);
  return value;
}

function requiredResidencyPartition(value: string): string {
  if (!SAFE_RESIDENCY_PARTITION.test(value)) {
    throw new Error('invalid_default_residency_partition');
  }
  return value;
}

function requiredSafeScriptName(value: string): string {
  if (!SAFE_SCRIPT_NAME.test(value)) throw new Error('invalid_worker_script_name');
  return value;
}

function requiredDigest(value: string, field: string): string {
  if (!SHA256_HEX.test(value)) throw new Error(`invalid_${field}`);
  return value;
}

function stableInventoryDigest(records: readonly DesiredWorkerInventoryRecord[]): string {
  const payload = records
    .map((record) => ({
      environmentId: record.environmentId,
      environmentName: record.environmentName,
      workerScriptName: record.workerScriptName,
      packageName: record.packageName,
      deploymentTarget: record.deploymentTarget,
      capabilityManifestDigest: record.capabilityManifestDigest,
      sourceManifestHash: record.sourceManifestHash,
      generatedArtifactHash: record.generatedArtifactHash,
      requiredDataRoles: record.requiredDataRoles,
      bindings: record.bindings,
    }))
    .sort((left, right) => left.workerScriptName.localeCompare(right.workerScriptName));
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function validateInventory(records: readonly DesiredWorkerInventoryRecord[]): {
  environmentId: string;
  environmentName: string;
} {
  if (records.length === 0) throw new Error('worker_inventory_empty');
  const environmentId = requiredSafeIdentifier(records[0].environmentId, 'environment_id');
  const environmentName = requiredSafeIdentifier(records[0].environmentName, 'environment_name');
  const workers = new Set<string>();
  for (const record of records) {
    if (record.environmentId !== environmentId || record.environmentName !== environmentName) {
      throw new Error('worker_inventory_mixed_environment');
    }
    requiredSafeScriptName(record.workerScriptName);
    const packageMatch = SAFE_PACKAGE_NAME.exec(record.packageName);
    if (!packageMatch) throw new Error('invalid_worker_inventory_package_name');
    const component = packageMatch[1];
    const expectedScriptName = `${environmentName}-${SLOT_OF_SOURCE_PACKAGE[component] ?? component}`;
    if (record.workerScriptName !== expectedScriptName) {
      throw new Error(`worker_inventory_script_name_mismatch:${record.workerScriptName}`);
    }
    const expectedManifestPath = `packages/${component}/authrim.worker-capabilities.json`;
    if (record.sourceManifestPath !== expectedManifestPath) {
      throw new Error(`worker_inventory_source_path_mismatch:${record.workerScriptName}`);
    }
    requiredSafeIdentifier(record.deploymentTarget, 'deployment_target');
    requiredDigest(record.capabilityManifestDigest, 'capability_manifest_digest');
    requiredDigest(record.sourceManifestHash, 'source_manifest_hash');
    requiredDigest(record.generatedArtifactHash, 'generated_artifact_hash');
    if (
      record.sourceReference !==
      `authrim.worker-capabilities.json#sha256:${record.sourceManifestHash}`
    ) {
      throw new Error(`worker_inventory_source_reference_mismatch:${record.workerScriptName}`);
    }
    const roles = new Set<string>();
    for (const role of record.requiredDataRoles) {
      if (!ALLOWED_DATA_ROLES.has(role)) {
        throw new Error(`worker_inventory_invalid_data_role:${record.workerScriptName}:${role}`);
      }
      if (roles.has(role)) {
        throw new Error(`worker_inventory_duplicate_data_role:${record.workerScriptName}:${role}`);
      }
      roles.add(role);
    }
    const bindingNames = new Set<string>();
    for (const binding of record.bindings) {
      if (!SAFE_BINDING_NAME.test(binding.name)) {
        throw new Error(`worker_inventory_invalid_binding_name:${record.workerScriptName}`);
      }
      if (!ALLOWED_BINDING_KINDS.has(binding.kind)) {
        throw new Error(`worker_inventory_invalid_binding_kind:${record.workerScriptName}`);
      }
      if (bindingNames.has(binding.name)) {
        throw new Error(
          `worker_inventory_duplicate_binding:${record.workerScriptName}:${binding.name}`
        );
      }
      bindingNames.add(binding.name);
      if (binding.dataRole !== null && !roles.has(binding.dataRole)) {
        throw new Error(
          `worker_inventory_binding_role_not_declared:${record.workerScriptName}:${binding.name}`
        );
      }
      if (binding.kind === 'secret' && !binding.capability) {
        throw new Error(`worker_inventory_secret_capability_missing:${record.workerScriptName}`);
      }
    }
    if (workers.has(record.workerScriptName)) {
      throw new Error(`duplicate_worker_inventory_entry:${record.workerScriptName}`);
    }
    workers.add(record.workerScriptName);
  }
  return { environmentId, environmentName };
}

function canonicalServiceBindingKind(kind: string): string {
  if (kind === 'queue') return 'queue_producer';
  if (kind === 'send_email' || kind === 'version_metadata') return 'binding';
  return kind;
}

function buildWorkerRegistrationSql(input: {
  record: DesiredWorkerInventoryRecord;
  operationId: string;
  aggregateDigest: string;
  registeredBy: string;
  now: number;
}): string {
  const { record } = input;
  const environment = sqlString(record.environmentId);
  const script = sqlString(record.workerScriptName);
  const operation = sqlString(input.operationId);
  const manifestHash = sqlString(record.sourceManifestHash);
  const eventIdPrefix = `inventory:activate:${input.aggregateDigest.slice(0, 16)}:${record.sourceManifestHash.slice(0, 16)}:`;
  const sourceReference = sqlString(record.sourceReference);
  const desiredBindingNames = record.bindings.map((binding) => sqlString(binding.name));
  const requiresCoreDefault = record.requiredDataRoles.includes('tenant_core/default') ? 1 : 0;
  const requiresCoreUsers = record.requiredDataRoles.includes('tenant_core/users') ? 1 : 0;
  const requiresPii = record.requiredDataRoles.includes('tenant_pii') ? 1 : 0;
  const requiresLookup = record.requiredDataRoles.includes('lookup') ? 1 : 0;
  const servicePayloadJson = JSON.stringify({
    registrationMode: 'auto',
    requiredDataRoles: record.requiredDataRoles,
  });
  const initialChangePayloadJson = JSON.stringify({
    source_kind: 'core_manifest',
    package_name: record.packageName,
    binding_count: record.bindings.length,
    generated_artifact_hash: record.generatedArtifactHash,
    previous_manifest_hash: null,
    next_manifest_hash: record.sourceManifestHash,
    previous_status: null,
    next_status: 'active',
  });
  const updateChangePayloadPrefix = `{"source_kind":"core_manifest","package_name":${JSON.stringify(record.packageName)},"binding_count":${record.bindings.length},"generated_artifact_hash":${JSON.stringify(record.generatedArtifactHash)},"previous_manifest_hash":"`;
  const updateChangePayloadMiddle = `","next_manifest_hash":${JSON.stringify(record.sourceManifestHash)},"previous_status":"`;
  const updateChangePayloadSuffix = `","next_status":"active"}`;

  const bindingUpserts = record.bindings
    .map((binding) => {
      const secretCapability =
        binding.kind === 'secret' && binding.capability ? binding.capability : null;
      const persistedKind = canonicalServiceBindingKind(binding.kind);
      const desiredSpec = JSON.stringify({
        required: binding.required,
        capability: binding.capability,
        secretCapability,
        pluginDynamicCapability: null,
        ...(persistedKind === binding.kind ? {} : { manifestBindingKind: binding.kind }),
      });
      return `INSERT INTO control_service_bindings (
  environment_id, binding_scope, service_key, binding_name, service_name,
  binding_kind, desired_state, target_identifier, data_role,
  desired_spec_json, operation_id, created_at, updated_at
) VALUES (
  ${environment}, 'service', ${script}, ${sqlString(binding.name)}, ${script},
  ${sqlString(persistedKind)}, 'present',
  ${secretCapability ? sqlString(secretCapability) : 'NULL'},
  ${binding.dataRole ? sqlString(binding.dataRole) : 'NULL'},
  ${sqlString(desiredSpec)}, ${operation}, ${input.now}, ${input.now}
)
ON CONFLICT(environment_id, binding_scope, service_key, binding_name) DO UPDATE SET
  service_name = excluded.service_name,
  binding_kind = excluded.binding_kind,
  desired_state = excluded.desired_state,
  target_identifier = excluded.target_identifier,
  data_role = excluded.data_role,
  desired_spec_json = excluded.desired_spec_json,
  operation_id = excluded.operation_id,
  updated_at = excluded.updated_at;`;
    })
    .join('\n');

  const staleBindingDelete =
    desiredBindingNames.length > 0
      ? `DELETE FROM control_service_bindings
WHERE environment_id = ${environment}
  AND binding_scope = 'service'
  AND service_key = ${script}
  AND binding_name NOT IN (${desiredBindingNames.join(', ')});`
      : `DELETE FROM control_service_bindings
WHERE environment_id = ${environment}
  AND binding_scope = 'service'
  AND service_key = ${script};`;

  return `
INSERT INTO control_service_inventory (
  environment_id, record_kind, inventory_key, service_name,
  source_manifest_hash, status, review_state, operation_id, actor_id,
  payload_json, created_at, updated_at
)
SELECT
  ${environment}, 'change_event',
  ${sqlString(`${eventIdPrefix}${input.now}:${record.workerScriptName}`)},
  ${script}, ${manifestHash}, 'active', 'auto_registered', ${operation},
  ${sqlString(input.registeredBy)}, ${sqlString(initialChangePayloadJson)},
  ${input.now}, ${input.now}
WHERE NOT EXISTS (
  SELECT 1 FROM control_service_inventory existing
   WHERE existing.environment_id = ${environment}
     AND existing.record_kind = 'service'
     AND existing.inventory_key = ${script}
)
ON CONFLICT(environment_id, record_kind, inventory_key) DO NOTHING;

INSERT INTO control_service_inventory (
  environment_id, record_kind, inventory_key, service_name,
  source_manifest_hash, status, review_state, operation_id, actor_id,
  payload_json, created_at, updated_at
)
SELECT
  ${environment}, 'change_event',
  ${sqlString(eventIdPrefix)} || CAST(existing.updated_at AS TEXT) || ':' || existing.inventory_key,
  existing.inventory_key, ${manifestHash}, 'active', 'auto_registered', ${operation},
  ${sqlString(input.registeredBy)},
  ${sqlString(updateChangePayloadPrefix)} || existing.source_manifest_hash || ${sqlString(updateChangePayloadMiddle)} || existing.status || ${sqlString(updateChangePayloadSuffix)},
  ${input.now}, ${input.now}
FROM control_service_inventory existing
WHERE existing.environment_id = ${environment}
  AND existing.record_kind = 'service'
  AND existing.inventory_key = ${script}
  AND existing.source_kind = 'core_manifest'
  AND existing.package_name = ${sqlString(record.packageName)}
  AND (
    existing.status <> 'active' OR
    existing.deployment_target <> ${sqlString(record.deploymentTarget)} OR
    existing.capability_manifest_digest <> ${sqlString(record.capabilityManifestDigest)} OR
    existing.source_manifest_hash <> ${manifestHash} OR
    existing.generated_artifact_hash <> ${sqlString(record.generatedArtifactHash)}
  )
ON CONFLICT(environment_id, record_kind, inventory_key) DO NOTHING;

INSERT INTO control_service_inventory (
  environment_id, record_kind, inventory_key, service_name, package_name,
  deployment_target, capability_manifest_digest, source_manifest_path,
  source_manifest_hash, generated_artifact_hash, source_kind, source_reference,
  requires_tenant_core_default, requires_tenant_core_users,
  requires_tenant_pii, requires_lookup,
  status, review_state, operation_id, actor_id, payload_json,
  created_at, updated_at
)
SELECT
  ${environment}, 'service', ${script}, ${script}, ${sqlString(record.packageName)},
  ${sqlString(record.deploymentTarget)}, ${sqlString(record.capabilityManifestDigest)},
  ${sqlString(record.sourceManifestPath)}, ${manifestHash},
  ${sqlString(record.generatedArtifactHash)}, 'core_manifest', ${sourceReference},
  ${requiresCoreDefault}, ${requiresCoreUsers}, ${requiresPii}, ${requiresLookup},
  'active', 'auto_registered', ${operation}, ${sqlString(input.registeredBy)},
  ${sqlString(servicePayloadJson)}, ${input.now}, ${input.now}
WHERE NOT EXISTS (
  SELECT 1 FROM control_service_inventory existing
   WHERE existing.environment_id = ${environment}
     AND existing.record_kind = 'service'
     AND existing.inventory_key = ${script}
     AND existing.source_kind = 'core_manifest'
     AND existing.package_name = ${sqlString(record.packageName)}
);

UPDATE control_service_inventory
SET deployment_target = ${sqlString(record.deploymentTarget)},
    capability_manifest_digest = ${sqlString(record.capabilityManifestDigest)},
    source_manifest_path = ${sqlString(record.sourceManifestPath)},
    source_manifest_hash = ${manifestHash},
    generated_artifact_hash = ${sqlString(record.generatedArtifactHash)},
    source_reference = ${sourceReference},
    requires_tenant_core_default = ${requiresCoreDefault},
    requires_tenant_core_users = ${requiresCoreUsers},
    requires_tenant_pii = ${requiresPii},
    requires_lookup = ${requiresLookup},
    status = 'active',
    operation_id = ${operation},
    actor_id = ${sqlString(input.registeredBy)},
    payload_json = ${sqlString(servicePayloadJson)},
    updated_at = ${input.now}
WHERE environment_id = ${environment}
  AND record_kind = 'service'
  AND inventory_key = ${script}
  AND source_kind = 'core_manifest'
  AND package_name = ${sqlString(record.packageName)};

${bindingUpserts}
${staleBindingDelete}`.trim();
}

export function buildControlWorkerInventoryRegistrationPlan(input: {
  records: readonly DesiredWorkerInventoryRecord[];
  environmentBootstrap?: ControlEnvironmentBootstrapInput;
  registeredBy?: string;
  disableMissing?: boolean;
  now?: number;
}): ControlWorkerInventoryRegistrationPlan {
  const { environmentId, environmentName } = validateInventory(input.records);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now <= 0)
    throw new Error('invalid_inventory_registration_time');
  const registeredBy = input.registeredBy ?? 'setup:auto';
  requiredSafeIdentifier(registeredBy, 'registered_by');
  const aggregateDigest = stableInventoryDigest(input.records);
  const operationId = `op_inventory_${aggregateDigest.slice(0, 32)}`;
  const scripts = input.records.map((record) => sqlString(record.workerScriptName));
  const deploymentTargets = [
    ...new Set(
      input.records.map((record) =>
        requiredSafeIdentifier(record.deploymentTarget, 'deployment_target')
      )
    ),
  ].map(sqlString);
  const residencyPolicyId = requiredSafeIdentifier(
    input.environmentBootstrap?.defaultResidencyPolicyId ?? 'builtin:residency:default',
    'default_residency_policy_id'
  );
  const residencyPartition = requiredResidencyPartition(
    input.environmentBootstrap?.defaultResidencyPartition ?? 'default'
  );
  const lookupCapacityDomainId = requiredSafeIdentifier(
    `lookup:${residencyPolicyId}:${residencyPartition}`,
    'lookup_capacity_domain_id'
  );
  const automaticProvisioning = input.environmentBootstrap?.automaticProvisioning === true;
  const defaultResourcePolicyJson = JSON.stringify({
    maxConcurrentProvisioning: 2,
    maxReadySpares: 2,
    maxDbResources: 1000,
    dailyDbCreateBudget: 20,
    targetAccountCount: 100000,
    lookupRebalanceConcurrency: 4,
    lookupForecastHorizonSeconds: 7200,
    lookupTargetActiveRouteCount: 500000,
    lookupScaleOutHeadroomBps: 2000,
    lookupRegistrationEwmaAlphaBps: 2500,
    lookupScaleOutPolicyGeneration: 1,
    accountForecastHorizonSeconds: 3600,
    accountScaleOutHeadroomBps: 2000,
    accountRegistrationEwmaAlphaBps: 2500,
    accountScaleOutPolicyGeneration: 1,
    updatedAt: now,
  });
  const disableMissingSql =
    input.disableMissing === false
      ? ''
      : `INSERT INTO control_service_inventory (
  environment_id, record_kind, inventory_key, service_name,
  source_manifest_hash, status, review_state, operation_id, actor_id,
  payload_json, created_at, updated_at
)
SELECT
  environment_id, 'change_event',
  'inventory:disable:${operationId}:' || CAST(updated_at AS TEXT) || ':' || inventory_key,
  inventory_key, source_manifest_hash, 'active', 'auto_registered', ${sqlString(operationId)},
  ${sqlString(registeredBy)},
  '{"previous_manifest_hash":"' || source_manifest_hash || '","next_manifest_hash":"' || source_manifest_hash || '","previous_status":"' || status || '","next_status":"disabled"}',
  ${now}, ${now}
FROM control_service_inventory
WHERE environment_id = ${sqlString(environmentId)}
  AND record_kind = 'service'
  AND source_kind = 'core_manifest'
  AND deployment_target IN (${deploymentTargets.join(', ')})
  AND status <> 'disabled'
  AND inventory_key NOT IN (${scripts.join(', ')})
ON CONFLICT(environment_id, record_kind, inventory_key) DO NOTHING;

UPDATE control_service_inventory
SET status = 'disabled', operation_id = ${sqlString(operationId)},
    actor_id = ${sqlString(registeredBy)}, updated_at = ${now}
WHERE environment_id = ${sqlString(environmentId)}
  AND record_kind = 'service'
  AND source_kind = 'core_manifest'
  AND deployment_target IN (${deploymentTargets.join(', ')})
  AND inventory_key NOT IN (${scripts.join(', ')});`;

  const bootstrapSql = `
INSERT INTO control_environments (
  environment_id, environment_name, issuer, lifecycle_state,
  automatic_provisioning_enabled, provisioning_token_ownership,
  provisioning_capability_state, resource_policy_json, created_at, updated_at
) VALUES (
  ${sqlString(environmentId)}, ${sqlString(environmentName)},
  ${sqlString(`urn:authrim:control:${environmentId}`)}, 'creating',
  ${automaticProvisioning ? 1 : 0}, 'none',
  ${sqlString(automaticProvisioning ? 'pending' : 'disabled')},
  ${sqlString(defaultResourcePolicyJson)}, ${now}, ${now}
)
ON CONFLICT(environment_id) DO UPDATE SET
  environment_name = excluded.environment_name,
  issuer = excluded.issuer,
  automatic_provisioning_enabled = excluded.automatic_provisioning_enabled,
  provisioning_token_ownership = CASE
    WHEN excluded.automatic_provisioning_enabled = 0 THEN 'none'
    ELSE control_environments.provisioning_token_ownership
  END,
  provisioning_capability_state = CASE
    WHEN excluded.automatic_provisioning_enabled = 0 THEN 'disabled'
    WHEN control_environments.provisioning_token_ownership = 'none' THEN 'pending'
    ELSE control_environments.provisioning_capability_state
  END,
  resource_policy_json = CASE
    WHEN control_environments.resource_policy_json = '{}' THEN excluded.resource_policy_json
    ELSE control_environments.resource_policy_json
  END,
  updated_at = excluded.updated_at;

INSERT INTO control_residency_partitions (
  environment_id, residency_policy_id, residency_partition,
  jurisdiction, location_hint, status, created_at, updated_at,
  lookup_capacity_domain_id
) VALUES (
  ${sqlString(environmentId)}, ${sqlString(residencyPolicyId)},
  ${sqlString(residencyPartition)}, NULL, NULL, 'active', ${now}, ${now},
  ${sqlString(lookupCapacityDomainId)}
)
ON CONFLICT(environment_id, residency_policy_id, residency_partition) DO UPDATE SET
  lookup_capacity_domain_id = COALESCE(
    control_residency_partitions.lookup_capacity_domain_id,
    excluded.lookup_capacity_domain_id
  ),
  updated_at = CASE
    WHEN control_residency_partitions.lookup_capacity_domain_id IS NULL THEN excluded.updated_at
    ELSE control_residency_partitions.updated_at
  END;

INSERT INTO control_operations (
  operation_id, environment_id, operation_kind, idempotency_key, status,
  requested_by_type, requested_by_id, attempt_count, created_at, completed_at, updated_at
) VALUES (
  ${sqlString(operationId)}, ${sqlString(environmentId)}, 'register_worker_inventory',
  ${sqlString(`worker-inventory:${aggregateDigest}`)}, 'succeeded', 'setup',
  ${sqlString(registeredBy)}, 1, ${now}, ${now}, ${now}
)
ON CONFLICT(operation_id) DO NOTHING;

${disableMissingSql}

INSERT INTO control_audit_events (
  event_id, environment_id, operation_id, event_type, actor_type, actor_id,
  resource_kind, resource_id, outcome, redacted_payload_json, created_at
) VALUES (
  ${sqlString(`audit:${operationId}`)}, ${sqlString(environmentId)}, ${sqlString(operationId)},
  'control.worker_inventory.registered', 'setup', ${sqlString(registeredBy)},
  'worker_inventory', ${sqlString(environmentId)}, 'succeeded',
  ${sqlString(JSON.stringify({ aggregate_digest: aggregateDigest, worker_count: input.records.length }))},
  ${now}
)
ON CONFLICT(event_id) DO NOTHING;`.trim();

  return {
    aggregateDigest,
    operationId,
    bootstrapSql,
    workerSql: input.records
      .map((record) => ({
        workerScriptName: record.workerScriptName,
        sql: buildWorkerRegistrationSql({
          record,
          operationId,
          aggregateDigest,
          registeredBy,
          now,
        }),
      }))
      .sort((left, right) => left.workerScriptName.localeCompare(right.workerScriptName)),
  };
}

export async function registerControlWorkerInventory(input: {
  controlDatabaseName: string;
  records: readonly DesiredWorkerInventoryRecord[];
  environmentBootstrap?: ControlEnvironmentBootstrapInput;
  registeredBy?: string;
  disableMissing?: boolean;
  now?: number;
  dryRun?: boolean;
  execute?: typeof executeD1Command;
  onProgress?: (message: string) => void;
}): Promise<ControlWorkerInventoryRegistrationPlan> {
  const plan = buildControlWorkerInventoryRegistrationPlan(input);
  if (input.dryRun) return plan;
  const execute = input.execute ?? executeD1Command;
  await execute(input.controlDatabaseName, plan.bootstrapSql, {
    onProgress: input.onProgress,
  });
  for (const worker of plan.workerSql) {
    input.onProgress?.(`Registering desired inventory for ${worker.workerScriptName}`);
    await execute(input.controlDatabaseName, worker.sql, {
      onProgress: input.onProgress,
    });
  }
  return plan;
}

export async function registerUiWorkerInventoryFromArtifacts(input: {
  baseDir: string;
  environmentId: string;
  environmentName: string;
  controlDatabaseName: string;
  components: readonly Extract<WorkerInventoryComponent, 'ar-admin-ui' | 'ar-login-ui'>[];
  environmentBootstrap: ControlEnvironmentBootstrapInput;
  registeredBy: string;
  disableMissing?: boolean;
  /** Which package filled the Admin UI slot in this deployment. */
  adminUiVariant?: AdminUiVariant;
  onProgress?: (message: string) => void;
}): Promise<ControlWorkerInventoryRegistrationPlan> {
  const records = await compileControlWorkerInventoryFromArtifacts({
    baseDir: input.baseDir,
    environmentId: input.environmentId,
    environmentName: input.environmentName,
    components: input.components,
    artifactPaths: input.components.map((component) =>
      join(resolveUiPackageDir(input.baseDir, component, input.adminUiVariant), 'wrangler.toml')
    ),
    deploymentTarget: 'ui',
  });
  return registerControlWorkerInventory({
    controlDatabaseName: input.controlDatabaseName,
    records,
    environmentBootstrap: input.environmentBootstrap,
    registeredBy: input.registeredBy,
    disableMissing: input.disableMissing,
    onProgress: input.onProgress,
  });
}
