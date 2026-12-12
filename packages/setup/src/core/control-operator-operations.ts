import {
  assertControlPlaneRecordIsSecretFree,
  managedPluginResourceName,
  pluginResourceHostBindingRef,
  type PluginProvisionedResourceKind,
} from '@authrim/ar-lib-core/control-plane';
import { queryD1Rows } from './cloudflare.js';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const SAFE_DATABASE_NAME = /^[a-z0-9][a-z0-9-]{0,127}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]*_TDB_[A-Z0-9_]{1,123}$/u;
const DATA_ROLES = new Set(['tenant_core/default', 'tenant_core/users', 'tenant_pii', 'lookup']);

interface PendingOperatorOperationRow extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
  operation_kind: string;
  status: string;
  last_error_code: string | null;
  requested_by_type: string;
  attempt_count: number;
  retry_budget_started_at: number | null;
  created_at: number;
  updated_at: number;
  current_step: string | null;
  allocation_scope: 'shared_pool' | 'tenant_exclusive';
  owner_tenant_id: string | null;
  data_role: string;
  residency_policy_id: string | null;
  residency_partition: string;
  deterministic_name: string;
  desired_resource_id: string;
  ownership_fingerprint: string;
  provider_create_state: 'not_started' | 'issued' | 'identified';
  provider_resource_id_checkpoint: string | null;
  provider_identity_checkpointed_at: number | null;
  desired_spec_json?: string | null;
  shard_id: string;
  binding_ref: string;
  jurisdiction: 'eu' | 'fedramp' | null;
  location_hint: 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc' | null;
  read_replication_mode: 'enabled' | 'disabled' | 'auto';
  provider_database_id: string | null;
  migration_stream_id: 'core-d1' | 'pii-d1' | 'lookup-d1' | null;
  release_id: string | null;
  manifest_digest: string | null;
  manifest_object_key: string | null;
  migration_generation: number | null;
}

export interface PendingControlOperatorMigration {
  databaseId: string;
  streamId: 'core-d1' | 'pii-d1' | 'lookup-d1';
  releaseId: string;
  manifestDigest: string;
  manifestObjectKey: string;
  generation: number;
}

export interface PendingControlOperatorOperation {
  operationId: string;
  environmentId: string;
  operationKind: 'provision_shard';
  status: 'blocked' | 'waiting_retry' | 'running';
  lastErrorCode:
    | 'operator_action_required'
    | 'control_worker_settings_request_rejected'
    | 'control_worker_binding_reconciliation_failed'
    | 'control_worker_smoke_failed'
    | 'control_worker_deployment_lease_busy'
    | null;
  requestedByType: 'setup' | 'admin' | 'scheduler' | 'reconciler';
  attemptCount: number;
  retryBudgetStartedAt: number;
  createdAt: number;
  updatedAt: number;
  currentStep:
    | 'create_d1'
    | 'apply_migrations'
    | 'reconcile_worker_bindings'
    | 'smoke_bindings'
    | 'stabilize_bindings'
    | null;
  scope: 'shared_pool' | 'tenant_exclusive';
  tenantId: string | null;
  dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii' | 'lookup';
  residencyPolicyId: string;
  residencyPartition: string;
  databaseName: string;
  desiredResourceId: string;
  ownershipFingerprint: string;
  providerCreateState: 'not_started' | 'issued' | 'identified';
  providerResourceId: string | null;
  providerIdentityCheckpointedAt: number | null;
  shardId: string;
  bindingRef: string;
  jurisdiction: 'eu' | 'fedramp' | null;
  locationHint: 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc' | null;
  readReplicationMode: 'enabled' | 'disabled';
  migration: PendingControlOperatorMigration | null;
}

export interface PendingTenantDisasterRecoveryBindingTarget {
  workerScriptName: string;
  shardId: string;
  bindingRef: string;
  dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residencyPartition: string;
  databaseId: string;
  migrationGeneration: number;
}

export interface PendingTenantDisasterRecoveryOperatorOperation {
  operationId: string;
  environmentId: string;
  operationKind: 'tenant_disaster_recovery';
  status: 'blocked';
  lastErrorCode: 'operator_action_required';
  requestedByType: 'admin';
  attemptCount: number;
  retryBudgetStartedAt: number;
  createdAt: number;
  updatedAt: number;
  currentStep: 'reconcile_worker_bindings';
  tenantId: string;
  bindingTargets: PendingTenantDisasterRecoveryBindingTarget[];
}

const STEP_KEYS = new Set([
  'create_d1',
  'apply_migrations',
  'reconcile_worker_bindings',
  'smoke_bindings',
  'stabilize_bindings',
]);

function parseJsonObject(serialized: unknown, code: string): Record<string, unknown> {
  if (typeof serialized !== 'string') throw new Error(code);
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error(code);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(code);
  }
  return parsed as Record<string, unknown>;
}

function resolveLookupSpecOverrides(row: PendingOperatorOperationRow): {
  residencyPolicyId: string | null;
  jurisdiction: 'eu' | 'fedramp' | null;
  locationHint: 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc' | null;
  readReplicationMode: string;
} {
  let residencyPolicyId = row.residency_policy_id;
  let jurisdiction = row.jurisdiction;
  let locationHint = row.location_hint;
  let readReplicationMode: string = row.read_replication_mode;
  if (row.data_role === 'lookup' && typeof row.desired_spec_json === 'string') {
    const spec = parseJsonObject(row.desired_spec_json, 'control_operator_operation_invalid');
    if (
      (!residencyPolicyId || residencyPolicyId === 'builtin:residency:default') &&
      typeof (spec.residency_policy_id ?? spec.residencyPolicyId) === 'string'
    ) {
      residencyPolicyId = (spec.residency_policy_id ?? spec.residencyPolicyId) as string;
    }
    if (jurisdiction === null && spec.jurisdiction !== undefined && spec.jurisdiction !== null) {
      jurisdiction = spec.jurisdiction as 'eu' | 'fedramp';
    }
    const specLocation = spec.location_hint ?? spec.locationHint;
    if (locationHint === null && specLocation !== undefined && specLocation !== null) {
      locationHint = specLocation as 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc';
    }
    const specReplication = spec.read_replication_mode ?? spec.readReplicationMode;
    if (
      readReplicationMode === 'disabled' &&
      (specReplication === 'enabled' || specReplication === 'auto')
    ) {
      readReplicationMode = 'enabled';
    }
  }
  if (readReplicationMode === 'auto') {
    readReplicationMode = 'enabled';
  }
  return {
    residencyPolicyId,
    jurisdiction,
    locationHint,
    readReplicationMode,
  };
}

