import {
  assertControlPlaneRecordIsSecretFree,
  type ControlAccountDataRole,
  type ControlAccountRouteAllocationAttempt,
  type ControlAccountRouteAllocationRequest,
  type ControlAccountRouteAllocationResult,
  type ControlAccountRouteAllocationTarget,
  type ControlTenantShardAllocationScope,
} from '@authrim/ar-lib-core/control-plane';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;
const EMPTY_FORECAST_DIGEST = '0'.repeat(64);
const RESERVATION_TTL_SECONDS = 900;
const DEFAULT_FORECAST_HORIZON_SECONDS = 900;
const DEFAULT_POLICY_GENERATION = 1;
const ACCOUNT_DATA_ROLES = new Set<ControlAccountDataRole>(['tenant_core/users', 'tenant_pii']);

interface AccountAllocationRow {
  allocation_id: string;
  environment_id: string;
  tenant_id: string;
  account_key: string;
  data_role: ControlAccountDataRole;
  residency_partition: string;
  shard_id: string;
  binding_ref: string;
  route_generation: number | string;
  idempotency_key: string;
  reservation_state: 'reserved' | 'committed' | 'released' | 'expired';
  committed_at: number | string | null;
}

interface AccountAllocationPlan {
  allocationId: string;
  environmentId: string;
  tenantId: string;
  accountIdBlindDigest: string;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  idempotencyKey: string;
  storedIdempotencyKey: string;
}

interface CandidateShardRow {
  shard_id: string;
  generation: number | string;
  isolation_mode: 'shared_pool' | 'dedicated_tenant';
  residency_policy_id: string;
  target_account_count: number | string;
  allocated_account_count: number | string;
  allocation_status: 'open' | 'soft_closed' | 'closed' | 'draining';
}

interface SpareShardRow {
  shard_id: string;
  status: 'ready' | 'active';
  origin_operation_id: string | null;
}

function requiredId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function requiredPartition(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_PARTITION.test(value)) {
    throw new Error('invalid_residency_partition');
  }
  return value;
}

function parseRequest(value: unknown): ControlAccountRouteAllocationRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_account_route_allocation_request');
  }
  const input = value as Record<string, unknown>;
  if (
    typeof input.accountIdBlindDigest !== 'string' ||
    !HEX_DIGEST.test(input.accountIdBlindDigest)
  ) {
    throw new Error('invalid_account_id_blind_digest');
  }
  if (!Array.isArray(input.dataRoles) || input.dataRoles.length < 1 || input.dataRoles.length > 2) {
    throw new Error('invalid_account_route_data_roles');
  }
  const dataRoles = input.dataRoles.map((role) => {
    if (typeof role !== 'string' || !ACCOUNT_DATA_ROLES.has(role as ControlAccountDataRole)) {
      throw new Error('invalid_account_route_data_roles');
    }
    return role as ControlAccountDataRole;
  });
  if (new Set(dataRoles).size !== dataRoles.length) {
    throw new Error('invalid_account_route_data_roles');
  }
  return {
    tenantId: requiredId(input.tenantId, 'invalid_tenant_id'),
    accountIdBlindDigest: input.accountIdBlindDigest,
    residencyPolicyId: requiredId(input.residencyPolicyId, 'invalid_residency_policy_id'),
    residencyPartition: requiredPartition(input.residencyPartition),
    idempotencyKey: requiredId(input.idempotencyKey, 'invalid_idempotency_key'),
    dataRoles: [...dataRoles].sort(),
  };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toTarget(row: AccountAllocationRow): ControlAccountRouteAllocationTarget {
  const routeGeneration =
    typeof row.route_generation === 'number' ? row.route_generation : Number(row.route_generation);
  if (!Number.isSafeInteger(routeGeneration) || routeGeneration < 1) {
    throw new Error('control_account_allocation_invalid');
  }
  return {
    allocationId: row.allocation_id,
    dataRole: row.data_role,
    residencyPartition: row.residency_partition,
    shardId: row.shard_id,
    bindingRef: row.binding_ref,
    routeGeneration,
  };
}

function parsePolicyDefaults(resourcePolicyJson: string | null): {
  policyGeneration: number;
  forecastHorizonSeconds: number;
} {
  if (!resourcePolicyJson) {
    return {
      policyGeneration: DEFAULT_POLICY_GENERATION,
      forecastHorizonSeconds: DEFAULT_FORECAST_HORIZON_SECONDS,
    };
  }
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(resourcePolicyJson) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }
  const generationRaw =
    parsed.accountScaleOutPolicyGeneration ??
    parsed.account_scale_out_policy_generation ??
    DEFAULT_POLICY_GENERATION;
  const horizonRaw =
    parsed.accountForecastHorizonSeconds ??
    parsed.account_forecast_horizon_seconds ??
    DEFAULT_FORECAST_HORIZON_SECONDS;
  const policyGeneration =
    Number.isSafeInteger(Number(generationRaw)) && Number(generationRaw) >= 1
      ? Number(generationRaw)
      : DEFAULT_POLICY_GENERATION;
  const forecastHorizonSeconds =
    Number.isSafeInteger(Number(horizonRaw)) && Number(horizonRaw) >= 60
      ? Number(horizonRaw)
      : DEFAULT_FORECAST_HORIZON_SECONDS;
  return { policyGeneration, forecastHorizonSeconds };
}

