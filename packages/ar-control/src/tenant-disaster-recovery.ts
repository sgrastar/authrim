import type { D1Database } from '@cloudflare/workers-types';
import type {
  ControlTenantDisasterRecoveryCancelRequest,
  ControlTenantDisasterRecoveryDeletionReassertCheckpointRequest,
  ControlTenantDisasterRecoveryDeletionReassertClaimNextRequest,
  ControlTenantDisasterRecoveryDeletionReassertCompleteRequest,
  ControlTenantDisasterRecoveryDeletionReassertWork,
  ControlTenantDisasterRecoveryDenyObservationRequest,
  ControlTenantDisasterRecoveryLookupCheckpointRequest,
  ControlTenantDisasterRecoveryLookupClaimRequest,
  ControlTenantDisasterRecoveryLookupClaimNextRequest,
  ControlTenantDisasterRecoveryLookupCompleteRequest,
  ControlTenantDisasterRecoveryLookupStage,
  ControlTenantDisasterRecoveryLookupWork,
  ControlTenantDisasterRecoveryReactivationObservationRequest,
  ControlTenantDisasterRecoveryReactivationRequest,
  ControlTenantDisasterRecoveryRestoreConfirmationRequest,
  ControlTenantDisasterRecoveryStartRequest,
  ControlTenantDisasterRecoveryState,
  ControlTenantDisasterRecoveryTarget,
  ControlTenantDisasterRecoveryVerificationRequest,
  ControlTenantDisasterRecoveryView,
} from '@authrim/ar-lib-core/control-plane';
import { LOOKUP_VIRTUAL_BUCKET_COUNT } from '@authrim/ar-lib-core/services/lookup-directory/contract';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const ZERO_DIGEST = '0'.repeat(64);
const DRAIN_SECONDS = 1800;
const LOOKUP_LEASE_SECONDS = 120;
const REASSERT_LEASE_SECONDS = 120;
/** Accounts one reassert checkpoint may report (the worker pages far fewer). */
const REASSERT_DELTA_MAX = 1000;
/** A step statement's guard: the recovery moved on in this very completion (same `now`). */
const REASSERTED_NOW = `EXISTS (
  SELECT 1 FROM control_disaster_recovery_operations recovery
   WHERE recovery.environment_id = ? AND recovery.operation_id = ?
     AND recovery.state = 'reprojecting_lookup' AND recovery.deletions_reasserted_at = ?)`;
const LOOKUP_STAGES: readonly ControlTenantDisasterRecoveryLookupStage[] = [
  'cleanup',
  'retire_deleted',
  'account_id',
  'email_exact',
  'external_core',
  'external_pii',
  'verify',
];

type PhysicalLookupReprojectionStage =
  | 'pending'
  | 'purging_existing'
  | 'retiring_deleted'
  | 'projecting_identifiers'
  | 'projecting_aliases'
  | 'verifying_counts'
  | 'complete';

export interface DisasterRecoveryCursorEnvelope {
  stage?: ControlTenantDisasterRecoveryLookupStage;
  targetIndex?: number;
  afterCreatedAt?: number;
  afterId?: string;
  afterRowId?: number;
  verifiedRows?: number;
  registryDigest?: string | null;
  lookupShardCount?: number | null;
  leaseOwner?: string | null;
  fencingToken?: number;
  leaseExpiresAt?: number | null;
  denyRuntimeGeneration?: number | null;
  drainNotBefore?: number | null;
  restoreConfirmedBy?: string | null;
  reactivationRequestedBy?: string | null;
  reactivatedRuntimeGeneration?: number | null;
  cancelRequestedBy?: string | null;
}

interface RecoveryRow {
  operation_id: string;
  environment_id: string;
  tenant_id: string;
  isolation_policy: 'tenant_exclusive';
  disaster_reason: string;
  restore_reference: string;
  pinned_release_id: string;
  pinned_core_manifest_digest: string;
  pinned_pii_manifest_digest: string;
  previous_route_generation: number;
  recovery_route_generation: number;
  deny_published_generation: number | null;
  state:
    | 'fencing'
    | 'awaiting_restore'
    | 'verifying_migrations'
    | 'reasserting_deletions'
    | 'reprojecting_lookup'
    | 'verifying_bindings'
    | 'ready_for_reopen'
    | 'completed'
    | 'canceled'
    | 'rolled_back'
    | 'blocked';
  lookup_reprojection_stage: PhysicalLookupReprojectionStage;
  lookup_reprojection_cursor_json: string;
  lookup_purged_row_count: number;
  lookup_projected_row_count: number;
  lookup_expected_row_count: number | null;
  targets_json: string;
  restore_confirm_idempotency_key: string | null;
  reopen_idempotency_key: string | null;
  cancel_idempotency_key: string | null;
  fenced_at: number | null;
  restored_at: number | null;
  migration_verified_at: number | null;
  lookup_reprojected_at: number | null;
  binding_smoke_verified_at: number | null;
  reopened_at: number | null;
  canceled_at: number | null;
  last_error_code: string | null;
  created_at: number;
  updated_at: number;
  deletion_reassert_cursor_json: string;
  deletion_reasserted_count: number;
  deletions_reasserted_at: number | null;
}

/** `deletion_reassert_cursor_json`: the page cursor and the lease of the reassert worker. */
interface DeletionReassertCursor {
  afterCreatedAt?: number;
  afterId?: string;
  leaseOwner?: string | null;
  fencingToken?: number;
  leaseExpiresAt?: number | null;
}

function parseReassertCursor(raw: string | null): DeletionReassertCursor {
  return parseDisasterRecoveryCursor(raw);
}

export interface TargetRow {
  shard_id: string;
  data_role: ControlTenantDisasterRecoveryTarget['dataRole'];
  residency_partition: string;
  assignment_generation: number;
  shard_generation: number;
  binding_ref: string;
  provider_database_id: string;
  migration_stream_id: ControlTenantDisasterRecoveryTarget['migrationStreamId'];
  release_id: string;
  manifest_digest: string;
  restore_confirmed_at: number | null;
  migration_verified_at: number | null;
  lookup_reprojected_at: number | null;
  binding_smoke_verified_at: number | null;
}

interface StartTargetQueryRow extends TargetRow {
  tenant_id: string;
  isolation_policy: string;
  isolation_mode: string;
  owner_tenant_id: string | null;
  route_generation: number;
  route_payload_json: string;
}

interface ServiceInventoryRow {
  service_name: string;
  requires_tenant_core_default: number;
  requires_tenant_core_users: number;
  requires_tenant_pii: number;
}

interface RecoveryBindingTargetRow {
  service_name: string;
  shard_id: string;
  binding_ref: string;
  data_role: ControlTenantDisasterRecoveryTarget['dataRole'];
  residency_partition: string;
  migration_generation: number;
  provider_database_id: string;
  status?: string;
}

interface OperationBindingTargetRow {
  service_name: string | null;
  subject_id: string | null;
  binding_ref: string | null;
  secondary_key: string | null;
  observed_resource_id: string | null;
  status: string;
  payload_json: string;
}

function id(value: unknown, code = 'invalid_tenant_disaster_recovery_request'): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function positiveInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error(code);
  return Number(value);
}

async function operationId(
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
  return `tenant-dr:${hex}`;
}

export function parseDisasterRecoveryCursor(raw: string | null): DisasterRecoveryCursorEnvelope {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Default to empty cursor object when malformed.
  }
  return {};
}

function serializeCursor(
  current: DisasterRecoveryCursorEnvelope,
  patch: Partial<DisasterRecoveryCursorEnvelope>
): string {
  return JSON.stringify({ ...current, ...patch });
}

function parseTargetsJson(raw: string): TargetRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('control_tenant_dr_target_metadata_invalid');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('control_tenant_dr_target_metadata_invalid');
  }
  const rows = parsed as TargetRow[];
  return [...rows].sort(
    (left, right) =>
      left.data_role.localeCompare(right.data_role) ||
      left.residency_partition.localeCompare(right.residency_partition) ||
      left.shard_id.localeCompare(right.shard_id)
  );
}

function resolveLogicalState(row: RecoveryRow): ControlTenantDisasterRecoveryState {
  switch (row.state) {
    case 'fencing':
      return row.deny_published_generation !== null || row.fenced_at !== null
        ? 'draining'
        : 'publishing_deny';
    case 'awaiting_restore':
      return 'operator_restore_required';
    case 'verifying_migrations':
      return 'verifying_restore';
    case 'reasserting_deletions':
      return 'reasserting_deletions';
    case 'reprojecting_lookup':
      return 'reprojecting_lookup';
    case 'verifying_bindings':
      return 'smoke_verifying';
    case 'ready_for_reopen':
      return row.reopen_idempotency_key !== null ? 'reactivating' : 'ready_for_reactivation';
    case 'completed':
      return 'succeeded';
    case 'canceled':
    case 'rolled_back':
      return 'canceled';
    case 'blocked':
    default:
      return 'blocked';
  }
}

function physicalLookupStage(
  logical: ControlTenantDisasterRecoveryLookupStage
): PhysicalLookupReprojectionStage {
  switch (logical) {
    case 'cleanup':
      return 'purging_existing';
    case 'retire_deleted':
      return 'retiring_deleted';
    case 'account_id':
    case 'email_exact':
      return 'projecting_identifiers';
    case 'external_core':
    case 'external_pii':
      return 'projecting_aliases';
    case 'verify':
      return 'verifying_counts';
  }
}

function resolveLogicalLookupStage(
  row: RecoveryRow,
  cursor: DisasterRecoveryCursorEnvelope
): ControlTenantDisasterRecoveryLookupStage {
  if (cursor.stage && LOOKUP_STAGES.includes(cursor.stage)) {
    return cursor.stage;
  }
  switch (row.lookup_reprojection_stage) {
    case 'pending':
    case 'purging_existing':
      return 'cleanup';
    // Retirement writes only disabled rows: resuming it from its start is idempotent.
    case 'retiring_deleted':
      return 'retire_deleted';
    case 'projecting_identifiers':
      return 'account_id';
    case 'projecting_aliases':
      return 'external_core';
    case 'verifying_counts':
    case 'complete':
      return 'verify';
  }
}