function parseRow(row: PendingOperatorOperationRow): PendingControlOperatorOperation {
  const hasMigration = row.provider_database_id !== null;
  const resolved = resolveLookupSpecOverrides(row);
  const residencyPolicyId = resolved.residencyPolicyId;
  const jurisdiction = resolved.jurisdiction;
  const locationHint = resolved.locationHint;
  const readReplicationMode = resolved.readReplicationMode;
  if (
    !SAFE_ID.test(row.operation_id) ||
    !SAFE_ID.test(row.environment_id) ||
    row.operation_kind !== 'provision_shard' ||
    !(
      (row.status === 'blocked' &&
        ['operator_action_required', 'control_worker_settings_request_rejected'].includes(
          String(row.last_error_code)
        )) ||
      (row.status === 'waiting_retry' &&
        [
          'control_worker_binding_reconciliation_failed',
          'control_worker_smoke_failed',
          'control_worker_deployment_lease_busy',
        ].includes(String(row.last_error_code))) ||
      (row.status === 'running' && row.last_error_code === null)
    ) ||
    !['setup', 'admin', 'scheduler', 'reconciler'].includes(row.requested_by_type) ||
    !Number.isSafeInteger(row.attempt_count) ||
    row.attempt_count < 0 ||
    !Number.isSafeInteger(row.created_at) ||
    row.created_at < 1 ||
    (row.retry_budget_started_at !== null &&
      (!Number.isSafeInteger(row.retry_budget_started_at) || row.retry_budget_started_at < 1)) ||
    !Number.isSafeInteger(row.updated_at) ||
    row.updated_at < 1 ||
    (row.current_step !== null && !STEP_KEYS.has(row.current_step)) ||
    !DATA_ROLES.has(row.data_role) ||
    typeof residencyPolicyId !== 'string' ||
    !SAFE_ID.test(residencyPolicyId) ||
    !SAFE_PARTITION.test(row.residency_partition) ||
    !SAFE_DATABASE_NAME.test(row.deterministic_name) ||
    !SAFE_ID.test(row.desired_resource_id) ||
    !/^[a-f0-9]{64}$/u.test(row.ownership_fingerprint) ||
    !['not_started', 'issued', 'identified'].includes(row.provider_create_state) ||
    (row.provider_create_state === 'identified') !==
      (row.provider_resource_id_checkpoint !== null) ||
    (row.provider_create_state === 'identified') !==
      (row.provider_identity_checkpointed_at !== null) ||
    (row.provider_resource_id_checkpoint !== null &&
      !SAFE_ID.test(row.provider_resource_id_checkpoint)) ||
    (row.provider_identity_checkpointed_at !== null &&
      (!Number.isSafeInteger(row.provider_identity_checkpointed_at) ||
        row.provider_identity_checkpointed_at < 1)) ||
    !SAFE_ID.test(row.shard_id) ||
    !SAFE_BINDING.test(row.binding_ref) ||
    (jurisdiction !== null && !['eu', 'fedramp'].includes(jurisdiction)) ||
    (locationHint !== null &&
      !['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'].includes(locationHint)) ||
    (readReplicationMode !== 'enabled' && readReplicationMode !== 'disabled') ||
    !['core-d1', 'pii-d1', 'lookup-d1'].includes(String(row.migration_stream_id)) ||
    (row.data_role === 'tenant_pii' && row.migration_stream_id !== 'pii-d1') ||
    (row.data_role === 'lookup' && row.migration_stream_id !== 'lookup-d1') ||
    (!['tenant_pii', 'lookup'].includes(row.data_role) && row.migration_stream_id !== 'core-d1') ||
    row.release_id === null ||
    !SAFE_ID.test(row.release_id) ||
    row.manifest_digest === null ||
    !/^[a-f0-9]{64}$/u.test(row.manifest_digest) ||
    row.manifest_object_key !==
      `releases/${row.release_id}/${row.manifest_digest}/manifest.json` ||
    row.migration_generation === null ||
    !Number.isSafeInteger(row.migration_generation) ||
    row.migration_generation < 1 ||
    (hasMigration && !SAFE_ID.test(row.provider_database_id as string)) ||
    (row.current_step === 'apply_migrations' && !hasMigration) ||
    (row.allocation_scope === 'tenant_exclusive') !== (row.owner_tenant_id !== null) ||
    (row.owner_tenant_id !== null && !SAFE_ID.test(row.owner_tenant_id))
  ) {
    throw new Error('control_operator_operation_invalid');
  }
  const operation: PendingControlOperatorOperation = {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    operationKind: 'provision_shard',
    status: row.status as PendingControlOperatorOperation['status'],
    lastErrorCode: row.last_error_code as PendingControlOperatorOperation['lastErrorCode'],
    requestedByType: row.requested_by_type as PendingControlOperatorOperation['requestedByType'],
    attemptCount: row.attempt_count,
    retryBudgetStartedAt: row.retry_budget_started_at ?? row.created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    currentStep: row.current_step as PendingControlOperatorOperation['currentStep'],
    scope: row.allocation_scope,
    tenantId: row.owner_tenant_id,
    dataRole: row.data_role as PendingControlOperatorOperation['dataRole'],
    residencyPolicyId,
    residencyPartition: row.residency_partition,
    databaseName: row.deterministic_name,
    desiredResourceId: row.desired_resource_id,
    ownershipFingerprint: row.ownership_fingerprint,
    providerCreateState: row.provider_create_state,
    providerResourceId: row.provider_resource_id_checkpoint,
    providerIdentityCheckpointedAt: row.provider_identity_checkpointed_at,
    shardId: row.shard_id,
    bindingRef: row.binding_ref,
    jurisdiction,
    locationHint,
    readReplicationMode,
    migration: hasMigration
      ? {
          databaseId: row.provider_database_id as string,
          streamId: row.migration_stream_id as 'core-d1' | 'pii-d1' | 'lookup-d1',
          releaseId: row.release_id as string,
          manifestDigest: row.manifest_digest as string,
          manifestObjectKey: row.manifest_object_key as string,
          generation: row.migration_generation as number,
        }
      : null,
  };
  assertControlPlaneRecordIsSecretFree(operation);
  return operation;
}