function buildUpdatedForecastPayload(input: {
  existingPayloadJson: string | null;
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantKey: string;
  ownerTenantId: string | null;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  forecastHorizonSeconds: number;
  now: number;
}): string {
  if (input.existingPayloadJson) {
    try {
      const parsed = JSON.parse(input.existingPayloadJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const currentCountRaw =
          record.successfulAllocationCount ?? record.successful_allocation_count ?? 0;
        const currentCount = Number.isSafeInteger(Number(currentCountRaw))
          ? Number(currentCountRaw)
          : 0;
        return JSON.stringify({
          ...record,
          allocationScope: input.allocationScope,
          ownerTenantKey: input.ownerTenantKey,
          ownerTenantId: input.ownerTenantId,
          dataRole: input.dataRole,
          residencyPolicyId: input.residencyPolicyId,
          residencyPartition: input.residencyPartition,
          successfulAllocationCount: currentCount + 1,
        });
      }
    } catch {
      // Fall through to fresh payload initialization when corrupt.
    }
  }
  return JSON.stringify({
    allocationScope: input.allocationScope,
    ownerTenantKey: input.ownerTenantKey,
    ownerTenantId: input.ownerTenantId,
    dataRole: input.dataRole,
    residencyPolicyId: input.residencyPolicyId,
    residencyPartition: input.residencyPartition,
    successfulAllocationCount: 1,
    observedAt: input.now,
    observedSuccessfulAllocationCount: 1,
    sampleIntervalSeconds: 0,
    sampleRateMicroaccountsPerSecond: 0,
    ewmaRateMicroaccountsPerSecond: 0,
    forecastHorizonSeconds: input.forecastHorizonSeconds,
    forecastNewAccountCount: 0,
    observedAllocatedAccountCount: 0,
    projectedAccountCount: 0,
    usableCapacityAccountCount: 0,
    capacityUnitCount: 0,
    decisionGeneration: 0,
    snapshotDigest: EMPTY_FORECAST_DIGEST,
    capacityRequestIdempotencyKey: null,
    lastErrorCode: null,
  });
}

function matchesIdempotencyKey(storedKey: string, plan: AccountAllocationPlan): boolean {
  return storedKey === plan.storedIdempotencyKey || storedKey === plan.idempotencyKey;
}

export class D1AccountAllocationRepository {
  constructor(private readonly db: D1Database) {}

  private getByAccount(plan: AccountAllocationPlan): Promise<AccountAllocationRow | null> {
    return this.db
      .prepare(
        `SELECT a.allocation_id, a.environment_id, a.tenant_id,
                a.account_key, a.data_role, a.residency_partition,
                a.shard_id, s.binding_ref, a.route_generation, a.idempotency_key,
                a.reservation_state, a.committed_at
           FROM control_tenant_allocations a
           JOIN control_tenant_shards s
             ON s.shard_id = a.shard_id AND s.environment_id = a.environment_id
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = a.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = a.tenant_id
           JOIN control_tenant_shard_assignments assignment
             ON assignment.environment_id = a.environment_id
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = a.tenant_id
            AND assignment.data_role = a.data_role
            AND assignment.residency_partition = a.residency_partition
            AND assignment.shard_id = a.shard_id
            AND assignment.state = 'active'
          WHERE a.environment_id = ? AND a.allocation_kind = 'account_route'
            AND a.tenant_id = ? AND a.data_role = ?
            AND a.residency_partition = ? AND a.account_key = ?
            AND a.reservation_state IN ('reserved', 'committed')
            AND policy.state IN ('provisioning', 'active', 'migrating')
            AND s.data_role = a.data_role AND s.residency_partition = a.residency_partition
            AND s.generation = a.route_generation
            AND (
              (policy.isolation_policy = 'shared_pool'
               AND s.isolation_mode = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
              (policy.isolation_policy = 'tenant_exclusive'
               AND s.isolation_mode = 'dedicated_tenant'
               AND s.owner_tenant_id = a.tenant_id)
            )`
      )
      .bind(
        plan.environmentId,
        plan.tenantId,
        plan.dataRole,
        plan.residencyPartition,
        plan.accountIdBlindDigest
      )
      .first<AccountAllocationRow>();
  }

  private getByIdempotency(plan: AccountAllocationPlan): Promise<AccountAllocationRow | null> {
    return this.db
      .prepare(
        `SELECT a.allocation_id, a.environment_id, a.tenant_id,
                a.account_key, a.data_role, a.residency_partition,
                a.shard_id, s.binding_ref, a.route_generation, a.idempotency_key,
                a.reservation_state, a.committed_at
           FROM control_tenant_allocations a
           JOIN control_tenant_shards s
             ON s.shard_id = a.shard_id AND s.environment_id = a.environment_id
          WHERE a.environment_id = ? AND a.allocation_kind = 'account_route'
            AND a.idempotency_key IN (?, ?)`
      )
      .bind(plan.environmentId, plan.storedIdempotencyKey, plan.idempotencyKey)
      .first<AccountAllocationRow>();
  }

  private async checkCrossRoleIdempotencyConflict(plan: AccountAllocationPlan): Promise<void> {
    const row = await this.db
      .prepare(
        `SELECT environment_id, tenant_id, account_key, residency_partition, reservation_state
           FROM control_tenant_allocations
          WHERE environment_id = ? AND allocation_kind = 'account_route'
            AND idempotency_key IN (?, ?, ?)
          LIMIT 1`
      )
      .bind(
        plan.environmentId,
        `tenant_core/users:${plan.idempotencyKey}`,
        `tenant_pii:${plan.idempotencyKey}`,
        plan.idempotencyKey
      )
      .first<{
        environment_id: string;
        tenant_id: string;
        account_key: string | null;
        residency_partition: string;
        reservation_state: string;
      }>();
    if (!row) return;
    if (
      row.environment_id !== plan.environmentId ||
      row.tenant_id !== plan.tenantId ||
      row.account_key !== plan.accountIdBlindDigest ||
      row.residency_partition !== plan.residencyPartition ||
      !['reserved', 'committed'].includes(row.reservation_state)
    ) {
      throw new Error('control_account_allocation_idempotency_conflict');
    }
  }

  private assertMatches(row: AccountAllocationRow, plan: AccountAllocationPlan): void {
    if (
      row.environment_id !== plan.environmentId ||
      row.tenant_id !== plan.tenantId ||
      row.account_key !== plan.accountIdBlindDigest ||
      row.data_role !== plan.dataRole ||
      row.residency_partition !== plan.residencyPartition
    ) {
      throw new Error('control_account_allocation_idempotency_conflict');
    }
  }