function target(row: TargetRow): ControlTenantDisasterRecoveryTarget {
  if (!SAFE_BINDING.test(row.binding_ref) || !SHA256.test(row.manifest_digest)) {
    throw new Error('control_tenant_dr_target_metadata_invalid');
  }
  return {
    shardId: row.shard_id,
    dataRole: row.data_role,
    residencyPartition: row.residency_partition,
    assignmentGeneration: Number(row.assignment_generation),
    shardGeneration: Number(row.shard_generation),
    bindingRef: row.binding_ref,
    providerDatabaseId: row.provider_database_id,
    migrationStreamId: row.migration_stream_id,
    releaseId: row.release_id,
    manifestDigest: row.manifest_digest,
    restoreConfirmedAt: row.restore_confirmed_at,
    migrationVerifiedAt: row.migration_verified_at,
    lookupReprojectedAt: row.lookup_reprojected_at,
    bindingSmokeVerifiedAt: row.binding_smoke_verified_at,
  };
}

function view(
  row: RecoveryRow,
  targets: TargetRow[],
  now: number
): ControlTenantDisasterRecoveryView {
  const cursor = parseDisasterRecoveryCursor(row.lookup_reprojection_cursor_json);
  const logicalState = resolveLogicalState(row);
  const stage = resolveLogicalLookupStage(row, cursor);
  const drainNotBefore =
    cursor.drainNotBefore ??
    (row.fenced_at !== null ? Number(row.fenced_at) + DRAIN_SECONDS : null);
  const verifiedRows = Number(cursor.verifiedRows ?? row.lookup_expected_row_count ?? 0);
  const leaseOwner = cursor.leaseOwner ?? null;
  const leaseExpiresAt = cursor.leaseExpiresAt ?? null;
  const registryDigest = cursor.registryDigest ?? null;
  const reassert = parseReassertCursor(row.deletion_reassert_cursor_json);

  return {
    operationId: row.operation_id,
    environmentId: row.environment_id,
    tenantId: row.tenant_id,
    state: logicalState,
    pinnedRouteGeneration: Number(row.previous_route_generation),
    denyRuntimeGeneration: cursor.denyRuntimeGeneration ?? null,
    denyRegistryGeneration: row.deny_published_generation,
    denyObservedAt: row.fenced_at,
    drainNotBefore,
    restoreReferenceRecorded: row.restore_reference !== '',
    restoredAt: row.restored_at,
    migrationVerifiedAt: row.migration_verified_at,
    lookupReprojectedAt: row.lookup_reprojected_at,
    lookupReprojection: {
      stage,
      targetIndex: Number(cursor.targetIndex ?? 0),
      afterCreatedAt: Number(cursor.afterCreatedAt ?? 0),
      afterId: cursor.afterId ?? '',
      afterRowId: Number(cursor.afterRowId ?? 0),
      projectedRows: Number(row.lookup_projected_row_count),
      verifiedRows,
      registryDigestPinned: registryDigest !== null,
      leaseActive: leaseOwner !== null && leaseExpiresAt !== null && leaseExpiresAt > now,
    },
    deletionReassert: {
      reassertCursor: {
        afterCreatedAt: Number(reassert.afterCreatedAt ?? 0),
        afterId: reassert.afterId ?? '',
      },
      reassertedAccounts: Number(row.deletion_reasserted_count ?? 0),
      deletionsReassertedAt:
        row.deletions_reasserted_at === null || row.deletions_reasserted_at === undefined
          ? null
          : Number(row.deletions_reasserted_at),
      leaseActive:
        (reassert.leaseOwner ?? null) !== null &&
        (reassert.leaseExpiresAt ?? null) !== null &&
        Number(reassert.leaseExpiresAt) > now,
    },
    bindingSmokeVerifiedAt: row.binding_smoke_verified_at,
    reactivatedRuntimeGeneration: cursor.reactivatedRuntimeGeneration ?? null,
    reactivatedAt: row.reopened_at,
    lastErrorCode: row.last_error_code,
    canCancel:
      logicalState === 'publishing_deny' &&
      row.fenced_at === null &&
      row.deny_published_generation === null,
    canConfirmRestore:
      logicalState === 'operator_restore_required' &&
      drainNotBefore !== null &&
      now >= drainNotBefore,
    canVerify: logicalState === 'verifying_restore',
    // No reopen without the deletion reassert (spec §4 "Restore"), also for a recovery that
    // passed the stage before it existed: that one is held for an operator.
    canReactivate:
      logicalState === 'ready_for_reactivation' && row.deletions_reasserted_at !== null,
    targets: targets.map(target),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function exactTargetEvidence(
  request: ControlTenantDisasterRecoveryVerificationRequest,
  expected: ControlTenantDisasterRecoveryTarget[]
): void {
  if (request.targets.length !== expected.length) {
    throw new Error('control_tenant_dr_verification_target_mismatch');
  }
  const actual = [...request.targets].sort((a, b) => a.shardId.localeCompare(b.shardId));
  const pinned = [...expected].sort((a, b) => a.shardId.localeCompare(b.shardId));
  for (let index = 0; index < pinned.length; index += 1) {
    const left = actual[index];
    const right = pinned[index];
    if (
      !left ||
      !right ||
      left.shardId !== right.shardId ||
      left.providerDatabaseId !== right.providerDatabaseId ||
      left.shardGeneration !== right.shardGeneration ||
      left.bindingRef !== right.bindingRef ||
      left.releaseId !== right.releaseId ||
      left.manifestDigest !== right.manifestDigest
    ) {
      throw new Error('control_tenant_dr_verification_target_mismatch');
    }
  }
}

function projectionShardIds(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) projectionShardIds(entry, found);
    return found;
  }
  if (!value || typeof value !== 'object') return found;
  const record = value as Record<string, unknown>;
  if (typeof record.shardId === 'string') found.add(record.shardId);
  for (const child of Object.values(record)) projectionShardIds(child, found);
  return found;
}

function nonNegativeInteger(value: unknown, code: string, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > maximum) {
    throw new Error(code);
  }
  return Number(value);
}

function lookupStage(value: unknown): ControlTenantDisasterRecoveryLookupStage {
  if (!LOOKUP_STAGES.includes(value as ControlTenantDisasterRecoveryLookupStage)) {
    throw new Error('control_tenant_dr_lookup_stage_invalid');
  }
  return value as ControlTenantDisasterRecoveryLookupStage;
}

function validLookupStageTransition(
  current: ControlTenantDisasterRecoveryLookupStage,
  next: ControlTenantDisasterRecoveryLookupStage
): boolean {
  const currentIndex = LOOKUP_STAGES.indexOf(current);
  const nextIndex = LOOKUP_STAGES.indexOf(next);
  return nextIndex === currentIndex || nextIndex === currentIndex + 1;
}

function lookupCursorId(value: unknown): string {
  if (value === '') return '';
  return id(value, 'control_tenant_dr_lookup_cursor_invalid');
}

function serviceRequiresDataRole(
  service: ServiceInventoryRow,
  role: ControlTenantDisasterRecoveryTarget['dataRole']
): boolean {
  switch (role) {
    case 'tenant_core/default':
      return Number(service.requires_tenant_core_default) === 1;
    case 'tenant_core/users':
      return Number(service.requires_tenant_core_users) === 1;
    case 'tenant_pii':
      return Number(service.requires_tenant_pii) === 1;
  }
}

export class TenantDisasterRecoveryService {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  private async readRow(
    environmentId: string,
    recoveryOperationId: string
  ): Promise<RecoveryRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM control_disaster_recovery_operations
          WHERE environment_id = ? AND operation_id = ?`
      )
      .bind(environmentId, recoveryOperationId)
      .first<RecoveryRow>();
  }

  async get(environmentIdInput: unknown, operationIdInput: unknown) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(operationIdInput);
    const row = await this.readRow(environmentId, recoveryOperationId);
    if (!row) return null;
    const targets = parseTargetsJson(row.targets_json);
    return view(row, targets, this.now());
  }

  async start(environmentIdInput: unknown, request: ControlTenantDisasterRecoveryStartRequest) {
    const environmentId = id(environmentIdInput);
    const tenantId = id(request.tenantId);
    const requestedById = id(request.requestedById);
    const idempotencyKey = id(request.idempotencyKey);
    if (request.reasonCode !== 'operator_disaster_recovery') {
      throw new Error('invalid_tenant_disaster_recovery_request');
    }
    const recoveryOperationId = await operationId(environmentId, tenantId, idempotencyKey);
    const existing = await this.get(environmentId, recoveryOperationId);
    if (existing) return existing;

    const topologyConflict = await this.db
      .prepare(
        `SELECT
           EXISTS (
             SELECT 1 FROM control_lookup_bucket_assignments
              WHERE environment_id = ?
                AND migration_state IS NOT NULL
                AND migration_state NOT IN ('complete', 'rolled_back', 'blocked')
           ) AS bucket_migration,
           EXISTS (
             SELECT 1 FROM control_key_states
              WHERE environment_id = ?
                AND record_kind = 'lookup_hmac_rotation'
                AND state NOT IN ('complete', 'blocked')
           ) AS hmac_rotation,
           EXISTS (
             SELECT 1 FROM control_operation_targets
              WHERE environment_id = ?
                AND target_kind = 'service_binding_reconciliation'
                AND status NOT IN ('succeeded', 'rolled_back', 'blocked', 'canceled', 'aborted')
           ) AS binding_reconciliation`
      )
      .bind(environmentId, environmentId, environmentId)
      .first<{
        bucket_migration: number;
        hmac_rotation: number;
        binding_reconciliation: number;
      }>();
    if (
      !topologyConflict ||
      Number(topologyConflict.bucket_migration) !== 0 ||
      Number(topologyConflict.hmac_rotation) !== 0 ||
      Number(topologyConflict.binding_reconciliation) !== 0
    ) {
      throw new Error('control_tenant_dr_lookup_topology_busy');
    }

    const activeDr = await this.db
      .prepare(
        `SELECT operation_id
           FROM control_disaster_recovery_operations
          WHERE environment_id = ? AND tenant_id = ?
            AND state NOT IN ('completed', 'canceled', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId, tenantId)
      .first<{ operation_id: string }>();
    if (activeDr) {
      throw new Error('control_tenant_dr_active_operation_conflict');
    }

