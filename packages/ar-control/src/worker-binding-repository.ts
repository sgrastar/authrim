import { CONTROL_ENSURE_WORKER_BINDING_TARGETS_SQL } from '@authrim/ar-lib-core/control-plane';
import type { ControlTenantShardDataRole } from '@authrim/ar-lib-core/control-plane';

type ProvisionedD1DataRole = ControlTenantShardDataRole | 'lookup';

export type WorkerBindingReconciliationState =
  | 'pending'
  | 'settings_patched'
  | 'smoke_verifying'
  | 'stabilizing'
  | 'succeeded'
  | 'rollback_required'
  | 'rolled_back'
  | 'blocked';

export interface WorkerBindingTarget {
  operationId: string;
  environmentId: string;
  environmentName: string;
  workerScriptName: string;
  shardId: string;
  bindingRef: string;
  dataRole: ProvisionedD1DataRole;
  residencyPartition: string;
  migrationGeneration: number;
  databaseId: string;
  state: WorkerBindingReconciliationState;
  expectedSourceVersionId: string | null;
  previousDeploymentId: string | null;
  patchResultVersionId: string | null;
  patchResultDeploymentId: string | null;
  previousRestoreSettingsJson: string | null;
  smokeAttemptCount: number;
  consecutiveSmokeSuccesses: number;
  stabilizationNotBefore: number | null;
  lastErrorCode: string | null;
  manualSettingsRestoreRequested: boolean;
}

export interface WorkerDeploymentLease {
  environmentId: string;
  workerScriptName: string;
  operationId: string;
  fencingToken: number;
  expectedSourceVersionId: string;
  mutationStarted: boolean;
  mutationStartedAt: number | null;
  previousDeploymentId: string | null;
  patchResultVersionId: string | null;
  patchResultDeploymentId: string | null;
}

const WORKER_DEPLOYMENT_LEASE_SECONDS = 15 * 60;
const DEFAULT_TARGET_ACCOUNT_COUNT = 100_000;
const CLOUDFLARE_DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

interface WorkerBindingTargetRow {
  operation_id: string;
  environment_id: string;
  environment_name: string;
  service_name: string;
  subject_id: string;
  binding_ref: string;
  secondary_key: ProvisionedD1DataRole;
  observed_resource_id: string;
  status: WorkerBindingReconciliationState;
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
  manual_settings_restore_requested: number;
}

interface WorkerDeploymentLeaseRow {
  environment_id: string;
  lease_key: string;
  operation_id: string;
  fencing_token: number;
  expected_source_version_id: string;
  mutation_started: number;
  checkpoint_json: string;
  previous_deployment_id: string | null;
  patch_result_version_id: string | null;
  patch_result_deployment_id: string | null;
}

interface WorkerBindingD1Result<T = unknown> {
  results: T[];
  meta: { changes?: number };
}

interface WorkerBindingD1PreparedStatement {
  bind(...values: unknown[]): WorkerBindingD1PreparedStatement;
  all<T>(): Promise<WorkerBindingD1Result<T>>;
  first<T>(): Promise<T | null>;
  run(): Promise<WorkerBindingD1Result>;
}

interface WorkerBindingD1Database {
  prepare(query: string): WorkerBindingD1PreparedStatement;
  batch<T = unknown>(
    statements: readonly WorkerBindingD1PreparedStatement[]
  ): Promise<WorkerBindingD1Result<T>[]>;
}

function bindingTargetKey(workerScriptName: string, bindingRef: string): string {
  return `${workerScriptName}:${bindingRef}`;
}

function parseTargetPayload(raw: string | null | undefined): {
  residencyPartition: string;
  migrationGeneration: number;
} {
  if (!raw) return { residencyPartition: 'default', migrationGeneration: 1 };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const residencyPartition =
      typeof parsed.residencyPartition === 'string' && parsed.residencyPartition.length > 0
        ? parsed.residencyPartition
        : 'default';
    const migrationGeneration =
      typeof parsed.migrationGeneration === 'number' &&
      Number.isSafeInteger(parsed.migrationGeneration) &&
      parsed.migrationGeneration >= 1
        ? parsed.migrationGeneration
        : 1;
    return { residencyPartition, migrationGeneration };
  } catch {
    return { residencyPartition: 'default', migrationGeneration: 1 };
  }
}

function parseLeaseCheckpoint(raw: string | null | undefined): {
  mutationStartedAt: number | null;
} {
  if (!raw) return { mutationStartedAt: null };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      mutationStartedAt:
        typeof parsed.mutationStartedAt === 'number' &&
        Number.isSafeInteger(parsed.mutationStartedAt)
          ? parsed.mutationStartedAt
          : null,
    };
  } catch {
    return { mutationStartedAt: null };
  }
}

function parseTargetAccountCount(raw: string | null | undefined): number {
  if (!raw) return DEFAULT_TARGET_ACCOUNT_COUNT;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return typeof parsed.targetAccountCount === 'number' &&
      Number.isSafeInteger(parsed.targetAccountCount) &&
      parsed.targetAccountCount >= 1
      ? parsed.targetAccountCount
      : DEFAULT_TARGET_ACCOUNT_COUNT;
  } catch {
    return DEFAULT_TARGET_ACCOUNT_COUNT;
  }
}

function targetFromRow(row: WorkerBindingTargetRow): WorkerBindingTarget {
  const payload = parseTargetPayload(row.payload_json);
  return {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    workerScriptName: row.service_name,
    shardId: row.subject_id,
    bindingRef: row.binding_ref,
    dataRole: row.secondary_key,
    residencyPartition: payload.residencyPartition,
    migrationGeneration: payload.migrationGeneration,
    databaseId: row.observed_resource_id,
    state: row.status,
    expectedSourceVersionId: row.expected_source_version_id,
    previousDeploymentId: row.previous_deployment_id,
    patchResultVersionId: row.patch_result_version_id,
    patchResultDeploymentId: row.patch_result_deployment_id,
    previousRestoreSettingsJson: row.previous_restore_settings_json,
    smokeAttemptCount: row.smoke_attempt_count,
    consecutiveSmokeSuccesses: row.consecutive_smoke_successes,
    stabilizationNotBefore: row.not_before_at,
    lastErrorCode: row.last_error_code,
    manualSettingsRestoreRequested: Number(row.manual_settings_restore_requested) === 1,
  };
}

function leaseFromRow(row: WorkerDeploymentLeaseRow): WorkerDeploymentLease {
  const checkpoint = parseLeaseCheckpoint(row.checkpoint_json);
  return {
    environmentId: row.environment_id,
    workerScriptName: row.lease_key,
    operationId: row.operation_id,
    fencingToken: row.fencing_token,
    expectedSourceVersionId: row.expected_source_version_id,
    mutationStarted: row.mutation_started === 1,
    mutationStartedAt: row.mutation_started === 1 ? checkpoint.mutationStartedAt : null,
    previousDeploymentId: row.previous_deployment_id,
    patchResultVersionId: row.patch_result_version_id,
    patchResultDeploymentId: row.patch_result_deployment_id,
  };
}

function safeLimit(limit: number): number {
  if (!Number.isFinite(limit)) throw new Error('invalid_worker_binding_reconciliation_limit');
  return Math.max(1, Math.min(Math.floor(limit), 100));
}

export class D1WorkerBindingRepository {
  constructor(private readonly db: WorkerBindingD1Database) {}

