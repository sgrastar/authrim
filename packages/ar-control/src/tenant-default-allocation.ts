import {
  assertControlPlaneRecordIsSecretFree,
  type ControlTenantDefaultRouteAllocation,
  type ControlTenantDefaultRouteReservationRequest,
} from '@authrim/ar-lib-core/control-plane';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_PARTITION = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const RESERVATION_TTL_SECONDS = 900;

interface AllocationRow {
  allocation_id: string;
  environment_id: string;
  tenant_id: string;
  residency_policy_id: string;
  residency_partition: string;
  shard_id: string;
  reservation_state: 'reserved' | 'committed' | 'released';
  idempotency_key: string;
  route_generation: number | string;
  binding_ref: string;
  provider_resource_id: string;
  deterministic_name: string;
  allocation_scope: 'shared_pool' | 'tenant_exclusive';
  owner_tenant_id: string | null;
  assignment_generation: number | string;
}

function requiredId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function parseReservation(input: unknown): ControlTenantDefaultRouteReservationRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_tenant_default_route_reservation');
  }
  const value = input as Record<string, unknown>;
  const keys = ['tenantId', 'residencyPolicyId', 'residencyPartition', 'idempotencyKey'];
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error('invalid_tenant_default_route_reservation');
  }
  if (
    typeof value.residencyPartition !== 'string' ||
    !SAFE_PARTITION.test(value.residencyPartition)
  ) {
    throw new Error('invalid_residency_partition');
  }
  return {
    tenantId: requiredId(value.tenantId, 'invalid_tenant_id'),
    residencyPolicyId: requiredId(value.residencyPolicyId, 'invalid_residency_policy_id'),
    residencyPartition: value.residencyPartition,
    idempotencyKey: requiredId(value.idempotencyKey, 'invalid_idempotency_key'),
  };
}

function routeGeneration(row: AllocationRow): number {
  const value =
    typeof row.route_generation === 'number' ? row.route_generation : Number(row.route_generation);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('control_tenant_default_allocation_invalid');
  }
  return value;
}

function assignmentGeneration(row: AllocationRow): number {
  const value =
    typeof row.assignment_generation === 'number'
      ? row.assignment_generation
      : Number(row.assignment_generation);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('control_tenant_default_allocation_invalid');
  }
  return value;
}