export async function listPendingControlOperatorOperations(input: {
  controlDatabaseName: string;
  operationId?: string;
  now?: number;
  query?: typeof queryD1Rows;
}): Promise<PendingControlOperatorOperation[]> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (input.operationId !== undefined && !SAFE_ID.test(input.operationId)) {
    throw new Error('control_operator_operation_id_invalid');
  }
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 1) {
    throw new Error('control_operator_time_invalid');
  }
  const rows = await (input.query ?? queryD1Rows)<PendingOperatorOperationRow>(
    input.controlDatabaseName,
    `WITH shard_inventory AS (
       SELECT shard.environment_id, shard.desired_resource_id,
              CASE
                WHEN shard.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                ELSE 'shared_pool'
              END AS allocation_scope,
              shard.owner_tenant_id, shard.data_role,
              shard.residency_policy_id, shard.residency_partition,
              shard.shard_id, shard.binding_ref, shard.jurisdiction, shard.location_hint,
              CASE
                WHEN shard.read_replication_mode = 'auto' THEN 'enabled'
                ELSE shard.read_replication_mode
              END AS read_replication_mode,
              shard.generation
         FROM control_tenant_shards shard
       UNION ALL
       SELECT lookup.environment_id, lookup.desired_resource_id,
              'shared_pool' AS allocation_scope, NULL AS owner_tenant_id, 'lookup' AS data_role,
              lookup.residency_policy_id, lookup.residency_partition,
              lookup.lookup_shard_id AS shard_id, lookup.binding_ref,
              NULL AS jurisdiction, NULL AS location_hint,
              CASE
                WHEN lookup.read_replication_mode = 'auto' THEN 'enabled'
                ELSE lookup.read_replication_mode
              END AS read_replication_mode,
              1 AS generation
         FROM control_lookup_shards lookup
     )
     SELECT operation.operation_id, operation.environment_id, operation.operation_kind,
            operation.status, operation.last_error_code, operation.requested_by_type,
            operation.attempt_count, operation.retry_budget_started_at,
            operation.created_at, operation.updated_at,
            (SELECT step.target_key FROM control_operation_targets step
              WHERE step.operation_id = operation.operation_id
                AND step.target_kind = 'step'
                AND step.status IN ('blocked', 'running')
              ORDER BY step.display_order, step.target_key LIMIT 1) AS current_step,
            shard.allocation_scope, shard.owner_tenant_id, shard.data_role,
            shard.residency_policy_id, shard.residency_partition,
            desired.deterministic_name, desired.resource_id AS desired_resource_id,
            desired.ownership_fingerprint, desired.provider_create_state,
            desired.provider_resource_id AS provider_resource_id_checkpoint,
            desired.provider_identity_checkpointed_at, desired.desired_spec_json,
            shard.shard_id, shard.binding_ref,
            shard.jurisdiction, shard.location_hint, shard.read_replication_mode,
            CASE
              WHEN desired.observed_state = 'present' THEN desired.provider_resource_id
              ELSE NULL
            END AS provider_database_id,
            COALESCE(desired.migration_stream_id, operation.release_stream_id) AS migration_stream_id,
            COALESCE(desired.migration_release_id, operation.release_id) AS release_id,
            COALESCE(desired.migration_manifest_digest, operation.release_manifest_digest) AS manifest_digest,
            catalog.manifest_object_key,
            shard.generation AS migration_generation
       FROM control_operations operation
       JOIN control_resources desired
         ON desired.origin_operation_id = operation.operation_id
        AND desired.environment_id = operation.environment_id
        AND desired.resource_class = 'managed'
       JOIN shard_inventory shard
         ON shard.desired_resource_id = desired.resource_id
        AND shard.environment_id = operation.environment_id
       LEFT JOIN control_migration_release_catalog catalog
         ON catalog.environment_id = operation.environment_id
        AND catalog.stream_id = COALESCE(desired.migration_stream_id, operation.release_stream_id)
        AND catalog.release_id = COALESCE(desired.migration_release_id, operation.release_id)
        AND catalog.manifest_digest = COALESCE(desired.migration_manifest_digest, operation.release_manifest_digest)
      WHERE operation.operation_kind = 'provision_shard'
        AND (
          (
            operation.status = 'blocked'
            AND (
              operation.last_error_code = 'operator_action_required'
              OR (
                operation.last_error_code = 'control_worker_settings_request_rejected'
                AND EXISTS (
                  SELECT 1 FROM control_operation_targets binding
                   WHERE binding.operation_id = operation.operation_id
                     AND binding.target_kind = 'service_binding_reconciliation'
                     AND binding.status = 'blocked'
                     AND binding.last_error_code = 'control_worker_settings_request_rejected'
                     AND binding.expected_source_version_id IS NOT NULL
                     AND binding.previous_restore_settings_json IS NOT NULL
                     AND binding.patch_result_version_id IS NULL
                     AND binding.patch_result_deployment_id IS NULL
                )
                AND NOT EXISTS (
                  SELECT 1 FROM control_operation_targets conflicting
                   WHERE conflicting.operation_id = operation.operation_id
                     AND conflicting.target_kind = 'service_binding_reconciliation'
                     AND conflicting.status = 'blocked'
                     AND (
                       conflicting.last_error_code IS NULL
                       OR conflicting.last_error_code <> 'control_worker_settings_request_rejected'
                       OR conflicting.patch_result_version_id IS NOT NULL
                       OR conflicting.patch_result_deployment_id IS NOT NULL
                     )
                )
              )
            )
          )
          OR (
            operation.status = 'waiting_retry'
            AND operation.last_error_code = 'control_worker_binding_reconciliation_failed'
            AND EXISTS (
              SELECT 1 FROM control_operation_targets binding
               WHERE binding.operation_id = operation.operation_id
                 AND binding.target_kind = 'service_binding_reconciliation'
                 AND binding.status = 'pending'
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_operation_targets binding
                JOIN control_leases lease
                  ON lease.environment_id = binding.environment_id
                 AND lease.lease_kind = 'service_deployment'
                 AND lease.lease_key = binding.service_name
               WHERE binding.operation_id = operation.operation_id
                 AND binding.target_kind = 'service_binding_reconciliation'
                 AND binding.status = 'pending'
                 AND COALESCE(lease.operation_id, lease.owner_id) <> operation.operation_id
              )
            )
          OR (
            operation.status = 'waiting_retry'
            AND operation.last_error_code IN (
              'control_worker_smoke_failed',
              'control_worker_deployment_lease_busy'
            )
            AND EXISTS (
              SELECT 1 FROM control_operation_targets binding
               WHERE binding.operation_id = operation.operation_id
                 AND binding.target_kind = 'service_binding_reconciliation'
                 AND binding.status IN ('settings_patched', 'smoke_verifying', 'stabilizing')
            )
          )
          OR (
            operation.status = 'running'
            AND operation.last_error_code IS NULL
            AND EXISTS (
              SELECT 1 FROM control_operation_targets binding_step
               WHERE binding_step.operation_id = operation.operation_id
                 AND binding_step.target_kind = 'step'
                 AND binding_step.target_key = 'reconcile_worker_bindings'
                 AND binding_step.status = 'running'
            )
            AND EXISTS (
              SELECT 1 FROM control_operation_targets binding
               WHERE binding.operation_id = operation.operation_id
                 AND binding.target_kind = 'service_binding_reconciliation'
                 AND binding.status = 'pending'
            )
          )
          OR (
            operation.status = 'running'
            AND operation.last_error_code IS NULL
            AND operation.lock_expires_at IS NOT NULL
            AND operation.lock_expires_at <= ${now}
            AND EXISTS (
              SELECT 1 FROM control_operation_targets create_step
               WHERE create_step.operation_id = operation.operation_id
                 AND create_step.target_kind = 'step'
                 AND create_step.target_key = 'create_d1'
                 AND create_step.status = 'running'
            )
          )
          OR (
            operation.status = 'running'
            AND operation.last_error_code IS NULL
            AND operation.lock_expires_at IS NOT NULL
            AND operation.lock_expires_at <= ${now}
            AND desired.observed_state = 'present'
            AND desired.provider_resource_id IS NOT NULL
            AND desired.migration_state IN ('requested', 'applying', 'waiting_retry', 'ready')
            AND EXISTS (
              SELECT 1 FROM control_operation_targets migration_step
               WHERE migration_step.operation_id = operation.operation_id
                 AND migration_step.target_kind = 'step'
                 AND migration_step.target_key = 'apply_migrations'
                 AND migration_step.status = 'running'
            )
          )
        )
      ORDER BY operation.updated_at, operation.operation_id
      LIMIT 100`
  );
  const selectedRows =
    input.operationId === undefined
      ? rows
      : rows.filter((row) => row.operation_id === input.operationId);
  const operations = selectedRows.map(parseRow);
  if (new Set(operations.map((operation) => operation.operationId)).size !== operations.length) {
    throw new Error('control_operator_operation_duplicate');
  }
  return operations;
}

