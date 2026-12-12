import type {
  CloudflareControlApiClient,
  ControlReadReplicationDesiredMode,
  ControlReadReplicationStartRequest,
  ControlReadReplicationStatusView,
} from '@authrim/ar-lib-core/control-plane';
import type { D1PreparedStatement } from '@cloudflare/workers-types';

type ReadReplicationApi = Pick<CloudflareControlApiClient, 'getD1Database' | 'updateD1Database'>;

interface RolloutRow {
  operation_id: string;
  desired_mode: ControlReadReplicationDesiredMode;
  status: NonNullable<ControlReadReplicationStatusView['operationStatus']>;
  created_at: number;
  updated_at: number;
}

interface StoredReplicationPolicy {
  dataRole: 'lookup' | 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residencyPartition: string;
  desiredMode: ControlReadReplicationDesiredMode;
  consistencyPolicyVersion: number;
  operationId?: string | null;
  operationStatus?: string | null;
  updatedAt: number;
}

type StoredReplicationPolicyMap = Record<string, StoredReplicationPolicy>;

interface RolloutPayload {
  desiredMode: ControlReadReplicationDesiredMode;
  eligiblePolicyCount: number;
  appliedPolicyCount: number;
  failedPolicyCount: number;
}

interface RolloutTargetPayload {
  shardKind: 'lookup' | 'tenant';
  desiredResourceId: string;
  residencyPartition: string;
  desiredMode: ControlReadReplicationDesiredMode;
  consistencyPolicyVersion: number;
  observedReplicationState: string;
  retryBudgetExpiresAt: number;
  lockOwner: string | null;
  lockExpiresAt: number | null;
  fencingToken: number;
}

interface StoredRolloutTargetRow {
  operation_id: string;
  target_key: string;
  environment_id: string;
  subject_id: string | null;
  secondary_key: string | null;
  observed_resource_id: string | null;
  status: string;
  attempt_count: number;
  next_attempt_at: number | null;
  last_error_code: string | null;
  payload_json: string;
  created_at: number;
  updated_at: number;
}

interface ClaimedTargetRow {
  operation_id: string;
  target_key: string;
  environment_id: string;
  desired_resource_id: string;
  target_kind: 'lookup' | 'tenant';
  shard_id: string;
  data_role: 'lookup' | 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residency_partition: string;
  desired_mode: ControlReadReplicationDesiredMode;
  attempt_count: number;
  retry_budget_expires_at: number;
  lock_owner: string;
  lock_expires_at: number;
  fencing_token: number;
  claimed_payload_json: string;
}

interface ProviderResourceRow {
  provider_database_id: string;
}

interface DriftTargetRow {
  environment_id: string;
  target_kind: 'lookup' | 'tenant';
  shard_id: string;
  data_role: 'lookup' | 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residency_partition: string;
  desired_mode: ControlReadReplicationDesiredMode;
  provider_database_id: string;
}

interface PolicyObservedSummaryRow {
  eligible_count: number;
  converged_count: number;
  failed_count: number;
}

const ALL_REPLICATION_ROLES: ReadonlyArray<
  'lookup' | 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii'
> = ['lookup', 'tenant_core/default', 'tenant_core/users', 'tenant_pii'];

function policyKey(dataRole: string, residencyPartition: string): string {
  return `${dataRole}:${residencyPartition}`;
}

function parsePoliciesMap(raw: string | null | undefined): StoredReplicationPolicyMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const map: StoredReplicationPolicyMap = {};
      for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          map[key] = entry as StoredReplicationPolicy;
        }
      }
      return map;
    }
  } catch {
    // Fall through to empty map.
  }
  return {};
}

function parseRolloutPayload(raw: string): RolloutPayload {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      desiredMode: parsed.desiredMode === 'enabled' ? 'enabled' : 'disabled',
      eligiblePolicyCount:
        typeof parsed.eligiblePolicyCount === 'number' ? parsed.eligiblePolicyCount : 0,
      appliedPolicyCount:
        typeof parsed.appliedPolicyCount === 'number' ? parsed.appliedPolicyCount : 0,
      failedPolicyCount:
        typeof parsed.failedPolicyCount === 'number' ? parsed.failedPolicyCount : 0,
    };
  } catch {
    return {
      desiredMode: 'disabled',
      eligiblePolicyCount: 0,
      appliedPolicyCount: 0,
      failedPolicyCount: 0,
    };
  }
}

function parseRolloutTargetPayload(raw: string): RolloutTargetPayload | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      (parsed.shardKind !== 'lookup' && parsed.shardKind !== 'tenant') ||
      typeof parsed.desiredResourceId !== 'string' ||
      typeof parsed.residencyPartition !== 'string' ||
      (parsed.desiredMode !== 'enabled' && parsed.desiredMode !== 'disabled')
    ) {
      return null;
    }
    return {
      shardKind: parsed.shardKind,
      desiredResourceId: parsed.desiredResourceId,
      residencyPartition: parsed.residencyPartition,
      desiredMode: parsed.desiredMode,
      consistencyPolicyVersion:
        typeof parsed.consistencyPolicyVersion === 'number' ? parsed.consistencyPolicyVersion : 1,
      observedReplicationState:
        typeof parsed.observedReplicationState === 'string'
          ? parsed.observedReplicationState
          : 'unknown',
      retryBudgetExpiresAt:
        typeof parsed.retryBudgetExpiresAt === 'number' ? parsed.retryBudgetExpiresAt : 0,
      lockOwner: typeof parsed.lockOwner === 'string' ? parsed.lockOwner : null,
      lockExpiresAt: typeof parsed.lockExpiresAt === 'number' ? parsed.lockExpiresAt : null,
      fencingToken: typeof parsed.fencingToken === 'number' ? parsed.fencingToken : 0,
    };
  } catch {
    return null;
  }
}

const RETRY_BUDGET_SECONDS = 2 * 60 * 60;
const TARGET_LEASE_SECONDS = 90;
const MAX_RECONCILE_TARGETS = 10;
const HEALTHY_DRIFT_CHECK_INTERVAL_SECONDS = 8 * 60 * 60;
const FAILED_DRIFT_RETRY_SECONDS = 60;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

function providerMode(mode: ControlReadReplicationDesiredMode): 'auto' | 'disabled' {
  return mode === 'enabled' ? 'auto' : 'disabled';
}

function observedState(mode: ControlReadReplicationDesiredMode): 'enabled' | 'disabled' {
  return mode;
}

function validateStartRequest(input: ControlReadReplicationStartRequest): void {
  if (
    !input ||
    (input.desiredMode !== 'enabled' && input.desiredMode !== 'disabled') ||
    typeof input.idempotencyKey !== 'string' ||
    !SAFE_ID.test(input.idempotencyKey) ||
    typeof input.requestedById !== 'string' ||
    !SAFE_ID.test(input.requestedById)
  ) {
    throw new Error('invalid_read_replication_rollout_request');
  }
}

function retryDelay(attemptCount: number): number {
  return Math.min(15 * 60, 30 * 2 ** Math.min(Math.max(0, attemptCount - 1), 5));
}