    const result = await this.db
      .prepare(
        `SELECT assignment.tenant_id, policy.isolation_policy, shard.isolation_mode,
                shard.owner_tenant_id, assignment.shard_id, assignment.data_role,
                assignment.residency_partition, assignment.assignment_generation,
                shard.generation AS shard_generation, shard.binding_ref,
                resource.provider_resource_id AS provider_database_id,
                route.generation AS route_generation,
                route.payload_json AS route_payload_json,
                CASE
                  WHEN assignment.data_role = 'tenant_pii' THEN 'pii-d1'
                  ELSE 'core-d1'
                END AS migration_stream_id,
                release.release_id, release.manifest_digest,
                NULL AS restore_confirmed_at, NULL AS migration_verified_at,
                NULL AS lookup_reprojected_at, NULL AS binding_smoke_verified_at
           FROM control_tenant_shard_assignments assignment
           JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = assignment.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = assignment.tenant_id
            AND policy.state = 'active'
           JOIN control_tenant_shards shard
             ON shard.environment_id = assignment.environment_id
            AND shard.shard_id = assignment.shard_id
            AND shard.status IN ('ready', 'active')
           JOIN control_resources resource
             ON resource.environment_id = shard.environment_id
            AND resource.resource_id = shard.desired_resource_id
            AND resource.resource_class = 'managed'
            AND resource.provider_resource_id IS NOT NULL
            AND (resource.observed_state IS NULL OR resource.observed_state = 'present')
           JOIN control_registry_publications route
             ON route.environment_id = assignment.environment_id
            AND route.publication_kind = 'tenant_route_state'
            AND route.subject_key = assignment.tenant_id
            AND route.status = 'active'
           JOIN control_migration_release_catalog release
             ON release.environment_id = assignment.environment_id
            AND release.stream_id = CASE
              WHEN assignment.data_role = 'tenant_pii' THEN 'pii-d1'
              ELSE 'core-d1'
            END
            AND release.state = 'active'
          WHERE assignment.environment_id = ?
            AND assignment.record_kind = 'shard_assignment'
            AND assignment.tenant_id = ?
            AND assignment.state = 'active'
          ORDER BY assignment.data_role, assignment.residency_partition, assignment.shard_id`
      )
      .bind(environmentId, tenantId)
      .all<StartTargetQueryRow>();
    const targets = result.results;
    if (targets.length === 0) throw new Error('control_tenant_dr_active_route_missing');
    if (
      targets.some(
        (entry) =>
          entry.isolation_policy !== 'tenant_exclusive' ||
          entry.isolation_mode !== 'dedicated_tenant' ||
          entry.owner_tenant_id !== tenantId
      )
    ) {
      throw new Error('control_tenant_dr_isolation_policy_unsupported');
    }

    const routeGeneration = positiveInteger(
      targets[0]?.route_generation,
      'control_tenant_dr_route_generation_invalid'
    );
    if (targets.some((entry) => Number(entry.route_generation) !== routeGeneration)) {
      throw new Error('control_tenant_dr_route_generation_mismatch');
    }
    for (const entry of targets) {
      for (const [key, value] of Object.entries({
        shard_id: entry.shard_id,
        data_role: entry.data_role,
        residency_partition: entry.residency_partition,
        assignment_generation: entry.assignment_generation,
        shard_generation: entry.shard_generation,
        binding_ref: entry.binding_ref,
        provider_database_id: entry.provider_database_id,
        migration_stream_id: entry.migration_stream_id,
        release_id: entry.release_id,
        manifest_digest: entry.manifest_digest,
      })) {
        if (value === undefined || value === null) {
          throw new Error(`control_tenant_dr_target_${key}_missing`);
        }
      }
    }

    let projection: unknown;
    try {
      projection = JSON.parse(targets[0]?.route_payload_json ?? '{}') as unknown;
    } catch {
      throw new Error('control_tenant_dr_route_projection_invalid');
    }
    if (projection && typeof projection === 'object' && !Array.isArray(projection)) {
      const lifecycleState = (projection as Record<string, unknown>).tenantLifecycleState;
      if (lifecycleState !== undefined && lifecycleState !== 'active') {
        throw new Error('control_tenant_dr_active_route_missing');
      }
    }
    const projectedShardIds = projectionShardIds(projection);
    const assignedShardIds = new Set(targets.map((entry) => entry.shard_id));
    if (
      targets.some((entry) => !projectedShardIds.has(entry.shard_id)) ||
      [...projectedShardIds].some((shardId) => !assignedShardIds.has(shardId))
    ) {
      throw new Error('control_tenant_dr_route_projection_mismatch');
    }

    const coreTarget = targets.find((entry) => entry.migration_stream_id === 'core-d1');
    const piiTarget = targets.find((entry) => entry.migration_stream_id === 'pii-d1');
    let piiDigest = piiTarget?.manifest_digest ?? null;
    let coreDigest = coreTarget?.manifest_digest ?? null;
    if (!piiDigest || !coreDigest) {
      const catalogRows = await this.db
        .prepare(
          `SELECT stream_id, manifest_digest
             FROM control_migration_release_catalog
            WHERE environment_id = ? AND state = 'active'
              AND stream_id IN ('core-d1', 'pii-d1')`
        )
        .bind(environmentId)
        .all<{ stream_id: string; manifest_digest: string }>();
      for (const row of catalogRows.results) {
        if (row.stream_id === 'core-d1' && !coreDigest) coreDigest = row.manifest_digest;
        if (row.stream_id === 'pii-d1' && !piiDigest) piiDigest = row.manifest_digest;
      }
    }
    const pinnedCoreDigest = coreDigest ?? piiDigest ?? ZERO_DIGEST;
    const pinnedPiiDigest = piiDigest ?? coreDigest ?? ZERO_DIGEST;
    const pinnedReleaseId = targets[0].release_id;

    const storedTargets: TargetRow[] = targets.map((entry) => ({
      shard_id: entry.shard_id,
      data_role: entry.data_role,
      residency_partition: entry.residency_partition,
      assignment_generation: Number(entry.assignment_generation),
      shard_generation: Number(entry.shard_generation),
      binding_ref: entry.binding_ref,
      provider_database_id: entry.provider_database_id,
      migration_stream_id: entry.migration_stream_id,
      release_id: entry.release_id,
      manifest_digest: entry.manifest_digest,
      restore_confirmed_at: null,
      migration_verified_at: null,
      lookup_reprojected_at: null,
      binding_smoke_verified_at: null,
    }));

    const initialCursor: DisasterRecoveryCursorEnvelope = {
      stage: 'cleanup',
      targetIndex: 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
      verifiedRows: 0,
      fencingToken: 0,
    };

