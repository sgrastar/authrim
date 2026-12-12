import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type {
  ControlAccountDataRole,
  ControlTenantShardAllocationScope,
} from '@authrim/ar-lib-core/control-plane';
import { planAccountScaleOut } from './account-scale-out-planner';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

const DEFAULT_FORECAST_HORIZON_SECONDS = 900;
const DEFAULT_SCALE_OUT_HEADROOM_BPS = 2000;
const DEFAULT_REGISTRATION_EWMA_ALPHA_BPS = 5000;
const DEFAULT_SCALE_OUT_POLICY_GENERATION = 1;
const DEFAULT_TARGET_ACCOUNT_COUNT = 100000;

interface GovernanceProjectionRow {
  environment_id: string;
  projection_key: string;
  tenant_id: string | null;
  status: 'warming' | 'stable' | 'provisioning' | 'blocked';
  generation: number | string;
  source_operation_id: string | null;
  source_updated_at: number | string | null;
  payload_json: string;
  resource_policy_json: string;
  requested_operation_status: string | null;
  requested_operation_error_code: string | null;
  requested_shard_status: string | null;
}

interface ParsedForecastState {
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantKey: string;
  ownerTenantId: string | null;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  policyGeneration: number;
  successfulAllocationCount: number;
  observedAt: number;
  observedSuccessfulAllocationCount: number;
  sampleIntervalSeconds: number;
  ewmaRateMicroaccountsPerSecond: number;
  decisionGeneration: number;
  decisionState: 'warming' | 'stable' | 'provisioning' | 'blocked';
  capacityRequestIdempotencyKey: string | null;
  requestedOperationId: string | null;
  lastErrorCode: string | null;
}

interface ParsedResourcePolicy {
  accountForecastHorizonSeconds: number;
  accountScaleOutHeadroomBps: number;
  accountRegistrationEwmaAlphaBps: number;
  accountScaleOutPolicyGeneration: number;
  targetAccountCount: number;
}

export interface AccountScaleOutCapacityRequest {
  environmentId: string;
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantId: string | null;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  idempotencyKey: string;
  decisionGeneration: number;
}

export interface AccountScaleOutForecastView {
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantId: string | null;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  status: 'warming' | 'stable' | 'provisioning' | 'blocked';
  observedAt: number;
  observedAllocatedAccountCount: number;
  observedSuccessfulAllocationCount: number;
  sampleIntervalSeconds: number;
  sampleRateMicroaccountsPerSecond: number;
  ewmaRateMicroaccountsPerSecond: number;
  forecastHorizonSeconds: number;
  forecastNewAccountCount: number;
  projectedAccountCount: number;
  usableCapacityAccountCount: number;
  capacityUnitCount: number;
  additionalUnitsRequired: number;
  decisionGeneration: number;
  requestedOperationId: string | null;
  lastErrorCode: string | null;
}

export interface AccountScaleOutForecastResult {
  views: AccountScaleOutForecastView[];
  capacityRequests: AccountScaleOutCapacityRequest[];
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return db.withSession('first-primary');
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function integer(value: unknown, minimum: number, code: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) throw new Error(code);
  return number;
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function capacityIdempotencyKey(input: {
  environmentId: string;
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantKey: string;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
  policyGeneration: number;
  decisionGeneration: number;
}): Promise<string> {
  return `account-forecast:${(await digest(input)).slice(0, 48)}`;
}

export function accountScaleOutProjectionKey(input: {
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantKey: string;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
}): string {
  return `${input.allocationScope}:${input.ownerTenantKey}:${input.dataRole}:${input.residencyPolicyId}:${input.residencyPartition}`;
}

function parseJsonObject(raw: string, code: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(code);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(code);
  }
  return parsed as Record<string, unknown>;
}

