import type { D1Database } from '@cloudflare/workers-types';
import {
  assertControlPlaneRecordIsSecretFree,
  getTenantDatabaseResourcePrefix,
  type CloudflareD1Database,
  type ControlStorageTopology,
  type ControlStorageTopologyLookupShard,
  type ControlStorageTopologyOperation,
  type ControlStorageTopologyTenant,
  type ControlStorageTopologyTenantShard,
} from '@authrim/ar-lib-core/control-plane';

interface EnvironmentPolicyRow {
  environment_name: string;
  resource_policy_json: string;
  daily_d1_create_used: number;
}

interface TenantRow {
  tenant_id: string;
  isolation_policy: ControlStorageTopologyTenant['isolationPolicy'];
  state: string;
  retired_at: number | null;
  last_error_code: string | null;
  account_count: number;
  assigned_shard_count: number;
}

interface TenantShardRow {
  shard_id: string;
  desired_resource_id: string;
  database_name: string;
  provider_database_id: string | null;
  provisioning_state: string;
  data_role: ControlStorageTopologyTenantShard['dataRole'];
  isolation_mode: 'shared_pool' | 'dedicated_tenant';
  owner_tenant_id: string | null;
  residency_partition: string;
  status: string;
  capacity_initialized: number;
  health_status: string;
  allocation_status: string;
  target_account_count: number;
  allocated_account_count: number;
  capacity_metrics_json: string;
  active_assignment_count: number;
  created_at: number;
  updated_at: number;
}

interface LookupShardRow {
  lookup_shard_id: string;
  desired_resource_id: string;
  database_name: string;
  provider_database_id: string | null;
  residency_partition: string;
  status: ControlStorageTopologyLookupShard['status'];
  capacity_weight: number;
  active_bucket_count: number;
  created_at: number;
  updated_at: number;
}

interface OperationRow {
  operation_id: string;
  tenant_id: string | null;
  data_role: ControlStorageTopologyOperation['dataRole'];
  database_name: string;
  provider_database_id: string | null;
  provisioning_state: ControlStorageTopologyOperation['provisioningState'];
  status: ControlStorageTopologyOperation['status'];
  attempt_count: number;
  last_error_code: string | null;
  decided_at: number;
  create_started_at: number | null;
  ready_at: number | null;
  updated_at: number;
}

interface OperationAggregateRow {
  provisioning_d1_count: number;
  in_flight_operation_count: number;
  blocked_operation_count: number;
}

function integer(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`control_storage_topology_${field}_invalid`);
  }
  return value;
}

function nullableInteger(value: number | null, field: string): number | null {
  return value === null ? null : integer(value, field);
}

function parseResourcePolicy(raw: string): {
  maxConcurrentProvisioning: number;
  maxReadySpares: number;
  maxD1Resources: number;
  dailyD1CreateBudget: number;
  targetAccountCount: number;
} {
  let parsed: Record<string, unknown> = {};
  try {
    const candidate = JSON.parse(raw) as unknown;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    // Fall through to defaults.
  }
  const num = (primary: unknown, fallbackKey: unknown, defaultValue: number): number => {
    if (typeof primary === 'number' && Number.isSafeInteger(primary) && primary >= 0) {
      return primary;
    }
    if (typeof fallbackKey === 'number' && Number.isSafeInteger(fallbackKey) && fallbackKey >= 0) {
      return fallbackKey;
    }
    return defaultValue;
  };
  return {
    maxConcurrentProvisioning: num(parsed.maxConcurrentProvisioning, undefined, 2),
    maxReadySpares: num(parsed.maxReadySpares, undefined, 2),
    maxD1Resources: num(parsed.maxDbResources, parsed.maxD1Resources, 100),
    dailyD1CreateBudget: num(parsed.dailyDbCreateBudget, parsed.dailyD1CreateBudget, 20),
    targetAccountCount: num(parsed.targetAccountCount, undefined, 100000),
  };
}

function mapTenantPolicyState(row: TenantRow): ControlStorageTopologyTenant['policyState'] {
  if (row.state === 'provisioning' || row.state === 'active' || row.state === 'migrating') {
    return row.state;
  }
  return 'retired';
}