interface PendingTenantDisasterRecoveryRow extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
  status: string;
  last_error_code: string;
  requested_by_type: string;
  attempt_count: number;
  retry_budget_started_at: number | null;
  created_at: number;
  updated_at: number;
  tenant_id: string;
  worker_script_name: string;
  shard_id: string;
  binding_ref: string;
  data_role: string;
  provider_database_id: string;
  payload_json: string;
}

export async function listPendingTenantDisasterRecoveryOperatorOperations(input: {
  controlDatabaseName: string;
  operationId?: string;
  query?: typeof queryD1Rows;
}): Promise<PendingTenantDisasterRecoveryOperatorOperation[]> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (input.operationId !== undefined && !SAFE_ID.test(input.operationId)) {
    throw new Error('control_operator_operation_id_invalid');
  }
  const rows = await (input.query ?? queryD1Rows)<PendingTenantDisasterRecoveryRow>(
    input.controlDatabaseName,
    `SELECT operation.operation_id, operation.environment_id, operation.status,
            operation.last_error_code, operation.requested_by_type, operation.attempt_count,
            operation.retry_budget_started_at, operation.created_at, operation.updated_at,
            recovery.tenant_id,
            binding.service_name AS worker_script_name,
            binding.subject_id AS shard_id,
            binding.binding_ref,
            binding.secondary_key AS data_role,
            binding.observed_resource_id AS provider_database_id,
            binding.payload_json
       FROM control_operations operation
       JOIN control_disaster_recovery_operations recovery
         ON recovery.operation_id = operation.operation_id
        AND recovery.environment_id = operation.environment_id
       JOIN control_operation_targets step
         ON step.operation_id = operation.operation_id
        AND step.target_kind = 'step'
        AND step.target_key IN ('reconcile_worker_bindings', 'verify_runtime_bindings')
       JOIN control_operation_targets binding
         ON binding.operation_id = operation.operation_id
        AND binding.environment_id = operation.environment_id
        AND binding.target_kind = 'service_binding_reconciliation'
      WHERE operation.operation_kind = 'tenant_disaster_recovery'
        AND operation.status = 'blocked'
        AND operation.last_error_code = 'operator_action_required'
        AND recovery.state = 'verifying_bindings'
        AND step.status = 'blocked'
        AND step.last_error_code = 'operator_action_required'
        AND binding.status = 'pending'
      ORDER BY operation.updated_at, operation.operation_id,
               binding.service_name, binding.binding_ref
      LIMIT 1000`
  );
  const grouped = new Map<string, PendingTenantDisasterRecoveryOperatorOperation>();
  for (const row of rows) {
    if (input.operationId !== undefined && row.operation_id !== input.operationId) continue;
    const payload = parseJsonObject(
      row.payload_json,
      'control_operator_tenant_dr_operation_invalid'
    );
    const residencyPartition = payload.residencyPartition;
    const migrationGeneration = payload.migrationGeneration;
    if (
      !SAFE_ID.test(row.operation_id) ||
      !SAFE_ID.test(row.environment_id) ||
      row.status !== 'blocked' ||
      row.last_error_code !== 'operator_action_required' ||
      row.requested_by_type !== 'admin' ||
      !Number.isSafeInteger(row.attempt_count) ||
      row.attempt_count < 0 ||
      !Number.isSafeInteger(row.created_at) ||
      row.created_at < 1 ||
      !Number.isSafeInteger(row.updated_at) ||
      row.updated_at < 1 ||
      !SAFE_ID.test(row.tenant_id) ||
      !SAFE_ID.test(row.worker_script_name) ||
      !SAFE_ID.test(row.shard_id) ||
      !SAFE_BINDING.test(row.binding_ref) ||
      !DATA_ROLES.has(row.data_role) ||
      row.data_role === 'lookup' ||
      typeof residencyPartition !== 'string' ||
      !SAFE_PARTITION.test(residencyPartition) ||
      !SAFE_ID.test(row.provider_database_id) ||
      typeof migrationGeneration !== 'number' ||
      !Number.isSafeInteger(migrationGeneration) ||
      migrationGeneration < 1
    ) {
      throw new Error('control_operator_tenant_dr_operation_invalid');
    }
    const existing = grouped.get(row.operation_id);
    const retryBudgetStartedAt = row.retry_budget_started_at ?? row.created_at;
    if (
      existing &&
      (existing.environmentId !== row.environment_id ||
        existing.tenantId !== row.tenant_id ||
        existing.updatedAt !== row.updated_at)
    ) {
      throw new Error('control_operator_tenant_dr_operation_invalid');
    }
    const operation =
      existing ??
      ({
        operationId: row.operation_id,
        environmentId: row.environment_id,
        operationKind: 'tenant_disaster_recovery',
        status: 'blocked',
        lastErrorCode: 'operator_action_required',
        requestedByType: 'admin',
        attemptCount: row.attempt_count,
        retryBudgetStartedAt,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        currentStep: 'reconcile_worker_bindings',
        tenantId: row.tenant_id,
        bindingTargets: [],
      } satisfies PendingTenantDisasterRecoveryOperatorOperation);
    if (
      operation.bindingTargets.some(
        (target) =>
          target.workerScriptName === row.worker_script_name &&
          target.bindingRef === row.binding_ref
      )
    ) {
      throw new Error('control_operator_tenant_dr_binding_duplicate');
    }
    operation.bindingTargets.push({
      workerScriptName: row.worker_script_name,
      shardId: row.shard_id,
      bindingRef: row.binding_ref,
      dataRole: row.data_role as PendingTenantDisasterRecoveryBindingTarget['dataRole'],
      residencyPartition,
      databaseId: row.provider_database_id,
      migrationGeneration,
    });
    grouped.set(row.operation_id, operation);
  }
  const operations = [...grouped.values()];
  for (const operation of operations) {
    if (operation.bindingTargets.length === 0 || operation.bindingTargets.length > 1000) {
      throw new Error('control_operator_tenant_dr_binding_targets_invalid');
    }
    assertControlPlaneRecordIsSecretFree(operation);
  }
  return operations;
}

