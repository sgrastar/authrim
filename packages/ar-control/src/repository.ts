import type {
  ControlOperationView,
  LowWatermarkRequest,
  PendingMigrationPlan,
  ProvisionedD1DataRole,
  TenantShardDataRole,
  TenantShardPlan,
} from './types';
import type {
  ControlAccountDataRole,
  ControlAccountDirectorySourceShard,
  ControlAccountRouteSourceShard,
  ControlProvisioningOperationDetail,
  ControlProvisioningOperationCancelRequest,
  ControlProvisioningOperationRestoreRequest,
  ControlProvisioningOperationRetryRequest,
  ControlProvisioningOperationStepSummary,
  ControlReleaseRolloutRetryTargetRequest,
  ControlReleaseRolloutStatus,
  ControlCapacityPlannerInput,
  ControlCapacityTargetInput,
  ControlTenantShardCapacityTarget,
  ControlTenantDeletionLookupShardTarget,
  ControlTenantDeletionShardTarget,
  ControlTenantDeletionFinalization,
  ControlTenantPlacementPolicy,
  ControlTenantPlacementPolicyActivationRequest,
  ControlTenantPlacementPolicyRegistrationRequest,
  ControlTenantRuntimeRouteObservation,
  ControlTenantShardAllocationScope,
  ControlWorkerInventoryDriftReviewRequest,
} from '@authrim/ar-lib-core/control-plane';
import {
  migrationStreamIdForControlDataRole,
  readReleaseMigrationRolloutStatus,
  type ControlReadPort,
} from '@authrim/ar-lib-core/control-plane';

export interface EnvironmentRow {
  environment_id: string;
  environment_name: string;
  lifecycle_state: 'creating' | 'active';
}

export interface ProvisioningAuthorityRow {
  automaticProvisioningEnabled: boolean;
  tokenOwnership: 'none' | 'user' | 'account';
  capabilityState: 'disabled' | 'pending' | 'ready' | 'blocked';
}

export interface ResidencyPartitionRow {
  residency_policy_id: string;
  residency_partition: string;
  lookup_capacity_domain_id: string;
  jurisdiction: 'eu' | 'fedramp' | null;
  location_hint: 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc' | null;
}

export interface TenantActiveResidencyRow extends Omit<
  ResidencyPartitionRow,
  'lookup_capacity_domain_id'
> {
  policy_generation: number;
}

export interface ResourcePolicyRow {
  max_concurrent_provisioning: number;
  max_ready_spares: number;
  max_d1_resources: number;
  daily_d1_create_budget: number;
  target_account_count: number;
}

export interface ReadReplicationPolicyRow {
  desired_mode: 'enabled' | 'disabled';
  consistency_policy_version: number;
}

export type TenantShardCandidate = Omit<ControlTenantShardCapacityTarget, 'assignmentGeneration'>;

export interface DesiredWorkerInventoryRow {
  environment_id: string;
  worker_script_name: string;
  package_name: string;
  deployment_target: string;
  capability_manifest_digest: string;
  source_kind: 'core_manifest' | 'extension_manifest' | 'plugin_manifest';
  status: 'active';
}

export interface WorkerInventoryDriftFindingRow {
  finding_id: string;
  environment_id: string;
  worker_script_name: string;
  finding_kind: 'actual_only';
  severity: 'warning';
  review_state: 'unreviewed' | 'reviewed' | 'dismissed' | 'resolved';
  notification_state: 'pending' | 'acknowledged' | 'resolved';
  first_observed_at: number;
  last_observed_at: number;
  resolved_at: number | null;
  notified_at: number | null;
}

interface OperationRow {
  operation_id: string;
  environment_id: string;
  operation_kind: string;
  status: string;
  attempt_count: number;
  next_attempt_at: number | null;
  last_error_code: string | null;
  retry_budget_started_at?: number | null;
  created_at: number;
  updated_at: number;
  fencing_token: number;
}

interface OperatorRetryAuditRow {
  environment_id: string;
  operation_id: string | null;
  actor_id: string | null;
  resource_id: string | null;
  redacted_payload_json: string;
}

type OperatorMutationAuditRow = OperatorRetryAuditRow;

interface OperationStepRow {
  step_key: string;
  display_order: number;
  status: ControlProvisioningOperationStepSummary['status'];
  attempt_count: number;
  next_attempt_at: number | null;
  last_error_code: string | null;
  observed_resource_id: string | null;
  progress_current: number | null;
  progress_total: number | null;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

interface OperationActionAvailabilityRow {
  retry_create_d1: number;
  retry_apply_migrations: number;
  retry_reconcile_worker_bindings: number;
  restore_previous_settings: number;
  cancel_operation: number;
}

export interface ProvisioningLease {
  operation: ControlOperationView;
  ownerId: string;
  fencingToken: number;
}

interface PendingPlanRow {
  operation_id: string;
  desired_resource_id: string;
  shard_id: string;
  environment_id: string;
  environment_name: string;
  data_role: ProvisionedD1DataRole;
  residency_policy_id: string;
  residency_partition: string;
  lookup_capacity_domain_id: string | null;
  logical_shard_id: string;
  deterministic_name: string;
  binding_ref: string;
  ownership_fingerprint: string;
  provider_create_state: 'not_started' | 'issued' | 'identified';
  provider_create_updated_at?: number | null;
  provider_resource_id: string | null;
  provider_identity_checkpointed_at: number | null;
  jurisdiction: 'eu' | 'fedramp' | null;
  location_hint: 'wnam' | 'enam' | 'weur' | 'eeur' | 'apac' | 'oc' | null;
  desired_spec_json: string;
  idempotency_key: string;
  read_replication_mode: 'disabled' | 'auto' | 'enabled';
  isolation_mode: 'shared_pool' | 'dedicated_tenant';
  owner_tenant_id: string | null;
}

interface LowWatermarkRow {
  environment_id: string;
  resource_policy_json: string;
  tenant_id: string;
  data_role: TenantShardDataRole;
  residency_policy_id: string;
  residency_partition: string;
  allocation_scope: ControlTenantShardAllocationScope;
  owner_tenant_id: string | null;
  active_supply_count: number;
}

interface ActiveMigrationReleaseRow {
  stream_id: string;
  release_id: string;
  manifest_digest: string;
  manifest_object_key: string;
}

interface PendingMigrationRow {
  operation_id: string;
  desired_resource_id: string;
  shard_id: string;
  environment_id: string;
  provider_database_id: string;
  stream_id: 'core-d1' | 'pii-d1' | 'lookup-d1';
  release_id: string;
  manifest_digest: string;
  manifest_object_key: string;
  binding_ref: string;
  data_role: ProvisionedD1DataRole;
  residency_partition: string;
  generation: number;
}

interface StoredDriftFindingPayload {
  findingKind?: string;
  severity?: string;
  details?: unknown;
  firstObservedAt?: number;
  lastObservedAt?: number;
  resolvedAt?: number | null;
  notifiedAt?: number | null;
}

interface StoredDriftFindingDbRow {
  environment_id: string;
  inventory_key: string;
  service_name: string | null;
  finding_id: string | null;
  status: string;
  review_state: string | null;
  payload_json: string;
  created_at: number;
  updated_at: number;
}

interface StoredRouteStatePayload {
  targets?: unknown[];
  tenantLifecycleState?: string;
  tenantLifecycleGeneration?: number;
  quarantineDenyGeneration?: number;
  residencyPolicyId?: string;
  sourceOperationId?: string;
  createdAt?: number;
}

const DEFAULT_RESOURCE_POLICY: ResourcePolicyRow = {
  max_concurrent_provisioning: 2,
  max_ready_spares: 2,
  max_d1_resources: 1000,
  daily_d1_create_budget: 20,
  target_account_count: 100_000,
};

function parseNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function parsePositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

function parseResourcePolicyJson(raw: string | null | undefined): ResourcePolicyRow {
  if (!raw) return { ...DEFAULT_RESOURCE_POLICY };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_RESOURCE_POLICY };
    }
    return {
      max_concurrent_provisioning: parseNonNegativeInt(
        parsed.maxConcurrentProvisioning ?? parsed.max_concurrent_provisioning,
        DEFAULT_RESOURCE_POLICY.max_concurrent_provisioning
      ),
      max_ready_spares: parseNonNegativeInt(
        parsed.maxReadySpares ?? parsed.max_ready_spares,
        DEFAULT_RESOURCE_POLICY.max_ready_spares
      ),
      max_d1_resources: parsePositiveInt(
        parsed.maxDbResources ?? parsed.max_d1_resources,
        DEFAULT_RESOURCE_POLICY.max_d1_resources
      ),
      daily_d1_create_budget: parseNonNegativeInt(
        parsed.dailyDbCreateBudget ?? parsed.daily_d1_create_budget,
        DEFAULT_RESOURCE_POLICY.daily_d1_create_budget
      ),
      target_account_count: parsePositiveInt(
        parsed.targetAccountCount ?? parsed.target_account_count,
        DEFAULT_RESOURCE_POLICY.target_account_count
      ),
    };
  } catch {
    return { ...DEFAULT_RESOURCE_POLICY };
  }
}

