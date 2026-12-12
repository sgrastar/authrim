import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type {
  CloudflareD1QueryResult,
  ControlTenantPlacementMigrationMutationRequest,
  ControlTenantPlacementMigrationShardView,
  ControlTenantPlacementMigrationStartRequest,
  ControlTenantPlacementMigrationState,
  ControlTenantPlacementMigrationView,
} from '@authrim/ar-lib-core/control-plane';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_BINDING_REF = /^[A-Z][A-Z0-9_]{0,127}$/u;
const RETENTION_SECONDS = 30 * 24 * 60 * 60;
const ROUTE_CUTOVER_LEASE_SECONDS = 120;

export type PhysicalPlacementMigrationState =
  | 'planned'
  | 'provisioning_targets'
  | 'backfilling'
  | 'verifying'
  | 'cutover_ready'
  | 'cutover_committed'
  | 'source_retiring'
  | 'completed'
  | 'rolled_back'
  | 'blocked';

export type PhysicalPlacementMigrationShardState =
  | 'planned'
  | 'target_ready'
  | 'copying'
  | 'verified'
  | 'cutover_committed'
  | 'source_retired'
  | 'rolled_back'
  | 'blocked';

export type LogicalPlacementMigrationShardState = ControlTenantPlacementMigrationShardView['state'];

export interface PlacementMigrationCheckpoint {
  phase?: ControlTenantPlacementMigrationState;
  writeFenceState?: 'inactive' | 'requested' | 'active' | 'released';
  writeFenceStartedAt?: number | null;
  writeFenceReleasedAt?: number | null;
  inventoryDigest?: string | null;
  inventoryVerifiedAt?: number | null;
  sourceQuarantinedAt?: number | null;
  purgeApprovedBy?: string | null;
  purgeApprovedAt?: number | null;
  cancelRequestedAt?: number | null;
  canceledAt?: number | null;
}

export interface PlacementMigrationShardCursorEnvelope {
  substate?: LogicalPlacementMigrationShardState;
  tableCursor?: Record<string, unknown>;
  residencyPolicyId?: string;
  residencyPartition?: string;
  captureFencingToken?: number | null;
  captureInstalledAt?: number | null;
  backfillCompletedAt?: number | null;
  writeFencedAt?: number | null;
  cutoverCommittedAt?: number | null;
  quarantinedAt?: number | null;
  purgedAt?: number | null;
  lastObservedSourceSequence?: number;
  lastAppliedSourceSequence?: number;
  lastErrorCode?: string | null;
  rowCountsRecorded?: boolean;
}

export function physicalPlacementMigrationState(
  logical: ControlTenantPlacementMigrationState
): PhysicalPlacementMigrationState {
  switch (logical) {
    case 'planning':
      return 'planned';
    case 'targets_provisioning':
    case 'inventory_verifying':
    case 'capture_installing':
      return 'provisioning_targets';
    case 'backfilling':
    case 'catching_up':
      return 'backfilling';
    case 'verifying':
    case 'write_fencing':
      return 'verifying';
    case 'cutover_ready':
      return 'cutover_ready';
    case 'cutover_committed':
      return 'cutover_committed';
    case 'source_quarantined':
    case 'purge_pending':
      return 'source_retiring';
    case 'complete':
      return 'completed';
    case 'canceled':
      return 'rolled_back';
    case 'blocked':
      return 'blocked';
  }
}

export function resolveLogicalPlacementMigrationState(
  dbState: string,
  checkpoint: PlacementMigrationCheckpoint
): ControlTenantPlacementMigrationState {
  if (checkpoint.phase && physicalPlacementMigrationState(checkpoint.phase) === dbState) {
    return checkpoint.phase;
  }
  switch (dbState as PhysicalPlacementMigrationState) {
    case 'planned':
      return 'planning';
    case 'provisioning_targets':
      return 'targets_provisioning';
    case 'backfilling':
      return 'backfilling';
    case 'verifying':
      return 'verifying';
    case 'cutover_ready':
      return 'cutover_ready';
    case 'cutover_committed':
      return 'cutover_committed';
    case 'source_retiring':
      return checkpoint.purgeApprovedAt ? 'purge_pending' : 'source_quarantined';
    case 'completed':
      return 'complete';
    case 'rolled_back':
      return 'canceled';
    case 'blocked':
    default:
      return 'blocked';
  }
}

export function physicalPlacementShardState(
  logical: LogicalPlacementMigrationShardState
): PhysicalPlacementMigrationShardState {
  switch (logical) {
    case 'target_pending':
      return 'planned';
    case 'inventory_pending':
    case 'capture_pending':
      return 'target_ready';
    case 'backfilling':
    case 'catching_up':
    case 'verifying':
      return 'copying';
    case 'verified':
    case 'write_fenced':
      return 'verified';
    case 'cutover_committed':
    case 'quarantined':
      return 'cutover_committed';
    case 'purged':
      return 'source_retired';
    case 'blocked':
      return 'blocked';
  }
}

export function resolveLogicalPlacementShardState(
  dbState: string,
  cursor: PlacementMigrationShardCursorEnvelope,
  inventoryVerifiedAt: number | null
): LogicalPlacementMigrationShardState {
  if (cursor.substate && physicalPlacementShardState(cursor.substate) === dbState) {
    return cursor.substate;
  }
  switch (dbState as PhysicalPlacementMigrationShardState) {
    case 'planned':
      return 'target_pending';
    case 'target_ready':
      return inventoryVerifiedAt !== null ? 'capture_pending' : 'inventory_pending';
    case 'copying':
      return 'backfilling';
    case 'verified':
      return cursor.writeFencedAt ? 'write_fenced' : 'verified';
    case 'cutover_committed':
      return cursor.quarantinedAt ? 'quarantined' : 'cutover_committed';
    case 'source_retired':
      return 'purged';
    case 'rolled_back':
    case 'blocked':
    default:
      return 'blocked';
  }
}

export function parsePlacementMigrationCheckpoint(
  raw: string | null
): PlacementMigrationCheckpoint {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Default to empty checkpoint object if invalid.
  }
  return {};
}

export function parsePlacementShardCursorEnvelope(
  raw: string | null
): PlacementMigrationShardCursorEnvelope {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('control_tenant_placement_cursor_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('control_tenant_placement_cursor_invalid');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.substate !== undefined ||
    obj.tableCursor !== undefined ||
    obj.captureFencingToken !== undefined ||
    obj.residencyPolicyId !== undefined
  ) {
    return obj;
  }
  if (
    Object.hasOwn(obj, 'tableIndex') ||
    Object.hasOwn(obj, 'purgeTableIndex') ||
    Object.hasOwn(obj, 'phase')
  ) {
    return { tableCursor: obj };
  }
  return obj;
}