interface PendingPluginOperatorRow extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
  status: string;
  last_error_code: string;
  attempt_count: number;
  created_at: number;
  updated_at: number;
  plugin_resource_id: string;
  plugin_installation_id: string;
  tenant_id: string;
  resource_kind: PluginProvisionedResourceKind;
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
  resource_status: string;
  migration_stream_id: string | null;
  release_id: string | null;
  manifest_digest: string | null;
  manifest_object_key: string | null;
  migration_state: string | null;
  migration_provider_database_id: string | null;
}

export interface PendingPluginControlOperatorResource {
  pluginResourceId: string;
  kind: PluginProvisionedResourceKind;
  logicalResourceId: string;
  binding: string;
  access: 'read_only' | 'read_write';
  lifecycleMode: 'managed' | 'existing';
  providerResourceId: string | null;
  providerName: string | null;
  providerCreateState: 'not_started' | 'issued' | 'identified' | 'legacy_unverified';
  providerCreationDate: string | null;
  providerOwnershipMarkerKey: string | null;
  providerOwnershipId: string | null;
  providerIdentityCheckpointedAt: number | null;
  ownershipFingerprint: string;
  deterministicName: string;
  hostBindingRef: string;
  status: 'pending' | 'provisioning' | 'ready' | 'failed';
  migration: {
    streamId: string;
    releaseId: string;
    manifestDigest: string;
    manifestObjectKey: string;
    state: 'requested' | 'applying' | 'waiting_retry' | 'ready' | 'blocked';
    providerDatabaseId: string | null;
  } | null;
}

export interface PendingPluginControlOperatorOperation {
  operationId: string;
  environmentId: string;
  operationKind: 'provision_plugin_resources';
  status: 'blocked';
  lastErrorCode: 'operator_action_required';
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  pluginInstallationId: string;
  tenantId: string;
  pluginId: string;
  capabilityManifestDigest: string;
  currentStep: 'provider' | 'migration' | 'binding';
  resources: PendingPluginControlOperatorResource[];
}

function parsePluginDesiredSpec(row: PendingPluginOperatorRow): {
  pluginId: string;
  access: 'read_only' | 'read_write';
  ownershipFingerprint: string;
  capabilityManifestDigest: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.desired_spec_json);
  } catch {
    throw new Error('control_plugin_operator_operation_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('control_plugin_operator_operation_invalid');
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.pluginId !== 'string' ||
    !SAFE_ID.test(value.pluginId) ||
    value.binding !== row.binding_name ||
    value.kind !== row.resource_kind ||
    !['read_only', 'read_write'].includes(String(value.access)) ||
    typeof value.ownershipFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.ownershipFingerprint) ||
    typeof value.capabilityManifestDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.capabilityManifestDigest) ||
    (row.lifecycle_mode === 'managed') !== (value.ownership === 'authrim_managed') ||
    (row.lifecycle_mode === 'managed') !== (value.deleteProviderResource === true)
  ) {
    throw new Error('control_plugin_operator_operation_invalid');
  }
  return {
    pluginId: value.pluginId,
    access: value.access as 'read_only' | 'read_write',
    ownershipFingerprint: value.ownershipFingerprint,
    capabilityManifestDigest: value.capabilityManifestDigest,
  };
}

function parsePluginResource(row: PendingPluginOperatorRow): {
  pluginId: string;
  resource: PendingPluginControlOperatorResource;
} {
  const spec = parsePluginDesiredSpec(row);
  const managed = row.lifecycle_mode === 'managed';
  const identified = row.provider_create_state === 'identified';
  const r2 = row.resource_kind === 'r2_bucket';
  const deterministicName = managedPluginResourceName(
    row.environment_id,
    spec.ownershipFingerprint,
    row.resource_kind
  );
  if (
    !SAFE_ID.test(row.plugin_resource_id) ||
    !SAFE_ID.test(row.plugin_installation_id) ||
    !SAFE_ID.test(row.tenant_id) ||
    !['d1', 'kv_namespace', 'r2_bucket'].includes(row.resource_kind) ||
    !SAFE_ID.test(row.logical_resource_id) ||
    !/^[A-Z][A-Z0-9_]{0,127}$/u.test(row.binding_name) ||
    !['managed', 'existing'].includes(row.lifecycle_mode) ||
    !['not_started', 'issued', 'identified', 'legacy_unverified'].includes(
      row.provider_create_state
    ) ||
    !['pending', 'provisioning', 'ready', 'failed'].includes(row.resource_status) ||
    (row.lifecycle_mode === 'existing' &&
      (!row.provider_resource_id ||
        !SAFE_ID.test(row.provider_resource_id) ||
        !row.provider_name ||
        !SAFE_ID.test(row.provider_name))) ||
    (row.provider_resource_id !== null && !SAFE_ID.test(row.provider_resource_id)) ||
    (row.provider_name !== null && !SAFE_ID.test(row.provider_name)) ||
    (managed && row.provider_name !== null && row.provider_name !== deterministicName) ||
    (row.provider_identity_checkpointed_at !== null &&
      (!Number.isSafeInteger(row.provider_identity_checkpointed_at) ||
        row.provider_identity_checkpointed_at < 1)) ||
    (row.provider_creation_date !== null &&
      (!Number.isFinite(Date.parse(row.provider_creation_date)) ||
        row.provider_creation_date.length > 64)) ||
    (row.provider_ownership_id !== null && !/^[a-f0-9-]{36}$/u.test(row.provider_ownership_id)) ||
    (row.provider_ownership_marker_key !== null &&
      !/^__authrim_setup__\/ownership-v1-[a-f0-9-]{36}\.json$/u.test(
        row.provider_ownership_marker_key
      )) ||
    (row.provider_ownership_marker_key !== null &&
      row.provider_ownership_id !== null &&
      row.provider_ownership_marker_key !==
        `__authrim_setup__/ownership-v1-${row.provider_ownership_id}.json`) ||
    (managed &&
      identified &&
      (!row.provider_resource_id ||
        !row.provider_name ||
        row.provider_identity_checkpointed_at === null)) ||
    (managed &&
      identified &&
      r2 &&
      (!row.provider_creation_date ||
        !row.provider_ownership_marker_key ||
        !row.provider_ownership_id)) ||
    (managed &&
      !r2 &&
      (row.provider_creation_date !== null ||
        row.provider_ownership_marker_key !== null ||
        row.provider_ownership_id !== null)) ||
    (managed &&
      row.provider_create_state === 'issued' &&
      (row.provider_resource_id !== null ||
        row.provider_name !== null ||
        row.provider_creation_date !== null ||
        row.provider_identity_checkpointed_at !== null)) ||
    (managed &&
      row.provider_create_state === 'issued' &&
      r2 &&
      (row.provider_ownership_marker_key === null) !== (row.provider_ownership_id === null)) ||
    (managed &&
      row.provider_create_state === 'legacy_unverified' &&
      (!r2 || row.resource_status !== 'failed' || !row.provider_resource_id || !row.provider_name))
  ) {
    throw new Error('control_plugin_operator_operation_invalid');
  }
  const hasMigration = row.migration_stream_id !== null;
  const migrationState =
    row.migration_state === 'pending' ? 'requested' : row.migration_state;
  if (
    (row.resource_kind === 'd1') !== hasMigration ||
    (hasMigration &&
      (!row.release_id ||
        !SAFE_ID.test(row.release_id) ||
        !row.manifest_digest ||
        !/^[a-f0-9]{64}$/u.test(row.manifest_digest) ||
        row.manifest_object_key !==
          `releases/${row.release_id}/${row.manifest_digest}/manifest.json` ||
        !['requested', 'applying', 'waiting_retry', 'ready', 'blocked'].includes(
          String(migrationState)
        ) ||
        (row.migration_provider_database_id !== null &&
          !SAFE_ID.test(row.migration_provider_database_id))))
  ) {
    throw new Error('control_plugin_operator_operation_invalid');
  }
  return {
    pluginId: spec.pluginId,
    resource: {
      pluginResourceId: row.plugin_resource_id,
      kind: row.resource_kind,
      logicalResourceId: row.logical_resource_id,
      binding: row.binding_name,
      access: spec.access,
      lifecycleMode: row.lifecycle_mode,
      providerResourceId: row.provider_resource_id,
      providerName: row.provider_name,
      providerCreateState: row.provider_create_state,
      providerCreationDate: row.provider_creation_date,
      providerOwnershipMarkerKey: row.provider_ownership_marker_key,
      providerOwnershipId: row.provider_ownership_id,
      providerIdentityCheckpointedAt: row.provider_identity_checkpointed_at,
      ownershipFingerprint: spec.ownershipFingerprint,
      deterministicName,
      hostBindingRef: pluginResourceHostBindingRef(row.resource_kind, spec.ownershipFingerprint),
      status: row.resource_status as PendingPluginControlOperatorResource['status'],
      migration: hasMigration
        ? {
            streamId: row.migration_stream_id as string,
            releaseId: row.release_id as string,
            manifestDigest: row.manifest_digest as string,
            manifestObjectKey: row.manifest_object_key as string,
            state: migrationState as NonNullable<
              PendingPluginControlOperatorResource['migration']
            >['state'],
            providerDatabaseId: row.migration_provider_database_id,
          }
        : null,
    },
  };
}