  private async assertNoActiveDisasterRecovery(
    environmentId: string,
    tenantId: string
  ): Promise<void> {
    const activeDr = await this.db
      .prepare(
        `SELECT 1 AS blocked
           FROM control_disaster_recovery_operations dr
          WHERE dr.environment_id = ? AND dr.tenant_id = ?
            AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId, tenantId)
      .first<{ blocked: number }>();
    if (activeDr) {
      throw new Error('control_tenant_dr_allocation_blocked');
    }
  }

  private findCandidateShard(plan: AccountAllocationPlan): Promise<CandidateShardRow | null> {
    return this.db
      .prepare(
        `SELECT s.shard_id, s.generation, s.isolation_mode, s.residency_policy_id,
                s.target_account_count, s.allocated_account_count, s.allocation_status
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards s
             ON s.environment_id = assignment.environment_id
            AND s.shard_id = assignment.shard_id
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = assignment.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = assignment.tenant_id
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.data_role = ?
            AND (assignment.residency_policy_id IS NULL OR assignment.residency_policy_id = ?)
            AND assignment.residency_partition = ?
            AND assignment.state = 'active'
            AND s.environment_id = ? AND s.data_role = ?
            AND s.residency_policy_id = ? AND s.residency_partition = ?
            AND policy.state IN ('provisioning', 'active', 'migrating')
            AND (
              (policy.isolation_policy = 'shared_pool'
               AND s.isolation_mode = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
              (policy.isolation_policy = 'tenant_exclusive'
               AND s.isolation_mode = 'dedicated_tenant'
               AND s.owner_tenant_id = assignment.tenant_id)
            )
            AND s.status = 'active'
            AND s.capacity_initialized = 1
            AND s.health_status = 'healthy'
            AND s.allocation_status IN ('open', 'soft_closed')
            AND s.allocated_account_count < s.target_account_count
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets qt
               WHERE qt.environment_id = s.environment_id
                 AND qt.target_kind = 'shard_quarantine'
                 AND qt.subject_id = s.shard_id
                 AND qt.status NOT IN ('released', 'cleaned', 'aborted')
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_disaster_recovery_operations dr
               WHERE dr.environment_id = assignment.environment_id
                 AND dr.tenant_id = assignment.tenant_id
                 AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
            )
          ORDER BY CASE WHEN s.allocation_status = 'open' THEN 0 ELSE 1 END,
                   (1.0 * s.allocated_account_count / s.target_account_count),
                   s.allocated_account_count,
                   s.shard_id
          LIMIT 1`
      )
      .bind(
        plan.environmentId,
        plan.tenantId,
        plan.dataRole,
        plan.residencyPolicyId,
        plan.residencyPartition,
        plan.environmentId,
        plan.dataRole,
        plan.residencyPolicyId,
        plan.residencyPartition
      )
      .first<CandidateShardRow>();
  }

  private async findSpareShardToPromote(
    plan: AccountAllocationPlan,
    currentShard: CandidateShardRow
  ): Promise<SpareShardRow | null> {
    const existingHeadroom = await this.db
      .prepare(
        `SELECT 1 AS available
           FROM control_tenant_shard_assignments assigned
           JOIN control_tenant_shards assigned_shard
             ON assigned_shard.environment_id = assigned.environment_id
            AND assigned_shard.shard_id = assigned.shard_id
          WHERE assigned.environment_id = ?
            AND assigned.record_kind = 'shard_assignment'
            AND assigned.tenant_id = ?
            AND assigned.data_role = ?
            AND (assigned.residency_policy_id IS NULL OR assigned.residency_policy_id = ?)
            AND assigned.residency_partition = ?
            AND assigned.state = 'active'
            AND assigned.shard_id <> ?
            AND assigned_shard.status = 'active'
            AND assigned_shard.capacity_initialized = 1
            AND assigned_shard.health_status = 'healthy'
            AND assigned_shard.allocation_status = 'open'
            AND assigned_shard.allocated_account_count * 10 <
                assigned_shard.target_account_count * 8
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets qt
               WHERE qt.environment_id = assigned_shard.environment_id
                 AND qt.target_kind = 'shard_quarantine'
                 AND qt.subject_id = assigned_shard.shard_id
                 AND qt.status NOT IN ('released', 'cleaned', 'aborted')
            )
          LIMIT 1`
      )
      .bind(
        plan.environmentId,
        plan.tenantId,
        plan.dataRole,
        plan.residencyPolicyId,
        plan.residencyPartition,
        currentShard.shard_id
      )
      .first<{ available: number }>();
    if (existingHeadroom) return null;

    return this.db
      .prepare(
        `SELECT candidate.shard_id, candidate.status, desired.origin_operation_id
           FROM control_tenant_shards candidate
           JOIN control_resources desired
             ON desired.environment_id = candidate.environment_id
            AND desired.resource_id = candidate.desired_resource_id
            AND desired.resource_class = 'managed'
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = candidate.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = ?
            AND policy.state IN ('provisioning', 'active', 'migrating')
          WHERE candidate.environment_id = ?
            AND candidate.data_role = ?
            AND candidate.residency_policy_id = ?
            AND candidate.residency_partition = ?
            AND candidate.shard_id <> ?
            AND candidate.health_status = 'healthy'
            AND desired.desired_state = 'present'
            AND desired.provisioning_state IN ('ready', 'active')
            AND (
              (candidate.status = 'active'
               AND candidate.capacity_initialized = 1
               AND candidate.allocation_status = 'open'
               AND candidate.allocated_account_count < candidate.target_account_count) OR
              candidate.status = 'ready'
            )
            AND (
              (policy.isolation_policy = 'shared_pool'
               AND candidate.isolation_mode = 'shared_pool'
               AND candidate.owner_tenant_id IS NULL) OR
              (policy.isolation_policy = 'tenant_exclusive'
               AND candidate.isolation_mode = 'dedicated_tenant'
               AND candidate.owner_tenant_id = ?)
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_operation_targets qt
               WHERE qt.environment_id = candidate.environment_id
                 AND qt.target_kind = 'shard_quarantine'
                 AND qt.subject_id = candidate.shard_id
                 AND qt.status NOT IN ('released', 'cleaned', 'aborted')
            )
            AND NOT EXISTS (
              SELECT 1
                FROM control_tenant_shard_assignments existing_candidate
               WHERE existing_candidate.environment_id = candidate.environment_id
                 AND existing_candidate.record_kind = 'shard_assignment'
                 AND existing_candidate.tenant_id = ?
                 AND existing_candidate.data_role = candidate.data_role
                 AND existing_candidate.residency_partition = candidate.residency_partition
                 AND existing_candidate.shard_id = candidate.shard_id
            )
          ORDER BY CASE WHEN candidate.status = 'active' THEN 0 ELSE 1 END,
                   CASE
                     WHEN candidate.status = 'active'
                     THEN (1.0 * candidate.allocated_account_count / candidate.target_account_count)
                     ELSE 0
                   END,
                   candidate.created_at,
                   candidate.generation,
                   candidate.shard_id
          LIMIT 1`
      )
      .bind(
        plan.tenantId,
        plan.environmentId,
        plan.dataRole,
        plan.residencyPolicyId,
        plan.residencyPartition,
        currentShard.shard_id,
        plan.tenantId,
        plan.tenantId
      )
      .first<SpareShardRow>();
  }

  async allocate(
    plans: readonly AccountAllocationPlan[],
    now: number
  ): Promise<AccountAllocationRow[]> {
    if (plans.length < 1 || plans.length > 2) {
      throw new Error('invalid_account_route_data_roles');
    }
    await this.assertNoActiveDisasterRecovery(plans[0].environmentId, plans[0].tenantId);
    await this.checkCrossRoleIdempotencyConflict(plans[0]);

    const existingRows = await Promise.all(
      plans.map(async (plan) => {
        const [byAccount, byIdempotency] = await Promise.all([
          this.getByAccount(plan),
          this.getByIdempotency(plan),
        ]);
        if (byIdempotency) {
          this.assertMatches(byIdempotency, plan);
          if (!['reserved', 'committed'].includes(byIdempotency.reservation_state)) {
            throw new Error('control_account_allocation_idempotency_conflict');
          }
        }
        if (byAccount && !matchesIdempotencyKey(byAccount.idempotency_key, plan)) {
          throw new Error('control_account_allocation_idempotency_conflict');
        }
        return byAccount ?? byIdempotency;
      })
    );

    const missingPlans = plans.filter((_plan, index) => !existingRows[index]);
    if (missingPlans.length > 0) {
      const candidateShards = await Promise.all(
        missingPlans.map((plan) => this.findCandidateShard(plan))
      );
      if (candidateShards.some((candidate) => candidate === null)) {
        throw new Error('control_account_allocation_capacity_unavailable');
      }

      const envRow = await this.db
        .prepare(`SELECT resource_policy_json FROM control_environments WHERE environment_id = ?`)
        .bind(plans[0].environmentId)
        .first<{ resource_policy_json: string }>();
      const { policyGeneration, forecastHorizonSeconds } = parsePolicyDefaults(
        envRow?.resource_policy_json ?? null
      );

      const perPlanContext = await Promise.all(
        missingPlans.map(async (plan, index) => {
          const candidate = candidateShards[index] as CandidateShardRow;
          const allocationScope: ControlTenantShardAllocationScope =
            candidate.isolation_mode === 'dedicated_tenant' ? 'tenant_exclusive' : 'shared_pool';
          const ownerTenantKey = allocationScope === 'tenant_exclusive' ? plan.tenantId : '';
          const ownerTenantId = allocationScope === 'tenant_exclusive' ? plan.tenantId : null;
          const projectionKey = `${allocationScope}:${ownerTenantKey}:${plan.dataRole}:${candidate.residency_policy_id}:${plan.residencyPartition}`;
          const existingForecast = await this.db
            .prepare(
              `SELECT payload_json
                 FROM control_governance_projections
                WHERE environment_id = ?
                  AND projection_kind = 'account_scale_out_forecast'
                  AND projection_key = ?`
            )
            .bind(plan.environmentId, projectionKey)
            .first<{ payload_json: string }>();
          const forecastPayloadJson = buildUpdatedForecastPayload({
            existingPayloadJson: existingForecast?.payload_json ?? null,
            allocationScope,
            ownerTenantKey,
            ownerTenantId,
            dataRole: plan.dataRole,
            residencyPolicyId: candidate.residency_policy_id,
            residencyPartition: plan.residencyPartition,
            forecastHorizonSeconds,
            now,
          });
          const nextAllocated = Number(candidate.allocated_account_count) + 1;
          const targetCount = Number(candidate.target_account_count);
          const spare =
            nextAllocated * 10 >= targetCount * 8
              ? await this.findSpareShardToPromote(plan, candidate)
              : null;
          return {
            plan,
            candidate,
            ownerTenantId,
            projectionKey,
            forecastPayloadJson,
            spare,
          };
        })
      );

      const reservedUntil = now + RESERVATION_TTL_SECONDS;
      const candidateParameters: unknown[] = [];
      const candidateQueries = missingPlans.map((plan) => {
        candidateParameters.push(
          plan.allocationId,
          plan.environmentId,
          plan.tenantId,
          plan.accountIdBlindDigest,
          plan.dataRole,
          plan.residencyPartition,
          plan.storedIdempotencyKey,
          reservedUntil,
          now,
          now,
          plan.environmentId,
          plan.tenantId,
          plan.dataRole,
          plan.residencyPolicyId,
          plan.residencyPartition,
          plan.environmentId,
          plan.dataRole,
          plan.residencyPolicyId,
          plan.residencyPartition
        );
        return `SELECT ?, ?, 'account_route', ?, ?, ?, ?, candidate.shard_id,
                       candidate.generation, 'reserved', ?, ?, ?, ?
                  FROM (
               SELECT s.shard_id, s.generation
                 FROM control_tenant_shard_assignments assignment
                 JOIN control_tenant_shards s
                   ON s.environment_id = assignment.environment_id
                  AND s.shard_id = assignment.shard_id
                 JOIN control_tenant_shard_assignments policy
                   ON policy.environment_id = assignment.environment_id
                  AND policy.record_kind = 'placement_policy'
                  AND policy.tenant_id = assignment.tenant_id
                WHERE assignment.environment_id = ?
                  AND assignment.record_kind = 'shard_assignment'
                  AND assignment.tenant_id = ?
                  AND assignment.data_role = ?
                  AND (assignment.residency_policy_id IS NULL OR assignment.residency_policy_id = ?)
                  AND assignment.residency_partition = ?
                  AND assignment.state = 'active'
                  AND s.environment_id = ? AND s.data_role = ?
                  AND s.residency_policy_id = ? AND s.residency_partition = ?
                  AND policy.state IN ('provisioning', 'active', 'migrating')
                  AND (
                    (policy.isolation_policy = 'shared_pool'
                     AND s.isolation_mode = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
                    (policy.isolation_policy = 'tenant_exclusive'
                     AND s.isolation_mode = 'dedicated_tenant'
                     AND s.owner_tenant_id = assignment.tenant_id)
                  )
                  AND s.status = 'active'
                  AND s.capacity_initialized = 1
                  AND s.health_status = 'healthy'
                  AND s.allocation_status IN ('open', 'soft_closed')
                  AND s.allocated_account_count < s.target_account_count
                  AND NOT EXISTS (
                    SELECT 1 FROM control_operation_targets qt
                     WHERE qt.environment_id = s.environment_id
                       AND qt.target_kind = 'shard_quarantine'
                       AND qt.subject_id = s.shard_id
                       AND qt.status NOT IN ('released', 'cleaned', 'aborted')
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM control_disaster_recovery_operations dr
                     WHERE dr.environment_id = assignment.environment_id
                       AND dr.tenant_id = assignment.tenant_id
                       AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
                  )
                ORDER BY CASE WHEN s.allocation_status = 'open' THEN 0 ELSE 1 END,
                         (1.0 * s.allocated_account_count / s.target_account_count),
                         s.allocated_account_count,
                         s.shard_id
                LIMIT 1
             ) candidate`;
      });

      const allocationStatement = this.db
        .prepare(
          `WITH candidates AS (
             ${candidateQueries.join('\nUNION ALL\n')}
           )
           INSERT INTO control_tenant_allocations (
             allocation_id, environment_id, allocation_kind, tenant_id, account_key,
             data_role, residency_partition, shard_id, route_generation, reservation_state,
             idempotency_key, reserved_until, created_at, updated_at
           )
           SELECT * FROM candidates
            WHERE (SELECT COUNT(*) FROM candidates) = ?
           ON CONFLICT (allocation_id) DO UPDATE SET
             shard_id = excluded.shard_id,
             route_generation = excluded.route_generation,
             reservation_state = 'reserved',
             idempotency_key = excluded.idempotency_key,
             reserved_until = excluded.reserved_until,
             committed_at = NULL,
             released_at = NULL,
             updated_at = excluded.updated_at
            WHERE control_tenant_allocations.reservation_state IN ('released', 'expired')`
        )
        .bind(...candidateParameters, missingPlans.length);

      const statements = [
        allocationStatement,
        ...perPlanContext.flatMap(
          ({ plan, candidate, ownerTenantId, projectionKey, forecastPayloadJson, spare }) => {
            const items = [
              this.db
                .prepare(
                  `INSERT INTO control_governance_projections (
                     environment_id, projection_kind, projection_key, tenant_id, account_id,
                     status, generation, source_operation_id, source_updated_at, payload_json,
                     created_at, updated_at
                   )
                   SELECT ?, 'account_scale_out_forecast', ?, ?, NULL,
                          'warming', ?, NULL, ?, ?, ?, ?
                    WHERE EXISTS (
                      SELECT 1 FROM control_tenant_allocations
                       WHERE allocation_id = ? AND idempotency_key = ?
                         AND reservation_state = 'reserved' AND updated_at = ?
                    )
                   ON CONFLICT (environment_id, projection_kind, projection_key) DO UPDATE SET
                     payload_json = excluded.payload_json,
                     updated_at = excluded.updated_at`
                )
                .bind(
                  plan.environmentId,
                  projectionKey,
                  ownerTenantId,
                  policyGeneration,
                  now,
                  forecastPayloadJson,
                  now,
                  now,
                  plan.allocationId,
                  plan.storedIdempotencyKey,
                  now
                ),
              this.db
                .prepare(
                  `UPDATE control_tenant_shards
                      SET allocated_account_count = allocated_account_count + 1,
                          allocation_status = CASE
                            WHEN allocation_status = 'open'
                             AND (allocated_account_count + 1) * 10 >= target_account_count * 8
                            THEN 'soft_closed'
                            ELSE allocation_status
                          END,
                          updated_at = ?
                    WHERE environment_id = ?
                      AND shard_id = (
                        SELECT shard_id FROM control_tenant_allocations
                         WHERE allocation_id = ? AND idempotency_key = ?
                           AND reservation_state = 'reserved' AND updated_at = ?
                      )`
                )
                .bind(now, plan.environmentId, plan.allocationId, plan.storedIdempotencyKey, now),
            ];
            if (spare) {
              if (spare.status === 'ready') {
                items.push(
                  this.db
                    .prepare(
                      `UPDATE control_tenant_shards
                          SET status = 'active',
                              capacity_initialized = 1,
                              allocation_status = 'open',
                              updated_at = ?
                        WHERE environment_id = ? AND shard_id = ? AND status = 'ready'
                          AND EXISTS (
                            SELECT 1 FROM control_tenant_allocations
                             WHERE allocation_id = ? AND idempotency_key = ?
                               AND reservation_state = 'reserved' AND updated_at = ?
                          )`
                    )
                    .bind(
                      now,
                      plan.environmentId,
                      spare.shard_id,
                      plan.allocationId,
                      plan.storedIdempotencyKey,
                      now
                    )
                );
              }
              items.push(
                this.db
                  .prepare(
                    `INSERT INTO control_tenant_shard_assignments (
                       environment_id, record_kind, tenant_id, data_role,
                       residency_partition, shard_id, assignment_generation, state,
                       residency_policy_id, source_operation_id, is_write_primary,
                       activated_at, created_at, updated_at
                     )
                     SELECT ?, 'shard_assignment', ?, ?, ?, ?,
                            COALESCE((
                              SELECT MAX(existing.assignment_generation) + 1
                                FROM control_tenant_shard_assignments existing
                               WHERE existing.environment_id = ?
                                 AND existing.record_kind = 'shard_assignment'
                                 AND existing.tenant_id = ?
                                 AND existing.data_role = ?
                                 AND existing.residency_partition = ?
                            ), 1),
                            'active', ?, ?, 0, ?, ?, ?
                      WHERE EXISTS (
                        SELECT 1 FROM control_tenant_allocations
                         WHERE allocation_id = ? AND idempotency_key = ?
                           AND reservation_state = 'reserved' AND updated_at = ?
                      )
                        AND NOT EXISTS (
                          SELECT 1 FROM control_tenant_shard_assignments dup
                           WHERE dup.environment_id = ?
                             AND dup.record_kind = 'shard_assignment'
                             AND dup.tenant_id = ?
                             AND dup.data_role = ?
                             AND dup.residency_partition = ?
                             AND dup.shard_id = ?
                        )
                     ON CONFLICT (
                       environment_id, record_kind, tenant_id, data_role,
                       residency_partition, shard_id, assignment_generation
                     ) DO NOTHING`
                  )
                  .bind(
                    plan.environmentId,
                    plan.tenantId,
                    plan.dataRole,
                    plan.residencyPartition,
                    spare.shard_id,
                    plan.environmentId,
                    plan.tenantId,
                    plan.dataRole,
                    plan.residencyPartition,
                    candidate.residency_policy_id,
                    spare.origin_operation_id,
                    now,
                    now,
                    now,
                    plan.allocationId,
                    plan.storedIdempotencyKey,
                    now,
                    plan.environmentId,
                    plan.tenantId,
                    plan.dataRole,
                    plan.residencyPartition,
                    spare.shard_id
                  )
              );
            }
            items.push(
              this.db
                .prepare(
                  `INSERT INTO control_audit_events (
                     event_id, environment_id, event_type, actor_type, resource_kind,
                     resource_id, outcome, redacted_payload_json, created_at
                   )
                   SELECT ?, ?, 'control.account_route.allocated', 'ar-management',
                          'tenant_shard_allocation', ?, 'succeeded', ?, ?
                    WHERE EXISTS (
                      SELECT 1 FROM control_tenant_allocations WHERE allocation_id = ?
                    )
                   ON CONFLICT (event_id) DO NOTHING`
                )
                .bind(
                  `audit:${plan.allocationId}:allocated`,
                  plan.environmentId,
                  plan.allocationId,
                  JSON.stringify({
                    data_role: plan.dataRole,
                    residency_partition: plan.residencyPartition,
                  }),
                  now,
                  plan.allocationId
                )
            );
            return items;
          }
        ),
      ];
      await this.db.batch(statements);
    }

    const results = await Promise.all(
      plans.map(async (plan) => {
        const result = (await this.getByAccount(plan)) ?? (await this.getByIdempotency(plan));
        if (!result) throw new Error('control_account_allocation_capacity_unavailable');
        this.assertMatches(result, plan);
        return result;
      })
    );
    return results;
  }

  async commit(
    plans: readonly AccountAllocationPlan[],
    now: number
  ): Promise<AccountAllocationRow[]> {
    if (plans.length < 1 || plans.length > 2) {
      throw new Error('invalid_account_route_data_roles');
    }
    const first = plans[0];
    const roles = plans.map((plan) => plan.dataRole);
    const idempotencyKeys = plans.flatMap((plan) => [
      plan.storedIdempotencyKey,
      plan.idempotencyKey,
    ]);
    const readRows = async (): Promise<AccountAllocationRow[]> => {
      const result = await this.db
        .prepare(
          `SELECT a.allocation_id, a.environment_id, a.tenant_id,
                  a.account_key, a.data_role, a.residency_partition,
                  a.shard_id, s.binding_ref, a.route_generation, a.idempotency_key,
                  a.reservation_state, a.committed_at
             FROM control_tenant_allocations a
             JOIN control_tenant_shards s
               ON s.shard_id = a.shard_id AND s.environment_id = a.environment_id
            WHERE a.environment_id = ? AND a.allocation_kind = 'account_route'
              AND a.tenant_id = ? AND a.account_key = ?
              AND a.residency_partition = ?
              AND a.idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
              AND a.data_role IN (${roles.map(() => '?').join(',')})
              AND a.reservation_state IN ('reserved', 'committed')
            ORDER BY a.data_role`
        )
        .bind(
          first.environmentId,
          first.tenantId,
          first.accountIdBlindDigest,
          first.residencyPartition,
          ...idempotencyKeys,
          ...roles
        )
        .all<AccountAllocationRow>();
      if (!result.success || !Array.isArray(result.results)) {
        throw new Error('control_account_allocation_commit_query_failed');
      }
      return result.results;
    };
    const existing = await readRows();
    if (existing.length !== plans.length) {
      throw new Error('control_account_allocation_commit_not_found');
    }
    const existingByRole = new Map(existing.map((row) => [row.data_role, row] as const));
    for (const plan of plans) {
      const row = existingByRole.get(plan.dataRole);
      if (!row) throw new Error('control_account_allocation_commit_not_found');
      this.assertMatches(row, plan);
      if (
        row.allocation_id !== plan.allocationId ||
        !matchesIdempotencyKey(row.idempotency_key, plan)
      ) {
        throw new Error('control_account_allocation_idempotency_conflict');
      }
    }

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_tenant_allocations
              SET reservation_state = 'committed', committed_at = COALESCE(committed_at, ?),
                  updated_at = ?
            WHERE environment_id = ? AND allocation_kind = 'account_route'
              AND tenant_id = ? AND account_key = ?
              AND residency_partition = ?
              AND idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
              AND data_role IN (${roles.map(() => '?').join(',')})
              AND reservation_state IN ('reserved', 'committed')`
        )
        .bind(
          now,
          now,
          first.environmentId,
          first.tenantId,
          first.accountIdBlindDigest,
          first.residencyPartition,
          ...idempotencyKeys,
          ...roles
        ),
      ...plans.map((plan) =>
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, event_type, actor_type, resource_kind,
               resource_id, outcome, redacted_payload_json, created_at
             )
             SELECT ?, environment_id, 'control.account_route.committed', 'ar-management',
                    'tenant_shard_allocation', allocation_id, 'succeeded', ?, ?
               FROM control_tenant_allocations
              WHERE environment_id = ? AND allocation_kind = 'account_route'
                AND allocation_id = ? AND reservation_state = 'committed'
             ON CONFLICT (event_id) DO NOTHING`
          )
          .bind(
            `audit:${plan.allocationId}:committed`,
            JSON.stringify({
              data_role: plan.dataRole,
              residency_partition: plan.residencyPartition,
            }),
            now,
            plan.environmentId,
            plan.allocationId
          )
      ),
    ]);

    const reflected = await readRows();
    if (
      reflected.length !== plans.length ||
      reflected.some(
        (row) =>
          row.reservation_state !== 'committed' ||
          row.committed_at === null ||
          !Number.isSafeInteger(Number(row.committed_at)) ||
          Number(row.committed_at) < 1
      )
    ) {
      throw new Error('control_account_allocation_commit_failed');
    }
    return reflected;
  }

  async release(plans: readonly AccountAllocationPlan[], now: number): Promise<void> {
    if (plans.length < 1 || plans.length > 2) {
      throw new Error('invalid_account_route_data_roles');
    }
    const first = plans[0];
    const roles = plans.map((plan) => plan.dataRole);
    const idempotencyKeys = plans.flatMap((plan) => [
      plan.storedIdempotencyKey,
      plan.idempotencyKey,
    ]);
    const readRows = async (): Promise<AccountAllocationRow[]> => {
      const result = await this.db
        .prepare(
          `SELECT a.allocation_id, a.environment_id, a.tenant_id,
                  a.account_key, a.data_role, a.residency_partition,
                  a.shard_id, s.binding_ref, a.route_generation, a.idempotency_key,
                  a.reservation_state, a.committed_at
             FROM control_tenant_allocations a
             JOIN control_tenant_shards s
               ON s.shard_id = a.shard_id AND s.environment_id = a.environment_id
            WHERE a.environment_id = ? AND a.allocation_kind = 'account_route'
              AND a.tenant_id = ? AND a.account_key = ?
              AND a.residency_partition = ?
              AND a.idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
              AND a.data_role IN (${roles.map(() => '?').join(',')})
              AND a.reservation_state IN ('reserved', 'committed', 'released')
            ORDER BY a.data_role`
        )
        .bind(
          first.environmentId,
          first.tenantId,
          first.accountIdBlindDigest,
          first.residencyPartition,
          ...idempotencyKeys,
          ...roles
        )
        .all<AccountAllocationRow>();
      if (!result.success || !Array.isArray(result.results)) {
        throw new Error('control_account_allocation_release_query_failed');
      }
      return result.results;
    };
    const existing = await readRows();
    if (existing.length !== plans.length) {
      throw new Error('control_account_allocation_release_not_found');
    }
    const existingByRole = new Map(existing.map((row) => [row.data_role, row] as const));
    for (const plan of plans) {
      const row = existingByRole.get(plan.dataRole);
      if (!row) throw new Error('control_account_allocation_release_not_found');
      this.assertMatches(row, plan);
      if (
        row.allocation_id !== plan.allocationId ||
        !matchesIdempotencyKey(row.idempotency_key, plan)
      ) {
        throw new Error('control_account_allocation_idempotency_conflict');
      }
      if (row.reservation_state === 'committed') {
        throw new Error('control_account_allocation_release_committed');
      }
    }

    const releaseCountSubquery = `(
      SELECT COUNT(*) FROM control_tenant_allocations allocation
       WHERE allocation.shard_id = control_tenant_shards.shard_id
         AND allocation.environment_id = ? AND allocation.allocation_kind = 'account_route'
         AND allocation.tenant_id = ? AND allocation.account_key = ?
         AND allocation.residency_partition = ?
         AND allocation.idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
         AND allocation.data_role IN (${roles.map(() => '?').join(',')})
         AND allocation.reservation_state = 'reserved'
    )`;
    const subqueryArgs = [
      first.environmentId,
      first.tenantId,
      first.accountIdBlindDigest,
      first.residencyPartition,
      ...idempotencyKeys,
      ...roles,
    ];

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET allocated_account_count = CASE
                    WHEN allocated_account_count > ${releaseCountSubquery}
                    THEN allocated_account_count - ${releaseCountSubquery}
                    ELSE 0
                  END,
                  allocation_status = CASE
                    WHEN allocation_status = 'soft_closed'
                     AND (CASE
                            WHEN allocated_account_count > ${releaseCountSubquery}
                            THEN allocated_account_count - ${releaseCountSubquery}
                            ELSE 0
                          END) * 10 < target_account_count * 8
                    THEN 'open'
                    ELSE allocation_status
                  END,
                  updated_at = ?
            WHERE environment_id = ?
              AND shard_id IN (
                SELECT shard_id FROM control_tenant_allocations
                 WHERE environment_id = ? AND allocation_kind = 'account_route'
                   AND tenant_id = ? AND account_key = ?
                   AND residency_partition = ?
                   AND idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
                   AND data_role IN (${roles.map(() => '?').join(',')})
              )`
        )
        .bind(
          ...subqueryArgs,
          ...subqueryArgs,
          ...subqueryArgs,
          ...subqueryArgs,
          now,
          first.environmentId,
          ...subqueryArgs
        ),
      this.db
        .prepare(
          `UPDATE control_tenant_allocations
              SET reservation_state = 'released',
                  released_at = COALESCE(released_at, ?),
                  updated_at = ?
            WHERE environment_id = ? AND allocation_kind = 'account_route'
              AND tenant_id = ? AND account_key = ?
              AND residency_partition = ?
              AND idempotency_key IN (${idempotencyKeys.map(() => '?').join(',')})
              AND data_role IN (${roles.map(() => '?').join(',')})
              AND reservation_state IN ('reserved', 'released')`
        )
        .bind(
          now,
          now,
          first.environmentId,
          first.tenantId,
          first.accountIdBlindDigest,
          first.residencyPartition,
          ...idempotencyKeys,
          ...roles
        ),
      ...plans.map((plan) =>
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, event_type, actor_type, resource_kind,
               resource_id, outcome, redacted_payload_json, created_at
             )
             SELECT ?, environment_id, 'control.account_route.released', 'ar-management',
                    'tenant_shard_allocation', allocation_id, 'succeeded', ?, ?
               FROM control_tenant_allocations
              WHERE environment_id = ? AND allocation_kind = 'account_route'
                AND allocation_id = ? AND reservation_state = 'released'
             ON CONFLICT (event_id) DO NOTHING`
          )
          .bind(
            `audit:${plan.allocationId}:released`,
            JSON.stringify({
              data_role: plan.dataRole,
              residency_partition: plan.residencyPartition,
            }),
            now,
            plan.environmentId,
            plan.allocationId
          )
      ),
    ]);

    const reflected = await readRows();
    if (
      reflected.length !== plans.length ||
      reflected.some((row) => row.reservation_state !== 'released' || row.committed_at !== null)
    ) {
      throw new Error('control_account_allocation_release_failed');
    }
  }
}

export class ControlAccountAllocationService {
  constructor(
    private readonly repository: D1AccountAllocationRepository,
    private readonly now: () => number
  ) {}

  private async buildPlans(
    safeEnvironmentId: string,
    request: ControlAccountRouteAllocationRequest
  ): Promise<AccountAllocationPlan[]> {
    return Promise.all(
      request.dataRoles.map(async (dataRole): Promise<AccountAllocationPlan> => {
        const digest = await sha256(
          [
            safeEnvironmentId,
            request.tenantId,
            request.accountIdBlindDigest,
            dataRole,
            request.residencyPartition,
          ].join('\0')
        );
        return {
          allocationId: `allocation_${digest.slice(0, 32)}`,
          environmentId: safeEnvironmentId,
          tenantId: request.tenantId,
          accountIdBlindDigest: request.accountIdBlindDigest,
          dataRole,
          residencyPolicyId: request.residencyPolicyId,
          residencyPartition: request.residencyPartition,
          idempotencyKey: request.idempotencyKey,
          storedIdempotencyKey: `${dataRole}:${request.idempotencyKey}`,
        };
      })
    );
  }

  async allocate(
    input: unknown,
    environmentId: string
  ): Promise<ControlAccountRouteAllocationResult> {
    const safeEnvironmentId = requiredId(environmentId, 'invalid_environment_id');
    const request = parseRequest(input);
    const plans = await this.buildPlans(safeEnvironmentId, request);
    const targets = (await this.repository.allocate(plans, this.now())).map(toTarget);
    const result: ControlAccountRouteAllocationResult = {
      tenantId: request.tenantId,
      residencyPolicyId: request.residencyPolicyId,
      targets: targets.sort((left, right) => left.dataRole.localeCompare(right.dataRole)),
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }

  async tryAllocate(
    input: unknown,
    environmentId: string
  ): Promise<ControlAccountRouteAllocationAttempt> {
    try {
      return { state: 'allocated', allocation: await this.allocate(input, environmentId) };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'control_account_allocation_capacity_unavailable'
      ) {
        return { state: 'capacity_unavailable' };
      }
      throw error;
    }
  }

  async commit(
    input: unknown,
    environmentId: string
  ): Promise<ControlAccountRouteAllocationResult> {
    const safeEnvironmentId = requiredId(environmentId, 'invalid_environment_id');
    const request = parseRequest(input);
    const plans = await this.buildPlans(safeEnvironmentId, request);
    const targets = (await this.repository.commit(plans, this.now()))
      .map(toTarget)
      .sort((left, right) => left.dataRole.localeCompare(right.dataRole));
    const result: ControlAccountRouteAllocationResult = {
      tenantId: request.tenantId,
      residencyPolicyId: request.residencyPolicyId,
      targets,
    };
    assertControlPlaneRecordIsSecretFree(result);
    return result;
  }

  async release(input: unknown, environmentId: string): Promise<void> {
    const safeEnvironmentId = requiredId(environmentId, 'invalid_environment_id');
    const request = parseRequest(input);
    const plans = await this.buildPlans(safeEnvironmentId, request);
    await this.repository.release(plans, this.now());
  }
}