function parseResourcePolicy(resourcePolicyJson: string): ParsedResourcePolicy {
  const parsed = parseJsonObject(resourcePolicyJson || '{}', 'account_scale_out_policy_invalid');
  return {
    accountForecastHorizonSeconds: integer(
      parsed.accountForecastHorizonSeconds ??
        parsed.account_forecast_horizon_seconds ??
        DEFAULT_FORECAST_HORIZON_SECONDS,
      60,
      'account_scale_out_policy_invalid'
    ),
    accountScaleOutHeadroomBps: integer(
      parsed.accountScaleOutHeadroomBps ??
        parsed.account_scale_out_headroom_bps ??
        DEFAULT_SCALE_OUT_HEADROOM_BPS,
      0,
      'account_scale_out_policy_invalid'
    ),
    accountRegistrationEwmaAlphaBps: integer(
      parsed.accountRegistrationEwmaAlphaBps ??
        parsed.account_registration_ewma_alpha_bps ??
        DEFAULT_REGISTRATION_EWMA_ALPHA_BPS,
      1,
      'account_scale_out_policy_invalid'
    ),
    accountScaleOutPolicyGeneration: integer(
      parsed.accountScaleOutPolicyGeneration ??
        parsed.account_scale_out_policy_generation ??
        DEFAULT_SCALE_OUT_POLICY_GENERATION,
      1,
      'account_scale_out_policy_invalid'
    ),
    targetAccountCount: integer(
      parsed.targetAccountCount ?? parsed.target_account_count ?? DEFAULT_TARGET_ACCOUNT_COUNT,
      1,
      'account_scale_out_capacity_invalid'
    ),
  };
}

function parseKeyDimensions(projectionKey: string): {
  allocationScope: ControlTenantShardAllocationScope;
  ownerTenantKey: string;
  dataRole: ControlAccountDataRole;
  residencyPolicyId: string;
  residencyPartition: string;
} | null {
  const firstColon = projectionKey.indexOf(':');
  if (firstColon < 0) return null;
  const allocationScope = projectionKey.slice(0, firstColon);
  if (allocationScope !== 'shared_pool' && allocationScope !== 'tenant_exclusive') return null;
  const restAfterScope = projectionKey.slice(firstColon + 1);
  let roleMatch: { role: ControlAccountDataRole; index: number } | null = null;
  for (const role of ['tenant_core/users', 'tenant_pii'] as const) {
    const marker = `:${role}:`;
    const idx = restAfterScope.indexOf(marker);
    if (idx >= 0) {
      roleMatch = { role, index: idx + 1 };
      break;
    }
    if (restAfterScope.startsWith(`${role}:`)) {
      roleMatch = { role, index: 0 };
      break;
    }
  }
  if (!roleMatch) return null;
  const ownerTenantKey = roleMatch.index === 0 ? '' : restAfterScope.slice(0, roleMatch.index - 1);
  const afterRole = restAfterScope.slice(roleMatch.index + roleMatch.role.length + 1);
  const lastColon = afterRole.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === afterRole.length - 1) return null;
  const residencyPolicyId = afterRole.slice(0, lastColon);
  const residencyPartition = afterRole.slice(lastColon + 1);
  return {
    allocationScope,
    ownerTenantKey,
    dataRole: roleMatch.role,
    residencyPolicyId,
    residencyPartition,
  };
}