    const now = this.now();
    const steps = [
      { key: 'publish_signed_deny', order: 10 },
      { key: 'drain_runtime_snapshots', order: 20 },
      { key: 'operator_restore', order: 30 },
      { key: 'verify_migrations', order: 40 },
      { key: 'reassert_deletions', order: 45 },
      { key: 'reproject_lookup', order: 50 },
      { key: 'verify_runtime_bindings', order: 60 },
      { key: 'reconcile_worker_bindings', order: 61 },
      { key: 'smoke_bindings', order: 62 },
      { key: 'stabilize_bindings', order: 63 },
      { key: 'reactivate_route', order: 70 },
    ];
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, created_at, started_at, updated_at
           ) VALUES (?, ?, 'tenant_disaster_recovery', ?, 'running', 'admin', ?, 1, ?, ?, ?)`
        )
        .bind(recoveryOperationId, environmentId, idempotencyKey, requestedById, now, now, now),
      this.db
        .prepare(
          `INSERT INTO control_disaster_recovery_operations (
             operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
             restore_reference, pinned_release_id, pinned_core_manifest_digest,
             pinned_pii_manifest_digest, previous_route_generation, recovery_route_generation,
             state, lookup_reprojection_stage, lookup_reprojection_cursor_json,
             targets_json, created_at, updated_at
           ) VALUES (?, ?, ?, 'tenant_exclusive', ?, '', ?, ?, ?, ?, ?, 'fencing',
                     'pending', ?, ?, ?, ?)`
        )
        .bind(
          recoveryOperationId,
          environmentId,
          tenantId,
          request.reasonCode,
          pinnedReleaseId,
          pinnedCoreDigest,
          pinnedPiiDigest,
          routeGeneration,
          routeGeneration + 1,
          JSON.stringify(initialCursor),
          JSON.stringify(storedTargets),
          now,
          now
        ),
      ...steps.map((step, index) =>
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, created_at, updated_at
             ) VALUES (?, 'step', ?, ?, ?, ?, 0, ?, ?)`
          )
          .bind(
            recoveryOperationId,
            step.key,
            environmentId,
            step.order,
            index === 0 ? 'running' : 'queued',
            now,
            now
          )
      ),
      this.audit(
        recoveryOperationId,
        environmentId,
        'control.tenant_dr.requested',
        requestedById,
        tenantId,
        'succeeded',
        { targetCount: storedTargets.length, pinnedRouteGeneration: routeGeneration },
        now
      ),
    ]);
    return this.required(environmentId, recoveryOperationId);
  }

  async observeDeny(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryDenyObservationRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const runtimeGeneration = positiveInteger(
      request.runtimeGeneration,
      'control_tenant_dr_deny_generation_invalid'
    );
    const denyRegistryGeneration = positiveInteger(
      request.denyRegistryGeneration,
      'control_tenant_dr_deny_generation_invalid'
    );
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const current = view(raw, parseTargetsJson(raw.targets_json), this.now());
    if (current.state !== 'publishing_deny') {
      if (
        current.denyRuntimeGeneration === runtimeGeneration &&
        current.denyRegistryGeneration === denyRegistryGeneration
      ) {
        return current;
      }
      throw new Error('control_tenant_dr_deny_observation_conflict');
    }
    const now = this.now();
    const drainNotBefore = now + DRAIN_SECONDS;
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    const nextCursor = serializeCursor(cursor, {
      denyRuntimeGeneration: runtimeGeneration,
      drainNotBefore,
    });
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET deny_published_generation = ?,
                  fenced_at = ?,
                  lookup_reprojection_cursor_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'fencing'
              AND deny_published_generation IS NULL
              AND fenced_at IS NULL`
        )
        .bind(denyRegistryGeneration, now, nextCursor, now, environmentId, recoveryOperationId),
      this.completeStep(recoveryOperationId, 'publish_signed_deny', now),
      this.startStep(recoveryOperationId, 'drain_runtime_snapshots', now),
    ]);
    if (result[0]?.meta.changes !== 1) {
      const existing = await this.required(environmentId, recoveryOperationId);
      if (
        existing.denyRuntimeGeneration !== runtimeGeneration ||
        existing.denyRegistryGeneration !== denyRegistryGeneration
      ) {
        throw new Error('control_tenant_dr_deny_observation_conflict');
      }
      return existing;
    }
    return this.required(environmentId, recoveryOperationId);
  }

  async reconcileDrain(environmentIdInput?: unknown) {
    const now = this.now();
    const environmentId =
      environmentIdInput === undefined ? null : id(environmentIdInput, 'invalid_environment_id');
    const query = environmentId
      ? this.db
          .prepare(
            `SELECT operation_id, environment_id, fenced_at, lookup_reprojection_cursor_json
               FROM control_disaster_recovery_operations
              WHERE state = 'fencing'
                AND fenced_at IS NOT NULL
                AND deny_published_generation IS NOT NULL
                AND environment_id = ?
              ORDER BY fenced_at, operation_id LIMIT 50`
          )
          .bind(environmentId)
      : this.db.prepare(
          `SELECT operation_id, environment_id, fenced_at, lookup_reprojection_cursor_json
               FROM control_disaster_recovery_operations
              WHERE state = 'fencing'
                AND fenced_at IS NOT NULL
                AND deny_published_generation IS NOT NULL
              ORDER BY fenced_at, operation_id LIMIT 50`
        );
    const candidates = await query.all<{
      operation_id: string;
      environment_id: string;
      fenced_at: number;
      lookup_reprojection_cursor_json: string;
    }>();
    const due = candidates.results
      .filter((row) => {
        const cursor = parseDisasterRecoveryCursor(row.lookup_reprojection_cursor_json);
        const drainNotBefore = cursor.drainNotBefore ?? Number(row.fenced_at) + DRAIN_SECONDS;
        return drainNotBefore <= now;
      })
      .slice(0, 25);

    let advanced = 0;
    for (const row of due) {
      const batchRes = await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_disaster_recovery_operations
                SET state = 'awaiting_restore', updated_at = ?
              WHERE operation_id = ? AND environment_id = ?
                AND state = 'fencing'
                AND fenced_at IS NOT NULL
                AND deny_published_generation IS NOT NULL`
          )
          .bind(now, row.operation_id, row.environment_id),
        this.completeStep(row.operation_id, 'drain_runtime_snapshots', now),
        this.startStep(row.operation_id, 'operator_restore', now),
      ]);
      if ((batchRes[0]?.meta.changes ?? 0) === 1) {
        advanced += 1;
      }
    }
    return { advanced };
  }

  async confirmRestore(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryRestoreConfirmationRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const requestedById = id(request.requestedById);
    const idempotencyKey = id(request.idempotencyKey);
    if (!SHA256.test(request.restoreReferenceDigest)) {
      throw new Error('control_tenant_dr_restore_reference_invalid');
    }
    const restoredAt = positiveInteger(request.restoredAt, 'control_tenant_dr_restored_at_invalid');
    const now = this.now();
    if (restoredAt > now + 300) throw new Error('control_tenant_dr_restored_at_invalid');
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const targets = parseTargetsJson(raw.targets_json);
    const current = view(raw, targets, now);
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    if (!current.canConfirmRestore) {
      if (
        raw.restore_confirm_idempotency_key === idempotencyKey &&
        raw.restore_reference === request.restoreReferenceDigest &&
        Number(raw.restored_at) === restoredAt &&
        cursor.restoreConfirmedBy === requestedById
      ) {
        return current;
      }
      throw new Error(
        raw.restore_confirm_idempotency_key === null
          ? 'control_tenant_dr_restore_not_allowed'
          : 'control_tenant_dr_restore_idempotency_conflict'
      );
    }

    const updatedTargets = targets.map((entry) => ({
      ...entry,
      restore_confirmed_at: now,
    }));
    const nextCursor = serializeCursor(cursor, {
      restoreConfirmedBy: requestedById,
    });

    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET state = 'verifying_migrations',
                  restore_reference = ?,
                  restored_at = ?,
                  restore_confirm_idempotency_key = ?,
                  lookup_reprojection_cursor_json = ?,
                  targets_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'awaiting_restore'
              AND restore_confirm_idempotency_key IS NULL`
        )
        .bind(
          request.restoreReferenceDigest,
          restoredAt,
          idempotencyKey,
          nextCursor,
          JSON.stringify(updatedTargets),
          now,
          environmentId,
          recoveryOperationId
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded',
                  progress_current = CASE
                    WHEN progress_total IS NULL THEN progress_current ELSE progress_total
                  END,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'operator_restore' AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations recovery
                 WHERE recovery.operation_id = ? AND recovery.environment_id = ?
                   AND recovery.restore_confirm_idempotency_key = ?
              )`
        )
        .bind(now, now, recoveryOperationId, recoveryOperationId, environmentId, idempotencyKey),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'verify_migrations'
              AND status IN ('queued', 'waiting_retry', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations recovery
                 WHERE recovery.operation_id = ? AND recovery.environment_id = ?
                   AND recovery.restore_confirm_idempotency_key = ?
              )`
        )
        .bind(now, now, recoveryOperationId, recoveryOperationId, environmentId, idempotencyKey),
      this.audit(
        recoveryOperationId,
        environmentId,
        'control.tenant_dr.restore_confirmed',
        requestedById,
        current.tenantId,
        'succeeded',
        { restoreReferenceRecorded: true, restoredAt },
        now
      ),
    ]);
    if (result[0]?.meta.changes !== 1) throw new Error('control_tenant_dr_restore_conflict');
    return this.required(environmentId, recoveryOperationId);
  }

  async claimLookupReprojection(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryLookupClaimRequest
  ): Promise<ControlTenantDisasterRecoveryLookupWork> {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const ownerId = id(request.ownerId, 'control_tenant_dr_lookup_owner_invalid');
    if (!SHA256.test(request.registryDigest)) {
      throw new Error('control_tenant_dr_lookup_registry_digest_invalid');
    }
    const lookupShardCount = positiveInteger(
      request.lookupShardCount,
      'control_tenant_dr_lookup_shard_count_invalid'
    );
    if (lookupShardCount > LOOKUP_VIRTUAL_BUCKET_COUNT) {
      throw new Error('control_tenant_dr_lookup_shard_count_invalid');
    }
    const now = this.now();
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw || raw.state !== 'reprojecting_lookup') {
      throw new Error('control_tenant_dr_lookup_claim_conflict');
    }
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    const pinnedDigest = cursor.registryDigest ?? null;
    const pinnedShardCount = cursor.lookupShardCount ?? null;
    const leaseOwner = cursor.leaseOwner ?? null;
    const leaseExpiresAt = cursor.leaseExpiresAt ?? null;
    if (
      (pinnedDigest !== null && pinnedDigest !== request.registryDigest) ||
      (pinnedShardCount !== null && pinnedShardCount !== lookupShardCount) ||
      (leaseOwner !== null &&
        leaseOwner !== ownerId &&
        leaseExpiresAt !== null &&
        leaseExpiresAt > now)
    ) {
      throw new Error('control_tenant_dr_lookup_claim_conflict');
    }

    const logicalStage = resolveLogicalLookupStage(raw, cursor);
    const nextFencingToken = Number(cursor.fencingToken ?? 0) + 1;
    const nextCursor = serializeCursor(cursor, {
      stage: logicalStage,
      targetIndex: Number(cursor.targetIndex ?? 0),
      afterCreatedAt: Number(cursor.afterCreatedAt ?? 0),
      afterId: cursor.afterId ?? '',
      afterRowId: Number(cursor.afterRowId ?? 0),
      verifiedRows: Number(cursor.verifiedRows ?? rowExpectedCount(raw)),
      registryDigest: pinnedDigest ?? request.registryDigest,
      lookupShardCount: pinnedShardCount ?? lookupShardCount,
      leaseOwner: ownerId,
      fencingToken: nextFencingToken,
      leaseExpiresAt: now + LOOKUP_LEASE_SECONDS,
    });

    const result = await this.db
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET lookup_reprojection_stage = ?,
                lookup_reprojection_cursor_json = ?,
                updated_at = ?
          WHERE environment_id = ? AND operation_id = ?
            AND state = 'reprojecting_lookup'
            AND lookup_reprojection_cursor_json = ?`
      )
      .bind(
        physicalLookupStage(logicalStage),
        nextCursor,
        now,
        environmentId,
        recoveryOperationId,
        raw.lookup_reprojection_cursor_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('control_tenant_dr_lookup_claim_conflict');
    }
    return this.lookupWork(environmentId, recoveryOperationId);
  }

  async claimNextLookupReprojection(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryLookupClaimNextRequest
  ): Promise<ControlTenantDisasterRecoveryLookupWork | null> {
    const environmentId = id(environmentIdInput);
    const now = this.now();
    const rows = await this.db
      .prepare(
        `SELECT operation_id, lookup_reprojection_cursor_json
           FROM control_disaster_recovery_operations
          WHERE environment_id = ? AND state = 'reprojecting_lookup'
          ORDER BY updated_at, operation_id LIMIT 25`
      )
      .bind(environmentId)
      .all<{ operation_id: string; lookup_reprojection_cursor_json: string }>();
    const eligible = rows.results.find((entry) => {
      const cursor = parseDisasterRecoveryCursor(entry.lookup_reprojection_cursor_json);
      const leaseOwner = cursor.leaseOwner ?? null;
      const leaseExpiresAt = cursor.leaseExpiresAt ?? null;
      return (
        leaseOwner === null ||
        leaseOwner === request.ownerId ||
        leaseExpiresAt === null ||
        leaseExpiresAt <= now
      );
    });
    if (!eligible) return null;
    return this.claimLookupReprojection(environmentId, {
      ...request,
      operationId: eligible.operation_id,
    });
  }

  async checkpointLookupReprojection(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryLookupCheckpointRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const ownerId = id(request.ownerId, 'control_tenant_dr_lookup_owner_invalid');
    if (!SHA256.test(request.registryDigest)) {
      throw new Error('control_tenant_dr_lookup_registry_digest_invalid');
    }
    const fencingToken = positiveInteger(
      request.fencingToken,
      'control_tenant_dr_lookup_fencing_invalid'
    );
    const lookupShardCount = positiveInteger(
      request.lookupShardCount,
      'control_tenant_dr_lookup_shard_count_invalid'
    );
    const stage = lookupStage(request.stage);
    const nextStage = lookupStage(request.nextStage);
    if (!validLookupStageTransition(stage, nextStage)) {
      throw new Error('control_tenant_dr_lookup_stage_transition_invalid');
    }
    const targetIndex = nonNegativeInteger(
      request.targetIndex,
      'control_tenant_dr_lookup_cursor_invalid',
      LOOKUP_VIRTUAL_BUCKET_COUNT
    );
    const afterCreatedAt = nonNegativeInteger(
      request.afterCreatedAt,
      'control_tenant_dr_lookup_cursor_invalid'
    );
    const afterId = lookupCursorId(request.afterId);
    const afterRowId = nonNegativeInteger(
      request.afterRowId,
      'control_tenant_dr_lookup_cursor_invalid'
    );
    const projectedRowsDelta = nonNegativeInteger(
      request.projectedRowsDelta,
      'control_tenant_dr_lookup_count_invalid',
      1000
    );
    const verifiedRowsDelta = nonNegativeInteger(
      request.verifiedRowsDelta,
      'control_tenant_dr_lookup_count_invalid',
      250
    );
    const now = this.now();
    const raw = await this.readRow(environmentId, recoveryOperationId);
    const current = await this.lookupWork(environmentId, recoveryOperationId);
    if (
      !raw ||
      current.ownerId !== ownerId ||
      current.fencingToken !== fencingToken ||
      current.registryDigest !== request.registryDigest ||
      current.lookupShardCount !== lookupShardCount ||
      current.progress.stage !== stage ||
      current.leaseExpiresAt <= now
    ) {
      throw new Error('control_tenant_dr_lookup_stale_lease');
    }
    if (stage !== nextStage) {
      if (targetIndex !== 0 || afterCreatedAt !== 0 || afterId !== '' || afterRowId !== 0) {
        throw new Error('control_tenant_dr_lookup_cursor_invalid');
      }
    } else {
      const progress = current.progress;
      const sameTarget = targetIndex === progress.targetIndex;
      const nextTarget = targetIndex === progress.targetIndex + 1;
      if (
        (!sameTarget && !nextTarget) ||
        (nextTarget && (afterCreatedAt !== 0 || afterId !== '' || afterRowId !== 0)) ||
        (sameTarget &&
          (afterCreatedAt < progress.afterCreatedAt ||
            (afterCreatedAt === progress.afterCreatedAt && afterId < progress.afterId) ||
            afterRowId < progress.afterRowId))
      ) {
        throw new Error('control_tenant_dr_lookup_cursor_invalid');
      }
    }

    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    const nextVerifiedRows = current.progress.verifiedRows + verifiedRowsDelta;
    const nextCursor = serializeCursor(cursor, {
      stage: nextStage,
      targetIndex,
      afterCreatedAt,
      afterId,
      afterRowId,
      verifiedRows: nextVerifiedRows,
      leaseOwner: null,
      leaseExpiresAt: null,
    });

    const result = await this.db
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET lookup_reprojection_stage = ?,
                lookup_reprojection_cursor_json = ?,
                lookup_projected_row_count = lookup_projected_row_count + ?,
                lookup_expected_row_count = ?,
                updated_at = ?
          WHERE environment_id = ? AND operation_id = ?
            AND state = 'reprojecting_lookup'
            AND lookup_reprojection_cursor_json = ?`
      )
      .bind(
        physicalLookupStage(nextStage),
        nextCursor,
        projectedRowsDelta,
        nextVerifiedRows,
        now,
        environmentId,
        recoveryOperationId,
        raw.lookup_reprojection_cursor_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('control_tenant_dr_lookup_stale_lease');
    }
    return this.required(environmentId, recoveryOperationId);
  }

  async completeLookupReprojection(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryLookupCompleteRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const ownerId = id(request.ownerId, 'control_tenant_dr_lookup_owner_invalid');
    const fencingToken = positiveInteger(
      request.fencingToken,
      'control_tenant_dr_lookup_fencing_invalid'
    );
    if (!SHA256.test(request.registryDigest)) {
      throw new Error('control_tenant_dr_lookup_registry_digest_invalid');
    }
    const now = this.now();
    const raw = await this.readRow(environmentId, recoveryOperationId);
    const work = await this.lookupWork(environmentId, recoveryOperationId);
    if (
      !raw ||
      work.ownerId !== ownerId ||
      work.fencingToken !== fencingToken ||
      work.registryDigest !== request.registryDigest ||
      work.progress.stage !== 'verify' ||
      work.progress.targetIndex !== work.lookupShardCount ||
      work.progress.afterRowId !== 0 ||
      work.progress.projectedRows !== work.progress.verifiedRows ||
      work.leaseExpiresAt <= now
    ) {
      throw new Error('control_tenant_dr_lookup_completion_invalid');
    }
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    const nextCursor = serializeCursor(cursor, {
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    const released = await this.db
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET lookup_reprojection_stage = 'complete',
                lookup_reprojection_cursor_json = ?,
                updated_at = ?
          WHERE environment_id = ? AND operation_id = ?
            AND state = 'reprojecting_lookup'
            AND lookup_reprojection_cursor_json = ?`
      )
      .bind(
        nextCursor,
        now,
        environmentId,
        recoveryOperationId,
        raw.lookup_reprojection_cursor_json
      )
      .run();
    if ((released.meta.changes ?? 0) !== 1) {
      throw new Error('control_tenant_dr_lookup_stale_lease');
    }
    return this.recordVerification(environmentId, {
      operationId: recoveryOperationId,
      stage: 'lookup_reprojection',
      pinnedRouteGeneration: work.pinnedRouteGeneration,
      targets: work.targets.map((entry) => ({
        shardId: entry.shardId,
        providerDatabaseId: entry.providerDatabaseId,
        shardGeneration: entry.shardGeneration,
        bindingRef: entry.bindingRef,
        releaseId: entry.releaseId,
        manifestDigest: entry.manifestDigest,
      })),
    });
  }

  /**
   * Leases the next recovery in `reasserting_deletions` to a reassert worker (spec §4 "Restore").
   * The lease lives in `deletion_reassert_cursor_json`, beside the page cursor; a later claim takes
   * it over only once it expired.
   */
  async claimNextDeletionReassert(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryDeletionReassertClaimNextRequest
  ): Promise<ControlTenantDisasterRecoveryDeletionReassertWork | null> {
    const environmentId = id(environmentIdInput);
    const ownerId = id(request.ownerId, 'control_tenant_dr_reassert_owner_invalid');
    const now = this.now();
    const rows = await this.db
      .prepare(
        `SELECT operation_id, deletion_reassert_cursor_json
           FROM control_disaster_recovery_operations
          WHERE environment_id = ? AND state = 'reasserting_deletions'
            AND deletions_reasserted_at IS NULL
          ORDER BY updated_at, operation_id LIMIT 25`
      )
      .bind(environmentId)
      .all<{ operation_id: string; deletion_reassert_cursor_json: string }>();
    const eligible = rows.results.find((entry) => {
      const cursor = parseReassertCursor(entry.deletion_reassert_cursor_json);
      const leaseOwner = cursor.leaseOwner ?? null;
      const leaseExpiresAt = cursor.leaseExpiresAt ?? null;
      return (
        leaseOwner === null ||
        leaseOwner === ownerId ||
        leaseExpiresAt === null ||
        leaseExpiresAt <= now
      );
    });
    if (!eligible) return null;
    const recoveryOperationId = eligible.operation_id;
    const cursor = parseReassertCursor(eligible.deletion_reassert_cursor_json);
    const nextCursor = JSON.stringify({
      afterCreatedAt: Number(cursor.afterCreatedAt ?? 0),
      afterId: cursor.afterId ?? '',
      leaseOwner: ownerId,
      fencingToken: Number(cursor.fencingToken ?? 0) + 1,
      leaseExpiresAt: now + REASSERT_LEASE_SECONDS,
    } satisfies DeletionReassertCursor);
    const result = await this.db
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET deletion_reassert_cursor_json = ?, updated_at = ?
          WHERE environment_id = ? AND operation_id = ?
            AND state = 'reasserting_deletions' AND deletions_reasserted_at IS NULL
            AND deletion_reassert_cursor_json = ?`
      )
      .bind(
        nextCursor,
        now,
        environmentId,
        recoveryOperationId,
        eligible.deletion_reassert_cursor_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('control_tenant_dr_reassert_claim_conflict');
    }
    return this.deletionReassertWork(environmentId, recoveryOperationId);
  }

  /** Records a reassert page: the cursor moves forward and the lease is released. */
  async checkpointDeletionReassert(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryDeletionReassertCheckpointRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const afterCreatedAt = nonNegativeInteger(
      request.afterCreatedAt,
      'control_tenant_dr_reassert_cursor_invalid'
    );
    const afterId = lookupCursorId(request.afterId);
    const reassertedDelta = nonNegativeInteger(
      request.reassertedDelta,
      'control_tenant_dr_reassert_count_invalid',
      REASSERT_DELTA_MAX
    );
    const { raw, work } = await this.heldDeletionReassert(
      environmentId,
      recoveryOperationId,
      request
    );
    if (
      afterCreatedAt < work.cursor.afterCreatedAt ||
      (afterCreatedAt === work.cursor.afterCreatedAt && afterId < work.cursor.afterId)
    ) {
      throw new Error('control_tenant_dr_reassert_cursor_invalid');
    }
    const now = this.now();
    const nextCursor = JSON.stringify({
      afterCreatedAt,
      afterId,
      leaseOwner: null,
      fencingToken: work.fencingToken,
      leaseExpiresAt: null,
    } satisfies DeletionReassertCursor);
    const result = await this.db
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET deletion_reassert_cursor_json = ?,
                deletion_reasserted_count = deletion_reasserted_count + ?,
                updated_at = ?
          WHERE environment_id = ? AND operation_id = ?
            AND state = 'reasserting_deletions' AND deletions_reasserted_at IS NULL
            AND deletion_reassert_cursor_json = ?`
      )
      .bind(
        nextCursor,
        reassertedDelta,
        now,
        environmentId,
        recoveryOperationId,
        raw.deletion_reassert_cursor_json
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) {
      throw new Error('control_tenant_dr_reassert_stale_lease');
    }
    return this.required(environmentId, recoveryOperationId);
  }

  /**
   * The last page is done: records `deletions_reasserted_at`, then moves the recovery on to the
   * Lookup reprojection. That CAS requires `deletions_reasserted_at IS NOT NULL`, so no path
   * reaches `reprojecting_lookup` (and later reactivation) without the reassert.
   */
  async completeDeletionReassert(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryDeletionReassertCompleteRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const { raw, work } = await this.heldDeletionReassert(
      environmentId,
      recoveryOperationId,
      request
    );
    const now = this.now();
    const released = JSON.stringify({
      afterCreatedAt: work.cursor.afterCreatedAt,
      afterId: work.cursor.afterId,
      leaseOwner: null,
      fencingToken: work.fencingToken,
      leaseExpiresAt: null,
    } satisfies DeletionReassertCursor);
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET deletions_reasserted_at = ?, deletion_reassert_cursor_json = ?, updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'reasserting_deletions' AND deletions_reasserted_at IS NULL
              AND deletion_reassert_cursor_json = ?`
        )
        .bind(
          now,
          released,
          now,
          environmentId,
          recoveryOperationId,
          raw.deletion_reassert_cursor_json
        ),
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET state = 'reprojecting_lookup', updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'reasserting_deletions' AND deletions_reasserted_at IS NOT NULL`
        )
        .bind(now, environmentId, recoveryOperationId),
      // The steps move only with the state: a lost CAS above leaves them as they were.
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded',
                  progress_current = CASE
                    WHEN progress_total IS NULL THEN progress_current ELSE progress_total
                  END,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'reassert_deletions'
              AND status = 'running' AND ${REASSERTED_NOW}`
        )
        .bind(now, now, recoveryOperationId, environmentId, recoveryOperationId, now),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'reproject_lookup'
              AND status IN ('queued', 'waiting_retry', 'blocked') AND ${REASSERTED_NOW}`
        )
        .bind(now, now, recoveryOperationId, environmentId, recoveryOperationId, now),
    ]);
    if (result[0]?.meta.changes !== 1 || result[1]?.meta.changes !== 1) {
      throw new Error('control_tenant_dr_reassert_stale_lease');
    }
    return this.required(environmentId, recoveryOperationId);
  }

  private async heldDeletionReassert(
    environmentId: string,
    recoveryOperationId: string,
    request: { ownerId: unknown; fencingToken: unknown }
  ) {
    const ownerId = id(request.ownerId, 'control_tenant_dr_reassert_owner_invalid');
    const fencingToken = positiveInteger(
      request.fencingToken,
      'control_tenant_dr_reassert_fencing_invalid'
    );
    const raw = await this.readRow(environmentId, recoveryOperationId);
    const work = await this.deletionReassertWork(environmentId, recoveryOperationId);
    if (
      !raw ||
      work.ownerId !== ownerId ||
      work.fencingToken !== fencingToken ||
      work.leaseExpiresAt <= this.now()
    ) {
      throw new Error('control_tenant_dr_reassert_stale_lease');
    }
    return { raw, work };
  }

  private async deletionReassertWork(
    environmentId: string,
    recoveryOperationId: string
  ): Promise<ControlTenantDisasterRecoveryDeletionReassertWork> {
    const row = await this.readRow(environmentId, recoveryOperationId);
    if (!row || row.state !== 'reasserting_deletions' || row.deletions_reasserted_at !== null) {
      throw new Error('control_tenant_dr_reassert_work_unavailable');
    }
    const cursor = parseReassertCursor(row.deletion_reassert_cursor_json);
    if (!cursor.leaseOwner || !cursor.leaseExpiresAt || !cursor.fencingToken) {
      throw new Error('control_tenant_dr_reassert_work_unavailable');
    }
    const targets = parseTargetsJson(row.targets_json).map(target);
    // The route a reassert rebuilds names the residency policy of the recovered shards: one.
    const placeholders = targets.map(() => '?').join(', ');
    const policies = await this.db
      .prepare(
        `SELECT DISTINCT residency_policy_id FROM control_tenant_shards
          WHERE environment_id = ? AND shard_id IN (${placeholders})`
      )
      .bind(environmentId, ...targets.map((entry) => entry.shardId))
      .all<{ residency_policy_id: string }>();
    const policy = policies.results.length === 1 ? policies.results[0] : undefined;
    if (!policy || !SAFE_ID.test(policy.residency_policy_id) || targets.length === 0) {
      throw new Error('control_tenant_dr_reassert_residency_invalid');
    }
    return {
      operationId: row.operation_id,
      environmentId: row.environment_id,
      tenantId: row.tenant_id,
      residencyPolicyId: policy.residency_policy_id,
      ownerId: cursor.leaseOwner,
      fencingToken: Number(cursor.fencingToken),
      leaseExpiresAt: Number(cursor.leaseExpiresAt),
      cursor: { afterCreatedAt: Number(cursor.afterCreatedAt ?? 0), afterId: cursor.afterId ?? '' },
      reassertedAccounts: Number(row.deletion_reasserted_count ?? 0),
      targets,
    };
  }

  async recordVerification(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryVerificationRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const storedTargets = parseTargetsJson(raw.targets_json);
    const current = view(raw, storedTargets, this.now());
    if (request.pinnedRouteGeneration !== current.pinnedRouteGeneration) {
      throw new Error('control_tenant_dr_stale_route_generation');
    }
    exactTargetEvidence(request, current.targets);
    const expected = {
      migration: {
        logicalState: 'verifying_restore',
        dbState: 'verifying_migrations',
        // The restored deletions are re-run before the Lookup is rebuilt (spec §4 "Restore").
        nextDbState: 'reasserting_deletions',
        column: 'migration_verified_at',
        targetField: 'migration_verified_at' as const,
        step: 'verify_migrations',
        nextStep: 'reassert_deletions',
      },
      lookup_reprojection: {
        logicalState: 'reprojecting_lookup',
        dbState: 'reprojecting_lookup',
        nextDbState: 'verifying_bindings',
        column: 'lookup_reprojected_at',
        targetField: 'lookup_reprojected_at' as const,
        step: 'reproject_lookup',
        nextStep: 'verify_runtime_bindings',
      },
      binding_smoke: {
        logicalState: 'smoke_verifying',
        dbState: 'verifying_bindings',
        nextDbState: 'ready_for_reopen',
        column: 'binding_smoke_verified_at',
        targetField: 'binding_smoke_verified_at' as const,
        step: 'verify_runtime_bindings',
        nextStep: null,
      },
    } as const;
    const transition = expected[request.stage];
    if (!transition || current.state !== transition.logicalState) {
      throw new Error('control_tenant_dr_verification_stage_invalid');
    }
    const expectedBindings =
      request.stage === 'lookup_reprojection' || request.stage === 'binding_smoke'
        ? await this.expectedBindingTargets(environmentId, storedTargets)
        : [];
    if (request.stage === 'lookup_reprojection') {
      if (
        expectedBindings.length === 0 ||
        current.targets.some(
          (recoveryTarget) =>
            !expectedBindings.some(
              (bindingTarget) => bindingTarget.shard_id === recoveryTarget.shardId
            )
        )
      ) {
        throw new Error('control_tenant_dr_binding_targets_missing');
      }
    }
    if (request.stage === 'binding_smoke') {
      await this.assertBindingSmokeComplete(environmentId, recoveryOperationId, expectedBindings);
    }

    const now = this.now();
    const updatedTargets = storedTargets.map((entry) => ({
      ...entry,
      [transition.targetField]: now,
    }));

    const statements = [
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET state = ?,
                  ${transition.column} = ?,
                  targets_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ? AND state = ?`
        )
        .bind(
          transition.nextDbState,
          now,
          JSON.stringify(updatedTargets),
          now,
          environmentId,
          recoveryOperationId,
          transition.dbState
        ),
      this.completeStep(recoveryOperationId, transition.step, now),
      ...(transition.nextStep
        ? [this.startStep(recoveryOperationId, transition.nextStep, now)]
        : []),
      ...(request.stage === 'lookup_reprojection'
        ? [
            ...expectedBindings.map((bindingTarget) =>
              this.db
                .prepare(
                  `INSERT INTO control_operation_targets (
                     operation_id, target_kind, target_key, environment_id, service_name,
                     subject_id, binding_ref, secondary_key, observed_resource_id,
                     status, payload_json, created_at, updated_at
                   ) VALUES (?, 'service_binding_reconciliation', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
                   ON CONFLICT (operation_id, target_kind, target_key) DO NOTHING`
                )
                .bind(
                  recoveryOperationId,
                  `${bindingTarget.service_name}:${bindingTarget.binding_ref}`,
                  environmentId,
                  bindingTarget.service_name,
                  bindingTarget.shard_id,
                  bindingTarget.binding_ref,
                  bindingTarget.data_role,
                  bindingTarget.provider_database_id,
                  JSON.stringify({
                    residencyPartition: bindingTarget.residency_partition,
                    migrationGeneration: bindingTarget.migration_generation,
                  }),
                  now,
                  now
                )
            ),
            this.db
              .prepare(
                `UPDATE control_operation_targets
                    SET progress_total = ?, progress_current = 0, updated_at = ?
                  WHERE operation_id = ? AND target_kind = 'step'
                    AND target_key = 'verify_runtime_bindings'
                    AND status = 'running'`
              )
              .bind(expectedBindings.length, now, recoveryOperationId),
          ]
        : []),
      ...(request.stage === 'binding_smoke'
        ? [
            this.db
              .prepare(
                `UPDATE control_operations
                    SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                        last_error_redacted = NULL, updated_at = ?
                  WHERE operation_id = ? AND environment_id = ?
                    AND status IN ('running', 'waiting_retry')`
              )
              .bind(now, recoveryOperationId, environmentId),
          ]
        : []),
    ];
    const result = await this.db.batch(statements);
    if (result[0]?.meta.changes !== 1) throw new Error('control_tenant_dr_verification_conflict');
    return this.required(environmentId, recoveryOperationId);
  }

  async reconcileBindingSmoke(environmentIdInput?: unknown): Promise<{ completed: number }> {
    const environmentId = environmentIdInput === undefined ? null : id(environmentIdInput);
    const result = await this.db
      .prepare(
        `SELECT recovery.operation_id, recovery.environment_id, recovery.targets_json
           FROM control_disaster_recovery_operations recovery
           JOIN control_operations operation
             ON operation.operation_id = recovery.operation_id
            AND operation.environment_id = recovery.environment_id
          WHERE recovery.state = 'verifying_bindings'
            AND (? IS NULL OR recovery.environment_id = ?)
            AND operation.status IN ('running', 'waiting_retry')
          ORDER BY recovery.updated_at, recovery.operation_id
          LIMIT 20`
      )
      .bind(environmentId, environmentId)
      .all<{ operation_id: string; environment_id: string; targets_json: string }>();
    let completed = 0;
    for (const row of result.results) {
      const current = await this.required(row.environment_id, row.operation_id);
      const expectedBindings = await this.expectedBindingTargets(
        row.environment_id,
        parseTargetsJson(row.targets_json)
      );
      try {
        await this.assertBindingSmokeComplete(
          row.environment_id,
          row.operation_id,
          expectedBindings
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'control_tenant_dr_binding_smoke_incomplete'
        ) {
          continue;
        }
        throw error;
      }
      await this.recordVerification(row.environment_id, {
        operationId: row.operation_id,
        stage: 'binding_smoke',
        pinnedRouteGeneration: current.pinnedRouteGeneration,
        targets: current.targets.map((entry) => ({
          shardId: entry.shardId,
          providerDatabaseId: entry.providerDatabaseId,
          shardGeneration: entry.shardGeneration,
          bindingRef: entry.bindingRef,
          releaseId: entry.releaseId,
          manifestDigest: entry.manifestDigest,
        })),
      });
      completed += 1;
    }
    return { completed };
  }

  async handoffBindingSmokeToSetup(environmentIdInput?: unknown): Promise<{ handedOff: number }> {
    const environmentId = environmentIdInput === undefined ? null : id(environmentIdInput);
    const now = this.now();
    const candidates = await this.db
      .prepare(
        `SELECT recovery.operation_id, recovery.environment_id
           FROM control_disaster_recovery_operations recovery
           JOIN control_operations operation
             ON operation.operation_id = recovery.operation_id
            AND operation.environment_id = recovery.environment_id
          WHERE recovery.state = 'verifying_bindings'
            AND (? IS NULL OR recovery.environment_id = ?)
            AND operation.status IN ('running', 'waiting_retry')
            AND EXISTS (
              SELECT 1 FROM control_operation_targets target
               WHERE target.operation_id = recovery.operation_id
                 AND target.environment_id = recovery.environment_id
                 AND target.target_kind = 'service_binding_reconciliation'
                 AND target.status = 'pending'
            )
          ORDER BY recovery.updated_at, recovery.operation_id
          LIMIT 20`
      )
      .bind(environmentId, environmentId)
      .all<{ operation_id: string; environment_id: string }>();
    let handedOff = 0;
    for (const candidate of candidates.results) {
      const results = await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'blocked', last_error_code = 'operator_action_required',
                    last_error_redacted = 'Continue this operation with setup.',
                    next_attempt_at = NULL, lock_owner = NULL, lock_expires_at = NULL,
                    updated_at = ?
              WHERE operation_id = ? AND environment_id = ?
                AND status IN ('running', 'waiting_retry')`
          )
          .bind(now, candidate.operation_id, candidate.environment_id),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'blocked', last_error_code = 'operator_action_required',
                    last_error_redacted = 'Continue this operation with setup.',
                    next_attempt_at = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step'
                AND target_key IN ('verify_runtime_bindings', 'reconcile_worker_bindings')
                AND status IN ('queued', 'running')`
          )
          .bind(now, candidate.operation_id),
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, operation_id, event_type, actor_type,
               resource_kind, resource_id, outcome, redacted_payload_json, created_at
             ) VALUES (?, ?, ?, 'control.tenant_dr.operator_handoff', 'reconciler',
                       'tenant_disaster_recovery', ?, 'blocked',
                       '{"reason_code":"operator_action_required"}', ?)
             ON CONFLICT (event_id) DO NOTHING`
          )
          .bind(
            `audit:${candidate.operation_id}:binding-operator-handoff`,
            candidate.environment_id,
            candidate.operation_id,
            candidate.operation_id,
            now
          ),
      ]);
      if ((results[0]?.meta.changes ?? 0) === 1) handedOff += 1;
    }
    return { handedOff };
  }

  async requestReactivation(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryReactivationRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const requestedById = id(request.requestedById);
    const idempotencyKey = id(request.idempotencyKey);
    if (request.reasonCode !== 'operator_reactivate_recovered_tenant') {
      throw new Error('invalid_tenant_disaster_recovery_request');
    }
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const current = view(raw, parseTargetsJson(raw.targets_json), this.now());
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    if (current.state === 'reactivating' || current.state === 'succeeded') {
      if (
        raw.reopen_idempotency_key === idempotencyKey &&
        cursor.reactivationRequestedBy === requestedById
      ) {
        return current;
      }
      throw new Error('control_tenant_dr_reactivation_idempotency_conflict');
    }
    if (!current.canReactivate) throw new Error('control_tenant_dr_reactivation_not_allowed');
    const now = this.now();
    const nextCursor = serializeCursor(cursor, {
      reactivationRequestedBy: requestedById,
    });
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET reopen_idempotency_key = ?,
                  lookup_reprojection_cursor_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'ready_for_reopen'
              AND migration_verified_at IS NOT NULL
              AND deletions_reasserted_at IS NOT NULL
              AND lookup_reprojected_at IS NOT NULL
              AND binding_smoke_verified_at IS NOT NULL
              AND reopen_idempotency_key IS NULL`
        )
        .bind(idempotencyKey, nextCursor, now, environmentId, recoveryOperationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'reactivate_route'
              AND status IN ('queued', 'waiting_retry', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations recovery
                 WHERE recovery.operation_id = ? AND recovery.environment_id = ?
                   AND recovery.reopen_idempotency_key = ?
              )`
        )
        .bind(now, now, recoveryOperationId, recoveryOperationId, environmentId, idempotencyKey),
    ]);
    if (result[0]?.meta.changes !== 1) {
      throw new Error('control_tenant_dr_reactivation_not_allowed');
    }
    return this.required(environmentId, recoveryOperationId);
  }

  async completeReactivation(
    environmentIdInput: unknown,
    request: ControlTenantDisasterRecoveryReactivationObservationRequest
  ) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const runtimeGeneration = positiveInteger(
      request.runtimeGeneration,
      'control_tenant_dr_reactivation_generation_invalid'
    );
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const current = view(raw, parseTargetsJson(raw.targets_json), this.now());
    if (
      current.state !== 'reactivating' ||
      request.pinnedRouteGeneration !== current.pinnedRouteGeneration ||
      runtimeGeneration <= (current.denyRuntimeGeneration ?? 0)
    ) {
      throw new Error('control_tenant_dr_reactivation_observation_invalid');
    }
    const now = this.now();
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    const nextCursor = serializeCursor(cursor, {
      reactivatedRuntimeGeneration: runtimeGeneration,
    });
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET state = 'completed',
                  reopened_at = ?,
                  lookup_reprojection_cursor_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'ready_for_reopen'
              AND reopen_idempotency_key IS NOT NULL`
        )
        .bind(now, nextCursor, now, environmentId, recoveryOperationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', completed_at = ?, updated_at = ?
            WHERE environment_id = ? AND operation_id = ? AND status = 'running'`
        )
        .bind(now, now, environmentId, recoveryOperationId),
      this.completeStep(recoveryOperationId, 'reactivate_route', now),
    ]);
    if (result[0]?.meta.changes !== 1) throw new Error('control_tenant_dr_reactivation_conflict');
    return this.required(environmentId, recoveryOperationId);
  }

  async cancel(environmentIdInput: unknown, request: ControlTenantDisasterRecoveryCancelRequest) {
    const environmentId = id(environmentIdInput);
    const recoveryOperationId = id(request.operationId);
    const requestedById = id(request.requestedById);
    const idempotencyKey = id(request.idempotencyKey);
    if (request.reasonCode !== 'operator_cancel_before_deny') {
      throw new Error('invalid_tenant_disaster_recovery_request');
    }
    const raw = await this.readRow(environmentId, recoveryOperationId);
    if (!raw) throw new Error('control_tenant_dr_operation_not_found');
    const current = view(raw, parseTargetsJson(raw.targets_json), this.now());
    const cursor = parseDisasterRecoveryCursor(raw.lookup_reprojection_cursor_json);
    if (current.state === 'canceled') {
      if (
        raw.cancel_idempotency_key === idempotencyKey &&
        cursor.cancelRequestedBy === requestedById
      ) {
        return current;
      }
      throw new Error('control_tenant_dr_cancel_idempotency_conflict');
    }
    if (!current.canCancel) throw new Error('control_tenant_dr_cancel_not_allowed');
    const now = this.now();
    const nextCursor = serializeCursor(cursor, {
      cancelRequestedBy: requestedById,
    });
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_disaster_recovery_operations
              SET state = 'canceled',
                  cancel_idempotency_key = ?,
                  canceled_at = ?,
                  lookup_reprojection_cursor_json = ?,
                  updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND state = 'fencing'
              AND deny_published_generation IS NULL
              AND fenced_at IS NULL
              AND cancel_idempotency_key IS NULL`
        )
        .bind(idempotencyKey, now, nextCursor, now, environmentId, recoveryOperationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'canceled', completed_at = ?, updated_at = ?
            WHERE environment_id = ? AND operation_id = ?
              AND status IN ('queued', 'running', 'waiting_retry', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations recovery
                 WHERE recovery.operation_id = ? AND recovery.environment_id = ?
                   AND recovery.cancel_idempotency_key = ?
              )`
        )
        .bind(
          now,
          now,
          environmentId,
          recoveryOperationId,
          recoveryOperationId,
          environmentId,
          idempotencyKey
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'canceled', completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations recovery
                 WHERE recovery.operation_id = ? AND recovery.environment_id = ?
                   AND recovery.cancel_idempotency_key = ?
              )`
        )
        .bind(now, now, recoveryOperationId, recoveryOperationId, environmentId, idempotencyKey),
      this.audit(
        recoveryOperationId,
        environmentId,
        'control.tenant_dr.canceled_before_deny',
        requestedById,
        recoveryOperationId,
        'succeeded',
        {},
        now
      ),
    ]);
    if (result[0]?.meta.changes !== 1) throw new Error('control_tenant_dr_cancel_not_allowed');
    return this.required(environmentId, recoveryOperationId);
  }

  private async lookupWork(
    environmentId: string,
    recoveryOperationId: string
  ): Promise<ControlTenantDisasterRecoveryLookupWork> {
    const row = await this.readRow(environmentId, recoveryOperationId);
    if (!row || row.state !== 'reprojecting_lookup') {
      throw new Error('control_tenant_dr_lookup_work_unavailable');
    }
    const cursor = parseDisasterRecoveryCursor(row.lookup_reprojection_cursor_json);
    if (
      !cursor.registryDigest ||
      !SHA256.test(cursor.registryDigest) ||
      !cursor.lookupShardCount ||
      cursor.lookupShardCount < 1 ||
      !cursor.leaseOwner ||
      !cursor.leaseExpiresAt
    ) {
      throw new Error('control_tenant_dr_lookup_work_unavailable');
    }
    const targets = parseTargetsJson(row.targets_json).map(target);
    return {
      operationId: row.operation_id,
      environmentId: row.environment_id,
      tenantId: row.tenant_id,
      pinnedRouteGeneration: Number(row.previous_route_generation),
      registryDigest: cursor.registryDigest,
      lookupShardCount: Number(cursor.lookupShardCount),
      ownerId: cursor.leaseOwner,
      fencingToken: Number(cursor.fencingToken ?? 0),
      leaseExpiresAt: Number(cursor.leaseExpiresAt),
      progress: {
        stage: resolveLogicalLookupStage(row, cursor),
        targetIndex: Number(cursor.targetIndex ?? 0),
        afterCreatedAt: Number(cursor.afterCreatedAt ?? 0),
        afterId: cursor.afterId ?? '',
        afterRowId: Number(cursor.afterRowId ?? 0),
        projectedRows: Number(row.lookup_projected_row_count),
        verifiedRows: Number(cursor.verifiedRows ?? rowExpectedCount(row)),
        registryDigestPinned: true,
      },
      targets,
    };
  }

  private async required(environmentId: string, recoveryOperationId: string) {
    const result = await this.get(environmentId, recoveryOperationId);
    if (!result) throw new Error('control_tenant_dr_operation_not_found');
    return result;
  }

  private async expectedBindingTargets(
    environmentId: string,
    targets: readonly TargetRow[]
  ): Promise<RecoveryBindingTargetRow[]> {
    const services = await this.db
      .prepare(
        `SELECT service_name, requires_tenant_core_default,
                requires_tenant_core_users, requires_tenant_pii
           FROM control_service_inventory
          WHERE environment_id = ?
            AND record_kind = 'service'
            AND status = 'active'
            AND service_name IS NOT NULL
          ORDER BY service_name`
      )
      .bind(environmentId)
      .all<ServiceInventoryRow>();

    const pairs: RecoveryBindingTargetRow[] = [];
    for (const service of services.results) {
      for (const recoveryTarget of targets) {
        if (serviceRequiresDataRole(service, recoveryTarget.data_role)) {
          pairs.push({
            service_name: service.service_name,
            shard_id: recoveryTarget.shard_id,
            binding_ref: recoveryTarget.binding_ref,
            data_role: recoveryTarget.data_role,
            residency_partition: recoveryTarget.residency_partition,
            migration_generation: Number(recoveryTarget.shard_generation),
            provider_database_id: recoveryTarget.provider_database_id,
          });
        }
      }
    }
    pairs.sort(
      (left, right) =>
        left.service_name.localeCompare(right.service_name) ||
        left.binding_ref.localeCompare(right.binding_ref)
    );
    return pairs;
  }

  private async assertBindingSmokeComplete(
    environmentId: string,
    recoveryOperationId: string,
    expected: RecoveryBindingTargetRow[]
  ): Promise<void> {
    if (expected.length === 0) throw new Error('control_tenant_dr_binding_targets_missing');
    const actual = await this.db
      .prepare(
        `SELECT service_name, subject_id, binding_ref, secondary_key,
                observed_resource_id, status, payload_json
           FROM control_operation_targets
          WHERE environment_id = ? AND operation_id = ?
            AND target_kind = 'service_binding_reconciliation'
          ORDER BY service_name, binding_ref`
      )
      .bind(environmentId, recoveryOperationId)
      .all<OperationBindingTargetRow>();
    if (actual.results.length !== expected.length) {
      throw new Error('control_tenant_dr_binding_smoke_incomplete');
    }
    for (let index = 0; index < expected.length; index += 1) {
      const left = actual.results[index];
      const right = expected[index];
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(left?.payload_json ?? '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
      const residencyPartition = payload.residencyPartition ?? payload.residency_partition ?? null;
      const migrationGeneration = Number(
        payload.migrationGeneration ?? payload.migration_generation ?? -1
      );
      if (
        !left ||
        !right ||
        left.service_name !== right.service_name ||
        left.subject_id !== right.shard_id ||
        left.binding_ref !== right.binding_ref ||
        left.secondary_key !== right.data_role ||
        residencyPartition !== right.residency_partition ||
        migrationGeneration !== Number(right.migration_generation) ||
        left.observed_resource_id !== right.provider_database_id
      ) {
        throw new Error('control_tenant_dr_binding_target_mismatch');
      }
      if (left.status !== 'succeeded') {
        throw new Error('control_tenant_dr_binding_smoke_incomplete');
      }
    }
    const steps = await this.db
      .prepare(
        `SELECT target_key AS step_key, status
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'step'
            AND target_key IN ('reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings')
          ORDER BY target_key`
      )
      .bind(recoveryOperationId)
      .all<{ step_key: string; status: string }>();
    if (steps.results.length !== 3 || steps.results.some((step) => step.status !== 'succeeded')) {
      throw new Error('control_tenant_dr_binding_smoke_incomplete');
    }
  }

  private startStep(recoveryOperationId: string, stepKey: string, now: number) {
    return this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', attempt_count = attempt_count + 1,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step' AND target_key = ?
            AND status IN ('queued', 'waiting_retry', 'blocked')`
      )
      .bind(now, now, recoveryOperationId, stepKey);
  }

  private completeStep(recoveryOperationId: string, stepKey: string, now: number) {
    return this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'succeeded',
                progress_current = CASE
                  WHEN progress_total IS NULL THEN progress_current ELSE progress_total
                END,
                completed_at = ?, updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step' AND target_key = ?
            AND status = 'running'`
      )
      .bind(now, now, recoveryOperationId, stepKey);
  }

  private audit(
    recoveryOperationId: string,
    environmentId: string,
    eventType: string,
    actorId: string,
    resourceId: string,
    outcome: 'succeeded' | 'blocked',
    payload: Record<string, unknown>,
    now: number
  ) {
    return this.db
      .prepare(
        `INSERT INTO control_audit_events (
           event_id, environment_id, operation_id, event_type, actor_type, actor_id,
           resource_kind, resource_id, outcome, redacted_payload_json, created_at
         ) VALUES (?, ?, ?, ?, 'admin', ?, 'tenant', ?, ?, ?, ?)
         ON CONFLICT (event_id) DO NOTHING`
      )
      .bind(
        `audit:${recoveryOperationId}:${eventType}`,
        environmentId,
        recoveryOperationId,
        eventType,
        actorId,
        resourceId,
        outcome,
        JSON.stringify(payload),
        now
      );
  }
}

function rowExpectedCount(row: RecoveryRow): number {
  return Number(row.lookup_expected_row_count ?? 0);
}