export async function listPendingPluginControlOperatorOperations(input: {
  controlDatabaseName: string;
  operationId?: string;
  query?: typeof queryD1Rows;
}): Promise<PendingPluginControlOperatorOperation[]> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (input.operationId !== undefined && !SAFE_ID.test(input.operationId)) {
    throw new Error('control_operator_operation_id_invalid');
  }
  const rows = await (input.query ?? queryD1Rows)<PendingPluginOperatorRow>(
    input.controlDatabaseName,
    `SELECT operation.operation_id, operation.environment_id, operation.status,
            operation.last_error_code, operation.attempt_count,
            operation.created_at, operation.updated_at,
            resource.resource_id AS plugin_resource_id,
            resource.plugin_installation_id, resource.tenant_id,
            resource.resource_kind, resource.logical_id AS logical_resource_id,
            resource.binding_name, resource.lifecycle_mode,
            resource.provider_resource_id, resource.provider_name,
            resource.provider_create_state, resource.provider_creation_date,
            resource.provider_ownership_marker_key, resource.provider_ownership_id,
            resource.provider_identity_checkpointed_at,
            resource.desired_spec_json,
            resource.provisioning_state AS resource_status,
            resource.migration_stream_id,
            resource.migration_release_id AS release_id,
            resource.migration_manifest_digest AS manifest_digest,
            catalog.manifest_object_key,
            resource.migration_state,
            CASE
              WHEN resource.migration_stream_id IS NOT NULL THEN resource.provider_resource_id
              ELSE NULL
            END AS migration_provider_database_id
       FROM control_operations operation
       JOIN control_resources resource
         ON resource.origin_operation_id = operation.operation_id
        AND resource.environment_id = operation.environment_id
        AND resource.resource_class = 'plugin'
       LEFT JOIN control_migration_release_catalog catalog
         ON catalog.environment_id = resource.environment_id
        AND catalog.stream_id = resource.migration_stream_id
        AND catalog.release_id = resource.migration_release_id
        AND catalog.manifest_digest = resource.migration_manifest_digest
      WHERE operation.operation_kind = 'provision_plugin_resources'
        AND operation.status = 'blocked'
        AND operation.last_error_code = 'operator_action_required'
      ORDER BY operation.updated_at, operation.operation_id, resource.logical_id
      LIMIT 1600`
  );
  const grouped = new Map<string, PendingPluginOperatorRow[]>();
  for (const row of rows) {
    if (input.operationId !== undefined && row.operation_id !== input.operationId) continue;
    const existing = grouped.get(row.operation_id) ?? [];
    existing.push(row);
    grouped.set(row.operation_id, existing);
  }
  const operations = [...grouped.values()].map((group) => {
    const first = group[0];
    if (
      !first ||
      !SAFE_ID.test(first.operation_id) ||
      !SAFE_ID.test(first.environment_id) ||
      first.status !== 'blocked' ||
      first.last_error_code !== 'operator_action_required' ||
      !Number.isSafeInteger(first.attempt_count) ||
      first.attempt_count < 0 ||
      !Number.isSafeInteger(first.created_at) ||
      first.created_at < 1 ||
      !Number.isSafeInteger(first.updated_at) ||
      first.updated_at < first.created_at ||
      group.length > 16 ||
      group.some(
        (row) =>
          row.environment_id !== first.environment_id ||
          row.plugin_installation_id !== first.plugin_installation_id ||
          row.tenant_id !== first.tenant_id
      )
    ) {
      throw new Error('control_plugin_operator_operation_invalid');
    }
    const parsed = group.map(parsePluginResource);
    if (
      new Set(parsed.map(({ resource }) => resource.logicalResourceId)).size !== parsed.length ||
      new Set(parsed.map(({ resource }) => resource.hostBindingRef)).size !== parsed.length ||
      new Set(parsed.map(({ pluginId }) => pluginId)).size !== 1 ||
      new Set(group.map((row) => parsePluginDesiredSpec(row).capabilityManifestDigest)).size !== 1
    ) {
      throw new Error('control_plugin_operator_operation_invalid');
    }
    const resources = parsed.map(({ resource }) => resource);
    const currentStep = resources.some(
      (resource) =>
        resource.status !== 'ready' ||
        (resource.lifecycleMode === 'managed' && resource.providerCreateState !== 'identified')
    )
      ? 'provider'
      : resources.some((resource) => resource.migration && resource.migration.state !== 'ready')
        ? 'migration'
        : 'binding';
    const operation: PendingPluginControlOperatorOperation = {
      operationId: first.operation_id,
      environmentId: first.environment_id,
      operationKind: 'provision_plugin_resources',
      status: 'blocked',
      lastErrorCode: 'operator_action_required',
      attemptCount: first.attempt_count,
      createdAt: first.created_at,
      updatedAt: first.updated_at,
      pluginInstallationId: first.plugin_installation_id,
      tenantId: first.tenant_id,
      pluginId: parsed[0]!.pluginId,
      capabilityManifestDigest: parsePluginDesiredSpec(first).capabilityManifestDigest,
      currentStep,
      resources,
    };
    assertControlPlaneRecordIsSecretFree(operation);
    return operation;
  });
  if (operations.length > 100) throw new Error('control_plugin_operator_operation_limit');
  return operations;
}