function errorCode(error: unknown): string {
  if (error instanceof Error && error.message === 'read_replication_provider_state_missing') {
    return error.message;
  }
  if (error instanceof Error && error.message === 'read_replication_provider_resource_missing') {
    return error.message;
  }
  return 'read_replication_provider_request_failed';
}

export class ReadReplicationService {
  constructor(
    private readonly db: D1Database,
    private readonly api: ReadReplicationApi,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly randomId: () => string = () => crypto.randomUUID()
  ) {}

  async getStatus(environmentId: string): Promise<ControlReadReplicationStatusView> {
    const environment = await this.db
      .prepare(
        `SELECT environment_id, read_replication_policies_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(environmentId)
      .first<{ environment_id: string; read_replication_policies_json: string }>();
    if (!environment) throw new Error('read_replication_environment_not_found');

    const [latestTarget, partitionRows, tenantShards, lookupShards] = await Promise.all([
      this.db
        .prepare(
          `SELECT operation_id, status, payload_json, created_at, updated_at
             FROM control_operation_targets
            WHERE environment_id = ?
              AND target_kind = 'read_replication_rollout'
              AND target_key = 'rollout'
            ORDER BY created_at DESC, operation_id DESC
            LIMIT 1`
        )
        .bind(environmentId)
        .first<{
          operation_id: string;
          status: NonNullable<ControlReadReplicationStatusView['operationStatus']>;
          payload_json: string;
          created_at: number;
          updated_at: number;
        }>(),
      this.db
        .prepare(
          `SELECT residency_partition
             FROM control_residency_partitions
            WHERE environment_id = ? AND status = 'active'`
        )
        .bind(environmentId)
        .all<{ residency_partition: string }>(),
      this.db
        .prepare(
          `SELECT data_role, residency_partition, observed_replication_state, updated_at
             FROM control_tenant_shards
            WHERE environment_id = ?
              AND status IN ('requested', 'provisioning', 'ready', 'active')`
        )
        .bind(environmentId)
        .all<{
          data_role: string;
          residency_partition: string;
          observed_replication_state: string;
          updated_at: number;
        }>(),
      this.db
        .prepare(
          `SELECT residency_partition, observed_replication_state, updated_at
             FROM control_lookup_shards
            WHERE environment_id = ?
              AND status IN ('requested', 'provisioning', 'ready', 'active', 'draining')`
        )
        .bind(environmentId)
        .all<{
          residency_partition: string;
          observed_replication_state: string;
          updated_at: number;
        }>(),
    ]);

    const latest: RolloutRow | null = latestTarget
      ? {
          operation_id: latestTarget.operation_id,
          desired_mode: parseRolloutPayload(latestTarget.payload_json).desiredMode,
          status: latestTarget.status,
          created_at: latestTarget.created_at,
          updated_at: latestTarget.updated_at,
        }
      : null;

    const activePartitions = new Set(
      partitionRows.results.map((partition) => partition.residency_partition)
    );
    const policiesMap = parsePoliciesMap(environment.read_replication_policies_json);
    let policyCount = 0;
    let enabledCount = 0;
    let disabledCount = 0;
    let convergedPolicyCount = 0;
    let failedPolicyCount = 0;
    let policyUpdatedAt = 0;
    for (const entry of Object.values(policiesMap)) {
      if (!activePartitions.has(entry.residencyPartition)) continue;
      policyCount += 1;
      if (entry.desiredMode === 'enabled') enabledCount += 1;
      else disabledCount += 1;
      if (entry.operationStatus === 'succeeded') convergedPolicyCount += 1;
      if (entry.operationStatus === 'failed' || entry.operationStatus === 'blocked') {
        failedPolicyCount += 1;
      }
      if (typeof entry.updatedAt === 'number' && entry.updatedAt > policyUpdatedAt) {
        policyUpdatedAt = entry.updatedAt;
      }
    }

    let targetCount = 0;
    let convergedTargetCount = 0;
    let pendingTargetCount = 0;
    let failedTargetCount = 0;
    let resourceUpdatedAt = 0;
    const accumulateShard = (
      dataRole: string,
      residencyPartition: string,
      observedReplicationState: string,
      updatedAt: number
    ) => {
      if (!activePartitions.has(residencyPartition)) return;
      const entry = policiesMap[policyKey(dataRole, residencyPartition)];
      if (!entry) return;
      targetCount += 1;
      if (updatedAt > resourceUpdatedAt) resourceUpdatedAt = updatedAt;
      if (
        (entry.desiredMode === 'enabled' && observedReplicationState === 'enabled') ||
        (entry.desiredMode === 'disabled' && observedReplicationState === 'disabled')
      ) {
        convergedTargetCount += 1;
      } else if (
        observedReplicationState === 'unknown' ||
        observedReplicationState === 'applying' ||
        observedReplicationState === 'enabling' ||
        (entry.desiredMode === 'enabled' && observedReplicationState === 'disabled') ||
        (entry.desiredMode === 'disabled' && observedReplicationState === 'enabled')
      ) {
        pendingTargetCount += 1;
      } else if (observedReplicationState === 'failed') {
        failedTargetCount += 1;
      }
    };

    for (const shard of tenantShards.results) {
      accumulateShard(
        shard.data_role,
        shard.residency_partition,
        shard.observed_replication_state,
        shard.updated_at
      );
    }
    for (const shard of lookupShards.results) {
      accumulateShard(
        'lookup',
        shard.residency_partition,
        shard.observed_replication_state,
        shard.updated_at
      );
    }

    const mixedPolicies = enabledCount > 0 && disabledCount > 0;
    const desiredMode: ControlReadReplicationDesiredMode =
      policyCount > 0 && enabledCount === policyCount
        ? 'enabled'
        : (latest?.desired_mode ?? 'disabled');
    const operationActive =
      latest?.status === 'queued' ||
      latest?.status === 'applying' ||
      latest?.status === 'verifying';
    const attentionRequired =
      mixedPolicies ||
      failedPolicyCount > 0 ||
      failedTargetCount > 0 ||
      latest?.status === 'attention_required' ||
      latest?.status === 'blocked';
    const updating = operationActive || pendingTargetCount > 0;
    const aggregateStatus = attentionRequired
      ? 'attention_required'
      : updating
        ? 'updating'
        : desiredMode === 'enabled'
          ? 'on'
          : 'off';

    return {
      environmentId,
      desiredMode,
      aggregateStatus,
      operationId: latest?.operation_id ?? null,
      operationStatus: latest?.status ?? null,
      eligiblePolicyCount: policyCount,
      convergedPolicyCount: mixedPolicies ? 0 : convergedPolicyCount,
      failedPolicyCount,
      targetCount,
      convergedTargetCount,
      pendingTargetCount,
      failedTargetCount,
      updatedAt: Math.max(latest?.updated_at ?? 0, policyUpdatedAt, resourceUpdatedAt),
    };
  }

  async start(
    environmentId: string,
    input: ControlReadReplicationStartRequest
  ): Promise<ControlReadReplicationStatusView> {
    validateStartRequest(input);
    const existing = await this.db
      .prepare(
        `SELECT rollout.operation_id, rollout.status, rollout.payload_json,
                rollout.created_at, rollout.updated_at
           FROM control_operations operation
           JOIN control_operation_targets rollout
             ON rollout.operation_id = operation.operation_id
            AND rollout.target_kind = 'read_replication_rollout'
            AND rollout.target_key = 'rollout'
          WHERE operation.environment_id = ? AND operation.idempotency_key = ?`
      )
      .bind(environmentId, input.idempotencyKey)
      .first<{
        operation_id: string;
        status: NonNullable<ControlReadReplicationStatusView['operationStatus']>;
        payload_json: string;
        created_at: number;
        updated_at: number;
      }>();
    if (existing) {
      const existingPayload = parseRolloutPayload(existing.payload_json);
      if (existingPayload.desiredMode !== input.desiredMode) {
        throw new Error('read_replication_rollout_idempotency_conflict');
      }
      return this.getStatus(environmentId);
    }

    const environment = await this.db
      .prepare(
        `SELECT lifecycle_state, read_replication_policies_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(environmentId)
      .first<{ lifecycle_state: string; read_replication_policies_json: string }>();
    if (!environment || environment.lifecycle_state !== 'active') {
      throw new Error('read_replication_environment_not_active');
    }
    const activePartitions = await this.db
      .prepare(
        `SELECT residency_partition
           FROM control_residency_partitions
          WHERE environment_id = ? AND status = 'active'
          ORDER BY residency_partition`
      )
      .bind(environmentId)
      .all<{ residency_partition: string }>();
    if (activePartitions.results.length === 0) {
      throw new Error('read_replication_no_eligible_policies');
    }
    const active = await this.db
      .prepare(
        `SELECT operation_id
           FROM control_operation_targets
          WHERE environment_id = ?
            AND target_kind = 'read_replication_rollout'
            AND target_key = 'rollout'
            AND status IN ('queued', 'applying', 'verifying')
          LIMIT 1`
      )
      .bind(environmentId)
      .first<{ operation_id: string }>();
    if (active) throw new Error('read_replication_rollout_in_progress');

    const now = this.now();
    const operationId = `read-replication:${this.randomId()}`;
    const desiredProviderMode = providerMode(input.desiredMode);
    const desiredObservedState = observedState(input.desiredMode);
    const retryBudgetExpiresAt = now + RETRY_BUDGET_SECONDS;

    const nextPoliciesMap: StoredReplicationPolicyMap = {
      ...parsePoliciesMap(environment.read_replication_policies_json),
    };
    for (const partition of activePartitions.results) {
      for (const role of ALL_REPLICATION_ROLES) {
        nextPoliciesMap[policyKey(role, partition.residency_partition)] = {
          dataRole: role,
          residencyPartition: partition.residency_partition,
          desiredMode: input.desiredMode,
          consistencyPolicyVersion: 1,
          operationId,
          operationStatus: 'applying',
          updatedAt: now,
        };
      }
    }

    const targetStatements = await this.buildTargetInsertStatements(
      operationId,
      environmentId,
      input.desiredMode,
      retryBudgetExpiresAt,
      now
    );
    const rolloutPayload: RolloutPayload = {
      desiredMode: input.desiredMode,
      eligiblePolicyCount: activePartitions.results.length * ALL_REPLICATION_ROLES.length,
      appliedPolicyCount: 0,
      failedPolicyCount: 0,
    };

    try {
      const results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_environments
                SET read_replication_policies_json = ?, updated_at = ?
              WHERE environment_id = ?
                AND read_replication_policies_json = ?
                AND NOT EXISTS (
                  SELECT 1 FROM control_operation_targets active_rollout
                   WHERE active_rollout.environment_id = ?
                     AND active_rollout.target_kind = 'read_replication_rollout'
                     AND active_rollout.target_key = 'rollout'
                     AND active_rollout.status IN ('queued', 'applying', 'verifying')
                )`
          )
          .bind(
            JSON.stringify(nextPoliciesMap),
            now,
            environmentId,
            environment.read_replication_policies_json,
            environmentId
          ),
        this.db
          .prepare(
            `INSERT INTO control_operations (
               operation_id, environment_id, operation_kind, idempotency_key, status,
               requested_by_type, requested_by_id, attempt_count, started_at, created_at, updated_at
             ) VALUES (?, ?, 'read_replication_rollout', ?, 'running',
               'admin', ?, 1, ?, ?, ?)`
          )
          .bind(
            operationId,
            environmentId,
            input.idempotencyKey,
            input.requestedById,
            now,
            now,
            now
          ),
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, status,
               payload_json, created_at, updated_at
             ) VALUES (?, 'read_replication_rollout', 'rollout', ?, 'applying', ?, ?, ?)`
          )
          .bind(operationId, environmentId, JSON.stringify(rolloutPayload), now, now),
        this.db
          .prepare(
            `UPDATE control_tenant_shards
                SET read_replication_mode = ?,
                    observed_replication_state = CASE
                      WHEN observed_replication_state = ? THEN observed_replication_state
                      ELSE 'applying'
                    END,
                    consistency_policy_version = 1,
                    updated_at = ?
              WHERE environment_id = ?
                AND status IN ('requested', 'provisioning', 'ready', 'active')
                AND EXISTS (
                  SELECT 1 FROM control_residency_partitions partition
                   WHERE partition.environment_id = control_tenant_shards.environment_id
                     AND partition.residency_partition = control_tenant_shards.residency_partition
                     AND partition.status = 'active'
                )`
          )
          .bind(desiredProviderMode, desiredObservedState, now, environmentId),
        this.db
          .prepare(
            `UPDATE control_lookup_shards
                SET read_replication_mode = ?,
                    observed_replication_state = CASE
                      WHEN observed_replication_state = ? THEN observed_replication_state
                      ELSE 'applying'
                    END,
                    consistency_policy_version = 1,
                    updated_at = ?
              WHERE environment_id = ?
                AND status IN ('requested', 'provisioning', 'ready', 'active', 'draining')
                AND EXISTS (
                  SELECT 1 FROM control_residency_partitions partition
                   WHERE partition.environment_id = control_lookup_shards.environment_id
                     AND partition.residency_partition = control_lookup_shards.residency_partition
                     AND partition.status = 'active'
                )`
          )
          .bind(desiredProviderMode, desiredObservedState, now, environmentId),
        ...targetStatements,
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, progress_current, progress_total,
               started_at, created_at, updated_at
             ) VALUES (?, 'step', 'apply-and-verify', ?, 10, 'running', 1, 0,
               (SELECT COUNT(*) FROM control_operation_targets
                 WHERE operation_id = ? AND target_kind = 'read_replication_target'),
               ?, ?, ?)`
          )
          .bind(operationId, environmentId, operationId, now, now, now),
      ]);
      if ((results[0]?.meta?.changes ?? 0) !== 1) {
        throw new Error('read_replication_rollout_in_progress');
      }
    } catch (error) {
      const raced = await this.db
        .prepare(
          `SELECT operation_id
             FROM control_operation_targets
            WHERE environment_id = ?
              AND target_kind = 'read_replication_rollout'
              AND target_key = 'rollout'
              AND status IN ('queued', 'applying', 'verifying')
            LIMIT 1`
        )
        .bind(environmentId)
        .first<{ operation_id: string }>();
      if (raced) throw new Error('read_replication_rollout_in_progress');
      throw error;
    }

    await this.refreshRollout(operationId, environmentId);
    return this.getStatus(environmentId);
  }

  async reconcile(limit = MAX_RECONCILE_TARGETS, operationId?: string): Promise<number> {
    const boundedLimit = Math.min(Math.max(1, Math.floor(limit)), MAX_RECONCILE_TARGETS);
    if (operationId) await this.addMissingTargets(operationId);
    let processed = 0;
    const touched = new Map<string, string>();
    while (processed < boundedLimit) {
      const target = await this.claimNext(operationId);
      if (!target) break;
      touched.set(target.operation_id, target.environment_id);
      await this.applyTarget(target);
      processed += 1;
    }
    for (const [touchedOperationId, environmentId] of touched) {
      await this.addMissingTargets(touchedOperationId);
      await this.refreshRollout(touchedOperationId, environmentId);
    }
    if (operationId && !touched.has(operationId)) {
      const rollout = await this.db
        .prepare(
          `SELECT environment_id
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'read_replication_rollout'
              AND target_key = 'rollout'`
        )
        .bind(operationId)
        .first<{ environment_id: string }>();
      if (rollout) await this.refreshRollout(operationId, rollout.environment_id);
    }
    return processed;
  }

  async reconcileDrift(limit = 2): Promise<number> {
    const boundedLimit = Math.min(Math.max(1, Math.floor(limit)), 2);
    let processed = 0;
    while (processed < boundedLimit) {
      const target = await this.nextDriftTarget();
      if (!target) break;
      await this.reconcileDriftTarget(target);
      processed += 1;
    }
    return processed;
  }

  private async nextDriftTarget(): Promise<DriftTargetRow | null> {
    const now = this.now();
    const environments = await this.db
      .prepare(
        `SELECT env.environment_id, env.read_replication_policies_json
           FROM control_environments env
          WHERE NOT EXISTS (
            SELECT 1 FROM control_operation_targets rollout
             WHERE rollout.environment_id = env.environment_id
               AND rollout.target_kind = 'read_replication_rollout'
               AND rollout.target_key = 'rollout'
               AND rollout.status IN ('queued', 'applying', 'verifying')
          )
          ORDER BY env.environment_id`
      )
      .bind()
      .all<{ environment_id: string; read_replication_policies_json: string }>();

    interface DriftCandidate extends DriftTargetRow {
      observed_replication_state: string;
      replication_checked_at: number | null;
    }
    const candidates: DriftCandidate[] = [];

    for (const env of environments.results) {
      const policiesMap = parsePoliciesMap(env.read_replication_policies_json);
      if (Object.keys(policiesMap).length === 0) continue;

      const [tenantRows, lookupRows] = await Promise.all([
        this.db
          .prepare(
            `SELECT shard.shard_id, shard.data_role, shard.residency_partition,
                    res.provider_resource_id, shard.observed_replication_state,
                    shard.replication_checked_at
               FROM control_tenant_shards shard
               JOIN control_residency_partitions partition
                 ON partition.environment_id = shard.environment_id
                AND partition.residency_partition = shard.residency_partition
                AND partition.status = 'active'
               JOIN control_resources res
                 ON res.resource_id = shard.desired_resource_id
                AND res.environment_id = shard.environment_id
                AND res.resource_class = 'managed'
              WHERE shard.environment_id = ?
                AND shard.status IN ('ready', 'active')
                AND res.desired_state = 'present'
                AND res.observed_state = 'present'
                AND res.provider_resource_id IS NOT NULL`
          )
          .bind(env.environment_id)
          .all<{
            shard_id: string;
            data_role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
            residency_partition: string;
            provider_resource_id: string;
            observed_replication_state: string;
            replication_checked_at: number | null;
          }>(),
        this.db
          .prepare(
            `SELECT shard.lookup_shard_id, shard.residency_partition,
                    res.provider_resource_id, shard.observed_replication_state,
                    shard.replication_checked_at
               FROM control_lookup_shards shard
               JOIN control_residency_partitions partition
                 ON partition.environment_id = shard.environment_id
                AND partition.residency_partition = shard.residency_partition
                AND partition.status = 'active'
               JOIN control_resources res
                 ON res.resource_id = shard.desired_resource_id
                AND res.environment_id = shard.environment_id
                AND res.resource_class = 'managed'
              WHERE shard.environment_id = ?
                AND shard.status IN ('ready', 'active', 'draining')
                AND res.desired_state = 'present'
                AND res.observed_state = 'present'
                AND res.provider_resource_id IS NOT NULL`
          )
          .bind(env.environment_id)
          .all<{
            lookup_shard_id: string;
            residency_partition: string;
            provider_resource_id: string;
            observed_replication_state: string;
            replication_checked_at: number | null;
          }>(),
      ]);

      const due = (observedStateValue: string, checkedAt: number | null): boolean =>
        checkedAt === null ||
        (observedStateValue === 'failed' && checkedAt <= now - FAILED_DRIFT_RETRY_SECONDS) ||
        checkedAt <= now - HEALTHY_DRIFT_CHECK_INTERVAL_SECONDS;

      for (const shard of tenantRows.results) {
        const policy = policiesMap[policyKey(shard.data_role, shard.residency_partition)];
        if (!policy || !due(shard.observed_replication_state, shard.replication_checked_at)) {
          continue;
        }
        candidates.push({
          environment_id: env.environment_id,
          target_kind: 'tenant',
          shard_id: shard.shard_id,
          data_role: shard.data_role,
          residency_partition: shard.residency_partition,
          desired_mode: policy.desiredMode,
          provider_database_id: shard.provider_resource_id,
          observed_replication_state: shard.observed_replication_state,
          replication_checked_at: shard.replication_checked_at,
        });
      }

      for (const shard of lookupRows.results) {
        const policy = policiesMap[policyKey('lookup', shard.residency_partition)];
        if (!policy || !due(shard.observed_replication_state, shard.replication_checked_at)) {
          continue;
        }
        candidates.push({
          environment_id: env.environment_id,
          target_kind: 'lookup',
          shard_id: shard.lookup_shard_id,
          data_role: 'lookup',
          residency_partition: shard.residency_partition,
          desired_mode: policy.desiredMode,
          provider_database_id: shard.provider_resource_id,
          observed_replication_state: shard.observed_replication_state,
          replication_checked_at: shard.replication_checked_at,
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((left, right) => {
      const leftFailed = left.observed_replication_state === 'failed' ? 0 : 1;
      const rightFailed = right.observed_replication_state === 'failed' ? 0 : 1;
      if (leftFailed !== rightFailed) return leftFailed - rightFailed;
      const leftChecked = left.replication_checked_at ?? 0;
      const rightChecked = right.replication_checked_at ?? 0;
      if (leftChecked !== rightChecked) return leftChecked - rightChecked;
      return (
        left.environment_id.localeCompare(right.environment_id) ||
        left.target_kind.localeCompare(right.target_kind) ||
        left.shard_id.localeCompare(right.shard_id)
      );
    });
    return candidates[0] ?? null;
  }

  private async reconcileDriftTarget(target: DriftTargetRow): Promise<void> {
    const desiredProviderMode = providerMode(target.desired_mode);
    let drifted = false;
    try {
      const current = await this.api.getD1Database(target.provider_database_id);
      if (current.read_replication?.mode !== desiredProviderMode) {
        drifted = true;
        await this.api.updateD1Database(target.provider_database_id, {
          read_replication: { mode: desiredProviderMode },
        });
      }
      const reflected = drifted
        ? await this.api.getD1Database(target.provider_database_id)
        : current;
      if (reflected.read_replication?.mode !== desiredProviderMode) {
        throw new Error('read_replication_provider_state_missing');
      }
      await this.recordDriftResult(target, {
        state: observedState(target.desired_mode),
        errorCode: null,
        auditOutcome: drifted ? 'succeeded' : null,
      });
    } catch (error) {
      await this.recordDriftResult(target, {
        state: 'failed',
        errorCode: errorCode(error),
        auditOutcome: 'failed',
      });
    }
  }

  private async recordDriftResult(
    target: DriftTargetRow,
    input: {
      state: 'disabled' | 'enabled' | 'failed';
      errorCode: string | null;
      auditOutcome: 'succeeded' | 'failed' | null;
    }
  ): Promise<void> {
    const now = this.now();
    const desiredProviderMode = providerMode(target.desired_mode);
    const shardUpdate =
      target.target_kind === 'lookup'
        ? this.db
            .prepare(
              `UPDATE control_lookup_shards
                  SET read_replication_mode = ?, observed_replication_state = ?,
                      replication_checked_at = ?, replication_error_code = ?, updated_at = ?
                WHERE lookup_shard_id = ? AND environment_id = ?`
            )
            .bind(
              desiredProviderMode,
              input.state,
              now,
              input.errorCode,
              now,
              target.shard_id,
              target.environment_id
            )
        : this.db
            .prepare(
              `UPDATE control_tenant_shards
                  SET read_replication_mode = ?, observed_replication_state = ?,
                      replication_checked_at = ?, replication_error_code = ?, updated_at = ?
                WHERE shard_id = ? AND environment_id = ?`
            )
            .bind(
              desiredProviderMode,
              input.state,
              now,
              input.errorCode,
              now,
              target.shard_id,
              target.environment_id
            );
    const statements: D1PreparedStatement[] = [shardUpdate];
    if (input.auditOutcome) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, event_type, actor_type, actor_id,
               resource_kind, resource_id, outcome, redacted_payload_json, created_at
             ) VALUES (?, ?, 'read_replication.drift_reconcile', 'reconciler', 'ar-control',
               'd1', ?, ?, ?, ?)`
          )
          .bind(
            `audit:read-replication:${this.randomId()}`,
            target.environment_id,
            target.shard_id,
            input.auditOutcome,
            JSON.stringify({
              desired_mode: target.desired_mode,
              error_code: input.errorCode,
            }),
            now
          )
      );
    }
    await this.db.batch(statements);
    await this.refreshPolicyObservedStatus(target, now);
  }

  private async refreshPolicyObservedStatus(target: DriftTargetRow, now: number): Promise<void> {
    const desiredState = observedState(target.desired_mode);
    const summary = await (target.target_kind === 'lookup'
      ? this.db
          .prepare(
            `SELECT COUNT(*) AS eligible_count,
                    COALESCE(SUM(CASE WHEN observed_replication_state = ? THEN 1 ELSE 0 END), 0)
                      AS converged_count,
                    COALESCE(SUM(CASE WHEN observed_replication_state = 'failed' THEN 1 ELSE 0 END), 0)
                      AS failed_count
               FROM control_lookup_shards
              WHERE environment_id = ? AND residency_partition = ?
                AND status IN ('ready', 'active', 'draining')`
          )
          .bind(desiredState, target.environment_id, target.residency_partition)
          .first<PolicyObservedSummaryRow>()
      : this.db
          .prepare(
            `SELECT COUNT(*) AS eligible_count,
                    COALESCE(SUM(CASE WHEN observed_replication_state = ? THEN 1 ELSE 0 END), 0)
                      AS converged_count,
                    COALESCE(SUM(CASE WHEN observed_replication_state = 'failed' THEN 1 ELSE 0 END), 0)
                      AS failed_count
               FROM control_tenant_shards
              WHERE environment_id = ? AND data_role = ? AND residency_partition = ?
                AND status IN ('ready', 'active')`
          )
          .bind(desiredState, target.environment_id, target.data_role, target.residency_partition)
          .first<PolicyObservedSummaryRow>());
    const operationStatus =
      Number(summary?.failed_count ?? 0) > 0
        ? 'failed'
        : Number(summary?.eligible_count ?? 0) > 0 &&
            Number(summary?.converged_count ?? 0) === Number(summary?.eligible_count ?? 0)
          ? 'succeeded'
          : 'verifying';
    const env = await this.db
      .prepare(
        `SELECT read_replication_policies_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(target.environment_id)
      .first<{ read_replication_policies_json: string }>();
    if (!env) return;
    const policiesMap = parsePoliciesMap(env.read_replication_policies_json);
    const key = policyKey(target.data_role, target.residency_partition);
    const existing = policiesMap[key];
    if (!existing) return;
    policiesMap[key] = {
      ...existing,
      operationStatus,
      updatedAt: now,
    };
    await this.db
      .prepare(
        `UPDATE control_environments
            SET read_replication_policies_json = ?, updated_at = ?
          WHERE environment_id = ? AND read_replication_policies_json = ?`
      )
      .bind(
        JSON.stringify(policiesMap),
        now,
        target.environment_id,
        env.read_replication_policies_json
      )
      .run();
  }

  private async buildTargetInsertStatements(
    operationId: string,
    environmentId: string,
    desiredMode: ControlReadReplicationDesiredMode,
    retryBudgetExpiresAt: number,
    now: number
  ): Promise<D1PreparedStatement[]> {
    const [tenantRows, lookupRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT shard.shard_id, shard.desired_resource_id, shard.data_role,
                  shard.residency_partition, shard.observed_replication_state
             FROM control_tenant_shards shard
             JOIN control_residency_partitions partition
               ON partition.environment_id = shard.environment_id
              AND partition.residency_partition = shard.residency_partition
              AND partition.status = 'active'
            WHERE shard.environment_id = ?
              AND shard.status IN ('requested', 'provisioning', 'ready', 'active')`
        )
        .bind(environmentId)
        .all<{
          shard_id: string;
          desired_resource_id: string;
          data_role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
          residency_partition: string;
          observed_replication_state: string;
        }>(),
      this.db
        .prepare(
          `SELECT shard.lookup_shard_id, shard.desired_resource_id,
                  shard.residency_partition, shard.observed_replication_state
             FROM control_lookup_shards shard
             JOIN control_residency_partitions partition
               ON partition.environment_id = shard.environment_id
              AND partition.residency_partition = shard.residency_partition
              AND partition.status = 'active'
            WHERE shard.environment_id = ?
              AND shard.status IN ('requested', 'provisioning', 'ready', 'active', 'draining')`
        )
        .bind(environmentId)
        .all<{
          lookup_shard_id: string;
          desired_resource_id: string;
          residency_partition: string;
          observed_replication_state: string;
        }>(),
    ]);

    const statements: D1PreparedStatement[] = [];
    for (const shard of tenantRows.results) {
      const payload: RolloutTargetPayload = {
        shardKind: 'tenant',
        desiredResourceId: shard.desired_resource_id,
        residencyPartition: shard.residency_partition,
        desiredMode,
        consistencyPolicyVersion: 1,
        observedReplicationState: shard.observed_replication_state,
        retryBudgetExpiresAt,
        lockOwner: null,
        lockExpiresAt: null,
        fencingToken: 0,
      };
      statements.push(
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, subject_id,
               secondary_key, status, payload_json, created_at, updated_at
             ) VALUES (?, 'read_replication_target', ?, ?, ?, ?, 'queued', ?, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            operationId,
            `tenant:${shard.shard_id}`,
            environmentId,
            shard.shard_id,
            shard.data_role,
            JSON.stringify(payload),
            now,
            now
          )
      );
    }
    for (const shard of lookupRows.results) {
      const payload: RolloutTargetPayload = {
        shardKind: 'lookup',
        desiredResourceId: shard.desired_resource_id,
        residencyPartition: shard.residency_partition,
        desiredMode,
        consistencyPolicyVersion: 1,
        observedReplicationState: shard.observed_replication_state,
        retryBudgetExpiresAt,
        lockOwner: null,
        lockExpiresAt: null,
        fencingToken: 0,
      };
      statements.push(
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, subject_id,
               secondary_key, status, payload_json, created_at, updated_at
             ) VALUES (?, 'read_replication_target', ?, ?, ?, 'lookup', 'queued', ?, ?, ?)
             ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING`
          )
          .bind(
            operationId,
            `lookup:${shard.lookup_shard_id}`,
            environmentId,
            shard.lookup_shard_id,
            JSON.stringify(payload),
            now,
            now
          )
      );
    }
    return statements;
  }

  private async addMissingTargets(operationId: string): Promise<void> {
    const rollout = await this.db
      .prepare(
        `SELECT environment_id, payload_json, created_at
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'read_replication_rollout'
            AND target_key = 'rollout'
            AND status IN ('queued', 'applying', 'verifying')`
      )
      .bind(operationId)
      .first<{
        environment_id: string;
        payload_json: string;
        created_at: number;
      }>();
    if (!rollout) return;
    const payload = parseRolloutPayload(rollout.payload_json);
    const desiredProviderMode = providerMode(payload.desiredMode);
    const now = this.now();
    const targetStatements = await this.buildTargetInsertStatements(
      operationId,
      rollout.environment_id,
      payload.desiredMode,
      rollout.created_at + RETRY_BUDGET_SECONDS,
      now
    );
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET read_replication_mode = ?, consistency_policy_version = 1, updated_at = ?
            WHERE environment_id = ?
              AND status IN ('requested', 'provisioning', 'ready', 'active')
              AND EXISTS (
                SELECT 1 FROM control_residency_partitions partition
                 WHERE partition.environment_id = control_tenant_shards.environment_id
                   AND partition.residency_partition = control_tenant_shards.residency_partition
                   AND partition.status = 'active'
              )
              AND read_replication_mode <> ?`
        )
        .bind(desiredProviderMode, now, rollout.environment_id, desiredProviderMode),
      this.db
        .prepare(
          `UPDATE control_lookup_shards
              SET read_replication_mode = ?, consistency_policy_version = 1, updated_at = ?
            WHERE environment_id = ?
              AND status IN ('requested', 'provisioning', 'ready', 'active', 'draining')
              AND EXISTS (
                SELECT 1 FROM control_residency_partitions partition
                 WHERE partition.environment_id = control_lookup_shards.environment_id
                   AND partition.residency_partition = control_lookup_shards.residency_partition
                   AND partition.status = 'active'
              )
              AND read_replication_mode <> ?`
        )
        .bind(desiredProviderMode, now, rollout.environment_id, desiredProviderMode),
      ...targetStatements,
    ]);
  }

  private async claimNext(operationId?: string): Promise<ClaimedTargetRow | null> {
    const now = this.now();
    const rows = await this.db
      .prepare(
        `SELECT target.operation_id, target.target_key, target.environment_id,
                target.subject_id, target.secondary_key, target.observed_resource_id,
                target.status, target.attempt_count, target.next_attempt_at,
                target.last_error_code, target.payload_json, target.created_at,
                target.updated_at
           FROM control_operation_targets target
           JOIN control_operation_targets rollout
             ON rollout.operation_id = target.operation_id
            AND rollout.target_kind = 'read_replication_rollout'
            AND rollout.target_key = 'rollout'
          WHERE target.target_kind = 'read_replication_target'
            AND rollout.status IN ('queued', 'applying', 'verifying')
            AND (? IS NULL OR target.operation_id = ?)
            AND target.status IN ('queued', 'waiting_retry', 'applying', 'verifying')`
      )
      .bind(operationId ?? null, operationId ?? null)
      .all<StoredRolloutTargetRow>();

    interface Candidate {
      row: StoredRolloutTargetRow;
      payload: RolloutTargetPayload;
    }
    const candidates: Candidate[] = [];
    for (const row of rows.results) {
      const payload = parseRolloutTargetPayload(row.payload_json);
      if (!payload || !row.subject_id || !row.secondary_key) continue;
      const eligible =
        row.status === 'queued' ||
        (row.status === 'waiting_retry' && (row.next_attempt_at ?? 0) <= now) ||
        ((row.status === 'applying' || row.status === 'verifying') &&
          (payload.lockExpiresAt ?? 0) <= now);
      if (eligible) candidates.push({ row, payload });
    }
    candidates.sort(
      (left, right) =>
        left.row.updated_at - right.row.updated_at ||
        left.row.operation_id.localeCompare(right.row.operation_id) ||
        left.payload.desiredResourceId.localeCompare(right.payload.desiredResourceId)
    );

    for (const candidate of candidates) {
      const lockOwner = `read-replication:${this.randomId()}`;
      const lockExpiresAt = now + TARGET_LEASE_SECONDS;
      const fencingToken = candidate.payload.fencingToken + 1;
      const nextPayload: RolloutTargetPayload = {
        ...candidate.payload,
        lockOwner,
        lockExpiresAt,
        fencingToken,
      };
      const claimedPayloadJson = JSON.stringify(nextPayload);
      const result = await this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'applying', attempt_count = attempt_count + 1,
                  next_attempt_at = NULL, payload_json = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'read_replication_target'
              AND target_key = ?
              AND status = ?
              AND payload_json = ?`
        )
        .bind(
          claimedPayloadJson,
          now,
          candidate.row.operation_id,
          candidate.row.target_key,
          candidate.row.status,
          candidate.row.payload_json
        )
        .run();
      if (Number(result.meta?.changes ?? 0) === 1) {
        return {
          operation_id: candidate.row.operation_id,
          target_key: candidate.row.target_key,
          environment_id: candidate.row.environment_id,
          desired_resource_id: candidate.payload.desiredResourceId,
          target_kind: candidate.payload.shardKind,
          shard_id: candidate.row.subject_id!,
          data_role: candidate.row.secondary_key as ClaimedTargetRow['data_role'],
          residency_partition: candidate.payload.residencyPartition,
          desired_mode: candidate.payload.desiredMode,
          attempt_count: candidate.row.attempt_count + 1,
          retry_budget_expires_at: candidate.payload.retryBudgetExpiresAt,
          lock_owner: lockOwner,
          lock_expires_at: lockExpiresAt,
          fencingToken,
          fencing_token: fencingToken,
          claimed_payload_json: claimedPayloadJson,
        } as ClaimedTargetRow;
      }
    }
    return null;
  }

  private async applyTarget(target: ClaimedTargetRow): Promise<void> {
    try {
      const resource = await this.db
        .prepare(
          `SELECT res.provider_resource_id AS provider_database_id
             FROM control_resources res
            WHERE res.resource_id = ?
              AND res.environment_id = ?
              AND res.resource_class = 'managed'
              AND res.resource_kind IN ('d1', 'relational_db')
              AND res.desired_state = 'present'
              AND res.observed_state = 'present'
              AND res.provider_resource_id IS NOT NULL`
        )
        .bind(target.desired_resource_id, target.environment_id)
        .first<ProviderResourceRow>();
      if (!resource) throw new Error('read_replication_provider_resource_missing');

      const desiredProviderMode = providerMode(target.desired_mode);
      const before = await this.api.getD1Database(resource.provider_database_id);
      if (before.read_replication?.mode !== desiredProviderMode) {
        await this.api.updateD1Database(resource.provider_database_id, {
          read_replication: { mode: desiredProviderMode },
        });
      }
      await this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'verifying', observed_resource_id = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'read_replication_target'
              AND target_key = ?
              AND status = 'applying'
              AND payload_json = ?`
        )
        .bind(
          resource.provider_database_id,
          this.now(),
          target.operation_id,
          target.target_key,
          target.claimed_payload_json
        )
        .run();
      const reflected = await this.api.getD1Database(resource.provider_database_id);
      if (reflected.read_replication?.mode !== desiredProviderMode) {
        throw new Error('read_replication_provider_state_missing');
      }
      await this.completeTarget(target, resource.provider_database_id, desiredProviderMode);
    } catch (error) {
      await this.failTarget(target, errorCode(error));
    }
  }

  private async completeTarget(
    target: ClaimedTargetRow,
    providerDatabaseId: string,
    _reflectedMode: 'auto' | 'disabled'
  ): Promise<void> {
    const now = this.now();
    const currentPayload = parseRolloutTargetPayload(target.claimed_payload_json);
    if (!currentPayload) throw new Error('read_replication_target_lease_lost');
    const desiredProviderMode = providerMode(target.desired_mode);
    const reflectedState = observedState(target.desired_mode);
    const completedPayload: RolloutTargetPayload = {
      ...currentPayload,
      observedReplicationState: reflectedState,
      lockOwner: null,
      lockExpiresAt: null,
    };
    const targetUpdate = this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'succeeded', observed_resource_id = ?, completed_at = ?,
                last_error_code = NULL, payload_json = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'read_replication_target'
            AND target_key = ?
            AND status = 'verifying'
            AND payload_json = ?`
      )
      .bind(
        providerDatabaseId,
        now,
        JSON.stringify(completedPayload),
        now,
        target.operation_id,
        target.target_key,
        target.claimed_payload_json
      );
    const [, result] = await this.db.batch([
      target.target_kind === 'lookup'
        ? this.db
            .prepare(
              `UPDATE control_lookup_shards
                  SET read_replication_mode = ?, observed_replication_state = ?,
                      replication_checked_at = ?, replication_error_code = NULL, updated_at = ?
                WHERE lookup_shard_id = ? AND environment_id = ?
                  AND EXISTS (
                    SELECT 1 FROM control_operation_targets rollout_target
                     WHERE rollout_target.operation_id = ?
                       AND rollout_target.target_kind = 'read_replication_target'
                       AND rollout_target.target_key = ?
                       AND rollout_target.status = 'verifying'
                       AND rollout_target.payload_json = ?
                  )`
            )
            .bind(
              desiredProviderMode,
              reflectedState,
              now,
              now,
              target.shard_id,
              target.environment_id,
              target.operation_id,
              target.target_key,
              target.claimed_payload_json
            )
        : this.db
            .prepare(
              `UPDATE control_tenant_shards
                  SET read_replication_mode = ?, observed_replication_state = ?,
                      replication_checked_at = ?, replication_error_code = NULL, updated_at = ?
                WHERE shard_id = ? AND environment_id = ?
                  AND EXISTS (
                    SELECT 1 FROM control_operation_targets rollout_target
                     WHERE rollout_target.operation_id = ?
                       AND rollout_target.target_kind = 'read_replication_target'
                       AND rollout_target.target_key = ?
                       AND rollout_target.status = 'verifying'
                       AND rollout_target.payload_json = ?
                  )`
            )
            .bind(
              desiredProviderMode,
              reflectedState,
              now,
              now,
              target.shard_id,
              target.environment_id,
              target.operation_id,
              target.target_key,
              target.claimed_payload_json
            ),
      targetUpdate,
    ]);
    if (!result?.success || Number(result.meta?.changes ?? 0) !== 1) {
      throw new Error('read_replication_target_lease_lost');
    }
  }

  private async failTarget(target: ClaimedTargetRow, code: string): Promise<void> {
    const now = this.now();
    const blocked = now >= target.retry_budget_expires_at;
    const nextStatus = blocked ? 'blocked' : 'waiting_retry';
    const nextAttemptAt = blocked ? null : now + retryDelay(target.attempt_count);
    const currentPayload = parseRolloutTargetPayload(target.claimed_payload_json);
    if (!currentPayload) return;
    const nextShardObsState = blocked ? 'failed' : 'applying';
    const failedPayload: RolloutTargetPayload = {
      ...currentPayload,
      observedReplicationState: nextShardObsState,
      lockOwner: null,
      lockExpiresAt: null,
    };
    const targetUpdate = this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = ?, next_attempt_at = ?, last_error_code = ?,
                payload_json = ?, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'read_replication_target'
            AND target_key = ?
            AND status IN ('applying', 'verifying')
            AND payload_json = ?`
      )
      .bind(
        nextStatus,
        nextAttemptAt,
        code,
        JSON.stringify(failedPayload),
        now,
        target.operation_id,
        target.target_key,
        target.claimed_payload_json
      );
    const shardUpdate =
      target.target_kind === 'lookup'
        ? this.db
            .prepare(
              `UPDATE control_lookup_shards
                  SET observed_replication_state = ?, replication_checked_at = ?,
                      replication_error_code = ?, updated_at = ?
                WHERE lookup_shard_id = ? AND environment_id = ?
                  AND EXISTS (
                    SELECT 1 FROM control_operation_targets rollout_target
                     WHERE rollout_target.operation_id = ?
                       AND rollout_target.target_kind = 'read_replication_target'
                       AND rollout_target.target_key = ?
                       AND rollout_target.status IN ('applying', 'verifying')
                       AND rollout_target.payload_json = ?
                  )`
            )
            .bind(
              nextShardObsState,
              now,
              code,
              now,
              target.shard_id,
              target.environment_id,
              target.operation_id,
              target.target_key,
              target.claimed_payload_json
            )
        : this.db
            .prepare(
              `UPDATE control_tenant_shards
                  SET observed_replication_state = ?, replication_checked_at = ?,
                      replication_error_code = ?, updated_at = ?
                WHERE shard_id = ? AND environment_id = ?
                  AND EXISTS (
                    SELECT 1 FROM control_operation_targets rollout_target
                     WHERE rollout_target.operation_id = ?
                       AND rollout_target.target_kind = 'read_replication_target'
                       AND rollout_target.target_key = ?
                       AND rollout_target.status IN ('applying', 'verifying')
                       AND rollout_target.payload_json = ?
                  )`
            )
            .bind(
              nextShardObsState,
              now,
              code,
              now,
              target.shard_id,
              target.environment_id,
              target.operation_id,
              target.target_key,
              target.claimed_payload_json
            );
    await this.db.batch([shardUpdate, targetUpdate]);
  }

  private async refreshRollout(operationId: string, environmentId: string): Promise<void> {
    const now = this.now();
    const [env, rolloutRow, targetRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT read_replication_policies_json
             FROM control_environments
            WHERE environment_id = ?`
        )
        .bind(environmentId)
        .first<{ read_replication_policies_json: string }>(),
      this.db
        .prepare(
          `SELECT payload_json
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'read_replication_rollout'
              AND target_key = 'rollout'`
        )
        .bind(operationId)
        .first<{ payload_json: string }>(),
      this.db
        .prepare(
          `SELECT secondary_key, status, payload_json
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'read_replication_target'`
        )
        .bind(operationId)
        .all<{ secondary_key: string | null; status: string; payload_json: string }>(),
    ]);
    if (!env || !rolloutRow) return;

    const policiesMap = parsePoliciesMap(env.read_replication_policies_json);
    const currentRolloutPayload = parseRolloutPayload(rolloutRow.payload_json);
    const targets = targetRows.results
      .map((row) => {
        const parsed = parseRolloutTargetPayload(row.payload_json);
        return parsed && row.secondary_key
          ? {
              dataRole: row.secondary_key,
              residencyPartition: parsed.residencyPartition,
              status: row.status,
            }
          : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    let policyCount = 0;
    let appliedPolicyCount = 0;
    let failedPolicyCount = 0;
    const nextPoliciesMap: StoredReplicationPolicyMap = { ...policiesMap };
    for (const [key, policy] of Object.entries(policiesMap)) {
      if (policy.operationId !== operationId) continue;
      policyCount += 1;
      const matchingTargets = targets.filter(
        (target) =>
          target.dataRole === policy.dataRole &&
          target.residencyPartition === policy.residencyPartition
      );
      const hasBlocked = matchingTargets.some((target) => target.status === 'blocked');
      const allSucceeded = matchingTargets.every((target) => target.status === 'succeeded');
      let nextOpStatus = 'verifying';
      if (hasBlocked) {
        failedPolicyCount += 1;
        nextOpStatus = 'blocked';
      } else if (allSucceeded) {
        appliedPolicyCount += 1;
        nextOpStatus = 'succeeded';
      }
      nextPoliciesMap[key] = {
        ...policy,
        operationStatus: nextOpStatus,
        updatedAt: now,
      };
    }

    const targetCount = targets.length;
    const completedTargetCount = targets.filter((target) => target.status === 'succeeded').length;
    const blockedTargetCount = targets.filter((target) => target.status === 'blocked').length;
    const pendingTargets = targetCount - completedTargetCount - blockedTargetCount;
    const rolloutStatus =
      blockedTargetCount > 0
        ? 'attention_required'
        : pendingTargets > 0
          ? 'verifying'
          : 'succeeded';
    const operationStatus =
      blockedTargetCount > 0 ? 'blocked' : pendingTargets > 0 ? 'running' : 'succeeded';
    const stepStatus =
      blockedTargetCount > 0 ? 'blocked' : pendingTargets > 0 ? 'running' : 'succeeded';
    const completedAt = pendingTargets === 0 ? now : null;
    const nextRolloutPayload: RolloutPayload = {
      desiredMode: currentRolloutPayload.desiredMode,
      eligiblePolicyCount: policyCount,
      appliedPolicyCount,
      failedPolicyCount,
    };

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = ?, payload_json = ?, last_error_code = ?,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND target_kind = 'read_replication_rollout'
              AND target_key = 'rollout'
              AND status IN ('queued', 'applying', 'verifying', 'attention_required', 'blocked')`
        )
        .bind(
          rolloutStatus,
          JSON.stringify(nextRolloutPayload),
          blockedTargetCount > 0 ? 'read_replication_rollout_target_blocked' : null,
          completedAt,
          now,
          operationId,
          environmentId
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = ?, last_error_code = ?, completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND status IN ('queued', 'running', 'waiting_retry', 'blocked')`
        )
        .bind(
          operationStatus,
          blockedTargetCount > 0 ? 'read_replication_rollout_target_blocked' : null,
          completedAt,
          now,
          operationId,
          environmentId
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = ?, progress_current = ?, progress_total = ?,
                  last_error_code = ?, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply-and-verify'
              AND status IN ('queued', 'running', 'waiting_retry', 'blocked')`
        )
        .bind(
          stepStatus,
          completedTargetCount,
          targetCount,
          blockedTargetCount > 0 ? 'read_replication_rollout_target_blocked' : null,
          completedAt,
          now,
          operationId
        ),
      this.db
        .prepare(
          `UPDATE control_environments
              SET read_replication_policies_json = ?, updated_at = ?
            WHERE environment_id = ? AND read_replication_policies_json = ?`
        )
        .bind(
          JSON.stringify(nextPoliciesMap),
          now,
          environmentId,
          env.read_replication_policies_json
        ),
    ]);
  }
}