export function serializePlacementShardCursorEnvelope(
  current: PlacementMigrationShardCursorEnvelope,
  patch: Partial<PlacementMigrationShardCursorEnvelope>
): string {
  return JSON.stringify({ ...current, ...patch });
}

interface TenantPlacementMigrationDependencies {
  sourceD1?: {
    queryD1(
      databaseId: string,
      sql: string,
      params?: unknown[]
    ): Promise<CloudflareD1QueryResult[]>;
  };
}

interface PlacementPolicyRow {
  tenant_id: string;
  isolation_policy: string;
  assignment_generation: number;
  state: string;
  residency_policy_id: string;
  residency_partition: string;
}

interface SourceAssignmentRow {
  data_role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residency_policy_id: string;
  residency_partition: string;
  shard_id: string;
  assignment_generation: number;
}

interface MigrationRow {
  operation_id: string;
  tenant_id: string;
  residency_policy_id: string;
  residency_partition: string;
  source_route_generation: number;
  target_route_generation: number;
  source_isolation_policy: 'shared_pool';
  target_isolation_policy: 'tenant_exclusive';
  state: string;
  authoritative_checkpoint_json: string;
  route_cutover_started: number;
  source_drain_not_before: number | null;
  last_error_code: string | null;
  created_at: number;
  updated_at: number;
}

interface MigrationShardRow {
  source_shard_id: string;
  data_role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  residency_policy_id: string | null;
  residency_partition: string | null;
  migration_residency_policy_id: string;
  migration_residency_partition: string;
  source_assignment_generation: number;
  target_shard_id: string | null;
  target_assignment_generation: number | null;
  target_route_generation: number | null;
  target_binding_ref: string | null;
  target_database_id: string | null;
  target_database_name: string | null;
  state: string;
  cursor_json: string;
  inventory_json: string;
  inventory_verified_at: number | null;
  source_row_count: number;
  copied_row_count: number;
  updated_at: number;
}