function mapTenantShardStatus(row: TenantShardRow): ControlStorageTopologyTenantShard['status'] {
  if (row.provisioning_state === 'deleted') return 'deleted';
  if (row.provisioning_state === 'deleting') return 'deleting';
  if (
    row.status === 'active' &&
    row.capacity_initialized === 1 &&
    row.health_status === 'degraded'
  ) {
    return 'degraded';
  }
  if (row.status === 'draining' || row.status === 'quarantined' || row.status === 'retired') {
    return 'retired';
  }
  return row.status as ControlStorageTopologyTenantShard['status'];
}

function mapTenantShardHealthStatus(
  row: TenantShardRow,
  metrics: Record<string, unknown>
): ControlStorageTopologyTenantShard['healthStatus'] {
  if (row.capacity_initialized !== 1) return null;
  if (metrics.healthStatus === 'warning') return 'warning';
  if (metrics.healthStatus === 'unknown') return 'unknown';
  if (row.health_status === 'healthy') return 'healthy';
  if (row.health_status === 'degraded') return 'degraded';
  if (row.health_status === 'unhealthy') return 'unavailable';
  return 'unknown';
}

function mapTenantShardAllocationStatus(
  row: TenantShardRow
): ControlStorageTopologyTenantShard['allocationStatus'] {
  if (row.capacity_initialized !== 1) return null;
  if (row.allocation_status === 'open') return 'eligible';
  if (row.allocation_status === 'draining') return 'draining';
  if (row.allocation_status === 'soft_closed') return 'full';
  return 'blocked';
}

function mapOperationProvisioningState(
  state: string
): ControlStorageTopologyOperation['provisioningState'] {
  if (state === 'pending' || state === 'provisioning') return 'creating';
  return state as ControlStorageTopologyOperation['provisioningState'];
}

