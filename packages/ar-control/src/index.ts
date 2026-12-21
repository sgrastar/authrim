import {
  assertLogIcebergReadinessAttempt,
  logIcebergReadinessAttemptDigest,
} from '@authrim/ar-lib-core/services/log-iceberg-readiness';
import { readRequestJsonWithLimit } from '@authrim/ar-lib-core/utils/body-limits';
import { advanceLogArchiveReadiness } from './log-archive-readiness';
import { readControlEnvironmentReplicationInventory } from './environment-replication-inventory';
import { verifyEnvironmentSamlDrWriterInventory } from './saml-dr-writer-inventory';
import type { SamlDrWriterInventoryReceipt } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer-contract';
import { controlTenantBackupBoundary } from './tenant-backup-boundary';
import { controlTenantBackupExportNotice } from './tenant-backup-export-notice';
import { controlTenantMutationPermit } from './tenant-backup-mutation-permits';
import { runControlSamlDrOperation } from './saml-dr-mutation-entrypoint';
import { samlDrWaitUntil } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createLogger } from '@authrim/ar-lib-core';
import { LOOKUP_MAX_VIRTUAL_BUCKET } from '@authrim/ar-lib-core/services/lookup-directory/contract';
import {
  assertControlPlaneRecordIsSecretFree,
  ApiMigrationEngine,
  cloudflareMigrationExecutor,
  MigrationReleaseArtifactReader,
  R2ReleaseArtifactStore,
  type ControlCapacityProvisioningPreview,
  type ControlAccountLegalHoldProjectionRequest,
  type ControlAccountDataRole,
  type ControlLookupRetentionPolicyProjectionRequest,
  type ControlProvisioningOperationCancelRequest,
  type ControlProvisioningOperationRestoreRequest,
  type ControlProvisioningOperationRetryRequest,
  type ControlReleaseRolloutRetryTargetRequest,
  type ControlShardCleanupApprovalRequest,
  type ControlShardCleanupRetryRequest,
  type ControlShardQuarantineRequest,
  type ControlShardQuarantineRetryRequest,
  type ControlReadReplicationStartRequest,
  type ControlServiceSiteBindingRequest,
  type ControlTenantDisasterRecoveryCancelRequest,
  type ControlTenantDisasterRecoveryDenyObservationRequest,
  type ControlTenantDisasterRecoveryLookupCheckpointRequest,
  type ControlTenantDisasterRecoveryLookupClaimRequest,
  type ControlTenantDisasterRecoveryLookupClaimNextRequest,
  type ControlTenantDisasterRecoveryLookupCompleteRequest,
  type ControlTenantDisasterRecoveryDeletionReassertCheckpointRequest,
  type ControlTenantDisasterRecoveryDeletionReassertClaimNextRequest,
  type ControlTenantDisasterRecoveryDeletionReassertCompleteRequest,
  type ControlTenantDisasterRecoveryReactivationObservationRequest,
  type ControlTenantDisasterRecoveryReactivationRequest,
  type ControlTenantDisasterRecoveryRestoreConfirmationRequest,
  type ControlTenantDisasterRecoveryStartRequest,
  type ControlTenantDisasterRecoveryVerificationRequest,
  type ControlTenantPlacementMigrationMutationRequest,
  type ControlTenantPlacementMigrationStartRequest,
  type ControlWorkerInventoryDriftFinding,
  type ControlWorkerInventoryDriftNotification,
  type ControlWorkerInventoryDriftReviewRequest,
  type ControlR2MetricOwner,
} from '@authrim/ar-lib-core/control-plane';
import { D1ControlRepository } from './repository';
import { ControlService } from './service';
import type { ControlEnv, ControlRpcProps } from './types';
import { WorkerInventoryReconciler } from './worker-inventory-reconciler';
import { createControlApiClients } from './control-api-clients';
import { D1WorkerBindingRepository } from './worker-binding-repository';
import { WorkerBindingReconciler } from './worker-binding-reconciler';
import {
  ControlAccountAllocationService,
  D1AccountAllocationRepository,
} from './account-allocation';
import { LookupRegistryPublisher } from './lookup-registry-publisher';
import { LookupHmacKeyStatePublisher } from './lookup-hmac-key-state-publisher';
import { LookupHmacKeyStateService, validateLookupHmacKeyMetadata } from './lookup-hmac-key-state';
import { PluginRunnerRegistryPublisher } from './plugin-runner-registry-publisher';
import { LookupBucketMigrationService } from './lookup-bucket-migration';
import { LookupScaleOutForecastService } from './lookup-scale-out-forecast';
import {
  AccountScaleOutForecastService,
  type AccountScaleOutForecastView,
} from './account-scale-out-forecast';
import { LookupRetentionProjectionService } from './lookup-retention-projection';
import { ReadReplicationService } from './read-replication';
import {
  runtimeRegistrySignerMetadata,
  signRuntimeRegistryPayload,
} from './runtime-registry-signer';
import { TenantDefaultAllocationService } from './tenant-default-allocation';
import {
  D1SigningKeyVerificationRepository,
  SigningKeyCandidateVerifier,
} from './signing-key-candidate-verifier';
import {
  D1LookupHmacCandidateVerificationRepository,
  LookupHmacCandidateVerifier,
} from './lookup-hmac-candidate-verifier';
import { BootstrapHandoffVerifier, D1BootstrapHandoffRepository } from './bootstrap-handoff';
import { TenantPlacementMigrationService } from './tenant-placement-migration';
import { TenantPlacementMigrationReconciler } from './tenant-placement-migration-reconciler';
import { D1ShardCleanupRepository } from './shard-cleanup-repository';
import { ShardCleanupService } from './shard-cleanup';
import { PluginDynamicWorkerDesiredStateService } from './plugin-dynamic-worker-desired-state';
import { PluginResourceReconciler } from './plugin-resource-reconciler';
import { PluginResourceMigrationReconciler } from './plugin-resource-migration-reconciler';
import { PluginResourceBindingReconciler } from './plugin-resource-binding-reconciler';
import { ServiceSiteBindingService } from './service-site-binding';
import { D1ServiceSiteBindingRepository } from './service-site-binding-repository';
import { ServiceSiteBindingReconciler } from './service-site-binding-reconciler';
import { PluginResourceCleanupService } from './plugin-resource-cleanup';
import { handoffPluginResourceOperationsToSetup } from './plugin-resource-operator-handoff';
import { TenantDisasterRecoveryService } from './tenant-disaster-recovery';
import { BoundedServiceBindingInvocationBudget } from './service-binding-invocation-budget';
import {
  admitInitialBootstrapAcceleration,
  advanceInitialBootstrap,
  bootstrapAcceleratorFailureCode,
  releaseInitialBootstrapAcceleration,
} from './bootstrap-accelerator';
import { ReleaseMigrationRolloutReconciler } from './release-migration-rollout-reconciler';
import { getControlStorageTopology } from './storage-topology';
import {
  getR2BucketMetricInventory,
  reportR2BucketMetrics,
  scanControlR2BucketMetrics,
} from './r2-bucket-metrics';

function service(env: ControlEnv): ControlService {
  return new ControlService({
    repository: new D1ControlRepository(env.CONTROL_DB),
    env,
    now: () => Math.floor(Date.now() / 1000),
  });
}

const ACCOUNT_SCALE_OUT_TERMINAL_ERROR =
  /^(?:invalid_[a-z0-9_]+|control_(?:d1_resource_limit|environment_not_found|residency_partition_not_found|resource_policy_not_found|tenant_placement_policy_missing|operation_idempotency_conflict))$/u;

async function reconcileAccountScaleOut(
  env: ControlEnv,
  environmentId: string,
  tenantId?: string
): Promise<AccountScaleOutForecastView[]> {
  const now = () => Math.floor(Date.now() / 1000);
  const forecast = new AccountScaleOutForecastService(env.CONTROL_DB, now);
  const reconciliation = await forecast.observe(environmentId, tenantId);
  if (reconciliation.capacityRequests.length === 0) return reconciliation.views;

  const d1Token = env.CLOUDFLARE_D1_API_TOKEN?.trim();
  const workersToken = env.CLOUDFLARE_WORKERS_API_TOKEN?.trim();
  if (
    env.AUTHRIM_AUTOMATIC_PROVISIONING !== 'true' ||
    !d1Token ||
    !workersToken ||
    d1Token === workersToken
  ) {
    return reconciliation.views;
  }
  const repository = new D1ControlRepository(env.CONTROL_DB);
  if (!(await repository.hasReadyAutomaticProvisioning())) return reconciliation.views;
  const control = new ControlService({ repository, env, now });

  for (const request of reconciliation.capacityRequests) {
    let capacity: Awaited<ReturnType<ControlService['requestAccountScaleOutCapacity']>>;
    try {
      capacity = await control.requestAccountScaleOutCapacity(request, environmentId);
    } catch (error) {
      const terminalErrorCode =
        error instanceof Error && ACCOUNT_SCALE_OUT_TERMINAL_ERROR.test(error.message)
          ? error.message
          : null;
      await forecast.recordCapacityRequestFailure(
        request,
        terminalErrorCode ?? 'account_scale_out_capacity_request_retry',
        terminalErrorCode !== null
      );
      continue;
    }
    if (!capacity.operation) {
      await forecast.recordCapacityRequestFailure(
        request,
        'account_scale_out_capacity_operation_pending',
        false
      );
      continue;
    }
    await forecast.recordProvisioningOperation({
      request,
      operationId: capacity.operation.operationId,
      operationStatus: capacity.operation.status,
      lastErrorCode: capacity.operation.lastErrorCode,
    });
  }
  return reconciliation.views;
}

const log = createLogger().module('CONTROL_RPC');
const SAFE_INTERNAL_ERROR_NAME = /^[a-zA-Z][a-zA-Z0-9]{0,79}$/u;

const EXPOSED_RPC_ERROR =
  /^(invalid_[a-z0-9_]+|backup_[a-z0-9_]+|directory_rewrite_[a-z0-9_]+|lookup_hmac_[a-z0-9_]+|lookup_scale_out_[a-z0-9_]+|read_replication_[a-z0-9_]+|service_site_[a-z0-9_]+|control_(rpc_caller_unauthorized|environment_not_found|residency_partition_not_found|resource_policy_not_found|d1_resource_limit|destructive_operations_disabled|capacity_[a-z0-9_]+|operation_idempotency_conflict|operation_retry_(conflict|not_retryable)|release_rollout_retry_(conflict|not_retryable)|operation_cancel_(conflict|not_allowed)|operation_restore_(conflict|not_allowed)|account_allocation_idempotency_conflict|account_allocation_capacity_unavailable|account_allocation_release_(committed|not_found)|worker_inventory_drift_review_conflict|tenant_dr_[a-z0-9_]+|tenant_default_allocation_[a-z0-9_]+|tenant_placement_policy_[a-z0-9_]+|tenant_runtime_route_observation_[a-z0-9_]+|tenant_placement_migration_[a-z0-9_]+|tenant_region_shard_[a-z0-9_]+|tenant_shard_assignment_[a-z0-9_]+|shard_(quarantine|cleanup)_[a-z0-9_]+|lookup_bucket_[a-z0-9_]+|lookup_retention_[a-z0-9_]+|account_legal_hold_[a-z0-9_]+|plugin_[a-z0-9_]+))$/u;

async function rpcResult<T>(operation: () => Promise<T>, action = 'unknown'): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error && EXPOSED_RPC_ERROR.test(error.message)) {
      throw new Error(error.message);
    }
    const incidentId = crypto.randomUUID();
    const errorType =
      error instanceof Error && SAFE_INTERNAL_ERROR_NAME.test(error.name)
        ? error.name
        : 'NonErrorThrow';
    log.error('Control RPC failed', {
      action,
      requestId: incidentId,
      errorType,
    });
    throw new Error('control_internal_error');
  }
}