function allocation(row: AllocationRow): ControlTenantDefaultRouteAllocation {
  const result: ControlTenantDefaultRouteAllocation = {
    allocationId: row.allocation_id,
    tenantId: row.tenant_id,
    state: row.reservation_state,
    target: {
      shardId: row.shard_id,
      dataRole: 'tenant_core/default',
      residencyPolicyId: row.residency_policy_id,
      residencyPartition: row.residency_partition,
      routeGeneration: routeGeneration(row),
      bindingRef: row.binding_ref,
      databaseId: row.provider_resource_id,
      databaseName: row.deterministic_name,
      allocationScope: row.allocation_scope,
      ownerTenantId: row.owner_tenant_id,
      assignmentGeneration: assignmentGeneration(row),
    },
  };
  assertControlPlaneRecordIsSecretFree(result);
  return result;
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const ELIGIBLE_DEFAULT_SHARD_FROM_SQL = `
  FROM control_tenant_shards shard
  JOIN control_tenant_shard_assignments assignment
    ON assignment.environment_id = shard.environment_id
   AND assignment.record_kind = 'shard_assignment'
   AND assignment.tenant_id = ?
   AND assignment.data_role = 'tenant_core/default'
   AND (assignment.residency_policy_id IS NULL OR assignment.residency_policy_id = shard.residency_policy_id)
   AND assignment.residency_partition = shard.residency_partition
   AND assignment.shard_id = shard.shard_id
   AND assignment.state = 'active'
  JOIN control_tenant_shard_assignments policy
    ON policy.environment_id = assignment.environment_id
   AND policy.record_kind = 'placement_policy'
   AND policy.tenant_id = assignment.tenant_id
 WHERE shard.environment_id = ? AND shard.data_role = 'tenant_core/default'
   AND shard.residency_policy_id = ? AND shard.residency_partition = ?
   AND shard.status = 'active'
   AND shard.capacity_initialized = 1
   AND shard.health_status = 'healthy'
   AND shard.allocation_status IN ('open', 'soft_closed')
   AND shard.allocated_account_count < shard.target_account_count
   AND policy.state IN ('provisioning', 'active', 'migrating')
   AND (
     (policy.isolation_policy = 'shared_pool'
      AND shard.isolation_mode = 'shared_pool'
      AND shard.owner_tenant_id IS NULL) OR
     (policy.isolation_policy = 'tenant_exclusive'
      AND shard.isolation_mode = 'dedicated_tenant'
      AND shard.owner_tenant_id = policy.tenant_id)
   )
   AND NOT EXISTS (
     SELECT 1 FROM control_operation_targets qt
      WHERE qt.environment_id = shard.environment_id
        AND qt.target_kind = 'shard_quarantine'
        AND qt.subject_id = shard.shard_id
        AND qt.status NOT IN ('released', 'cleaned', 'aborted')
   )
   AND NOT EXISTS (
     SELECT 1 FROM control_disaster_recovery_operations dr
      WHERE dr.environment_id = assignment.environment_id
        AND dr.tenant_id = assignment.tenant_id
        AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
   )
 ORDER BY CASE WHEN shard.allocation_status = 'open' THEN 0 ELSE 1 END,
          (1.0 * shard.allocated_account_count / shard.target_account_count),
          shard.allocated_account_count,
          shard.shard_id
 LIMIT 1`;

export class TenantDefaultAllocationService {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number
  ) {}

  private get(environmentId: string, column: 'allocation_id' | 'idempotency_key', value: string) {
    return this.db
      .prepare(
        `SELECT allocation.allocation_id, allocation.environment_id, allocation.tenant_id,
                shard.residency_policy_id, allocation.residency_partition,
                allocation.shard_id, allocation.reservation_state,
                allocation.idempotency_key, allocation.route_generation, shard.binding_ref,
                resource.provider_resource_id, resource.deterministic_name,
                CASE
                  WHEN shard.isolation_mode = 'dedicated_tenant' THEN 'tenant_exclusive'
                  ELSE 'shared_pool'
                END AS allocation_scope,
                shard.owner_tenant_id, assignment.assignment_generation
           FROM control_tenant_allocations allocation
           JOIN control_tenant_shards shard
             ON shard.shard_id = allocation.shard_id
            AND shard.environment_id = allocation.environment_id
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = allocation.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = allocation.tenant_id
           JOIN control_tenant_shard_assignments assignment
             ON assignment.environment_id = allocation.environment_id
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = allocation.tenant_id
            AND assignment.data_role = 'tenant_core/default'
            AND (assignment.residency_policy_id IS NULL OR assignment.residency_policy_id = shard.residency_policy_id)
            AND assignment.residency_partition = allocation.residency_partition
            AND assignment.shard_id = allocation.shard_id
            AND assignment.state = 'active'
           JOIN control_resources resource
             ON resource.resource_id = shard.desired_resource_id
            AND resource.environment_id = shard.environment_id
            AND resource.resource_class = 'managed'
            AND resource.provider_resource_id IS NOT NULL
            AND (resource.observed_state IS NULL OR resource.observed_state = 'present')
          WHERE allocation.environment_id = ?
            AND allocation.allocation_kind = 'tenant_default'
            AND allocation.${column} = ?
            AND allocation.reservation_state IN ('reserved', 'committed', 'released')
            AND policy.state IN ('provisioning', 'active', 'migrating')
            AND shard.data_role = 'tenant_core/default'
            AND shard.residency_partition = allocation.residency_partition
            AND shard.generation = allocation.route_generation
            AND (
              (policy.isolation_policy = 'shared_pool'
               AND shard.isolation_mode = 'shared_pool' AND shard.owner_tenant_id IS NULL) OR
              (policy.isolation_policy = 'tenant_exclusive'
               AND shard.isolation_mode = 'dedicated_tenant'
               AND shard.owner_tenant_id = allocation.tenant_id)
            )`
      )
      .bind(environmentId, value)
      .first<AllocationRow>();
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

  async reserve(
    input: unknown,
    environmentId: string
  ): Promise<ControlTenantDefaultRouteAllocation> {
    const safeEnvironmentId = requiredId(environmentId, 'invalid_environment_id');
    const request = parseReservation(input);
    await this.assertNoActiveDisasterRecovery(safeEnvironmentId, request.tenantId);

    const id = await digest(
      [
        safeEnvironmentId,
        request.tenantId,
        request.residencyPolicyId,
        request.residencyPartition,
      ].join('\0')
    );
    const allocationId = `tenant_default_${id.slice(0, 32)}`;
    const now = this.now();
    const reservedUntil = now + RESERVATION_TTL_SECONDS;
    const existing = await this.get(safeEnvironmentId, 'idempotency_key', request.idempotencyKey);
    if (existing) {
      if (
        existing.tenant_id !== request.tenantId ||
        existing.residency_policy_id !== request.residencyPolicyId ||
        existing.residency_partition !== request.residencyPartition
      ) {
        throw new Error('control_tenant_default_allocation_idempotency_conflict');
      }
      return allocation(existing);
    }
    const prior = await this.get(safeEnvironmentId, 'allocation_id', allocationId);
    if (prior && prior.reservation_state !== 'released') return allocation(prior);

    const candidateParams = [
      request.tenantId,
      safeEnvironmentId,
      request.residencyPolicyId,
      request.residencyPartition,
    ];

    if (prior) {
      const results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_tenant_allocations
                SET shard_id = (SELECT shard.shard_id ${ELIGIBLE_DEFAULT_SHARD_FROM_SQL}),
                    route_generation = (SELECT shard.generation ${ELIGIBLE_DEFAULT_SHARD_FROM_SQL}),
                    reservation_state = 'reserved',
                    idempotency_key = ?,
                    reserved_until = ?,
                    committed_at = NULL,
                    released_at = NULL,
                    updated_at = ?
              WHERE environment_id = ?
                AND allocation_kind = 'tenant_default'
                AND allocation_id = ?
                AND reservation_state = 'released'
                AND EXISTS (SELECT 1 ${ELIGIBLE_DEFAULT_SHARD_FROM_SQL})`
          )
          .bind(
            ...candidateParams,
            ...candidateParams,
            request.idempotencyKey,
            reservedUntil,
            now,
            safeEnvironmentId,
            allocationId,
            ...candidateParams
          ),
        this.db
          .prepare(
            `UPDATE control_tenant_shards
                SET allocated_account_count = allocated_account_count + 1, updated_at = ?
              WHERE environment_id = ?
                AND shard_id = (
                  SELECT shard_id FROM control_tenant_allocations
                   WHERE allocation_id = ? AND idempotency_key = ?
                     AND reservation_state = 'reserved' AND updated_at = ?
                )`
          )
          .bind(now, safeEnvironmentId, allocationId, request.idempotencyKey, now),
      ]);
      if (results.some((result) => (result.meta.changes ?? 0) !== 1)) {
        throw new Error('control_tenant_default_allocation_capacity_unavailable');
      }
      const reflected = await this.get(safeEnvironmentId, 'allocation_id', allocationId);
      if (!reflected) throw new Error('control_tenant_default_allocation_capacity_unavailable');
      return allocation(reflected);
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_tenant_allocations (
             allocation_id, environment_id, allocation_kind, tenant_id, account_key,
             data_role, residency_partition, shard_id, route_generation, reservation_state,
             idempotency_key, reserved_until, created_at, updated_at
           )
           SELECT ?, ?, 'tenant_default', ?, NULL, 'tenant_core/default', ?,
                  candidate.shard_id, candidate.generation, 'reserved', ?, ?, ?, ?
             FROM (
               SELECT shard.shard_id, shard.generation
               ${ELIGIBLE_DEFAULT_SHARD_FROM_SQL}
             ) candidate
            WHERE 1 = 1
           ON CONFLICT (allocation_id) DO NOTHING`
        )
        .bind(
          allocationId,
          safeEnvironmentId,
          request.tenantId,
          request.residencyPartition,
          request.idempotencyKey,
          reservedUntil,
          now,
          now,
          ...candidateParams
        ),
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET allocated_account_count = allocated_account_count + 1, updated_at = ?
            WHERE environment_id = ?
              AND shard_id = (
                SELECT shard_id FROM control_tenant_allocations
                 WHERE allocation_id = ? AND idempotency_key = ?
                   AND reservation_state = 'reserved' AND updated_at = ?
              )`
        )
        .bind(now, safeEnvironmentId, allocationId, request.idempotencyKey, now),
    ]);
    const reflected = await this.get(safeEnvironmentId, 'allocation_id', allocationId);
    if (!reflected) throw new Error('control_tenant_default_allocation_capacity_unavailable');
    return allocation(reflected);
  }

  async mutate(
    input: unknown,
    environmentId: string,
    action: 'commit' | 'release'
  ): Promise<ControlTenantDefaultRouteAllocation> {
    const safeEnvironmentId = requiredId(environmentId, 'invalid_environment_id');
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('invalid_tenant_default_route_mutation');
    }
    const value = input as Record<string, unknown>;
    if (Object.keys(value).length !== 1 || !Object.hasOwn(value, 'allocationId')) {
      throw new Error('invalid_tenant_default_route_mutation');
    }
    const allocationId = requiredId(value.allocationId, 'invalid_allocation_id');
    const before = await this.get(safeEnvironmentId, 'allocation_id', allocationId);
    if (!before) throw new Error('control_tenant_default_allocation_not_found');
    if (before.reservation_state === 'released' && action === 'commit') {
      throw new Error('control_tenant_default_allocation_released');
    }
    const now = this.now();
    if (action === 'commit' && before.reservation_state === 'reserved') {
      await this.db
        .prepare(
          `UPDATE control_tenant_allocations
              SET reservation_state = 'committed', committed_at = ?, updated_at = ?
            WHERE environment_id = ? AND allocation_kind = 'tenant_default'
              AND allocation_id = ? AND reservation_state = 'reserved'`
        )
        .bind(now, now, safeEnvironmentId, allocationId)
        .run();
    }
    if (action === 'release' && before.reservation_state === 'reserved') {
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_tenant_shards
                SET allocated_account_count = CASE
                      WHEN allocated_account_count > 0 THEN allocated_account_count - 1
                      ELSE 0
                    END,
                    updated_at = ?
              WHERE environment_id = ? AND shard_id = ?
                AND EXISTS (
                  SELECT 1 FROM control_tenant_allocations
                   WHERE environment_id = ? AND allocation_kind = 'tenant_default'
                     AND allocation_id = ? AND reservation_state = 'reserved'
                )`
          )
          .bind(now, safeEnvironmentId, before.shard_id, safeEnvironmentId, allocationId),
        this.db
          .prepare(
            `UPDATE control_tenant_allocations
                SET reservation_state = 'released', released_at = ?, updated_at = ?
              WHERE environment_id = ? AND allocation_kind = 'tenant_default'
                AND allocation_id = ? AND reservation_state = 'reserved'`
          )
          .bind(now, now, safeEnvironmentId, allocationId),
      ]);
    }
    const reflected = await this.get(safeEnvironmentId, 'allocation_id', allocationId);
    if (!reflected) throw new Error('control_tenant_default_allocation_not_found');
    return allocation(reflected);
  }
}
