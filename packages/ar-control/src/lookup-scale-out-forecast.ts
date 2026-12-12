import type { D1Database, D1DatabaseSession, D1PreparedStatement } from '@cloudflare/workers-types';
import type {
  ControlLookupBucketLoadSnapshotRequest,
  ControlLookupScaleOutForecastView,
} from '@authrim/ar-lib-core/control-plane';
import {
  LOOKUP_MAX_VIRTUAL_BUCKET,
  LOOKUP_VIRTUAL_BUCKET_COUNT,
} from '@authrim/ar-lib-core/services/lookup-directory/contract';
import { planLookupScaleOut } from './lookup-scale-out-planner';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const CAPACITY_WEIGHT_SCALE = 1_000;

interface EnvironmentPolicyRow {
  resource_policy_json: string;
}

interface ParsedPolicy {
  policyGeneration: number;
  forecastHorizonSeconds: number;
  targetActiveRouteCount: number;
  headroomBps: number;
  ewmaAlphaBps: number;
}

interface AssignmentRow {
  virtual_bucket: number | string;
  lookup_shard_id: string;
  assignment_generation: number | string;
  state: string;
  target_lookup_shard_id: string | null;
}

interface ShardRow {
  lookup_shard_id: string;
  residency_policy_id: string;
  residency_partition: string;
  lookup_capacity_domain_id: string;
  residency_lookup_capacity_domain_id: string;
  status: string;
  capacity_weight: number | string;
}

interface ResidencyRow {
  residency_policy_id: string;
  residency_partition: string;
  lookup_capacity_domain_id: string;
  jurisdiction: string | null;
  location_hint: string | null;
}

interface RawProjectionRow {
  environment_id: string;
  projection_key: string;
  status: 'warming' | 'stable' | 'provisioning' | 'blocked';
  generation: number | string;
  source_operation_id: string | null;
  source_updated_at: number | string | null;
  payload_json: string;
  linked_operation_id?: string | null;
  linked_operation_status?: string | null;
  linked_operation_error_code?: string | null;
  resource_policy_json?: string;
}

interface ForecastPayload {
  residencyPolicyId: string;
  residencyPartition: string;
  policyGeneration: number;
  observedAt: number;
  observedActiveRouteCount: number;
  observedSuccessfulPublicationCount: number;
  sampleIntervalSeconds: number | null;
  sampleRateMicrorowsPerSecond: number | null;
  ewmaRateMicrorowsPerSecond: number;
  forecastHorizonSeconds: number;
  forecastNewRouteCount: number;
  projectedActiveRouteCount: number;
  usableCapacityRouteCount: number;
  capacityUnitCount: number;
  snapshotDigest: string;
  capacityRequestIdempotencyKey: string | null;
  lastErrorCode: string | null;
}

interface HydratedForecastRow {
  lookup_capacity_domain_id: string;
  decision_generation: number;
  decision_state: 'warming' | 'stable' | 'provisioning' | 'blocked';
  requested_operation_id: string | null;
  reflected_operation_id: string | null;
  requested_operation_status: string | null;
  requested_operation_error_code: string | null;
  requested_lookup_shard_status: string | null;
  raw_payload_json: string;
  payload: ForecastPayload;
}

interface ProvisioningCapacityRow {
  capacity_unit_count: number | string;
  capacity_weight_milliunits: number | string;
  reflected_target_count: number | string;
}

interface CapacityDomainObservation {
  lookupCapacityDomainId: string;
  residencyPolicyId: string;
  residencyPartition: string;
  jurisdiction: string | null;
  locationHint: string | null;
  activeRouteCount: number;
  successfulPublicationCount: number;
  capacityWeightMilliunits: number;
  capacityUnitCount: number;
}

export interface LookupScaleOutCapacityRequest {
  lookupCapacityDomainId: string;
  residencyPolicyId: string;
  residencyPartition: string;
  idempotencyKey: string;
  decisionGeneration: number;
}

export interface LookupScaleOutForecastResult {
  views: ControlLookupScaleOutForecastView[];
  capacityRequest: LookupScaleOutCapacityRequest | null;
}

export interface LookupScaleOutReconciliationResult {
  settledCount: number;
  blockedCount: number;
  capacityRequests: Array<LookupScaleOutCapacityRequest & { environmentId: string }>;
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

function safeAdd(left: number, right: number, code: string): number {
  return integer(left + right, 0, code);
}

function safeProduct(left: number, right: number, code: string): number {
  return integer(left * right, 0, code);
}

function parsePolicy(resourcePolicyJson: string): ParsedPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resourcePolicyJson) as unknown;
  } catch {
    throw new Error('lookup_scale_out_policy_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lookup_scale_out_policy_invalid');
  }
  const raw = parsed as Record<string, unknown>;
  const policyGeneration = integer(
    raw.lookupScaleOutPolicyGeneration ?? raw.lookup_scale_out_policy_generation ?? 1,
    1,
    'lookup_scale_out_policy_invalid'
  );
  const forecastHorizonSeconds = integer(
    raw.lookupForecastHorizonSeconds ?? raw.lookup_forecast_horizon_seconds ?? 86_400,
    300,
    'lookup_scale_out_policy_invalid'
  );
  if (forecastHorizonSeconds > 2_592_000) {
    throw new Error('lookup_scale_out_policy_invalid');
  }
  const targetActiveRouteCount = integer(
    raw.lookupTargetActiveRouteCount ?? raw.lookup_target_active_route_count ?? 100_000,
    1,
    'lookup_scale_out_policy_invalid'
  );
  const headroomBps = integer(
    raw.lookupScaleOutHeadroomBps ?? raw.lookup_scale_out_headroom_bps ?? 2_000,
    0,
    'lookup_scale_out_policy_invalid'
  );
  if (headroomBps > 9_000) {
    throw new Error('lookup_scale_out_policy_invalid');
  }
  const ewmaAlphaBps = integer(
    raw.lookupRegistrationEwmaAlphaBps ?? raw.lookup_registration_ewma_alpha_bps ?? 2_500,
    1,
    'lookup_scale_out_policy_invalid'
  );
  if (ewmaAlphaBps > 10_000) {
    throw new Error('lookup_scale_out_policy_invalid');
  }
  return {
    policyGeneration,
    forecastHorizonSeconds,
    targetActiveRouteCount,
    headroomBps,
    ewmaAlphaBps,
  };
}