function validRpcProps(props: ControlRpcProps): boolean {
  return (
    props?.audience === 'authrim-control-v1' &&
    typeof props.environmentId === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(props.environmentId)
  );
}

function authorizedCaller(props: ControlRpcProps): ControlRpcProps & { caller: 'ar-management' } {
  if (props?.caller !== 'ar-management' || !validRpcProps(props)) {
    throw new Error('control_rpc_caller_unauthorized');
  }
  return props as ControlRpcProps & { caller: 'ar-management' };
}

/** SAML Admin routes read release rollout status to enforce the same mutation fence as Management. */
function authorizedRolloutStatusCaller(
  props: ControlRpcProps
): ControlRpcProps & { caller: 'ar-management' | 'ar-saml' } {
  if ((props?.caller !== 'ar-management' && props?.caller !== 'ar-saml') || !validRpcProps(props)) {
    throw new Error('control_rpc_caller_unauthorized');
  }
  return props as ControlRpcProps & { caller: 'ar-management' | 'ar-saml' };
}

/** The log writer needs tenant admission, not Control's administrative RPCs. */
function authorizedTenantMutationCaller(props: ControlRpcProps): ControlRpcProps {
  if (
    (props?.caller !== 'ar-management' && props?.caller !== 'ar-lib-core') ||
    !validRpcProps(props)
  )
    throw new Error('control_rpc_caller_unauthorized');
  return props;
}

function authorizedMetricReporter(
  props: ControlRpcProps
): ControlRpcProps & { caller: Exclude<ControlR2MetricOwner, 'ar-control'> } {
  if (
    (props?.caller !== 'ar-management' && props?.caller !== 'ar-plugin-runner') ||
    !validRpcProps(props)
  ) {
    throw new Error('control_rpc_caller_unauthorized');
  }
  return props as ControlRpcProps & {
    caller: Exclude<ControlR2MetricOwner, 'ar-control'>;
  };
}

function findingIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) {
    throw new Error('invalid_worker_inventory_drift_finding_ids');
  }
  const ids = input.map((value) => {
    if (
      typeof value !== 'string' ||
      value.length > 512 ||
      !/^drift:[a-zA-Z0-9._:-]+:actual_only:[a-zA-Z0-9._-]+$/u.test(value)
    ) {
      throw new Error('invalid_worker_inventory_drift_finding_ids');
    }
    return value;
  });
  if (new Set(ids).size !== ids.length) {
    throw new Error('invalid_worker_inventory_drift_finding_ids');
  }
  return ids;
}

function driftFinding(row: {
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
}): ControlWorkerInventoryDriftFinding {
  return {
    findingId: row.finding_id,
    environmentId: row.environment_id,
    workerScriptName: row.worker_script_name,
    findingKind: row.finding_kind,
    severity: row.severity,
    reviewState: row.review_state,
    notificationState: row.notification_state,
    firstObservedAt: row.first_observed_at,
    lastObservedAt: row.last_observed_at,
    resolvedAt: row.resolved_at,
    notifiedAt: row.notified_at,
  };
}

function driftReviewRequest(input: unknown): ControlWorkerInventoryDriftReviewRequest {
  const value = exactInput(
    input,
    ['findingId', 'disposition', 'reviewedBy', 'idempotencyKey'],
    'invalid_worker_inventory_drift_review'
  );
  const findingId = findingIds([value.findingId])[0];
  if (
    (value.disposition !== 'reviewed' && value.disposition !== 'dismissed') ||
    typeof value.reviewedBy !== 'string' ||
    value.reviewedBy.length === 0 ||
    value.reviewedBy.length > 200 ||
    Array.from(value.reviewedBy).some((character) => character.charCodeAt(0) < 0x20) ||
    typeof value.idempotencyKey !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.idempotencyKey)
  ) {
    throw new Error('invalid_worker_inventory_drift_review');
  }
  return {
    findingId,
    disposition: value.disposition,
    reviewedBy: value.reviewedBy,
    idempotencyKey: value.idempotencyKey,
  };
}

function provisioningOperationId(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(input)) {
    throw new Error('invalid_operation_id');
  }
  return input;
}