function parseForecastState(row: GovernanceProjectionRow): ParsedForecastState {
  const payload = parseJsonObject(row.payload_json, 'account_scale_out_state_invalid');
  const fromKey = parseKeyDimensions(row.projection_key);
  const allocationScope = (payload.allocationScope ??
    payload.allocation_scope ??
    fromKey?.allocationScope) as ControlTenantShardAllocationScope;
  if (allocationScope !== 'shared_pool' && allocationScope !== 'tenant_exclusive') {
    throw new Error('account_scale_out_scope_invalid');
  }
  const ownerTenantKeyRaw =
    payload.ownerTenantKey ?? payload.owner_tenant_key ?? fromKey?.ownerTenantKey ?? '';
  const ownerTenantKey = typeof ownerTenantKeyRaw === 'string' ? ownerTenantKeyRaw : '';
  const ownerTenantIdRaw =
    payload.ownerTenantId !== undefined
      ? payload.ownerTenantId
      : payload.owner_tenant_id !== undefined
        ? payload.owner_tenant_id
        : row.tenant_id;
  const ownerTenantId =
    typeof ownerTenantIdRaw === 'string' && ownerTenantIdRaw.length > 0 ? ownerTenantIdRaw : null;
  if (
    (allocationScope === 'shared_pool' && (ownerTenantKey !== '' || ownerTenantId !== null)) ||
    (allocationScope === 'tenant_exclusive' && (!ownerTenantId || ownerTenantKey !== ownerTenantId))
  ) {
    throw new Error('account_scale_out_scope_invalid');
  }
  const dataRole = (payload.dataRole ??
    payload.data_role ??
    fromKey?.dataRole) as ControlAccountDataRole;
  if (dataRole !== 'tenant_core/users' && dataRole !== 'tenant_pii') {
    throw new Error('account_scale_out_state_invalid');
  }
  const residencyPolicyRaw =
    payload.residencyPolicyId ?? payload.residency_policy_id ?? fromKey?.residencyPolicyId ?? '';
  const residencyPartitionRaw =
    payload.residencyPartition ?? payload.residency_partition ?? fromKey?.residencyPartition ?? '';
  const residencyPolicyId = typeof residencyPolicyRaw === 'string' ? residencyPolicyRaw : '';
  const residencyPartition = typeof residencyPartitionRaw === 'string' ? residencyPartitionRaw : '';
  if (!residencyPolicyId || !residencyPartition) {
    throw new Error('account_scale_out_residency_invalid');
  }
  const expectedKey = accountScaleOutProjectionKey({
    allocationScope,
    ownerTenantKey,
    dataRole,
    residencyPolicyId,
    residencyPartition,
  });
  if (row.projection_key !== expectedKey) {
    throw new Error('account_scale_out_state_invalid');
  }
  const decisionState = row.status;
  if (!['warming', 'stable', 'provisioning', 'blocked'].includes(decisionState)) {
    throw new Error('account_scale_out_state_invalid');
  }
  const observedAtRaw = payload.observedAt ?? payload.observed_at ?? row.source_updated_at ?? 1;
  const idempotencyRaw =
    payload.capacityRequestIdempotencyKey ?? payload.capacity_request_idempotency_key ?? null;
  const lastErrorRaw = payload.lastErrorCode ?? payload.last_error_code ?? null;

  return {
    allocationScope,
    ownerTenantKey,
    ownerTenantId,
    dataRole,
    residencyPolicyId,
    residencyPartition,
    policyGeneration: integer(row.generation, 1, 'account_scale_out_state_invalid'),
    successfulAllocationCount: integer(
      payload.successfulAllocationCount ?? payload.successful_allocation_count ?? 0,
      0,
      'account_scale_out_state_invalid'
    ),
    observedAt: integer(observedAtRaw, 1, 'account_scale_out_state_invalid'),
    observedSuccessfulAllocationCount: integer(
      payload.observedSuccessfulAllocationCount ??
        payload.observed_successful_allocation_count ??
        0,
      0,
      'account_scale_out_state_invalid'
    ),
    sampleIntervalSeconds: integer(
      payload.sampleIntervalSeconds ?? payload.sample_interval_seconds ?? 0,
      0,
      'account_scale_out_state_invalid'
    ),
    ewmaRateMicroaccountsPerSecond: integer(
      payload.ewmaRateMicroaccountsPerSecond ?? payload.ewma_rate_microaccounts_per_second ?? 0,
      0,
      'account_scale_out_state_invalid'
    ),
    decisionGeneration: integer(
      payload.decisionGeneration ?? payload.decision_generation ?? 0,
      0,
      'account_scale_out_state_invalid'
    ),
    decisionState,
    capacityRequestIdempotencyKey: typeof idempotencyRaw === 'string' ? idempotencyRaw : null,
    requestedOperationId: row.source_operation_id,
    lastErrorCode: typeof lastErrorRaw === 'string' ? lastErrorRaw : null,
  };
}