function parseDriftFindingPayload(raw: string | null | undefined): StoredDriftFindingPayload {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function notificationStateFromStatus(
  status: string
): WorkerInventoryDriftFindingRow['notification_state'] {
  if (status === 'acknowledged') return 'acknowledged';
  if (status === 'resolved') return 'resolved';
  return 'pending';
}

function driftFindingRowFromDb(row: StoredDriftFindingDbRow): WorkerInventoryDriftFindingRow {
  const payload = parseDriftFindingPayload(row.payload_json);
  const firstObservedAt =
    typeof payload.firstObservedAt === 'number' && Number.isSafeInteger(payload.firstObservedAt)
      ? payload.firstObservedAt
      : row.created_at;
  const lastObservedAt =
    typeof payload.lastObservedAt === 'number' && Number.isSafeInteger(payload.lastObservedAt)
      ? payload.lastObservedAt
      : row.updated_at;
  const resolvedAt =
    typeof payload.resolvedAt === 'number' && Number.isSafeInteger(payload.resolvedAt)
      ? payload.resolvedAt
      : null;
  const notifiedAt =
    typeof payload.notifiedAt === 'number' && Number.isSafeInteger(payload.notifiedAt)
      ? payload.notifiedAt
      : null;
  const workerScriptName =
    row.service_name ??
    (row.inventory_key.endsWith(':actual_only')
      ? row.inventory_key.slice(0, -':actual_only'.length)
      : row.inventory_key);
  const severity = (
    typeof payload.severity === 'string' && payload.severity.length > 0
      ? payload.severity
      : 'warning'
  ) as WorkerInventoryDriftFindingRow['severity'];
  const reviewState: WorkerInventoryDriftFindingRow['review_state'] =
    row.review_state === 'reviewed' ||
    row.review_state === 'dismissed' ||
    row.review_state === 'resolved'
      ? row.review_state
      : 'unreviewed';
  return {
    finding_id: row.finding_id ?? `drift:${row.environment_id}:actual_only:${workerScriptName}`,
    environment_id: row.environment_id,
    worker_script_name: workerScriptName,
    finding_kind: 'actual_only',
    severity,
    review_state: reviewState,
    notification_state: notificationStateFromStatus(row.status),
    first_observed_at: firstObservedAt,
    last_observed_at: lastObservedAt,
    resolved_at: resolvedAt,
    notified_at: notifiedAt,
  };
}

function parseRouteStatePayload(raw: string | null | undefined): StoredRouteStatePayload {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isolationModeForScope(
  scope: ControlTenantShardAllocationScope
): 'shared_pool' | 'dedicated_tenant' {
  return scope === 'tenant_exclusive' ? 'dedicated_tenant' : 'shared_pool';
}

function scopeForIsolationMode(mode: string): ControlTenantShardAllocationScope {
  return mode === 'dedicated_tenant' ? 'tenant_exclusive' : 'shared_pool';
}

export interface ControlRepository {
  getEnvironment(environmentId: string): Promise<EnvironmentRow | null>;
  getProvisioningAuthority?(environmentId: string): Promise<ProvisioningAuthorityRow | null>;
  resumeAutomaticBootstrapOperations?(environmentId: string, now: number): Promise<number>;
  markOperationAwaitingOperator?(operationId: string, now: number): Promise<ControlOperationView>;
  getResidencyPartition(
    environmentId: string,
    residencyPolicyId: string,
    residencyPartition: string
  ): Promise<ResidencyPartitionRow | null>;
  listTenantActiveResidencies?(
    environmentId: string,
    tenantId: string
  ): Promise<TenantActiveResidencyRow[]>;
  getResourcePolicy(environmentId: string): Promise<ResourcePolicyRow | null>;
  getTenantPlacementPolicy(
    environmentId: string,
    tenantId: string
  ): Promise<ControlTenantPlacementPolicy | null>;
  registerTenantPlacementPolicy(
    input: ControlTenantPlacementPolicyRegistrationRequest & { environmentId: string },
    now: number
  ): Promise<ControlTenantPlacementPolicy>;
  activateTenantPlacementPolicy(
    input: ControlTenantPlacementPolicyActivationRequest & { environmentId: string },
    now: number
  ): Promise<ControlTenantPlacementPolicy>;
  getReadReplicationPolicy(
    environmentId: string,
    dataRole: ProvisionedD1DataRole,
    residencyPartition: string
  ): Promise<ReadReplicationPolicyRow | null>;
  getActiveDesiredWorker(
    environmentId: string,
    workerScriptName: string
  ): Promise<DesiredWorkerInventoryRow | null>;
  createShardPlan(
    plan: TenantShardPlan,
    now: number,
    requestedByType: 'admin' | 'scheduler'
  ): Promise<ControlOperationView>;
  getOperation(operationId: string, environmentId?: string): Promise<ControlOperationView | null>;
  getReleaseMigrationRolloutStatus?(environmentId: string): Promise<ControlReleaseRolloutStatus>;
  retryReleaseMigrationRolloutTarget?(
    input: ControlReleaseRolloutRetryTargetRequest,
    environmentId: string,
    now: number
  ): Promise<ControlReleaseRolloutStatus>;
  getProvisioningOperation?(
    operationId: string,
    environmentId: string
  ): Promise<ControlProvisioningOperationDetail | null>;
  retryProvisioningOperationStep(
    input: ControlProvisioningOperationRetryRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail>;
  cancelProvisioningOperation(
    input: ControlProvisioningOperationCancelRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail>;
  restoreProvisioningOperationPreviousSettings(
    input: ControlProvisioningOperationRestoreRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail>;
  findEligibleTenantShard(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<ControlTenantShardCapacityTarget | null>;
  listActiveTenantShardTargets(input: {
    environmentId: string;
    tenantId: string;
    residencyPolicyId: string;
    residencyPartition: string;
  }): Promise<ControlTenantShardCapacityTarget[]>;
  listTenantDeletionLookupShards(
    environmentId: string
  ): Promise<ControlTenantDeletionLookupShardTarget[]>;
  listTenantDeletionShards(input: {
    environmentId: string;
    tenantId: string;
  }): Promise<ControlTenantDeletionShardTarget[]>;
  getTenantDeletionFinalization(input: {
    environmentId: string;
    tenantId: string;
    operationId: string;
  }): Promise<ControlTenantDeletionFinalization | null>;
  finalizeTenantDeletionControlState(
    input: {
      environmentId: string;
      tenantId: string;
      operationId: string;
    },
    now: number
  ): Promise<ControlTenantDeletionFinalization>;
  findAssignableTenantShard(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<TenantShardCandidate | null>;
  assignTenantShard(
    input: {
      environmentId: string;
      tenantId: string;
      dataRole: TenantShardDataRole;
      residencyPolicyId: string;
      residencyPartition: string;
      shardId: string;
      sourceOperationId: string;
    },
    now: number
  ): Promise<ControlTenantShardCapacityTarget>;
  hasTenantShardAssignment(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPartition: string;
  }): Promise<boolean>;
  findCapacityProvisioningOperation(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<ControlOperationView | null>;
  getActiveTenantShardSupplyCount(input: {
    environmentId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<number>;
  listPendingShardPlans(limit: number): Promise<TenantShardPlan[]>;
  listPendingMigrationPlans(limit: number): Promise<PendingMigrationPlan[]>;
  listLowWatermarkRequests(limit: number, environmentId?: string): Promise<LowWatermarkRequest[]>;
  getCapacityPlannerInput(
    environmentId: string,
    scope: ControlCapacityPlannerInput['scope'],
    tenantId: string | null
  ): Promise<Omit<ControlCapacityPlannerInput, 'profile'>>;
  tryStartProvisioning(
    operationId: string,
    ownerId: string,
    now: number
  ): Promise<ProvisioningLease | null>;
  reserveD1CreateBudget(lease: ProvisioningLease, now: number): Promise<boolean>;
  markD1CreateIssued(lease: ProvisioningLease, plan: TenantShardPlan, now: number): Promise<void>;
  markD1CreateDefinitelyRejected(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    now: number,
    expectedIssuedAt?: number
  ): Promise<void>;
  /** Reads the create checkpoint under the lease (owner and fencing token in the WHERE). */
  readD1CreateCheckpoint(
    lease: ProvisioningLease,
    plan: TenantShardPlan
  ): Promise<{
    providerCreateState: 'not_started' | 'issued' | 'identified';
    providerResourceId: string | null;
    providerCreateIssuedAt: number;
  } | null>;
  checkpointD1ProviderIdentity(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    databaseId: string,
    now: number
  ): Promise<void>;
  markDatabaseCreated(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    databaseId: string,
    observedReplicationMode: 'enabled' | 'disabled',
    now: number
  ): Promise<ControlOperationView>;
  tryStartMigration(
    operationId: string,
    ownerId: string,
    now: number
  ): Promise<ProvisioningLease | null>;
  markMigrationReady(
    lease: ProvisioningLease,
    plan: PendingMigrationPlan,
    result: {
      totalFiles: number;
      appliedFiles: number;
      skippedFiles: number;
      responseLossRecoveries: number;
      lastFilename: string;
    },
    now: number
  ): Promise<ControlOperationView>;
  markMigrationRetry(
    lease: ProvisioningLease,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void>;
  markMigrationBlocked(lease: ProvisioningLease, errorCode: string, now: number): Promise<void>;
  markOperationRetry(
    lease: ProvisioningLease,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void>;
  markOperationDeferredIfRunnable(
    operationId: string,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void>;
  markOperationBlocked(lease: ProvisioningLease, errorCode: string, now: number): Promise<void>;
}

async function deterministicOperationId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return `${prefix}_${hex.slice(0, 32)}`;
}

function operationView(row: OperationRow): ControlOperationView {
  return {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    operationKind: row.operation_kind,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    retryBudgetStartedAt: row.retry_budget_started_at ?? row.created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function provisioningAuthorityBlockStatements(
  db: D1Database,
  lease: ProvisioningLease,
  errorCode: string,
  now: number
): Array<ReturnType<D1Database['prepare']>> {
  if (errorCode !== 'cloudflare_d1_capability_rejected') return [];
  return [
    db
      .prepare(
        `UPDATE control_environments
            SET provisioning_capability_state = 'blocked',
                provisioning_token_management = 'none',
                provisioning_authority_json = '{}',
                provisioning_capability_checked_at = ?, updated_at = ?
          WHERE environment_id = ?
            AND automatic_provisioning_enabled = 1
            AND provisioning_token_ownership IN ('user', 'account')`
      )
      .bind(now, now, lease.operation.environmentId),
    db
      .prepare(
        `INSERT INTO control_audit_events (
           event_id, environment_id, operation_id, event_type, actor_type,
           resource_kind, resource_id, outcome, redacted_payload_json, created_at
         ) SELECT ?, environment_id, operation_id,
                  'control.provisioning.authority_blocked', 'reconciler',
                  'provisioning_authority', environment_id, 'blocked', ?, ?
             FROM control_operations
            WHERE operation_id = ? AND environment_id = ? AND fencing_token = ?
              AND EXISTS (
                SELECT 1 FROM control_environments environment
                 WHERE environment.environment_id = control_operations.environment_id
                   AND environment.provisioning_capability_state = 'blocked'
                   AND environment.provisioning_capability_checked_at = ?
              )
         ON CONFLICT (event_id) DO NOTHING`
      )
      .bind(
        `audit:${lease.operation.environmentId}:authority-blocked:${lease.fencingToken}`,
        JSON.stringify({ reason_code: errorCode }),
        now,
        lease.operation.operationId,
        lease.operation.environmentId,
        lease.fencingToken,
        now
      ),
  ];
}

function planFromPendingRow(row: PendingPlanRow): TenantShardPlan {
  let specJurisdiction: PendingPlanRow['jurisdiction'] = null;
  let specLocationHint: PendingPlanRow['location_hint'] = null;
  let specReplication: 'enabled' | 'disabled' | null = null;
  if (row.desired_spec_json) {
    try {
      const parsed = JSON.parse(row.desired_spec_json) as Record<string, unknown>;
      if (parsed.jurisdiction === 'eu' || parsed.jurisdiction === 'fedramp') {
        specJurisdiction = parsed.jurisdiction;
      }
      if (
        parsed.location_hint === 'wnam' ||
        parsed.location_hint === 'enam' ||
        parsed.location_hint === 'weur' ||
        parsed.location_hint === 'eeur' ||
        parsed.location_hint === 'apac' ||
        parsed.location_hint === 'oc'
      ) {
        specLocationHint = parsed.location_hint;
      }
      if (
        parsed.read_replication_mode === 'enabled' ||
        parsed.read_replication_mode === 'disabled'
      ) {
        specReplication = parsed.read_replication_mode;
      }
    } catch {
      // Ignore malformed desired_spec_json fallback.
    }
  }
  const jurisdiction = row.jurisdiction ?? specJurisdiction;
  const locationHint = row.location_hint ?? specLocationHint;
  const readReplicationMode: 'enabled' | 'disabled' =
    specReplication ??
    (row.read_replication_mode === 'auto' || row.read_replication_mode === 'enabled'
      ? 'enabled'
      : 'disabled');

  return {
    operationId: row.operation_id,
    desiredResourceId: row.desired_resource_id,
    shardId: row.shard_id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    dataRole: row.data_role,
    residencyPolicyId: row.residency_policy_id,
    residencyPartition: row.residency_partition,
    lookupCapacityDomainId: row.lookup_capacity_domain_id,
    logicalShardId: row.logical_shard_id,
    databaseName: row.deterministic_name,
    bindingRef: row.binding_ref,
    ownershipFingerprint: row.ownership_fingerprint,
    providerCreateState: row.provider_create_state,
    providerCreateIssuedAt: row.provider_create_updated_at ?? null,
    providerResourceId: row.provider_resource_id,
    providerIdentityCheckpointedAt: row.provider_identity_checkpointed_at,
    allocationScope: scopeForIsolationMode(row.isolation_mode),
    ownerTenantId: row.owner_tenant_id,
    jurisdiction: jurisdiction ?? undefined,
    locationHint: locationHint ?? undefined,
    idempotencyKey: row.idempotency_key,
    readReplicationMode,
    migrationStreamId: migrationStreamIdForControlDataRole(row.data_role),
  };
}

export class D1ControlRepository implements ControlRepository {
  constructor(private readonly db: D1Database) {}

  async listAccountDirectorySourceShards(
    environmentId: string,
    afterShardId: string | null,
    limit: number
  ): Promise<ControlAccountDirectorySourceShard[]> {
    const rows = await this.listAccountRouteSourceShards(
      environmentId,
      'tenant_core/users',
      afterShardId,
      limit
    );
    return rows.map(({ dataRole: _dataRole, ...row }) => row);
  }

  async listAccountRouteSourceShards(
    environmentId: string,
    dataRole: ControlAccountDataRole,
    afterShardId: string | null,
    limit: number
  ): Promise<ControlAccountRouteSourceShard[]> {
    if (dataRole !== 'tenant_core/users' && dataRole !== 'tenant_pii') {
      throw new Error('invalid_account_route_source_role');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('invalid_account_directory_source_limit');
    }
    const result = await this.db
      .prepare(
        `SELECT shard_id, binding_ref, residency_partition, generation
           FROM control_tenant_shards
          WHERE environment_id = ? AND data_role = ?
            AND status = 'active' AND (? IS NULL OR shard_id > ?)
          ORDER BY shard_id LIMIT ?`
      )
      .bind(environmentId, dataRole, afterShardId, afterShardId, limit)
      .all<{
        shard_id: string;
        binding_ref: string;
        residency_partition: string;
        generation: number;
      }>();
    return result.results.map((row) => ({
      dataRole,
      shardId: row.shard_id,
      bindingRef: row.binding_ref,
      residencyPartition: row.residency_partition,
      routeGeneration: row.generation,
    }));
  }

  getEnvironment(environmentId: string): Promise<EnvironmentRow | null> {
    return this.db
      .prepare(
        `SELECT environment_id, environment_name, lifecycle_state
           FROM control_environments
          WHERE environment_id = ? AND lifecycle_state IN ('creating', 'active')`
      )
      .bind(environmentId)
      .first<EnvironmentRow>();
  }

  async getProvisioningAuthority(environmentId: string): Promise<ProvisioningAuthorityRow | null> {
    const row = await this.db
      .prepare(
        `SELECT automatic_provisioning_enabled, provisioning_token_ownership,
                provisioning_capability_state
           FROM control_environments
          WHERE environment_id = ? AND lifecycle_state IN ('creating', 'active')`
      )
      .bind(environmentId)
      .first<{
        automatic_provisioning_enabled: number;
        provisioning_token_ownership: ProvisioningAuthorityRow['tokenOwnership'];
        provisioning_capability_state: ProvisioningAuthorityRow['capabilityState'];
      }>();
    return row
      ? {
          automaticProvisioningEnabled: row.automatic_provisioning_enabled === 1,
          tokenOwnership: row.provisioning_token_ownership,
          capabilityState: row.provisioning_capability_state,
        }
      : null;
  }

  async hasReadyAutomaticProvisioning(): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS ready
           FROM control_environments
          WHERE lifecycle_state IN ('creating', 'active')
            AND automatic_provisioning_enabled = 1
            AND provisioning_token_ownership IN ('user', 'account')
            AND provisioning_capability_state = 'ready'
          LIMIT 1`
      )
      .first<{ ready: number }>();
    return row?.ready === 1;
  }

  async resumeAutomaticBootstrapOperations(environmentId: string, now: number): Promise<number> {
    const rows = await this.db
      .prepare(
        `SELECT operation_id
           FROM control_operations
          WHERE environment_id = ?
            AND operation_id LIKE 'op_bootstrap_%'
            AND operation_kind = 'provision_shard'
            AND requested_by_type = 'setup'
            AND requested_by_id = 'setup:init'
            AND status IN ('blocked', 'waiting_retry')
            AND (
              last_error_code = 'operator_action_required'
              OR status = 'waiting_retry'
            )
            AND EXISTS (
              SELECT 1 FROM control_environments env
               WHERE env.environment_id = control_operations.environment_id
                 AND env.bootstrap_handoff_state IN ('creating', 'pending_verification')
            )
          ORDER BY operation_id`
      )
      .bind(environmentId)
      .all<{ operation_id: string }>();
    if (rows.results.length === 0) return 0;

    // A Cron tick may have handed initial setup operations to the operator during the short
    // window before bootstrap credentials became ready. Move only those immutable bootstrap
    // operations back into the normal retry path once Automatic provisioning is available.
    await this.db.batch(
      rows.results.flatMap(({ operation_id }) => [
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'running', started_at = COALESCE(started_at, ?),
                    completed_at = NULL, next_attempt_at = NULL,
                    last_error_code = NULL, last_error_redacted = NULL,
                    lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
              WHERE operation_id = ? AND environment_id = ?
                AND status = 'blocked' AND last_error_code = 'operator_action_required'`
          )
          .bind(now, now, operation_id, environmentId),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'waiting_retry', started_at = NULL, updated_at = ?
              WHERE operation_id = ? AND environment_id = ? AND status = 'running'`
          )
          .bind(now, operation_id, environmentId),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', started_at = COALESCE(started_at, ?),
                    completed_at = NULL, next_attempt_at = NULL,
                    last_error_code = NULL, last_error_redacted = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step' AND status = 'blocked'
                AND last_error_code = 'operator_action_required'`
          )
          .bind(now, now, operation_id),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', started_at = COALESCE(started_at, ?),
                    completed_at = NULL, next_attempt_at = NULL,
                    last_error_code = NULL, last_error_redacted = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step' AND status = 'waiting_retry'`
          )
          .bind(now, now, operation_id),
      ])
    );
    return rows.results.length;
  }

  async markOperationAwaitingOperator(
    operationId: string,
    now: number
  ): Promise<ControlOperationView> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL,
                  last_error_code = 'operator_action_required',
                  last_error_redacted = 'Run setup to execute this provisioning operation.',
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL,
                  last_error_code = 'operator_action_required',
                  last_error_redacted = 'Run setup to execute this provisioning operation.',
                  updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT 'audit:' || operation_id || ':operator-action-required', environment_id,
                    operation_id, 'control.provisioning.operator_action_required', 'reconciler',
                    'provisioning_operation', operation_id, 'blocked',
                    '{"reason_code":"operator_action_required"}', ?
               FROM control_operations WHERE operation_id = ? AND status = 'blocked'
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(now, operationId),
    ]);
    const operation = await this.getOperation(operationId);
    if (!operation) throw new Error('control_operation_missing_after_operator_handoff');
    return operation;
  }

  async listActiveEnvironments(): Promise<EnvironmentRow[]> {
    const result = await this.db
      .prepare(
        `SELECT environment_id, environment_name, lifecycle_state
           FROM control_environments
          WHERE lifecycle_state IN ('creating', 'active')
          ORDER BY length(environment_name) DESC, environment_name`
      )
      .all<EnvironmentRow>();
    return result.results;
  }

  getResidencyPartition(
    environmentId: string,
    residencyPolicyId: string,
    residencyPartition: string
  ): Promise<ResidencyPartitionRow | null> {
    return this.db
      .prepare(
        `SELECT residency_policy_id, residency_partition,
                COALESCE(
                  lookup_capacity_domain_id,
                  'lookup:' || residency_policy_id || ':' || residency_partition
                ) AS lookup_capacity_domain_id,
                jurisdiction, location_hint
           FROM control_residency_partitions
          WHERE environment_id = ?
            AND residency_policy_id = ?
            AND residency_partition = ?
            AND status = 'active'`
      )
      .bind(environmentId, residencyPolicyId, residencyPartition)
      .first<ResidencyPartitionRow>();
  }

  async listTenantActiveResidencies(
    environmentId: string,
    tenantId: string
  ): Promise<TenantActiveResidencyRow[]> {
    const result = await this.db
      .prepare(
        `SELECT policy.residency_policy_id, allocation.residency_partition,
                partition.jurisdiction, partition.location_hint,
                policy.assignment_generation AS policy_generation
           FROM control_tenant_allocations allocation
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = allocation.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = allocation.tenant_id
            AND policy.state = 'active'
           JOIN control_residency_partitions partition
             ON partition.environment_id = allocation.environment_id
            AND partition.residency_policy_id = policy.residency_policy_id
            AND partition.residency_partition = allocation.residency_partition
            AND partition.status = 'active'
          WHERE allocation.environment_id = ?
            AND allocation.allocation_kind = 'tenant_default'
            AND allocation.tenant_id = ?
            AND allocation.reservation_state = 'committed'
          ORDER BY policy.residency_policy_id, allocation.residency_partition`
      )
      .bind(environmentId, tenantId)
      .all<TenantActiveResidencyRow>();
    return result.results;
  }

  async getResourcePolicy(environmentId: string): Promise<ResourcePolicyRow | null> {
    const row = await this.db
      .prepare(
        `SELECT resource_policy_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(environmentId)
      .first<{ resource_policy_json: string }>();
    if (!row) return null;
    return parseResourcePolicyJson(row.resource_policy_json);
  }

  async getTenantPlacementPolicy(
    environmentId: string,
    tenantId: string
  ): Promise<ControlTenantPlacementPolicy | null> {
    const row = await this.db
      .prepare(
        `SELECT policy.tenant_id, policy.isolation_policy,
                policy.assignment_generation AS policy_generation,
                policy.state AS policy_state,
                policy.last_error_code, policy.retired_at,
                policy.source_operation_id, policy.created_at, policy.updated_at,
                migration.operation_id AS migration_operation_id,
                migration.target_isolation_policy AS pending_isolation_policy
           FROM control_tenant_shard_assignments policy
           LEFT JOIN control_tenant_placement_migrations migration
             ON migration.environment_id = policy.environment_id
            AND migration.tenant_id = policy.tenant_id
            AND migration.state NOT IN ('completed', 'rolled_back')
          WHERE policy.environment_id = ?
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = ?`
      )
      .bind(environmentId, tenantId)
      .first<{
        tenant_id: string;
        isolation_policy: ControlTenantPlacementPolicy['isolationPolicy'];
        policy_generation: number;
        policy_state: string;
        last_error_code: string | null;
        retired_at: number | null;
        source_operation_id: string;
        created_at: number;
        updated_at: number;
        migration_operation_id: string | null;
        pending_isolation_policy: 'tenant_exclusive' | null;
      }>();
    if (!row) return null;
    const isRetired = row.retired_at !== null && row.last_error_code === 'tenant_deleted';
    const state = (
      isRetired ? 'retired' : row.policy_state
    ) as ControlTenantPlacementPolicy['state'];
    const hasPendingMigration = !isRetired && row.migration_operation_id !== null;
    return {
      tenantId: row.tenant_id,
      isolationPolicy: row.isolation_policy,
      policyGeneration: row.policy_generation,
      state,
      pendingIsolationPolicy: hasPendingMigration ? row.pending_isolation_policy : null,
      pendingPolicyGeneration: hasPendingMigration ? row.policy_generation + 1 : null,
      migrationOperationId: hasPendingMigration ? row.migration_operation_id : null,
      sourceOperationId: row.source_operation_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async registerTenantPlacementPolicy(
    input: ControlTenantPlacementPolicyRegistrationRequest & { environmentId: string },
    now: number
  ): Promise<ControlTenantPlacementPolicy> {
    const defaultPartition = await this.db
      .prepare(
        `SELECT residency_policy_id, residency_partition
           FROM control_residency_partitions
          WHERE environment_id = ? AND status = 'active'
          ORDER BY CASE
                     WHEN residency_policy_id = 'builtin:residency:default' THEN 0
                     WHEN residency_policy_id = 'default' THEN 1
                     ELSE 2
                   END,
                   residency_policy_id, residency_partition
          LIMIT 1`
      )
      .bind(input.environmentId)
      .first<{ residency_policy_id: string; residency_partition: string }>();
    const residencyPolicyId = defaultPartition?.residency_policy_id ?? 'builtin:residency:default';
    const residencyPartition = defaultPartition?.residency_partition ?? 'default';

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_tenant_shard_assignments (
             environment_id, record_kind, tenant_id, data_role, residency_partition,
             shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
             source_operation_id, idempotency_key, created_at, updated_at
           )
           SELECT ?, 'placement_policy', ?, '__policy__', ?, '__policy__', 1, 'provisioning',
                  ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM control_tenant_shard_assignments existing
               WHERE existing.environment_id = ?
                 AND existing.record_kind = 'placement_policy'
                 AND (existing.tenant_id = ? OR existing.idempotency_key = ?)
            )`
        )
        .bind(
          input.environmentId,
          input.tenantId,
          residencyPartition,
          input.isolationPolicy,
          residencyPolicyId,
          input.sourceOperationId,
          input.idempotencyKey,
          now,
          now,
          input.environmentId,
          input.tenantId,
          input.idempotencyKey
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, event_type, actor_type, resource_kind,
             resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, 'control.tenant_placement.registered', 'ar-management',
                    'tenant_placement_policy', ?, 'succeeded', ?, ?
              WHERE EXISTS (
                SELECT 1 FROM control_tenant_shard_assignments
                 WHERE environment_id = ?
                   AND record_kind = 'placement_policy'
                   AND tenant_id = ?
                   AND isolation_policy = ?
                   AND source_operation_id = ?
                   AND idempotency_key = ?
              )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:tenant-placement:${input.environmentId}:${input.tenantId}`,
          input.environmentId,
          input.tenantId,
          JSON.stringify({
            isolation_policy: input.isolationPolicy,
          }),
          now,
          input.environmentId,
          input.tenantId,
          input.isolationPolicy,
          input.sourceOperationId,
          input.idempotencyKey
        ),
    ]);
    const row = await this.db
      .prepare(
        `SELECT tenant_id, isolation_policy, assignment_generation AS policy_generation,
                state AS policy_state, last_error_code, retired_at,
                source_operation_id, idempotency_key, created_at, updated_at
           FROM control_tenant_shard_assignments
          WHERE environment_id = ?
            AND record_kind = 'placement_policy'
            AND (tenant_id = ? OR idempotency_key = ?)`
      )
      .bind(input.environmentId, input.tenantId, input.idempotencyKey)
      .first<{
        tenant_id: string;
        isolation_policy: ControlTenantPlacementPolicy['isolationPolicy'];
        policy_generation: number;
        policy_state: string;
        last_error_code: string | null;
        retired_at: number | null;
        source_operation_id: string;
        idempotency_key: string;
        created_at: number;
        updated_at: number;
      }>();
    if (
      !row ||
      row.tenant_id !== input.tenantId ||
      row.isolation_policy !== input.isolationPolicy ||
      row.source_operation_id !== input.sourceOperationId ||
      row.idempotency_key !== input.idempotencyKey
    ) {
      throw new Error('control_tenant_placement_policy_conflict');
    }
    const isRetired = row.retired_at !== null && row.last_error_code === 'tenant_deleted';
    return {
      tenantId: row.tenant_id,
      isolationPolicy: row.isolation_policy,
      policyGeneration: row.policy_generation,
      state: (isRetired ? 'retired' : row.policy_state) as ControlTenantPlacementPolicy['state'],
      pendingIsolationPolicy: null,
      pendingPolicyGeneration: null,
      migrationOperationId: null,
      sourceOperationId: row.source_operation_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async activateTenantPlacementPolicy(
    input: ControlTenantPlacementPolicyActivationRequest & { environmentId: string },
    now: number
  ): Promise<ControlTenantPlacementPolicy> {
    const policyBeforeActivation = await this.getTenantPlacementPolicy(
      input.environmentId,
      input.tenantId
    );
    const assignments = await this.db
      .prepare(
        `SELECT assignment.data_role, assignment.shard_id, assignment.residency_policy_id,
                assignment.residency_partition, shard.binding_ref, shard.generation
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards shard
             ON shard.environment_id = assignment.environment_id
            AND shard.shard_id = assignment.shard_id
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.state = 'active'
            AND shard.status IN ('ready', 'active')
          ORDER BY assignment.data_role, assignment.residency_partition, assignment.shard_id`
      )
      .bind(input.environmentId, input.tenantId)
      .all<{
        data_role: ControlTenantRuntimeRouteObservation['targets'][number]['dataRole'];
        shard_id: string;
        residency_policy_id: string;
        residency_partition: string;
        binding_ref: string;
        generation: number;
      }>();
    const expected = assignments.results;
    const observed = [...input.runtimeRoute.targets].sort((left, right) =>
      `${left.dataRole}\0${left.shardId}`.localeCompare(`${right.dataRole}\0${right.shardId}`)
    );
    const residencyPolicies = new Set(expected.map((entry) => entry.residency_policy_id));
    if (
      expected.length < 3 ||
      expected.length !== observed.length ||
      residencyPolicies.size !== 1 ||
      expected.some((entry, index) => {
        const target = observed[index];
        return (
          !target ||
          target.dataRole !== entry.data_role ||
          target.shardId !== entry.shard_id ||
          target.bindingRef !== entry.binding_ref ||
          target.generation !== Number(entry.generation)
        );
      })
    ) {
      throw new Error('control_tenant_runtime_route_observation_mismatch');
    }
    const defaultRoute = await this.db
      .prepare(
        `SELECT route_generation FROM control_tenant_allocations
          WHERE environment_id = ?
            AND allocation_kind = 'tenant_default'
            AND tenant_id = ?
            AND reservation_state = 'committed'
          ORDER BY committed_at DESC LIMIT 1`
      )
      .bind(input.environmentId, input.tenantId)
      .first<{ route_generation: number }>();
    if (
      !defaultRoute ||
      Number(defaultRoute.route_generation) !== input.runtimeRoute.runtimeGeneration
    ) {
      throw new Error('control_tenant_runtime_route_generation_mismatch');
    }
    const expectedTargets = expected.map((entry) => ({
      dataRole: entry.data_role,
      residencyPartition: entry.residency_partition,
      shardId: entry.shard_id,
      bindingRef: entry.binding_ref,
      generation: Number(entry.generation),
    }));
    const expectedTargetsJson = JSON.stringify(expectedTargets);
    const referencedShardIds = `|${expected.map((entry) => entry.shard_id).join('|')}|`;
    const residencyPolicyId = expected[0]?.residency_policy_id;
    if (!residencyPolicyId) {
      throw new Error('control_tenant_runtime_route_observation_mismatch');
    }
    const payload = JSON.stringify({
      tenant_id: input.tenantId,
      source_operation_id: input.sourceOperationId,
      runtime_generation: input.runtimeRoute.runtimeGeneration,
      target_count: expected.length,
    });
    const routeObservationOperationId = await deterministicOperationId(
      'op_runtime_route',
      `${input.environmentId}\0${input.tenantId}\0${input.runtimeRoute.runtimeGeneration}`
    );
    const routePayloadJson = JSON.stringify({
      targets: expectedTargets,
      tenantLifecycleState: 'active',
      tenantLifecycleGeneration: 1,
      quarantineDenyGeneration: 0,
      residencyPolicyId,
      sourceOperationId: routeObservationOperationId,
      createdAt: now,
    });
    const registerObservation = this.db
      .prepare(
        `INSERT INTO control_operations (
           operation_id, environment_id, operation_kind, idempotency_key, status,
           requested_by_type, requested_by_id, attempt_count, created_at,
           started_at, completed_at, updated_at
         )
         SELECT ?, ?, 'tenant_runtime_route_observation', ?, 'succeeded',
                'admin', 'ar-management', 1, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM control_operations existing
             WHERE existing.operation_id = ?
                OR (existing.environment_id = ? AND existing.idempotency_key = ?)
          )`
      )
      .bind(
        routeObservationOperationId,
        input.environmentId,
        `tenant-runtime-route:${routeObservationOperationId}`,
        now,
        now,
        now,
        now,
        routeObservationOperationId,
        input.environmentId,
        `tenant-runtime-route:${routeObservationOperationId}`
      );
    const activatePolicy = this.db
      .prepare(
        `UPDATE control_tenant_shard_assignments
            SET state = 'active', activated_at = COALESCE(activated_at, ?), updated_at = ?
          WHERE environment_id = ?
            AND record_kind = 'placement_policy'
            AND tenant_id = ?
            AND source_operation_id = ?
            AND state = 'provisioning'
            AND retired_at IS NULL`
      )
      .bind(now, now, input.environmentId, input.tenantId, input.sourceOperationId);
    const insertRoute = this.db
      .prepare(
        `INSERT INTO control_registry_publications (
           environment_id, publication_kind, subject_key, tenant_id,
           generation, secondary_generation, status, referenced_shard_ids,
           payload_json, updated_at
         )
         SELECT ?, 'tenant_route_state', ?, ?, ?, ?, 'active', ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM control_tenant_shard_assignments
             WHERE environment_id = ?
               AND record_kind = 'placement_policy'
               AND tenant_id = ?
               AND source_operation_id = ?
               AND state IN ('provisioning', 'active')
               AND retired_at IS NULL
          )
         ON CONFLICT (environment_id, publication_kind, subject_key) DO NOTHING`
      )
      .bind(
        input.environmentId,
        input.tenantId,
        input.tenantId,
        input.runtimeRoute.runtimeGeneration,
        input.runtimeRoute.registryPublicationGeneration,
        referencedShardIds,
        routePayloadJson,
        now,
        input.environmentId,
        input.tenantId,
        input.sourceOperationId
      );
    const insertAudit = this.db
      .prepare(
        `INSERT INTO control_audit_events (
           event_id, environment_id, event_type, actor_type, resource_kind,
           resource_id, outcome, redacted_payload_json, created_at
         ) SELECT ?, ?, 'control.tenant_placement.activated', 'ar-management',
                  'tenant_placement_policy', ?, 'succeeded', ?, ?
            WHERE EXISTS (
              SELECT 1 FROM control_tenant_shard_assignments
               WHERE environment_id = ?
                 AND record_kind = 'placement_policy'
                 AND tenant_id = ?
                 AND source_operation_id = ?
                 AND state = 'active'
                 AND retired_at IS NULL
            ) AND EXISTS (
              SELECT 1 FROM control_registry_publications
               WHERE environment_id = ?
                 AND publication_kind = 'tenant_route_state'
                 AND subject_key = ?
                 AND status = 'active'
            )
         ON CONFLICT (event_id) DO NOTHING`
      )
      .bind(
        `audit:tenant-placement-activation:${input.environmentId}:${input.idempotencyKey}`,
        input.environmentId,
        input.tenantId,
        payload,
        now,
        input.environmentId,
        input.tenantId,
        input.sourceOperationId,
        input.environmentId,
        input.tenantId
      );
    if (
      policyBeforeActivation?.state === 'active' &&
      policyBeforeActivation.sourceOperationId === input.sourceOperationId
    ) {
      await registerObservation.run();
      await insertRoute.run();
      await insertAudit.run();
    } else {
      await this.db.batch([registerObservation, activatePolicy, insertRoute, insertAudit]);
    }
    const policy = await this.getTenantPlacementPolicy(input.environmentId, input.tenantId);
    if (
      !policy ||
      policy.state !== 'active' ||
      policy.sourceOperationId !== input.sourceOperationId
    ) {
      throw new Error('control_tenant_placement_policy_activation_conflict');
    }
    const route = await this.db
      .prepare(
        `SELECT generation, secondary_generation, status, payload_json
           FROM control_registry_publications
          WHERE environment_id = ?
            AND publication_kind = 'tenant_route_state'
            AND subject_key = ?`
      )
      .bind(input.environmentId, input.tenantId)
      .first<{
        generation: number;
        secondary_generation: number | null;
        status: string;
        payload_json: string;
      }>();
    if (!route) {
      throw new Error('control_tenant_runtime_route_observation_conflict');
    }
    const routePayload = parseRouteStatePayload(route.payload_json);
    const sourceOpId =
      typeof routePayload.sourceOperationId === 'string'
        ? routePayload.sourceOperationId
        : routeObservationOperationId;
    const sourceOp = await this.db
      .prepare(
        `SELECT 1 AS valid
           FROM control_operations
          WHERE operation_id = ?
            AND environment_id = ?
            AND operation_kind = 'tenant_runtime_route_observation'
            AND status = 'succeeded'`
      )
      .bind(sourceOpId, input.environmentId)
      .first<{ valid: number }>();
    const recordedLifecycleState = routePayload.tenantLifecycleState ?? 'active';
    const recordedResidencyPolicyId = routePayload.residencyPolicyId ?? residencyPolicyId;
    const recordedTargetsJson = JSON.stringify(
      Array.isArray(routePayload.targets) ? routePayload.targets : []
    );
    if (
      Number(route.generation) !== input.runtimeRoute.runtimeGeneration ||
      Number(route.secondary_generation) !== input.runtimeRoute.registryPublicationGeneration ||
      recordedLifecycleState !== input.runtimeRoute.tenantLifecycleState ||
      route.status !== input.runtimeRoute.routeStatus ||
      recordedResidencyPolicyId !== residencyPolicyId ||
      recordedTargetsJson !== expectedTargetsJson ||
      sourceOp?.valid !== 1
    ) {
      throw new Error('control_tenant_runtime_route_observation_conflict');
    }
    return policy;
  }

  async getReadReplicationPolicy(
    environmentId: string,
    dataRole: ProvisionedD1DataRole,
    residencyPartition: string
  ): Promise<ReadReplicationPolicyRow | null> {
    const row = await this.db
      .prepare(
        `SELECT read_replication_policies_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(environmentId)
      .first<{ read_replication_policies_json: string }>();
    if (!row?.read_replication_policies_json) return null;
    try {
      const parsed = JSON.parse(row.read_replication_policies_json) as Record<string, unknown>;
      const entry = parsed[`${dataRole}:${residencyPartition}`];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const record = entry as Record<string, unknown>;
      return {
        desired_mode: record.desiredMode === 'enabled' ? 'enabled' : 'disabled',
        consistency_policy_version: parsePositiveInt(record.consistencyPolicyVersion, 1),
      };
    } catch {
      return null;
    }
  }

  getActiveDesiredWorker(
    environmentId: string,
    workerScriptName: string
  ): Promise<DesiredWorkerInventoryRow | null> {
    return this.db
      .prepare(
        `SELECT environment_id, service_name AS worker_script_name, package_name,
                deployment_target, capability_manifest_digest, source_kind, status
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'service'
            AND inventory_key = ?
            AND status = 'active'`
      )
      .bind(environmentId, workerScriptName)
      .first<DesiredWorkerInventoryRow>();
  }

  async listActiveDesiredWorkerNames(environmentId: string): Promise<string[]> {
    const result = await this.db
      .prepare(
        `SELECT service_name AS worker_script_name
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'service'
            AND status = 'active'
          ORDER BY service_name`
      )
      .bind(environmentId)
      .all<{ worker_script_name: string }>();
    return result.results.map((row) => row.worker_script_name);
  }

  async recordActualOnlyWorkerFindings(
    environmentId: string,
    scriptNames: readonly string[],
    now: number
  ): Promise<void> {
    const uniqueNames = [...new Set(scriptNames)].sort();
    if (uniqueNames.length === 0) return;

    const existingRows = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ? AND record_kind = 'drift_finding'`
      )
      .bind(environmentId)
      .all<StoredDriftFindingDbRow>();
    const existingByKey = new Map(
      existingRows.results.map((row) => [row.inventory_key, row] as const)
    );

    await this.db.batch(
      uniqueNames.flatMap((scriptName) => {
        const inventoryKey = `${scriptName}:actual_only`;
        const defaultFindingId = `drift:${environmentId}:actual_only:${scriptName}`;
        const existing = existingByKey.get(inventoryKey);
        const existingPayload = existing ? parseDriftFindingPayload(existing.payload_json) : {};
        const isResolved = !existing || existing.review_state === 'resolved';
        const findingId = existing?.finding_id ?? defaultFindingId;
        const firstObservedAt = isResolved
          ? now
          : typeof existingPayload.firstObservedAt === 'number' &&
              Number.isSafeInteger(existingPayload.firstObservedAt)
            ? existingPayload.firstObservedAt
            : (existing?.created_at ?? now);
        const notifiedAt = isResolved
          ? null
          : typeof existingPayload.notifiedAt === 'number' &&
              Number.isSafeInteger(existingPayload.notifiedAt)
            ? existingPayload.notifiedAt
            : null;
        const payloadJson = JSON.stringify({
          findingKind: 'actual_only',
          severity: 'warning',
          details: { source: 'cloudflare_workers_list' },
          firstObservedAt,
          lastObservedAt: now,
          resolvedAt: null,
          notifiedAt,
        });

        return [
          this.db
            .prepare(
              `INSERT INTO control_audit_events (
                 event_id, environment_id, event_type, actor_type, resource_kind,
                 resource_id, outcome, redacted_payload_json, created_at
               )
               SELECT ?, ?, 'control.worker_inventory.actual_only', 'reconciler',
                      'worker_script', ?, 'blocked', ?, ?
                WHERE NOT EXISTS (
                  SELECT 1
                    FROM control_service_inventory
                   WHERE environment_id = ?
                     AND record_kind = 'drift_finding'
                     AND inventory_key = ?
                     AND review_state <> 'resolved'
                )
               ON CONFLICT (event_id) DO NOTHING`
            )
            .bind(
              `audit:${defaultFindingId}:${now}`,
              environmentId,
              scriptName,
              JSON.stringify({ finding_kind: 'actual_only', severity: 'warning' }),
              now,
              environmentId,
              inventoryKey
            ),
          this.db
            .prepare(
              `INSERT INTO control_service_inventory (
                 environment_id, record_kind, inventory_key, service_name, finding_id,
                 status, review_state, payload_json, created_at, updated_at
               ) VALUES (?, 'drift_finding', ?, ?, ?, 'open', 'unreviewed', ?, ?, ?)
               ON CONFLICT (environment_id, record_kind, inventory_key) DO UPDATE SET
                 status = CASE
                   WHEN control_service_inventory.status = 'resolved'
                     OR control_service_inventory.review_state = 'resolved'
                     THEN 'open'
                   ELSE control_service_inventory.status
                 END,
                 review_state = CASE
                   WHEN control_service_inventory.review_state = 'resolved'
                     THEN 'unreviewed'
                   ELSE control_service_inventory.review_state
                 END,
                 payload_json = excluded.payload_json,
                 created_at = CASE
                   WHEN control_service_inventory.review_state = 'resolved'
                     THEN excluded.created_at
                   ELSE control_service_inventory.created_at
                 END,
                 updated_at = excluded.updated_at`
            )
            .bind(
              environmentId,
              inventoryKey,
              scriptName,
              findingId,
              payloadJson,
              firstObservedAt,
              now
            ),
        ];
      })
    );
  }

  async resolveMissingActualOnlyWorkerFindings(
    environmentId: string,
    stillActualOnlyScriptNames: readonly string[],
    now: number
  ): Promise<void> {
    const keepSet = new Set(stillActualOnlyScriptNames);
    const existingRows = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'drift_finding'
            AND review_state <> 'resolved'`
      )
      .bind(environmentId)
      .all<StoredDriftFindingDbRow>();

    const toResolve = existingRows.results.filter((row) => {
      const payload = parseDriftFindingPayload(row.payload_json);
      const kind = payload.findingKind ?? 'actual_only';
      if (kind !== 'actual_only') return false;
      const scriptName =
        row.service_name ??
        (row.inventory_key.endsWith(':actual_only')
          ? row.inventory_key.slice(0, -':actual_only'.length)
          : row.inventory_key);
      return !keepSet.has(scriptName);
    });
    if (toResolve.length === 0) return;

    await this.db.batch(
      toResolve.map((row) => {
        const payload = parseDriftFindingPayload(row.payload_json);
        const updatedPayload = JSON.stringify({
          findingKind: payload.findingKind ?? 'actual_only',
          severity: payload.severity ?? 'warning',
          details: payload.details ?? { source: 'cloudflare_workers_list' },
          firstObservedAt: payload.firstObservedAt ?? row.created_at,
          lastObservedAt: payload.lastObservedAt ?? row.updated_at,
          resolvedAt: now,
          notifiedAt: payload.notifiedAt ?? null,
        });
        return this.db
          .prepare(
            `UPDATE control_service_inventory
                SET review_state = 'resolved', status = 'resolved',
                    payload_json = ?, updated_at = ?
              WHERE environment_id = ?
                AND record_kind = 'drift_finding'
                AND inventory_key = ?
                AND review_state <> 'resolved'`
          )
          .bind(updatedPayload, now, environmentId, row.inventory_key);
      })
    );
  }

  async listPendingWorkerInventoryDriftFindings(
    environmentId: string,
    limit: number
  ): Promise<WorkerInventoryDriftFindingRow[]> {
    if (!Number.isFinite(limit)) throw new Error('invalid_worker_inventory_drift_limit');
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const result = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'drift_finding'
            AND status = 'open'`
      )
      .bind(environmentId)
      .all<StoredDriftFindingDbRow>();
    return result.results
      .map(driftFindingRowFromDb)
      .sort((left, right) => {
        const leftSeverity = (left.severity as string) === 'critical' ? 0 : 1;
        const rightSeverity = (right.severity as string) === 'critical' ? 0 : 1;
        if (leftSeverity !== rightSeverity) return leftSeverity - rightSeverity;
        if (left.first_observed_at !== right.first_observed_at) {
          return left.first_observed_at - right.first_observed_at;
        }
        return left.finding_id.localeCompare(right.finding_id);
      })
      .slice(0, safeLimit);
  }

  async listWorkerInventoryDriftFindings(
    environmentId: string,
    limit: number
  ): Promise<WorkerInventoryDriftFindingRow[]> {
    if (!Number.isFinite(limit)) throw new Error('invalid_worker_inventory_drift_limit');
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const result = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'drift_finding'
            AND review_state <> 'resolved'`
      )
      .bind(environmentId)
      .all<StoredDriftFindingDbRow>();
    return result.results
      .map(driftFindingRowFromDb)
      .sort((left, right) => {
        const leftPriority = left.review_state === 'unreviewed' ? 0 : 1;
        const rightPriority = right.review_state === 'unreviewed' ? 0 : 1;
        if (leftPriority !== rightPriority) return leftPriority - rightPriority;
        if (left.first_observed_at !== right.first_observed_at) {
          return left.first_observed_at - right.first_observed_at;
        }
        return left.finding_id.localeCompare(right.finding_id);
      })
      .slice(0, safeLimit);
  }

  async reviewWorkerInventoryDriftFinding(
    environmentId: string,
    input: ControlWorkerInventoryDriftReviewRequest,
    now: number
  ): Promise<WorkerInventoryDriftFindingRow> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_service_inventory
              SET review_state = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'drift_finding'
              AND finding_id = ?
              AND review_state <> 'resolved'`
        )
        .bind(input.disposition, input.reviewedBy, now, now, environmentId, input.findingId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, ?, 'control.worker_inventory.reviewed', 'admin', ?,
                  'worker_script', service_name, 'succeeded', ?, ?
             FROM control_service_inventory
            WHERE environment_id = ?
              AND record_kind = 'drift_finding'
              AND finding_id = ?
              AND review_state = ?
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:drift-review:${environmentId}:${input.findingId}:${input.disposition}:${input.idempotencyKey}`,
          environmentId,
          input.reviewedBy,
          JSON.stringify({
            finding_id: input.findingId,
            disposition: input.disposition,
          }),
          now,
          environmentId,
          input.findingId,
          input.disposition
        ),
    ]);
    const row = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'drift_finding'
            AND finding_id = ?
            AND review_state = ?`
      )
      .bind(environmentId, input.findingId, input.disposition)
      .first<StoredDriftFindingDbRow>();
    if (!row) throw new Error('control_worker_inventory_drift_review_conflict');
    return driftFindingRowFromDb(row);
  }

  async acknowledgeWorkerInventoryDriftNotifications(
    environmentId: string,
    findingIds: readonly string[],
    now: number
  ): Promise<void> {
    const uniqueIds = [...new Set(findingIds)].sort();
    if (uniqueIds.length === 0) return;

    const existingRows = await this.db
      .prepare(
        `SELECT environment_id, inventory_key, service_name, finding_id, status,
                review_state, payload_json, created_at, updated_at
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'drift_finding'
            AND review_state <> 'resolved'
            AND status = 'open'`
      )
      .bind(environmentId)
      .all<StoredDriftFindingDbRow>();
    const targetIdSet = new Set(uniqueIds);
    const matching = existingRows.results.filter(
      (row) => row.finding_id !== null && targetIdSet.has(row.finding_id)
    );
    if (matching.length === 0) return;

    await this.db.batch(
      matching.map((row) => {
        const payload = parseDriftFindingPayload(row.payload_json);
        const updatedPayload = JSON.stringify({
          findingKind: payload.findingKind ?? 'actual_only',
          severity: payload.severity ?? 'warning',
          details: payload.details ?? { source: 'cloudflare_workers_list' },
          firstObservedAt: payload.firstObservedAt ?? row.created_at,
          lastObservedAt: payload.lastObservedAt ?? row.updated_at,
          resolvedAt: payload.resolvedAt ?? null,
          notifiedAt: now,
        });
        return this.db
          .prepare(
            `UPDATE control_service_inventory
                SET status = 'acknowledged', payload_json = ?, updated_at = ?
              WHERE environment_id = ?
                AND record_kind = 'drift_finding'
                AND finding_id = ?
                AND review_state <> 'resolved'
                AND status = 'open'`
          )
          .bind(updatedPayload, now, environmentId, row.finding_id);
      })
    );
  }

  async createShardPlan(
    plan: TenantShardPlan,
    now: number,
    requestedByType: 'admin' | 'scheduler'
  ): Promise<ControlOperationView> {
    const release = await this.db
      .prepare(
        `SELECT stream_id, release_id, manifest_digest, manifest_object_key
           FROM control_migration_release_catalog
          WHERE environment_id = ? AND stream_id = ? AND state = 'active'`
      )
      .bind(plan.environmentId, plan.migrationStreamId)
      .first<ActiveMigrationReleaseRow>();
    if (!release) throw new Error('control_active_migration_release_missing');

    const policy = await this.getResourcePolicy(plan.environmentId);
    if (policy) {
      const existingResourceCount = await this.db
        .prepare(
          `SELECT COUNT(*) AS count
             FROM control_resources
            WHERE environment_id = ?
              AND resource_class = 'managed'
              AND resource_kind = 'd1'
              AND desired_state = 'present'
              AND resource_id <> ?`
        )
        .bind(plan.environmentId, plan.desiredResourceId)
        .first<{ count: number }>();
      if ((existingResourceCount?.count ?? 0) >= policy.max_d1_resources) {
        const existingOp = await this.getOperationByIdempotency(
          plan.environmentId,
          plan.idempotencyKey
        );
        if (!existingOp || existingOp.operationId !== plan.operationId) {
          throw new Error('control_d1_resource_limit_exceeded');
        }
      }
    }

    const replicationModeDb = plan.readReplicationMode === 'enabled' ? 'auto' : 'disabled';
    const lookupDomainId =
      plan.lookupCapacityDomainId ?? `lookup:${plan.residencyPolicyId}:${plan.residencyPartition}`;
    const releasePinsJson = JSON.stringify([
      {
        streamId: release.stream_id,
        releaseId: release.release_id,
        manifestDigest: release.manifest_digest,
        pinnedAt: now,
      },
    ]);

    const inventoryInsert =
      plan.dataRole === 'lookup'
        ? this.db
            .prepare(
              `INSERT INTO control_lookup_shards (
                 lookup_shard_id, environment_id, residency_policy_id, residency_partition,
                 lookup_capacity_domain_id, binding_ref, desired_resource_id,
                 status, read_replication_mode, created_at, updated_at
               )
               SELECT ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?
                WHERE EXISTS (
                  SELECT 1 FROM control_resources r
                   WHERE r.resource_id = ? AND r.environment_id = ?
                )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_lookup_shards existing
                     WHERE existing.lookup_shard_id = ?
                        OR (existing.environment_id = ?
                            AND existing.residency_partition = ?
                            AND existing.binding_ref = ?)
                  )`
            )
            .bind(
              plan.shardId,
              plan.environmentId,
              plan.residencyPolicyId,
              plan.residencyPartition,
              lookupDomainId,
              plan.bindingRef,
              plan.desiredResourceId,
              replicationModeDb,
              now,
              now,
              plan.desiredResourceId,
              plan.environmentId,
              plan.shardId,
              plan.environmentId,
              plan.residencyPartition,
              plan.bindingRef
            )
        : this.db
            .prepare(
              `INSERT INTO control_tenant_shards (
                 shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
                 residency_policy_id, residency_partition, jurisdiction, location_hint,
                 generation, logical_shard_id, binding_ref, desired_resource_id,
                 status, read_replication_mode, created_at, updated_at
               )
               SELECT
                 ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 COALESCE(
                   (SELECT MAX(existing_gen.generation)
                      FROM control_tenant_shards existing_gen
                     WHERE existing_gen.environment_id = ?
                       AND existing_gen.data_role = ?
                       AND existing_gen.residency_partition = ?),
                   0
                 ) + 1,
                 ?, ?, ?, 'requested', ?, ?, ?
                WHERE EXISTS (
                  SELECT 1 FROM control_resources r
                   WHERE r.resource_id = ? AND r.environment_id = ?
                )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_tenant_shards existing
                     WHERE existing.shard_id = ?
                        OR (existing.environment_id = ? AND existing.binding_ref = ?)
                  )`
            )
            .bind(
              plan.shardId,
              plan.environmentId,
              plan.dataRole,
              isolationModeForScope(plan.allocationScope),
              plan.ownerTenantId,
              plan.residencyPolicyId,
              plan.residencyPartition,
              plan.jurisdiction ?? null,
              plan.locationHint ?? null,
              plan.environmentId,
              plan.dataRole,
              plan.residencyPartition,
              plan.logicalShardId,
              plan.bindingRef,
              plan.desiredResourceId,
              replicationModeDb,
              now,
              now,
              plan.desiredResourceId,
              plan.environmentId,
              plan.shardId,
              plan.environmentId,
              plan.bindingRef
            );

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, attempt_count, created_at, updated_at,
             release_id, release_stream_id, release_manifest_digest,
             release_pinned_at, release_pins_json
           )
           SELECT ?, ?, 'provision_shard', ?, 'queued', ?, 0, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM control_operations existing
               WHERE existing.operation_id = ?
                  OR (existing.environment_id = ? AND existing.idempotency_key = ?)
            )`
        )
        .bind(
          plan.operationId,
          plan.environmentId,
          plan.idempotencyKey,
          requestedByType,
          now,
          now,
          release.release_id,
          release.stream_id,
          release.manifest_digest,
          now,
          releasePinsJson,
          plan.operationId,
          plan.environmentId,
          plan.idempotencyKey
        ),
      ...(
        [
          ['create_d1', 10],
          ['apply_migrations', 20],
          ['reconcile_worker_bindings', 30],
          ['smoke_bindings', 40],
          ['stabilize_bindings', 50],
        ] as const
      ).map(([stepKey, order]) =>
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id,
               display_order, status, attempt_count, created_at, updated_at
             )
             SELECT ?, 'step', ?, ?, ?, 'queued', 0, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM control_operations op
                 WHERE op.operation_id = ? AND op.environment_id = ?
              )
             ON CONFLICT (operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            plan.operationId,
            stepKey,
            plan.environmentId,
            order,
            now,
            now,
            plan.operationId,
            plan.environmentId
          )
      ),
      this.db
        .prepare(
          `INSERT INTO control_resources (
             resource_id, environment_id, resource_class, resource_kind, logical_id,
             resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
             provisioning_state, origin_operation_id, desired_spec_json,
             migration_operation_id, migration_stream_id, migration_release_id,
             migration_manifest_digest, migration_state, migration_applied_file_count,
             created_at, updated_at
           )
           SELECT ?, ?, 'managed', 'd1', ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?,
                  'requested', 0, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = ? AND op.environment_id = ?
            )
              AND NOT EXISTS (
                SELECT 1 FROM control_resources existing
                 WHERE existing.resource_id = ?
                    OR (existing.environment_id = ?
                        AND existing.resource_class = 'managed'
                        AND (existing.deterministic_name = ?
                             OR (existing.resource_kind = 'd1' AND existing.logical_id = ?)))
              )`
        )
        .bind(
          plan.desiredResourceId,
          plan.environmentId,
          plan.logicalShardId,
          plan.allocationScope === 'tenant_exclusive' ? 'tenant' : 'platform',
          plan.ownerTenantId,
          plan.databaseName,
          plan.ownershipFingerprint,
          plan.operationId,
          JSON.stringify({
            data_role: plan.dataRole,
            residency_policy_id: plan.residencyPolicyId,
            residency_partition: plan.residencyPartition,
            lookup_capacity_domain_id: plan.lookupCapacityDomainId ?? undefined,
            jurisdiction: plan.jurisdiction,
            location_hint: plan.locationHint,
            read_replication_mode: plan.readReplicationMode,
            allocation_scope: plan.allocationScope,
            owner_tenant_id: plan.ownerTenantId,
          }),
          plan.operationId,
          release.stream_id,
          release.release_id,
          release.manifest_digest,
          now,
          now,
          plan.operationId,
          plan.environmentId,
          plan.desiredResourceId,
          plan.environmentId,
          plan.databaseName,
          plan.logicalShardId
        ),
      inventoryInsert,
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, ?, ?, 'control.shard.provision.requested', ?, 'd1', ?, 'attempted', ?, ?
            WHERE EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = ? AND op.environment_id = ?
            )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${plan.operationId}:requested`,
          plan.environmentId,
          plan.operationId,
          requestedByType,
          plan.desiredResourceId,
          JSON.stringify({
            data_role: plan.dataRole,
            residency_partition: plan.residencyPartition,
            allocation_scope: plan.allocationScope,
            owner_tenant_id: plan.ownerTenantId,
          }),
          now,
          plan.operationId,
          plan.environmentId
        ),
    ]);
    const operation = await this.getOperationByIdempotency(plan.environmentId, plan.idempotencyKey);
    if (!operation || operation.operationId !== plan.operationId) {
      throw new Error('control_operation_idempotency_conflict');
    }
    return operation;
  }

  async getOperation(
    operationId: string,
    environmentId?: string
  ): Promise<ControlOperationView | null> {
    const statement = environmentId
      ? this.db
          .prepare(
            `SELECT operation_id, environment_id, operation_kind, status, attempt_count,
                    next_attempt_at, last_error_code, retry_budget_started_at,
                    created_at, updated_at, fencing_token
               FROM control_operations
              WHERE operation_id = ? AND environment_id = ?`
          )
          .bind(operationId, environmentId)
      : this.db
          .prepare(
            `SELECT operation_id, environment_id, operation_kind, status, attempt_count,
                    next_attempt_at, last_error_code, retry_budget_started_at,
                    created_at, updated_at, fencing_token
               FROM control_operations
              WHERE operation_id = ?`
          )
          .bind(operationId);
    const row = await statement.first<OperationRow>();
    return row ? operationView(row) : null;
  }

  async getReleaseMigrationRolloutStatus(
    environmentId: string
  ): Promise<ControlReleaseRolloutStatus> {
    return readReleaseMigrationRolloutStatus(this.readPort(), environmentId);
  }

  /** A read-only port over this D1 database for the reads shared with other runtimes. */
  private readPort(): ControlReadPort {
    const db = this.db;
    return {
      queryOne: <T>(sql: string, params: unknown[]) =>
        db
          .prepare(sql)
          .bind(...params)
          .first<T>(),
      query: async <T>(sql: string, params: unknown[]) =>
        (
          await db
            .prepare(sql)
            .bind(...params)
            .all<T>()
        ).results,
    };
  }

  async retryReleaseMigrationRolloutTarget(
    input: ControlReleaseRolloutRetryTargetRequest,
    environmentId: string,
    now: number
  ): Promise<ControlReleaseRolloutStatus> {
    const eventId = `audit:${environmentId}:release-target-retry:${input.idempotencyKey}`;
    const payload = JSON.stringify({
      target_id: input.targetId,
      reason_code: input.reasonCode,
      idempotency_key: input.idempotencyKey,
      before: { operation_status: 'blocked', target_state: 'blocked' },
      after: { operation_status: 'running', target_state: 'queued' },
    });
    const existing = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorRetryAuditRow>();
    if (existing) {
      if (
        existing.environment_id !== environmentId ||
        existing.operation_id !== input.operationId ||
        existing.actor_id !== input.requestedById ||
        existing.resource_id !== input.targetId ||
        existing.redacted_payload_json !== payload
      ) {
        throw new Error('control_release_rollout_retry_conflict');
      }
      return this.getReleaseMigrationRolloutStatus(environmentId);
    }
    const auditGuard = `EXISTS (
      SELECT 1 FROM control_audit_events audit
       WHERE audit.event_id = ? AND audit.environment_id = ? AND audit.operation_id = ?
         AND audit.actor_id = ? AND audit.resource_id = ? AND audit.redacted_payload_json = ?
    )`;
    const auditGuardParams = [
      eventId,
      environmentId,
      input.operationId,
      input.requestedById,
      input.targetId,
      payload,
    ] as const;

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, operation.environment_id, operation.operation_id,
                  'control.release_migration.target_retry', 'admin', ?,
                  'release_migration_target', target.target_id, 'succeeded', ?, ?
             FROM control_operations operation
             JOIN control_release_migration_rollouts rollout
               ON rollout.operation_id = operation.operation_id
              AND rollout.environment_id = operation.environment_id
             JOIN control_release_migration_targets target
               ON target.operation_id = rollout.operation_id
            WHERE operation.operation_id = ? AND operation.environment_id = ?
              AND operation.operation_kind = 'release_migration_rollout'
              AND operation.status = 'blocked' AND rollout.handoff_state = 'blocked'
              AND COALESCE(operation.last_error_code, '') <> 'release_target_set_mismatch'
              AND target.target_id = ? AND target.state = 'blocked'
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          eventId,
          input.requestedById,
          payload,
          now,
          input.operationId,
          environmentId,
          input.targetId
        ),
      this.db
        .prepare(
          `UPDATE control_release_migration_targets
              SET state = 'queued', retry_budget_started_at = ?, next_attempt_at = NULL,
                  last_error_code = NULL, lease_owner = NULL, lease_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ? AND target_id = ? AND state = 'blocked'
              AND ${auditGuard}`
        )
        .bind(now, now, input.operationId, input.targetId, ...auditGuardParams),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  last_error_code = NULL, completed_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_managed_migrations'
              AND status = 'blocked'
              AND ${auditGuard}`
        )
        .bind(now, input.operationId, ...auditGuardParams),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', last_error_code = NULL, next_attempt_at = NULL,
                  completed_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND ${auditGuard}`
        )
        .bind(now, input.operationId, environmentId, ...auditGuardParams),
      this.db
        .prepare(
          `UPDATE control_release_migration_rollouts
              SET handoff_state = 'database_rollout', updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND handoff_state = 'blocked'
              AND ${auditGuard}`
        )
        .bind(now, input.operationId, environmentId, ...auditGuardParams),
    ]);
    const recorded = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorRetryAuditRow>();
    if (
      !recorded ||
      recorded.environment_id !== environmentId ||
      recorded.operation_id !== input.operationId ||
      recorded.actor_id !== input.requestedById ||
      recorded.resource_id !== input.targetId ||
      recorded.redacted_payload_json !== payload
    ) {
      throw new Error('control_release_rollout_retry_not_retryable');
    }
    return this.getReleaseMigrationRolloutStatus(environmentId);
  }

  async getProvisioningOperation(
    operationId: string,
    environmentId: string
  ): Promise<ControlProvisioningOperationDetail | null> {
    const operation = await this.getOperation(operationId, environmentId);
    if (!operation) return null;
    const [rows, availability] = await Promise.all([
      this.db
        .prepare(
          `SELECT target_key AS step_key, display_order, status, attempt_count, next_attempt_at,
                  last_error_code, observed_resource_id, progress_current, progress_total,
                  started_at, completed_at, updated_at
             FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'step'
            ORDER BY display_order, target_key`
        )
        .bind(operationId)
        .all<OperationStepRow>(),
      this.db
        .prepare(
          `SELECT
             CASE WHEN EXISTS (
               SELECT 1
                 FROM control_operations operation
                 JOIN control_operation_targets step
                   ON step.operation_id = operation.operation_id
                  AND step.target_kind = 'step'
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.operation_kind = 'provision_shard'
                  AND operation.status = 'blocked'
                  AND step.target_key = 'create_d1' AND step.status = 'blocked'
                  AND EXISTS (
                    SELECT 1 FROM control_resources desired
                     WHERE desired.origin_operation_id = operation.operation_id
                       AND desired.environment_id = operation.environment_id
                       AND desired.resource_class = 'managed'
                       AND desired.observed_resource_id IS NULL
                  )
             ) THEN 1 ELSE 0 END AS retry_create_d1,
             CASE WHEN EXISTS (
               SELECT 1
                 FROM control_operations operation
                 JOIN control_operation_targets step
                   ON step.operation_id = operation.operation_id
                  AND step.target_kind = 'step'
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.operation_kind = 'provision_shard'
                  AND operation.status = 'blocked'
                  AND step.target_key = 'apply_migrations' AND step.status = 'blocked'
                  AND EXISTS (
                    SELECT 1 FROM control_resources migration
                     WHERE migration.migration_operation_id = operation.operation_id
                       AND migration.environment_id = operation.environment_id
                       AND migration.resource_class = 'managed'
                       AND migration.provider_resource_id IS NOT NULL
                       AND migration.migration_state = 'blocked'
                  )
             ) THEN 1 ELSE 0 END AS retry_apply_migrations,
             CASE WHEN EXISTS (
               SELECT 1
                 FROM control_operations operation
                 JOIN control_operation_targets step
                   ON step.operation_id = operation.operation_id
                  AND step.target_kind = 'step'
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.operation_kind = 'provision_shard'
                  AND operation.status = 'blocked'
                  AND step.target_key = 'reconcile_worker_bindings'
                  AND step.status = 'blocked'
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
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets running_step
                     WHERE running_step.operation_id = operation.operation_id
                       AND running_step.target_kind = 'step'
                       AND running_step.status = 'running'
                  )
             ) THEN 1 ELSE 0 END AS retry_reconcile_worker_bindings,
             CASE WHEN EXISTS (
               SELECT 1
                 FROM control_operations operation
                 JOIN control_operation_targets binding
                   ON binding.operation_id = operation.operation_id
                  AND binding.environment_id = operation.environment_id
                  AND binding.target_kind = 'service_binding_reconciliation'
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.operation_kind = 'provision_shard'
                  AND operation.status = 'blocked'
                  AND binding.status = 'blocked'
                  AND binding.last_error_code = 'control_worker_rollback_failed'
                  AND binding.expected_source_version_id IS NOT NULL
                  AND binding.patch_result_version_id IS NOT NULL
                  AND binding.patch_result_deployment_id IS NOT NULL
                  AND binding.previous_restore_settings_json IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets conflicting
                     WHERE conflicting.operation_id = operation.operation_id
                       AND conflicting.target_kind = 'service_binding_reconciliation'
                       AND conflicting.status = 'blocked'
                       AND (
                         conflicting.last_error_code IS NULL
                         OR conflicting.last_error_code <> 'control_worker_rollback_failed'
                         OR conflicting.expected_source_version_id IS NULL
                         OR conflicting.patch_result_version_id IS NULL
                         OR conflicting.patch_result_deployment_id IS NULL
                         OR conflicting.previous_restore_settings_json IS NULL
                       )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets in_progress
                     WHERE in_progress.operation_id = operation.operation_id
                       AND in_progress.target_kind = 'service_binding_reconciliation'
                       AND in_progress.status NOT IN ('succeeded', 'rolled_back', 'blocked')
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets running_step
                     WHERE running_step.operation_id = operation.operation_id
                       AND running_step.target_kind = 'step'
                       AND running_step.status = 'running'
                  )
                  AND EXISTS (
                    SELECT 1 FROM control_operation_targets blocked_step
                     WHERE blocked_step.operation_id = operation.operation_id
                       AND blocked_step.target_kind = 'step'
                       AND blocked_step.target_key IN (
                         'reconcile_worker_bindings',
                         'smoke_bindings',
                         'stabilize_bindings'
                       )
                       AND blocked_step.status = 'blocked'
                  )
             ) THEN 1 ELSE 0 END AS restore_previous_settings,
             CASE WHEN EXISTS (
               SELECT 1
                 FROM control_operations operation
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.status = 'blocked'
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets running_step
                     WHERE running_step.operation_id = operation.operation_id
                       AND running_step.target_kind = 'step'
                       AND running_step.status = 'running'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = operation.environment_id
                       AND lease.lease_kind = 'service_deployment'
                       AND lease.operation_id = operation.operation_id
                  )
                  AND (
                    (
                      operation.operation_kind = 'provision_plugin_resources'
                      AND EXISTS (
                        SELECT 1 FROM control_resources resource
                         WHERE resource.origin_operation_id = operation.operation_id
                           AND resource.environment_id = operation.environment_id
                           AND resource.resource_class = 'plugin'
                           AND resource.provisioning_state IN (
                             'requested', 'pending', 'creating', 'provisioning',
                             'ready', 'active', 'failed'
                           )
                      )
                    ) OR (
                      operation.operation_kind = 'provision_shard'
                      AND EXISTS (
                        SELECT 1
                          FROM control_resources desired
                          JOIN control_tenant_shards shard
                            ON shard.desired_resource_id = desired.resource_id
                           AND shard.environment_id = operation.environment_id
                         WHERE desired.origin_operation_id = operation.operation_id
                           AND desired.environment_id = operation.environment_id
                           AND desired.resource_class = 'managed'
                           AND shard.status IN ('requested', 'provisioning', 'ready', 'failed')
                           AND NOT EXISTS (
                             SELECT 1 FROM control_operation_targets binding
                              WHERE binding.operation_id = operation.operation_id
                                AND binding.target_kind = 'service_binding_reconciliation'
                           )
                           AND NOT EXISTS (
                             SELECT 1 FROM control_tenant_allocations allocation
                              WHERE allocation.environment_id = operation.environment_id
                                AND allocation.shard_id = shard.shard_id
                                AND allocation.reservation_state IN ('reserved', 'committed')
                           )
                           AND NOT EXISTS (
                             SELECT 1 FROM control_registry_publications route
                              WHERE route.environment_id = operation.environment_id
                                AND route.publication_kind = 'tenant_route_state'
                                AND route.referenced_shard_ids LIKE '%|' || shard.shard_id || '|%'
                           )
                      )
                    )
                  )
             ) THEN 1 ELSE 0 END AS cancel_operation`
        )
        .bind(
          operationId,
          environmentId,
          operationId,
          environmentId,
          operationId,
          environmentId,
          operationId,
          environmentId,
          operationId,
          environmentId
        )
        .first<OperationActionAvailabilityRow>(),
    ]);
    if (!availability) throw new Error('control_operation_action_status_unavailable');
    const availableActions: ControlProvisioningOperationDetail['availableActions'] = [];
    if (Number(availability.retry_create_d1) === 1) availableActions.push('retry_create_d1');
    if (Number(availability.retry_apply_migrations) === 1) {
      availableActions.push('retry_apply_migrations');
    }
    if (Number(availability.retry_reconcile_worker_bindings) === 1) {
      availableActions.push('retry_reconcile_worker_bindings');
    }
    if (Number(availability.restore_previous_settings) === 1) {
      availableActions.push('restore_previous_settings');
    }
    if (Number(availability.cancel_operation) === 1) availableActions.push('cancel');
    return {
      operationId: operation.operationId,
      operationKind: operation.operationKind,
      status: operation.status as ControlProvisioningOperationDetail['status'],
      attemptCount: operation.attemptCount,
      nextAttemptAt: operation.nextAttemptAt,
      lastErrorCode: operation.lastErrorCode,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
      availableActions,
      steps: rows.results.map((row) => ({
        stepKey: row.step_key,
        displayOrder: row.display_order,
        status: row.status,
        attemptCount: row.attempt_count,
        nextAttemptAt: row.next_attempt_at,
        lastErrorCode: row.last_error_code,
        observedResourceId: row.observed_resource_id,
        progressCurrent: row.progress_current,
        progressTotal: row.progress_total,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        updatedAt: row.updated_at,
      })),
    };
  }

  async retryProvisioningOperationStep(
    input: ControlProvisioningOperationRetryRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail> {
    const eventId = `audit:${environmentId}:operator-retry:${input.idempotencyKey}`;
    const payload = JSON.stringify({
      step_key: input.stepKey,
      reason_code: input.reasonCode,
      idempotency_key: input.idempotencyKey,
      before: { operation_status: 'blocked', step_status: 'blocked' },
      after: { operation_status: 'running', step_status: 'running' },
    });
    const existing = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorRetryAuditRow>();
    if (existing) {
      if (
        existing.environment_id !== environmentId ||
        existing.operation_id !== input.operationId ||
        existing.actor_id !== input.requestedById ||
        existing.resource_id !== input.stepKey ||
        existing.redacted_payload_json !== payload
      ) {
        throw new Error('control_operation_retry_conflict');
      }
      const replay = await this.getProvisioningOperation(input.operationId, environmentId);
      if (!replay) throw new Error('control_operation_retry_conflict');
      return replay;
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, operation.environment_id, operation.operation_id,
                  'control.operation.retry_step', 'admin', ?, 'operation_step', step.target_key,
                  'succeeded', ?, ?
             FROM control_operations operation
             JOIN control_operation_targets step
               ON step.operation_id = operation.operation_id
              AND step.target_kind = 'step'
            WHERE operation.operation_id = ? AND operation.environment_id = ?
              AND operation.operation_kind = 'provision_shard'
              AND operation.status = 'blocked'
              AND step.target_key = ?
              AND step.status = 'blocked'
              AND (
                (step.target_key = 'create_d1' AND EXISTS (
                  SELECT 1 FROM control_resources desired
                   WHERE desired.origin_operation_id = operation.operation_id
                     AND desired.environment_id = operation.environment_id
                     AND desired.resource_class = 'managed'
                     AND desired.observed_resource_id IS NULL
                )) OR
                (step.target_key = 'apply_migrations' AND EXISTS (
                  SELECT 1 FROM control_resources migration
                   WHERE migration.migration_operation_id = operation.operation_id
                     AND migration.environment_id = operation.environment_id
                     AND migration.resource_class = 'managed'
                     AND migration.provider_resource_id IS NOT NULL
                     AND migration.migration_state = 'blocked'
                )) OR
                (step.target_key = 'reconcile_worker_bindings' AND EXISTS (
                  SELECT 1 FROM control_operation_targets binding
                   WHERE binding.operation_id = operation.operation_id
                     AND binding.target_kind = 'service_binding_reconciliation'
                     AND binding.status = 'blocked'
                     AND binding.last_error_code = 'control_worker_settings_request_rejected'
                     AND binding.expected_source_version_id IS NOT NULL
                     AND binding.previous_restore_settings_json IS NOT NULL
                     AND binding.patch_result_version_id IS NULL
                     AND binding.patch_result_deployment_id IS NULL
                ) AND NOT EXISTS (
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
                ))
              )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          eventId,
          input.requestedById,
          payload,
          now,
          input.operationId,
          environmentId,
          input.stepKey
        ),
      this.db
        .prepare(
          `DELETE FROM control_leases
            WHERE lease_kind = 'service_deployment'
              AND operation_id = ?
              AND ? = 'reconcile_worker_bindings'
              AND mutation_started = 1
              AND patch_result_version_id IS NULL
              AND patch_result_deployment_id IS NULL
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_leases.operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.operationId,
          input.stepKey,
          eventId,
          input.requestedById,
          input.stepKey,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'pending', expected_source_version_id = NULL,
                  previous_deployment_id = NULL, previous_restore_settings_json = NULL,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND ? = 'reconcile_worker_bindings'
              AND status = 'blocked'
              AND last_error_code = 'control_worker_settings_request_rejected'
              AND patch_result_version_id IS NULL
              AND patch_result_deployment_id IS NULL
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_operation_targets.operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          input.operationId,
          input.stepKey,
          eventId,
          input.requestedById,
          input.stepKey,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, lock_owner = NULL, lock_expires_at = ?,
                  retry_budget_started_at = ?, completed_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = control_operations.operation_id
                   AND audit.environment_id = control_operations.environment_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          now,
          now,
          input.operationId,
          environmentId,
          eventId,
          input.requestedById,
          input.stepKey,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, completed_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = ?
              AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_operation_targets.operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          input.operationId,
          input.stepKey,
          eventId,
          input.requestedById,
          input.stepKey,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_resources
              SET migration_state = 'waiting_retry', migration_last_error_code = NULL,
                  migration_completed_at = NULL, updated_at = ?
            WHERE migration_operation_id = ?
              AND resource_class = 'managed'
              AND migration_state = 'blocked'
              AND ? = 'apply_migrations'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_resources.migration_operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          input.operationId,
          input.stepKey,
          eventId,
          input.requestedById,
          input.stepKey,
          payload
        ),
    ]);

    const recorded = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorRetryAuditRow>();
    if (!recorded) throw new Error('control_operation_retry_not_retryable');
    if (
      recorded.environment_id !== environmentId ||
      recorded.operation_id !== input.operationId ||
      recorded.actor_id !== input.requestedById ||
      recorded.resource_id !== input.stepKey ||
      recorded.redacted_payload_json !== payload
    ) {
      throw new Error('control_operation_retry_conflict');
    }
    const operation = await this.getProvisioningOperation(input.operationId, environmentId);
    if (!operation || operation.status !== 'running') {
      throw new Error('control_operation_retry_conflict');
    }
    return operation;
  }

  async cancelProvisioningOperation(
    input: ControlProvisioningOperationCancelRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail> {
    const eventId = `audit:${environmentId}:operator-cancel:${input.idempotencyKey}`;
    const payload = JSON.stringify({
      reason_code: input.reasonCode,
      idempotency_key: input.idempotencyKey,
      before: { operation_status: 'blocked' },
      after: { operation_status: 'canceled' },
      retained_resources: true,
    });
    const existing = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorMutationAuditRow>();
    if (existing) {
      if (
        existing.environment_id !== environmentId ||
        existing.operation_id !== input.operationId ||
        existing.actor_id !== input.requestedById ||
        existing.resource_id !== input.operationId ||
        existing.redacted_payload_json !== payload
      ) {
        throw new Error('control_operation_cancel_conflict');
      }
      const replay = await this.getProvisioningOperation(input.operationId, environmentId);
      if (!replay) throw new Error('control_operation_cancel_conflict');
      return replay;
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, operation.environment_id, operation.operation_id,
                  'control.operation.cancel', 'admin', ?, 'operation', operation.operation_id,
                  'succeeded', ?, ?
             FROM control_operations operation
            WHERE operation.operation_id = ? AND operation.environment_id = ?
              AND operation.status = 'blocked'
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets running_step
                 WHERE running_step.operation_id = operation.operation_id
                   AND running_step.target_kind = 'step'
                   AND running_step.status = 'running'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = operation.environment_id
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.operation_id = operation.operation_id
              )
              AND (
                (
                  operation.operation_kind = 'provision_plugin_resources'
                  AND EXISTS (
                    SELECT 1 FROM control_resources resource
                     WHERE resource.origin_operation_id = operation.operation_id
                       AND resource.environment_id = operation.environment_id
                       AND resource.resource_class = 'plugin'
                       AND resource.provisioning_state IN (
                         'requested', 'pending', 'creating', 'provisioning',
                         'ready', 'active', 'failed'
                       )
                  )
                ) OR (
                  operation.operation_kind = 'provision_shard'
                  AND EXISTS (
                    SELECT 1
                      FROM control_resources desired
                      JOIN control_tenant_shards shard
                        ON shard.desired_resource_id = desired.resource_id
                       AND shard.environment_id = operation.environment_id
                     WHERE desired.origin_operation_id = operation.operation_id
                       AND desired.environment_id = operation.environment_id
                       AND desired.resource_class = 'managed'
                       AND shard.status IN ('requested', 'provisioning', 'ready', 'failed')
                       AND NOT EXISTS (
                         SELECT 1 FROM control_operation_targets binding
                          WHERE binding.operation_id = operation.operation_id
                            AND binding.target_kind = 'service_binding_reconciliation'
                       )
                       AND NOT EXISTS (
                         SELECT 1 FROM control_tenant_allocations allocation
                          WHERE allocation.environment_id = operation.environment_id
                            AND allocation.shard_id = shard.shard_id
                            AND allocation.reservation_state IN ('reserved', 'committed')
                       )
                       AND NOT EXISTS (
                         SELECT 1 FROM control_registry_publications route
                          WHERE route.environment_id = operation.environment_id
                            AND route.publication_kind = 'tenant_route_state'
                            AND route.referenced_shard_ids LIKE '%|' || shard.shard_id || '|%'
                       )
                  )
                )
              )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(eventId, input.requestedById, payload, now, input.operationId, environmentId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'canceled', next_attempt_at = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND status IN ('queued', 'waiting_retry', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_operation_targets.operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          now,
          input.operationId,
          eventId,
          input.requestedById,
          input.operationId,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'canceled', next_attempt_at = NULL, lock_owner = NULL,
                  lock_expires_at = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = control_operations.operation_id
                   AND audit.environment_id = control_operations.environment_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          now,
          input.operationId,
          environmentId,
          eventId,
          input.requestedById,
          input.operationId,
          payload
        ),
    ]);

    const recorded = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorMutationAuditRow>();
    if (!recorded) throw new Error('control_operation_cancel_not_allowed');
    if (
      recorded.environment_id !== environmentId ||
      recorded.operation_id !== input.operationId ||
      recorded.actor_id !== input.requestedById ||
      recorded.resource_id !== input.operationId ||
      recorded.redacted_payload_json !== payload
    ) {
      throw new Error('control_operation_cancel_conflict');
    }
    const operation = await this.getProvisioningOperation(input.operationId, environmentId);
    if (!operation || operation.status !== 'canceled') {
      throw new Error('control_operation_cancel_conflict');
    }
    return operation;
  }

  async restoreProvisioningOperationPreviousSettings(
    input: ControlProvisioningOperationRestoreRequest,
    environmentId: string,
    now: number
  ): Promise<ControlProvisioningOperationDetail> {
    const eventId = `audit:${environmentId}:operator-restore-settings:${input.idempotencyKey}`;
    const payload = JSON.stringify({
      reason_code: input.reasonCode,
      idempotency_key: input.idempotencyKey,
      before: { operation_status: 'blocked', binding_state: 'blocked' },
      after: { operation_status: 'running', binding_state: 'rollback_required' },
      provider_mutation: 'deferred_to_reconciler',
    });
    const existing = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorMutationAuditRow>();
    if (existing) {
      if (
        existing.environment_id !== environmentId ||
        existing.operation_id !== input.operationId ||
        existing.actor_id !== input.requestedById ||
        existing.resource_id !== input.operationId ||
        existing.redacted_payload_json !== payload
      ) {
        throw new Error('control_operation_restore_conflict');
      }
      const replay = await this.getProvisioningOperation(input.operationId, environmentId);
      if (!replay) throw new Error('control_operation_restore_conflict');
      return replay;
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, operation.environment_id, operation.operation_id,
                  'control.operation.restore_previous_settings', 'admin', ?,
                  'operation', operation.operation_id, 'succeeded', ?, ?
             FROM control_operations operation
            WHERE operation.operation_id = ? AND operation.environment_id = ?
              AND operation.operation_kind = 'provision_shard'
              AND operation.status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets binding
                 WHERE binding.operation_id = operation.operation_id
                   AND binding.environment_id = operation.environment_id
                   AND binding.target_kind = 'service_binding_reconciliation'
                   AND binding.status = 'blocked'
                   AND binding.last_error_code = 'control_worker_rollback_failed'
                   AND binding.expected_source_version_id IS NOT NULL
                   AND binding.patch_result_version_id IS NOT NULL
                   AND binding.patch_result_deployment_id IS NOT NULL
                   AND binding.previous_restore_settings_json IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets conflicting
                 WHERE conflicting.operation_id = operation.operation_id
                   AND conflicting.target_kind = 'service_binding_reconciliation'
                   AND conflicting.status = 'blocked'
                   AND (
                     conflicting.last_error_code IS NULL
                     OR conflicting.last_error_code <> 'control_worker_rollback_failed'
                     OR conflicting.expected_source_version_id IS NULL
                     OR conflicting.patch_result_version_id IS NULL
                     OR conflicting.patch_result_deployment_id IS NULL
                     OR conflicting.previous_restore_settings_json IS NULL
                   )
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets in_progress
                 WHERE in_progress.operation_id = operation.operation_id
                   AND in_progress.target_kind = 'service_binding_reconciliation'
                   AND in_progress.status NOT IN ('succeeded', 'rolled_back', 'blocked')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets running_step
                 WHERE running_step.operation_id = operation.operation_id
                   AND running_step.target_kind = 'step'
                   AND running_step.status = 'running'
              )
              AND EXISTS (
                SELECT 1 FROM control_operation_targets blocked_step
                 WHERE blocked_step.operation_id = operation.operation_id
                   AND blocked_step.target_kind = 'step'
                   AND blocked_step.target_key IN (
                     'reconcile_worker_bindings',
                     'smoke_bindings',
                     'stabilize_bindings'
                   )
                   AND blocked_step.status = 'blocked'
              )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(eventId, input.requestedById, payload, now, input.operationId, environmentId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'rollback_required',
                  last_error_code = 'control_worker_manual_restore_requested', updated_at = ?
            WHERE operation_id = ?
              AND environment_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND status = 'blocked'
              AND last_error_code = 'control_worker_rollback_failed'
              AND expected_source_version_id IS NOT NULL
              AND patch_result_version_id IS NOT NULL
              AND patch_result_deployment_id IS NOT NULL
              AND previous_restore_settings_json IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_operation_targets.operation_id
                   AND audit.environment_id = control_operation_targets.environment_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          input.operationId,
          environmentId,
          eventId,
          input.requestedById,
          input.operationId,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, completed_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key IN ('reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings')
              AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ?
                   AND audit.operation_id = control_operation_targets.operation_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(now, input.operationId, eventId, input.requestedById, input.operationId, payload),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  last_error_redacted = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  retry_budget_started_at = ?, completed_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = control_operations.operation_id
                   AND audit.environment_id = control_operations.environment_id
                   AND audit.actor_id = ? AND audit.resource_id = ?
                   AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          now,
          now,
          input.operationId,
          environmentId,
          eventId,
          input.requestedById,
          input.operationId,
          payload
        ),
    ]);

    const recorded = await this.db
      .prepare(
        `SELECT environment_id, operation_id, actor_id, resource_id, redacted_payload_json
           FROM control_audit_events
          WHERE event_id = ?`
      )
      .bind(eventId)
      .first<OperatorMutationAuditRow>();
    if (!recorded) throw new Error('control_operation_restore_not_allowed');
    if (
      recorded.environment_id !== environmentId ||
      recorded.operation_id !== input.operationId ||
      recorded.actor_id !== input.requestedById ||
      recorded.resource_id !== input.operationId ||
      recorded.redacted_payload_json !== payload
    ) {
      throw new Error('control_operation_restore_conflict');
    }
    const operation = await this.getProvisioningOperation(input.operationId, environmentId);
    if (!operation || operation.status !== 'running') {
      throw new Error('control_operation_restore_conflict');
    }
    return operation;
  }

  async findEligibleTenantShard(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<ControlTenantShardCapacityTarget | null> {
    const isolationMode = isolationModeForScope(input.allocationScope);
    const row = await this.db
      .prepare(
        `SELECT s.shard_id, s.data_role, s.residency_policy_id, s.residency_partition,
                s.generation, s.binding_ref, resource.provider_resource_id,
                resource.deterministic_name,
                CASE
                  WHEN s.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                  ELSE 'shared_pool'
                END AS allocation_scope,
                s.owner_tenant_id,
                assignment.assignment_generation
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards s
             ON s.shard_id = assignment.shard_id
            AND s.environment_id = assignment.environment_id
           JOIN control_resources resource
             ON resource.resource_id = s.desired_resource_id
            AND resource.environment_id = s.environment_id
            AND resource.resource_class = 'managed'
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.data_role = ?
            AND assignment.residency_policy_id = ?
            AND assignment.residency_partition = ?
            AND assignment.state = 'active'
            AND s.data_role = assignment.data_role
            AND s.residency_policy_id = ?
            AND s.residency_partition = ?
            AND s.isolation_mode = ?
            AND ((? = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND s.owner_tenant_id = ?))
            AND s.status = 'active'
            AND s.capacity_initialized = 1
            AND s.health_status = 'healthy'
            AND s.allocation_status = 'open'
            AND s.allocated_account_count < s.target_account_count
            AND resource.desired_state = 'present'
            AND resource.provisioning_state = 'ready'
            AND resource.provider_resource_id IS NOT NULL
            AND resource.observed_state = 'present'
          ORDER BY (1.0 * s.allocated_account_count / s.target_account_count),
                   s.allocated_account_count, s.shard_id
          LIMIT 1`
      )
      .bind(
        input.environmentId,
        input.tenantId,
        input.dataRole,
        input.residencyPolicyId,
        input.residencyPartition,
        input.residencyPolicyId,
        input.residencyPartition,
        isolationMode,
        input.allocationScope,
        input.allocationScope,
        input.ownerTenantId
      )
      .first<{
        shard_id: string;
        data_role: TenantShardDataRole;
        residency_policy_id: string;
        residency_partition: string;
        generation: number | string;
        binding_ref: string;
        provider_resource_id: string;
        deterministic_name: string;
        allocation_scope: ControlTenantShardAllocationScope;
        owner_tenant_id: string | null;
        assignment_generation: number | string;
      }>();
    if (!row) return null;
    const routeGeneration =
      typeof row.generation === 'number' ? row.generation : Number(row.generation);
    const assignmentGeneration =
      typeof row.assignment_generation === 'number'
        ? row.assignment_generation
        : Number(row.assignment_generation);
    if (
      !Number.isSafeInteger(routeGeneration) ||
      routeGeneration < 1 ||
      !Number.isSafeInteger(assignmentGeneration) ||
      assignmentGeneration < 1
    ) {
      throw new Error('control_tenant_shard_capacity_invalid');
    }
    return {
      shardId: row.shard_id,
      dataRole: row.data_role,
      residencyPolicyId: row.residency_policy_id,
      residencyPartition: row.residency_partition,
      routeGeneration,
      bindingRef: row.binding_ref,
      databaseId: row.provider_resource_id,
      databaseName: row.deterministic_name,
      allocationScope: row.allocation_scope,
      ownerTenantId: row.owner_tenant_id,
      assignmentGeneration,
    };
  }

  async listActiveTenantShardTargets(input: {
    environmentId: string;
    tenantId: string;
    residencyPolicyId: string;
    residencyPartition: string;
  }): Promise<ControlTenantShardCapacityTarget[]> {
    const rows = await this.db
      .prepare(
        `SELECT shard.shard_id, shard.data_role, shard.residency_policy_id,
                shard.residency_partition, shard.generation, shard.binding_ref,
                resource.provider_resource_id, resource.deterministic_name,
                CASE
                  WHEN shard.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                  ELSE 'shared_pool'
                END AS allocation_scope,
                shard.owner_tenant_id,
                assignment.assignment_generation
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards shard
             ON shard.environment_id = assignment.environment_id
            AND shard.shard_id = assignment.shard_id
           JOIN control_resources resource
             ON resource.environment_id = shard.environment_id
            AND resource.resource_id = shard.desired_resource_id
            AND resource.resource_class = 'managed'
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.residency_policy_id = ?
            AND assignment.residency_partition = ?
            AND assignment.state = 'active'
            AND shard.residency_policy_id = assignment.residency_policy_id
            AND shard.residency_partition = assignment.residency_partition
            AND shard.data_role = assignment.data_role
            AND shard.status = 'active'
            AND resource.desired_state = 'present'
            AND resource.provisioning_state = 'ready'
            AND resource.provider_resource_id IS NOT NULL
            AND resource.observed_state = 'present'
          ORDER BY shard.data_role, assignment.assignment_generation, shard.shard_id`
      )
      .bind(input.environmentId, input.tenantId, input.residencyPolicyId, input.residencyPartition)
      .all<{
        shard_id: string;
        data_role: TenantShardDataRole;
        residency_policy_id: string;
        residency_partition: string;
        generation: number | string;
        binding_ref: string;
        provider_resource_id: string;
        deterministic_name: string;
        allocation_scope: ControlTenantShardAllocationScope;
        owner_tenant_id: string | null;
        assignment_generation: number | string;
      }>();

    return rows.results.map((row) => {
      const routeGeneration = Number(row.generation);
      const assignmentGeneration = Number(row.assignment_generation);
      if (
        !Number.isSafeInteger(routeGeneration) ||
        routeGeneration < 1 ||
        !Number.isSafeInteger(assignmentGeneration) ||
        assignmentGeneration < 1
      ) {
        throw new Error('control_tenant_shard_assignment_invalid');
      }
      return {
        shardId: row.shard_id,
        dataRole: row.data_role,
        residencyPolicyId: row.residency_policy_id,
        residencyPartition: row.residency_partition,
        routeGeneration,
        bindingRef: row.binding_ref,
        databaseId: row.provider_resource_id,
        databaseName: row.deterministic_name,
        allocationScope: row.allocation_scope,
        ownerTenantId: row.owner_tenant_id,
        assignmentGeneration,
      };
    });
  }

  async listTenantDeletionLookupShards(
    environmentId: string
  ): Promise<ControlTenantDeletionLookupShardTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT lookup_shard_id, binding_ref, status
           FROM control_lookup_shards
          WHERE environment_id = ? AND status IN ('ready', 'active', 'draining')
          ORDER BY lookup_shard_id`
      )
      .bind(environmentId)
      .all<{
        lookup_shard_id: string;
        binding_ref: string;
        status: ControlTenantDeletionLookupShardTarget['status'];
      }>();
    return result.results.map((row) => ({
      lookupShardId: row.lookup_shard_id,
      bindingRef: row.binding_ref,
      status: row.status,
    }));
  }

  async listTenantDeletionShards(input: {
    environmentId: string;
    tenantId: string;
  }): Promise<ControlTenantDeletionShardTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT DISTINCT shard.shard_id, shard.data_role, shard.residency_policy_id,
                shard.residency_partition, shard.binding_ref, shard.status,
                CASE
                  WHEN shard.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                  ELSE 'shared_pool'
                END AS allocation_scope,
                shard.owner_tenant_id
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards shard
             ON shard.environment_id = assignment.environment_id
            AND shard.shard_id = assignment.shard_id
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.state = 'active'
            AND shard.data_role = assignment.data_role
            AND shard.residency_policy_id = assignment.residency_policy_id
            AND shard.residency_partition = assignment.residency_partition
            AND shard.status IN ('ready', 'active', 'draining')
          ORDER BY shard.data_role, shard.residency_partition, shard.shard_id`
      )
      .bind(input.environmentId, input.tenantId)
      .all<{
        shard_id: string;
        data_role: TenantShardDataRole;
        residency_policy_id: string;
        residency_partition: string;
        binding_ref: string;
        status: ControlTenantDeletionShardTarget['status'];
        allocation_scope: ControlTenantShardAllocationScope;
        owner_tenant_id: string | null;
      }>();
    return result.results.map((row) => ({
      shardId: row.shard_id,
      dataRole: row.data_role,
      residencyPolicyId: row.residency_policy_id,
      residencyPartition: row.residency_partition,
      bindingRef: row.binding_ref,
      status: row.status,
      allocationScope: row.allocation_scope,
      ownerTenantId: row.owner_tenant_id,
    }));
  }

  async getTenantDeletionFinalization(input: {
    environmentId: string;
    tenantId: string;
    operationId: string;
  }): Promise<ControlTenantDeletionFinalization | null> {
    const row = await this.db
      .prepare(
        `SELECT created_at
           FROM control_audit_events
          WHERE event_id = ? AND environment_id = ?
            AND event_type = 'control.tenant_deletion.finalized'
            AND resource_kind = 'tenant' AND resource_id = ? AND outcome = 'succeeded'`
      )
      .bind(
        `audit:tenant-deletion:${input.environmentId}:${input.operationId}`,
        input.environmentId,
        input.tenantId
      )
      .first<{ created_at: number }>();
    return row
      ? {
          environmentId: input.environmentId,
          tenantId: input.tenantId,
          operationId: input.operationId,
          state: 'finalized',
          finalizedAt: row.created_at,
        }
      : null;
  }

  async finalizeTenantDeletionControlState(
    input: {
      environmentId: string;
      tenantId: string;
      operationId: string;
    },
    now: number
  ): Promise<ControlTenantDeletionFinalization> {
    const eventId = `audit:tenant-deletion:${input.environmentId}:${input.operationId}`;
    const existingRoute = await this.db
      .prepare(
        `SELECT status, payload_json
           FROM control_registry_publications
          WHERE environment_id = ?
            AND publication_kind = 'tenant_route_state'
            AND subject_key = ?`
      )
      .bind(input.environmentId, input.tenantId)
      .first<{ status: string; payload_json: string }>();
    const existingRoutePayload = parseRouteStatePayload(existingRoute?.payload_json);
    const routeNeedsDisable =
      existingRoute !== null &&
      (existingRoute.status !== 'disabled' ||
        existingRoutePayload.tenantLifecycleState !== 'disabled');
    const disabledRoutePayloadJson = JSON.stringify({
      ...existingRoutePayload,
      tenantLifecycleState: 'disabled',
      tenantLifecycleGeneration:
        typeof existingRoutePayload.tenantLifecycleGeneration === 'number'
          ? existingRoutePayload.tenantLifecycleGeneration + 1
          : 2,
      quarantineDenyGeneration:
        typeof existingRoutePayload.quarantineDenyGeneration === 'number'
          ? existingRoutePayload.quarantineDenyGeneration + 1
          : 1,
    });

    const releaseSubquery = `(
      SELECT COUNT(*) FROM control_tenant_allocations allocation
       WHERE allocation.shard_id = control_tenant_shards.shard_id
         AND allocation.environment_id = ?
         AND allocation.tenant_id = ?
         AND allocation.reservation_state IN ('reserved', 'committed')
    )`;

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET allocated_account_count = CASE
                    WHEN allocated_account_count > ${releaseSubquery}
                    THEN allocated_account_count - ${releaseSubquery}
                    ELSE 0
                  END,
                  updated_at = ?
            WHERE environment_id = ?
              AND shard_id IN (
                SELECT shard_id FROM control_tenant_allocations
                 WHERE environment_id = ? AND tenant_id = ?
                   AND reservation_state IN ('reserved', 'committed')
              )`
        )
        .bind(
          input.environmentId,
          input.tenantId,
          input.environmentId,
          input.tenantId,
          now,
          input.environmentId,
          input.environmentId,
          input.tenantId
        ),
      this.db
        .prepare(
          `UPDATE control_tenant_allocations
              SET reservation_state = 'released',
                  released_at = COALESCE(released_at, ?),
                  updated_at = ?
            WHERE environment_id = ? AND tenant_id = ?
              AND reservation_state IN ('reserved', 'committed')`
        )
        .bind(now, now, input.environmentId, input.tenantId),
      this.db
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'retired',
                  is_write_primary = 0,
                  retired_at = COALESCE(retired_at, ?),
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'shard_assignment'
              AND tenant_id = ?
              AND state IN ('pending', 'active', 'draining')`
        )
        .bind(now, now, input.environmentId, input.tenantId),
      this.db
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'blocked',
                  last_error_code = 'tenant_deleted',
                  retired_at = COALESCE(retired_at, ?),
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'placement_policy'
              AND tenant_id = ?
              AND (retired_at IS NULL OR last_error_code IS NULL OR last_error_code <> 'tenant_deleted')`
        )
        .bind(now, now, input.environmentId, input.tenantId),
      ...(routeNeedsDisable
        ? [
            this.db
              .prepare(
                `UPDATE control_registry_publications
                    SET status = 'disabled',
                        generation = generation + 1,
                        referenced_shard_ids = '|',
                        payload_json = ?,
                        updated_at = ?
                  WHERE environment_id = ?
                    AND publication_kind = 'tenant_route_state'
                    AND subject_key = ?
                    AND status <> 'disabled'`
              )
              .bind(disabledRoutePayloadJson, now, input.environmentId, input.tenantId),
          ]
        : []),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, 'control.tenant_deletion.finalized', 'ar-management', ?,
                    'tenant', ?, 'succeeded', ?, ?
              WHERE EXISTS (
                SELECT 1 FROM control_tenant_shard_assignments
                 WHERE environment_id = ?
                   AND record_kind = 'placement_policy'
                   AND tenant_id = ?
                   AND state = 'blocked'
                   AND last_error_code = 'tenant_deleted'
                   AND retired_at IS NOT NULL
              )
                AND NOT EXISTS (
                  SELECT 1 FROM control_tenant_shard_assignments
                   WHERE environment_id = ?
                     AND record_kind = 'shard_assignment'
                     AND tenant_id = ?
                     AND state IN ('pending', 'active', 'draining')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM control_tenant_allocations
                   WHERE environment_id = ? AND tenant_id = ?
                     AND reservation_state IN ('reserved', 'committed')
                )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          eventId,
          input.environmentId,
          input.operationId,
          input.tenantId,
          JSON.stringify({ operation_id: input.operationId }),
          now,
          input.environmentId,
          input.tenantId,
          input.environmentId,
          input.tenantId,
          input.environmentId,
          input.tenantId
        ),
    ]);
    const result = await this.getTenantDeletionFinalization(input);
    if (!result) throw new Error('control_tenant_deletion_finalization_not_reflected');
    return result;
  }

  async findAssignableTenantShard(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<TenantShardCandidate | null> {
    const isolationMode = isolationModeForScope(input.allocationScope);
    const row = await this.db
      .prepare(
        `SELECT s.shard_id, s.data_role, s.residency_policy_id, s.residency_partition,
                s.generation, s.binding_ref, resource.provider_resource_id,
                resource.deterministic_name,
                CASE
                  WHEN s.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                  ELSE 'shared_pool'
                END AS allocation_scope,
                s.owner_tenant_id
           FROM control_tenant_shards s
           JOIN control_resources resource
             ON resource.resource_id = s.desired_resource_id
            AND resource.environment_id = s.environment_id
            AND resource.resource_class = 'managed'
          WHERE s.environment_id = ? AND s.data_role = ?
            AND s.residency_policy_id = ? AND s.residency_partition = ?
            AND s.isolation_mode = ?
            AND ((? = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND s.owner_tenant_id = ?))
            AND s.status = 'active'
            AND s.capacity_initialized = 1
            AND s.health_status = 'healthy'
            AND s.allocation_status = 'open'
            AND s.allocated_account_count < s.target_account_count
            AND resource.desired_state = 'present'
            AND resource.provisioning_state = 'ready'
            AND resource.provider_resource_id IS NOT NULL
            AND resource.observed_state = 'present'
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets q
               WHERE q.environment_id = s.environment_id
                 AND q.target_kind = 'shard_quarantine'
                 AND q.subject_id = s.shard_id
                 AND q.status NOT IN ('released', 'cleaned', 'aborted')
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_tenant_shard_assignments assignment
               WHERE assignment.environment_id = s.environment_id
                 AND assignment.record_kind = 'shard_assignment'
                 AND assignment.tenant_id = ?
                 AND assignment.data_role = s.data_role
                 AND assignment.residency_partition = s.residency_partition
                 AND assignment.shard_id = s.shard_id
                 AND assignment.state IN ('pending', 'active')
            )
          ORDER BY (1.0 * s.allocated_account_count / s.target_account_count),
                   s.allocated_account_count, s.shard_id
          LIMIT 1`
      )
      .bind(
        input.environmentId,
        input.dataRole,
        input.residencyPolicyId,
        input.residencyPartition,
        isolationMode,
        input.allocationScope,
        input.allocationScope,
        input.ownerTenantId,
        input.tenantId
      )
      .first<{
        shard_id: string;
        data_role: TenantShardDataRole;
        residency_policy_id: string;
        residency_partition: string;
        generation: number | string;
        binding_ref: string;
        provider_resource_id: string;
        deterministic_name: string;
        allocation_scope: ControlTenantShardAllocationScope;
        owner_tenant_id: string | null;
      }>();
    if (!row) return null;
    const routeGeneration =
      typeof row.generation === 'number' ? row.generation : Number(row.generation);
    if (!Number.isSafeInteger(routeGeneration) || routeGeneration < 1) {
      throw new Error('control_tenant_shard_capacity_invalid');
    }
    return {
      shardId: row.shard_id,
      dataRole: row.data_role,
      residencyPolicyId: row.residency_policy_id,
      residencyPartition: row.residency_partition,
      routeGeneration,
      bindingRef: row.binding_ref,
      databaseId: row.provider_resource_id,
      databaseName: row.deterministic_name,
      allocationScope: row.allocation_scope,
      ownerTenantId: row.owner_tenant_id,
    };
  }

  async assignTenantShard(
    input: {
      environmentId: string;
      tenantId: string;
      dataRole: TenantShardDataRole;
      residencyPolicyId: string;
      residencyPartition: string;
      shardId: string;
      sourceOperationId: string;
    },
    now: number
  ): Promise<ControlTenantShardCapacityTarget> {
    const policy = await this.getTenantPlacementPolicy(input.environmentId, input.tenantId);
    if (!policy) throw new Error('control_tenant_placement_policy_missing');
    const expectedIsolationMode = isolationModeForScope(policy.isolationPolicy);

    await this.db
      .prepare(
        `INSERT INTO control_tenant_shard_assignments (
           environment_id, record_kind, tenant_id, data_role, residency_partition,
           shard_id, assignment_generation, state, residency_policy_id,
           source_operation_id, is_write_primary, created_at, activated_at, updated_at
         )
         SELECT ?, 'shard_assignment', ?, ?, ?, shard.shard_id,
                COALESCE((
                  SELECT MAX(existing.assignment_generation) + 1
                    FROM control_tenant_shard_assignments existing
                   WHERE existing.environment_id = ?
                     AND existing.record_kind = 'shard_assignment'
                     AND existing.tenant_id = ?
                     AND existing.data_role = ?
                     AND existing.residency_partition = ?
                ), 1),
                'active', ?, ?,
                CASE WHEN NOT EXISTS (
                  SELECT 1 FROM control_tenant_shard_assignments primary_existing
                   WHERE primary_existing.environment_id = ?
                     AND primary_existing.record_kind = 'shard_assignment'
                     AND primary_existing.tenant_id = ?
                     AND primary_existing.data_role = ?
                     AND primary_existing.residency_partition = ?
                     AND primary_existing.state = 'active'
                     AND primary_existing.is_write_primary = 1
                ) THEN 1 ELSE 0 END,
                ?, ?, ?
           FROM control_tenant_shards shard
          WHERE shard.environment_id = ? AND shard.shard_id = ?
            AND shard.data_role = ? AND shard.residency_policy_id = ?
            AND shard.residency_partition = ? AND shard.status = 'active'
            AND shard.isolation_mode = ?
            AND ((? = 'shared_pool' AND shard.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND shard.owner_tenant_id = ?))
            AND shard.capacity_initialized = 1
            AND shard.health_status = 'healthy'
            AND shard.allocation_status = 'open'
            AND shard.allocated_account_count < shard.target_account_count
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets q
               WHERE q.environment_id = shard.environment_id
                 AND q.target_kind = 'shard_quarantine'
                 AND q.subject_id = shard.shard_id
                 AND q.status NOT IN ('released', 'cleaned', 'aborted')
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_tenant_shard_assignments dup
               WHERE dup.environment_id = shard.environment_id
                 AND dup.record_kind = 'shard_assignment'
                 AND dup.tenant_id = ?
                 AND dup.data_role = shard.data_role
                 AND dup.residency_partition = shard.residency_partition
                 AND dup.shard_id = shard.shard_id
                 AND dup.state IN ('pending', 'active')
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_tenant_shard_assignments assigned
                JOIN control_tenant_shards assigned_shard
                  ON assigned_shard.shard_id = assigned.shard_id
                 AND assigned_shard.environment_id = assigned.environment_id
               WHERE assigned.environment_id = ?
                 AND assigned.record_kind = 'shard_assignment'
                 AND assigned.tenant_id = ?
                 AND assigned.data_role = ?
                 AND assigned.residency_partition = ?
                 AND assigned.state = 'active'
                 AND assigned_shard.status = 'active'
                 AND assigned_shard.capacity_initialized = 1
                 AND assigned_shard.health_status = 'healthy'
                 AND assigned_shard.allocation_status = 'open'
                 AND (assigned_shard.target_account_count -
                      assigned_shard.allocated_account_count) * 5 >=
                     assigned_shard.target_account_count
            )
         ON CONFLICT (
           environment_id, record_kind, tenant_id, data_role,
           residency_partition, shard_id, assignment_generation
         ) DO NOTHING`
      )
      .bind(
        input.environmentId,
        input.tenantId,
        input.dataRole,
        input.residencyPartition,
        input.environmentId,
        input.tenantId,
        input.dataRole,
        input.residencyPartition,
        input.residencyPolicyId,
        input.sourceOperationId,
        input.environmentId,
        input.tenantId,
        input.dataRole,
        input.residencyPartition,
        now,
        now,
        now,
        input.environmentId,
        input.shardId,
        input.dataRole,
        input.residencyPolicyId,
        input.residencyPartition,
        expectedIsolationMode,
        policy.isolationPolicy,
        policy.isolationPolicy,
        input.tenantId,
        input.tenantId,
        input.environmentId,
        input.tenantId,
        input.dataRole,
        input.residencyPartition
      )
      .run();
    const reflected = await this.findEligibleTenantShard({
      environmentId: input.environmentId,
      tenantId: input.tenantId,
      dataRole: input.dataRole,
      residencyPolicyId: input.residencyPolicyId,
      residencyPartition: input.residencyPartition,
      allocationScope: policy.isolationPolicy,
      ownerTenantId: policy.isolationPolicy === 'tenant_exclusive' ? input.tenantId : null,
    });
    if (!reflected) throw new Error('control_tenant_shard_assignment_failed');
    return reflected;
  }

  async hasTenantShardAssignment(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPartition: string;
  }): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT shard_id FROM control_tenant_shard_assignments
          WHERE environment_id = ?
            AND record_kind = 'shard_assignment'
            AND tenant_id = ?
            AND data_role = ?
            AND residency_partition = ?
            AND state IN ('pending', 'active')
          LIMIT 1`
      )
      .bind(input.environmentId, input.tenantId, input.dataRole, input.residencyPartition)
      .first<{ shard_id: string }>();
    return row !== null;
  }

  async findCapacityProvisioningOperation(input: {
    environmentId: string;
    tenantId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<ControlOperationView | null> {
    const isolationMode = isolationModeForScope(input.allocationScope);
    const row = await this.db
      .prepare(
        `SELECT operation.operation_id, operation.environment_id, operation.operation_kind,
                operation.status, operation.attempt_count, operation.next_attempt_at,
                operation.last_error_code, operation.created_at, operation.updated_at,
                operation.fencing_token
           FROM control_tenant_shards shard
           JOIN control_resources desired
             ON desired.resource_id = shard.desired_resource_id
            AND desired.environment_id = shard.environment_id
            AND desired.resource_class = 'managed'
           JOIN control_operations operation
             ON operation.operation_id = desired.origin_operation_id
            AND operation.environment_id = shard.environment_id
          WHERE shard.environment_id = ? AND shard.data_role = ?
            AND shard.residency_policy_id = ? AND shard.residency_partition = ?
            AND shard.isolation_mode = ?
            AND ((? = 'shared_pool' AND shard.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND shard.owner_tenant_id = ?))
            AND shard.status IN ('requested', 'provisioning', 'ready')
            AND operation.status IN ('queued', 'running', 'waiting_retry', 'blocked')
          ORDER BY operation.created_at, operation.operation_id
          LIMIT 1`
      )
      .bind(
        input.environmentId,
        input.dataRole,
        input.residencyPolicyId,
        input.residencyPartition,
        isolationMode,
        input.allocationScope,
        input.allocationScope,
        input.ownerTenantId
      )
      .first<OperationRow>();
    return row ? operationView(row) : null;
  }

  async getActiveTenantShardSupplyCount(input: {
    environmentId: string;
    dataRole: TenantShardDataRole;
    residencyPolicyId: string;
    residencyPartition: string;
    allocationScope: ControlTenantShardAllocationScope;
    ownerTenantId: string | null;
  }): Promise<number> {
    const isolationMode = isolationModeForScope(input.allocationScope);
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS active_supply_count
           FROM control_tenant_shards shard
          WHERE shard.environment_id = ? AND shard.data_role = ?
            AND shard.residency_policy_id = ? AND shard.residency_partition = ?
            AND shard.isolation_mode = ?
            AND ((? = 'shared_pool' AND shard.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND shard.owner_tenant_id = ?))
            AND shard.status = 'active'`
      )
      .bind(
        input.environmentId,
        input.dataRole,
        input.residencyPolicyId,
        input.residencyPartition,
        isolationMode,
        input.allocationScope,
        input.allocationScope,
        input.ownerTenantId
      )
      .first<{ active_supply_count: number }>();
    return row?.active_supply_count ?? 0;
  }

  private async getOperationByIdempotency(
    environmentId: string,
    idempotencyKey: string
  ): Promise<ControlOperationView | null> {
    const row = await this.db
      .prepare(
        `SELECT operation_id, environment_id, operation_kind, status, attempt_count,
                next_attempt_at, last_error_code, retry_budget_started_at, created_at, updated_at,
                fencing_token
           FROM control_operations
          WHERE environment_id = ? AND idempotency_key = ?`
      )
      .bind(environmentId, idempotencyKey)
      .first<OperationRow>();
    return row ? operationView(row) : null;
  }

  async listPendingShardPlans(limit: number): Promise<TenantShardPlan[]> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db
      .prepare(
        `WITH shard_inventory AS (
           SELECT s.desired_resource_id, s.shard_id, s.data_role,
                  s.residency_policy_id, s.residency_partition, s.binding_ref,
                  s.jurisdiction, s.location_hint, s.read_replication_mode,
                  s.isolation_mode, s.owner_tenant_id, NULL AS lookup_capacity_domain_id
             FROM control_tenant_shards s
           UNION ALL
           SELECT l.desired_resource_id, l.lookup_shard_id AS shard_id, 'lookup' AS data_role,
                  l.residency_policy_id, l.residency_partition, l.binding_ref,
                  p.jurisdiction, p.location_hint, l.read_replication_mode,
                  'shared_pool' AS isolation_mode, NULL AS owner_tenant_id,
                  l.lookup_capacity_domain_id
             FROM control_lookup_shards l
             LEFT JOIN control_residency_partitions p
               ON p.environment_id = l.environment_id
              AND p.residency_policy_id = l.residency_policy_id
              AND p.residency_partition = l.residency_partition
         )
         SELECT o.operation_id, o.environment_id, o.idempotency_key,
                d.resource_id AS desired_resource_id, d.logical_id AS logical_shard_id,
                d.deterministic_name, d.ownership_fingerprint, d.provider_create_state,
                d.provider_resource_id, d.provider_identity_checkpointed_at,
                d.updated_at AS provider_create_updated_at, d.desired_spec_json,
                s.shard_id, s.data_role, s.residency_policy_id,
                s.residency_partition, s.binding_ref, s.jurisdiction, s.location_hint,
                s.read_replication_mode, s.isolation_mode, s.owner_tenant_id,
                s.lookup_capacity_domain_id, e.environment_name
           FROM control_operations o
           JOIN control_resources d
             ON d.origin_operation_id = o.operation_id
            AND d.environment_id = o.environment_id
            AND d.resource_class = 'managed'
           JOIN shard_inventory s ON s.desired_resource_id = d.resource_id
           JOIN control_environments e ON e.environment_id = o.environment_id
          WHERE o.operation_kind = 'provision_shard'
            AND o.status IN ('queued', 'running', 'waiting_retry')
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND d.observed_resource_id IS NULL
          ORDER BY o.created_at
          LIMIT ?`
      )
      .bind(now, limit)
      .all<PendingPlanRow>();
    return result.results.map(planFromPendingRow);
  }

  async listPendingMigrationPlans(limit: number): Promise<PendingMigrationPlan[]> {
    if (!Number.isFinite(limit)) throw new Error('invalid_pending_migration_limit');
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const now = Math.floor(Date.now() / 1000);
    const result = await this.db
      .prepare(
        `WITH shard_inventory AS (
           SELECT s.desired_resource_id, s.shard_id, s.binding_ref, s.data_role,
                  s.residency_partition, s.generation
             FROM control_tenant_shards s
           UNION ALL
           SELECT l.desired_resource_id, l.lookup_shard_id AS shard_id, l.binding_ref,
                  'lookup' AS data_role, l.residency_partition, 1 AS generation
             FROM control_lookup_shards l
         )
         SELECT o.operation_id, m.resource_id AS desired_resource_id, s.shard_id,
                m.environment_id, m.provider_resource_id AS provider_database_id,
                m.migration_stream_id AS stream_id, m.migration_release_id AS release_id,
                m.migration_manifest_digest AS manifest_digest,
                c.manifest_object_key, s.binding_ref, s.data_role,
                s.residency_partition, s.generation
           FROM control_operations o
           JOIN control_resources m
             ON m.migration_operation_id = o.operation_id
            AND m.environment_id = o.environment_id
            AND m.resource_class = 'managed'
           JOIN shard_inventory s ON s.desired_resource_id = m.resource_id
           JOIN control_migration_release_catalog c
             ON c.environment_id = m.environment_id
            AND c.stream_id = m.migration_stream_id
            AND c.release_id = m.migration_release_id
            AND c.manifest_digest = m.migration_manifest_digest
          WHERE o.operation_kind = 'provision_shard'
            AND o.status IN ('running', 'waiting_retry')
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND m.migration_state IN ('requested', 'applying', 'waiting_retry')
            AND m.provider_resource_id IS NOT NULL
          ORDER BY o.created_at
          LIMIT ?`
      )
      .bind(now, safeLimit)
      .all<PendingMigrationRow>();
    return result.results.map((row) => ({
      operationId: row.operation_id,
      desiredResourceId: row.desired_resource_id,
      shardId: row.shard_id,
      environmentId: row.environment_id,
      databaseId: row.provider_database_id,
      streamId: row.stream_id,
      releaseId: row.release_id,
      manifestDigest: row.manifest_digest,
      manifestObjectKey: row.manifest_object_key,
      bindingRef: row.binding_ref,
      dataRole: row.data_role,
      residencyPartition: row.residency_partition,
      migrationGeneration: row.generation,
    }));
  }

  async listLowWatermarkRequests(
    limit: number,
    environmentId?: string
  ): Promise<LowWatermarkRequest[]> {
    const result = await this.db
      .prepare(
        `WITH roles(data_role) AS (
           SELECT 'tenant_core/users' UNION ALL
           SELECT 'tenant_pii'
         )
         SELECT p.environment_id, env.resource_policy_json, placement.tenant_id, roles.data_role,
                p.residency_policy_id, p.residency_partition,
                placement.isolation_policy AS allocation_scope,
                CASE WHEN placement.isolation_policy = 'tenant_exclusive'
                     THEN placement.tenant_id ELSE NULL END AS owner_tenant_id,
                (SELECT COUNT(*)
                   FROM control_tenant_shards inventory
                  WHERE inventory.environment_id = p.environment_id
                    AND inventory.data_role = roles.data_role
                    AND inventory.residency_policy_id = p.residency_policy_id
                    AND inventory.residency_partition = p.residency_partition
                    AND ((placement.isolation_policy = 'shared_pool'
                          AND inventory.isolation_mode = 'shared_pool'
                          AND inventory.owner_tenant_id IS NULL) OR
                         (placement.isolation_policy = 'tenant_exclusive'
                          AND inventory.isolation_mode = 'dedicated_tenant'
                          AND inventory.owner_tenant_id = placement.tenant_id))
                    AND inventory.status = 'active') AS active_supply_count
           FROM control_residency_partitions p
           JOIN control_environments env
             ON env.environment_id = p.environment_id
           JOIN control_tenant_shard_assignments placement
             ON placement.environment_id = p.environment_id
            AND placement.record_kind = 'placement_policy'
            AND placement.state = 'active'
            AND placement.retired_at IS NULL
           CROSS JOIN roles
          WHERE p.status = 'active'
            AND (? IS NULL OR p.environment_id = ?)
            AND NOT EXISTS (
              SELECT 1
                FROM control_tenant_shard_assignments assignment
                JOIN control_tenant_shards shard
                  ON shard.environment_id = assignment.environment_id
                 AND shard.shard_id = assignment.shard_id
               WHERE assignment.environment_id = p.environment_id
                 AND assignment.record_kind = 'shard_assignment'
                 AND assignment.tenant_id = placement.tenant_id
                 AND assignment.data_role = roles.data_role
                 AND assignment.residency_policy_id = p.residency_policy_id
                 AND assignment.residency_partition = p.residency_partition
                 AND assignment.state = 'active'
                 AND shard.data_role = assignment.data_role
                 AND shard.residency_policy_id = assignment.residency_policy_id
                 AND shard.residency_partition = assignment.residency_partition
                 AND ((placement.isolation_policy = 'shared_pool'
                       AND shard.isolation_mode = 'shared_pool'
                       AND shard.owner_tenant_id IS NULL) OR
                      (placement.isolation_policy = 'tenant_exclusive'
                       AND shard.isolation_mode = 'dedicated_tenant'
                       AND shard.owner_tenant_id = placement.tenant_id))
                 AND shard.status = 'active'
                 AND shard.capacity_initialized = 1
                 AND shard.health_status = 'healthy'
                 AND shard.allocation_status = 'open'
                 AND (shard.target_account_count - shard.allocated_account_count) * 5 >=
                     shard.target_account_count
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_tenant_shards pending
               WHERE pending.environment_id = p.environment_id
                 AND pending.data_role = roles.data_role
                 AND pending.residency_policy_id = p.residency_policy_id
                 AND pending.residency_partition = p.residency_partition
                 AND ((placement.isolation_policy = 'shared_pool'
                       AND pending.isolation_mode = 'shared_pool'
                       AND pending.owner_tenant_id IS NULL) OR
                      (placement.isolation_policy = 'tenant_exclusive'
                       AND pending.isolation_mode = 'dedicated_tenant'
                       AND pending.owner_tenant_id = placement.tenant_id))
                 AND pending.status IN ('requested', 'provisioning', 'ready')
            )
          ORDER BY p.environment_id, placement.tenant_id, p.residency_partition,
                   roles.data_role`
      )
      .bind(environmentId ?? null, environmentId ?? null)
      .all<LowWatermarkRow>();

    return result.results
      .filter((row) => parseResourcePolicyJson(row.resource_policy_json).max_ready_spares > 0)
      .slice(0, Math.max(0, Math.floor(limit)))
      .map((row) => ({
        environmentId: row.environment_id,
        tenantId: row.tenant_id,
        dataRole: row.data_role,
        residencyPolicyId: row.residency_policy_id,
        residencyPartition: row.residency_partition,
        allocationScope: row.allocation_scope,
        ownerTenantId: row.owner_tenant_id,
        activeSupplyCount: row.active_supply_count,
      }));
  }

  async getCapacityPlannerInput(
    environmentId: string,
    scope: ControlCapacityPlannerInput['scope'],
    tenantId: string | null
  ): Promise<Omit<ControlCapacityPlannerInput, 'profile'>> {
    if (scope === 'tenant_exclusive') {
      if (!tenantId) throw new Error('control_capacity_scope_owner_invalid');
      const placement = await this.getTenantPlacementPolicy(environmentId, tenantId);
      if (
        !placement ||
        placement.state !== 'active' ||
        placement.isolationPolicy !== 'tenant_exclusive'
      ) {
        throw new Error('control_capacity_tenant_policy_mismatch');
      }
    } else if (tenantId !== null) {
      throw new Error('control_capacity_scope_owner_invalid');
    }
    const policy = await this.getResourcePolicy(environmentId);
    if (!policy) throw new Error('control_capacity_resource_policy_missing');
    const count = await this.db
      .prepare(
        `SELECT COUNT(*) AS d1_count FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'managed'
            AND resource_kind = 'd1'
            AND desired_state = 'present'`
      )
      .bind(environmentId)
      .first<{ d1_count: number }>();
    const workerRows = await this.db
      .prepare(
        `SELECT service_name, requires_tenant_core_default, requires_tenant_core_users,
                requires_tenant_pii, requires_lookup
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'service'
            AND status = 'active'
          ORDER BY service_name`
      )
      .bind(environmentId)
      .all<{
        service_name: string | null;
        requires_tenant_core_default: number;
        requires_tenant_core_users: number;
        requires_tenant_pii: number;
        requires_lookup: number;
      }>();
    const workers = new Map<ProvisionedD1DataRole, string[]>();
    const addWorkerRole = (role: ProvisionedD1DataRole, scriptName: string) => {
      const scripts = workers.get(role) ?? [];
      scripts.push(scriptName);
      workers.set(role, scripts);
    };
    for (const row of workerRows.results) {
      if (!row.service_name) continue;
      if (row.requires_tenant_core_default === 1) {
        addWorkerRole('tenant_core/default', row.service_name);
      }
      if (row.requires_tenant_core_users === 1) {
        addWorkerRole('tenant_core/users', row.service_name);
      }
      if (row.requires_tenant_pii === 1) {
        addWorkerRole('tenant_pii', row.service_name);
      }
      if (row.requires_lookup === 1) {
        addWorkerRole('lookup', row.service_name);
      }
    }
    const isolationMode = isolationModeForScope(scope);
    const targetRows = await this.db
      .prepare(
        `WITH roles(data_role, priority) AS (
           SELECT 'tenant_core/default', 30 UNION ALL
           SELECT 'tenant_core/users', 20 UNION ALL
           SELECT 'tenant_pii', 10
         )
         SELECT partition.residency_policy_id, partition.residency_partition,
                roles.data_role, roles.priority,
                SUM(CASE WHEN shard.status = 'active' THEN 1 ELSE 0 END) AS ready_units,
                SUM(CASE WHEN shard.status IN ('requested', 'provisioning', 'ready')
                         THEN 1 ELSE 0 END) AS in_flight_units,
                MAX(CASE WHEN shard.status = 'active'
                           AND shard.capacity_initialized = 1
                           AND shard.health_status = 'healthy'
                           AND shard.allocation_status = 'open'
                           AND shard.allocated_account_count < shard.target_account_count
                         THEN 1 ELSE 0 END) AS has_eligible_capacity
           FROM control_residency_partitions partition
           CROSS JOIN roles
           LEFT JOIN control_tenant_shards shard
             ON shard.environment_id = partition.environment_id
            AND shard.residency_policy_id = partition.residency_policy_id
            AND shard.residency_partition = partition.residency_partition
            AND shard.data_role = roles.data_role
            AND shard.isolation_mode = ?
            AND ((? = 'shared_pool' AND shard.owner_tenant_id IS NULL) OR
                 (? = 'tenant_exclusive' AND shard.owner_tenant_id = ?))
          WHERE partition.environment_id = ? AND partition.status = 'active'
          GROUP BY partition.residency_policy_id, partition.residency_partition,
                   roles.data_role, roles.priority
          ORDER BY partition.residency_partition, roles.priority DESC`
      )
      .bind(isolationMode, scope, scope, tenantId, environmentId)
      .all<{
        residency_policy_id: string;
        residency_partition: string;
        data_role: TenantShardDataRole;
        priority: number;
        ready_units: number;
        in_flight_units: number;
        has_eligible_capacity: number;
      }>();
    const currentEnvironmentD1Count = count?.d1_count ?? 0;
    const remainingEnvironmentD1 = Math.max(0, policy.max_d1_resources - currentEnvironmentD1Count);
    const targets: ControlCapacityTargetInput[] = targetRows.results.map((row) => {
      const existing = row.ready_units + row.in_flight_units;
      const minimumRequiredUnits =
        row.has_eligible_capacity === 1 || row.in_flight_units > 0 ? 1 : existing + 1;
      const workerScripts = workers.get(row.data_role) ?? [];
      if (workerScripts.length === 0) {
        throw new Error('control_capacity_worker_inventory_missing');
      }
      return {
        unitKey: `${row.residency_policy_id}:${row.residency_partition}:${row.data_role}`,
        priority: row.priority,
        readyUnits: row.ready_units,
        inFlightUnits: row.in_flight_units,
        minimumRequiredUnits,
        recommendedTargetUnits: minimumRequiredUnits,
        hardMaximumUnits: Math.max(minimumRequiredUnits, existing + remainingEnvironmentD1),
        resources: [
          {
            resourceClass: 'd1' as const,
            dataRole: row.data_role,
            residencyPolicyId: row.residency_policy_id,
            residencyPartition: row.residency_partition,
            workerScripts,
            d1Count: 1,
          },
        ],
      };
    });
    if (scope === 'shared_pool') {
      const lookupRows = await this.db
        .prepare(
          `WITH domain_members AS (
             SELECT partition.environment_id, partition.residency_policy_id,
                    partition.residency_partition, partition.jurisdiction,
                    partition.location_hint,
                    COALESCE(
                      partition.lookup_capacity_domain_id,
                      'lookup:' || partition.residency_policy_id || ':' ||
                        partition.residency_partition
                    ) AS lookup_capacity_domain_id
               FROM control_residency_partitions partition
              WHERE partition.environment_id = ? AND partition.status = 'active'
           ), domains AS (
             SELECT environment_id, lookup_capacity_domain_id,
                    MIN(residency_policy_id) AS residency_policy_id,
                    MIN(residency_partition) AS residency_partition,
                    COUNT(DISTINCT residency_partition) AS partition_count,
                    COUNT(DISTINCT COALESCE(jurisdiction, '')) AS jurisdiction_count,
                    COUNT(DISTINCT COALESCE(location_hint, '')) AS location_count
               FROM domain_members
              GROUP BY environment_id, lookup_capacity_domain_id
           ), raw_shard_state AS (
             SELECT shard.environment_id,
                    COALESCE(
                      shard.lookup_capacity_domain_id,
                      residency.lookup_capacity_domain_id,
                      'lookup:' || residency.residency_policy_id || ':' ||
                        residency.residency_partition
                    ) AS lookup_capacity_domain_id,
                    COALESCE(
                      residency.lookup_capacity_domain_id,
                      'lookup:' || residency.residency_policy_id || ':' ||
                        residency.residency_partition
                    ) AS residency_lookup_capacity_domain_id,
                    shard.status
               FROM control_lookup_shards shard
               JOIN control_residency_partitions residency
                 ON residency.environment_id = shard.environment_id
                AND residency.residency_policy_id = shard.residency_policy_id
                AND residency.residency_partition = shard.residency_partition
                AND residency.status = 'active'
              WHERE shard.environment_id = ?
           ), shard_state AS (
             SELECT environment_id, lookup_capacity_domain_id,
                    SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS ready_units,
                    SUM(CASE WHEN status IN ('requested', 'provisioning', 'ready')
                             THEN 1 ELSE 0 END) AS in_flight_units
               FROM raw_shard_state
              GROUP BY environment_id, lookup_capacity_domain_id
           ), shard_diagnostics AS (
             SELECT COUNT(*) AS invalid_shard_count
               FROM raw_shard_state shard
              WHERE shard.lookup_capacity_domain_id <> shard.residency_lookup_capacity_domain_id
                 OR NOT EXISTS (
                   SELECT 1 FROM domains domain
                    WHERE domain.environment_id = shard.environment_id
                      AND domain.lookup_capacity_domain_id = shard.lookup_capacity_domain_id
                 )
           )
           SELECT domain.residency_policy_id, domain.residency_partition,
                  domain.lookup_capacity_domain_id, domain.partition_count,
                  domain.jurisdiction_count, domain.location_count,
                  COALESCE(shard.ready_units, 0) AS ready_units,
                  COALESCE(shard.in_flight_units, 0) AS in_flight_units,
                  diagnostics.invalid_shard_count
             FROM domains domain
             CROSS JOIN shard_diagnostics diagnostics
             LEFT JOIN shard_state shard
               ON shard.environment_id = domain.environment_id
              AND shard.lookup_capacity_domain_id = domain.lookup_capacity_domain_id
            ORDER BY domain.lookup_capacity_domain_id`
        )
        .bind(environmentId, environmentId)
        .all<{
          residency_policy_id: string;
          residency_partition: string;
          lookup_capacity_domain_id: string;
          partition_count: number;
          jurisdiction_count: number;
          location_count: number;
          ready_units: number;
          in_flight_units: number;
          invalid_shard_count: number;
        }>();
      const lookupWorkers = workers.get('lookup') ?? [];
      if (lookupWorkers.length === 0) {
        throw new Error('control_capacity_worker_inventory_missing');
      }
      for (const row of lookupRows.results) {
        if (row.invalid_shard_count !== 0) {
          throw new Error('control_lookup_capacity_domain_drift');
        }
        if (row.partition_count !== 1 || row.jurisdiction_count !== 1 || row.location_count !== 1) {
          throw new Error('control_lookup_capacity_domain_incompatible');
        }
        const existing = row.ready_units + row.in_flight_units;
        const minimumRequiredUnits = existing > 0 ? 1 : 1;
        targets.push({
          unitKey: row.lookup_capacity_domain_id,
          priority: 40,
          readyUnits: row.ready_units,
          inFlightUnits: row.in_flight_units,
          minimumRequiredUnits,
          recommendedTargetUnits: minimumRequiredUnits,
          hardMaximumUnits: Math.max(minimumRequiredUnits, existing + remainingEnvironmentD1),
          resources: [
            {
              resourceClass: 'd1',
              dataRole: 'lookup',
              residencyPolicyId: row.residency_policy_id,
              residencyPartition: row.residency_partition,
              lookupCapacityDomainId: row.lookup_capacity_domain_id,
              workerScripts: lookupWorkers,
              d1Count: 1,
            },
          ],
        });
      }
    }
    return {
      scope,
      tenantId,
      currentEnvironmentD1Count,
      environmentD1Limit: policy.max_d1_resources,
      targets,
    };
  }

  async tryStartProvisioning(
    operationId: string,
    ownerId: string,
    now: number
  ): Promise<ProvisioningLease | null> {
    const envRow = await this.db
      .prepare(
        `SELECT e.resource_policy_json
           FROM control_operations o
           JOIN control_environments e ON e.environment_id = o.environment_id
          WHERE o.operation_id = ?`
      )
      .bind(operationId)
      .first<{ resource_policy_json: string }>();
    if (!envRow) return null;
    const maxConcurrent = parseResourcePolicyJson(
      envRow.resource_policy_json
    ).max_concurrent_provisioning;
    const leaseExpiresAt = now + 5 * 60;

    const siblingGuard = `
      (SELECT COUNT(*) FROM control_operation_targets step
        WHERE step.operation_id = candidate.operation_id
          AND step.target_kind = 'step'
          AND step.target_key = 'create_d1') = 1
      AND (SELECT COUNT(*) FROM control_resources desired
        WHERE desired.origin_operation_id = candidate.operation_id
          AND desired.environment_id = candidate.environment_id
          AND desired.resource_class = 'managed') = 1
      AND (
        (SELECT COUNT(*) FROM control_tenant_shards shard
          JOIN control_resources desired
            ON desired.resource_id = shard.desired_resource_id
           AND desired.environment_id = shard.environment_id
         WHERE desired.origin_operation_id = candidate.operation_id
           AND desired.resource_class = 'managed')
        +
        (SELECT COUNT(*) FROM control_lookup_shards shard
          JOIN control_resources desired
            ON desired.resource_id = shard.desired_resource_id
           AND desired.environment_id = shard.environment_id
         WHERE desired.origin_operation_id = candidate.operation_id
           AND desired.resource_class = 'managed')
      ) = 1`;

    const runnablePredicate = `
      (
        candidate.status IN ('queued', 'waiting_retry') OR
        (candidate.status = 'running'
         AND candidate.lock_expires_at IS NOT NULL
         AND candidate.lock_expires_at <= ?)
      )
      AND (
        SELECT COUNT(*) FROM control_operations active
         WHERE active.environment_id = candidate.environment_id
           AND active.operation_kind = 'provision_shard'
           AND active.status = 'running'
           AND active.operation_id <> candidate.operation_id
      ) < ?`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN ${runnablePredicate} THEN 1 ELSE 0 END AS can_start,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid
           FROM control_operations AS candidate
          WHERE candidate.operation_id = ?`
      )
      .bind(now, maxConcurrent, operationId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations AS candidate
              SET status = 'running', attempt_count = attempt_count + 1,
                  next_attempt_at = NULL, last_error_code = NULL,
                  lock_owner = ?, lock_expires_at = ?, fencing_token = fencing_token + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE candidate.operation_id = ?
              AND ${runnablePredicate}
              AND ${siblingGuard}`
        )
        .bind(ownerId, leaseExpiresAt, now, now, operationId, now, maxConcurrent),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'create_d1'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND lock_owner = ?
                   AND status = 'running' AND lock_expires_at = ?
              )`
        )
        .bind(now, now, operationId, operationId, ownerId, leaseExpiresAt),
      this.db
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = 'creating',
                  create_started_at = COALESCE(create_started_at, ?),
                  updated_at = ?
            WHERE origin_operation_id = ?
              AND resource_class = 'managed'
              AND provisioning_state <> 'creating'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND lock_owner = ?
                   AND status = 'running' AND lock_expires_at = ?
              )`
        )
        .bind(now, now, operationId, operationId, ownerId, leaseExpiresAt),
      this.db
        .prepare(
          `UPDATE control_tenant_shards SET status = 'provisioning', updated_at = ?
            WHERE desired_resource_id IN (
              SELECT resource_id FROM control_resources
               WHERE origin_operation_id = ? AND resource_class = 'managed'
            ) AND EXISTS (
              SELECT 1 FROM control_operations
               WHERE operation_id = ? AND lock_owner = ?
                 AND status = 'running' AND lock_expires_at = ?
            )`
        )
        .bind(now, operationId, operationId, ownerId, leaseExpiresAt),
      this.db
        .prepare(
          `UPDATE control_lookup_shards SET status = 'provisioning', updated_at = ?
            WHERE desired_resource_id IN (
              SELECT resource_id FROM control_resources
               WHERE origin_operation_id = ? AND resource_class = 'managed'
            ) AND EXISTS (
              SELECT 1 FROM control_operations
               WHERE operation_id = ? AND lock_owner = ?
                 AND status = 'running' AND lock_expires_at = ?
            )`
        )
        .bind(now, operationId, operationId, ownerId, leaseExpiresAt),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as { can_start?: number; siblings_valid?: number } | undefined) ??
        (await precheckStatement.first<{ can_start?: number; siblings_valid?: number }>());
      if (Number(precheck?.can_start) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
      return null;
    }

    const row = await this.db
      .prepare(
        `SELECT operation_id, environment_id, operation_kind, status, attempt_count,
                next_attempt_at, last_error_code, retry_budget_started_at, created_at, updated_at,
                fencing_token
           FROM control_operations
          WHERE operation_id = ? AND lock_owner = ?`
      )
      .bind(operationId, ownerId)
      .first<OperationRow>();
    if (!row) return null;
    return { operation: operationView(row), ownerId, fencingToken: row.fencing_token };
  }

  async reserveD1CreateBudget(lease: ProvisioningLease, now: number): Promise<boolean> {
    const existing = await this.db
      .prepare(
        `SELECT state_key FROM control_coordination_state
          WHERE scope_id = ?
            AND namespace LIKE 'db_create_budget:%'
            AND state_key = ?
          LIMIT 1`
      )
      .bind(lease.operation.environmentId, lease.operation.operationId)
      .first<{ state_key: string }>();
    if (existing !== null) return true;

    const policy = await this.getResourcePolicy(lease.operation.environmentId);
    const dailyBudget = policy?.daily_d1_create_budget ?? 0;
    const budgetNamespace = `db_create_budget:${Math.floor(now / 86_400)}`;

    await this.db
      .prepare(
        `INSERT INTO control_coordination_state (
           scope_id, namespace, state_key, updated_at
         )
         SELECT o.environment_id, ?, o.operation_id, ?
           FROM control_operations o
          WHERE o.operation_id = ?
            AND o.environment_id = ?
            AND o.lock_owner = ?
            AND o.fencing_token = ?
            AND o.operation_kind = 'provision_shard'
            AND NOT EXISTS (
              SELECT 1 FROM control_coordination_state any_day
               WHERE any_day.scope_id = o.environment_id
                 AND any_day.namespace LIKE 'db_create_budget:%'
                 AND any_day.state_key = o.operation_id
            )
            AND (
              SELECT COUNT(*) FROM control_coordination_state r
               WHERE r.scope_id = o.environment_id AND r.namespace = ?
            ) < ?
         ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`
      )
      .bind(
        budgetNamespace,
        now,
        lease.operation.operationId,
        lease.operation.environmentId,
        lease.ownerId,
        lease.fencingToken,
        budgetNamespace,
        dailyBudget
      )
      .run();
    const reservation = await this.db
      .prepare(
        `SELECT state_key FROM control_coordination_state
          WHERE scope_id = ?
            AND namespace LIKE 'db_create_budget:%'
            AND state_key = ?
          LIMIT 1`
      )
      .bind(lease.operation.environmentId, lease.operation.operationId)
      .first<{ state_key: string }>();
    return reservation !== null;
  }

  async markD1CreateIssued(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    now: number
  ): Promise<void> {
    const result = await this.db
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'issued', updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'managed'
            AND origin_operation_id = ?
            AND provider_create_state = 'not_started'
            AND provider_resource_id IS NULL
            AND provider_identity_checkpointed_at IS NULL
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ?
                 AND operation.environment_id = ?
                 AND operation.lock_owner = ?
                 AND operation.fencing_token = ?
                 AND operation.status = 'running'
            )`
      )
      .bind(
        now,
        plan.desiredResourceId,
        plan.environmentId,
        plan.operationId,
        plan.operationId,
        plan.environmentId,
        lease.ownerId,
        lease.fencingToken
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      throw new Error('control_d1_create_issue_checkpoint_failed');
    }
  }

  async markD1CreateDefinitelyRejected(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    now: number,
    expectedIssuedAt?: number
  ): Promise<void> {
    const result = await this.db
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'not_started', updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'managed'
            AND origin_operation_id = ?
            AND provider_create_state = 'issued'
            AND provider_resource_id IS NULL
            AND provider_identity_checkpointed_at IS NULL
            AND (? IS NULL OR updated_at = ?)
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ?
                 AND operation.environment_id = ?
                 AND operation.lock_owner = ?
                 AND operation.fencing_token = ?
                 AND operation.status = 'running'
            )`
      )
      .bind(
        now,
        plan.desiredResourceId,
        plan.environmentId,
        plan.operationId,
        expectedIssuedAt ?? null,
        expectedIssuedAt ?? null,
        plan.operationId,
        plan.environmentId,
        lease.ownerId,
        lease.fencingToken
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      // A conditional release that lost the race means a concurrent attempt re-issued the create.
      throw new Error(
        expectedIssuedAt === undefined
          ? 'control_d1_create_rejection_checkpoint_failed'
          : 'cloudflare_d1_create_outcome_pending'
      );
    }
  }

  async readD1CreateCheckpoint(
    lease: ProvisioningLease,
    plan: TenantShardPlan
  ): Promise<{
    providerCreateState: 'not_started' | 'issued' | 'identified';
    providerResourceId: string | null;
    providerCreateIssuedAt: number;
  } | null> {
    const row = await this.db
      .prepare(
        `SELECT desired.provider_create_state, desired.provider_resource_id, desired.updated_at
           FROM control_resources desired
           JOIN control_operations operation
             ON operation.operation_id = desired.origin_operation_id
            AND operation.environment_id = desired.environment_id
          WHERE desired.resource_id = ?
            AND desired.environment_id = ?
            AND desired.resource_class = 'managed'
            AND desired.origin_operation_id = ?
            AND operation.lock_owner = ?
            AND operation.fencing_token = ?
            AND operation.status = 'running'`
      )
      .bind(
        plan.desiredResourceId,
        plan.environmentId,
        plan.operationId,
        lease.ownerId,
        lease.fencingToken
      )
      .first<{
        provider_create_state: 'not_started' | 'issued' | 'identified';
        provider_resource_id: string | null;
        updated_at: number;
      }>();
    return row
      ? {
          providerCreateState: row.provider_create_state,
          providerResourceId: row.provider_resource_id,
          providerCreateIssuedAt: row.updated_at,
        }
      : null;
  }

  async checkpointD1ProviderIdentity(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    databaseId: string,
    now: number
  ): Promise<void> {
    const result = await this.db
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'identified',
                provider_resource_id = ?,
                provider_identity_checkpointed_at = COALESCE(provider_identity_checkpointed_at, ?),
                updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'managed'
            AND origin_operation_id = ?
            AND (provider_create_state = 'issued' OR
                 (provider_create_state = 'identified' AND provider_resource_id = ?))
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ?
                 AND operation.environment_id = ?
                 AND operation.lock_owner = ?
                 AND operation.fencing_token = ?
                 AND operation.status = 'running'
            )`
      )
      .bind(
        databaseId,
        now,
        now,
        plan.desiredResourceId,
        plan.environmentId,
        plan.operationId,
        databaseId,
        plan.operationId,
        plan.environmentId,
        lease.ownerId,
        lease.fencingToken
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      throw new Error('control_d1_provider_identity_checkpoint_failed');
    }
  }

  async markDatabaseCreated(
    lease: ProvisioningLease,
    plan: TenantShardPlan,
    databaseId: string,
    observedReplicationMode: 'enabled' | 'disabled',
    now: number
  ): Promise<ControlOperationView> {
    const observedId = `observed:${plan.desiredResourceId}`;
    const shardProjectionTable =
      plan.dataRole === 'lookup' ? 'control_lookup_shards' : 'control_tenant_shards';
    const shardProjectionIdColumn = plan.dataRole === 'lookup' ? 'lookup_shard_id' : 'shard_id';
    const replicationModeDb = plan.readReplicationMode === 'enabled' ? 'auto' : 'disabled';

    const allPreconditions = `
      EXISTS (
        SELECT 1 FROM control_operations op
         WHERE op.operation_id = ? AND op.environment_id = ?
           AND op.lock_owner = ? AND op.fencing_token = ?
           AND op.status = 'running'
      )
      AND EXISTS (
        SELECT 1 FROM control_resources identity
         WHERE identity.resource_id = ?
           AND identity.environment_id = ?
           AND identity.resource_class = 'managed'
           AND identity.provider_create_state = 'identified'
           AND identity.provider_resource_id = ?
           AND identity.provider_identity_checkpointed_at IS NOT NULL
           AND (identity.provider_name IS NULL OR identity.provider_name = ?)
           AND identity.migration_operation_id = ?
      )
      AND EXISTS (
        SELECT 1 FROM ${shardProjectionTable} s
         WHERE s.${shardProjectionIdColumn} = ?
           AND s.environment_id = ?
           AND s.desired_resource_id = ?
      )
      AND EXISTS (
        SELECT 1 FROM control_operation_targets step
         WHERE step.operation_id = ?
           AND step.target_kind = 'step'
           AND step.target_key = 'create_d1'
      )`;

    const preconditionParams = [
      plan.operationId,
      plan.environmentId,
      lease.ownerId,
      lease.fencingToken,
      plan.desiredResourceId,
      plan.environmentId,
      databaseId,
      plan.databaseName,
      plan.operationId,
      plan.shardId,
      plan.environmentId,
      plan.desiredResourceId,
      plan.operationId,
    ] as const;

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_resources
              SET observed_resource_id = ?,
                  provider_name = ?,
                  observed_state = 'present',
                  observed_spec_json = COALESCE(observed_spec_json, '{}'),
                  observed_at = ?,
                  provisioning_state = 'creating',
                  migration_state = 'requested',
                  migration_last_error_code = NULL,
                  updated_at = ?
            WHERE resource_id = ?
              AND environment_id = ?
              AND resource_class = 'managed'
              AND ${allPreconditions}`
        )
        .bind(
          observedId,
          plan.databaseName,
          now,
          now,
          plan.desiredResourceId,
          plan.environmentId,
          ...preconditionParams
        ),
      this.db
        .prepare(
          `UPDATE ${shardProjectionTable}
              SET read_replication_mode = ?,
                  observed_replication_state = ?,
                  replication_checked_at = ?,
                  replication_error_code = NULL,
                  updated_at = ?
            WHERE ${shardProjectionIdColumn} = ?
              AND environment_id = ?
              AND ${allPreconditions}`
        )
        .bind(
          replicationModeDb,
          observedReplicationMode,
          now,
          now,
          plan.shardId,
          plan.environmentId,
          ...preconditionParams
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', observed_resource_id = ?, next_attempt_at = NULL,
                  last_error_code = NULL, last_error_redacted = NULL,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'create_d1'
              AND ${allPreconditions}`
        )
        .bind(databaseId, now, now, plan.operationId, ...preconditionParams),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = NULL,
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND ${allPreconditions}`
        )
        .bind(now, plan.operationId, lease.ownerId, lease.fencingToken, ...preconditionParams),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'control.d1.create', 'reconciler',
                    'd1', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations
                WHERE operation_id = ? AND fencing_token = ? AND status = 'waiting_retry'
             )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${plan.operationId}:${lease.fencingToken}:d1-created`,
          plan.environmentId,
          plan.operationId,
          plan.desiredResourceId,
          JSON.stringify({ provider_resource_id: databaseId }),
          now,
          plan.operationId,
          lease.fencingToken
        ),
    ]);
    if (results.slice(0, 4).some((result) => Number(result.meta.changes ?? 0) !== 1)) {
      throw new Error('control_d1_provider_identity_projection_mismatch');
    }
    const operation = await this.getOperation(plan.operationId);
    if (!operation) throw new Error('control_operation_missing_after_database_create');
    return operation;
  }

  async tryStartMigration(
    operationId: string,
    ownerId: string,
    now: number
  ): Promise<ProvisioningLease | null> {
    const envRow = await this.db
      .prepare(
        `SELECT e.resource_policy_json
           FROM control_operations o
           JOIN control_environments e ON e.environment_id = o.environment_id
          WHERE o.operation_id = ?`
      )
      .bind(operationId)
      .first<{ resource_policy_json: string }>();
    if (!envRow) return null;
    const maxConcurrent = parseResourcePolicyJson(
      envRow.resource_policy_json
    ).max_concurrent_provisioning;
    const leaseExpiresAt = now + 5 * 60;

    const runnablePredicate = `
      (
        candidate.status = 'waiting_retry' OR
        (candidate.status = 'running'
         AND candidate.lock_expires_at IS NOT NULL
         AND candidate.lock_expires_at <= ?)
      )
      AND EXISTS (
        SELECT 1 FROM control_resources migration
         WHERE migration.migration_operation_id = candidate.operation_id
           AND migration.environment_id = candidate.environment_id
           AND migration.resource_class = 'managed'
           AND migration.provider_resource_id IS NOT NULL
           AND migration.migration_state IN ('requested', 'applying', 'waiting_retry')
      )
      AND (
        SELECT COUNT(*) FROM control_operations active
         WHERE active.environment_id = candidate.environment_id
           AND active.operation_kind = 'provision_shard'
           AND active.status = 'running'
           AND active.operation_id <> candidate.operation_id
      ) < ?`;

    const siblingGuard = `
      (SELECT COUNT(*) FROM control_operation_targets step
        WHERE step.operation_id = candidate.operation_id
          AND step.target_kind = 'step'
          AND step.target_key = 'apply_migrations') = 1`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN ${runnablePredicate} THEN 1 ELSE 0 END AS can_start,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid
           FROM control_operations AS candidate
          WHERE candidate.operation_id = ?`
      )
      .bind(now, maxConcurrent, operationId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations AS candidate
              SET status = 'running', attempt_count = attempt_count + 1,
                  next_attempt_at = NULL, last_error_code = NULL,
                  lock_owner = ?, lock_expires_at = ?, fencing_token = fencing_token + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE candidate.operation_id = ?
              AND ${runnablePredicate}
              AND ${siblingGuard}`
        )
        .bind(ownerId, leaseExpiresAt, now, now, operationId, now, maxConcurrent),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  next_attempt_at = NULL, last_error_code = NULL,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_migrations'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND lock_owner = ?
                   AND status = 'running' AND lock_expires_at = ?
              )`
        )
        .bind(now, now, operationId, operationId, ownerId, leaseExpiresAt),
      this.db
        .prepare(
          `UPDATE control_resources
              SET migration_state = 'applying',
                  migration_attempt_count = migration_attempt_count + 1,
                  migration_last_error_code = NULL,
                  updated_at = ?
            WHERE migration_operation_id = ?
              AND resource_class = 'managed'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND lock_owner = ?
                   AND status = 'running' AND lock_expires_at = ?
              )`
        )
        .bind(now, operationId, operationId, ownerId, leaseExpiresAt),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as { can_start?: number; siblings_valid?: number } | undefined) ??
        (await precheckStatement.first<{ can_start?: number; siblings_valid?: number }>());
      if (Number(precheck?.can_start) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
      return null;
    }

    const row = await this.db
      .prepare(
        `SELECT operation_id, environment_id, operation_kind, status, attempt_count,
                next_attempt_at, last_error_code, retry_budget_started_at, created_at, updated_at,
                fencing_token
           FROM control_operations
          WHERE operation_id = ? AND lock_owner = ?`
      )
      .bind(operationId, ownerId)
      .first<OperationRow>();
    if (!row) throw new Error('control_operation_transition_mismatch');
    return { operation: operationView(row), ownerId, fencingToken: row.fencing_token };
  }

  async markMigrationReady(
    lease: ProvisioningLease,
    plan: PendingMigrationPlan,
    result: {
      totalFiles: number;
      appliedFiles: number;
      skippedFiles: number;
      responseLossRecoveries: number;
      lastFilename: string;
    },
    now: number
  ): Promise<ControlOperationView> {
    const observedSpecJson = JSON.stringify({
      sentinel: {
        stream_id: plan.streamId,
        release_id: plan.releaseId,
        manifest_digest: plan.manifestDigest,
        applied_file_count: result.totalFiles,
        last_filename: result.lastFilename,
        state: 'ready',
      },
    });
    const shardProjectionTable =
      plan.dataRole === 'lookup' ? 'control_lookup_shards' : 'control_tenant_shards';
    const shardProjectionIdColumn = plan.dataRole === 'lookup' ? 'lookup_shard_id' : 'shard_id';

    const leaseGuard = `EXISTS (
      SELECT 1 FROM control_operations op
       WHERE op.operation_id = ? AND op.environment_id = ?
         AND op.lock_owner = ? AND op.fencing_token = ?
         AND op.status NOT IN ('succeeded', 'canceled')
    )`;
    const siblingGuard = `
      EXISTS (
        SELECT 1 FROM control_resources r
         WHERE r.resource_id = ?
           AND r.environment_id = ?
           AND r.resource_class = 'managed'
           AND r.migration_operation_id = ?
           AND r.provider_create_state = 'identified'
           AND r.provider_resource_id = ?
           AND r.provider_identity_checkpointed_at IS NOT NULL
      )
      AND EXISTS (
        SELECT 1 FROM control_operation_targets step
         WHERE step.operation_id = ?
           AND step.target_kind = 'step'
           AND step.target_key = 'apply_migrations'
      )
      AND EXISTS (
        SELECT 1 FROM ${shardProjectionTable} s
         WHERE s.${shardProjectionIdColumn} = ?
           AND s.environment_id = ?
      )`;

    const leaseParams = [
      plan.operationId,
      plan.environmentId,
      lease.ownerId,
      lease.fencingToken,
    ] as const;
    const siblingParams = [
      plan.desiredResourceId,
      plan.environmentId,
      plan.operationId,
      plan.databaseId,
      plan.operationId,
      plan.shardId,
      plan.environmentId,
    ] as const;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN ${leaseGuard} THEN 1 ELSE 0 END AS lease_valid,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid`
      )
      .bind(...leaseParams, ...siblingParams);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = 'ready',
                  observed_spec_json = ?,
                  migration_state = 'ready',
                  migration_expected_file_count = ?,
                  migration_applied_file_count = ?,
                  migration_skipped_file_count = ?,
                  migration_response_loss_recoveries = ?,
                  migration_last_filename = ?,
                  migration_last_error_code = NULL,
                  migration_completed_at = ?,
                  updated_at = ?
            WHERE resource_id = ?
              AND environment_id = ?
              AND resource_class = 'managed'
              AND migration_operation_id = ?
              AND ${leaseGuard}
              AND ${siblingGuard}`
        )
        .bind(
          observedSpecJson,
          result.totalFiles,
          result.totalFiles,
          result.skippedFiles,
          result.responseLossRecoveries,
          result.lastFilename,
          now,
          now,
          plan.desiredResourceId,
          plan.environmentId,
          plan.operationId,
          ...leaseParams,
          ...siblingParams
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', progress_current = ?, progress_total = ?,
                  last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_migrations'
              AND ${leaseGuard}
              AND ${siblingGuard}`
        )
        .bind(
          result.totalFiles,
          result.totalFiles,
          now,
          now,
          plan.operationId,
          ...leaseParams,
          ...siblingParams
        ),
      this.db
        .prepare(
          `UPDATE ${shardProjectionTable}
              SET status = 'ready', updated_at = ?
            WHERE ${shardProjectionIdColumn} = ?
              AND environment_id = ?
              AND ${leaseGuard}
              AND ${siblingGuard}`
        )
        .bind(now, plan.shardId, plan.environmentId, ...leaseParams, ...siblingParams),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', completed_at = NULL, next_attempt_at = ?,
                  last_error_code = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND status NOT IN ('succeeded', 'canceled')
              AND ${siblingGuard}`
        )
        .bind(now, now, plan.operationId, lease.ownerId, lease.fencingToken, ...siblingParams),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'control.d1.migrate', 'reconciler', 'd1', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations
                WHERE operation_id = ? AND fencing_token = ? AND status = 'waiting_retry'
             )
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${plan.operationId}:${lease.fencingToken}:migration-ready`,
          plan.environmentId,
          plan.operationId,
          plan.desiredResourceId,
          JSON.stringify({
            stream_id: plan.streamId,
            release_id: plan.releaseId,
            total_files: result.totalFiles,
            applied_files: result.appliedFiles,
            skipped_files: result.skippedFiles,
            response_loss_recoveries: result.responseLossRecoveries,
          }),
          now,
          plan.operationId,
          lease.fencingToken
        ),
    ]);

    if (results.slice(1, 5).some((r) => Number(r.meta.changes ?? 0) !== 1)) {
      const precheck =
        (results[0]?.results?.[0] as
          | { lease_valid?: number; siblings_valid?: number }
          | undefined) ??
        (await precheckStatement.first<{ lease_valid?: number; siblings_valid?: number }>());
      if (Number(precheck?.lease_valid) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
      throw new Error('control_migration_stale_lease');
    }
    const operation = await this.getOperation(plan.operationId);
    if (operation?.status !== 'waiting_retry') throw new Error('control_migration_stale_lease');
    return operation;
  }

  async markMigrationRetry(
    lease: ProvisioningLease,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    const opId = lease.operation.operationId;
    const siblingGuard = `
      EXISTS (
        SELECT 1 FROM control_operation_targets step
         WHERE step.operation_id = ?
           AND step.target_kind = 'step'
           AND step.target_key = 'apply_migrations'
      )
      AND EXISTS (
        SELECT 1 FROM control_resources migration
         WHERE migration.migration_operation_id = ?
           AND migration.resource_class = 'managed'
           AND migration.migration_state IS NOT NULL
      )`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM control_operations
                   WHERE operation_id = ? AND lock_owner = ? AND fencing_token = ?
                     AND status NOT IN ('succeeded', 'canceled')
                ) THEN 1 ELSE 0 END AS lease_valid,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid`
      )
      .bind(opId, lease.ownerId, lease.fencingToken, opId, opId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND status NOT IN ('succeeded', 'canceled')
              AND ${siblingGuard}`
        )
        .bind(nextAttemptAt, errorCode, now, opId, lease.ownerId, lease.fencingToken, opId, opId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_migrations'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'waiting_retry' AND lock_owner IS NULL
                   AND next_attempt_at = ? AND last_error_code = ?
              )`
        )
        .bind(
          nextAttemptAt,
          errorCode,
          now,
          opId,
          opId,
          lease.fencingToken,
          nextAttemptAt,
          errorCode
        ),
      this.db
        .prepare(
          `UPDATE control_resources
              SET migration_state = 'waiting_retry',
                  migration_next_attempt_at = ?,
                  migration_last_error_code = ?,
                  updated_at = ?
            WHERE migration_operation_id = ?
              AND resource_class = 'managed'
              AND migration_state IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'waiting_retry' AND lock_owner IS NULL
                   AND next_attempt_at = ? AND last_error_code = ?
              )`
        )
        .bind(
          nextAttemptAt,
          errorCode,
          now,
          opId,
          opId,
          lease.fencingToken,
          nextAttemptAt,
          errorCode
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, operation.environment_id, operation.operation_id,
                    'control.d1.migrate', 'reconciler', 'd1', migration.resource_id,
                    'failed', ?, ?
               FROM control_operations operation
               JOIN control_resources migration
                 ON migration.migration_operation_id = operation.operation_id
                AND migration.environment_id = operation.environment_id
                AND migration.resource_class = 'managed'
              WHERE operation.operation_id = ? AND operation.fencing_token = ?
                AND operation.status = 'waiting_retry'
                AND operation.lock_owner IS NULL
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${opId}:${lease.fencingToken}:migration-retry`,
          JSON.stringify({ error_code: errorCode, retry_at: nextAttemptAt }),
          now,
          opId,
          lease.fencingToken
        ),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as
          | { lease_valid?: number; siblings_valid?: number }
          | undefined) ??
        (await precheckStatement.first<{ lease_valid?: number; siblings_valid?: number }>());
      if (Number(precheck?.lease_valid) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
    }
  }

  async markMigrationBlocked(
    lease: ProvisioningLease,
    errorCode: string,
    now: number
  ): Promise<void> {
    const opId = lease.operation.operationId;
    const siblingGuard = `
      EXISTS (
        SELECT 1 FROM control_operation_targets step
         WHERE step.operation_id = ?
           AND step.target_kind = 'step'
           AND step.target_key = 'apply_migrations'
      )
      AND EXISTS (
        SELECT 1 FROM control_resources migration
         WHERE migration.migration_operation_id = ?
           AND migration.resource_class = 'managed'
           AND migration.migration_state IS NOT NULL
      )`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM control_operations
                   WHERE operation_id = ? AND lock_owner = ? AND fencing_token = ?
                     AND status NOT IN ('succeeded', 'canceled')
                ) THEN 1 ELSE 0 END AS lease_valid,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid`
      )
      .bind(opId, lease.ownerId, lease.fencingToken, opId, opId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?,
                  last_error_redacted = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND status NOT IN ('succeeded', 'canceled')
              AND ${siblingGuard}`
        )
        .bind(errorCode, now, opId, lease.ownerId, lease.fencingToken, opId, opId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?,
                  last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_migrations'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'blocked' AND lock_owner IS NULL
                   AND last_error_code = ?
              )`
        )
        .bind(errorCode, now, opId, opId, lease.fencingToken, errorCode),
      this.db
        .prepare(
          `UPDATE control_resources
              SET migration_state = 'blocked',
                  migration_next_attempt_at = NULL,
                  migration_last_error_code = ?,
                  updated_at = ?
            WHERE migration_operation_id = ?
              AND resource_class = 'managed'
              AND migration_state IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'blocked' AND lock_owner IS NULL
                   AND last_error_code = ?
              )`
        )
        .bind(errorCode, now, opId, opId, lease.fencingToken, errorCode),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, operation.environment_id, operation.operation_id,
                    'control.d1.migrate', 'reconciler', 'd1', migration.resource_id,
                    'blocked', ?, ?
               FROM control_operations operation
               JOIN control_resources migration
                 ON migration.migration_operation_id = operation.operation_id
                AND migration.environment_id = operation.environment_id
                AND migration.resource_class = 'managed'
              WHERE operation.operation_id = ? AND operation.fencing_token = ?
                AND operation.status = 'blocked'
                AND operation.lock_owner IS NULL
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${opId}:${lease.fencingToken}:migration-blocked`,
          JSON.stringify({ error_code: errorCode }),
          now,
          opId,
          lease.fencingToken
        ),
      ...(Number(errorCode === 'cloudflare_d1_capability_rejected') === 1
        ? provisioningAuthorityBlockStatements(this.db, lease, errorCode, now)
        : []),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as
          | { lease_valid?: number; siblings_valid?: number }
          | undefined) ??
        (await precheckStatement.first<{ lease_valid?: number; siblings_valid?: number }>());
      if (Number(precheck?.lease_valid) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
    }
  }

  async markOperationRetry(
    lease: ProvisioningLease,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    const opId = lease.operation.operationId;
    const siblingGuard = `EXISTS (
      SELECT 1 FROM control_operation_targets step
       WHERE step.operation_id = ?
         AND step.target_kind = 'step'
         AND step.target_key = 'create_d1'
    )`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM control_operations
                   WHERE operation_id = ? AND lock_owner = ? AND fencing_token = ?
                     AND status NOT IN ('succeeded', 'canceled')
                ) THEN 1 ELSE 0 END AS lease_valid,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid`
      )
      .bind(opId, lease.ownerId, lease.fencingToken, opId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND status NOT IN ('succeeded', 'canceled')
              AND ${siblingGuard}`
        )
        .bind(nextAttemptAt, errorCode, now, opId, lease.ownerId, lease.fencingToken, opId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'create_d1'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'waiting_retry' AND lock_owner IS NULL
                   AND next_attempt_at = ? AND last_error_code = ?
              )`
        )
        .bind(
          nextAttemptAt,
          errorCode,
          now,
          opId,
          opId,
          lease.fencingToken,
          nextAttemptAt,
          errorCode
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, environment_id, operation_id, 'control.d1.create', 'reconciler',
                    'd1', NULL, 'failed', ?, ?
               FROM control_operations
              WHERE operation_id = ? AND fencing_token = ?
                AND status = 'waiting_retry' AND lock_owner IS NULL
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${opId}:${lease.fencingToken}:retry`,
          JSON.stringify({ error_code: errorCode, retry_at: nextAttemptAt }),
          now,
          opId,
          lease.fencingToken
        ),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as
          | { lease_valid?: number; siblings_valid?: number }
          | undefined) ??
        (await precheckStatement.first<{ lease_valid?: number; siblings_valid?: number }>());
      if (Number(precheck?.lease_valid) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
    }
  }

  async markOperationDeferredIfRunnable(
    operationId: string,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE control_operations
            SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?, updated_at = ?
          WHERE operation_id = ? AND status IN ('queued', 'waiting_retry')`
      )
      .bind(nextAttemptAt, errorCode, now, operationId)
      .run();
  }

  async markOperationBlocked(
    lease: ProvisioningLease,
    errorCode: string,
    now: number
  ): Promise<void> {
    const opId = lease.operation.operationId;
    const siblingGuard = `EXISTS (
      SELECT 1 FROM control_operation_targets step
       WHERE step.operation_id = ?
         AND step.target_kind = 'step'
         AND step.target_key = 'create_d1'
         AND step.status <> 'succeeded'
    )`;

    const precheckStatement = this.db
      .prepare(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM control_operations
                   WHERE operation_id = ? AND lock_owner = ? AND fencing_token = ?
                     AND status NOT IN ('succeeded', 'canceled')
                ) THEN 1 ELSE 0 END AS lease_valid,
                CASE WHEN ${siblingGuard} THEN 1 ELSE 0 END AS siblings_valid`
      )
      .bind(opId, lease.ownerId, lease.fencingToken, opId);

    const results = await this.db.batch([
      precheckStatement,
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?,
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND lock_owner = ?
              AND fencing_token = ?
              AND status NOT IN ('succeeded', 'canceled')
              AND ${siblingGuard}`
        )
        .bind(errorCode, now, opId, lease.ownerId, lease.fencingToken, opId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'create_d1'
              AND status <> 'succeeded'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND fencing_token = ?
                   AND status = 'blocked' AND lock_owner IS NULL
                   AND last_error_code = ?
              )`
        )
        .bind(errorCode, now, opId, opId, lease.fencingToken, errorCode),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, environment_id, operation_id, 'control.d1.create', 'reconciler',
                    'd1', NULL, 'blocked', ?, ?
               FROM control_operations
              WHERE operation_id = ? AND fencing_token = ?
                AND status = 'blocked' AND lock_owner IS NULL
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${opId}:${lease.fencingToken}:blocked`,
          JSON.stringify({ error_code: errorCode }),
          now,
          opId,
          lease.fencingToken
        ),
      ...(errorCode === 'cloudflare_d1_capability_rejected'
        ? provisioningAuthorityBlockStatements(this.db, lease, errorCode, now)
        : []),
    ]);

    if (Number(results[1]?.meta?.changes ?? 0) === 0) {
      const precheck =
        (results[0]?.results?.[0] as
          | { lease_valid?: number; siblings_valid?: number }
          | undefined) ??
        (await precheckStatement.first<{ lease_valid?: number; siblings_valid?: number }>());
      if (Number(precheck?.lease_valid) === 1 && Number(precheck?.siblings_valid) !== 1) {
        throw new Error('control_operation_transition_mismatch');
      }
    }
  }
}