function provisioningOperationRetry(input: unknown): ControlProvisioningOperationRetryRequest {
  const value = exactInput(
    input,
    ['operationId', 'stepKey', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_operation_retry_request'
  );
  if (
    (value.stepKey !== 'create_d1' &&
      value.stepKey !== 'apply_migrations' &&
      value.stepKey !== 'reconcile_worker_bindings') ||
    value.reasonCode !== 'operator_retry' ||
    typeof value.requestedById !== 'string' ||
    value.requestedById.length < 1 ||
    value.requestedById.length > 200 ||
    Array.from(value.requestedById).some((character) => character.charCodeAt(0) < 0x20) ||
    typeof value.idempotencyKey !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.idempotencyKey)
  ) {
    throw new Error('invalid_operation_retry_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    stepKey: value.stepKey,
    requestedById: value.requestedById,
    reasonCode: value.reasonCode,
    idempotencyKey: value.idempotencyKey,
  };
}

function releaseRolloutRetryTarget(input: unknown): ControlReleaseRolloutRetryTargetRequest {
  const value = exactInput(
    input,
    ['operationId', 'targetId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_release_rollout_retry_request'
  );
  if (
    value.reasonCode !== 'operator_retry_release_target' ||
    typeof value.requestedById !== 'string' ||
    value.requestedById.length < 1 ||
    value.requestedById.length > 200 ||
    Array.from(value.requestedById).some((character) => character.charCodeAt(0) < 0x20) ||
    typeof value.idempotencyKey !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.idempotencyKey)
  ) {
    throw new Error('invalid_release_rollout_retry_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    targetId: provisioningOperationId(value.targetId),
    requestedById: value.requestedById,
    reasonCode: value.reasonCode,
    idempotencyKey: value.idempotencyKey,
  };
}

function provisioningOperationCancel(input: unknown): ControlProvisioningOperationCancelRequest {
  const value = exactInput(
    input,
    ['operationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_operation_cancel_request'
  );
  if (
    value.reasonCode !== 'operator_cancel' ||
    typeof value.requestedById !== 'string' ||
    value.requestedById.length < 1 ||
    value.requestedById.length > 200 ||
    Array.from(value.requestedById).some((character) => character.charCodeAt(0) < 0x20) ||
    typeof value.idempotencyKey !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.idempotencyKey)
  ) {
    throw new Error('invalid_operation_cancel_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    requestedById: value.requestedById,
    reasonCode: value.reasonCode,
    idempotencyKey: value.idempotencyKey,
  };
}

function provisioningOperationRestore(input: unknown): ControlProvisioningOperationRestoreRequest {
  const value = exactInput(
    input,
    ['operationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_operation_restore_request'
  );
  if (
    value.reasonCode !== 'operator_restore_previous_settings' ||
    typeof value.requestedById !== 'string' ||
    value.requestedById.length < 1 ||
    value.requestedById.length > 200 ||
    Array.from(value.requestedById).some((character) => character.charCodeAt(0) < 0x20) ||
    typeof value.idempotencyKey !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.idempotencyKey)
  ) {
    throw new Error('invalid_operation_restore_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    requestedById: value.requestedById,
    reasonCode: value.reasonCode,
    idempotencyKey: value.idempotencyKey,
  };
}

function operatorText(value: unknown, code: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 200 ||
    Array.from(value).some((character) => character.charCodeAt(0) < 0x20)
  ) {
    throw new Error(code);
  }
  return value;
}

function shardQuarantineRequest(input: unknown): ControlShardQuarantineRequest {
  const value = exactInput(
    input,
    ['shardId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_shard_quarantine_request'
  );
  if (value.reasonCode !== 'operator_quarantine') {
    throw new Error('invalid_shard_quarantine_request');
  }
  return {
    shardId: provisioningOperationId(value.shardId),
    requestedById: operatorText(value.requestedById, 'invalid_shard_quarantine_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function shardCleanupApprovalRequest(input: unknown): ControlShardCleanupApprovalRequest {
  const value = exactInput(
    input,
    [
      'quarantineOperationId',
      'requestedById',
      'reasonCode',
      'idempotencyKey',
      'confirmation',
      'exportMode',
      'exportEvidenceId',
      'deleteDatabase',
    ],
    'invalid_shard_cleanup_approval_request'
  );
  if (
    value.reasonCode !== 'operator_approve_cleanup' ||
    value.confirmation !== 'DELETE_RETIRED_TENANT_SHARD' ||
    (value.exportMode !== 'skipped' && value.exportMode !== 'manual_verified') ||
    (value.exportEvidenceId !== null &&
      (typeof value.exportEvidenceId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(value.exportEvidenceId))) ||
    value.deleteDatabase !== true
  ) {
    throw new Error('invalid_shard_cleanup_approval_request');
  }
  return {
    quarantineOperationId: provisioningOperationId(value.quarantineOperationId),
    requestedById: operatorText(value.requestedById, 'invalid_shard_cleanup_approval_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
    confirmation: value.confirmation,
    exportMode: value.exportMode,
    exportEvidenceId: value.exportEvidenceId,
    deleteDatabase: true,
  };
}

function shardCleanupRetryRequest(input: unknown): ControlShardCleanupRetryRequest {
  const value = exactInput(
    input,
    ['cleanupOperationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_shard_cleanup_retry_request'
  );
  if (value.reasonCode !== 'operator_retry_cleanup') {
    throw new Error('invalid_shard_cleanup_retry_request');
  }
  return {
    cleanupOperationId: provisioningOperationId(value.cleanupOperationId),
    requestedById: operatorText(value.requestedById, 'invalid_shard_cleanup_retry_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function shardQuarantineRetryRequest(input: unknown): ControlShardQuarantineRetryRequest {
  const value = exactInput(
    input,
    ['quarantineOperationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_shard_quarantine_retry_request'
  );
  if (value.reasonCode !== 'operator_retry_quarantine') {
    throw new Error('invalid_shard_quarantine_retry_request');
  }
  return {
    quarantineOperationId: provisioningOperationId(value.quarantineOperationId),
    requestedById: operatorText(value.requestedById, 'invalid_shard_quarantine_retry_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function accountDirectorySourcePage(input: unknown): {
  afterShardId: string | null;
  limit: number;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_account_directory_source_page');
  }
  const value = input as Record<string, unknown>;
  const afterShardId = value.afterShardId;
  if (
    afterShardId !== null &&
    (typeof afterShardId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(afterShardId))
  ) {
    throw new Error('invalid_account_directory_source_page');
  }
  if (
    !Number.isSafeInteger(value.limit) ||
    (value.limit as number) < 1 ||
    (value.limit as number) > 100
  ) {
    throw new Error('invalid_account_directory_source_page');
  }
  return { afterShardId, limit: value.limit as number };
}

function accountRouteSourcePage(input: unknown): {
  dataRole: ControlAccountDataRole;
  afterShardId: string | null;
  limit: number;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_account_route_source_page');
  }
  const value = input as Record<string, unknown>;
  if (value.dataRole !== 'tenant_core/users' && value.dataRole !== 'tenant_pii') {
    throw new Error('invalid_account_route_source_page');
  }
  const page = accountDirectorySourcePage({
    afterShardId: value.afterShardId,
    limit: value.limit,
  });
  if (
    Object.keys(value).length !== 3 ||
    Object.keys(value).some((key) => !['dataRole', 'afterShardId', 'limit'].includes(key))
  ) {
    throw new Error('invalid_account_route_source_page');
  }
  return { dataRole: value.dataRole, ...page };
}

function exactInput(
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

function tenantDrStart(input: unknown): ControlTenantDisasterRecoveryStartRequest {
  const value = exactInput(
    input,
    ['tenantId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_tenant_disaster_recovery_request'
  );
  if (value.reasonCode !== 'operator_disaster_recovery') {
    throw new Error('invalid_tenant_disaster_recovery_request');
  }
  return {
    tenantId: provisioningOperationId(value.tenantId),
    requestedById: operatorText(value.requestedById, 'invalid_tenant_disaster_recovery_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function tenantDrDeny(input: unknown): ControlTenantDisasterRecoveryDenyObservationRequest {
  const value = exactInput(
    input,
    ['operationId', 'runtimeGeneration', 'denyRegistryGeneration'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    runtimeGeneration: value.runtimeGeneration as number,
    denyRegistryGeneration: value.denyRegistryGeneration as number,
  };
}

function tenantDrRestore(input: unknown): ControlTenantDisasterRecoveryRestoreConfirmationRequest {
  const value = exactInput(
    input,
    ['operationId', 'restoreReferenceDigest', 'restoredAt', 'requestedById', 'idempotencyKey'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    restoreReferenceDigest: value.restoreReferenceDigest as string,
    restoredAt: value.restoredAt as number,
    requestedById: operatorText(value.requestedById, 'invalid_tenant_disaster_recovery_request'),
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function tenantDrVerification(input: unknown): ControlTenantDisasterRecoveryVerificationRequest {
  const value = exactInput(
    input,
    ['operationId', 'stage', 'pinnedRouteGeneration', 'targets'],
    'invalid_tenant_disaster_recovery_request'
  );
  if (
    (value.stage !== 'migration' &&
      value.stage !== 'lookup_reprojection' &&
      value.stage !== 'binding_smoke') ||
    !Array.isArray(value.targets) ||
    value.targets.length < 1 ||
    value.targets.length > 100
  ) {
    throw new Error('invalid_tenant_disaster_recovery_request');
  }
  const targets = value.targets.map((target) => {
    const item = exactInput(
      target,
      [
        'shardId',
        'providerDatabaseId',
        'shardGeneration',
        'bindingRef',
        'releaseId',
        'manifestDigest',
      ],
      'invalid_tenant_disaster_recovery_request'
    );
    return {
      shardId: provisioningOperationId(item.shardId),
      providerDatabaseId: provisioningOperationId(item.providerDatabaseId),
      shardGeneration: item.shardGeneration as number,
      bindingRef: item.bindingRef as string,
      releaseId: provisioningOperationId(item.releaseId),
      manifestDigest: item.manifestDigest as string,
    };
  });
  if (new Set(targets.map((target) => target.shardId)).size !== targets.length) {
    throw new Error('invalid_tenant_disaster_recovery_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    stage: value.stage,
    pinnedRouteGeneration: value.pinnedRouteGeneration as number,
    targets,
  };
}

function tenantDrLookupClaim(input: unknown): ControlTenantDisasterRecoveryLookupClaimRequest {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'registryDigest', 'lookupShardCount'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    ownerId: provisioningOperationId(value.ownerId),
    registryDigest: value.registryDigest as string,
    lookupShardCount: value.lookupShardCount as number,
  };
}

function tenantDrLookupClaimNext(
  input: unknown
): ControlTenantDisasterRecoveryLookupClaimNextRequest {
  const value = exactInput(
    input,
    ['ownerId', 'registryDigest', 'lookupShardCount'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    ownerId: provisioningOperationId(value.ownerId),
    registryDigest: value.registryDigest as string,
    lookupShardCount: value.lookupShardCount as number,
  };
}

function tenantDrLookupCheckpoint(
  input: unknown
): ControlTenantDisasterRecoveryLookupCheckpointRequest {
  const value = exactInput(
    input,
    [
      'operationId',
      'ownerId',
      'fencingToken',
      'registryDigest',
      'lookupShardCount',
      'stage',
      'nextStage',
      'targetIndex',
      'afterCreatedAt',
      'afterId',
      'afterRowId',
      'projectedRowsDelta',
      'verifiedRowsDelta',
    ],
    'invalid_tenant_disaster_recovery_request'
  );
  return value as unknown as ControlTenantDisasterRecoveryLookupCheckpointRequest;
}

function tenantDrLookupComplete(
  input: unknown
): ControlTenantDisasterRecoveryLookupCompleteRequest {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'registryDigest'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    ownerId: provisioningOperationId(value.ownerId),
    fencingToken: value.fencingToken as number,
    registryDigest: value.registryDigest as string,
  };
}

function tenantDrReassertClaimNext(
  input: unknown
): ControlTenantDisasterRecoveryDeletionReassertClaimNextRequest {
  const value = exactInput(input, ['ownerId'], 'invalid_tenant_disaster_recovery_request');
  return { ownerId: provisioningOperationId(value.ownerId) };
}

function tenantDrReassertCheckpoint(
  input: unknown
): ControlTenantDisasterRecoveryDeletionReassertCheckpointRequest {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'afterCreatedAt', 'afterId', 'reassertedDelta'],
    'invalid_tenant_disaster_recovery_request'
  );
  return value as unknown as ControlTenantDisasterRecoveryDeletionReassertCheckpointRequest;
}

function tenantDrReassertComplete(
  input: unknown
): ControlTenantDisasterRecoveryDeletionReassertCompleteRequest {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    ownerId: provisioningOperationId(value.ownerId),
    fencingToken: value.fencingToken as number,
  };
}

function tenantDrReactivation(input: unknown): ControlTenantDisasterRecoveryReactivationRequest {
  const value = exactInput(
    input,
    ['operationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_tenant_disaster_recovery_request'
  );
  if (value.reasonCode !== 'operator_reactivate_recovered_tenant') {
    throw new Error('invalid_tenant_disaster_recovery_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    requestedById: operatorText(value.requestedById, 'invalid_tenant_disaster_recovery_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function tenantDrReactivationObservation(
  input: unknown
): ControlTenantDisasterRecoveryReactivationObservationRequest {
  const value = exactInput(
    input,
    ['operationId', 'runtimeGeneration', 'pinnedRouteGeneration'],
    'invalid_tenant_disaster_recovery_request'
  );
  return {
    operationId: provisioningOperationId(value.operationId),
    runtimeGeneration: value.runtimeGeneration as number,
    pinnedRouteGeneration: value.pinnedRouteGeneration as number,
  };
}

function tenantDrCancel(input: unknown): ControlTenantDisasterRecoveryCancelRequest {
  const value = exactInput(
    input,
    ['operationId', 'requestedById', 'reasonCode', 'idempotencyKey'],
    'invalid_tenant_disaster_recovery_request'
  );
  if (value.reasonCode !== 'operator_cancel_before_deny') {
    throw new Error('invalid_tenant_disaster_recovery_request');
  }
  return {
    operationId: provisioningOperationId(value.operationId),
    requestedById: operatorText(value.requestedById, 'invalid_tenant_disaster_recovery_request'),
    reasonCode: value.reasonCode,
    idempotencyKey: provisioningOperationId(value.idempotencyKey),
  };
}

function initialLookupHmacKeyState(input: unknown) {
  const value = exactInput(input, ['current'], 'invalid_lookup_hmac_key_state_initialization');
  return { current: validateLookupHmacKeyMetadata(value.current) };
}

function lookupHmacRotationStart(input: unknown) {
  const value = exactInput(
    input,
    ['candidate', 'idempotencyKey', 'ownerId'],
    'invalid_lookup_hmac_rotation_start'
  );
  return {
    candidate: validateLookupHmacKeyMetadata(value.candidate),
    idempotencyKey: value.idempotencyKey as string,
    ownerId: value.ownerId as string,
  };
}

function lookupHmacRotationMutation(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken'],
    'invalid_lookup_hmac_rotation_mutation'
  );
  return {
    operationId: value.operationId as string,
    ownerId: value.ownerId as string,
    fencingToken: value.fencingToken as number,
  };
}

function lookupHmacRotationCheckpoint(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'checkpoint', 'sourceRowCount'],
    'invalid_lookup_hmac_rotation_checkpoint'
  );
  return {
    ...lookupHmacRotationMutation({
      operationId: value.operationId,
      ownerId: value.ownerId,
      fencingToken: value.fencingToken,
    }),
    checkpoint: value.checkpoint as Record<string, unknown>,
    sourceRowCount: value.sourceRowCount as number,
  };
}

function lookupHmacRotationSourceCheckpoint(input: unknown) {
  const value = exactInput(
    input,
    [
      'operationId',
      'ownerId',
      'fencingToken',
      'sourceKind',
      'shardId',
      'cursor',
      'sourceRowCount',
      'complete',
    ],
    'invalid_lookup_hmac_source_checkpoint'
  );
  return {
    ...lookupHmacRotationMutation({
      operationId: value.operationId,
      ownerId: value.ownerId,
      fencingToken: value.fencingToken,
    }),
    sourceKind: value.sourceKind as 'account_id' | 'email_exact' | 'external_subject',
    shardId: value.shardId as string,
    cursor: value.cursor as Record<string, unknown>,
    sourceRowCount: value.sourceRowCount as number,
    complete: value.complete as boolean,
  };
}

function lookupHmacRotationVerification(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'currentRowCount', 'result'],
    'invalid_lookup_hmac_verification'
  );
  return {
    ...lookupHmacRotationMutation({
      operationId: value.operationId,
      ownerId: value.ownerId,
      fencingToken: value.fencingToken,
    }),
    currentRowCount: value.currentRowCount as number,
    result: value.result as {
      sourceShardsComplete: boolean;
      currentRowsValid: boolean;
      reservationsValid: boolean;
      routeReferencesValid: boolean;
    },
  };
}

function lookupHmacRotationVerificationShardCheckpoint(input: unknown) {
  const value = exactInput(
    input,
    [
      'operationId',
      'ownerId',
      'fencingToken',
      'lookupShardId',
      'cursor',
      'currentRowCount',
      'result',
      'complete',
    ],
    'invalid_lookup_hmac_verification_checkpoint'
  );
  return {
    ...lookupHmacRotationMutation({
      operationId: value.operationId,
      ownerId: value.ownerId,
      fencingToken: value.fencingToken,
    }),
    lookupShardId: value.lookupShardId as string,
    cursor: value.cursor as Record<string, unknown>,
    currentRowCount: value.currentRowCount as number,
    result: value.result as {
      currentRowsValid: boolean;
      reservationsValid: boolean;
      routeReferencesValid: boolean;
    },
    complete: value.complete as boolean,
  };
}

function lookupBucketMigrationStart(input: unknown) {
  const value = exactInput(
    input,
    ['virtualBucket', 'targetLookupShardId', 'idempotencyKey', 'ownerId'],
    'invalid_lookup_bucket_migration_start'
  );
  return {
    virtualBucket: value.virtualBucket as number,
    targetLookupShardId: value.targetLookupShardId as string,
    idempotencyKey: value.idempotencyKey as string,
    ownerId: value.ownerId as string,
  };
}

function lookupBucketMigrationClaim(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId'],
    'invalid_lookup_bucket_migration_claim'
  );
  return { operationId: value.operationId as string, ownerId: value.ownerId as string };
}

function lookupBucketMigrationCheckpoint(input: unknown) {
  const value = exactInput(
    input,
    [
      'operationId',
      'ownerId',
      'fencingToken',
      'expectedState',
      'nextState',
      'backfillCursor',
      'sourceRowCount',
      'targetRowCount',
      'verificationDigest',
    ],
    'invalid_lookup_bucket_migration_checkpoint'
  );
  return value as unknown as Parameters<LookupBucketMigrationService['checkpoint']>[1];
}

function lookupBucketMigrationCutover(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken'],
    'invalid_lookup_bucket_migration_cutover'
  );
  return value as unknown as Parameters<LookupBucketMigrationService['prepareCutover']>[1];
}

function lookupBucketMigrationComplete(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'oldRowsQuarantined'],
    'invalid_lookup_bucket_migration_complete'
  );
  return value as unknown as Parameters<LookupBucketMigrationService['complete']>[1];
}

function lookupBucketMigrationBlock(input: unknown) {
  const value = exactInput(
    input,
    ['operationId', 'ownerId', 'fencingToken', 'errorCode'],
    'invalid_lookup_bucket_migration_block'
  );
  return value as unknown as Parameters<LookupBucketMigrationService['block']>[1];
}

function lookupBucketLoadSnapshot(input: unknown) {
  const value = exactInput(
    input,
    ['ownerId', 'observedAt', 'buckets'],
    'invalid_lookup_bucket_load_snapshot'
  );
  if (!Array.isArray(value.buckets)) throw new Error('invalid_lookup_bucket_load_snapshot');
  return {
    ownerId: value.ownerId as string,
    observedAt: value.observedAt as number,
    buckets: value.buckets.map((candidate) =>
      exactInput(
        candidate,
        [
          'virtualBucket',
          'lookupShardId',
          'assignmentGeneration',
          'activeIdentifierCount',
          'activeAliasCount',
          'successfulRoutePublicationCount',
          'publicationCounterUpdatedAt',
          'counterUpdatedAt',
        ],
        'invalid_lookup_bucket_load_observation'
      )
    ),
  } as unknown as Parameters<LookupBucketMigrationService['planNextAutomaticMigration']>[1];
}

function lookupBucket(input: unknown): number {
  const value = exactInput(input, ['virtualBucket'], 'invalid_lookup_bucket_route_request');
  if (
    !Number.isSafeInteger(value.virtualBucket) ||
    (value.virtualBucket as number) < 0 ||
    (value.virtualBucket as number) > LOOKUP_MAX_VIRTUAL_BUCKET
  ) {
    throw new Error('invalid_lookup_bucket_route_request');
  }
  return value.virtualBucket as number;
}

function lookupBucketVersion(input: unknown): {
  virtualBucket: number;
  assignmentGeneration: number;
} {
  const value = exactInput(
    input,
    ['virtualBucket', 'assignmentGeneration'],
    'invalid_lookup_bucket_route_version_request'
  );
  const virtualBucket = lookupBucket({ virtualBucket: value.virtualBucket });
  if (
    !Number.isSafeInteger(value.assignmentGeneration) ||
    (value.assignmentGeneration as number) < 1
  ) {
    throw new Error('invalid_lookup_bucket_route_version_request');
  }
  return { virtualBucket, assignmentGeneration: value.assignmentGeneration as number };
}

function serviceSiteBindingRequest(input: unknown): ControlServiceSiteBindingRequest {
  const value = exactInput(
    input,
    ['desiredState', 'workerName', 'idempotencyKey', 'requestedById'],
    'invalid_service_site_binding_request'
  );
  if (
    (value.desiredState !== 'attached' && value.desiredState !== 'detached') ||
    (value.workerName !== null && typeof value.workerName !== 'string') ||
    typeof value.idempotencyKey !== 'string' ||
    typeof value.requestedById !== 'string'
  ) {
    throw new Error('invalid_service_site_binding_request');
  }
  return value as unknown as ControlServiceSiteBindingRequest;
}

function readReplicationStart(input: unknown): ControlReadReplicationStartRequest {
  const value = exactInput(
    input,
    ['desiredMode', 'idempotencyKey', 'requestedById'],
    'invalid_read_replication_rollout_request'
  );
  return {
    desiredMode: value.desiredMode as ControlReadReplicationStartRequest['desiredMode'],
    idempotencyKey: value.idempotencyKey as string,
    requestedById: value.requestedById as string,
  };
}

function tenantPlacementMigrationStart(
  input: unknown
): ControlTenantPlacementMigrationStartRequest {
  const value = exactInput(
    input,
    ['tenantId', 'targetIsolationPolicy', 'idempotencyKey', 'requestedById'],
    'invalid_tenant_placement_migration_request'
  );
  if (value.targetIsolationPolicy !== 'tenant_exclusive') {
    throw new Error('invalid_tenant_placement_migration_request');
  }
  return {
    tenantId: value.tenantId as string,
    targetIsolationPolicy: 'tenant_exclusive',
    idempotencyKey: value.idempotencyKey as string,
    requestedById: value.requestedById as string,
  };
}

function tenantPlacementMigrationMutation(
  input: unknown
): ControlTenantPlacementMigrationMutationRequest {
  const value = exactInput(
    input,
    ['operationId', 'requestedById', 'idempotencyKey'],
    'invalid_tenant_placement_migration_request'
  );
  return {
    operationId: value.operationId as string,
    requestedById: value.requestedById as string,
    idempotencyKey: value.idempotencyKey as string,
  };
}

/** Exact public entrypoint inventory; private helpers are not RPC-callable. */
export const SAML_DR_CONTROL_SURFACE = {
  guarded: [
    'publishTenantBackupRuntimeState',
    'fetch',
    'reportR2BucketMetrics',
    'requestCapacityProvisioning',
    'ensureTenantShardCapacity',
    'preparePluginDynamicWorkerResources',
    'syncPluginDynamicWorkerObservedState',
    'requestPluginResourceCleanup',
    'finalizeTenantDeletionControlState',
    'registerTenantPlacementPolicy',
    'activateTenantPlacementPolicy',
    'startTenantPlacementMigration',
    'cancelTenantPlacementMigration',
    'beginTenantPlacementRouteCutover',
    'commitTenantPlacementMigration',
    'finalizeTenantPlacementMigrationCutover',
    'approveTenantPlacementMigrationPurge',
    'retryReleaseMigrationRolloutTarget',
    'retryProvisioningOperationStep',
    'cancelProvisioningOperation',
    'restoreProvisioningOperationPreviousSettings',
    'startTenantDisasterRecovery',
    'observeTenantDisasterRecoveryDeny',
    'confirmTenantDisasterRecoveryRestore',
    'recordTenantDisasterRecoveryVerification',
    'claimTenantDisasterRecoveryLookupReprojection',
    'claimNextTenantDisasterRecoveryLookupReprojection',
    'checkpointTenantDisasterRecoveryLookupReprojection',
    'completeTenantDisasterRecoveryLookupReprojection',
    'claimNextTenantDisasterRecoveryDeletionReassert',
    'checkpointTenantDisasterRecoveryDeletionReassert',
    'completeTenantDisasterRecoveryDeletionReassert',
    'requestTenantDisasterRecoveryReactivation',
    'completeTenantDisasterRecoveryReactivation',
    'cancelTenantDisasterRecovery',
    'quarantineShard',
    'retryShardQuarantine',
    'approveShardCleanup',
    'retryShardCleanup',
    'reserveTenantDefaultRoute',
    'commitTenantDefaultRoute',
    'releaseTenantDefaultRoute',
    'allocateAccountRoute',
    'tryAllocateAccountRoute',
    'commitAccountRoute',
    'releaseAccountRoute',
    'startLookupBucketMigration',
    'claimLookupBucketMigration',
    'claimNextLookupBucketMigration',
    'checkpointLookupBucketMigration',
    'releaseLookupBucketMigration',
    'cutoverLookupBucketMigration',
    'completeLookupBucketMigration',
    'blockLookupBucketMigration',
    'planNextLookupBucketMigration',
    'reconcileLookupScaleOut',
    'applyLookupRetentionPolicyProjection',
    'applyAccountLegalHoldProjection',
    'startReadReplicationRollout',
    'requestServiceSiteBinding',
    'initializeLookupHmacKeyState',
    'startLookupHmacRotation',
    'activateLookupHmacRotation',
    'observeLookupHmacRotationGeneration',
    'claimNextLookupHmacRotation',
    'checkpointLookupHmacRotation',
    'getNextLookupHmacRotationSource',
    'checkpointLookupHmacRotationSource',
    'beginLookupHmacRotationVerification',
    'getNextLookupHmacRotationVerificationShard',
    'checkpointLookupHmacRotationVerificationShard',
    'finalizeLookupHmacRotationVerification',
    'recordLookupHmacRotationVerification',
    'completeLookupHmacRotationGrace',
    'reconcilePending',
    'replenishLowWatermark',
    'reviewWorkerInventoryDriftFinding',
    'acknowledgeWorkerInventoryDriftNotifications',
    'scheduled',
  ],
  boundary: [
    'acquireEnvironmentBackupMutationPermit',
    'acquireTenantBackupMutationPermit',
    'completeEnvironmentBackupMutationPermit',
    'completeTenantBackupMutationPermit',
    'tenantBackupExportNotice',
    'tenantBackupSnapshotBoundary',
  ],
  readonly: [
    'getLookupBucketWriteRoute',
    'getLookupHmacRotation',
    'getLookupHmacVerificationStatus',
    'getLookupRetentionProjectionStatus',
    'getOperationStatus',
    'getPluginDynamicWorkerResourcePreparation',
    'getPluginResourceCleanup',
    'getProvisioningAuthorityStatus',
    'getProvisioningOperation',
    'getR2BucketMetrics',
    'getReadReplicationStatus',
    'getServiceSiteBindingStatus',
    'getReleaseMigrationRolloutStatus',
    'getRuntimeRegistrySignerMetadata',
    'getShardCleanupCandidate',
    'getStorageTopology',
    'getTenantDeletionInventory',
    'getTenantDisasterRecovery',
    'getTenantPlacementMigration',
    'getTenantPlacementPolicy',
    'getEnvironmentReplicationInventory',
    'getTenantProvisioningRegionShardPolicy',
    'getTenantProvisioningRouteTargets',
    'getTenantRegionShardPolicy',
    'getTenantRuntimeRouteTargets',
    'inspectSamlDrWriterCoverage',
    'listAccountDirectorySourceShards',
    'listAccountRouteSourceShards',
    'listPendingWorkerInventoryDriftFindings',
    'listShardCleanupCandidates',
    'listWorkerInventoryDriftFindings',
    'previewCapacityProvisioning',
    'resolveLookupBucketRouteVersion',
    'signRuntimeRegistryPayload',
    'validatePluginDynamicWorkerDesiredState',
  ],
} as const;

export default class ControlWorker extends WorkerEntrypoint<ControlEnv, ControlRpcProps> {
  #mutation<T>(
    operation: (env: ControlEnv) => Promise<T>,
    action = 'unknown',
    metrics = false
  ): Promise<T> {
    return rpcResult(async () => {
      if (this.env.ENABLE_SAML_DR_EXPORT === 'true') {
        const caller = metrics
          ? authorizedMetricReporter(this.ctx.props)
          : authorizedCaller(this.ctx.props);
        if (caller.environmentId !== this.env.AUTHRIM_ENVIRONMENT_NAME)
          throw new Error('control_rpc_caller_unauthorized');
      }
      return runControlSamlDrOperation(this.env, operation);
    }, action);
  }

  publishTenantBackupRuntimeState() {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const now = () => Math.floor(Date.now() / 1000);
      const publications = [
        new LookupRegistryPublisher(env, now).publishEnvironment(caller.environmentId),
        new LookupHmacKeyStatePublisher(env, now).publishEnvironment(caller.environmentId),
        new PluginRunnerRegistryPublisher(env, now).publishEnvironment(caller.environmentId),
      ] as const;
      if (env.ENABLE_SAML_DR_EXPORT === 'true')
        for (const publication of publications) samlDrWaitUntil(this.ctx, publication);
      const [lookupRegistry, lookupHmacKeyState, pluginRunnerRegistry] =
        await Promise.all(publications);
      const result = { lookupRegistry, lookupHmacKeyState, pluginRunnerRegistry };
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  async fetch(request?: Request): Promise<Response> {
    if (
      this.env.ENABLE_SAML_DR_EXPORT === 'true' &&
      request?.method === 'POST' &&
      new URL(request.url).pathname === '/api/internal/control/bootstrap/advance'
    ) {
      try {
        return await runControlSamlDrOperation(this.env, (env) => this.#fetch(request, env));
      } catch {
        return new Response(null, {
          status: 503,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
        });
      }
    }
    return this.#fetch(request, this.env);
  }

  async #fetch(request: Request | undefined, env: ControlEnv): Promise<Response> {
    if (!request) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/internal/control/bootstrap/advance') {
      const authorization = request.headers.get('Authorization');
      const match = authorization?.match(
        /^Bearer +([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/iu
      );
      if (!match) {
        return new Response(null, {
          status: 401,
          headers: { 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer' },
        });
      }
      const action = request.headers.get('X-Authrim-Bootstrap-Action');
      if (action !== null && action !== 'log_archive_readiness')
        return new Response(null, { status: 400 });
      const admission = await admitInitialBootstrapAcceleration({
        env: env,
        proof: match[1],
        ...(action === 'log_archive_readiness'
          ? { purpose: 'log_archive_readiness' as const }
          : {}),
      }).catch(() => null);
      if (!admission) {
        return new Response(null, {
          status: 401,
          headers: { 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer' },
        });
      }
      if (admission.state === 'inactive') {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      if (admission.state === 'acquired') {
        try {
          // Keep the authenticated request open until this bounded batch finishes. Returning first
          // made overlapping polls contend on the accelerator lease and hid execution failures.
          if (admission.claims.purpose === 'log_archive_readiness') {
            const attempt: unknown = await readRequestJsonWithLimit(request, 4096);
            assertLogIcebergReadinessAttempt(attempt);
            if ((await logIcebergReadinessAttemptDigest(attempt)) !== admission.claims.probeDigest)
              throw new Error('runtime_smoke_log_archive_scope_denied');
            const proof = await advanceLogArchiveReadiness(env, attempt);
            return Response.json(proof, {
              status: proof.state === 'ready' ? 200 : 202,
              headers: { 'Cache-Control': 'no-store' },
            });
          }
          await advanceInitialBootstrap({ env });
        } catch (error) {
          return new Response(null, {
            status: 503,
            headers: {
              'Cache-Control': 'no-store',
              'X-Authrim-Error-Code': bootstrapAcceleratorFailureCode(error),
            },
          });
        } finally {
          await releaseInitialBootstrapAcceleration({
            env: env,
            claims: admission.claims,
          });
        }
      }
      return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  previewCapacityProvisioning(input: unknown): Promise<ControlCapacityProvisioningPreview> {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const preview = await service(this.env).previewCapacityProvisioning(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(preview);
      return preview;
    });
  }

  reportR2BucketMetrics(input: unknown) {
    return this.#mutation(
      async (env) => {
        const caller = authorizedMetricReporter(this.ctx.props);
        const result = await reportR2BucketMetrics(
          env.CONTROL_DB,
          caller.environmentId,
          caller.caller,
          input
        );
        assertControlPlaneRecordIsSecretFree(result);
        return result;
      },
      'report_r2_bucket_metrics',
      true
    );
  }

  getR2BucketMetrics() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await getR2BucketMetricInventory(this.env.CONTROL_DB, caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  requestCapacityProvisioning(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      return service(env).requestCapacityProvisioning(input, caller.environmentId);
    });
  }

  getProvisioningAuthorityStatus() {
    return rpcResult(() => {
      const caller = authorizedCaller(this.ctx.props);
      return service(this.env).getProvisioningAuthorityStatus(caller.environmentId);
    });
  }

  getStorageTopology() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      let providerDatabases = null;
      try {
        providerDatabases = await createControlApiClients(this.env).d1.listD1Databases();
      } catch (error) {
        log.warn('Cloudflare D1 inventory unavailable for storage topology', {
          action: 'get_storage_topology',
          errorType:
            error instanceof Error && SAFE_INTERNAL_ERROR_NAME.test(error.name)
              ? error.name
              : 'NonErrorThrow',
        });
      }
      return getControlStorageTopology({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        generatedAt: Math.floor(Date.now() / 1000),
        providerDatabases,
      });
    }, 'get_storage_topology');
  }

  ensureTenantShardCapacity(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(env).ensureTenantShardCapacity(input, caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    }, 'ensure_tenant_shard_capacity');
  }

  getTenantRuntimeRouteTargets(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantRuntimeRouteTargets(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantProvisioningRouteTargets(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantProvisioningRouteTargets(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantRegionShardPolicy(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantRegionShardPolicy(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantProvisioningRegionShardPolicy(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantProvisioningRegionShardPolicy(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  validatePluginDynamicWorkerDesiredState(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new PluginDynamicWorkerDesiredStateService(this.env.CONTROL_DB).plan(
        caller.environmentId,
        input
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  preparePluginDynamicWorkerResources(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new PluginDynamicWorkerDesiredStateService(env.CONTROL_DB).prepare(
        caller.environmentId,
        input
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getPluginDynamicWorkerResourcePreparation(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new PluginDynamicWorkerDesiredStateService(
        this.env.CONTROL_DB
      ).getPreparation(caller.environmentId, input);
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  syncPluginDynamicWorkerObservedState(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new PluginDynamicWorkerDesiredStateService(env.CONTROL_DB).sync(
        caller.environmentId,
        input
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  requestPluginResourceCleanup(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(env);
      const result = await new PluginResourceCleanupService(
        env.CONTROL_DB,
        clients,
        () => Math.floor(Date.now() / 1000),
        env.CONTROL_DESTRUCTIVE_OPERATIONS_ENABLED === 'true'
      ).request(caller.environmentId, input);
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getPluginResourceCleanup(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(this.env);
      const result = await new PluginResourceCleanupService(
        this.env.CONTROL_DB,
        clients,
        () => Math.floor(Date.now() / 1000),
        this.env.CONTROL_DESTRUCTIVE_OPERATIONS_ENABLED === 'true'
      ).get(caller.environmentId, input);
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantDeletionInventory(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantDeletionInventory(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  finalizeTenantDeletionControlState(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(env).finalizeTenantDeletionControlState(
        input,
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  registerTenantPlacementPolicy(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(env).registerTenantPlacementPolicy(input, caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  activateTenantPlacementPolicy(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(env).activateTenantPlacementPolicy(input, caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantPlacementPolicy(tenantId: string) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await service(this.env).getTenantPlacementPolicy(
        tenantId,
        caller.environmentId
      );
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  startTenantPlacementMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const apiClients = createControlApiClients(env);
      const migration = new TenantPlacementMigrationService(
        env.CONTROL_DB,
        () => Math.floor(Date.now() / 1000),
        { sourceD1: apiClients.d1 }
      );
      const result = await migration.start(
        caller.environmentId,
        tenantPlacementMigrationStart(input)
      );
      samlDrWaitUntil(
        this.ctx,
        new TenantPlacementMigrationReconciler(env.CONTROL_DB, service(env), apiClients.d1, () =>
          Math.floor(Date.now() / 1000)
        ).reconcile()
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantPlacementMigration(operationId: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(this.env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).get(caller.environmentId, provisioningOperationId(operationId));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  cancelTenantPlacementMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(
        env.CONTROL_DB,
        () => Math.floor(Date.now() / 1000),
        { sourceD1: createControlApiClients(env).d1 }
      ).cancel(caller.environmentId, tenantPlacementMigrationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  beginTenantPlacementRouteCutover(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).beginRouteCutover(caller.environmentId, tenantPlacementMigrationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  commitTenantPlacementMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).commitCutover(caller.environmentId, tenantPlacementMigrationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  finalizeTenantPlacementMigrationCutover(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(
        env.CONTROL_DB,
        () => Math.floor(Date.now() / 1000),
        { sourceD1: createControlApiClients(env).d1 }
      ).finalizeCutover(caller.environmentId, tenantPlacementMigrationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  approveTenantPlacementMigrationPurge(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantPlacementMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).approvePurge(caller.environmentId, tenantPlacementMigrationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getProvisioningOperation(operationId: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new D1ControlRepository(this.env.CONTROL_DB).getProvisioningOperation(
        provisioningOperationId(operationId),
        caller.environmentId
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getEnvironmentReplicationInventory(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      exactInput(input, [], 'invalid_replication_environment_inventory');
      if (caller.environmentId !== this.env.AUTHRIM_ENVIRONMENT_NAME)
        throw new Error('control_rpc_caller_unauthorized');
      return readControlEnvironmentReplicationInventory(this.env.CONTROL_DB, caller.environmentId);
    }, 'getEnvironmentReplicationInventory');
  }

  inspectSamlDrWriterCoverage(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      if (this.env.AUTHRIM_ENVIRONMENT_NAME !== caller.environmentId)
        throw new Error('control_rpc_caller_unauthorized');
      const keys =
        input && typeof input === 'object' && 'expectedReceipt' in input
          ? ['tenantId', 'expectedReceipt']
          : ['tenantId'];
      const value = exactInput(input, keys, 'invalid_saml_dr_writer_inventory');
      return verifyEnvironmentSamlDrWriterInventory(this.env, {
        tenantId: provisioningOperationId(value.tenantId),
        ...(value.expectedReceipt !== undefined
          ? { expectedReceipt: value.expectedReceipt as SamlDrWriterInventoryReceipt }
          : {}),
      });
    }, 'inspectSamlDrWriterCoverage');
  }

  tenantBackupSnapshotBoundary(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      return controlTenantBackupBoundary({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        caller: caller.caller,
        request: input,
        strictIncompletePermits: this.env.ENABLE_SAML_DR_EXPORT === 'true',
      });
    });
  }

  tenantBackupExportNotice(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      return controlTenantBackupExportNotice({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        request: input,
        now: Date.now(),
        strictIncompletePermits: this.env.ENABLE_SAML_DR_EXPORT === 'true',
      });
    }, 'tenantBackupExportNotice');
  }

  acquireTenantBackupMutationPermit(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedTenantMutationCaller(this.ctx.props);
      const result = await controlTenantMutationPermit({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        caller: caller.caller,
        request: input,
        action: 'acquire',
        now: Date.now(),
      });
      if (!result) throw new Error('control_internal_error');
      return result;
    });
  }

  completeTenantBackupMutationPermit(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedTenantMutationCaller(this.ctx.props);
      await controlTenantMutationPermit({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        caller: caller.caller,
        request: input,
        action: 'complete',
        now: Date.now(),
      });
    });
  }

  acquireEnvironmentBackupMutationPermit(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await controlTenantMutationPermit({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        caller: caller.caller,
        request: input,
        scope: 'environment',
        action: 'acquire',
        now: Date.now(),
      });
      if (!result) throw new Error('control_internal_error');
      return result;
    });
  }

  completeEnvironmentBackupMutationPermit(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      await controlTenantMutationPermit({
        database: this.env.CONTROL_DB,
        environmentId: caller.environmentId,
        caller: caller.caller,
        request: input,
        scope: 'environment',
        action: 'complete',
        now: Date.now(),
      });
    });
  }

  getReleaseMigrationRolloutStatus() {
    return rpcResult(async () => {
      const caller = authorizedRolloutStatusCaller(this.ctx.props);
      const result = await new D1ControlRepository(
        this.env.CONTROL_DB
      ).getReleaseMigrationRolloutStatus(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  retryReleaseMigrationRolloutTarget(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = releaseRolloutRetryTarget(input);
      const result = await new D1ControlRepository(
        env.CONTROL_DB
      ).retryReleaseMigrationRolloutTarget(
        request,
        caller.environmentId,
        Math.floor(Date.now() / 1000)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  retryProvisioningOperationStep(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = provisioningOperationRetry(input);
      const result = await new D1ControlRepository(env.CONTROL_DB).retryProvisioningOperationStep(
        request,
        caller.environmentId,
        Math.floor(Date.now() / 1000)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  cancelProvisioningOperation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = provisioningOperationCancel(input);
      const result = await new D1ControlRepository(env.CONTROL_DB).cancelProvisioningOperation(
        request,
        caller.environmentId,
        Math.floor(Date.now() / 1000)
      );
      if (result.operationKind === 'provision_plugin_resources') {
        await new PluginResourceCleanupService(
          env.CONTROL_DB,
          createControlApiClients(env),
          () => Math.floor(Date.now() / 1000),
          env.CONTROL_DESTRUCTIVE_OPERATIONS_ENABLED === 'true'
        ).requestCanceledProvisioning(caller.environmentId, {
          sourceOperationId: request.operationId,
          requestedById: request.requestedById,
          idempotencyKey: request.idempotencyKey,
        });
      }
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  restoreProvisioningOperationPreviousSettings(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = provisioningOperationRestore(input);
      const result = await new D1ControlRepository(
        env.CONTROL_DB
      ).restoreProvisioningOperationPreviousSettings(
        request,
        caller.environmentId,
        Math.floor(Date.now() / 1000)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  startTenantDisasterRecovery(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).start(
        caller.environmentId,
        tenantDrStart(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getTenantDisasterRecovery(operationId: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(this.env.CONTROL_DB).get(
        caller.environmentId,
        provisioningOperationId(operationId)
      );
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  observeTenantDisasterRecoveryDeny(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).observeDeny(
        caller.environmentId,
        tenantDrDeny(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  confirmTenantDisasterRecoveryRestore(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).confirmRestore(
        caller.environmentId,
        tenantDrRestore(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  recordTenantDisasterRecoveryVerification(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = tenantDrVerification(input);
      const recovery = await new TenantDisasterRecoveryService(env.CONTROL_DB).get(
        caller.environmentId,
        request.operationId
      );
      if (!recovery) throw new Error('control_tenant_dr_operation_not_found');
      if (request.stage === 'migration') {
        const engine = new ApiMigrationEngine(
          new MigrationReleaseArtifactReader(new R2ReleaseArtifactStore(env.MIGRATION_RELEASES)),
          cloudflareMigrationExecutor(createControlApiClients(env).d1),
          () => Date.now()
        );
        for (const target of recovery.targets) {
          await engine.apply({
            databaseId: target.providerDatabaseId,
            pin: {
              environmentId: recovery.environmentId,
              streamId: target.migrationStreamId,
              releaseId: target.releaseId,
              manifestDigest: target.manifestDigest,
              manifestObjectKey: `releases/${target.releaseId}/${target.manifestDigest}/manifest.json`,
            },
          });
        }
      }
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).recordVerification(
        caller.environmentId,
        request
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimTenantDisasterRecoveryLookupReprojection(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).claimLookupReprojection(caller.environmentId, tenantDrLookupClaim(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimNextTenantDisasterRecoveryLookupReprojection(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).claimNextLookupReprojection(caller.environmentId, tenantDrLookupClaimNext(input));
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  checkpointTenantDisasterRecoveryLookupReprojection(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).checkpointLookupReprojection(caller.environmentId, tenantDrLookupCheckpoint(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  completeTenantDisasterRecoveryLookupReprojection(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).completeLookupReprojection(caller.environmentId, tenantDrLookupComplete(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimNextTenantDisasterRecoveryDeletionReassert(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).claimNextDeletionReassert(caller.environmentId, tenantDrReassertClaimNext(input));
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  checkpointTenantDisasterRecoveryDeletionReassert(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).checkpointDeletionReassert(caller.environmentId, tenantDrReassertCheckpoint(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  completeTenantDisasterRecoveryDeletionReassert(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(
        env.CONTROL_DB
      ).completeDeletionReassert(caller.environmentId, tenantDrReassertComplete(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  requestTenantDisasterRecoveryReactivation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).requestReactivation(
        caller.environmentId,
        tenantDrReactivation(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  completeTenantDisasterRecoveryReactivation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).completeReactivation(
        caller.environmentId,
        tenantDrReactivationObservation(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  cancelTenantDisasterRecovery(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new TenantDisasterRecoveryService(env.CONTROL_DB).cancel(
        caller.environmentId,
        tenantDrCancel(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  listShardCleanupCandidates() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(this.env);
      const result = await ShardCleanupService.fromEnv(
        this.env,
        new D1ShardCleanupRepository(this.env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).list(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getShardCleanupCandidate(shardId: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(this.env);
      const result = await ShardCleanupService.fromEnv(
        this.env,
        new D1ShardCleanupRepository(this.env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).get(caller.environmentId, provisioningOperationId(shardId));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  quarantineShard(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(env);
      const result = await ShardCleanupService.fromEnv(
        env,
        new D1ShardCleanupRepository(env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).quarantine(caller.environmentId, shardQuarantineRequest(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  retryShardQuarantine(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(env);
      const result = await ShardCleanupService.fromEnv(
        env,
        new D1ShardCleanupRepository(env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).retryQuarantine(caller.environmentId, shardQuarantineRetryRequest(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  approveShardCleanup(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(env);
      const result = await ShardCleanupService.fromEnv(
        env,
        new D1ShardCleanupRepository(env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).approveCleanup(caller.environmentId, shardCleanupApprovalRequest(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  retryShardCleanup(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const clients = createControlApiClients(env);
      const result = await ShardCleanupService.fromEnv(
        env,
        new D1ShardCleanupRepository(env.CONTROL_DB),
        clients.d1,
        clients.workers,
        () => Math.floor(Date.now() / 1000)
      ).retryCleanup(caller.environmentId, shardCleanupRetryRequest(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getRuntimeRegistrySignerMetadata() {
    return rpcResult(() => {
      authorizedCaller(this.ctx.props);
      return Promise.resolve(runtimeRegistrySignerMetadata(this.env));
    });
  }

  signRuntimeRegistryPayload(input: unknown) {
    return rpcResult(async () => {
      authorizedCaller(this.ctx.props);
      const result = await signRuntimeRegistryPayload(this.env, input);
      assertControlPlaneRecordIsSecretFree({
        keyId: result.keyId,
        algorithm: result.algorithm,
        type: result.type,
      });
      return result;
    });
  }

  reserveTenantDefaultRoute(input: unknown) {
    return this.#mutation((env) => {
      const caller = authorizedCaller(this.ctx.props);
      return new TenantDefaultAllocationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).reserve(input, caller.environmentId);
    });
  }

  commitTenantDefaultRoute(input: unknown) {
    return this.#mutation((env) => {
      const caller = authorizedCaller(this.ctx.props);
      return new TenantDefaultAllocationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).mutate(input, caller.environmentId, 'commit');
    });
  }

  releaseTenantDefaultRoute(input: unknown) {
    return this.#mutation((env) => {
      const caller = authorizedCaller(this.ctx.props);
      return new TenantDefaultAllocationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).mutate(input, caller.environmentId, 'release');
    });
  }

  allocateAccountRoute(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const allocation = await new ControlAccountAllocationService(
        new D1AccountAllocationRepository(env.CONTROL_DB),
        () => Math.floor(Date.now() / 1000)
      ).allocate(input, caller.environmentId);
      samlDrWaitUntil(
        this.ctx,
        reconcileAccountScaleOut(env, caller.environmentId, allocation.tenantId).catch((error) => {
          log.warn('Account scale-out forecast deferred after allocation', {
            action: 'allocateAccountRoute',
            errorType:
              error instanceof Error && SAFE_INTERNAL_ERROR_NAME.test(error.name)
                ? error.name
                : 'NonErrorThrow',
          });
        })
      );
      return allocation;
    });
  }

  tryAllocateAccountRoute(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const attempt = await new ControlAccountAllocationService(
        new D1AccountAllocationRepository(env.CONTROL_DB),
        () => Math.floor(Date.now() / 1000)
      ).tryAllocate(input, caller.environmentId);
      if (attempt.state === 'allocated') {
        samlDrWaitUntil(
          this.ctx,
          reconcileAccountScaleOut(env, caller.environmentId, attempt.allocation.tenantId).catch(
            (error) => {
              log.warn('Account scale-out forecast deferred after allocation', {
                action: 'tryAllocateAccountRoute',
                errorType:
                  error instanceof Error && SAFE_INTERNAL_ERROR_NAME.test(error.name)
                    ? error.name
                    : 'NonErrorThrow',
              });
            }
          )
        );
      }
      return attempt;
    });
  }

  commitAccountRoute(input: unknown) {
    return this.#mutation((env) => {
      const caller = authorizedCaller(this.ctx.props);
      return new ControlAccountAllocationService(
        new D1AccountAllocationRepository(env.CONTROL_DB),
        () => Math.floor(Date.now() / 1000)
      ).commit(input, caller.environmentId);
    });
  }

  releaseAccountRoute(input: unknown) {
    return this.#mutation((env) => {
      const caller = authorizedCaller(this.ctx.props);
      return new ControlAccountAllocationService(
        new D1AccountAllocationRepository(env.CONTROL_DB),
        () => Math.floor(Date.now() / 1000)
      ).release(input, caller.environmentId);
    });
  }

  listAccountDirectorySourceShards(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const page = accountDirectorySourcePage(input);
      const result = await new D1ControlRepository(
        this.env.CONTROL_DB
      ).listAccountDirectorySourceShards(caller.environmentId, page.afterShardId, page.limit);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  listAccountRouteSourceShards(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const page = accountRouteSourcePage(input);
      const result = await new D1ControlRepository(
        this.env.CONTROL_DB
      ).listAccountRouteSourceShards(
        caller.environmentId,
        page.dataRole,
        page.afterShardId,
        page.limit
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  startLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).start(caller.environmentId, lookupBucketMigrationStart(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).claim(caller.environmentId, lookupBucketMigrationClaim(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimNextLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const value = exactInput(input, ['ownerId'], 'invalid_lookup_bucket_migration_claim_next');
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).claimNext(caller.environmentId, value.ownerId as string);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  checkpointLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).checkpoint(caller.environmentId, lookupBucketMigrationCheckpoint(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  releaseLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).release(caller.environmentId, lookupBucketMigrationCutover(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  cutoverLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = lookupBucketMigrationCutover(input);
      const service = new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      );
      await service.prepareCutover(caller.environmentId, request);
      const publication = await new LookupRegistryPublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      const result = await service.confirmCutover(
        caller.environmentId,
        request,
        publication.generation
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  completeLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).complete(caller.environmentId, lookupBucketMigrationComplete(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  blockLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).block(caller.environmentId, lookupBucketMigrationBlock(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  planNextLookupBucketMigration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).planNextAutomaticMigration(caller.environmentId, lookupBucketLoadSnapshot(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  reconcileLookupScaleOut(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const forecast = new LookupScaleOutForecastService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      );
      const result = await forecast.observe(caller.environmentId, lookupBucketLoadSnapshot(input));
      if (!result.capacityRequest) {
        assertControlPlaneRecordIsSecretFree(result.views);
        return result.views;
      }
      const request = result.capacityRequest;
      let capacity: Awaited<ReturnType<ControlService['requestLookupScaleOutCapacity']>>;
      try {
        capacity = await service(env).requestLookupScaleOutCapacity(request, caller.environmentId);
      } catch (error) {
        const terminalErrorCode =
          error instanceof Error &&
          /^(?:invalid_[a-z0-9_]+|control_(?:d1_resource_limit|environment_not_found|lookup_capacity_domain_mismatch|residency_partition_not_found|resource_policy_not_found|operation_idempotency_conflict))$/u.test(
            error.message
          )
            ? error.message
            : null;
        if (terminalErrorCode) {
          await forecast.blockCapacityRequest(caller.environmentId, request, terminalErrorCode);
          const views = result.views.map((view) =>
            view.lookupCapacityDomainId === request.lookupCapacityDomainId
              ? { ...view, status: 'blocked' as const, lastErrorCode: terminalErrorCode }
              : view
          );
          assertControlPlaneRecordIsSecretFree(views);
          return views;
        }
        const errorCode = 'lookup_scale_out_capacity_request_retry';
        await forecast.recordCapacityRequestRetry(caller.environmentId, request, errorCode);
        const views = result.views.map((view) =>
          view.lookupCapacityDomainId === request.lookupCapacityDomainId
            ? {
                ...view,
                status: 'provisioning' as const,
                requestedOperationId: null,
                lastErrorCode: errorCode,
              }
            : view
        );
        assertControlPlaneRecordIsSecretFree(views);
        return views;
      }
      if (!capacity.operation) {
        const errorCode = 'lookup_scale_out_capacity_operation_pending';
        await forecast.recordCapacityRequestRetry(caller.environmentId, request, errorCode);
        const views = result.views.map((view) =>
          view.lookupCapacityDomainId === request.lookupCapacityDomainId
            ? { ...view, status: 'provisioning' as const, lastErrorCode: errorCode }
            : view
        );
        assertControlPlaneRecordIsSecretFree(views);
        return views;
      }
      const operation = capacity.operation;
      await forecast.recordProvisioningOperation(
        caller.environmentId,
        request,
        operation.operationId,
        operation.status,
        operation.lastErrorCode
      );
      const operationBlocked = operation.status === 'blocked' || operation.status === 'canceled';
      const operationErrorCode = operationBlocked
        ? (operation.lastErrorCode ?? 'lookup_scale_out_capacity_operation_blocked')
        : null;
      const views = result.views.map((view) =>
        view.lookupCapacityDomainId === request.lookupCapacityDomainId
          ? {
              ...view,
              status: operationBlocked ? ('blocked' as const) : view.status,
              requestedOperationId: operation.operationId,
              lastErrorCode: operationErrorCode,
            }
          : view
      );
      assertControlPlaneRecordIsSecretFree(views);
      return views;
    });
  }

  applyLookupRetentionPolicyProjection(input: ControlLookupRetentionPolicyProjectionRequest) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupRetentionProjectionService(env.CONTROL_DB, () =>
        Date.now()
      ).applyPolicy(caller.environmentId, input);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  applyAccountLegalHoldProjection(input: ControlAccountLegalHoldProjectionRequest) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupRetentionProjectionService(env.CONTROL_DB, () =>
        Date.now()
      ).applyLegalHold(caller.environmentId, input);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getLookupRetentionProjectionStatus(input: { tenantId: string; accountId: string }) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupRetentionProjectionService(this.env.CONTROL_DB, () =>
        Date.now()
      ).status(caller.environmentId, input.tenantId, input.accountId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getLookupBucketWriteRoute(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupBucketMigrationService(this.env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).writeRoute(caller.environmentId, lookupBucket(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  resolveLookupBucketRouteVersion(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const request = lookupBucketVersion(input);
      const result = await new LookupBucketMigrationService(this.env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).resolveRouteVersion(
        caller.environmentId,
        request.virtualBucket,
        request.assignmentGeneration
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getReadReplicationStatus() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new ReadReplicationService(
        this.env.CONTROL_DB,
        createControlApiClients(this.env).d1
      ).getStatus(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  startReadReplicationRollout(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const readReplication = new ReadReplicationService(
        env.CONTROL_DB,
        createControlApiClients(env).d1
      );
      const result = await readReplication.start(caller.environmentId, readReplicationStart(input));
      if (result.operationId && result.aggregateStatus === 'updating') {
        samlDrWaitUntil(this.ctx, readReplication.reconcile(10, result.operationId));
      }
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getServiceSiteBindingStatus() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new ServiceSiteBindingService(this.env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).getStatus(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    }, 'getServiceSiteBindingStatus');
  }

  requestServiceSiteBinding(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = serviceSiteBindingRequest(input);
      const workersToken = env.CLOUDFLARE_WORKERS_API_TOKEN?.trim();
      // Without automatic provisioning nothing would ever apply the change, so refuse it up front.
      if (env.AUTHRIM_AUTOMATIC_PROVISIONING !== 'true' || !workersToken) {
        throw new Error('service_site_provider_mutation_unavailable');
      }
      const now = () => Math.floor(Date.now() / 1000);
      const result = await new ServiceSiteBindingService(env.CONTROL_DB, now).request(
        caller.environmentId,
        request
      );
      if (result.state === 'pending') {
        samlDrWaitUntil(
          this.ctx,
          new ServiceSiteBindingReconciler(
            new D1ServiceSiteBindingRepository(env.CONTROL_DB),
            createControlApiClients(env).workers,
            now
          ).reconcile(1)
        );
      }
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    }, 'requestServiceSiteBinding');
  }

  initializeLookupHmacKeyState(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const service = new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      );
      const result = await service.initialize(
        caller.environmentId,
        initialLookupHmacKeyState(input)
      );
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  startLookupHmacRotation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).start(caller.environmentId, lookupHmacRotationStart(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getLookupHmacRotation(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const value = exactInput(input, ['operationId'], 'invalid_lookup_hmac_rotation_get');
      const result = await new LookupHmacKeyStateService(this.env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).getRotation(caller.environmentId, value.operationId as string);
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getLookupHmacVerificationStatus(input: unknown) {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const value = exactInput(
        input,
        ['operationId', 'phase'],
        'invalid_lookup_hmac_verification_status'
      );
      if (value.phase !== 'distribution' && value.phase !== 'generation') {
        throw new Error('invalid_lookup_hmac_verification_status');
      }
      const result = await new D1LookupHmacCandidateVerificationRepository(
        this.env.CONTROL_DB
      ).status(caller.environmentId, value.operationId as string, value.phase);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  activateLookupHmacRotation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).activate(caller.environmentId, lookupHmacRotationMutation(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  observeLookupHmacRotationGeneration(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).observeGeneration(caller.environmentId, lookupHmacRotationMutation(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  claimNextLookupHmacRotation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const value = exactInput(input, ['ownerId'], 'invalid_lookup_hmac_rotation_claim');
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).claimNext(caller.environmentId, value.ownerId as string);
      if (result) {
        await new LookupHmacKeyStatePublisher(env, () =>
          Math.floor(Date.now() / 1000)
        ).publishEnvironment(caller.environmentId);
        assertControlPlaneRecordIsSecretFree(result);
      }
      return result;
    });
  }

  checkpointLookupHmacRotation(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).checkpoint(caller.environmentId, lookupHmacRotationCheckpoint(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getNextLookupHmacRotationSource(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).getNextSource(caller.environmentId, lookupHmacRotationMutation(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  checkpointLookupHmacRotationSource(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).checkpointSource(caller.environmentId, lookupHmacRotationSourceCheckpoint(input));
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  beginLookupHmacRotationVerification(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).beginVerification(caller.environmentId, lookupHmacRotationMutation(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getNextLookupHmacRotationVerificationShard(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).getNextVerificationShard(caller.environmentId, lookupHmacRotationMutation(input));
      if (result) assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  checkpointLookupHmacRotationVerificationShard(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).checkpointVerificationShard(
        caller.environmentId,
        lookupHmacRotationVerificationShardCheckpoint(input)
      );
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  finalizeLookupHmacRotationVerification(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).finalizeVerification(caller.environmentId, lookupHmacRotationMutation(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  recordLookupHmacRotationVerification(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).recordVerification(caller.environmentId, lookupHmacRotationVerification(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  completeLookupHmacRotationGrace(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const result = await new LookupHmacKeyStateService(env.CONTROL_DB, () =>
        Math.floor(Date.now() / 1000)
      ).completeGrace(caller.environmentId, lookupHmacRotationMutation(input));
      await new LookupHmacKeyStatePublisher(env, () =>
        Math.floor(Date.now() / 1000)
      ).publishEnvironment(caller.environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    });
  }

  getOperationStatus(operationId: unknown) {
    return rpcResult(() => {
      const caller = authorizedCaller(this.ctx.props);
      return service(this.env).getOperation(operationId, caller.environmentId);
    });
  }

  reconcilePending() {
    return this.#mutation((env) => {
      authorizedCaller(this.ctx.props);
      return service(env).reconcilePending();
    });
  }

  replenishLowWatermark() {
    return this.#mutation((env) => {
      authorizedCaller(this.ctx.props);
      return service(env).replenishLowWatermark();
    });
  }

  listPendingWorkerInventoryDriftFindings() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const rows = await new D1ControlRepository(
        this.env.CONTROL_DB
      ).listPendingWorkerInventoryDriftFindings(caller.environmentId, 100);
      const findings: ControlWorkerInventoryDriftNotification[] = rows.map((row) => ({
        findingId: row.finding_id,
        environmentId: row.environment_id,
        workerScriptName: row.worker_script_name,
        findingKind: row.finding_kind,
        severity: row.severity,
        firstObservedAt: row.first_observed_at,
        lastObservedAt: row.last_observed_at,
      }));
      assertControlPlaneRecordIsSecretFree(findings);
      return findings;
    });
  }

  listWorkerInventoryDriftFindings() {
    return rpcResult(async () => {
      const caller = authorizedCaller(this.ctx.props);
      const rows = await new D1ControlRepository(
        this.env.CONTROL_DB
      ).listWorkerInventoryDriftFindings(caller.environmentId, 100);
      const findings = rows.map(driftFinding);
      assertControlPlaneRecordIsSecretFree(findings);
      return findings;
    });
  }

  reviewWorkerInventoryDriftFinding(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      const request = driftReviewRequest(input);
      if (!request.findingId.startsWith(`drift:${caller.environmentId}:actual_only:`)) {
        throw new Error('invalid_worker_inventory_drift_review');
      }
      const row = await new D1ControlRepository(env.CONTROL_DB).reviewWorkerInventoryDriftFinding(
        caller.environmentId,
        request,
        Math.floor(Date.now() / 1000)
      );
      const finding = driftFinding(row);
      assertControlPlaneRecordIsSecretFree(finding);
      return finding;
    });
  }

  acknowledgeWorkerInventoryDriftNotifications(input: unknown) {
    return this.#mutation(async (env) => {
      const caller = authorizedCaller(this.ctx.props);
      await new D1ControlRepository(env.CONTROL_DB).acknowledgeWorkerInventoryDriftNotifications(
        caller.environmentId,
        findingIds(input),
        Math.floor(Date.now() / 1000)
      );
    });
  }

  async scheduled(): Promise<void> {
    return runControlSamlDrOperation(this.env, async (env) => {
      const scheduledTask = (name: string, operation: Promise<unknown>): Promise<unknown> => {
        const task = operation.catch(() => {
          throw new Error(`control_scheduled_${name}_failed`);
        });
        // Earlier startup failures must not release the permit while already-launched jobs write.
        if (env.ENABLE_SAML_DR_EXPORT === 'true') samlDrWaitUntil(this.ctx, task);
        return task;
      };
      const repository = new D1ControlRepository(env.CONTROL_DB);
      const serviceBindingBudget = new BoundedServiceBindingInvocationBudget();
      const control = new ControlService({
        repository,
        env: env,
        now: () => Math.floor(Date.now() / 1000),
      });
      const tasks: Promise<unknown>[] = [
        scheduledTask('r2_bucket_metrics_scan', scanControlR2BucketMetrics(env)),
        scheduledTask(
          'signing_key_candidate_verification',
          new SigningKeyCandidateVerifier(
            new D1SigningKeyVerificationRepository(env.CONTROL_DB),
            env,
            () => Math.floor(Date.now() / 1000),
            serviceBindingBudget
          ).reconcile()
        ),
        scheduledTask(
          'lookup_hmac_candidate_verification',
          new LookupHmacCandidateVerifier(
            new D1LookupHmacCandidateVerificationRepository(env.CONTROL_DB),
            env,
            () => Math.floor(Date.now() / 1000),
            serviceBindingBudget
          ).reconcile()
        ),
        scheduledTask(
          'tenant_disaster_recovery_drain',
          new TenantDisasterRecoveryService(env.CONTROL_DB).reconcileDrain()
        ),
      ];
      const d1Token = env.CLOUDFLARE_D1_API_TOKEN?.trim();
      const workersToken = env.CLOUDFLARE_WORKERS_API_TOKEN?.trim();
      const automaticProvisioningReady =
        env.AUTHRIM_AUTOMATIC_PROVISIONING === 'true' &&
        Boolean(d1Token) &&
        Boolean(workersToken) &&
        d1Token !== workersToken &&
        (await repository.hasReadyAutomaticProvisioning());
      if (
        automaticProvisioningReady &&
        env.AUTHRIM_ENVIRONMENT_NAME &&
        repository.resumeAutomaticBootstrapOperations
      ) {
        await repository.resumeAutomaticBootstrapOperations(
          env.AUTHRIM_ENVIRONMENT_NAME,
          Math.floor(Date.now() / 1000)
        );
      }
      // Always reconcile existing operations. When automatic execution is unavailable the service
      // atomically hands them to setup instead of leaving a partially provisioned shard stranded.
      tasks.push(scheduledTask('pending_operation_handoff', control.reconcilePending()));
      if (automaticProvisioningReady) {
        const unavailablePluginResourceKinds = [
          ...(env.CLOUDFLARE_KV_API_TOKEN?.trim() ? [] : (['kv_namespace'] as const)),
          ...(env.CLOUDFLARE_R2_API_TOKEN?.trim() ? [] : (['r2_bucket'] as const)),
        ];
        if (unavailablePluginResourceKinds.length > 0) {
          await handoffPluginResourceOperationsToSetup(
            env.CONTROL_DB,
            Math.floor(Date.now() / 1000),
            { resourceKinds: unavailablePluginResourceKinds }
          );
        }
      }
      const apiClients = createControlApiClients(env);
      const releaseArtifactReader = new MigrationReleaseArtifactReader(
        new R2ReleaseArtifactStore(env.MIGRATION_RELEASES)
      );
      const releaseMigrationEngine = d1Token
        ? new ApiMigrationEngine(
            releaseArtifactReader,
            cloudflareMigrationExecutor(apiClients.d1),
            () => Date.now()
          )
        : null;
      tasks.push(
        scheduledTask(
          'release_migration_rollout',
          new ReleaseMigrationRolloutReconciler(
            env.CONTROL_DB,
            releaseMigrationEngine,
            () => Math.floor(Date.now() / 1000),
            { executorAvailable: Boolean(d1Token), artifactProbe: releaseArtifactReader }
          ).reconcile()
        )
      );
      const workerBindingReconciler = new WorkerBindingReconciler(
        new D1WorkerBindingRepository(env.CONTROL_DB),
        repository,
        apiClients.workers,
        env,
        () => Math.floor(Date.now() / 1000),
        automaticProvisioningReady,
        serviceBindingBudget
      );
      tasks.push(
        scheduledTask(
          'worker_binding_reconciliation',
          (async () => {
            await workerBindingReconciler.reconcile();
            await new TenantDisasterRecoveryService(env.CONTROL_DB).reconcileBindingSmoke();
          })()
        ),
        scheduledTask(
          'service_site_binding_reconciliation',
          new ServiceSiteBindingReconciler(
            new D1ServiceSiteBindingRepository(env.CONTROL_DB),
            apiClients.workers,
            () => Math.floor(Date.now() / 1000),
            automaticProvisioningReady
          ).reconcile()
        ),
        scheduledTask(
          'plugin_binding_reconciliation',
          new PluginResourceBindingReconciler(
            env.CONTROL_DB,
            apiClients.workers,
            env,
            () => Math.floor(Date.now() / 1000),
            automaticProvisioningReady,
            serviceBindingBudget
          ).reconcile()
        )
      );
      if (automaticProvisioningReady) {
        const workerInventory = new WorkerInventoryReconciler(repository, apiClients.workers, () =>
          Math.floor(Date.now() / 1000)
        );
        tasks.push(
          scheduledTask(
            'account_scale_out_forecast_reconciliation',
            env.AUTHRIM_ENVIRONMENT_NAME
              ? reconcileAccountScaleOut(env, env.AUTHRIM_ENVIRONMENT_NAME)
              : Promise.resolve()
          ),
          scheduledTask(
            'lookup_scale_out_forecast_reconciliation',
            (async () => {
              const forecast = new LookupScaleOutForecastService(env.CONTROL_DB, () =>
                Math.floor(Date.now() / 1000)
              );
              const reconciliation = await forecast.reconcileProvisioningOperations();
              for (const request of reconciliation.capacityRequests) {
                let capacity: Awaited<ReturnType<ControlService['requestLookupScaleOutCapacity']>>;
                try {
                  capacity = await control.requestLookupScaleOutCapacity(
                    request,
                    request.environmentId
                  );
                } catch (error) {
                  const terminalErrorCode =
                    error instanceof Error &&
                    /^(?:invalid_[a-z0-9_]+|control_(?:d1_resource_limit|environment_not_found|lookup_capacity_domain_mismatch|residency_partition_not_found|resource_policy_not_found|operation_idempotency_conflict))$/u.test(
                      error.message
                    )
                      ? error.message
                      : null;
                  if (terminalErrorCode) {
                    await forecast.blockCapacityRequest(
                      request.environmentId,
                      request,
                      terminalErrorCode
                    );
                  } else {
                    await forecast.recordCapacityRequestRetry(
                      request.environmentId,
                      request,
                      'lookup_scale_out_capacity_request_retry'
                    );
                  }
                  continue;
                }
                if (!capacity.operation) {
                  await forecast.recordCapacityRequestRetry(
                    request.environmentId,
                    request,
                    'lookup_scale_out_capacity_operation_pending'
                  );
                  continue;
                }
                await forecast.recordProvisioningOperation(
                  request.environmentId,
                  request,
                  capacity.operation.operationId,
                  capacity.operation.status,
                  capacity.operation.lastErrorCode
                );
              }
            })()
          ),
          scheduledTask('low_watermark_replenishment', control.replenishLowWatermark()),
          scheduledTask('worker_inventory_reconciliation', workerInventory.reconcile()),
          scheduledTask(
            'read_replication_reconciliation',
            new ReadReplicationService(env.CONTROL_DB, apiClients.d1).reconcile()
          ),
          scheduledTask(
            'read_replication_drift',
            new ReadReplicationService(env.CONTROL_DB, apiClients.d1).reconcileDrift()
          ),
          scheduledTask(
            'bootstrap_handoff_verification',
            new BootstrapHandoffVerifier(
              new D1BootstrapHandoffRepository(env.CONTROL_DB),
              {
                getD1Database: (databaseId) => apiClients.d1.getD1Database(databaseId),
                queryD1Batch: (databaseId, queries) =>
                  apiClients.d1.queryD1Batch(databaseId, queries),
                getWorkerSettings: (scriptName) => apiClients.workers.getWorkerSettings(scriptName),
                listWorkerDeployments: (scriptName) =>
                  apiClients.workers.listWorkerDeployments(scriptName),
              },
              () => Math.floor(Date.now() / 1000)
            ).reconcile()
          ),
          scheduledTask(
            'tenant_placement_migration',
            new TenantPlacementMigrationReconciler(env.CONTROL_DB, control, apiClients.d1, () =>
              Math.floor(Date.now() / 1000)
            ).reconcile()
          ),
          scheduledTask(
            'plugin_resource_reconciliation',
            new PluginResourceReconciler(env.CONTROL_DB, apiClients, () =>
              Math.floor(Date.now() / 1000)
            ).reconcile()
          ),
          scheduledTask(
            'plugin_resource_migration',
            new PluginResourceMigrationReconciler(
              env.CONTROL_DB,
              env.MIGRATION_RELEASES,
              apiClients.d1,
              () => Math.floor(Date.now() / 1000)
            ).reconcile()
          ),
          scheduledTask(
            'plugin_resource_cleanup',
            new PluginResourceCleanupService(
              env.CONTROL_DB,
              apiClients,
              () => Math.floor(Date.now() / 1000),
              env.CONTROL_DESTRUCTIVE_OPERATIONS_ENABLED === 'true'
            ).reconcile()
          ),
          scheduledTask(
            'shard_cleanup',
            ShardCleanupService.fromEnv(
              env,
              new D1ShardCleanupRepository(env.CONTROL_DB),
              apiClients.d1,
              apiClients.workers,
              () => Math.floor(Date.now() / 1000)
            ).reconcile()
          )
        );
      } else {
        tasks.push(
          scheduledTask(
            'plugin_resource_operator_handoff',
            handoffPluginResourceOperationsToSetup(env.CONTROL_DB, Math.floor(Date.now() / 1000))
          ),
          scheduledTask(
            'tenant_disaster_recovery_binding_handoff',
            new TenantDisasterRecoveryService(env.CONTROL_DB).handoffBindingSmokeToSetup()
          )
        );
      }
      if (env.TENANT_RUNTIME_REGISTRY) {
        tasks.push(
          scheduledTask(
            'lookup_registry_publication',
            new LookupRegistryPublisher(env, () => Math.floor(Date.now() / 1000)).reconcile()
          ),
          scheduledTask(
            'lookup_hmac_key_state_publication',
            new LookupHmacKeyStatePublisher(env, () => Math.floor(Date.now() / 1000)).reconcile()
          ),
          scheduledTask(
            'plugin_runner_registry_publication',
            new PluginRunnerRegistryPublisher(env, () => Math.floor(Date.now() / 1000)).reconcile()
          )
        );
      }
      const results = await Promise.allSettled(tasks);
      const failures = results.flatMap((result) => {
        if (result.status !== 'rejected') return [];
        const message = result.reason instanceof Error ? result.reason.message : '';
        return /^control_scheduled_[a-z0-9_]+_failed$/u.test(message)
          ? [message]
          : ['control_scheduled_task_failed'];
      });
      if (failures.length > 0) {
        throw new Error(
          `control_scheduled_reconciliation_failed:${[...new Set(failures)].sort().join(',')}`
        );
      }
    });
  }
}

export { ControlService } from './service';
export { D1ControlRepository } from './repository';
export { GuardedWorkerControlClient } from './worker-mutation-guard';
export { WorkerInventoryReconciler } from './worker-inventory-reconciler';
export { WorkerBindingReconciler } from './worker-binding-reconciler';
export { D1WorkerBindingRepository } from './worker-binding-repository';
export { D1ShardCleanupRepository } from './shard-cleanup-repository';
export { ShardCleanupService } from './shard-cleanup';
export { ApiMigrationEngine } from './migration-engine';
export { PluginResourceReconciler } from './plugin-resource-reconciler';
export { PluginResourceMigrationReconciler } from './plugin-resource-migration-reconciler';
export { PluginResourceBindingReconciler } from './plugin-resource-binding-reconciler';
export { ServiceSiteBindingService } from './service-site-binding';
export { D1ServiceSiteBindingRepository } from './service-site-binding-repository';
export { ServiceSiteBindingReconciler } from './service-site-binding-reconciler';
export { ReleaseMigrationRolloutReconciler } from './release-migration-rollout-reconciler';
export { PluginResourceCleanupService } from './plugin-resource-cleanup';
export { handoffPluginResourceOperationsToSetup } from './plugin-resource-operator-handoff';
export { createControlApiClients } from './control-api-clients';
export { splitMigrationSql } from './migration-sql';
export { MigrationReleaseArtifactReader, R2ReleaseArtifactStore } from './release-artifact';
export {
  ControlAccountAllocationService,
  D1AccountAllocationRepository,
} from './account-allocation';
export { LookupRegistryPublisher } from './lookup-registry-publisher';
export { LookupHmacKeyStatePublisher } from './lookup-hmac-key-state-publisher';
export { LookupHmacKeyStateService } from './lookup-hmac-key-state';
export { PluginRunnerRegistryPublisher } from './plugin-runner-registry-publisher';
export { PluginDynamicWorkerDesiredStateService } from './plugin-dynamic-worker-desired-state';
export { LookupBucketMigrationService } from './lookup-bucket-migration';
export { ReadReplicationService } from './read-replication';
export {
  D1SigningKeyVerificationRepository,
  SigningKeyCandidateVerifier,
  SIGNING_KEY_VERIFICATION_TARGETS,
} from './signing-key-candidate-verifier';
export {
  D1LookupHmacCandidateVerificationRepository,
  LookupHmacCandidateVerifier,
  LOOKUP_HMAC_VERIFICATION_BINDINGS,
  LOOKUP_HMAC_VERIFICATION_COMPONENTS,
} from './lookup-hmac-candidate-verifier';
export { BootstrapHandoffVerifier, D1BootstrapHandoffRepository } from './bootstrap-handoff';
export type * from './types';

export { SamlDrMutationEntrypoint } from './saml-dr-mutation-entrypoint';