export async function getControlStorageTopology(input: {
  database: D1Database;
  environmentId: string;
  generatedAt: number;
  providerDatabases?: readonly CloudflareD1Database[] | null;
}): Promise<ControlStorageTopology> {
  const budgetDayNamespace = `db_create_budget:${Math.floor(input.generatedAt / 86400)}`;
  const [
    policyResult,
    tenantResult,
    tenantShardResult,
    lookupShardResult,
    operationResult,
    operationAggregateResult,
  ] = await input.database.batch([
    input.database
      .prepare(
        `SELECT environment.environment_name,
                environment.resource_policy_json,
                (SELECT COUNT(*) FROM control_coordination_state reservation
                  WHERE reservation.scope_id = environment.environment_id
                    AND reservation.namespace = ?) AS daily_d1_create_used
           FROM control_environments environment
          WHERE environment.environment_id = ?`
      )
      .bind(budgetDayNamespace, input.environmentId),
    input.database
      .prepare(
        `SELECT placement.tenant_id, placement.isolation_policy, placement.state,
                placement.retired_at, placement.last_error_code,
                (SELECT COUNT(*)
                   FROM control_tenant_allocations allocation
                  WHERE allocation.environment_id = placement.environment_id
                    AND allocation.tenant_id = placement.tenant_id
                    AND allocation.allocation_kind = 'account_route'
                    AND allocation.data_role = 'tenant_core/users'
                    AND allocation.reservation_state = 'committed') AS account_count,
                (SELECT COUNT(*)
                   FROM control_tenant_shard_assignments assignment
                  WHERE assignment.environment_id = placement.environment_id
                    AND assignment.record_kind = 'shard_assignment'
                    AND assignment.tenant_id = placement.tenant_id
                    AND assignment.state = 'active') AS assigned_shard_count
           FROM control_tenant_shard_assignments placement
          WHERE placement.environment_id = ?
            AND placement.record_kind = 'placement_policy'
          ORDER BY placement.tenant_id`
      )
      .bind(input.environmentId),
    input.database
      .prepare(
        `SELECT shard.shard_id, res.resource_id AS desired_resource_id,
                res.deterministic_name AS database_name,
                res.provider_resource_id AS provider_database_id,
                res.provisioning_state,
                shard.data_role, shard.isolation_mode, shard.owner_tenant_id,
                shard.residency_partition, shard.status,
                shard.capacity_initialized, shard.health_status, shard.allocation_status,
                shard.target_account_count, shard.allocated_account_count,
                shard.capacity_metrics_json,
                (SELECT COUNT(*)
                   FROM control_tenant_shard_assignments assignment
                  WHERE assignment.environment_id = shard.environment_id
                    AND assignment.record_kind = 'shard_assignment'
                    AND assignment.shard_id = shard.shard_id
                    AND assignment.state = 'active') AS active_assignment_count,
                shard.created_at, shard.updated_at
           FROM control_tenant_shards shard
           JOIN control_resources res
             ON res.environment_id = shard.environment_id
            AND res.resource_id = shard.desired_resource_id
            AND res.resource_class = 'managed'
          WHERE shard.environment_id = ?
          ORDER BY CASE WHEN shard.isolation_mode = 'dedicated_tenant'
                        THEN 'tenant_exclusive' ELSE 'shared_pool' END,
                   shard.owner_tenant_id, shard.data_role,
                   shard.created_at, shard.shard_id`
      )
      .bind(input.environmentId),
    input.database
      .prepare(
        `SELECT lookup.lookup_shard_id, res.resource_id AS desired_resource_id,
                res.deterministic_name AS database_name,
                res.provider_resource_id AS provider_database_id,
                lookup.residency_partition, lookup.status, lookup.capacity_weight,
                (SELECT COUNT(*)
                   FROM control_lookup_bucket_assignments assignment
                  WHERE assignment.environment_id = lookup.environment_id
                    AND assignment.lookup_shard_id = lookup.lookup_shard_id
                    AND assignment.state = 'active') AS active_bucket_count,
                lookup.created_at, lookup.updated_at
           FROM control_lookup_shards lookup
           JOIN control_resources res
             ON res.environment_id = lookup.environment_id
            AND res.resource_id = lookup.desired_resource_id
            AND res.resource_class = 'managed'
          WHERE lookup.environment_id = ?
          ORDER BY lookup.created_at, lookup.lookup_shard_id`
      )
      .bind(input.environmentId),
    input.database
      .prepare(
        `SELECT operation.operation_id, res.tenant_id,
                CASE WHEN lookup.lookup_shard_id IS NOT NULL THEN 'lookup'
                     ELSE shard.data_role END AS data_role,
                res.deterministic_name AS database_name,
                res.provider_resource_id AS provider_database_id,
                res.provisioning_state, operation.status, operation.attempt_count,
                operation.last_error_code, operation.created_at AS decided_at,
                res.create_started_at,
                CASE WHEN operation.status = 'succeeded' THEN operation.completed_at
                     ELSE NULL END AS ready_at,
                operation.updated_at
           FROM control_operations operation
           JOIN control_resources res
             ON res.environment_id = operation.environment_id
            AND res.origin_operation_id = operation.operation_id
            AND res.resource_class = 'managed'
            AND res.resource_kind IN ('d1', 'relational_db')
           LEFT JOIN control_tenant_shards shard
             ON shard.environment_id = res.environment_id
            AND shard.desired_resource_id = res.resource_id
           LEFT JOIN control_lookup_shards lookup
             ON lookup.environment_id = res.environment_id
            AND lookup.desired_resource_id = res.resource_id
          WHERE operation.environment_id = ? AND operation.operation_kind = 'provision_shard'
          ORDER BY operation.created_at DESC, operation.operation_id DESC
          LIMIT 100`
      )
      .bind(input.environmentId),
    input.database
      .prepare(
        `SELECT
                COUNT(DISTINCT CASE
                  WHEN operation.status IN ('queued', 'running', 'waiting_retry')
                  THEN operation.operation_id
                END) AS provisioning_d1_count,
                COUNT(DISTINCT CASE
                  WHEN operation.status IN ('queued', 'running', 'waiting_retry')
                  THEN operation.operation_id
                END) AS in_flight_operation_count,
                COUNT(DISTINCT CASE WHEN operation.status = 'blocked'
                  THEN operation.operation_id END) AS blocked_operation_count
           FROM control_operations operation
           JOIN control_resources res
             ON res.environment_id = operation.environment_id
            AND res.origin_operation_id = operation.operation_id
            AND res.resource_class = 'managed'
            AND res.resource_kind IN ('d1', 'relational_db')
          WHERE operation.environment_id = ? AND operation.operation_kind = 'provision_shard'`
      )
      .bind(input.environmentId),
  ]);

  const policyRow = (policyResult.results ?? [])[0] as EnvironmentPolicyRow | undefined;
  if (!policyRow) throw new Error('control_storage_topology_policy_missing');
  const parsedPolicy = parseResourcePolicy(policyRow.resource_policy_json);

  const tenants = ((tenantResult.results ?? []) as TenantRow[]).map((row) => ({
    tenantId: row.tenant_id,
    isolationPolicy: row.isolation_policy,
    policyState: mapTenantPolicyState(row),
    accountCount: integer(row.account_count, 'account_count'),
    assignedShardCount: integer(row.assigned_shard_count, 'assigned_shard_count'),
  }));
  const tenantShards = ((tenantShardResult.results ?? []) as TenantShardRow[]).map((row) => {
    let metrics: Record<string, unknown> = {};
    try {
      const candidate = JSON.parse(row.capacity_metrics_json) as unknown;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        metrics = candidate as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed metrics JSON.
    }
    const observedAccountCount =
      row.capacity_initialized === 1 && typeof metrics.observedAccountCount === 'number'
        ? metrics.observedAccountCount
        : null;
    const storageBytes =
      row.capacity_initialized === 1 && typeof metrics.storageBytes === 'number'
        ? metrics.storageBytes
        : null;
    return {
      shardId: row.shard_id,
      desiredResourceId: row.desired_resource_id,
      databaseName: row.database_name,
      providerDatabaseId: row.provider_database_id,
      dataRole: row.data_role,
      allocationScope:
        row.isolation_mode === 'dedicated_tenant'
          ? ('tenant_exclusive' as const)
          : ('shared_pool' as const),
      ownerTenantId: row.owner_tenant_id,
      residencyPartition: row.residency_partition,
      status: mapTenantShardStatus(row),
      healthStatus: mapTenantShardHealthStatus(row, metrics),
      allocationStatus: mapTenantShardAllocationStatus(row),
      targetAccountCount:
        row.capacity_initialized === 1
          ? nullableInteger(row.target_account_count, 'target_account_count')
          : null,
      allocatedAccountCount:
        row.capacity_initialized === 1
          ? nullableInteger(row.allocated_account_count, 'allocated_account_count')
          : null,
      observedAccountCount: nullableInteger(observedAccountCount, 'observed_account_count'),
      storageBytes: nullableInteger(storageBytes, 'storage_bytes'),
      activeAssignmentCount: integer(row.active_assignment_count, 'active_assignment_count'),
      createdAt: integer(row.created_at, 'shard_created_at'),
      updatedAt: integer(row.updated_at, 'shard_updated_at'),
    };
  });
  const lookupShards = ((lookupShardResult.results ?? []) as LookupShardRow[]).map((row) => ({
    lookupShardId: row.lookup_shard_id,
    desiredResourceId: row.desired_resource_id,
    databaseName: row.database_name,
    providerDatabaseId: row.provider_database_id,
    residencyPartition: row.residency_partition,
    status: row.status,
    capacityWeight: row.capacity_weight,
    activeBucketCount: integer(row.active_bucket_count, 'active_bucket_count'),
    createdAt: integer(row.created_at, 'lookup_created_at'),
    updatedAt: integer(row.updated_at, 'lookup_updated_at'),
  }));
  const operations = ((operationResult.results ?? []) as OperationRow[]).map((row) => ({
    operationId: row.operation_id,
    tenantId: row.tenant_id,
    dataRole: row.data_role,
    databaseName: row.database_name,
    providerDatabaseId: row.provider_database_id,
    provisioningState: mapOperationProvisioningState(row.provisioning_state),
    status: row.status,
    attemptCount: integer(row.attempt_count, 'operation_attempt_count'),
    lastErrorCode: row.last_error_code,
    decidedAt: integer(row.decided_at, 'operation_decided_at'),
    createStartedAt: nullableInteger(row.create_started_at, 'operation_create_started_at'),
    readyAt: nullableInteger(row.ready_at, 'operation_ready_at'),
    updatedAt: integer(row.updated_at, 'operation_updated_at'),
  }));
  const operationAggregate = (operationAggregateResult.results ?? [])[0] as
    | OperationAggregateRow
    | undefined;
  if (!operationAggregate) throw new Error('control_storage_topology_operation_aggregate_missing');

  const managedProviderIds = new Set(
    [...tenantShards, ...lookupShards].flatMap((shard) =>
      shard.providerDatabaseId ? [shard.providerDatabaseId] : []
    )
  );
  const providerPrefix = `${getTenantDatabaseResourcePrefix(policyRow.environment_name)}-`;
  const providerDatabases = (input.providerDatabases ?? [])
    .filter((database) => database.name.startsWith(providerPrefix))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((database) => ({
      databaseId: database.uuid,
      databaseName: database.name,
      createdAt: database.created_at ?? null,
      fileSizeBytes:
        database.file_size === undefined ? null : integer(database.file_size, 'provider_file_size'),
      managedByControl: managedProviderIds.has(database.uuid),
    }));
  const summary = {
    providerInventoryAvailable:
      input.providerDatabases !== undefined && input.providerDatabases !== null,
    providerD1Count:
      input.providerDatabases === undefined || input.providerDatabases === null
        ? null
        : providerDatabases.length,
    controlManagedD1Count:
      tenantShards.filter((shard) => shard.status !== 'deleted').length +
      lookupShards.filter((shard) => shard.status !== 'retired').length,
    tenantShardCount: tenantShards.filter((shard) => shard.status !== 'deleted').length,
    lookupShardCount: lookupShards.filter((shard) => shard.status !== 'retired').length,
    activeTenantShardCount: tenantShards.filter((shard) => shard.status === 'active').length,
    readySpareCount: tenantShards.filter(
      (shard) => shard.status === 'ready' && shard.activeAssignmentCount === 0
    ).length,
    provisioningD1Count: integer(operationAggregate.provisioning_d1_count, 'provisioning_d1_count'),
    failedD1Count:
      tenantShards.filter((shard) => shard.status === 'failed').length +
      lookupShards.filter((shard) => shard.status === 'failed').length,
    accountCount: tenants.reduce((total, tenant) => total + tenant.accountCount, 0),
    inFlightOperationCount: integer(
      operationAggregate.in_flight_operation_count,
      'in_flight_operation_count'
    ),
    blockedOperationCount: integer(
      operationAggregate.blocked_operation_count,
      'blocked_operation_count'
    ),
  };
  const dailyUsed = integer(policyRow.daily_d1_create_used, 'daily_d1_create_used');
  const dailyBudget = integer(parsedPolicy.dailyD1CreateBudget, 'daily_d1_create_budget');
  const topology: ControlStorageTopology = {
    environmentId: input.environmentId,
    generatedAt: input.generatedAt,
    policy: {
      maxConcurrentProvisioning: integer(
        parsedPolicy.maxConcurrentProvisioning,
        'max_concurrent_provisioning'
      ),
      maxReadySpares: integer(parsedPolicy.maxReadySpares, 'max_ready_spares'),
      maxD1Resources: integer(parsedPolicy.maxD1Resources, 'max_d1_resources'),
      dailyD1CreateBudget: dailyBudget,
      dailyD1CreateUsed: dailyUsed,
      dailyD1CreateRemaining: Math.max(0, dailyBudget - dailyUsed),
      targetAccountCount: integer(parsedPolicy.targetAccountCount, 'target_account_count'),
    },
    summary,
    tenants,
    tenantShards,
    lookupShards,
    operations,
    providerDatabases,
  };
  assertControlPlaneRecordIsSecretFree(topology);
  return topology;
}