  async acquireReconcilerLease(input: {
    environmentId: string;
    ownerId: string;
    now: number;
    ttlSeconds: number;
  }): Promise<boolean> {
    const expiresAt = input.now + Math.max(30, Math.min(input.ttlSeconds, 900));
    const changed = await this.db
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, fencing_token,
           lease_expires_at, updated_at
         ) VALUES (?, 'service_binding_reconciler', 'singleton', ?, 1, ?, ?)
         ON CONFLICT (environment_id, lease_kind, lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           lease_expires_at = excluded.lease_expires_at,
           updated_at = excluded.updated_at
         WHERE control_leases.lease_expires_at <= excluded.updated_at
            OR control_leases.owner_id = excluded.owner_id`
      )
      .bind(input.environmentId, input.ownerId, expiresAt, input.now)
      .run();
    return (changed.meta.changes ?? 0) === 1;
  }

  async releaseReconcilerLease(input: {
    environmentId: string;
    ownerId: string;
  }): Promise<boolean> {
    const changed = await this.db
      .prepare(
        `DELETE FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_binding_reconciler'
            AND lease_key = 'singleton'
            AND owner_id = ?`
      )
      .bind(input.environmentId, input.ownerId)
      .run();
    return (changed.meta.changes ?? 0) === 1;
  }

  async ensurePendingTargets(now: number): Promise<void> {
    await this.db.batch([
      this.db.prepare(CONTROL_ENSURE_WORKER_BINDING_TARGETS_SQL).bind(now, now),
      ...(['reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'] as const).map(
        (stepKey) =>
          this.db
            .prepare(
              `UPDATE control_operation_targets
                  SET progress_total = (
                    SELECT COUNT(*) FROM control_operation_targets r
                     WHERE r.operation_id = control_operation_targets.operation_id
                       AND r.target_kind = 'service_binding_reconciliation'
                  ), progress_current = COALESCE(progress_current, 0), updated_at = ?
                WHERE target_kind = 'step'
                  AND target_key = ?
                  AND operation_id IN (
                    SELECT DISTINCT operation_id FROM control_operation_targets
                     WHERE target_kind = 'service_binding_reconciliation'
                       AND status <> 'succeeded'
                  )`
            )
            .bind(now, stepKey)
      ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'
              AND status = 'blocked'
              AND last_error_code IN (
                'operator_action_required',
                'control_worker_settings_request_rejected',
                'control_worker_stabilization_smoke_failed'
              ) AND progress_total > 0
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_operation_targets.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.status NOT IN (
                     'settings_patched', 'smoke_verifying', 'stabilizing', 'succeeded'
                   )
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_current = progress_total, status = 'succeeded',
                  completed_at = COALESCE(completed_at, ?), last_error_code = NULL,
                  last_error_redacted = NULL, next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'
              AND status = 'running' AND progress_total > 0
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_operation_targets.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.status NOT IN (
                     'settings_patched', 'smoke_verifying', 'stabilizing', 'succeeded'
                   )
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'smoke_bindings'
              AND progress_total > 0
              AND (status = 'queued' OR
                   (status = 'blocked' AND last_error_code IN (
                     'operator_action_required',
                     'control_worker_settings_request_rejected',
                     'control_worker_stabilization_smoke_failed'
                   )))
              AND EXISTS (
                SELECT 1 FROM control_operation_targets binding_step
                 WHERE binding_step.operation_id = control_operation_targets.operation_id
                   AND binding_step.target_kind = 'step'
                   AND binding_step.target_key = 'reconcile_worker_bindings'
                   AND binding_step.status = 'succeeded'
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_current = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status IN ('stabilizing', 'succeeded')
                  ),
                  status = CASE
                    WHEN progress_total = (
                      SELECT COUNT(*) FROM control_operation_targets target
                       WHERE target.operation_id = control_operation_targets.operation_id
                         AND target.target_kind = 'service_binding_reconciliation'
                         AND target.status IN ('stabilizing', 'succeeded')
                    ) THEN 'succeeded' ELSE 'running' END,
                  completed_at = CASE
                    WHEN progress_total = (
                      SELECT COUNT(*) FROM control_operation_targets target
                       WHERE target.operation_id = control_operation_targets.operation_id
                         AND target.target_kind = 'service_binding_reconciliation'
                         AND target.status IN ('stabilizing', 'succeeded')
                    ) THEN COALESCE(completed_at, ?) ELSE completed_at END,
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'smoke_bindings'
              AND progress_total > 0
              AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets binding_step
                 WHERE binding_step.operation_id = control_operation_targets.operation_id
                   AND binding_step.target_kind = 'step'
                   AND binding_step.target_key = 'reconcile_worker_bindings'
                   AND binding_step.status = 'succeeded'
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'stabilize_bindings'
              AND progress_total > 0
              AND (status = 'queued' OR
                   (status = 'blocked' AND last_error_code IN (
                     'operator_action_required',
                     'control_worker_settings_request_rejected',
                     'control_worker_stabilization_smoke_failed'
                   )))
              AND EXISTS (
                SELECT 1 FROM control_operation_targets smoke_step
                 WHERE smoke_step.operation_id = control_operation_targets.operation_id
                   AND smoke_step.target_kind = 'step'
                   AND smoke_step.target_key = 'smoke_bindings'
                   AND smoke_step.status = 'succeeded'
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_current = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status = 'succeeded'
                  ),
                  status = CASE
                    WHEN progress_total = (
                      SELECT COUNT(*) FROM control_operation_targets target
                       WHERE target.operation_id = control_operation_targets.operation_id
                         AND target.target_kind = 'service_binding_reconciliation'
                         AND target.status = 'succeeded'
                    ) THEN 'succeeded' ELSE 'running' END,
                  completed_at = CASE
                    WHEN progress_total = (
                      SELECT COUNT(*) FROM control_operation_targets target
                       WHERE target.operation_id = control_operation_targets.operation_id
                         AND target.target_kind = 'service_binding_reconciliation'
                         AND target.status = 'succeeded'
                    ) THEN COALESCE(completed_at, ?) ELSE completed_at END,
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE target_kind = 'step'
              AND target_key = 'stabilize_bindings'
              AND progress_total > 0
              AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets smoke_step
                 WHERE smoke_step.operation_id = control_operation_targets.operation_id
                   AND smoke_step.target_kind = 'step'
                   AND smoke_step.target_key = 'smoke_bindings'
                   AND smoke_step.status = 'succeeded'
              )`
        )
        .bind(now, now),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', last_error_code = 'control_worker_binding_targets_missing',
                  next_attempt_at = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_kind = 'provision_shard' AND status = 'waiting_retry'
              AND EXISTS (
                SELECT 1 FROM control_resources m
                 WHERE m.environment_id = control_operations.environment_id
                   AND m.resource_class = 'managed'
                   AND (m.migration_operation_id = control_operations.operation_id
                        OR m.origin_operation_id = control_operations.operation_id)
                   AND m.migration_state = 'ready'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets r
                 WHERE r.operation_id = control_operations.operation_id
                   AND r.target_kind = 'service_binding_reconciliation'
              )`
        )
        .bind(now),
      // A target-level transient failure can be replaced by normal lease or propagation progress
      // before the parent operation runs again. Re-derive the aggregate error from the current
      // non-terminal targets so Admin does not expose that stale failure while retry is healthy.
      this.db
        .prepare(
          `UPDATE control_operations
              SET last_error_code = NULL, last_error_redacted = NULL, updated_at = ?
            WHERE operation_kind = 'provision_shard'
              AND status IN ('running', 'waiting_retry')
              AND last_error_code = 'control_worker_binding_reconciliation_failed'
              AND EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_operations.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_operations.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND (
                     target.status IN ('rollback_required', 'blocked') OR
                     (target.status NOT IN ('succeeded', 'rolled_back', 'blocked')
                      AND target.last_error_code IS NOT NULL
                      AND target.last_error_code NOT IN (
                        'control_worker_deployment_lease_busy',
                        'control_worker_deployment_lease_lost',
                        'control_worker_patch_propagating',
                        'runtime_smoke_binding_unavailable'
                      ))
                   )
              )`
        )
        .bind(now),
      this.db
        .prepare(
          `UPDATE control_tenant_shards SET status = 'failed', updated_at = ?
            WHERE status = 'ready' AND desired_resource_id IN (
              SELECT m.resource_id
                FROM control_resources m
                JOIN control_operations o
                  ON o.environment_id = m.environment_id
                 AND (o.operation_id = m.migration_operation_id
                      OR o.operation_id = m.origin_operation_id)
               WHERE m.resource_class = 'managed'
                 AND o.status = 'blocked'
                 AND o.last_error_code = 'control_worker_binding_targets_missing'
            )`
        )
        .bind(now),
      this.db
        .prepare(
          `UPDATE control_lookup_shards SET status = 'failed', updated_at = ?
            WHERE status = 'ready' AND desired_resource_id IN (
              SELECT m.resource_id
                FROM control_resources m
                JOIN control_operations o
                  ON o.environment_id = m.environment_id
                 AND (o.operation_id = m.migration_operation_id
                      OR o.operation_id = m.origin_operation_id)
               WHERE m.resource_class = 'managed'
                 AND o.status = 'blocked'
                 AND o.last_error_code = 'control_worker_binding_targets_missing'
            )`
        )
        .bind(now),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT 'audit:' || o.operation_id || ':binding-targets-missing', o.environment_id,
                  o.operation_id, 'control.worker_binding.targets_missing', 'reconciler',
                  'worker_binding', o.operation_id, 'blocked', '{}', ?
             FROM control_operations o
            WHERE o.status = 'blocked'
              AND o.last_error_code = 'control_worker_binding_targets_missing'
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(now),
      this.db
        .prepare(
          `DELETE FROM control_leases AS lease
          WHERE lease.lease_kind = 'service_deployment'
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.environment_id = lease.environment_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND target.service_name = lease.lease_key
                 AND target.operation_id = lease.operation_id
                 AND target.status = 'succeeded'
                 AND target.patch_result_version_id = lease.patch_result_version_id
                 AND target.patch_result_deployment_id = lease.patch_result_deployment_id
            )`
        )
        .bind(),
      this.db
        .prepare(
          `DELETE FROM control_leases AS lease
            WHERE lease.lease_kind = 'service_deployment'
              AND lease.mutation_started = 0
              AND EXISTS (
                SELECT 1 FROM control_operations operation
                 WHERE operation.operation_id = lease.operation_id
                   AND operation.environment_id = lease.environment_id
                   AND operation.status IN ('succeeded', 'canceled')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = lease.operation_id
                   AND target.environment_id = lease.environment_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.service_name = lease.lease_key
                   AND target.status NOT IN ('succeeded', 'blocked', 'rolled_back')
              )`
        )
        .bind(),
    ]);

    await this.recoverCompletedOperations(null, now);
  }

  /**
   * Recover the narrow crash window where every binding passed smoke/stabilization but an older
   * aggregate step error remained persisted. Individual succeeded rows are the durable evidence;
   * incomplete, unobserved, or version-mismatched rows are deliberately excluded.
   */
  async recoverCompletedOperations(environmentId: string | null, now: number): Promise<number> {
    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', started_at = COALESCE(started_at, ?),
                last_error_code = NULL, last_error_redacted = NULL,
                next_attempt_at = NULL, updated_at = ?
          WHERE target_kind = 'step'
            AND target_key IN (
              'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'
            )
            AND (status = 'queued' OR (status = 'blocked' AND last_error_code IN (
              'operator_action_required',
              'control_worker_settings_request_rejected',
              'control_worker_stabilization_smoke_failed'
            )))
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = control_operation_targets.operation_id
                 AND operation.operation_kind = 'provision_shard'
                 AND operation.status IN ('running', 'waiting_retry')
                 AND (? IS NULL OR operation.environment_id = ?)
            )
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.operation_id = control_operation_targets.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_operation_targets target
                LEFT JOIN control_service_bindings observed
                  ON observed.environment_id = target.environment_id
                 AND observed.binding_scope = 'service'
                 AND observed.service_key = target.service_name
                 AND observed.binding_name = target.binding_ref
               WHERE target.operation_id = control_operation_targets.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND (
                   target.status <> 'succeeded' OR
                   target.patch_result_version_id IS NULL OR
                   target.patch_result_deployment_id IS NULL OR
                   target.completed_at IS NULL OR
                   target.consecutive_smoke_successes <> 3 OR
                   target.not_before_at IS NULL OR
                   target.not_before_at > target.completed_at OR
                   target.last_error_code IS NOT NULL OR
                   observed.binding_name IS NULL OR observed.binding_kind <> 'd1' OR
                   observed.observed_provider_resource_id <> target.observed_resource_id OR
                   observed.observed_version_id <> target.patch_result_version_id OR
                   observed.observed_deployment_id <> target.patch_result_deployment_id
                 )
            )`
      )
      .bind(now, now, environmentId, environmentId)
      .run();

    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET progress_total = (
                  SELECT COUNT(*) FROM control_operation_targets target
                   WHERE target.operation_id = control_operation_targets.operation_id
                     AND target.target_kind = 'service_binding_reconciliation'
                ),
                progress_current = (
                  SELECT COUNT(*) FROM control_operation_targets target
                   WHERE target.operation_id = control_operation_targets.operation_id
                     AND target.target_kind = 'service_binding_reconciliation'
                     AND target.status = 'succeeded'
                ),
                status = 'succeeded', completed_at = COALESCE(completed_at, ?),
                last_error_code = NULL, last_error_redacted = NULL,
                next_attempt_at = NULL, updated_at = ?
          WHERE target_kind = 'step'
            AND target_key IN (
              'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'
            )
            AND status = 'running'
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = control_operation_targets.operation_id
                 AND operation.operation_kind = 'provision_shard'
                 AND operation.status IN ('running', 'waiting_retry')
                 AND (? IS NULL OR operation.environment_id = ?)
            )
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.operation_id = control_operation_targets.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_operation_targets target
                LEFT JOIN control_service_bindings observed
                  ON observed.environment_id = target.environment_id
                 AND observed.binding_scope = 'service'
                 AND observed.service_key = target.service_name
                 AND observed.binding_name = target.binding_ref
               WHERE target.operation_id = control_operation_targets.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND (
                   target.status <> 'succeeded' OR
                   target.patch_result_version_id IS NULL OR
                   target.patch_result_deployment_id IS NULL OR
                   target.completed_at IS NULL OR
                   target.consecutive_smoke_successes <> 3 OR
                   target.not_before_at IS NULL OR
                   target.not_before_at > target.completed_at OR
                   target.last_error_code IS NOT NULL OR
                   observed.binding_name IS NULL OR observed.binding_kind <> 'd1' OR
                   observed.observed_provider_resource_id <> target.observed_resource_id OR
                   observed.observed_version_id <> target.patch_result_version_id OR
                   observed.observed_deployment_id <> target.patch_result_deployment_id
                 )
            )`
      )
      .bind(now, now, environmentId, environmentId)
      .run();

    const completionCandidates = await this.db
      .prepare(
        `SELECT operation_id
           FROM control_operations operation
          WHERE operation.operation_kind = 'provision_shard'
            AND operation.status IN ('running', 'waiting_retry')
            AND (? IS NULL OR operation.environment_id = ?)
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.operation_id = operation.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.operation_id = operation.operation_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND target.status <> 'succeeded'
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets step
               WHERE step.operation_id = operation.operation_id
                 AND step.target_kind = 'step'
                 AND step.status NOT IN ('succeeded', 'skipped')
            )
          ORDER BY operation.updated_at, operation.operation_id
          LIMIT 100`
      )
      .bind(environmentId, environmentId)
      .all<{ operation_id: string }>();
    let completed = 0;
    for (const candidate of completionCandidates.results) {
      if (await this.completeOperationIfReady(candidate.operation_id, now)) completed += 1;
    }
    await this.db
      .prepare(
        `DELETE FROM control_leases AS lease
          WHERE lease.lease_kind = 'service_deployment'
            AND (? IS NULL OR lease.environment_id = ?)
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.environment_id = lease.environment_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND target.service_name = lease.lease_key
                 AND target.operation_id = lease.operation_id
                 AND target.status = 'succeeded'
                 AND target.patch_result_version_id = lease.patch_result_version_id
                 AND target.patch_result_deployment_id = lease.patch_result_deployment_id
            )`
      )
      .bind(environmentId, environmentId)
      .run();
    return completed;
  }

  async listDueTargets(limit: number, now: number): Promise<WorkerBindingTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT r.operation_id, r.environment_id, e.environment_name, r.service_name,
                r.subject_id, r.binding_ref, r.secondary_key, r.observed_resource_id,
                r.status, r.expected_source_version_id, r.previous_deployment_id,
                r.patch_result_version_id, r.patch_result_deployment_id,
                r.previous_restore_settings_json, r.smoke_attempt_count,
                r.consecutive_smoke_successes, r.not_before_at, r.last_error_code,
                r.payload_json,
                CASE WHEN EXISTS (
                    SELECT 1 FROM control_audit_events audit
                     WHERE audit.operation_id = r.operation_id
                       AND audit.environment_id = r.environment_id
                       AND audit.event_type = 'control.operation.restore_previous_settings'
                       AND audit.actor_type = 'admin'
                       AND audit.resource_kind = 'operation'
                       AND audit.resource_id = r.operation_id
                       AND audit.outcome = 'succeeded'
                  ) THEN 1 ELSE 0 END AS manual_settings_restore_requested
           FROM control_operation_targets r
           JOIN control_environments e ON e.environment_id = r.environment_id
           JOIN control_operations o
             ON o.operation_id = r.operation_id AND o.environment_id = r.environment_id
          WHERE r.target_kind = 'service_binding_reconciliation'
            AND r.status IN ('pending', 'settings_patched', 'smoke_verifying', 'stabilizing',
                             'rollback_required')
            AND o.status IN ('running', 'waiting_retry')
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND (r.status <> 'stabilizing' OR r.not_before_at <= ?)
          ORDER BY CASE r.status
                     WHEN 'stabilizing' THEN 0
                     WHEN 'smoke_verifying' THEN 1
                     WHEN 'settings_patched' THEN 2
                     WHEN 'rollback_required' THEN 3
                     ELSE 4
                   END,
                   CASE WHEN r.status = 'stabilizing' THEN r.not_before_at
                        ELSE r.updated_at END,
                   r.operation_id, r.service_name, r.binding_ref
          LIMIT ?`
      )
      .bind(now, now, safeLimit(limit))
      .all<WorkerBindingTargetRow>();
    return result.results.map(targetFromRow);
  }

  async listDueTargetsForWorkers(workerLimit: number, now: number): Promise<WorkerBindingTarget[]> {
    const result = await this.db
      .prepare(
        `WITH selected_workers AS (
           SELECT r.environment_id, r.service_name,
                  MIN(CASE r.status
                        WHEN 'stabilizing' THEN 0
                        WHEN 'smoke_verifying' THEN 1
                        WHEN 'settings_patched' THEN 2
                        WHEN 'rollback_required' THEN 3
                        ELSE 4
                      END) AS state_priority,
                  MIN(CASE WHEN r.status = 'stabilizing' THEN r.not_before_at
                           ELSE r.updated_at END) AS due_order
             FROM control_operation_targets r
             JOIN control_operations o
               ON o.operation_id = r.operation_id AND o.environment_id = r.environment_id
            WHERE r.target_kind = 'service_binding_reconciliation'
              AND r.status IN ('pending', 'settings_patched', 'smoke_verifying', 'stabilizing',
                               'rollback_required')
              AND o.status IN ('running', 'waiting_retry')
              AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
              AND (r.status <> 'stabilizing' OR r.not_before_at <= ?)
            GROUP BY r.environment_id, r.service_name
            ORDER BY state_priority, due_order, r.environment_id, r.service_name
            LIMIT ?
         )
         SELECT r.operation_id, r.environment_id, e.environment_name, r.service_name,
                r.subject_id, r.binding_ref, r.secondary_key, r.observed_resource_id,
                r.status, r.expected_source_version_id, r.previous_deployment_id,
                r.patch_result_version_id, r.patch_result_deployment_id,
                r.previous_restore_settings_json, r.smoke_attempt_count,
                r.consecutive_smoke_successes, r.not_before_at, r.last_error_code,
                r.payload_json,
                CASE WHEN EXISTS (
                    SELECT 1 FROM control_audit_events audit
                     WHERE audit.operation_id = r.operation_id
                       AND audit.environment_id = r.environment_id
                       AND audit.event_type = 'control.operation.restore_previous_settings'
                       AND audit.actor_type = 'admin'
                       AND audit.resource_kind = 'operation'
                       AND audit.resource_id = r.operation_id
                       AND audit.outcome = 'succeeded'
                  ) THEN 1 ELSE 0 END AS manual_settings_restore_requested
           FROM control_operation_targets r
           JOIN selected_workers selected
             ON selected.environment_id = r.environment_id
            AND selected.service_name = r.service_name
           JOIN control_environments e ON e.environment_id = r.environment_id
           JOIN control_operations o
             ON o.operation_id = r.operation_id AND o.environment_id = r.environment_id
          WHERE r.target_kind = 'service_binding_reconciliation'
            AND r.status IN ('pending', 'settings_patched', 'smoke_verifying', 'stabilizing',
                             'rollback_required')
            AND o.status IN ('running', 'waiting_retry')
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND (r.status <> 'stabilizing' OR r.not_before_at <= ?)
          ORDER BY selected.state_priority, selected.due_order,
                   r.environment_id, r.service_name,
                   CASE r.status
                     WHEN 'stabilizing' THEN 0
                     WHEN 'smoke_verifying' THEN 1
                     WHEN 'settings_patched' THEN 2
                     WHEN 'rollback_required' THEN 3
                     ELSE 4
                   END,
                   r.operation_id, r.binding_ref`
      )
      .bind(now, now, safeLimit(workerLimit), now, now)
      .all<WorkerBindingTargetRow>();
    return result.results.map(targetFromRow);
  }

  async acquireDeploymentLease(input: {
    target: WorkerBindingTarget;
    expectedSourceVersionId: string;
    now: number;
    ttlSeconds?: number;
  }): Promise<WorkerDeploymentLease | null> {
    const expiresAt =
      input.now + Math.max(30, Math.min(input.ttlSeconds ?? WORKER_DEPLOYMENT_LEASE_SECONDS, 900));
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const changed = await this.db
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id, fencing_token,
           lease_expires_at, expected_source_version_id, mutation_started, checkpoint_json,
           updated_at
         ) VALUES (?, 'service_deployment', ?, ?, ?, 1, ?, ?, 0, '{}', ?)
         ON CONFLICT (environment_id, lease_kind, lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           operation_id = excluded.operation_id,
           fencing_token = control_leases.fencing_token + 1,
           lease_expires_at = excluded.lease_expires_at,
           expected_source_version_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
              AND control_leases.mutation_started = 1
             THEN control_leases.expected_source_version_id
             ELSE excluded.expected_source_version_id
           END,
           mutation_started = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.mutation_started
             ELSE 0
           END,
           checkpoint_json = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.checkpoint_json
             ELSE '{}'
           END,
           previous_deployment_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.previous_deployment_id
             ELSE NULL
           END,
           patch_result_version_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.patch_result_version_id
             ELSE NULL
           END,
           patch_result_deployment_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.patch_result_deployment_id
             ELSE NULL
           END,
           updated_at = excluded.updated_at
         WHERE control_leases.lease_expires_at <= excluded.updated_at
            OR control_leases.operation_id = excluded.operation_id`
      )
      .bind(
        input.target.environmentId,
        input.target.workerScriptName,
        input.target.operationId,
        input.target.operationId,
        expiresAt,
        input.expectedSourceVersionId,
        input.now
      )
      .run();
    if ((changed.meta.changes ?? 0) !== 1) return null;
    await this.db
      .prepare(
        `UPDATE control_leases
            SET patch_result_version_id = COALESCE(
                  patch_result_version_id,
                  (SELECT target.patch_result_version_id
                     FROM control_operation_targets target
                    WHERE target.operation_id = ?
                      AND target.target_kind = 'service_binding_reconciliation'
                      AND target.target_key = ?
                      AND target.environment_id = ?
                      AND target.status IN ('settings_patched', 'smoke_verifying', 'stabilizing'))
                ),
                patch_result_deployment_id = COALESCE(
                  patch_result_deployment_id,
                  (SELECT target.patch_result_deployment_id
                     FROM control_operation_targets target
                    WHERE target.operation_id = ?
                      AND target.target_kind = 'service_binding_reconciliation'
                      AND target.target_key = ?
                      AND target.environment_id = ?
                      AND target.status IN ('settings_patched', 'smoke_verifying', 'stabilizing'))
                ),
                updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
            AND (patch_result_version_id IS NULL OR patch_result_deployment_id IS NULL)`
      )
      .bind(
        input.target.operationId,
        targetKey,
        input.target.environmentId,
        input.target.operationId,
        targetKey,
        input.target.environmentId,
        input.now,
        input.target.environmentId,
        input.target.workerScriptName,
        input.target.operationId
      )
      .run();
    const row = await this.db
      .prepare(
        `SELECT environment_id, lease_key, operation_id, fencing_token,
                expected_source_version_id, mutation_started, checkpoint_json,
                previous_deployment_id,
                patch_result_version_id, patch_result_deployment_id
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?`
      )
      .bind(input.target.environmentId, input.target.workerScriptName, input.target.operationId)
      .first<WorkerDeploymentLeaseRow>();
    return row ? leaseFromRow(row) : null;
  }

  async leaseIsCurrent(lease: WorkerDeploymentLease, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS valid
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
            AND fencing_token = ?
            AND lease_expires_at > ?`
      )
      .bind(lease.environmentId, lease.workerScriptName, lease.operationId, lease.fencingToken, now)
      .first<{ valid: number }>();
    return row?.valid === 1;
  }

  async releaseDeploymentLease(lease: WorkerDeploymentLease): Promise<boolean> {
    const changed = await this.db
      .prepare(
        `DELETE FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
            AND fencing_token = ?`
      )
      .bind(lease.environmentId, lease.workerScriptName, lease.operationId, lease.fencingToken)
      .run();
    return (changed.meta.changes ?? 0) === 1;
  }

  async recordPatchStarted(input: {
    target: WorkerBindingTarget;
    lease: WorkerDeploymentLease;
    previousDeploymentId: string;
    restoreSettingsJson: string;
    now: number;
  }): Promise<void> {
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const checkpointJson = JSON.stringify({ mutationStartedAt: input.now });
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET mutation_started = 1, checkpoint_json = ?,
                  previous_deployment_id = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 0`
        )
        .bind(
          checkpointJson,
          input.previousDeploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET expected_source_version_id = ?, previous_deployment_id = ?,
                  previous_restore_settings_json = ?, last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases
                 WHERE environment_id = ?
                   AND lease_kind = 'service_deployment'
                   AND lease_key = ?
                   AND operation_id = ?
                   AND fencing_token = ?
                   AND mutation_started = 1
              )`
        )
        .bind(
          input.lease.expectedSourceVersionId,
          input.previousDeploymentId,
          input.restoreSettingsJson,
          input.now,
          input.target.operationId,
          targetKey,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'
              AND status = 'queued'`
        )
        .bind(input.now, input.now, input.target.operationId),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_binding_stale_fencing_token');
    }
  }

  async rearmPatchIntent(input: {
    target: WorkerBindingTarget;
    lease: WorkerDeploymentLease;
    now: number;
  }): Promise<boolean> {
    const changed = await this.db
      .prepare(
        `UPDATE control_leases
            SET mutation_started = 0, checkpoint_json = '{}',
                previous_deployment_id = NULL, updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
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
        input.lease.operationId,
        input.lease.fencingToken,
        input.now
      )
      .run();
    return (changed.meta.changes ?? 0) === 1;
  }

  async recordAlreadySatisfied(input: {
    target: WorkerBindingTarget;
    lease: WorkerDeploymentLease;
    versionId: string;
    deploymentId: string;
    settingsJson: string;
    now: number;
  }): Promise<void> {
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND (status IN ('waiting_retry', 'running') OR
                   (status = 'blocked' AND last_error_code = 'operator_action_required'))`
        )
        .bind(input.now, input.target.operationId, input.target.environmentId),
      this.db
        .prepare(
          `UPDATE control_leases
              SET patch_result_version_id = ?, patch_result_deployment_id = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 0`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'settings_patched', expected_source_version_id = ?,
                  previous_deployment_id = ?, patch_result_version_id = ?,
                  patch_result_deployment_id = ?, previous_restore_settings_json = ?,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = ?
                   AND lease.operation_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
                   AND lease.mutation_started = 0
              )`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.versionId,
          input.deploymentId,
          input.settingsJson,
          input.now,
          input.target.operationId,
          targetKey,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE WHEN COALESCE(progress_current, 0) + 1 >= progress_total
                                THEN 'succeeded' ELSE 'running' END,
                  attempt_count = attempt_count + 1,
                  progress_current = CASE
                    WHEN COALESCE(progress_current, 0) + 1 <= progress_total
                    THEN COALESCE(progress_current, 0) + 1
                    ELSE progress_total
                  END,
                  started_at = COALESCE(started_at, ?),
                  completed_at = CASE WHEN COALESCE(progress_current, 0) + 1 >= progress_total
                                      THEN ? ELSE completed_at END,
                  last_error_code = NULL, last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'
              AND status IN ('queued', 'running', 'blocked')`
        )
        .bind(input.now, input.now, input.now, input.target.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), last_error_code = NULL,
                  last_error_redacted = NULL, next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'smoke_bindings'
              AND (status = 'queued' OR
                   (status = 'blocked' AND last_error_code = 'operator_action_required'))
              AND EXISTS (
                SELECT 1 FROM control_operation_targets binding_step
                 WHERE binding_step.operation_id = control_operation_targets.operation_id
                   AND binding_step.target_kind = 'step'
                   AND binding_step.target_key = 'reconcile_worker_bindings'
                   AND binding_step.status = 'succeeded'
              )`
        )
        .bind(input.now, input.now, input.target.operationId),
    ]);
    // An already-present binding still needs the same fenced smoke and stabilization sequence.
    // markSucceeded releases the lease after that sequence completes.
    if ((results[1]?.meta.changes ?? 0) !== 1 || (results[2]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_binding_already_satisfied_stale');
    }
  }

  async recordPatchResult(input: {
    target: WorkerBindingTarget;
    lease: WorkerDeploymentLease;
    versionId: string;
    deploymentId: string;
    now: number;
  }): Promise<void> {
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET patch_result_version_id = ?, patch_result_deployment_id = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?
              AND mutation_started = 1`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'settings_patched', patch_result_version_id = ?,
                  patch_result_deployment_id = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'pending'`
        )
        .bind(input.versionId, input.deploymentId, input.now, input.target.operationId, targetKey),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_current = CASE
                    WHEN COALESCE(progress_current, 0) + 1 <= progress_total
                    THEN COALESCE(progress_current, 0) + 1
                    ELSE progress_total
                  END,
                  status = CASE
                    WHEN COALESCE(progress_current, 0) + 1 >= progress_total THEN 'succeeded'
                    ELSE status
                  END,
                  completed_at = CASE
                    WHEN COALESCE(progress_current, 0) + 1 >= progress_total THEN ?
                    ELSE completed_at
                  END,
                  updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'
              AND status = 'running'`
        )
        .bind(input.now, input.now, input.target.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), last_error_code = NULL,
                  last_error_redacted = NULL, next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'smoke_bindings'
              AND (status = 'queued' OR
                   (status = 'blocked' AND last_error_code = 'operator_action_required'))
              AND EXISTS (
                SELECT 1 FROM control_operation_targets binding_step
                 WHERE binding_step.operation_id = control_operation_targets.operation_id
                   AND binding_step.target_kind = 'step'
                   AND binding_step.target_key = 'reconcile_worker_bindings'
                   AND binding_step.status = 'succeeded'
              )`
        )
        .bind(input.now, input.now, input.target.operationId),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_binding_patch_result_stale');
    }
  }

  async recordSmokeProgress(input: {
    target: WorkerBindingTarget;
    successful: boolean;
    attempt: number;
    stabilizationNotBefore?: number;
    completeStabilizationCheck?: boolean;
    errorCode?: string;
    now: number;
  }): Promise<void> {
    if (!input.target.patchResultVersionId || !input.target.patchResultDeploymentId) {
      throw new Error('control_worker_patch_result_missing');
    }
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const state =
      input.stabilizationNotBefore === undefined && input.completeStabilizationCheck !== true
        ? 'smoke_verifying'
        : 'stabilizing';
    const nextLeaseExpiresAt = input.now + WORKER_DEPLOYMENT_LEASE_SECONDS;
    const reflectionStatement = this.db
      .prepare(
        `SELECT target.status AS state, target.smoke_attempt_count,
                target.patch_result_version_id, target.patch_result_deployment_id,
                CASE WHEN EXISTS (
                  SELECT 1 FROM control_leases lease
                   WHERE lease.environment_id = target.environment_id
                     AND lease.lease_kind = 'service_deployment'
                     AND lease.lease_key = target.service_name
                     AND lease.operation_id = target.operation_id
                     AND lease.patch_result_version_id = target.patch_result_version_id
                     AND lease.patch_result_deployment_id = target.patch_result_deployment_id
                ) THEN 1 ELSE 0 END AS lease_exists
           FROM control_operation_targets target
          WHERE target.operation_id = ?
            AND target.target_kind = 'service_binding_reconciliation'
            AND target.target_key = ?`
      )
      .bind(input.target.operationId, targetKey);
    const statements = [
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = ?, smoke_attempt_count = ?,
                  consecutive_smoke_successes = CASE
                    WHEN ? = 1 THEN CASE
                      WHEN consecutive_smoke_successes + 1 <= 3
                      THEN consecutive_smoke_successes + 1
                      ELSE 3
                    END
                    ELSE 0
                  END,
                  not_before_at = COALESCE(?, not_before_at),
                  last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status IN ('settings_patched', 'smoke_verifying', 'stabilizing')
              AND patch_result_version_id = ?
              AND patch_result_deployment_id = ?
              AND smoke_attempt_count < ?`
        )
        .bind(
          state,
          input.attempt,
          input.successful ? 1 : 0,
          input.stabilizationNotBefore ?? null,
          input.errorCode ?? null,
          input.now,
          input.target.operationId,
          targetKey,
          input.target.patchResultVersionId,
          input.target.patchResultDeploymentId,
          input.attempt
        ),
      this.db
        .prepare(
          `UPDATE control_leases
              SET lease_expires_at = CASE
                    WHEN lease_expires_at >= ? THEN lease_expires_at
                    ELSE ?
                  END,
                  updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND patch_result_version_id IS NOT NULL
              AND patch_result_deployment_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_leases.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.target_key = ?
                   AND target.environment_id = control_leases.environment_id
                   AND target.patch_result_version_id = control_leases.patch_result_version_id
                   AND target.patch_result_deployment_id = control_leases.patch_result_deployment_id
                   AND target.patch_result_version_id = ?
                   AND target.patch_result_deployment_id = ?
                   AND target.smoke_attempt_count = ?
                   AND target.updated_at = ?
              )`
        )
        .bind(
          nextLeaseExpiresAt,
          nextLeaseExpiresAt,
          input.now,
          input.target.environmentId,
          input.target.workerScriptName,
          input.target.operationId,
          targetKey,
          input.target.patchResultVersionId,
          input.target.patchResultDeploymentId,
          input.attempt,
          input.now
        ),
      reflectionStatement,
    ];
    if (input.stabilizationNotBefore !== undefined) {
      statements.push(
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET progress_current = CASE
                      WHEN COALESCE(progress_current, 0) + 1 <= progress_total
                      THEN COALESCE(progress_current, 0) + 1
                      ELSE progress_total
                    END,
                    status = CASE
                      WHEN COALESCE(progress_current, 0) + 1 >= progress_total THEN 'succeeded'
                      ELSE status
                    END,
                    completed_at = CASE
                      WHEN COALESCE(progress_current, 0) + 1 >= progress_total THEN ?
                      ELSE completed_at
                    END,
                    updated_at = ?
              WHERE operation_id = ?
                AND target_kind = 'step'
                AND target_key = 'smoke_bindings'
                AND status = 'running'`
          )
          .bind(input.now, input.now, input.target.operationId),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', attempt_count = attempt_count + 1,
                    started_at = COALESCE(started_at, ?), last_error_code = NULL,
                    last_error_redacted = NULL, next_attempt_at = NULL, updated_at = ?
              WHERE operation_id = ?
                AND target_kind = 'step'
                AND target_key = 'stabilize_bindings'
                AND (status = 'queued' OR
                     (status = 'blocked' AND last_error_code = 'operator_action_required'))
                AND EXISTS (
                  SELECT 1 FROM control_operation_targets smoke_step
                   WHERE smoke_step.operation_id = control_operation_targets.operation_id
                     AND smoke_step.target_kind = 'step'
                     AND smoke_step.target_key = 'smoke_bindings'
                     AND smoke_step.status = 'succeeded'
                )`
          )
          .bind(input.now, input.now, input.target.operationId)
      );
    }
    const results = await this.db.batch(statements);
    const reflected =
      (results[2]?.results?.[0] as Record<string, unknown> | undefined) ??
      (await reflectionStatement.first<Record<string, unknown>>()) ??
      undefined;
    const expectedStates =
      input.stabilizationNotBefore !== undefined || input.completeStabilizationCheck === true
        ? ['stabilizing', 'succeeded']
        : ['smoke_verifying', 'stabilizing', 'succeeded'];
    const reflectedAtOrBeyondCheckpoint =
      reflected?.patch_result_version_id === input.target.patchResultVersionId &&
      reflected.patch_result_deployment_id === input.target.patchResultDeploymentId &&
      typeof reflected.smoke_attempt_count === 'number' &&
      reflected.smoke_attempt_count >= input.attempt &&
      expectedStates.includes(String(reflected.state));
    if ((results[0]?.meta.changes ?? 0) !== 1 && !reflectedAtOrBeyondCheckpoint) {
      throw new Error('control_worker_binding_smoke_state_stale');
    }
    if (
      (results[1]?.meta.changes ?? 0) !== 1 &&
      Number(reflected?.lease_exists) !== 1 &&
      reflected?.state !== 'succeeded'
    ) {
      throw new Error('control_worker_binding_smoke_lease_stale');
    }
  }

  async adoptSupersedingSmokeDeployment(input: {
    target: WorkerBindingTarget;
    lease: WorkerDeploymentLease;
    versionId: string;
    deploymentId: string;
    now: number;
  }): Promise<void> {
    if (
      !CLOUDFLARE_DEPLOYMENT_ID.test(input.versionId) ||
      !CLOUDFLARE_DEPLOYMENT_ID.test(input.deploymentId)
    ) {
      throw new Error('control_worker_superseding_deployment_id_invalid');
    }
    const targetKey = bindingTargetKey(input.target.workerScriptName, input.target.bindingRef);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET patch_result_version_id = ?, patch_result_deployment_id = ?,
                  smoke_attempt_count = 0, consecutive_smoke_successes = 0,
                  not_before_at = NULL,
                  last_error_code = 'control_worker_version_superseded', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND environment_id = ?
              AND status IN ('settings_patched', 'smoke_verifying')
              AND patch_result_version_id = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_operation_targets.environment_id
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = control_operation_targets.service_name
                   AND lease.operation_id = control_operation_targets.operation_id
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.target.operationId,
          targetKey,
          input.target.environmentId,
          input.target.patchResultVersionId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET next_attempt_at = ?,
                  last_error_code = 'control_worker_version_superseded',
                  last_error_redacted = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND status IN ('running', 'waiting_retry')
              AND EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_operations.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.target_key = ?
                   AND target.environment_id = control_operations.environment_id
                   AND target.status IN ('settings_patched', 'smoke_verifying')
                   AND target.patch_result_version_id = ?
                   AND target.patch_result_deployment_id = ?
                   AND target.last_error_code = 'control_worker_version_superseded'
              )`
        )
        .bind(
          input.now,
          input.now,
          input.target.operationId,
          input.target.environmentId,
          targetKey,
          input.versionId,
          input.deploymentId
        ),
      this.db
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?`
        )
        .bind(
          input.target.environmentId,
          input.target.workerScriptName,
          input.target.operationId,
          input.lease.fencingToken
        ),
      this.db
        .prepare(
          `SELECT target.status AS state, target.last_error_code,
                  operation.status AS operation_status,
                  operation.last_error_code AS operation_error_code,
                  target.patch_result_version_id, target.patch_result_deployment_id,
                  CASE WHEN EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = target.environment_id
                       AND lease.lease_kind = 'service_deployment'
                       AND lease.lease_key = target.service_name
                       AND lease.operation_id = target.operation_id
                  ) THEN 1 ELSE 0 END AS lease_exists
             FROM control_operation_targets target
             JOIN control_operations operation ON operation.operation_id = target.operation_id
            WHERE target.operation_id = ?
              AND target.target_kind = 'service_binding_reconciliation'
              AND target.target_key = ?
              AND target.environment_id = ?`
        )
        .bind(input.target.operationId, targetKey, input.target.environmentId),
    ]);
    const reflected =
      (results[3]?.results?.[0] as Record<string, unknown> | undefined) ??
      (await this.db
        .prepare(
          `SELECT target.status AS state, target.last_error_code,
                  operation.status AS operation_status,
                  operation.last_error_code AS operation_error_code,
                  target.patch_result_version_id, target.patch_result_deployment_id,
                  CASE WHEN EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = target.environment_id
                       AND lease.lease_kind = 'service_deployment'
                       AND lease.lease_key = target.service_name
                       AND lease.operation_id = target.operation_id
                  ) THEN 1 ELSE 0 END AS lease_exists
             FROM control_operation_targets target
             JOIN control_operations operation ON operation.operation_id = target.operation_id
            WHERE target.operation_id = ?
              AND target.target_kind = 'service_binding_reconciliation'
              AND target.target_key = ?
              AND target.environment_id = ?`
        )
        .bind(input.target.operationId, targetKey, input.target.environmentId)
        .first<Record<string, unknown>>()) ??
      undefined;
    if ((results[0]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_superseding_smoke_target_stale');
    }
    if ((results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_superseding_smoke_operation_stale');
    }
    if ((results[2]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_worker_superseding_smoke_lease_stale');
    }
    if (!reflected) throw new Error('control_worker_superseding_smoke_reflection_missing');
    if (!['settings_patched', 'smoke_verifying'].includes(String(reflected.state))) {
      throw new Error('control_worker_superseding_smoke_state_invalid');
    }
    if (reflected.last_error_code !== 'control_worker_version_superseded') {
      throw new Error('control_worker_superseding_smoke_target_reflection_failed');
    }
    if (
      !['running', 'waiting_retry'].includes(String(reflected.operation_status)) ||
      reflected.operation_error_code !== 'control_worker_version_superseded'
    ) {
      throw new Error('control_worker_superseding_smoke_operation_reflection_failed');
    }
    if (
      reflected.patch_result_version_id !== input.versionId ||
      reflected.patch_result_deployment_id !== input.deploymentId
    ) {
      throw new Error('control_worker_superseding_smoke_version_reflection_failed');
    }
    if (Number(reflected.lease_exists) !== 0) {
      throw new Error('control_worker_superseding_smoke_lease_reflection_failed');
    }
  }

  async markSucceeded(target: WorkerBindingTarget, now: number): Promise<void> {
    const targetKey = bindingTargetKey(target.workerScriptName, target.bindingRef);
    const observedSpecJson = JSON.stringify({
      data_role: target.dataRole,
      residency_partition: target.residencyPartition,
      migration_generation: target.migrationGeneration,
    });
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', consecutive_smoke_successes = 3,
                  last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'stabilizing'
              AND consecutive_smoke_successes = 3
              AND not_before_at <= ?`
        )
        .bind(now, now, target.operationId, targetKey, now),
      this.db
        .prepare(
          `INSERT INTO control_service_bindings (
             environment_id, binding_scope, service_key, binding_name, service_name,
             binding_kind, desired_state, data_role, shard_id, residency_partition,
             observed_provider_resource_id, observed_spec_json, observed_version_id,
             observed_deployment_id, observed_at, created_at, updated_at
           )
           SELECT environment_id, 'service', service_name, binding_ref, service_name,
                  'd1', 'present', secondary_key, subject_id, ?,
                  observed_resource_id, ?, patch_result_version_id,
                  patch_result_deployment_id, ?, ?, ?
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'succeeded'
           ON CONFLICT (environment_id, binding_scope, service_key, binding_name) DO UPDATE SET
             binding_kind = excluded.binding_kind,
             data_role = COALESCE(excluded.data_role, control_service_bindings.data_role),
             shard_id = COALESCE(excluded.shard_id, control_service_bindings.shard_id),
             residency_partition = COALESCE(
               excluded.residency_partition, control_service_bindings.residency_partition
             ),
             observed_provider_resource_id = excluded.observed_provider_resource_id,
             observed_spec_json = excluded.observed_spec_json,
             observed_version_id = excluded.observed_version_id,
             observed_deployment_id = excluded.observed_deployment_id,
             observed_at = excluded.observed_at,
             updated_at = excluded.updated_at`
        )
        .bind(
          target.residencyPartition,
          observedSpecJson,
          now,
          now,
          now,
          target.operationId,
          targetKey
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_total = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                  ),
                  progress_current = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status IN ('stabilizing', 'succeeded')
                  ),
                  status = CASE WHEN NOT EXISTS (
                    SELECT 1 FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status NOT IN ('stabilizing', 'succeeded')
                  ) THEN 'succeeded' ELSE 'running' END,
                  completed_at = CASE WHEN NOT EXISTS (
                    SELECT 1 FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status NOT IN ('stabilizing', 'succeeded')
                  ) THEN COALESCE(completed_at, ?) ELSE completed_at END,
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'smoke_bindings'
              AND status NOT IN ('canceled', 'skipped')`
        )
        .bind(now, now, target.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET progress_total = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                  ),
                  progress_current = (
                    SELECT COUNT(*) FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status = 'succeeded'
                  ),
                  status = CASE WHEN NOT EXISTS (
                    SELECT 1 FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status <> 'succeeded'
                  ) THEN 'succeeded' ELSE 'running' END,
                  completed_at = CASE WHEN NOT EXISTS (
                    SELECT 1 FROM control_operation_targets target
                     WHERE target.operation_id = control_operation_targets.operation_id
                       AND target.target_kind = 'service_binding_reconciliation'
                       AND target.status <> 'succeeded'
                  ) THEN COALESCE(completed_at, ?) ELSE completed_at END,
                  last_error_code = NULL, last_error_redacted = NULL,
                  next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key IN ('stabilize_bindings', 'verify_runtime_bindings')
              AND status NOT IN ('canceled', 'skipped')`
        )
        .bind(now, now, target.operationId),
      this.db
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND patch_result_version_id = ?
              AND patch_result_deployment_id = ?
              AND EXISTS (
                SELECT 1 FROM control_operation_targets target
                 WHERE target.operation_id = control_leases.operation_id
                   AND target.target_kind = 'service_binding_reconciliation'
                   AND target.target_key = ?
                   AND target.environment_id = control_leases.environment_id
                   AND target.status = 'succeeded'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets sibling
                 WHERE sibling.operation_id = control_leases.operation_id
                   AND sibling.target_kind = 'service_binding_reconciliation'
                   AND sibling.environment_id = control_leases.environment_id
                   AND sibling.service_name = control_leases.lease_key
                   AND sibling.binding_ref <> ?
                   AND sibling.status IN ('settings_patched', 'smoke_verifying', 'stabilizing')
                   AND sibling.patch_result_version_id = control_leases.patch_result_version_id
                   AND sibling.patch_result_deployment_id = control_leases.patch_result_deployment_id
              )`
        )
        .bind(
          target.environmentId,
          target.workerScriptName,
          target.operationId,
          target.patchResultVersionId,
          target.patchResultDeploymentId,
          targetKey,
          target.bindingRef
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'control.worker_binding.verified', 'reconciler',
                     'worker_binding', ?, 'succeeded', ?, ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${target.operationId}:binding:${target.workerScriptName}:${target.bindingRef}:succeeded`,
          target.environmentId,
          target.operationId,
          `${target.workerScriptName}:${target.bindingRef}`,
          JSON.stringify({
            worker_script_name: target.workerScriptName,
            binding_ref: target.bindingRef,
            migration_generation: target.migrationGeneration,
          }),
          now
        ),
    ]);
    if (
      results.slice(0, 3).some((result) => (result.meta.changes ?? 0) !== 1) ||
      (results[3]?.meta.changes ?? 0) < 1
    ) {
      throw new Error('control_worker_binding_stabilization_incomplete');
    }
  }

  async markRollbackRequired(
    target: WorkerBindingTarget,
    errorCode: string,
    now: number
  ): Promise<void> {
    const targetKey = bindingTargetKey(target.workerScriptName, target.bindingRef);
    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'rollback_required', last_error_code = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'service_binding_reconciliation'
            AND target_key = ?
            AND status NOT IN ('succeeded', 'rolled_back', 'blocked')`
      )
      .bind(errorCode, now, target.operationId, targetKey)
      .run();
  }

  async recordTransientError(
    target: WorkerBindingTarget,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    const targetKey = bindingTargetKey(target.workerScriptName, target.bindingRef);
    const normalProgress =
      errorCode === 'control_worker_deployment_lease_busy' ||
      errorCode === 'control_worker_deployment_lease_lost' ||
      errorCode === 'control_worker_patch_propagating' ||
      errorCode === 'runtime_smoke_binding_unavailable';
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status NOT IN ('succeeded', 'rolled_back', 'blocked')`
        )
        .bind(errorCode, now, target.operationId, targetKey),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('waiting_retry', 'running')`
        )
        .bind(
          nextAttemptAt,
          normalProgress ? null : errorCode,
          normalProgress ? null : errorCode,
          now,
          target.operationId
        ),
    ]);
  }

  async markRolledBack(target: WorkerBindingTarget, now: number): Promise<void> {
    const targetKey = bindingTargetKey(target.workerScriptName, target.bindingRef);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'rolled_back', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status = 'rollback_required'`
        )
        .bind(now, target.operationId, targetKey),
      this.db
        .prepare(
          `UPDATE control_tenant_shards SET status = 'failed', updated_at = ?
            WHERE shard_id = ? AND status IN ('ready', 'draining')`
        )
        .bind(now, target.shardId),
      this.db
        .prepare(
          `UPDATE control_lookup_shards SET status = 'failed', updated_at = ?
            WHERE lookup_shard_id = ? AND status IN ('ready', 'draining')`
        )
        .bind(now, target.shardId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', last_error_code = 'control_worker_binding_rolled_back',
                  next_attempt_at = NULL, lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('waiting_retry', 'running')`
        )
        .bind(now, target.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE WHEN status = 'queued' THEN 'blocked' ELSE 'rolled_back' END,
                  last_error_code = 'control_worker_binding_rolled_back', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key IN (
                'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings',
                'verify_runtime_bindings'
              )
              AND status IN ('queued', 'running', 'succeeded')`
        )
        .bind(now, target.operationId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'control.worker_binding.rollback', 'reconciler',
                     'worker_binding', ?, 'succeeded', ?, ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${target.operationId}:binding:${target.workerScriptName}:${target.bindingRef}:rolled-back`,
          target.environmentId,
          target.operationId,
          `${target.workerScriptName}:${target.bindingRef}`,
          JSON.stringify({
            worker_script_name: target.workerScriptName,
            binding_ref: target.bindingRef,
          }),
          now
        ),
    ]);
  }

  async markBlocked(target: WorkerBindingTarget, errorCode: string, now: number): Promise<void> {
    const targetKey = bindingTargetKey(target.workerScriptName, target.bindingRef);
    const authorityStatements =
      errorCode === 'control_workers_capability_rejected'
        ? [
            this.db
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
              .bind(now, now, target.environmentId),
            this.db
              .prepare(
                `INSERT INTO control_audit_events (
                   event_id, environment_id, operation_id, event_type, actor_type,
                   resource_kind, resource_id, outcome, redacted_payload_json, created_at
                 ) SELECT ?, ?, ?, 'control.provisioning.authority_blocked', 'reconciler',
                          'provisioning_authority', ?, 'blocked', ?, ?
                    WHERE EXISTS (
                      SELECT 1 FROM control_environments environment
                       WHERE environment.environment_id = ?
                         AND environment.provisioning_capability_state = 'blocked'
                         AND environment.provisioning_capability_checked_at = ?
                    )
                 ON CONFLICT (event_id) DO NOTHING`
              )
              .bind(
                `audit:${target.operationId}:binding:${target.workerScriptName}:${target.bindingRef}:authority-blocked`,
                target.environmentId,
                target.operationId,
                target.environmentId,
                JSON.stringify({ reason_code: errorCode }),
                now,
                target.environmentId,
                now
              ),
          ]
        : [];
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE
                    WHEN expected_source_version_id IS NOT NULL
                     AND previous_restore_settings_json IS NOT NULL
                    THEN 'blocked' ELSE status END,
                  last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'service_binding_reconciliation'
              AND target_key = ?
              AND status <> 'succeeded'`
        )
        .bind(errorCode, now, target.operationId, targetKey),
      this.db
        .prepare(
          `UPDATE control_tenant_shards SET status = 'failed', updated_at = ?
            WHERE shard_id = ? AND status IN ('ready', 'draining')`
        )
        .bind(now, target.shardId),
      this.db
        .prepare(
          `UPDATE control_lookup_shards SET status = 'failed', updated_at = ?
            WHERE lookup_shard_id = ? AND status IN ('ready', 'draining')`
        )
        .bind(now, target.shardId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', last_error_code = ?, next_attempt_at = NULL,
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('waiting_retry', 'running')`
        )
        .bind(errorCode, now, target.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key IN (
                'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings',
                'verify_runtime_bindings'
              )
              AND status IN ('queued', 'running')`
        )
        .bind(errorCode, now, target.operationId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'control.worker_binding.blocked', 'reconciler',
                     'worker_binding', ?, 'blocked', ?, ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${target.operationId}:binding:${target.workerScriptName}:${target.bindingRef}:blocked`,
          target.environmentId,
          target.operationId,
          `${target.workerScriptName}:${target.bindingRef}`,
          JSON.stringify({
            worker_script_name: target.workerScriptName,
            binding_ref: target.bindingRef,
            error_code: errorCode,
          }),
          now
        ),
      ...authorityStatements,
    ]);
  }

  async completeOperationIfReady(operationId: string, now: number): Promise<boolean> {
    const envRow = await this.db
      .prepare(
        `SELECT e.resource_policy_json
           FROM control_operations o
           JOIN control_environments e ON e.environment_id = o.environment_id
          WHERE o.operation_id = ?`
      )
      .bind(operationId)
      .first<{ resource_policy_json: string }>();
    if (!envRow) return false;
    const targetAccountCount = parseTargetAccountCount(envRow.resource_policy_json);

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', completed_at = ?, next_attempt_at = NULL,
                  last_error_code = NULL, lock_owner = NULL, lock_expires_at = NULL,
                  updated_at = ?
            WHERE operation_id = ? AND status IN ('waiting_retry', 'running')
              AND EXISTS (
                SELECT 1 FROM control_operation_targets r
                 WHERE r.operation_id = control_operations.operation_id
                   AND r.target_kind = 'service_binding_reconciliation'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets r
                 WHERE r.operation_id = control_operations.operation_id
                   AND r.target_kind = 'service_binding_reconciliation'
                   AND r.status <> 'succeeded'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets step
                 WHERE step.operation_id = control_operations.operation_id
                   AND step.target_kind = 'step'
                   AND step.status NOT IN ('succeeded', 'skipped')
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM control_operation_targets binding
                  LEFT JOIN control_tenant_shards shard
                    ON shard.shard_id = binding.subject_id
                   AND shard.environment_id = binding.environment_id
                  LEFT JOIN control_lookup_shards lookup_shard
                    ON lookup_shard.lookup_shard_id = binding.subject_id
                   AND lookup_shard.environment_id = binding.environment_id
                  LEFT JOIN control_resources resource
                    ON resource.resource_id = COALESCE(
                         shard.desired_resource_id, lookup_shard.desired_resource_id
                       )
                   AND resource.environment_id = binding.environment_id
                   AND resource.resource_class = 'managed'
                 WHERE binding.operation_id = control_operations.operation_id
                   AND binding.target_kind = 'service_binding_reconciliation'
                   AND (
                     (shard.shard_id IS NULL AND lookup_shard.lookup_shard_id IS NULL) OR
                     COALESCE(shard.status, lookup_shard.status) <> 'ready' OR
                     resource.resource_id IS NULL OR resource.desired_state <> 'present' OR
                     resource.provisioning_state <> 'ready' OR
                     resource.origin_operation_id <> control_operations.operation_id OR
                     resource.observed_resource_id IS NULL OR resource.observed_state <> 'present' OR
                     resource.provider_resource_id <> binding.observed_resource_id OR
                     resource.migration_operation_id <> binding.operation_id OR
                     resource.migration_state <> 'ready'
                   )
              )`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_tenant_shards SET status = 'active', updated_at = ?
            WHERE shard_id IN (
              SELECT subject_id FROM control_operation_targets
               WHERE operation_id = ? AND target_kind = 'service_binding_reconciliation'
            ) AND status = 'ready'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND status = 'succeeded'
              )`
        )
        .bind(now, operationId, operationId),
      this.db
        .prepare(
          `UPDATE control_lookup_shards SET status = 'active', updated_at = ?
            WHERE lookup_shard_id IN (
              SELECT subject_id FROM control_operation_targets
               WHERE operation_id = ? AND target_kind = 'service_binding_reconciliation'
            ) AND status = 'ready'
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND status = 'succeeded'
              )`
        )
        .bind(now, operationId, operationId),
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET capacity_initialized = 1,
                  target_account_count = ?,
                  allocated_account_count = (
                    SELECT COUNT(*) FROM control_tenant_allocations allocation
                     WHERE allocation.environment_id = control_tenant_shards.environment_id
                       AND allocation.shard_id = control_tenant_shards.shard_id
                       AND allocation.reservation_state IN ('reserved', 'committed')
                  ),
                  health_status = 'healthy',
                  allocation_status = 'open',
                  capacity_checked_at = ?,
                  updated_at = ?
            WHERE status = 'active'
              AND capacity_initialized = 0
              AND desired_resource_id IN (
                SELECT resource_id FROM control_resources
                 WHERE environment_id = control_tenant_shards.environment_id
                   AND resource_class = 'managed'
                   AND origin_operation_id = ?
                   AND provisioning_state = 'ready'
              )
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND status = 'succeeded'
              )`
        )
        .bind(targetAccountCount, now, now, operationId, operationId),
      this.db
        .prepare(
          `INSERT INTO control_tenant_shard_assignments (
             environment_id, record_kind, tenant_id, data_role, residency_partition,
             shard_id, assignment_generation, state, residency_policy_id,
             source_operation_id, is_write_primary, created_at, activated_at, updated_at
           )
           SELECT shard.environment_id, 'shard_assignment', placement.tenant_id, shard.data_role,
                  shard.residency_partition, shard.shard_id,
                  COALESCE((
                    SELECT MAX(existing.assignment_generation) + 1
                      FROM control_tenant_shard_assignments existing
                     WHERE existing.environment_id = shard.environment_id
                       AND existing.record_kind = 'shard_assignment'
                       AND existing.tenant_id = placement.tenant_id
                       AND existing.data_role = shard.data_role
                       AND existing.residency_partition = shard.residency_partition
                  ), 1),
                  'active', shard.residency_policy_id, ?,
                  CASE WHEN NOT EXISTS (
                    SELECT 1 FROM control_tenant_shard_assignments primary_existing
                     WHERE primary_existing.environment_id = shard.environment_id
                       AND primary_existing.record_kind = 'shard_assignment'
                       AND primary_existing.tenant_id = placement.tenant_id
                       AND primary_existing.data_role = shard.data_role
                       AND primary_existing.residency_partition = shard.residency_partition
                       AND primary_existing.state = 'active'
                       AND primary_existing.is_write_primary = 1
                  ) THEN 1 ELSE 0 END,
                  ?, ?, ?
             FROM control_tenant_shards shard
             JOIN control_resources desired
               ON desired.resource_id = shard.desired_resource_id
              AND desired.environment_id = shard.environment_id
              AND desired.resource_class = 'managed'
             JOIN control_tenant_shard_assignments placement
               ON placement.environment_id = shard.environment_id
              AND placement.record_kind = 'placement_policy'
              AND placement.state = 'active'
              AND (
                (placement.isolation_policy = 'shared_pool'
                 AND shard.isolation_mode = 'shared_pool'
                 AND shard.owner_tenant_id IS NULL) OR
                (placement.isolation_policy = 'tenant_exclusive'
                 AND shard.isolation_mode = 'dedicated_tenant'
                 AND shard.owner_tenant_id = placement.tenant_id)
              )
            WHERE shard.status = 'active'
              AND shard.data_role IN ('tenant_core/users', 'tenant_pii')
              AND desired.origin_operation_id = ?
              AND desired.provisioning_state = 'ready'
              AND shard.capacity_initialized = 1
              AND shard.health_status = 'healthy'
              AND shard.allocation_status = 'open'
              AND (shard.target_account_count - shard.allocated_account_count) * 5 >=
                  shard.target_account_count
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND status = 'succeeded'
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets q
                 WHERE q.environment_id = shard.environment_id
                   AND q.target_kind = 'shard_quarantine'
                   AND q.subject_id = shard.shard_id
                   AND q.status NOT IN ('released', 'cleaned', 'aborted')
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM control_tenant_shard_assignments assigned
                  JOIN control_tenant_shards assigned_shard
                    ON assigned_shard.shard_id = assigned.shard_id
                   AND assigned_shard.environment_id = assigned.environment_id
                 WHERE assigned.environment_id = shard.environment_id
                   AND assigned.record_kind = 'shard_assignment'
                   AND assigned.tenant_id = placement.tenant_id
                   AND assigned.data_role = shard.data_role
                   AND assigned.residency_policy_id = shard.residency_policy_id
                   AND assigned.residency_partition = shard.residency_partition
                   AND assigned.state = 'active'
                   AND assigned_shard.status = 'active'
                   AND (
                     (placement.isolation_policy = 'shared_pool'
                      AND assigned_shard.isolation_mode = 'shared_pool'
                      AND assigned_shard.owner_tenant_id IS NULL) OR
                     (placement.isolation_policy = 'tenant_exclusive'
                      AND assigned_shard.isolation_mode = 'dedicated_tenant'
                      AND assigned_shard.owner_tenant_id = placement.tenant_id)
                   )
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
        .bind(operationId, now, now, now, operationId, operationId),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1) return false;
    const activatedTenantShards = results[1]?.meta.changes ?? 0;
    const activatedLookupShards = results[2]?.meta.changes ?? 0;
    const createdCapacityRows = results[3]?.meta.changes ?? 0;
    if (
      activatedTenantShards + activatedLookupShards < 1 ||
      (activatedTenantShards > 0 && createdCapacityRows < activatedTenantShards) ||
      (activatedLookupShards > 0 && createdCapacityRows !== 0)
    ) {
      throw new Error('control_shard_capacity_activation_incomplete');
    }
    return true;
  }
}