function parseForecastPayload(raw: string): ForecastPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('lookup_scale_out_state_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lookup_scale_out_state_invalid');
  }
  const record = parsed as Record<string, unknown>;
  return {
    residencyPolicyId: safeId(record.residencyPolicyId, 'lookup_scale_out_residency_invalid'),
    residencyPartition: safeId(record.residencyPartition, 'lookup_scale_out_residency_invalid'),
    policyGeneration: integer(record.policyGeneration, 1, 'lookup_scale_out_state_invalid'),
    observedAt: integer(record.observedAt, 1, 'lookup_scale_out_state_invalid'),
    observedActiveRouteCount: integer(
      record.observedActiveRouteCount,
      0,
      'lookup_scale_out_state_invalid'
    ),
    observedSuccessfulPublicationCount: integer(
      record.observedSuccessfulPublicationCount,
      0,
      'lookup_scale_out_state_invalid'
    ),
    sampleIntervalSeconds:
      record.sampleIntervalSeconds === null || record.sampleIntervalSeconds === undefined
        ? null
        : integer(record.sampleIntervalSeconds, 0, 'lookup_scale_out_state_invalid'),
    sampleRateMicrorowsPerSecond:
      record.sampleRateMicrorowsPerSecond === null ||
      record.sampleRateMicrorowsPerSecond === undefined
        ? null
        : integer(record.sampleRateMicrorowsPerSecond, 0, 'lookup_scale_out_state_invalid'),
    ewmaRateMicrorowsPerSecond: integer(
      record.ewmaRateMicrorowsPerSecond,
      0,
      'lookup_scale_out_state_invalid'
    ),
    forecastHorizonSeconds: integer(
      record.forecastHorizonSeconds,
      300,
      'lookup_scale_out_state_invalid'
    ),
    forecastNewRouteCount: integer(
      record.forecastNewRouteCount,
      0,
      'lookup_scale_out_state_invalid'
    ),
    projectedActiveRouteCount: integer(
      record.projectedActiveRouteCount,
      0,
      'lookup_scale_out_state_invalid'
    ),
    usableCapacityRouteCount: integer(
      record.usableCapacityRouteCount,
      0,
      'lookup_scale_out_state_invalid'
    ),
    capacityUnitCount: integer(record.capacityUnitCount, 0, 'lookup_scale_out_state_invalid'),
    snapshotDigest:
      typeof record.snapshotDigest === 'string' && /^[0-9a-f]{64}$/u.test(record.snapshotDigest)
        ? record.snapshotDigest
        : (() => {
            throw new Error('lookup_scale_out_state_invalid');
          })(),
    capacityRequestIdempotencyKey:
      record.capacityRequestIdempotencyKey === null ||
      record.capacityRequestIdempotencyKey === undefined
        ? null
        : safeId(record.capacityRequestIdempotencyKey, 'lookup_scale_out_idempotency_key_invalid'),
    lastErrorCode:
      record.lastErrorCode === null || record.lastErrorCode === undefined
        ? null
        : safeId(record.lastErrorCode, 'lookup_scale_out_error_code_invalid'),
  };
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function idempotencyKey(input: {
  lookupCapacityDomainId: string;
  policyGeneration: number;
  decisionGeneration: number;
}): Promise<string> {
  const value = `lookup-forecast:${input.lookupCapacityDomainId}:${input.policyGeneration}:${input.decisionGeneration}`;
  if (SAFE_ID.test(value)) return value;
  return `lookup-forecast:${await digest(input)}`;
}