interface CaptureSourceRow {
  source_shard_id: string;
  provider_resource_id: string | null;
  cursor_json: string;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return database.withSession('first-primary');
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

async function migrationOperationId(
  environmentId: string,
  tenantId: string,
  idempotencyKey: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${environmentId}\0${tenantId}\0${idempotencyKey}`)
  );
  const hex = Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, '0')
  ).join('');
  return `tenant-placement:${hex}`;
}

function canCancel(
  state: ControlTenantPlacementMigrationState,
  routeCutoverStarted: boolean
): boolean {
  if (routeCutoverStarted) return false;
  return ![
    'cutover_committed',
    'source_quarantined',
    'purge_pending',
    'complete',
    'canceled',
  ].includes(state);
}

function targetView(
  shard: MigrationShardRow
): ControlTenantPlacementMigrationView['shards'][number]['target'] {
  if (shard.target_shard_id === null) return null;
  const assignmentGeneration = Number(shard.target_assignment_generation);
  const routeGeneration = Number(shard.target_route_generation);
  if (
    !Number.isSafeInteger(assignmentGeneration) ||
    assignmentGeneration < 1 ||
    !Number.isSafeInteger(routeGeneration) ||
    routeGeneration < 1 ||
    !shard.target_binding_ref ||
    !SAFE_BINDING_REF.test(shard.target_binding_ref) ||
    !shard.target_database_name
  ) {
    throw new Error('control_tenant_placement_migration_target_metadata_invalid');
  }
  return {
    shardId: shard.target_shard_id,
    assignmentGeneration,
    routeGeneration,
    bindingRef: shard.target_binding_ref,
    databaseId: shard.target_database_id,
    databaseName: shard.target_database_name,
  };
}

function parseInventoryCount(inventoryJson: string, verifiedAt: number | null): number | null {
  if (verifiedAt === null) return null;
  try {
    const parsed = JSON.parse(inventoryJson) as unknown;
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

function view(
  row: MigrationRow,
  shards: MigrationShardRow[],
  now: number
): ControlTenantPlacementMigrationView {
  const checkpoint = parsePlacementMigrationCheckpoint(row.authoritative_checkpoint_json);
  const logicalState = resolveLogicalPlacementMigrationState(row.state, checkpoint);
  const writeFenceState = checkpoint.writeFenceState ?? 'inactive';
  const routeCutoverStarted = Number(row.route_cutover_started) === 1;
  return {
    operationId: row.operation_id,
    tenantId: row.tenant_id,
    state: logicalState,
    sourceIsolationPolicy: row.source_isolation_policy,
    targetIsolationPolicy: row.target_isolation_policy,
    sourcePolicyGeneration: Number(row.source_route_generation),
    targetPolicyGeneration: Number(row.target_route_generation),
    writeFenceState,
    routeCutoverStarted,
    canCancel: canCancel(logicalState, routeCutoverStarted),
    canApprovePurge:
      logicalState === 'source_quarantined' &&
      row.source_drain_not_before !== null &&
      row.source_drain_not_before <= now,
    sourceRetentionExpiresAt: row.source_drain_not_before,
    lastErrorCode: row.last_error_code,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    shards: shards.map((shard) => {
      const cursor = parsePlacementShardCursorEnvelope(shard.cursor_json);
      const shardState = resolveLogicalPlacementShardState(
        shard.state,
        cursor,
        shard.inventory_verified_at
      );
      const residencyPolicyId =
        cursor.residencyPolicyId ??
        shard.residency_policy_id ??
        shard.migration_residency_policy_id;
      const residencyPartition =
        cursor.residencyPartition ??
        shard.residency_partition ??
        shard.migration_residency_partition;
      const showCounts =
        cursor.rowCountsRecorded === true ||
        Number(shard.source_row_count) > 0 ||
        Number(shard.copied_row_count) > 0 ||
        [
          'backfilling',
          'catching_up',
          'verified',
          'write_fenced',
          'cutover_committed',
          'quarantined',
          'purged',
        ].includes(shardState);
      return {
        dataRole: shard.data_role,
        residencyPolicyId,
        residencyPartition,
        sourceShardId: shard.source_shard_id,
        sourceAssignmentGeneration: Number(shard.source_assignment_generation),
        targetShardId: shard.target_shard_id,
        target: targetView(shard),
        state: shardState,
        inventoryTableCount: parseInventoryCount(shard.inventory_json, shard.inventory_verified_at),
        sourceRowCount: showCounts ? Number(shard.source_row_count) : null,
        targetRowCount: showCounts ? Number(shard.copied_row_count) : null,
        lastObservedSourceSequence: Number(cursor.lastObservedSourceSequence ?? 0),
        lastAppliedSourceSequence: Number(cursor.lastAppliedSourceSequence ?? 0),
        lastErrorCode: cursor.lastErrorCode ?? null,
        updatedAt: Number(shard.updated_at),
      };
    }),
  };
}

function validateSourceAssignments(rows: SourceAssignmentRow[]): void {
  if (rows.length < 3 || rows.length > 256) {
    throw new Error('control_tenant_placement_migration_source_incomplete');
  }
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.data_role, (counts.get(row.data_role) ?? 0) + 1);
  if (
    counts.get('tenant_core/default') !== 1 ||
    !counts.get('tenant_core/users') ||
    !counts.get('tenant_pii')
  ) {
    throw new Error('control_tenant_placement_migration_source_incomplete');
  }
}

export class TenantPlacementMigrationService {
  constructor(
    private readonly database: D1Database,
    private readonly now: () => number,
    private readonly dependencies: TenantPlacementMigrationDependencies = {}
  ) {}

  async start(
    environmentId: string,
    input: ControlTenantPlacementMigrationStartRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const tenantId = safeId(input.tenantId, 'invalid_tenant_placement_migration_tenant');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    if (input.targetIsolationPolicy !== 'tenant_exclusive') {
      throw new Error('invalid_tenant_placement_migration_target');
    }
    if (tenantId === 'default') {
      throw new Error('control_tenant_placement_default_tenant_unsupported');
    }
    const operationId = await migrationOperationId(environmentId, tenantId, idempotencyKey);
    const session = primary(this.database);
    const existing = await session
      .prepare(
        `SELECT op.operation_id, op.operation_kind
           FROM control_operations op
          WHERE op.environment_id = ? AND op.idempotency_key = ?`
      )
      .bind(environmentId, idempotencyKey)
      .first<{ operation_id: string; operation_kind: string }>();
    if (existing) {
      if (
        existing.operation_kind !== 'tenant_placement_migration' ||
        existing.operation_id !== operationId
      ) {
        throw new Error('control_tenant_placement_migration_idempotency_conflict');
      }
      const result = await this.get(environmentId, operationId);
      if (!result || result.tenantId !== tenantId) {
        throw new Error('control_tenant_placement_migration_idempotency_conflict');
      }
      return result;
    }

    const policy = await session
      .prepare(
        `SELECT tenant_id, isolation_policy, assignment_generation, state,
                residency_policy_id, residency_partition
           FROM control_tenant_shard_assignments
          WHERE environment_id = ? AND record_kind = 'placement_policy' AND tenant_id = ?`
      )
      .bind(environmentId, tenantId)
      .first<PlacementPolicyRow>();
    if (!policy || policy.isolation_policy !== 'shared_pool' || policy.state !== 'active') {
      throw new Error('control_tenant_placement_migration_source_invalid');
    }
    const activeMigration = await session
      .prepare(
        `SELECT operation_id
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND tenant_id = ?
            AND state NOT IN ('completed', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId, tenantId)
      .first<{ operation_id: string }>();
    if (activeMigration) {
      throw new Error('control_tenant_placement_migration_source_invalid');
    }

    const assignments = await session
      .prepare(
        `SELECT assignment.data_role,
                COALESCE(assignment.residency_policy_id, shard.residency_policy_id) AS residency_policy_id,
                assignment.residency_partition, assignment.shard_id,
                assignment.assignment_generation
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shards shard
             ON shard.environment_id = assignment.environment_id
            AND shard.shard_id = assignment.shard_id
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.state = 'active'
            AND shard.isolation_mode = 'shared_pool' AND shard.owner_tenant_id IS NULL
            AND shard.status IN ('ready', 'active')
          ORDER BY assignment.data_role, assignment.residency_partition, assignment.shard_id`
      )
      .bind(environmentId, tenantId)
      .all<SourceAssignmentRow>();
    validateSourceAssignments(assignments.results);
    const now = this.now();
    const targetGeneration = Number(policy.assignment_generation) + 1;
    const initialCheckpoint: PlacementMigrationCheckpoint = {
      phase: 'planning',
      writeFenceState: 'inactive',
    };
    const residencyPolicyId =
      policy.residency_policy_id || assignments.results[0].residency_policy_id;
    const residencyPartition =
      assignments.results[0].residency_partition || policy.residency_partition;

    const statements = [
      session
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, created_at, started_at, updated_at
           ) VALUES (?, ?, 'tenant_placement_migration', ?, 'running', 'admin', ?, 1, ?, ?, ?)`
        )
        .bind(operationId, environmentId, idempotencyKey, requestedById, now, now, now),
      session
        .prepare(
          `INSERT INTO control_tenant_placement_migrations (
             operation_id, environment_id, tenant_id, source_isolation_policy,
             target_isolation_policy, residency_policy_id, residency_partition,
             state, source_route_generation, target_route_generation,
             authoritative_checkpoint_json, created_at, updated_at
           ) VALUES (?, ?, ?, 'shared_pool', 'tenant_exclusive', ?, ?, 'planned',
                     ?, ?, ?, ?, ?)`
        )
        .bind(
          operationId,
          environmentId,
          tenantId,
          residencyPolicyId,
          residencyPartition,
          policy.assignment_generation,
          targetGeneration,
          JSON.stringify(initialCheckpoint),
          now,
          now
        ),
      ...assignments.results.map((assignment) =>
        session
          .prepare(
            `INSERT INTO control_tenant_placement_migration_shards (
               operation_id, environment_id, tenant_id, data_role, source_shard_id,
               source_assignment_generation, state, cursor_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?)`
          )
          .bind(
            operationId,
            environmentId,
            tenantId,
            assignment.data_role,
            assignment.shard_id,
            assignment.assignment_generation,
            serializePlacementShardCursorEnvelope(
              {},
              {
                substate: 'target_pending',
                residencyPolicyId: assignment.residency_policy_id,
                residencyPartition: assignment.residency_partition,
                lastObservedSourceSequence: 0,
                lastAppliedSourceSequence: 0,
              }
            ),
            now,
            now
          )
      ),
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'migrating', updated_at = ?
            WHERE environment_id = ? AND record_kind = 'placement_policy'
              AND tenant_id = ? AND isolation_policy = 'shared_pool'
              AND assignment_generation = ? AND state = 'active'`
        )
        .bind(now, environmentId, tenantId, policy.assignment_generation),
    ];
    const results = await this.database.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      Number(results.at(-1)?.meta?.changes ?? 0) !== 1
    ) {
      throw new Error('control_tenant_placement_migration_start_failed');
    }
    const started = await this.get(environmentId, operationId);
    if (!started) throw new Error('control_tenant_placement_migration_start_failed');
    return started;
  }

  async get(
    environmentId: string,
    operationId: string
  ): Promise<ControlTenantPlacementMigrationView | null> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    safeId(operationId, 'invalid_tenant_placement_migration_operation');
    const session = primary(this.database);
    const row = await session
      .prepare(
        `SELECT operation_id, tenant_id, residency_policy_id, residency_partition,
                source_route_generation, target_route_generation,
                source_isolation_policy, target_isolation_policy, state,
                authoritative_checkpoint_json,
                EXISTS (
                  SELECT 1 FROM control_leases route_lease
                   WHERE route_lease.environment_id = control_tenant_placement_migrations.environment_id
                     AND route_lease.lease_kind = 'directory_rewrite'
                     AND route_lease.lease_key = 'singleton'
                     AND route_lease.operation_id = control_tenant_placement_migrations.operation_id
                     AND route_lease.operation_kind = 'tenant_placement_migration'
                     AND route_lease.mutation_started = 1
                ) AS route_cutover_started,
                source_drain_not_before, last_error_code,
                created_at, updated_at
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<MigrationRow>();
    if (!row) return null;
    const shards = await session
      .prepare(
        `SELECT migration_shard.source_shard_id, migration_shard.data_role,
                source_shard.residency_policy_id, source_shard.residency_partition,
                ? AS migration_residency_policy_id,
                ? AS migration_residency_partition,
                migration_shard.source_assignment_generation,
                migration_shard.target_shard_id,
                migration_shard.target_assignment_generation,
                target.generation AS target_route_generation,
                target.binding_ref AS target_binding_ref,
                desired.deterministic_name AS target_database_name,
                CASE
                  WHEN desired.provider_resource_id IS NOT NULL
                   AND (desired.observed_state IS NULL OR desired.observed_state = 'present')
                  THEN desired.provider_resource_id
                  ELSE NULL
                END AS target_database_id,
                migration_shard.state, migration_shard.cursor_json,
                migration_shard.inventory_json, migration_shard.inventory_verified_at,
                migration_shard.source_row_count, migration_shard.copied_row_count,
                migration_shard.updated_at
           FROM control_tenant_placement_migration_shards migration_shard
           LEFT JOIN control_tenant_shards source_shard
             ON source_shard.environment_id = migration_shard.environment_id
            AND source_shard.shard_id = migration_shard.source_shard_id
           LEFT JOIN control_tenant_shards target
             ON target.environment_id = migration_shard.environment_id
            AND target.shard_id = migration_shard.target_shard_id
           LEFT JOIN control_resources desired
             ON desired.environment_id = target.environment_id
            AND desired.resource_id = target.desired_resource_id
            AND desired.resource_class = 'managed'
          WHERE migration_shard.operation_id = ?
          ORDER BY migration_shard.data_role,
                   COALESCE(source_shard.residency_partition, ?),
                   migration_shard.source_shard_id`
      )
      .bind(row.residency_policy_id, row.residency_partition, operationId, row.residency_partition)
      .all<MigrationShardRow>();
    return view(row, shards.results, this.now());
  }

  async cancel(
    environmentId: string,
    input: ControlTenantPlacementMigrationMutationRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const operationId = safeId(input.operationId, 'invalid_tenant_placement_migration_operation');
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const current = await this.get(environmentId, operationId);
    if (!current) throw new Error('control_tenant_placement_migration_not_found');
    if (current.state === 'canceled') return current;
    if (!current.canCancel) {
      throw new Error('control_tenant_placement_migration_cancel_not_allowed');
    }
    const session = primary(this.database);
    const rawMigration = await session
      .prepare(
        `SELECT authoritative_checkpoint_json
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<{ authoritative_checkpoint_json: string }>();
    const sources = await session
      .prepare(
        `SELECT migration_shard.source_shard_id, migration_shard.cursor_json,
                CASE
                  WHEN resource.provider_resource_id IS NOT NULL
                   AND (resource.observed_state IS NULL OR resource.observed_state = 'present')
                  THEN resource.provider_resource_id
                  ELSE NULL
                END AS provider_resource_id
           FROM control_tenant_placement_migration_shards migration_shard
           JOIN control_tenant_shards shard
             ON shard.environment_id = migration_shard.environment_id
            AND shard.shard_id = migration_shard.source_shard_id
           JOIN control_resources resource
             ON resource.environment_id = shard.environment_id
            AND resource.resource_id = shard.desired_resource_id
            AND resource.resource_class = 'managed'
          WHERE migration_shard.operation_id = ?
          ORDER BY migration_shard.source_shard_id`
      )
      .bind(operationId)
      .all<CaptureSourceRow>();
    const installedSources = sources.results.filter((source) => {
      const cursor = parsePlacementShardCursorEnvelope(source.cursor_json);
      return cursor.captureInstalledAt !== null && cursor.captureInstalledAt !== undefined;
    });
    if (installedSources.length > 0 && !this.dependencies.sourceD1) {
      throw new Error('control_tenant_placement_migration_cancel_cleanup_unavailable');
    }
    const now = this.now();
    for (const source of installedSources) {
      const sourceD1 = this.dependencies.sourceD1;
      if (!sourceD1 || !source.provider_resource_id) {
        throw new Error('control_tenant_placement_migration_cancel_cleanup_unavailable');
      }
      const result = await sourceD1.queryD1(
        source.provider_resource_id,
        `UPDATE core_coordination_state
            SET status = 'canceled', updated_at = ?
          WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
            AND state_key = ?
            AND status IN ('capturing', 'write_fenced')`,
        [now, current.tenantId, operationId]
      );
      if (result.length !== 1 || result[0]?.success !== true) {
        throw new Error('control_tenant_placement_migration_cancel_cleanup_failed');
      }
    }

    const checkpoint = parsePlacementMigrationCheckpoint(
      rawMigration?.authoritative_checkpoint_json ?? null
    );
    const wasFenced =
      checkpoint.writeFenceState === 'requested' || checkpoint.writeFenceState === 'active';
    const canceledCheckpoint: PlacementMigrationCheckpoint = {
      ...checkpoint,
      phase: 'canceled',
      writeFenceState: wasFenced ? 'released' : (checkpoint.writeFenceState ?? 'inactive'),
      writeFenceReleasedAt: wasFenced ? now : (checkpoint.writeFenceReleasedAt ?? null),
      cancelRequestedAt: checkpoint.cancelRequestedAt ?? now,
      canceledAt: now,
    };

    const eventId = await migrationOperationId(environmentId, operationId, idempotencyKey);
    const statements = [
      session
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'tenant_placement_migration.cancel', 'admin', ?,
                     'tenant_placement_migration', ?, 'succeeded', '{}', ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(eventId, environmentId, operationId, requestedById, operationId, now),
      session
        .prepare(
          `UPDATE control_operations
              SET status = 'canceled', last_error_code = 'operator_cancel',
                  completed_at = COALESCE(completed_at, ?), updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND status IN ('queued', 'running', 'waiting_retry', 'blocked')`
        )
        .bind(now, now, operationId, environmentId),
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'retired', retired_at = ?, updated_at = ?
            WHERE environment_id = ? AND record_kind = 'shard_assignment'
              AND source_operation_id = ? AND state = 'pending'`
        )
        .bind(now, now, environmentId, operationId),
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'active', updated_at = ?
            WHERE environment_id = ? AND record_kind = 'placement_policy'
              AND tenant_id = ? AND isolation_policy = 'shared_pool'
              AND state = 'migrating'`
        )
        .bind(now, environmentId, current.tenantId),
      session
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET state = 'rolled_back', updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND state NOT IN ('cutover_committed', 'source_retired', 'rolled_back')`
        )
        .bind(now, operationId, environmentId),
      session
        .prepare(
          `UPDATE control_tenant_placement_migrations
              SET state = 'rolled_back',
                  authoritative_checkpoint_json = ?,
                  rollback_verified_at = ?,
                  completed_at = ?,
                  updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND state NOT IN ('cutover_committed', 'source_retiring', 'completed', 'rolled_back')
              AND NOT EXISTS (
                SELECT 1 FROM control_leases route_lease
                 WHERE route_lease.environment_id = control_tenant_placement_migrations.environment_id
                   AND route_lease.lease_kind = 'directory_rewrite'
                   AND route_lease.lease_key = 'singleton'
                   AND route_lease.operation_id = control_tenant_placement_migrations.operation_id
                   AND route_lease.operation_kind = 'tenant_placement_migration'
                   AND route_lease.mutation_started = 1
              )`
        )
        .bind(JSON.stringify(canceledCheckpoint), now, now, now, operationId, environmentId),
    ];
    const results = await this.database.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      Number(results.at(-1)?.meta?.changes ?? 0) !== 1
    ) {
      throw new Error('control_tenant_placement_migration_cancel_failed');
    }
    const canceled = await this.get(environmentId, operationId);
    if (!canceled || canceled.state !== 'canceled') {
      throw new Error('control_tenant_placement_migration_cancel_failed');
    }
    return canceled;
  }

  async beginRouteCutover(
    environmentId: string,
    input: ControlTenantPlacementMigrationMutationRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const operationId = safeId(input.operationId, 'invalid_tenant_placement_migration_operation');
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const current = await this.get(environmentId, operationId);
    if (!current) throw new Error('control_tenant_placement_migration_not_found');
    if (current.state !== 'cutover_ready' || current.writeFenceState !== 'active') {
      throw new Error('control_tenant_placement_migration_cutover_not_ready');
    }

    const now = this.now();
    const session = primary(this.database);
    const existing = await session
      .prepare(
        `SELECT operation_id, operation_kind, fencing_token, lease_expires_at, mutation_started
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'`
      )
      .bind(environmentId)
      .first<{
        operation_id: string | null;
        operation_kind: string | null;
        fencing_token: number;
        lease_expires_at: number;
        mutation_started: number;
      }>();
    const leaseExpiresAt = now + ROUTE_CUTOVER_LEASE_SECONDS;
    if (!existing) {
      await session
        .prepare(
          `INSERT INTO control_leases (
             environment_id, lease_kind, lease_key, operation_id, operation_kind,
             owner_id, fencing_token, checkpoint_json, lease_expires_at,
             mutation_started, updated_at
           ) VALUES (?, 'directory_rewrite', 'singleton', ?, 'tenant_placement_migration',
                     'tenant-placement-cutover', 1, '{}', ?, 1, ?)`
        )
        .bind(environmentId, operationId, leaseExpiresAt, now)
        .run();
    } else if (
      existing.operation_id === operationId &&
      existing.operation_kind === 'tenant_placement_migration'
    ) {
      const renewed = await session
        .prepare(
          `UPDATE control_leases
              SET lease_expires_at = ?, mutation_started = 1, rollback_verified_at = NULL,
                  updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND operation_kind = 'tenant_placement_migration'
              AND fencing_token = ?`
        )
        .bind(leaseExpiresAt, now, environmentId, operationId, existing.fencing_token)
        .run();
      if (!renewed.success || renewed.meta.changes !== 1) {
        throw new Error('control_tenant_placement_migration_route_lease_conflict');
      }
    } else if (
      Number(existing.mutation_started) === 0 &&
      Number(existing.lease_expires_at) <= now
    ) {
      const nextToken = Number(existing.fencing_token) + 1;
      const takenOver = await session
        .prepare(
          `UPDATE control_leases
              SET operation_id = ?, operation_kind = 'tenant_placement_migration',
                  owner_id = 'tenant-placement-cutover', fencing_token = ?,
                  checkpoint_json = '{}', lease_expires_at = ?,
                  mutation_started = 1, rollback_verified_at = NULL, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND mutation_started = 0
              AND lease_expires_at <= ?
              AND fencing_token = ?`
        )
        .bind(
          operationId,
          nextToken,
          leaseExpiresAt,
          now,
          environmentId,
          now,
          existing.fencing_token
        )
        .run();
      if (!takenOver.success || takenOver.meta.changes !== 1) {
        throw new Error('control_tenant_placement_migration_route_lease_conflict');
      }
    } else {
      throw new Error('control_tenant_placement_migration_route_lease_conflict');
    }

    await session
      .prepare(
        `UPDATE control_tenant_placement_migrations
            SET cutover_started_at = COALESCE(cutover_started_at, ?), updated_at = ?
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(now, now, environmentId, operationId)
      .run();

    const eventId = await migrationOperationId(environmentId, operationId, idempotencyKey);
    const audit = await session
      .prepare(
        `INSERT INTO control_audit_events (
           event_id, environment_id, operation_id, event_type, actor_type, actor_id,
           resource_kind, resource_id, outcome, redacted_payload_json, created_at
         ) VALUES (?, ?, ?, 'tenant_placement_migration.route_cutover_started', 'admin', ?,
                   'tenant_placement_migration', ?, 'succeeded', '{}', ?)
         ON CONFLICT (event_id) DO NOTHING`
      )
      .bind(eventId, environmentId, operationId, requestedById, operationId, now)
      .run();
    if (!audit.success) {
      throw new Error('control_tenant_placement_migration_route_lease_failed');
    }

    const started = await this.get(environmentId, operationId);
    if (!started || !started.routeCutoverStarted || started.canCancel) {
      throw new Error('control_tenant_placement_migration_route_lease_failed');
    }
    return started;
  }

  async commitCutover(
    environmentId: string,
    input: ControlTenantPlacementMigrationMutationRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const operationId = safeId(input.operationId, 'invalid_tenant_placement_migration_operation');
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const current = await this.get(environmentId, operationId);
    if (!current) throw new Error('control_tenant_placement_migration_not_found');
    if (
      ['cutover_committed', 'source_quarantined', 'purge_pending', 'complete'].includes(
        current.state
      )
    ) {
      return current;
    }
    if (current.state !== 'cutover_ready' || current.writeFenceState !== 'active') {
      throw new Error('control_tenant_placement_migration_cutover_not_ready');
    }
    if (
      current.shards.length < 3 ||
      current.shards.some(
        (shard) =>
          shard.state !== 'write_fenced' ||
          shard.targetShardId === null ||
          shard.lastObservedSourceSequence !== shard.lastAppliedSourceSequence
      )
    ) {
      throw new Error('control_tenant_placement_migration_cutover_not_ready');
    }

    const session = primary(this.database);
    const routeLease = await session
      .prepare(
        `SELECT operation_id
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND operation_kind = 'tenant_placement_migration'
            AND mutation_started = 1
            AND lease_expires_at > ?`
      )
      .bind(environmentId, operationId, this.now())
      .first<{ operation_id: string }>();
    if (!routeLease) {
      throw new Error('control_tenant_placement_migration_route_lease_required');
    }

    const activeAllocations = await session
      .prepare(
        `SELECT allocation_id, data_role, residency_partition, shard_id
           FROM control_tenant_allocations
          WHERE environment_id = ? AND tenant_id = ?
            AND reservation_state IN ('reserved', 'committed')`
      )
      .bind(environmentId, current.tenantId)
      .all<{
        allocation_id: string;
        data_role: string;
        residency_partition: string;
        shard_id: string;
      }>();
    const mappedSources = new Set(
      current.shards
        .filter((shard) => shard.state === 'write_fenced' && shard.targetShardId !== null)
        .map((shard) => `${shard.dataRole}\0${shard.residencyPartition}\0${shard.sourceShardId}`)
    );
    const hasUnmapped = activeAllocations.results.some(
      (alloc) =>
        !mappedSources.has(`${alloc.data_role}\0${alloc.residency_partition}\0${alloc.shard_id}`)
    );
    if (hasUnmapped) {
      throw new Error('control_tenant_placement_migration_allocation_unmapped');
    }

    const rawMigration = await session
      .prepare(
        `SELECT authoritative_checkpoint_json
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<{ authoritative_checkpoint_json: string }>();
    const shardRows = await session
      .prepare(
        `SELECT source_shard_id, cursor_json
           FROM control_tenant_placement_migration_shards
          WHERE operation_id = ?
          ORDER BY source_shard_id`
      )
      .bind(operationId)
      .all<{ source_shard_id: string; cursor_json: string }>();

    const now = this.now();
    const checkpoint = parsePlacementMigrationCheckpoint(
      rawMigration?.authoritative_checkpoint_json ?? null
    );
    const committedCheckpoint: PlacementMigrationCheckpoint = {
      ...checkpoint,
      phase: 'cutover_committed',
      writeFenceState: 'active',
    };
    const eventId = await migrationOperationId(environmentId, operationId, idempotencyKey);

    const shardCommitUpdates = shardRows.results.map((shardRow) => {
      const cursor = parsePlacementShardCursorEnvelope(shardRow.cursor_json);
      return session
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET state = 'cutover_committed', cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ? AND state = 'verified'`
        )
        .bind(
          serializePlacementShardCursorEnvelope(cursor, {
            substate: 'cutover_committed',
            cutoverCommittedAt: now,
          }),
          now,
          operationId,
          shardRow.source_shard_id
        );
    });

    const statements = [
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET isolation_policy = 'tenant_exclusive',
                  assignment_generation = ?,
                  state = 'active',
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'placement_policy'
              AND tenant_id = ?
              AND isolation_policy = 'shared_pool'
              AND assignment_generation = ?
              AND state = 'migrating'`
        )
        .bind(
          current.targetPolicyGeneration,
          now,
          environmentId,
          current.tenantId,
          current.sourcePolicyGeneration
        ),
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'draining', is_write_primary = 0, retired_at = ?, updated_at = ?
            WHERE environment_id = ? AND record_kind = 'shard_assignment'
              AND tenant_id = ? AND state = 'active'
              AND EXISTS (
                SELECT 1 FROM control_tenant_placement_migration_shards migration_shard
                 WHERE migration_shard.operation_id = ?
                   AND migration_shard.source_shard_id = control_tenant_shard_assignments.shard_id
                   AND migration_shard.source_assignment_generation =
                       control_tenant_shard_assignments.assignment_generation
              )`
        )
        .bind(now, now, environmentId, current.tenantId, operationId),
      session
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'active',
                  is_write_primary = CASE WHEN data_role = 'tenant_core/default' THEN 1 ELSE 0 END,
                  activated_at = COALESCE(activated_at, ?),
                  updated_at = ?
            WHERE environment_id = ? AND record_kind = 'shard_assignment'
              AND tenant_id = ? AND source_operation_id = ?
              AND state = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_tenant_placement_migration_shards migration_shard
                 WHERE migration_shard.operation_id = ?
                   AND migration_shard.target_shard_id = control_tenant_shard_assignments.shard_id
                   AND migration_shard.target_assignment_generation =
                       control_tenant_shard_assignments.assignment_generation
                   AND migration_shard.state = 'verified'
              )`
        )
        .bind(now, now, environmentId, current.tenantId, operationId, operationId),
      session
        .prepare(
          `UPDATE control_tenant_allocations
              SET shard_id = (
                    SELECT migration_shard.target_shard_id
                      FROM control_tenant_placement_migration_shards migration_shard
                     WHERE migration_shard.operation_id = ?
                       AND migration_shard.data_role = control_tenant_allocations.data_role
                       AND migration_shard.source_shard_id = control_tenant_allocations.shard_id
                  ),
                  route_generation = (
                    SELECT target.generation
                      FROM control_tenant_placement_migration_shards migration_shard
                      JOIN control_tenant_shards target
                        ON target.environment_id = migration_shard.environment_id
                       AND target.shard_id = migration_shard.target_shard_id
                     WHERE migration_shard.operation_id = ?
                       AND migration_shard.data_role = control_tenant_allocations.data_role
                       AND migration_shard.source_shard_id = control_tenant_allocations.shard_id
                  ),
                  updated_at = ?
            WHERE environment_id = ? AND tenant_id = ?
              AND reservation_state IN ('reserved', 'committed')
              AND EXISTS (
                SELECT 1 FROM control_tenant_placement_migration_shards migration_shard
                 WHERE migration_shard.operation_id = ?
                   AND migration_shard.data_role = control_tenant_allocations.data_role
                   AND migration_shard.source_shard_id = control_tenant_allocations.shard_id
              )`
        )
        .bind(operationId, operationId, now, environmentId, current.tenantId, operationId),
      ...shardCommitUpdates,
      session
        .prepare(
          `UPDATE control_tenant_placement_migrations
              SET state = 'cutover_committed',
                  cutover_committed_at = ?,
                  authoritative_checkpoint_json = ?,
                  updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND state = 'cutover_ready'`
        )
        .bind(now, JSON.stringify(committedCheckpoint), now, operationId, environmentId),
      session
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'tenant_placement_migration.cutover_commit', 'admin', ?,
                     'tenant_placement_migration', ?, 'succeeded', '{}', ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(eventId, environmentId, operationId, requestedById, operationId, now),
    ];
    const results = await this.database.batch(statements);
    const expectedShardChanges = current.shards.length;
    const shardResultSlice = results.slice(4, 4 + shardCommitUpdates.length);
    const migrationResult = results[4 + shardCommitUpdates.length];
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      Number(results[0]?.meta?.changes ?? 0) !== 1 ||
      Number(results[1]?.meta?.changes ?? 0) !== expectedShardChanges ||
      Number(results[2]?.meta?.changes ?? 0) !== expectedShardChanges ||
      shardResultSlice.length !== expectedShardChanges ||
      shardResultSlice.some((result) => Number(result.meta?.changes ?? 0) !== 1) ||
      Number(migrationResult?.meta?.changes ?? 0) !== 1
    ) {
      throw new Error('control_tenant_placement_migration_cutover_failed');
    }
    const committed = await this.get(environmentId, operationId);
    if (!committed || committed.state !== 'cutover_committed' || committed.canCancel) {
      throw new Error('control_tenant_placement_migration_cutover_failed');
    }
    return committed;
  }

  async approvePurge(
    environmentId: string,
    input: ControlTenantPlacementMigrationMutationRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const operationId = safeId(input.operationId, 'invalid_tenant_placement_migration_operation');
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const current = await this.get(environmentId, operationId);
    if (!current) throw new Error('control_tenant_placement_migration_not_found');
    if (['purge_pending', 'complete'].includes(current.state)) return current;
    if (!current.canApprovePurge) {
      throw new Error('control_tenant_placement_migration_purge_not_allowed');
    }
    if (current.shards.some((shard) => shard.state !== 'quarantined')) {
      throw new Error('control_tenant_placement_migration_purge_not_allowed');
    }

    const now = this.now();
    const session = primary(this.database);
    const rawMigration = await session
      .prepare(
        `SELECT authoritative_checkpoint_json
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<{ authoritative_checkpoint_json: string }>();
    if (!rawMigration) {
      throw new Error('control_tenant_placement_migration_not_found');
    }
    const checkpoint = parsePlacementMigrationCheckpoint(
      rawMigration.authoritative_checkpoint_json
    );
    if (checkpoint.purgeApprovedAt) {
      const latest = await this.get(environmentId, operationId);
      if (latest && ['purge_pending', 'complete'].includes(latest.state)) return latest;
    }

    const shardRows = await session
      .prepare(
        `SELECT source_shard_id, state, cursor_json, inventory_verified_at
           FROM control_tenant_placement_migration_shards
          WHERE operation_id = ?
          ORDER BY source_shard_id`
      )
      .bind(operationId)
      .all<{
        source_shard_id: string;
        state: string;
        cursor_json: string;
        inventory_verified_at: number | null;
      }>();
    if (
      shardRows.results.length !== current.shards.length ||
      shardRows.results.some((shardRow) => {
        const cursor = parsePlacementShardCursorEnvelope(shardRow.cursor_json);
        return (
          resolveLogicalPlacementShardState(
            shardRow.state,
            cursor,
            shardRow.inventory_verified_at
          ) !== 'quarantined'
        );
      })
    ) {
      throw new Error('control_tenant_placement_migration_purge_not_allowed');
    }

    const nextCheckpoint: PlacementMigrationCheckpoint = {
      ...checkpoint,
      phase: 'purge_pending',
      purgeApprovedBy: requestedById,
      purgeApprovedAt: now,
    };
    const eventId = `${await migrationOperationId(environmentId, operationId, idempotencyKey)}:source_purge_approved`;
    const eligible = `EXISTS (
      SELECT 1 FROM control_tenant_placement_migrations migration
       WHERE migration.environment_id = ? AND migration.operation_id = ?
         AND migration.state = 'source_retiring'
         AND migration.source_drain_not_before <= ?
         AND migration.authoritative_checkpoint_json = ?
         AND (SELECT COUNT(*) FROM control_tenant_placement_migration_shards
               WHERE operation_id = migration.operation_id AND state = 'cutover_committed') = ?
         AND (SELECT COUNT(*) FROM control_tenant_placement_migration_shards
               WHERE operation_id = migration.operation_id) = ?
    )`;
    const eligibleParams = [
      environmentId,
      operationId,
      now,
      rawMigration.authoritative_checkpoint_json,
      current.shards.length,
      current.shards.length,
    ];

    const shardUpdates = shardRows.results.map((shardRow) => {
      const cursor = parsePlacementShardCursorEnvelope(shardRow.cursor_json);
      return session
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'cutover_committed' AND cursor_json = ? AND ${eligible}`
        )
        .bind(
          serializePlacementShardCursorEnvelope(cursor, {
            substate: 'quarantined',
            tableCursor: { purgeTableIndex: 0 },
          }),
          now,
          operationId,
          shardRow.source_shard_id,
          shardRow.cursor_json,
          ...eligibleParams
        );
    });

    const statements = [
      ...shardUpdates,
      session
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'tenant_placement_migration.source_purge_approved', 'admin', ?,
                    'tenant_placement_migration', ?, 'succeeded', '{}', ?
              WHERE ${eligible}`
        )
        .bind(
          eventId,
          environmentId,
          operationId,
          requestedById,
          operationId,
          now,
          ...eligibleParams
        ),
      session
        .prepare(
          `UPDATE control_tenant_placement_migrations
              SET authoritative_checkpoint_json = ?, updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'source_retiring'
              AND source_drain_not_before <= ?
              AND authoritative_checkpoint_json = ?
              AND (SELECT COUNT(*) FROM control_tenant_placement_migration_shards
                    WHERE operation_id = ? AND state = 'cutover_committed') = ?
              AND (SELECT COUNT(*) FROM control_tenant_placement_migration_shards
                    WHERE operation_id = ?) = ?`
        )
        .bind(
          JSON.stringify(nextCheckpoint),
          now,
          environmentId,
          operationId,
          now,
          rawMigration.authoritative_checkpoint_json,
          operationId,
          current.shards.length,
          operationId,
          current.shards.length
        ),
    ];
    const results = await this.database.batch(statements);
    const shardSlice = results.slice(0, shardUpdates.length);
    const auditResult = results[shardUpdates.length];
    const parentResult = results[shardUpdates.length + 1];
    const approved =
      results.length === statements.length &&
      results.every((result) => result.success === true) &&
      shardSlice.every((result) => Number(result.meta?.changes ?? 0) === 1) &&
      Number(auditResult?.meta?.changes ?? 0) === 1 &&
      Number(parentResult?.meta?.changes ?? 0) === 1;
    const result = await this.get(environmentId, operationId);
    if (!approved) {
      if (result && ['purge_pending', 'complete'].includes(result.state)) return result;
      throw new Error('control_tenant_placement_migration_purge_not_allowed');
    }
    if (!result || result.state !== 'purge_pending') {
      throw new Error('control_tenant_placement_migration_purge_not_allowed');
    }
    return result;
  }

  async finalizeCutover(
    environmentId: string,
    input: ControlTenantPlacementMigrationMutationRequest
  ): Promise<ControlTenantPlacementMigrationView> {
    safeId(environmentId, 'invalid_tenant_placement_migration_environment');
    const operationId = safeId(input.operationId, 'invalid_tenant_placement_migration_operation');
    const requestedById = safeId(input.requestedById, 'invalid_tenant_placement_migration_actor');
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_tenant_placement_migration_idempotency_key'
    );
    const current = await this.get(environmentId, operationId);
    if (!current) throw new Error('control_tenant_placement_migration_not_found');
    if (['source_quarantined', 'purge_pending', 'complete'].includes(current.state)) return current;
    if (current.state !== 'cutover_committed' || current.writeFenceState !== 'active') {
      throw new Error('control_tenant_placement_migration_finalize_not_ready');
    }

    const session = primary(this.database);
    const routeLease = await session
      .prepare(
        `SELECT operation_id
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND operation_kind = 'tenant_placement_migration'
            AND mutation_started = 1`
      )
      .bind(environmentId, operationId)
      .first<{ operation_id: string }>();
    if (!routeLease) {
      throw new Error('control_tenant_placement_migration_route_lease_required');
    }
    if (!this.dependencies.sourceD1) {
      throw new Error('control_tenant_placement_migration_finalize_cleanup_unavailable');
    }

    const sources = await session
      .prepare(
        `SELECT migration_shard.source_shard_id, migration_shard.cursor_json,
                CASE
                  WHEN resource.provider_resource_id IS NOT NULL
                   AND (resource.observed_state IS NULL OR resource.observed_state = 'present')
                  THEN resource.provider_resource_id
                  ELSE NULL
                END AS provider_resource_id
           FROM control_tenant_placement_migration_shards migration_shard
           LEFT JOIN control_tenant_shards source
             ON source.environment_id = migration_shard.environment_id
            AND source.shard_id = migration_shard.source_shard_id
           LEFT JOIN control_resources resource
             ON resource.environment_id = source.environment_id
            AND resource.resource_id = source.desired_resource_id
            AND resource.resource_class = 'managed'
          WHERE migration_shard.operation_id = ?
          ORDER BY migration_shard.source_shard_id`
      )
      .bind(operationId)
      .all<CaptureSourceRow>();
    if (
      sources.results.length !== current.shards.length ||
      sources.results.some((source) => !source.provider_resource_id)
    ) {
      throw new Error('control_tenant_placement_migration_source_incomplete');
    }

    const now = this.now();
    for (const source of sources.results) {
      const databaseId = source.provider_resource_id as string;
      const update = await this.dependencies.sourceD1.queryD1(
        databaseId,
        `UPDATE core_coordination_state
            SET status = 'cutover_committed', updated_at = ?
          WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
            AND state_key = ?
            AND status IN ('write_fenced', 'cutover_committed')`,
        [now, current.tenantId, operationId]
      );
      const reflected = await this.dependencies.sourceD1.queryD1(
        databaseId,
        `SELECT status AS capture_state, updated_at AS cutover_committed_at
           FROM core_coordination_state
          WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
            AND state_key = ?`,
        [current.tenantId, operationId]
      );
      const capture = reflected[0]?.results?.[0] as
        | { capture_state?: unknown; cutover_committed_at?: unknown }
        | undefined;
      if (
        update.length !== 1 ||
        update[0]?.success !== true ||
        reflected.length !== 1 ||
        reflected[0]?.success !== true ||
        capture?.capture_state !== 'cutover_committed' ||
        !Number.isSafeInteger(Number(capture.cutover_committed_at))
      ) {
        throw new Error('control_tenant_placement_migration_finalize_cleanup_failed');
      }
    }

    const rawMigration = await session
      .prepare(
        `SELECT authoritative_checkpoint_json
           FROM control_tenant_placement_migrations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<{ authoritative_checkpoint_json: string }>();
    const checkpoint = parsePlacementMigrationCheckpoint(
      rawMigration?.authoritative_checkpoint_json ?? null
    );
    const finalizedCheckpoint: PlacementMigrationCheckpoint = {
      ...checkpoint,
      phase: 'source_quarantined',
      sourceQuarantinedAt: now,
      writeFenceState: 'released',
      writeFenceReleasedAt: now,
    };

    const eventId = await migrationOperationId(environmentId, operationId, idempotencyKey);
    const shardUpdates = sources.results.map((source) => {
      const cursor = parsePlacementShardCursorEnvelope(source.cursor_json);
      return session
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ? AND state = 'cutover_committed'`
        )
        .bind(
          serializePlacementShardCursorEnvelope(cursor, {
            substate: 'quarantined',
            quarantinedAt: now,
          }),
          now,
          operationId,
          source.source_shard_id
        );
    });

    const statements = [
      ...shardUpdates,
      session
        .prepare(
          `UPDATE control_tenant_placement_migrations
              SET state = 'source_retiring',
                  source_drain_not_before = ?,
                  authoritative_checkpoint_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'cutover_committed'`
        )
        .bind(
          now + RETENTION_SECONDS,
          JSON.stringify(finalizedCheckpoint),
          now,
          environmentId,
          operationId
        ),
      session
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'tenant_placement_migration.source_quarantine', 'admin', ?,
                     'tenant_placement_migration', ?, 'succeeded', '{}', ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(eventId, environmentId, operationId, requestedById, operationId, now),
      session
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND operation_kind = 'tenant_placement_migration'
              AND mutation_started = 1
              AND EXISTS (
                SELECT 1 FROM control_tenant_placement_migrations m
                 WHERE m.environment_id = control_leases.environment_id
                   AND m.operation_id = control_leases.operation_id
                   AND m.state IN ('source_retiring', 'completed')
              )`
        )
        .bind(environmentId, operationId),
    ];
    const results = await this.database.batch(statements);
    const shardSlice = results.slice(0, shardUpdates.length);
    const parentResult = results[shardUpdates.length];
    const deleteLeaseResult = results[shardUpdates.length + 2];
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      shardSlice.length !== current.shards.length ||
      shardSlice.some((result) => Number(result.meta?.changes ?? 0) !== 1) ||
      Number(parentResult?.meta?.changes ?? 0) !== 1 ||
      Number(deleteLeaseResult?.meta?.changes ?? 0) !== 1
    ) {
      throw new Error('control_tenant_placement_migration_finalize_failed');
    }
    const result = await this.get(environmentId, operationId);
    if (
      !result ||
      result.state !== 'source_quarantined' ||
      result.writeFenceState !== 'released' ||
      result.routeCutoverStarted
    ) {
      throw new Error('control_tenant_placement_migration_finalize_failed');
    }
    return result;
  }
}

export const TENANT_PLACEMENT_SOURCE_RETENTION_SECONDS = RETENTION_SECONDS;