interface PendingPluginCleanupOperatorRow extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
  status: string;
  last_error_code: string;
  attempt_count: number;
  created_at: number;
  updated_at: number;
  plugin_installation_id: string;
  cleanup_state: string;
  worker_script_name: string | null;
  drain_not_before: number | null;
  cleanup_payload_json: string;
  plugin_resource_id: string | null;
  resource_kind: string | null;
  provider_resource_id: string | null;
  item_state: string | null;
  item_payload_json: string | null;
}

export interface PendingPluginControlCleanupItem {
  pluginResourceId: string;
  kind: PluginProvisionedResourceKind;
  lifecycleMode: 'managed' | 'existing';
  providerResourceId: string;
  providerName: string;
  ownershipFingerprint: string;
  deleteProviderResource: boolean;
  state: 'pending' | 'quarantined' | 'deleting' | 'deleted' | 'detached' | 'blocked';
}

export interface PendingPluginControlCleanupOperation {
  operationId: string;
  environmentId: string;
  operationKind: 'cleanup_plugin_resources';
  status: 'blocked';
  lastErrorCode: 'operator_action_required' | 'control_destructive_operations_disabled';
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  pluginInstallationId: string;
  tenantId: string;
  pluginId: string;
  sourceOperationId: string;
  lifecycleGeneration: number;
  reason: 'uninstall' | 'canceled_pre_activation';
  state:
    | 'requested'
    | 'removing_bindings'
    | 'quarantined'
    | 'deleting_resources'
    | 'verifying_absence'
    | 'blocked';
  workerScriptName: string | null;
  bindingNames: string[];
  bindingPresenceRequired: boolean;
  drainNotBefore: number | null;
  currentStep: 'binding' | 'quarantine' | 'delete';
  resources: PendingPluginControlCleanupItem[];
}