export class LookupScaleOutForecastService {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number
  ) {}

  async observe(
    environmentIdValue: string,
    input: ControlLookupBucketLoadSnapshotRequest
  ): Promise<LookupScaleOutForecastResult> {
    const environmentId = safeId(environmentIdValue, 'lookup_scale_out_environment_invalid');
    safeId(input.ownerId, 'lookup_scale_out_owner_invalid');
    const now = this.now();
    if (
      !Number.isSafeInteger(input.observedAt) ||
      input.observedAt < now - 5 * 60 ||
      input.observedAt > now + 5 ||
      !Array.isArray(input.buckets) ||
      input.buckets.length !== LOOKUP_VIRTUAL_BUCKET_COUNT
    ) {
      throw new Error('lookup_scale_out_snapshot_invalid');
    }

    const session = primary(this.db);
    const [policyResult, assignmentResult, shardResult, residencyResult, previousResult] =
      await session.batch([
        session
          .prepare(
            `SELECT resource_policy_json
               FROM control_environments WHERE environment_id = ?`
          )
          .bind(environmentId),
        session
          .prepare(
            `SELECT virtual_bucket, lookup_shard_id, assignment_generation, state,
                    target_lookup_shard_id
               FROM control_lookup_bucket_assignments
              WHERE environment_id = ? ORDER BY virtual_bucket`
          )
          .bind(environmentId),
        session
          .prepare(
            `SELECT shard.lookup_shard_id,
                    shard.residency_policy_id,
                    shard.residency_partition,
                    shard.lookup_capacity_domain_id,
                    COALESCE(
                      residency.lookup_capacity_domain_id,
                      'lookup:' || residency.residency_policy_id || ':' ||
                        residency.residency_partition
                    ) AS residency_lookup_capacity_domain_id,
                    shard.status, shard.capacity_weight
               FROM control_lookup_shards shard
               JOIN control_resources desired
                 ON desired.environment_id = shard.environment_id
                AND desired.resource_id = shard.desired_resource_id
               JOIN control_residency_partitions residency
                 ON residency.environment_id = shard.environment_id
                AND residency.residency_policy_id = shard.residency_policy_id
                AND residency.residency_partition = shard.residency_partition
                AND residency.status = 'active'
              WHERE shard.environment_id = ? ORDER BY shard.lookup_shard_id`
          )
          .bind(environmentId),
        session
          .prepare(
            `SELECT residency_policy_id, residency_partition,
                    COALESCE(
                      lookup_capacity_domain_id,
                      'lookup:' || residency_policy_id || ':' || residency_partition
                    ) AS lookup_capacity_domain_id,
                    jurisdiction, location_hint
               FROM control_residency_partitions
              WHERE environment_id = ? AND status = 'active'
              ORDER BY residency_partition, residency_policy_id`
          )
          .bind(environmentId),
        session
          .prepare(
            `SELECT forecast.environment_id,
                    forecast.projection_key,
                    forecast.status,
                    forecast.generation,
                    forecast.source_operation_id,
                    forecast.source_updated_at,
                    forecast.payload_json,
                    operation.operation_id AS linked_operation_id,
                    operation.status AS linked_operation_status,
                    operation.last_error_code AS linked_operation_error_code
               FROM control_governance_projections forecast
               LEFT JOIN control_operations operation
                 ON operation.environment_id = forecast.environment_id
                AND operation.operation_kind = 'provision_shard'
                AND operation.operation_id = forecast.source_operation_id
              WHERE forecast.environment_id = ?
                AND forecast.projection_kind = 'lookup_scale_out_forecast'
                AND EXISTS (
                  SELECT 1 FROM control_residency_partitions residency
                   WHERE residency.environment_id = forecast.environment_id
                     AND COALESCE(
                       residency.lookup_capacity_domain_id,
                       'lookup:' || residency.residency_policy_id || ':' ||
                         residency.residency_partition
                     ) = forecast.projection_key
                     AND residency.status = 'active'
                )
              ORDER BY forecast.projection_key`
          )
          .bind(environmentId),
      ]);
    const policyRows = (policyResult?.results ?? []) as unknown as EnvironmentPolicyRow[];
    const assignments = (assignmentResult?.results ?? []) as unknown as AssignmentRow[];
    const shards = (shardResult?.results ?? []) as unknown as ShardRow[];
    const residencies = (residencyResult?.results ?? []) as unknown as ResidencyRow[];
    const rawPrevious = (previousResult?.results ?? []) as unknown as RawProjectionRow[];
    const envPolicyRow = policyRows.length === 1 ? policyRows[0] : null;
    if (!envPolicyRow) throw new Error('lookup_scale_out_policy_missing');
    if (assignments.length !== input.buckets.length) {
      throw new Error('lookup_scale_out_snapshot_incomplete');
    }

    const {
      policyGeneration,
      forecastHorizonSeconds,
      targetActiveRouteCount,
      headroomBps,
      ewmaAlphaBps,
    } = parsePolicy(envPolicyRow.resource_policy_json);

    const domains = new Map<string, CapacityDomainObservation>();
    for (const row of residencies) {
      const residencyPolicyId = safeId(
        row.residency_policy_id,
        'lookup_scale_out_residency_invalid'
      );
      const residencyPartition = safeId(
        row.residency_partition,
        'lookup_scale_out_residency_invalid'
      );
      const lookupCapacityDomainId = safeId(
        row.lookup_capacity_domain_id,
        'lookup_scale_out_residency_invalid'
      );
      const current = domains.get(lookupCapacityDomainId);
      if (
        current &&
        (current.residencyPartition !== residencyPartition ||
          current.jurisdiction !== row.jurisdiction ||
          current.locationHint !== row.location_hint)
      ) {
        throw new Error('lookup_scale_out_capacity_domain_incompatible');
      }
      if (!current || residencyPolicyId.localeCompare(current.residencyPolicyId) < 0) {
        domains.set(lookupCapacityDomainId, {
          lookupCapacityDomainId,
          residencyPolicyId,
          residencyPartition,
          jurisdiction: row.jurisdiction,
          locationHint: row.location_hint,
          activeRouteCount: current?.activeRouteCount ?? 0,
          successfulPublicationCount: current?.successfulPublicationCount ?? 0,
          capacityWeightMilliunits: current?.capacityWeightMilliunits ?? 0,
          capacityUnitCount: current?.capacityUnitCount ?? 0,
        });
      }
    }

    const shardById = new Map<string, ShardRow>();
    for (const row of shards) {
      const shardId = safeId(row.lookup_shard_id, 'lookup_scale_out_shard_invalid');
      safeId(row.residency_policy_id, 'lookup_scale_out_shard_invalid');
      const residencyPartition = safeId(row.residency_partition, 'lookup_scale_out_shard_invalid');
      const lookupCapacityDomainId = safeId(
        row.lookup_capacity_domain_id,
        'lookup_scale_out_shard_invalid'
      );
      const residencyLookupCapacityDomainId = safeId(
        row.residency_lookup_capacity_domain_id,
        'lookup_scale_out_shard_invalid'
      );
      if (lookupCapacityDomainId !== residencyLookupCapacityDomainId) {
        throw new Error('lookup_scale_out_capacity_domain_drift');
      }
      const domain = domains.get(lookupCapacityDomainId);
      if (!domain || domain.residencyPartition !== residencyPartition) {
        throw new Error('lookup_scale_out_residency_missing');
      }
      const capacityWeight = Number(row.capacity_weight);
      if (!Number.isFinite(capacityWeight) || capacityWeight <= 0) {
        throw new Error('lookup_scale_out_capacity_invalid');
      }
      shardById.set(shardId, row);
      if (!['requested', 'provisioning', 'ready', 'active'].includes(row.status)) continue;
      const capacityWeightMilliunits = Math.round(capacityWeight * CAPACITY_WEIGHT_SCALE);
      integer(capacityWeightMilliunits, 1, 'lookup_scale_out_capacity_invalid');
      domain.capacityWeightMilliunits = safeAdd(
        domain.capacityWeightMilliunits,
        capacityWeightMilliunits,
        'lookup_scale_out_capacity_invalid'
      );
      domain.capacityUnitCount += 1;
    }

    const observations = new Map(input.buckets.map((row) => [row.virtualBucket, row] as const));
    if (observations.size !== input.buckets.length) {
      throw new Error('lookup_scale_out_snapshot_invalid');
    }
    for (const assignment of assignments) {
      const virtualBucket = integer(
        assignment.virtual_bucket,
        0,
        'lookup_scale_out_assignment_invalid'
      );
      if (virtualBucket > LOOKUP_MAX_VIRTUAL_BUCKET) {
        throw new Error('lookup_scale_out_assignment_invalid');
      }
      const observation = observations.get(virtualBucket);
      const shardId = safeId(assignment.lookup_shard_id, 'lookup_scale_out_assignment_invalid');
      const shard = shardById.get(shardId);
      const activeAssignment =
        assignment.state === 'active' && assignment.target_lookup_shard_id === null;
      const sourcePublishedDuringMigration =
        ['copying', 'verifying', 'cutover_pending', 'blocked'].includes(assignment.state) &&
        assignment.target_lookup_shard_id !== null;
      if (
        (!activeAssignment && !sourcePublishedDuringMigration) ||
        !observation ||
        !shard ||
        shard.status !== 'active' ||
        observation.lookupShardId !== shardId ||
        observation.assignmentGeneration !== Number(assignment.assignment_generation)
      ) {
        throw new Error('lookup_scale_out_assignment_mismatch');
      }
      for (const value of [
        observation.activeIdentifierCount,
        observation.activeAliasCount,
        observation.successfulRoutePublicationCount,
        observation.publicationCounterUpdatedAt,
        observation.counterUpdatedAt,
      ]) {
        integer(value, 0, 'lookup_scale_out_observation_invalid');
      }
      if (
        observation.counterUpdatedAt > input.observedAt + 5 ||
        observation.publicationCounterUpdatedAt > input.observedAt + 5
      ) {
        throw new Error('lookup_scale_out_observation_stale');
      }
      const domain = domains.get(shard.lookup_capacity_domain_id);
      if (!domain) throw new Error('lookup_scale_out_capacity_invalid');
      domain.activeRouteCount = safeAdd(
        domain.activeRouteCount,
        observation.activeIdentifierCount + observation.activeAliasCount,
        'lookup_scale_out_observation_invalid'
      );
      domain.successfulPublicationCount = safeAdd(
        domain.successfulPublicationCount,
        observation.successfulRoutePublicationCount,
        'lookup_scale_out_observation_invalid'
      );
    }

    const previousByDomain = new Map<string, HydratedForecastRow>();
    for (const row of rawPrevious) {
      const lookupCapacityDomainId = safeId(row.projection_key, 'lookup_scale_out_state_invalid');
      if (previousByDomain.has(lookupCapacityDomainId)) {
        throw new Error('lookup_scale_out_state_invalid');
      }
      const payload = parseForecastPayload(row.payload_json);
      let reflectedOperationId: string | null = row.linked_operation_id ?? null;
      let requestedOperationStatus: string | null = row.linked_operation_status ?? null;
      let requestedOperationErrorCode: string | null = row.linked_operation_error_code ?? null;
      if (row.source_operation_id === null && payload.capacityRequestIdempotencyKey !== null) {
        const adoptedOp = await session
          .prepare(
            `SELECT operation_id, status, last_error_code
               FROM control_operations
              WHERE environment_id = ?
                AND operation_kind = 'provision_shard'
                AND idempotency_key = ?`
          )
          .bind(environmentId, payload.capacityRequestIdempotencyKey)
          .first<{ operation_id: string; status: string; last_error_code: string | null }>();
        if (adoptedOp) {
          reflectedOperationId = adoptedOp.operation_id;
          requestedOperationStatus = adoptedOp.status;
          requestedOperationErrorCode = adoptedOp.last_error_code;
        }
      }
      const effectiveOperationId = row.source_operation_id ?? reflectedOperationId;
      let requestedLookupShardStatus: string | null = null;
      if (effectiveOperationId !== null) {
        const shardRow = await session
          .prepare(
            `SELECT lookup_shard.status
               FROM control_resources desired
               JOIN control_lookup_shards lookup_shard
                 ON lookup_shard.environment_id = desired.environment_id
                AND lookup_shard.desired_resource_id = desired.resource_id
              WHERE desired.environment_id = ?
                AND desired.origin_operation_id = ?
              ORDER BY lookup_shard.lookup_shard_id
              LIMIT 1`
          )
          .bind(environmentId, effectiveOperationId)
          .first<{ status: string }>();
        requestedLookupShardStatus = shardRow?.status ?? null;
      }
      previousByDomain.set(lookupCapacityDomainId, {
        lookup_capacity_domain_id: lookupCapacityDomainId,
        decision_generation: integer(row.generation, 0, 'lookup_scale_out_state_invalid'),
        decision_state: row.status,
        requested_operation_id: row.source_operation_id,
        reflected_operation_id: reflectedOperationId,
        requested_operation_status: requestedOperationStatus,
        requested_operation_error_code: requestedOperationErrorCode,
        requested_lookup_shard_status: requestedLookupShardStatus,
        raw_payload_json: row.payload_json,
        payload,
      });
    }

    const views: ControlLookupScaleOutForecastView[] = [];
    const upserts: D1PreparedStatement[] = [];
    let capacityRequest: LookupScaleOutCapacityRequest | null = null;
    for (const partition of [...domains.values()].sort((left, right) =>
      left.lookupCapacityDomainId.localeCompare(right.lookupCapacityDomainId)
    )) {
      const prior = previousByDomain.get(partition.lookupCapacityDomainId);
      const samePolicy = prior && prior.payload.policyGeneration === policyGeneration;
      const plan = planLookupScaleOut({
        observedAt: input.observedAt,
        observedActiveRouteCount: partition.activeRouteCount,
        observedSuccessfulPublicationCount: partition.successfulPublicationCount,
        previousObservedAt: samePolicy ? prior.payload.observedAt : null,
        previousSuccessfulPublicationCount: samePolicy
          ? prior.payload.observedSuccessfulPublicationCount
          : null,
        previousEwmaRateMicrorowsPerSecond: samePolicy
          ? prior.payload.ewmaRateMicrorowsPerSecond
          : null,
        forecastHorizonSeconds,
        ewmaAlphaBps,
        headroomBps,
        targetActiveRouteCountPerUnit: targetActiveRouteCount,
        capacityWeightMilliunits: partition.capacityWeightMilliunits,
        capacityUnitCount: partition.capacityUnitCount,
      });
      const linkedOperationId =
        prior?.requested_operation_id ?? prior?.reflected_operation_id ?? null;
      const linkedOperationStatus = prior?.requested_operation_status ?? null;
      if (linkedOperationId !== null && linkedOperationStatus === null) {
        throw new Error('lookup_scale_out_operation_state_missing');
      }
      const linkedOperationInFlight =
        linkedOperationId !== null &&
        ['queued', 'running', 'waiting_retry'].includes(linkedOperationStatus ?? '');
      const linkedOperationTerminalFailure =
        linkedOperationId !== null &&
        (linkedOperationStatus === 'blocked' || linkedOperationStatus === 'canceled');
      const linkedOperationSucceeded =
        linkedOperationId !== null && linkedOperationStatus === 'succeeded';
      const linkedCapacityReflected =
        linkedOperationSucceeded && prior?.requested_lookup_shard_status === 'active';
      if (
        linkedOperationId !== null &&
        !linkedOperationInFlight &&
        !linkedOperationTerminalFailure &&
        !linkedOperationSucceeded
      ) {
        throw new Error('lookup_scale_out_operation_state_invalid');
      }
      const linkedCapacityReflectionMissing = linkedOperationSucceeded && !linkedCapacityReflected;
      const retainLinkedOperation =
        linkedOperationInFlight ||
        linkedOperationTerminalFailure ||
        linkedCapacityReflectionMissing;
      const reuseUnlinkedBlockedDecision =
        linkedOperationId === null &&
        plan.shouldProvision &&
        samePolicy &&
        prior?.decision_state === 'blocked' &&
        prior.payload.capacityUnitCount === partition.capacityUnitCount;
      const reuseUnlinkedPendingDecision =
        linkedOperationId === null &&
        plan.shouldProvision &&
        samePolicy &&
        prior?.decision_state === 'provisioning' &&
        prior.payload.capacityUnitCount === partition.capacityUnitCount;
      const reuseDecision =
        retainLinkedOperation || reuseUnlinkedBlockedDecision || reuseUnlinkedPendingDecision;
      const linkedOperationErrorCode = linkedOperationTerminalFailure
        ? (prior?.requested_operation_error_code ??
          prior?.payload.lastErrorCode ??
          'lookup_scale_out_capacity_operation_blocked')
        : linkedCapacityReflectionMissing
          ? 'lookup_scale_out_capacity_reflection_missing'
          : reuseUnlinkedBlockedDecision
            ? (prior?.payload.lastErrorCode ?? 'lookup_scale_out_capacity_request_blocked')
            : null;
      const priorDecisionGeneration = prior ? prior.decision_generation : 0;
      const decisionGeneration = reuseDecision
        ? priorDecisionGeneration
        : plan.shouldProvision
          ? priorDecisionGeneration + 1
          : priorDecisionGeneration;
      const status: ControlLookupScaleOutForecastView['status'] = retainLinkedOperation
        ? linkedOperationTerminalFailure || linkedCapacityReflectionMissing
          ? 'blocked'
          : 'provisioning'
        : reuseUnlinkedBlockedDecision
          ? 'blocked'
          : plan.shouldProvision
            ? 'provisioning'
            : plan.hasRateSample
              ? 'stable'
              : 'warming';
      const capacityRequestIdempotencyKey = plan.shouldProvision
        ? reuseDecision && prior?.payload.capacityRequestIdempotencyKey
          ? safeId(
              prior.payload.capacityRequestIdempotencyKey,
              'lookup_scale_out_idempotency_key_invalid'
            )
          : await idempotencyKey({
              lookupCapacityDomainId: partition.lookupCapacityDomainId,
              policyGeneration,
              decisionGeneration,
            })
        : null;
      const snapshotDigest = await digest({
        observedAt: input.observedAt,
        lookupCapacityDomainId: partition.lookupCapacityDomainId,
        residencyPolicyId: partition.residencyPolicyId,
        residencyPartition: partition.residencyPartition,
        activeRouteCount: partition.activeRouteCount,
        successfulPublicationCount: partition.successfulPublicationCount,
        capacityWeightMilliunits: partition.capacityWeightMilliunits,
        capacityUnitCount: partition.capacityUnitCount,
      });
      const requestedOperationId = retainLinkedOperation ? linkedOperationId : null;
      const lastErrorCode = status === 'blocked' ? linkedOperationErrorCode : null;
      if (prior) {
        const strictlyNewer = input.observedAt > prior.payload.observedAt;
        const exactSameReplay =
          input.observedAt === prior.payload.observedAt &&
          snapshotDigest === prior.payload.snapshotDigest &&
          status === prior.decision_state &&
          (requestedOperationId ?? '') === (prior.requested_operation_id ?? '');
        if (!strictlyNewer && !exactSameReplay) {
          throw new Error('lookup_scale_out_observation_stale');
        }
      }
      const nextPayload: ForecastPayload = {
        residencyPolicyId: partition.residencyPolicyId,
        residencyPartition: partition.residencyPartition,
        policyGeneration,
        observedAt: input.observedAt,
        observedActiveRouteCount: partition.activeRouteCount,
        observedSuccessfulPublicationCount: partition.successfulPublicationCount,
        sampleIntervalSeconds: plan.sampleIntervalSeconds,
        sampleRateMicrorowsPerSecond: plan.sampleRateMicrorowsPerSecond,
        ewmaRateMicrorowsPerSecond: plan.ewmaRateMicrorowsPerSecond,
        forecastHorizonSeconds,
        forecastNewRouteCount: plan.forecastNewRouteCount,
        projectedActiveRouteCount: plan.projectedActiveRouteCount,
        usableCapacityRouteCount: plan.usableCapacityRouteCount,
        capacityUnitCount: partition.capacityUnitCount,
        snapshotDigest,
        capacityRequestIdempotencyKey,
        lastErrorCode,
      };
      upserts.push(
        session
          .prepare(
            `INSERT INTO control_governance_projections (
               environment_id, projection_kind, projection_key, status,
               generation, source_operation_id, source_updated_at,
               payload_json, created_at, updated_at
             ) VALUES (?, 'lookup_scale_out_forecast', ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(environment_id, projection_kind, projection_key) DO UPDATE SET
               status = excluded.status,
               generation = excluded.generation,
               source_operation_id = excluded.source_operation_id,
               source_updated_at = excluded.source_updated_at,
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at
             WHERE excluded.source_updated_at > control_governance_projections.source_updated_at
                OR (
                  excluded.source_updated_at = control_governance_projections.source_updated_at
                  AND control_governance_projections.payload_json = ?
                  AND excluded.status = control_governance_projections.status
                  AND COALESCE(excluded.source_operation_id, '') =
                      COALESCE(control_governance_projections.source_operation_id, '')
                )`
          )
          .bind(
            environmentId,
            partition.lookupCapacityDomainId,
            status,
            decisionGeneration,
            requestedOperationId,
            input.observedAt,
            JSON.stringify(nextPayload),
            now,
            now,
            prior ? prior.raw_payload_json : ''
          )
      );
      const view: ControlLookupScaleOutForecastView = {
        lookupCapacityDomainId: partition.lookupCapacityDomainId,
        residencyPolicyId: partition.residencyPolicyId,
        residencyPartition: partition.residencyPartition,
        status,
        observedAt: input.observedAt,
        observedActiveRouteCount: partition.activeRouteCount,
        observedSuccessfulPublicationCount: partition.successfulPublicationCount,
        sampleIntervalSeconds: plan.sampleIntervalSeconds,
        sampleRateMicrorowsPerSecond: plan.sampleRateMicrorowsPerSecond,
        ewmaRateMicrorowsPerSecond: plan.ewmaRateMicrorowsPerSecond,
        forecastHorizonSeconds,
        forecastNewRouteCount: plan.forecastNewRouteCount,
        projectedActiveRouteCount: plan.projectedActiveRouteCount,
        usableCapacityRouteCount: plan.usableCapacityRouteCount,
        capacityUnitCount: partition.capacityUnitCount,
        additionalUnitsRequired: plan.additionalUnitsRequired,
        decisionGeneration,
        requestedOperationId,
        lastErrorCode,
      };
      views.push(view);
      if (
        plan.shouldProvision &&
        status === 'provisioning' &&
        !requestedOperationId &&
        !capacityRequest
      ) {
        capacityRequest = {
          lookupCapacityDomainId: partition.lookupCapacityDomainId,
          residencyPolicyId: partition.residencyPolicyId,
          residencyPartition: partition.residencyPartition,
          idempotencyKey: safeId(
            capacityRequestIdempotencyKey,
            'lookup_scale_out_idempotency_key_invalid'
          ),
          decisionGeneration,
        };
      }
    }
    const persisted = await session.batch(upserts);
    if (persisted.some((result) => (result.meta.changes ?? 0) !== 1)) {
      throw new Error('lookup_scale_out_observation_stale');
    }
    return { views, capacityRequest };
  }

  async reconcileProvisioningOperations(): Promise<LookupScaleOutReconciliationResult> {
    const session = primary(this.db);
    const [unlinkedResult, candidateResult] = await Promise.all([
      session
        .prepare(
          `SELECT environment_id, projection_key, status, generation,
                  source_operation_id, source_updated_at, payload_json
             FROM control_governance_projections
            WHERE projection_kind = 'lookup_scale_out_forecast'
              AND status = 'provisioning'
              AND source_operation_id IS NULL
            ORDER BY updated_at, environment_id, projection_key
            LIMIT 8`
        )
        .bind()
        .all<RawProjectionRow>(),
      session
        .prepare(
          `SELECT forecast.environment_id, forecast.projection_key, forecast.status,
                  forecast.generation, forecast.source_operation_id,
                  forecast.source_updated_at, forecast.payload_json,
                  operation.status AS linked_operation_status,
                  operation.last_error_code AS linked_operation_error_code,
                  environment.resource_policy_json
             FROM control_governance_projections forecast
             JOIN control_operations operation
               ON operation.environment_id = forecast.environment_id
              AND operation.operation_id = forecast.source_operation_id
              AND operation.operation_kind = 'provision_shard'
             JOIN control_environments environment
               ON environment.environment_id = forecast.environment_id
            WHERE forecast.projection_kind = 'lookup_scale_out_forecast'
              AND forecast.status = 'provisioning'
              AND forecast.source_operation_id IS NOT NULL
              AND operation.status IN ('succeeded', 'blocked', 'canceled')
            ORDER BY forecast.updated_at, forecast.environment_id, forecast.projection_key
            LIMIT 8`
        )
        .bind()
        .all<RawProjectionRow>(),
    ]);
    const pendingCapacityRequests: Array<
      LookupScaleOutCapacityRequest & { environmentId: string }
    > = [];
    for (const row of unlinkedResult.results) {
      const payload = parseForecastPayload(row.payload_json);
      if (payload.capacityRequestIdempotencyKey === null) continue;
      pendingCapacityRequests.push({
        environmentId: safeId(row.environment_id, 'lookup_scale_out_environment_invalid'),
        lookupCapacityDomainId: safeId(row.projection_key, 'lookup_scale_out_state_invalid'),
        residencyPolicyId: payload.residencyPolicyId,
        residencyPartition: payload.residencyPartition,
        idempotencyKey: payload.capacityRequestIdempotencyKey,
        decisionGeneration: integer(row.generation, 0, 'lookup_scale_out_state_invalid'),
      });
    }
    const candidates = candidateResult.results;
    if (candidates.length === 0) {
      return { settledCount: 0, blockedCount: 0, capacityRequests: pendingCapacityRequests };
    }

    const capacityResults = await session.batch<ProvisioningCapacityRow>(
      candidates.map((candidate) =>
        session
          .prepare(
            `SELECT COUNT(*) AS capacity_unit_count,
                    COALESCE(SUM(CAST(ROUND(shard.capacity_weight * ?) AS INTEGER)), 0)
                      AS capacity_weight_milliunits,
                    COALESCE(SUM(CASE
                      WHEN desired.origin_operation_id = ? AND shard.status = 'active' THEN 1
                      ELSE 0
                    END), 0) AS reflected_target_count
               FROM control_lookup_shards shard
               JOIN control_resources desired
                 ON desired.environment_id = shard.environment_id
                AND desired.resource_id = shard.desired_resource_id
               JOIN control_residency_partitions residency
                 ON residency.environment_id = shard.environment_id
                AND residency.residency_policy_id = shard.residency_policy_id
                AND residency.residency_partition = shard.residency_partition
              WHERE shard.environment_id = ?
                AND shard.status IN ('requested', 'provisioning', 'ready', 'active')
                AND shard.lookup_capacity_domain_id = ?`
          )
          .bind(
            CAPACITY_WEIGHT_SCALE,
            candidate.source_operation_id,
            candidate.environment_id,
            candidate.projection_key
          )
      )
    );

    const now = this.now();
    const updates: Array<{
      statement: D1PreparedStatement;
      outcome: 'settled' | 'blocked' | 'request';
      request?: LookupScaleOutCapacityRequest & { environmentId: string };
    }> = [];
    for (const [index, candidate] of candidates.entries()) {
      const environmentId = safeId(
        candidate.environment_id,
        'lookup_scale_out_environment_invalid'
      );
      const lookupCapacityDomainId = safeId(
        candidate.projection_key,
        'lookup_scale_out_state_invalid'
      );
      const payload = parseForecastPayload(candidate.payload_json);
      const { residencyPolicyId, residencyPartition, policyGeneration } = payload;
      const operationId = safeId(
        candidate.source_operation_id,
        'lookup_scale_out_operation_invalid'
      );
      const decisionGeneration = integer(candidate.generation, 0, 'lookup_scale_out_state_invalid');
      const capacity = capacityResults[index]?.results[0];
      if (!capacity) throw new Error('lookup_scale_out_capacity_invalid');
      const capacityUnitCount = integer(
        capacity.capacity_unit_count,
        0,
        'lookup_scale_out_capacity_invalid'
      );
      const capacityWeightMilliunits = integer(
        capacity.capacity_weight_milliunits,
        0,
        'lookup_scale_out_capacity_invalid'
      );
      const reflectedTargetCount = integer(
        capacity.reflected_target_count,
        0,
        'lookup_scale_out_capacity_invalid'
      );
      const policy = parsePolicy(candidate.resource_policy_json ?? '{}');
      const usablePerStandardUnit = Math.floor(
        safeProduct(
          policy.targetActiveRouteCount,
          10_000 - policy.headroomBps,
          'lookup_scale_out_capacity_invalid'
        ) / 10_000
      );
      const usableCapacityRouteCount = Math.floor(
        safeProduct(
          usablePerStandardUnit,
          capacityWeightMilliunits,
          'lookup_scale_out_capacity_invalid'
        ) / CAPACITY_WEIGHT_SCALE
      );

      const terminalFailure =
        candidate.linked_operation_status === 'blocked' ||
        candidate.linked_operation_status === 'canceled';
      if (terminalFailure || reflectedTargetCount === 0) {
        const errorCode = terminalFailure
          ? candidate.linked_operation_error_code &&
            SAFE_ID.test(candidate.linked_operation_error_code)
            ? candidate.linked_operation_error_code
            : 'lookup_scale_out_capacity_operation_blocked'
          : 'lookup_scale_out_capacity_reflection_missing';
        const nextPayloadJson = JSON.stringify({
          ...payload,
          capacityUnitCount,
          usableCapacityRouteCount,
          lastErrorCode: errorCode,
        });
        updates.push({
          outcome: 'blocked',
          statement: session
            .prepare(
              `UPDATE control_governance_projections
                  SET status = 'blocked', payload_json = ?, updated_at = ?
                WHERE environment_id = ?
                  AND projection_kind = 'lookup_scale_out_forecast'
                  AND projection_key = ?
                  AND generation = ?
                  AND status = 'provisioning'
                  AND source_operation_id = ?
                  AND payload_json = ?`
            )
            .bind(
              nextPayloadJson,
              now,
              environmentId,
              lookupCapacityDomainId,
              decisionGeneration,
              operationId,
              candidate.payload_json
            ),
        });
        continue;
      }

      const projectedActiveRouteCount = integer(
        payload.projectedActiveRouteCount,
        0,
        'lookup_scale_out_forecast_overflow'
      );
      if (projectedActiveRouteCount <= usableCapacityRouteCount) {
        const nextPayloadJson = JSON.stringify({
          ...payload,
          capacityUnitCount,
          usableCapacityRouteCount,
          capacityRequestIdempotencyKey: null,
          lastErrorCode: null,
        });
        updates.push({
          outcome: 'settled',
          statement: session
            .prepare(
              `UPDATE control_governance_projections
                  SET status = 'stable',
                      source_operation_id = NULL,
                      payload_json = ?,
                      updated_at = ?
                WHERE environment_id = ?
                  AND projection_kind = 'lookup_scale_out_forecast'
                  AND projection_key = ?
                  AND generation = ?
                  AND status = 'provisioning'
                  AND source_operation_id = ?
                  AND payload_json = ?`
            )
            .bind(
              nextPayloadJson,
              now,
              environmentId,
              lookupCapacityDomainId,
              decisionGeneration,
              operationId,
              candidate.payload_json
            ),
        });
        continue;
      }

      const nextDecisionGeneration = decisionGeneration + 1;
      const nextIdempotencyKey = await idempotencyKey({
        lookupCapacityDomainId,
        policyGeneration,
        decisionGeneration: nextDecisionGeneration,
      });
      const request = {
        environmentId,
        lookupCapacityDomainId,
        residencyPolicyId,
        residencyPartition,
        idempotencyKey: nextIdempotencyKey,
        decisionGeneration: nextDecisionGeneration,
      };
      const nextPayloadJson = JSON.stringify({
        ...payload,
        capacityUnitCount,
        usableCapacityRouteCount,
        capacityRequestIdempotencyKey: nextIdempotencyKey,
        lastErrorCode: null,
      });
      updates.push({
        outcome: 'request',
        request,
        statement: session
          .prepare(
            `UPDATE control_governance_projections
                SET generation = ?,
                    source_operation_id = NULL,
                    payload_json = ?,
                    updated_at = ?
              WHERE environment_id = ?
                AND projection_kind = 'lookup_scale_out_forecast'
                AND projection_key = ?
                AND generation = ?
                AND status = 'provisioning'
                AND source_operation_id = ?
                AND payload_json = ?`
          )
          .bind(
            nextDecisionGeneration,
            nextPayloadJson,
            now,
            environmentId,
            lookupCapacityDomainId,
            decisionGeneration,
            operationId,
            candidate.payload_json
          ),
      });
    }

    const results = await session.batch(updates.map((update) => update.statement));
    const applied = updates.filter((_update, index) => (results[index]?.meta.changes ?? 0) === 1);
    return {
      settledCount: applied.filter((update) => update.outcome === 'settled').length,
      blockedCount: applied.filter((update) => update.outcome === 'blocked').length,
      capacityRequests: [
        ...pendingCapacityRequests,
        ...applied.flatMap((update) =>
          update.outcome === 'request' && update.request ? [update.request] : []
        ),
      ],
    };
  }

  async recordProvisioningOperation(
    environmentIdValue: string,
    request: LookupScaleOutCapacityRequest,
    operationIdValue: string,
    operationStatus = 'running',
    operationErrorCode: string | null = null
  ): Promise<void> {
    const environmentId = safeId(environmentIdValue, 'lookup_scale_out_environment_invalid');
    const operationId = safeId(operationIdValue, 'lookup_scale_out_operation_invalid');
    if (
      !['queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled'].includes(
        operationStatus
      )
    ) {
      throw new Error('lookup_scale_out_operation_state_invalid');
    }
    const blocked = operationStatus === 'blocked' || operationStatus === 'canceled';
    const errorCode = blocked
      ? operationErrorCode && SAFE_ID.test(operationErrorCode)
        ? operationErrorCode
        : 'lookup_scale_out_capacity_operation_blocked'
      : null;
    const decisionState = blocked ? 'blocked' : 'provisioning';
    const session = primary(this.db);
    const existing = await session
      .prepare(
        `SELECT status, source_operation_id, payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND (
              status = 'provisioning'
              OR (source_operation_id = ? AND status = ?)
            )`
      )
      .bind(
        environmentId,
        request.lookupCapacityDomainId,
        request.decisionGeneration,
        operationId,
        decisionState
      )
      .first<{ status: string; source_operation_id: string | null; payload_json: string }>();
    if (!existing) {
      throw new Error('lookup_scale_out_decision_stale');
    }
    const payload = parseForecastPayload(existing.payload_json);
    const nextPayloadJson = JSON.stringify({
      ...payload,
      lastErrorCode: errorCode,
    });
    const result = await session
      .prepare(
        `UPDATE control_governance_projections
            SET source_operation_id = ?,
                status = ?,
                payload_json = ?,
                updated_at = ?
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND payload_json = ?
            AND (
              status = 'provisioning'
              OR (source_operation_id = ? AND status = ?)
            )`
      )
      .bind(
        operationId,
        decisionState,
        nextPayloadJson,
        this.now(),
        environmentId,
        request.lookupCapacityDomainId,
        request.decisionGeneration,
        existing.payload_json,
        operationId,
        decisionState
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('lookup_scale_out_decision_stale');
    }
  }

  async recordCapacityRequestRetry(
    environmentIdValue: string,
    request: LookupScaleOutCapacityRequest,
    errorCode: string
  ): Promise<void> {
    const environmentId = safeId(environmentIdValue, 'lookup_scale_out_environment_invalid');
    const code = safeId(errorCode, 'lookup_scale_out_error_code_invalid');
    const session = primary(this.db);
    const existing = await session
      .prepare(
        `SELECT payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND status = 'provisioning'
            AND source_operation_id IS NULL`
      )
      .bind(environmentId, request.lookupCapacityDomainId, request.decisionGeneration)
      .first<{ payload_json: string }>();
    if (!existing) return;
    const payload = parseForecastPayload(existing.payload_json);
    const nextPayloadJson = JSON.stringify({
      ...payload,
      lastErrorCode: code,
    });
    await session
      .prepare(
        `UPDATE control_governance_projections
            SET status = 'provisioning', payload_json = ?, updated_at = ?
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND status = 'provisioning'
            AND source_operation_id IS NULL
            AND payload_json = ?`
      )
      .bind(
        nextPayloadJson,
        this.now(),
        environmentId,
        request.lookupCapacityDomainId,
        request.decisionGeneration,
        existing.payload_json
      )
      .run();
  }

  async blockCapacityRequest(
    environmentIdValue: string,
    request: LookupScaleOutCapacityRequest,
    errorCode: string
  ): Promise<void> {
    const environmentId = safeId(environmentIdValue, 'lookup_scale_out_environment_invalid');
    const code = safeId(errorCode, 'lookup_scale_out_error_code_invalid');
    const session = primary(this.db);
    const existing = await session
      .prepare(
        `SELECT payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND status = 'provisioning'
            AND source_operation_id IS NULL`
      )
      .bind(environmentId, request.lookupCapacityDomainId, request.decisionGeneration)
      .first<{ payload_json: string }>();
    if (!existing) {
      throw new Error('lookup_scale_out_decision_stale');
    }
    const payload = parseForecastPayload(existing.payload_json);
    const nextPayloadJson = JSON.stringify({
      ...payload,
      lastErrorCode: code,
    });
    const result = await session
      .prepare(
        `UPDATE control_governance_projections
            SET status = 'blocked', payload_json = ?, updated_at = ?
          WHERE environment_id = ?
            AND projection_kind = 'lookup_scale_out_forecast'
            AND projection_key = ?
            AND generation = ?
            AND status = 'provisioning'
            AND source_operation_id IS NULL
            AND payload_json = ?`
      )
      .bind(
        nextPayloadJson,
        this.now(),
        environmentId,
        request.lookupCapacityDomainId,
        request.decisionGeneration,
        existing.payload_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('lookup_scale_out_decision_stale');
    }
  }
}