export class AccountScaleOutForecastService {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number
  ) {}

  async observe(
    environmentIdValue: string,
    tenantIdValue?: string
  ): Promise<AccountScaleOutForecastResult> {
    const environmentId = safeId(environmentIdValue, 'account_scale_out_environment_invalid');
    const tenantId =
      tenantIdValue === undefined
        ? null
        : safeId(tenantIdValue, 'account_scale_out_tenant_invalid');
    const observedAt = this.now();
    const session = primary(this.db);
    const result = await session
      .prepare(
        `SELECT proj.environment_id, proj.projection_key, proj.tenant_id,
                proj.status, proj.generation, proj.source_operation_id,
                proj.source_updated_at, proj.payload_json,
                env.resource_policy_json,
                operation.status AS requested_operation_status,
                operation.last_error_code AS requested_operation_error_code,
                (
                  SELECT shard.status
                    FROM control_resources desired
                    JOIN control_tenant_shards shard
                      ON shard.environment_id = desired.environment_id
                     AND shard.desired_resource_id = desired.resource_id
                   WHERE desired.environment_id = proj.environment_id
                     AND desired.resource_class = 'managed'
                     AND desired.origin_operation_id = proj.source_operation_id
                   ORDER BY shard.shard_id LIMIT 1
                ) AS requested_shard_status
           FROM control_governance_projections proj
           JOIN control_environments env
             ON env.environment_id = proj.environment_id
           LEFT JOIN control_operations operation
             ON operation.environment_id = proj.environment_id
            AND operation.operation_id = proj.source_operation_id
          WHERE proj.environment_id = ?
            AND proj.projection_kind = 'account_scale_out_forecast'
            AND (? IS NULL OR proj.tenant_id IS NULL OR proj.tenant_id = ?)`
      )
      .bind(environmentId, tenantId, tenantId)
      .all<GovernanceProjectionRow>();

    const parsedItems = result.results
      .map((row) => ({
        raw: row,
        state: parseForecastState(row),
        policy: parseResourcePolicy(row.resource_policy_json),
      }))
      .sort(
        (left, right) =>
          left.state.allocationScope.localeCompare(right.state.allocationScope) ||
          left.state.ownerTenantKey.localeCompare(right.state.ownerTenantKey) ||
          left.state.residencyPartition.localeCompare(right.state.residencyPartition) ||
          left.state.dataRole.localeCompare(right.state.dataRole)
      );

    const views: AccountScaleOutForecastView[] = [];
    const capacityRequests: AccountScaleOutCapacityRequest[] = [];
    for (const { raw, state, policy } of parsedItems) {
      const isolationMode =
        state.allocationScope === 'tenant_exclusive' ? 'dedicated_tenant' : 'shared_pool';
      const shardStats = await session
        .prepare(
          `SELECT COALESCE(
                    SUM(
                      CASE
                        WHEN status = 'active' AND capacity_initialized = 1
                        THEN allocated_account_count
                        ELSE 0
                      END
                    ),
                    0
                  ) AS observed_allocated_account_count,
                  COALESCE(
                    SUM(
                      CASE
                        WHEN status = 'active' AND capacity_initialized = 1
                        THEN target_account_count
                        ELSE ?
                      END
                    ),
                    0
                  ) AS raw_capacity_account_count,
                  COUNT(*) AS capacity_unit_count
             FROM control_tenant_shards
            WHERE environment_id = ?
              AND data_role = ?
              AND residency_policy_id = ?
              AND residency_partition = ?
              AND isolation_mode = ?
              AND (
                (? = 'shared_pool' AND owner_tenant_id IS NULL) OR
                (? = 'dedicated_tenant' AND owner_tenant_id = ?)
              )
              AND status IN ('requested', 'provisioning', 'ready', 'active')`
        )
        .bind(
          policy.targetAccountCount,
          environmentId,
          state.dataRole,
          state.residencyPolicyId,
          state.residencyPartition,
          isolationMode,
          isolationMode,
          isolationMode,
          state.ownerTenantId
        )
        .first<{
          observed_allocated_account_count: number | string;
          raw_capacity_account_count: number | string;
          capacity_unit_count: number | string;
        }>();

      const observedAllocatedAccountCount = integer(
        shardStats?.observed_allocated_account_count ?? 0,
        0,
        'account_scale_out_capacity_invalid'
      );
      const rawCapacityAccountCount = integer(
        shardStats?.raw_capacity_account_count ?? 0,
        0,
        'account_scale_out_capacity_invalid'
      );
      const capacityUnitCount = integer(
        shardStats?.capacity_unit_count ?? 0,
        0,
        'account_scale_out_capacity_invalid'
      );

      const policyGeneration = policy.accountScaleOutPolicyGeneration;
      const samePolicy = state.policyGeneration === policyGeneration;
      const plan = planAccountScaleOut({
        observedAt,
        observedAllocatedAccountCount,
        observedSuccessfulAllocationCount: state.successfulAllocationCount,
        previousObservedAt: samePolicy ? state.observedAt : null,
        previousSuccessfulAllocationCount: samePolicy
          ? state.observedSuccessfulAllocationCount
          : null,
        previousEwmaRateMicroaccountsPerSecond: samePolicy
          ? state.ewmaRateMicroaccountsPerSecond
          : null,
        forecastHorizonSeconds: policy.accountForecastHorizonSeconds,
        ewmaAlphaBps: policy.accountRegistrationEwmaAlphaBps,
        headroomBps: policy.accountScaleOutHeadroomBps,
        targetAccountCountPerUnit: policy.targetAccountCount,
        rawCapacityAccountCount,
        capacityUnitCount,
      });

      const linkedOperationId = state.requestedOperationId;
      const linkedOperationStatus = raw.requested_operation_status;
      if (linkedOperationId !== null && linkedOperationStatus === null) {
        throw new Error('account_scale_out_operation_state_missing');
      }
      const linkedOperationInFlight =
        linkedOperationId !== null &&
        ['queued', 'running', 'waiting_retry'].includes(linkedOperationStatus ?? '');
      const linkedOperationBlocked =
        linkedOperationId !== null &&
        samePolicy &&
        (linkedOperationStatus === 'blocked' || linkedOperationStatus === 'canceled');
      const linkedCapacityReflected =
        linkedOperationId !== null &&
        linkedOperationStatus === 'succeeded' &&
        raw.requested_shard_status === 'active';
      const linkedCapacityReflectionMissing =
        linkedOperationId !== null &&
        linkedOperationStatus === 'succeeded' &&
        !linkedCapacityReflected;
      const unlinkedPending =
        linkedOperationId === null &&
        state.decisionState === 'provisioning' &&
        state.capacityRequestIdempotencyKey !== null;
      const unlinkedBlocked =
        linkedOperationId === null &&
        samePolicy &&
        state.decisionState === 'blocked' &&
        state.capacityRequestIdempotencyKey !== null;
      const retainDecision =
        linkedOperationInFlight ||
        linkedOperationBlocked ||
        linkedCapacityReflectionMissing ||
        unlinkedPending ||
        unlinkedBlocked;
      const priorDecisionGeneration = state.decisionGeneration;
      const shouldStartDecision = plan.shouldProvision && !retainDecision;
      const decisionGeneration = shouldStartDecision
        ? priorDecisionGeneration + 1
        : priorDecisionGeneration;
      const status: AccountScaleOutForecastView['status'] =
        linkedOperationBlocked || unlinkedBlocked
          ? 'blocked'
          : linkedOperationInFlight ||
              linkedCapacityReflectionMissing ||
              unlinkedPending ||
              shouldStartDecision
            ? 'provisioning'
            : plan.hasRateSample || plan.ewmaRateMicroaccountsPerSecond > 0
              ? 'stable'
              : 'warming';
      const idempotencyKey =
        status === 'provisioning' || status === 'blocked'
          ? retainDecision && state.capacityRequestIdempotencyKey
            ? safeId(
                state.capacityRequestIdempotencyKey,
                'account_scale_out_idempotency_key_invalid'
              )
            : await capacityIdempotencyKey({
                environmentId,
                allocationScope: state.allocationScope,
                ownerTenantKey: state.ownerTenantKey,
                dataRole: state.dataRole,
                residencyPolicyId: state.residencyPolicyId,
                residencyPartition: state.residencyPartition,
                policyGeneration,
                decisionGeneration,
              })
          : null;
      const requestedOperationId =
        linkedOperationInFlight || linkedOperationBlocked || linkedCapacityReflectionMissing
          ? linkedOperationId
          : null;
      const lastErrorCode =
        linkedOperationBlocked || unlinkedBlocked
          ? (raw.requested_operation_error_code ??
            state.lastErrorCode ??
            'account_scale_out_blocked')
          : linkedCapacityReflectionMissing
            ? 'account_scale_out_capacity_reflection_missing'
            : null;
      const snapshotDigest = await digest({
        environmentId,
        allocationScope: state.allocationScope,
        ownerTenantKey: state.ownerTenantKey,
        dataRole: state.dataRole,
        residencyPolicyId: state.residencyPolicyId,
        residencyPartition: state.residencyPartition,
        observedAt,
        successfulAllocationCount: state.successfulAllocationCount,
        observedAllocatedAccountCount: plan.projectedAccountCount - plan.forecastNewAccountCount,
        rawCapacityAccountCount,
        capacityUnitCount: plan.capacityUnitCount,
      });

      const nextPayloadJson = JSON.stringify({
        allocationScope: state.allocationScope,
        ownerTenantKey: state.ownerTenantKey,
        ownerTenantId: state.ownerTenantId,
        dataRole: state.dataRole,
        residencyPolicyId: state.residencyPolicyId,
        residencyPartition: state.residencyPartition,
        successfulAllocationCount: state.successfulAllocationCount,
        observedAt,
        observedSuccessfulAllocationCount: state.successfulAllocationCount,
        sampleIntervalSeconds: plan.sampleIntervalSeconds,
        sampleRateMicroaccountsPerSecond: plan.sampleRateMicroaccountsPerSecond,
        ewmaRateMicroaccountsPerSecond: plan.ewmaRateMicroaccountsPerSecond,
        forecastHorizonSeconds: policy.accountForecastHorizonSeconds,
        forecastNewAccountCount: plan.forecastNewAccountCount,
        observedAllocatedAccountCount: plan.projectedAccountCount - plan.forecastNewAccountCount,
        projectedAccountCount: plan.projectedAccountCount,
        usableCapacityAccountCount: plan.usableCapacityAccountCount,
        capacityUnitCount: plan.capacityUnitCount,
        decisionGeneration,
        snapshotDigest,
        capacityRequestIdempotencyKey: idempotencyKey,
        lastErrorCode,
      });

      await session
        .prepare(
          `UPDATE control_governance_projections
              SET status = ?, generation = ?, source_operation_id = ?,
                  source_updated_at = ?, payload_json = ?, updated_at = ?
            WHERE environment_id = ?
              AND projection_kind = 'account_scale_out_forecast'
              AND projection_key = ?
              AND (source_updated_at IS NULL OR source_updated_at <= ?)`
        )
        .bind(
          status,
          policyGeneration,
          requestedOperationId,
          observedAt,
          nextPayloadJson,
          observedAt,
          environmentId,
          raw.projection_key,
          observedAt
        )
        .run();

      const view: AccountScaleOutForecastView = {
        allocationScope: state.allocationScope,
        ownerTenantId: state.ownerTenantId,
        dataRole: state.dataRole,
        residencyPolicyId: state.residencyPolicyId,
        residencyPartition: state.residencyPartition,
        status,
        observedAt,
        observedAllocatedAccountCount: plan.projectedAccountCount - plan.forecastNewAccountCount,
        observedSuccessfulAllocationCount: state.successfulAllocationCount,
        sampleIntervalSeconds: plan.sampleIntervalSeconds,
        sampleRateMicroaccountsPerSecond: plan.sampleRateMicroaccountsPerSecond,
        ewmaRateMicroaccountsPerSecond: plan.ewmaRateMicroaccountsPerSecond,
        forecastHorizonSeconds: policy.accountForecastHorizonSeconds,
        forecastNewAccountCount: plan.forecastNewAccountCount,
        projectedAccountCount: plan.projectedAccountCount,
        usableCapacityAccountCount: plan.usableCapacityAccountCount,
        capacityUnitCount: plan.capacityUnitCount,
        additionalUnitsRequired: plan.additionalUnitsRequired,
        decisionGeneration,
        requestedOperationId,
        lastErrorCode,
      };
      views.push(view);
      if (status === 'provisioning' && requestedOperationId === null && idempotencyKey) {
        capacityRequests.push({
          environmentId,
          allocationScope: state.allocationScope,
          ownerTenantId: state.ownerTenantId,
          dataRole: state.dataRole,
          residencyPolicyId: safeId(state.residencyPolicyId, 'account_scale_out_residency_invalid'),
          residencyPartition: safeId(
            state.residencyPartition,
            'account_scale_out_residency_invalid'
          ),
          idempotencyKey,
          decisionGeneration,
        });
      }
    }
    return { views, capacityRequests };
  }

  async recordProvisioningOperation(input: {
    request: AccountScaleOutCapacityRequest;
    operationId: string;
    operationStatus: string;
    lastErrorCode: string | null;
  }): Promise<void> {
    const request = input.request;
    const operationId = safeId(input.operationId, 'account_scale_out_operation_invalid');
    if (
      !['queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled'].includes(
        input.operationStatus
      )
    ) {
      throw new Error('account_scale_out_operation_invalid');
    }
    const ownerTenantKey = request.ownerTenantId ?? '';
    const projectionKey = accountScaleOutProjectionKey({
      allocationScope: request.allocationScope,
      ownerTenantKey,
      dataRole: request.dataRole,
      residencyPolicyId: request.residencyPolicyId,
      residencyPartition: request.residencyPartition,
    });
    const session = primary(this.db);
    const current = await session
      .prepare(
        `SELECT source_operation_id, payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'account_scale_out_forecast'
            AND projection_key = ?`
      )
      .bind(request.environmentId, projectionKey)
      .first<{ source_operation_id: string | null; payload_json: string }>();
    if (!current) {
      throw new Error('account_scale_out_operation_link_conflict');
    }
    const payload = parseJsonObject(current.payload_json, 'account_scale_out_state_invalid');
    const decisionGen = Number(payload.decisionGeneration ?? payload.decision_generation ?? -1);
    const idempKey =
      payload.capacityRequestIdempotencyKey ?? payload.capacity_request_idempotency_key ?? null;
    if (decisionGen !== request.decisionGeneration || idempKey !== request.idempotencyKey) {
      throw new Error('account_scale_out_operation_link_conflict');
    }
    if (current.source_operation_id !== null) {
      if (current.source_operation_id === operationId) return;
      throw new Error('account_scale_out_operation_link_conflict');
    }

    const nextStatus = ['blocked', 'canceled'].includes(input.operationStatus)
      ? 'blocked'
      : 'provisioning';
    const nextErrorCode = ['blocked', 'canceled'].includes(input.operationStatus)
      ? input.lastErrorCode
      : null;
    const nextPayloadJson = JSON.stringify({
      ...payload,
      lastErrorCode: nextErrorCode,
    });
    const now = this.now();
    const result = await session
      .prepare(
        `UPDATE control_governance_projections
            SET source_operation_id = ?,
                status = ?,
                payload_json = ?,
                updated_at = ?
          WHERE environment_id = ?
            AND projection_kind = 'account_scale_out_forecast'
            AND projection_key = ?
            AND source_operation_id IS NULL
            AND payload_json = ?`
      )
      .bind(
        operationId,
        nextStatus,
        nextPayloadJson,
        now,
        request.environmentId,
        projectionKey,
        current.payload_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      const existing = await session
        .prepare(
          `SELECT source_operation_id, payload_json
             FROM control_governance_projections
            WHERE environment_id = ?
              AND projection_kind = 'account_scale_out_forecast'
              AND projection_key = ?`
        )
        .bind(request.environmentId, projectionKey)
        .first<{ source_operation_id: string | null; payload_json: string }>();
      const existingPayload = existing
        ? parseJsonObject(existing.payload_json, 'account_scale_out_state_invalid')
        : null;
      const sameDecision =
        existingPayload !== null &&
        Number(existingPayload.decisionGeneration ?? existingPayload.decision_generation ?? -1) ===
          request.decisionGeneration &&
        (existingPayload.capacityRequestIdempotencyKey ??
          existingPayload.capacity_request_idempotency_key ??
          null) === request.idempotencyKey;
      if (!sameDecision || existing?.source_operation_id !== operationId) {
        throw new Error('account_scale_out_operation_link_conflict');
      }
    }
  }

  async recordCapacityRequestFailure(
    request: AccountScaleOutCapacityRequest,
    errorCodeValue: string,
    terminal: boolean
  ): Promise<void> {
    const errorCode = safeId(errorCodeValue, 'account_scale_out_error_code_invalid');
    const ownerTenantKey = request.ownerTenantId ?? '';
    const projectionKey = accountScaleOutProjectionKey({
      allocationScope: request.allocationScope,
      ownerTenantKey,
      dataRole: request.dataRole,
      residencyPolicyId: request.residencyPolicyId,
      residencyPartition: request.residencyPartition,
    });
    const session = primary(this.db);
    const current = await session
      .prepare(
        `SELECT source_operation_id, payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'account_scale_out_forecast'
            AND projection_key = ?`
      )
      .bind(request.environmentId, projectionKey)
      .first<{ source_operation_id: string | null; payload_json: string }>();
    if (!current || current.source_operation_id !== null) {
      throw new Error('account_scale_out_decision_conflict');
    }
    const payload = parseJsonObject(current.payload_json, 'account_scale_out_state_invalid');
    const decisionGen = Number(payload.decisionGeneration ?? payload.decision_generation ?? -1);
    const idempKey =
      payload.capacityRequestIdempotencyKey ?? payload.capacity_request_idempotency_key ?? null;
    if (decisionGen !== request.decisionGeneration || idempKey !== request.idempotencyKey) {
      throw new Error('account_scale_out_decision_conflict');
    }
    const nextPayloadJson = JSON.stringify({
      ...payload,
      lastErrorCode: errorCode,
    });
    const result = await session
      .prepare(
        `UPDATE control_governance_projections
            SET status = ?, payload_json = ?, updated_at = ?
          WHERE environment_id = ?
            AND projection_kind = 'account_scale_out_forecast'
            AND projection_key = ?
            AND source_operation_id IS NULL
            AND payload_json = ?`
      )
      .bind(
        terminal ? 'blocked' : 'provisioning',
        nextPayloadJson,
        this.now(),
        request.environmentId,
        projectionKey,
        current.payload_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('account_scale_out_decision_conflict');
    }
  }
}