function parseCleanupBindingNamesArray(values: readonly unknown[]): string[] {
  if (values.length > 16) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  const names = values.map((value) => {
    if (typeof value !== 'string' || !/^PRES_(?:D1|KV|R2)_[A-F0-9]{24}$/u.test(value)) {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    return value;
  });
  if (new Set(names).size !== names.length) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  return names.sort();
}

function parseCleanupBindingNames(serialized: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  return parseCleanupBindingNamesArray(parsed);
}

interface ParsedCleanupHeader {
  tenantId: string;
  pluginId: string;
  sourceOperationId: string;
  lifecycleGeneration: number;
  reason: 'uninstall' | 'canceled_pre_activation';
  explicitBindingNames: string[] | null;
  bindingPresenceRequired: boolean;
  deleteManagedResources: boolean;
}

function parseCleanupHeader(row: PendingPluginCleanupOperatorRow): ParsedCleanupHeader {
  const payload = parseJsonObject(
    row.cleanup_payload_json,
    'control_plugin_cleanup_operator_operation_invalid'
  );
  const tenantId = payload.tenantId;
  const pluginId = payload.pluginId;
  const rawGeneration = payload.lifecycleGeneration ?? payload.cleanupGeneration;
  const sourceOperationId =
    payload.sourceOperationId === undefined ? row.operation_id : payload.sourceOperationId;
  const reason = payload.reason === undefined ? 'uninstall' : payload.reason;
  const deleteManagedResources =
    payload.deleteManagedResources === undefined ? true : payload.deleteManagedResources;
  let explicitBindingNames: string[] | null = null;
  if (payload.bindingNames !== undefined) {
    if (!Array.isArray(payload.bindingNames)) {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    explicitBindingNames = parseCleanupBindingNamesArray(payload.bindingNames);
  } else if (payload.bindingNamesJson !== undefined) {
    if (typeof payload.bindingNamesJson !== 'string') {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    explicitBindingNames = parseCleanupBindingNames(payload.bindingNamesJson);
  }
  let bindingPresenceRequired = false;
  if (payload.bindingPresenceRequired !== undefined) {
    if (payload.bindingPresenceRequired === true || payload.bindingPresenceRequired === 1) {
      bindingPresenceRequired = true;
    } else if (payload.bindingPresenceRequired === false || payload.bindingPresenceRequired === 0) {
      bindingPresenceRequired = false;
    } else {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
  }
  if (
    typeof tenantId !== 'string' ||
    !SAFE_ID.test(tenantId) ||
    typeof pluginId !== 'string' ||
    !SAFE_ID.test(pluginId) ||
    typeof sourceOperationId !== 'string' ||
    !SAFE_ID.test(sourceOperationId) ||
    typeof rawGeneration !== 'number' ||
    !Number.isSafeInteger(rawGeneration) ||
    rawGeneration < 1 ||
    (reason !== 'uninstall' && reason !== 'canceled_pre_activation') ||
    typeof deleteManagedResources !== 'boolean'
  ) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  return {
    tenantId,
    pluginId,
    sourceOperationId,
    lifecycleGeneration: rawGeneration,
    reason,
    explicitBindingNames,
    bindingPresenceRequired,
    deleteManagedResources,
  };
}

function parseCleanupItem(
  row: PendingPluginCleanupOperatorRow,
  header: ParsedCleanupHeader
): PendingPluginControlCleanupItem | null {
  if (row.plugin_resource_id === null) return null;
  const itemPayload = parseJsonObject(
    row.item_payload_json,
    'control_plugin_cleanup_operator_operation_invalid'
  );
  const lifecycleMode = itemPayload.lifecycleMode;
  const providerName =
    typeof itemPayload.providerName === 'string'
      ? itemPayload.providerName
      : itemPayload.deterministicName;
  const ownershipFingerprint = itemPayload.ownershipFingerprint;
  let deleteProviderResource: boolean;
  if (itemPayload.deleteProviderResource !== undefined) {
    if (itemPayload.deleteProviderResource === true || itemPayload.deleteProviderResource === 1) {
      deleteProviderResource = true;
    } else if (
      itemPayload.deleteProviderResource === false ||
      itemPayload.deleteProviderResource === 0
    ) {
      deleteProviderResource = false;
    } else {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
  } else {
    deleteProviderResource =
      lifecycleMode === 'managed' ? header.deleteManagedResources : false;
  }
  if (
    itemPayload.lifecycleGeneration !== undefined &&
    itemPayload.lifecycleGeneration !== header.lifecycleGeneration
  ) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  if (
    !SAFE_ID.test(row.plugin_resource_id) ||
    !row.resource_kind ||
    !['d1', 'kv_namespace', 'r2_bucket'].includes(row.resource_kind) ||
    (lifecycleMode !== 'managed' && lifecycleMode !== 'existing') ||
    !row.provider_resource_id ||
    !SAFE_ID.test(row.provider_resource_id) ||
    typeof providerName !== 'string' ||
    !SAFE_ID.test(providerName) ||
    typeof ownershipFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(ownershipFingerprint) ||
    !row.item_state ||
    !['pending', 'quarantined', 'deleting', 'deleted', 'detached', 'blocked'].includes(
      row.item_state
    ) ||
    (lifecycleMode === 'managed') !== deleteProviderResource
  ) {
    throw new Error('control_plugin_cleanup_operator_operation_invalid');
  }
  return {
    pluginResourceId: row.plugin_resource_id,
    kind: row.resource_kind as PluginProvisionedResourceKind,
    lifecycleMode,
    providerResourceId: row.provider_resource_id,
    providerName,
    ownershipFingerprint,
    deleteProviderResource,
    state: row.item_state as PendingPluginControlCleanupItem['state'],
  };
}

export async function listPendingPluginControlCleanupOperations(input: {
  controlDatabaseName: string;
  operationId?: string;
  query?: typeof queryD1Rows;
}): Promise<PendingPluginControlCleanupOperation[]> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (input.operationId !== undefined && !SAFE_ID.test(input.operationId)) {
    throw new Error('control_operator_operation_id_invalid');
  }
  const result = await (input.query ?? queryD1Rows)<PendingPluginCleanupOperatorRow>(
    input.controlDatabaseName,
    `SELECT operation.operation_id, operation.environment_id, operation.status,
            operation.last_error_code, operation.attempt_count, operation.created_at,
            operation.updated_at,
            cleanup.subject_id AS plugin_installation_id,
            cleanup.status AS cleanup_state,
            cleanup.service_name AS worker_script_name,
            cleanup.not_before_at AS drain_not_before,
            cleanup.payload_json AS cleanup_payload_json,
            item.target_key AS plugin_resource_id,
            item.secondary_key AS resource_kind,
            item.observed_resource_id AS provider_resource_id,
            item.status AS item_state,
            item.payload_json AS item_payload_json
       FROM control_operations operation
       JOIN control_operation_targets cleanup
         ON cleanup.operation_id = operation.operation_id
        AND cleanup.environment_id = operation.environment_id
        AND cleanup.target_kind = 'plugin_cleanup'
        AND cleanup.target_key = 'plugin_cleanup'
       LEFT JOIN control_operation_targets item
         ON item.operation_id = operation.operation_id
        AND item.target_kind = 'plugin_cleanup_item'
      WHERE operation.operation_kind = 'cleanup_plugin_resources'
        AND operation.status = 'blocked'
        AND operation.last_error_code IN (
          'operator_action_required', 'control_destructive_operations_disabled'
        )
      ORDER BY operation.updated_at, operation.operation_id, item.target_key
      LIMIT 1700`
  );
  const grouped = new Map<string, PendingPluginCleanupOperatorRow[]>();
  for (const row of result) {
    if (input.operationId !== undefined && row.operation_id !== input.operationId) continue;
    const group = grouped.get(row.operation_id) ?? [];
    group.push(row);
    grouped.set(row.operation_id, group);
  }
  const operations = [...grouped.values()].map((group) => {
    const first = group[0];
    if (
      !first ||
      !SAFE_ID.test(first.operation_id) ||
      !SAFE_ID.test(first.environment_id) ||
      first.status !== 'blocked' ||
      (first.last_error_code !== 'operator_action_required' &&
        first.last_error_code !== 'control_destructive_operations_disabled') ||
      !Number.isSafeInteger(first.attempt_count) ||
      first.attempt_count < 0 ||
      !Number.isSafeInteger(first.created_at) ||
      !Number.isSafeInteger(first.updated_at) ||
      !SAFE_ID.test(first.plugin_installation_id) ||
      ![
        'requested',
        'removing_bindings',
        'quarantined',
        'deleting_resources',
        'verifying_absence',
        'blocked',
      ].includes(first.cleanup_state) ||
      (first.worker_script_name !== null && !SAFE_ID.test(first.worker_script_name)) ||
      (first.drain_not_before !== null && !Number.isSafeInteger(first.drain_not_before)) ||
      group.length > 16
    ) {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    const header = parseCleanupHeader(first);
    if (header.bindingPresenceRequired && first.worker_script_name === null) {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    for (const row of group) {
      const rowHeader = parseCleanupHeader(row);
      if (
        row.environment_id !== first.environment_id ||
        row.plugin_installation_id !== first.plugin_installation_id ||
        rowHeader.tenantId !== header.tenantId ||
        rowHeader.pluginId !== header.pluginId ||
        rowHeader.lifecycleGeneration !== header.lifecycleGeneration
      ) {
        throw new Error('control_plugin_cleanup_operator_operation_invalid');
      }
    }
    const resources = group
      .map((row) => parseCleanupItem(row, header))
      .filter((item): item is PendingPluginControlCleanupItem => item !== null);
    if (new Set(resources.map((item) => item.pluginResourceId)).size !== resources.length) {
      throw new Error('control_plugin_cleanup_operator_operation_invalid');
    }
    const bindingNames =
      header.explicitBindingNames ??
      (first.worker_script_name === null
        ? []
        : parseCleanupBindingNamesArray([
            ...new Set(
              resources.map((item) =>
                pluginResourceHostBindingRef(item.kind, item.ownershipFingerprint)
              )
            ),
          ]));
    const currentStep =
      ['requested', 'removing_bindings'].includes(first.cleanup_state) ||
      (first.cleanup_state === 'blocked' && first.drain_not_before === null)
        ? 'binding'
        : first.cleanup_state === 'quarantined' || first.cleanup_state === 'blocked'
          ? 'quarantine'
          : 'delete';
    const operation: PendingPluginControlCleanupOperation = {
      operationId: first.operation_id,
      environmentId: first.environment_id,
      operationKind: 'cleanup_plugin_resources',
      status: 'blocked',
      lastErrorCode: first.last_error_code,
      attemptCount: first.attempt_count,
      createdAt: first.created_at,
      updatedAt: first.updated_at,
      pluginInstallationId: first.plugin_installation_id,
      tenantId: header.tenantId,
      pluginId: header.pluginId,
      sourceOperationId: header.sourceOperationId,
      lifecycleGeneration: header.lifecycleGeneration,
      reason: header.reason,
      state: first.cleanup_state as PendingPluginControlCleanupOperation['state'],
      workerScriptName: first.worker_script_name,
      bindingNames,
      bindingPresenceRequired: header.bindingPresenceRequired,
      drainNotBefore: first.drain_not_before,
      currentStep,
      resources,
    };
    assertControlPlaneRecordIsSecretFree(operation);
    return operation;
  });
  if (operations.length > 100) {
    throw new Error('control_plugin_cleanup_operator_operation_limit');
  }
  return operations;
}
