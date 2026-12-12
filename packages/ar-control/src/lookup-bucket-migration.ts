import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  nextDirectoryRewriteFencingToken,
  type ControlLookupBucketMigrationBlockRequest,
  type ControlLookupBucketMigrationClaimRequest,
  type ControlLookupBucketMigrationCheckpointRequest,
  type ControlLookupBucketMigrationCompleteRequest,
  type ControlLookupBucketMigrationCutoverRequest,
  type ControlLookupBucketLoadSnapshotRequest,
  type ControlLookupBucketMigrationStartRequest,
  type ControlLookupBucketMigrationState,
  type ControlLookupBucketMigrationView,
  type ControlLookupBucketRouteTarget,
  type ControlLookupBucketWriteRoute,
} from '@authrim/ar-lib-core/control-plane';
import {
  LOOKUP_MAX_VIRTUAL_BUCKET,
  LOOKUP_VIRTUAL_BUCKET_COUNT,
} from '@authrim/ar-lib-core/services/lookup-directory/contract';

const LEASE_SECONDS = 2 * 60;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;

type DbBucketMigrationState =
  | 'planned'
  | 'copying'
  | 'verifying'
  | 'cutover_pending'
  | 'cutover_grace'
  | 'complete'
  | 'rolled_back'
  | 'blocked';

interface AssignmentRow {
  virtual_bucket: number;
  lookup_shard_id: string;
  assignment_generation: number;
  state: 'active' | 'copying' | 'verifying' | 'cutover_pending' | 'blocked';
  target_lookup_shard_id: string | null;
  migration_state: DbBucketMigrationState | null;
  source_binding_ref: string;
  source_residency_partition: string;
  source_lookup_capacity_domain_id?: string;
}

interface TargetShardRow {
  lookup_shard_id: string;
  binding_ref: string;
  residency_partition: string;
  lookup_capacity_domain_id: string;
  status: string;
}

interface LeaseRow {
  operation_id: string;
  owner_id: string;
  fencing_token: number;
  lease_expires_at: number;
  mutation_started: number;
}

interface MigrationRow {
  migration_operation_id: string;
  environment_id: string;
  virtual_bucket: number;
  migration_source_lookup_shard_id: string;
  migration_target_lookup_shard_id: string;
  source_assignment_generation: number;
  target_assignment_generation: number;
  migration_state: DbBucketMigrationState;
  backfill_cursor: string | null;
  source_row_count: number | null;
  target_row_count: number | null;
  verification_result_json: string | null;
  cutover_started_at: number | null;
  cutover_registry_generation: number | null;
  grace_expires_at: number | null;
  source_binding_ref: string;
  target_binding_ref: string;
  fencing_token: number | null;
  lease_expires_at: number | null;
}

interface OperationIdentityRow {
  operation_id: string;
  operation_kind: string;
}

interface PlanAssignmentRow {
  virtual_bucket: number;
  lookup_shard_id: string;
  assignment_generation: number;
  state: string;
  target_lookup_shard_id: string | null;
}

interface PlanShardRow {
  lookup_shard_id: string;
  residency_partition: string;
  lookup_capacity_domain_id: string;
  capacity_weight: number | string;
}

function toDbMigrationState(state: ControlLookupBucketMigrationState): DbBucketMigrationState {
  switch (state) {
    case 'dual_write':
      return 'planned';
    case 'backfilling':
      return 'copying';
    case 'verifying':
      return 'verifying';
    case 'cutover_pending':
      return 'cutover_pending';
    case 'grace':
      return 'cutover_grace';
    case 'complete':
      return 'complete';
    case 'blocked':
      return 'blocked';
  }
}

function fromDbMigrationState(state: DbBucketMigrationState): ControlLookupBucketMigrationState {
  switch (state) {
    case 'planned':
      return 'dual_write';
    case 'copying':
      return 'backfilling';
    case 'verifying':
      return 'verifying';
    case 'cutover_pending':
      return 'cutover_pending';
    case 'cutover_grace':
      return 'grace';
    case 'complete':
      return 'complete';
    case 'blocked':
    case 'rolled_back':
      return 'blocked';
  }
}

function parseVerificationResult(raw: string | null): {
  digest: string | null;
  attemptCount: number;
} {
  if (raw === null) return { digest: null, attemptCount: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('control_lookup_bucket_migration_verification_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('control_lookup_bucket_migration_verification_invalid');
  }
  const candidate = parsed as { digest?: unknown; attemptCount?: unknown };
  const digest =
    candidate.digest === undefined || candidate.digest === null
      ? null
      : typeof candidate.digest === 'string' && /^[a-f0-9]{64}$/u.test(candidate.digest)
        ? candidate.digest
        : (() => {
            throw new Error('control_lookup_bucket_migration_verification_invalid');
          })();
  const attemptCount = candidate.attemptCount === undefined ? 0 : Number(candidate.attemptCount);
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    throw new Error('control_lookup_bucket_migration_verification_invalid');
  }
  return { digest, attemptCount };
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return db.withSession('first-primary');
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function bucket(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > LOOKUP_MAX_VIRTUAL_BUCKET
  ) {
    throw new Error('invalid_lookup_bucket_migration_bucket');
  }
  return value as number;
}

async function operationId(input: {
  environmentId: string;
  virtualBucket: number;
  idempotencyKey: string;
}): Promise<string> {
  const bytes = new TextEncoder().encode(
    `${input.environmentId}\0${input.virtualBucket}\0${input.idempotencyKey}`
  );
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, '0')
  ).join('');
  return `lookup-bucket:${hex}`;
}

function routeTarget(
  lookupShardId: string,
  bindingRef: string,
  assignmentGeneration: number
): ControlLookupBucketRouteTarget {
  if (
    !SAFE_ID.test(lookupShardId) ||
    !SAFE_BINDING.test(bindingRef) ||
    !Number.isSafeInteger(assignmentGeneration) ||
    assignmentGeneration < 1
  ) {
    throw new Error('control_lookup_bucket_route_invalid');
  }
  return { lookupShardId, bindingRef, assignmentGeneration };
}

function validatedCursor(value: string): string {
  if (typeof value !== 'string' || value.length > 4096) {
    throw new Error('invalid_lookup_bucket_migration_cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('invalid_lookup_bucket_migration_cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_lookup_bucket_migration_cursor');
  }
  return JSON.stringify(parsed);
}

function count(value: number | null, code: string): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(code);
  return value;
}

export class LookupBucketMigrationService {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number
  ) {}

  private async assertNoActiveDisasterRecovery(
    session: D1DatabaseSession,
    environmentId: string
  ): Promise<void> {
    const activeDr = await session
      .prepare(
        `SELECT operation_id
           FROM control_disaster_recovery_operations
          WHERE environment_id = ?
            AND state NOT IN ('completed', 'canceled', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId)
      .first<{ operation_id: string }>();
    if (activeDr) {
      throw new Error('control_tenant_dr_lookup_topology_locked');
    }
  }

  async planNextAutomaticMigration(
    environmentId: string,
    input: ControlLookupBucketLoadSnapshotRequest
  ): Promise<ControlLookupBucketMigrationView | null> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const ownerId = safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    const now = this.now();
    if (
      !Number.isSafeInteger(input.observedAt) ||
      input.observedAt < now - 5 * 60 ||
      input.observedAt > now + 5 ||
      !Array.isArray(input.buckets) ||
      input.buckets.length < 1 ||
      input.buckets.length > LOOKUP_VIRTUAL_BUCKET_COUNT
    ) {
      throw new Error('control_lookup_bucket_load_snapshot_invalid');
    }
    const session = primary(this.db);
    const activeRewrite = await session
      .prepare(
        `SELECT migration_operation_id
           FROM control_lookup_bucket_assignments
          WHERE environment_id = ?
            AND migration_state IS NOT NULL
            AND migration_state <> 'complete'
          LIMIT 1`
      )
      .bind(environmentId)
      .first<{ migration_operation_id: string }>();
    if (activeRewrite) return null;
    const [assignmentResult, shardResult] = await Promise.all([
      session
        .prepare(
          `SELECT virtual_bucket, lookup_shard_id, assignment_generation, state,
                  target_lookup_shard_id
             FROM control_lookup_bucket_assignments
            WHERE environment_id = ? ORDER BY virtual_bucket`
        )
        .bind(environmentId)
        .all<PlanAssignmentRow>(),
      session
        .prepare(
          `SELECT shard.lookup_shard_id, shard.residency_partition,
                  shard.lookup_capacity_domain_id,
                  shard.capacity_weight
             FROM control_lookup_shards shard
             JOIN control_environments environment
               ON environment.environment_id = shard.environment_id
              AND environment.lifecycle_state = 'active'
             JOIN control_resources desired
               ON desired.environment_id = shard.environment_id
              AND desired.resource_id = shard.desired_resource_id
             JOIN control_residency_partitions residency
               ON residency.environment_id = shard.environment_id
              AND residency.residency_policy_id = shard.residency_policy_id
              AND residency.residency_partition = shard.residency_partition
              AND residency.status = 'active'
            WHERE shard.environment_id = ? AND shard.status = 'active'
            ORDER BY shard.lookup_shard_id
            LIMIT ${LOOKUP_VIRTUAL_BUCKET_COUNT}`
        )
        .bind(environmentId)
        .all<PlanShardRow>(),
    ]);
    if (assignmentResult.results.length !== input.buckets.length) {
      throw new Error('control_lookup_bucket_load_snapshot_incomplete');
    }
    const observations = new Map<number, (typeof input.buckets)[number]>();
    for (const observation of input.buckets) {
      const virtualBucket = bucket(observation.virtualBucket);
      if (
        observations.has(virtualBucket) ||
        !SAFE_ID.test(observation.lookupShardId) ||
        !Number.isSafeInteger(observation.assignmentGeneration) ||
        observation.assignmentGeneration < 1 ||
        !Number.isSafeInteger(observation.activeIdentifierCount) ||
        observation.activeIdentifierCount < 0 ||
        !Number.isSafeInteger(observation.activeAliasCount) ||
        observation.activeAliasCount < 0 ||
        !Number.isSafeInteger(observation.successfulRoutePublicationCount) ||
        observation.successfulRoutePublicationCount < 0 ||
        !Number.isSafeInteger(observation.publicationCounterUpdatedAt) ||
        observation.publicationCounterUpdatedAt < 0 ||
        observation.publicationCounterUpdatedAt > input.observedAt + 5 ||
        !Number.isSafeInteger(observation.counterUpdatedAt) ||
        observation.counterUpdatedAt > input.observedAt + 5
      ) {
        throw new Error('control_lookup_bucket_load_observation_invalid');
      }
      observations.set(virtualBucket, observation);
    }
    const shards = new Map<
      string,
      {
        lookupShardId: string;
        residencyPartition: string;
        lookupCapacityDomainId: string;
        capacityWeight: number;
        total: number;
        buckets: { virtualBucket: number; assignmentGeneration: number; count: number }[];
      }
    >();
    for (const row of shardResult.results) {
      const capacityWeight = Number(row.capacity_weight);
      if (
        !SAFE_ID.test(row.lookup_shard_id) ||
        !SAFE_ID.test(row.residency_partition) ||
        !SAFE_ID.test(row.lookup_capacity_domain_id) ||
        !Number.isFinite(capacityWeight) ||
        capacityWeight <= 0
      ) {
        throw new Error('control_lookup_bucket_migration_load_invalid');
      }
      shards.set(row.lookup_shard_id, {
        lookupShardId: row.lookup_shard_id,
        residencyPartition: row.residency_partition,
        lookupCapacityDomainId: row.lookup_capacity_domain_id,
        capacityWeight,
        total: 0,
        buckets: [],
      });
    }
    for (const assignment of assignmentResult.results) {
      const virtualBucket = bucket(assignment.virtual_bucket);
      const observation = observations.get(virtualBucket);
      const shard = shards.get(assignment.lookup_shard_id);
      if (
        assignment.state !== 'active' ||
        assignment.target_lookup_shard_id !== null ||
        !observation ||
        observation.lookupShardId !== assignment.lookup_shard_id ||
        observation.assignmentGeneration !== Number(assignment.assignment_generation) ||
        !shard
      ) {
        throw new Error('control_lookup_bucket_load_assignment_mismatch');
      }
      const routeCount = observation.activeIdentifierCount + observation.activeAliasCount;
      const total = shard.total + routeCount;
      if (!Number.isSafeInteger(total))
        throw new Error('control_lookup_bucket_migration_load_invalid');
      shard.total = total;
      shard.buckets.push({
        virtualBucket,
        assignmentGeneration: Number(assignment.assignment_generation),
        count: routeCount,
      });
    }
    let selected:
      | {
          improvement: number;
          targetLoad: number;
          source: string;
          target: string;
          virtualBucket: number;
          assignmentGeneration: number;
          count: number;
        }
      | undefined;
    const values = [...shards.values()];
    for (const source of values) {
      for (const target of values) {
        if (
          source.lookupShardId === target.lookupShardId ||
          source.lookupCapacityDomainId !== target.lookupCapacityDomainId ||
          source.total / source.capacityWeight <= target.total / target.capacityWeight
        ) {
          continue;
        }
        const before = source.total / source.capacityWeight - target.total / target.capacityWeight;
        for (const candidate of source.buckets) {
          const after = Math.abs(
            (source.total - candidate.count) / source.capacityWeight -
              (target.total + candidate.count) / target.capacityWeight
          );
          const improvement = before - after;
          if (improvement <= 0) continue;
          const next = {
            improvement,
            targetLoad: target.total / target.capacityWeight,
            source: source.lookupShardId,
            target: target.lookupShardId,
            virtualBucket: candidate.virtualBucket,
            assignmentGeneration: candidate.assignmentGeneration,
            count: candidate.count,
          };
          if (
            !selected ||
            next.improvement > selected.improvement ||
            (next.improvement === selected.improvement && next.targetLoad < selected.targetLoad) ||
            (next.improvement === selected.improvement &&
              next.targetLoad === selected.targetLoad &&
              next.count > selected.count) ||
            (next.improvement === selected.improvement &&
              next.targetLoad === selected.targetLoad &&
              next.count === selected.count &&
              `${next.source}\0${next.target}\0${next.virtualBucket}` <
                `${selected.source}\0${selected.target}\0${selected.virtualBucket}`)
          ) {
            selected = next;
          }
        }
      }
    }
    if (!selected) return null;
    return this.start(environmentId, {
      virtualBucket: selected.virtualBucket,
      targetLookupShardId: selected.target,
      idempotencyKey: `auto-rebalance:${selected.virtualBucket}:${selected.assignmentGeneration}:${selected.target}`,
      ownerId,
    });
  }

  async start(
    environmentId: string,
    input: ControlLookupBucketMigrationStartRequest
  ): Promise<ControlLookupBucketMigrationView> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const virtualBucket = bucket(input.virtualBucket);
    const targetLookupShardId = safeId(
      input.targetLookupShardId,
      'invalid_lookup_bucket_migration_target'
    );
    const idempotencyKey = safeId(
      input.idempotencyKey,
      'invalid_lookup_bucket_migration_idempotency_key'
    );
    const ownerId = safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    const expectedOperationId = await operationId({
      environmentId,
      virtualBucket,
      idempotencyKey,
    });
    const session = primary(this.db);
    const existingOperation = await session
      .prepare(
        `SELECT operation_id, operation_kind FROM control_operations
          WHERE environment_id = ? AND idempotency_key = ?`
      )
      .bind(environmentId, idempotencyKey)
      .first<OperationIdentityRow>();
    if (existingOperation) {
      if (
        existingOperation.operation_id !== expectedOperationId ||
        existingOperation.operation_kind !== 'lookup_bucket_migration'
      ) {
        throw new Error('control_lookup_bucket_migration_idempotency_conflict');
      }
      const existing = await this.view(environmentId, expectedOperationId);
      if (
        existing.virtualBucket !== virtualBucket ||
        existing.target.lookupShardId !== targetLookupShardId
      ) {
        throw new Error('control_lookup_bucket_migration_idempotency_conflict');
      }
      return existing;
    }

    await this.assertNoActiveDisasterRecovery(session, environmentId);

    const assignment = await session
      .prepare(
        `SELECT assignment.virtual_bucket, assignment.lookup_shard_id,
                assignment.assignment_generation, assignment.state,
                assignment.target_lookup_shard_id, assignment.migration_state,
                source.binding_ref AS source_binding_ref,
                source.residency_partition AS source_residency_partition,
                source.lookup_capacity_domain_id AS source_lookup_capacity_domain_id
           FROM control_lookup_bucket_assignments assignment
           JOIN control_lookup_shards source
             ON source.environment_id = assignment.environment_id
            AND source.lookup_shard_id = assignment.lookup_shard_id
           JOIN control_resources source_desired
             ON source_desired.environment_id = source.environment_id
            AND source_desired.resource_id = source.desired_resource_id
           JOIN control_residency_partitions source_residency
             ON source_residency.environment_id = source.environment_id
            AND source_residency.residency_policy_id = source.residency_policy_id
            AND source_residency.residency_partition = source.residency_partition
            AND source_residency.status = 'active'
          WHERE assignment.environment_id = ? AND assignment.virtual_bucket = ?`
      )
      .bind(environmentId, virtualBucket)
      .first<AssignmentRow>();
    if (
      !assignment ||
      assignment.state !== 'active' ||
      assignment.target_lookup_shard_id !== null ||
      (assignment.migration_state !== null &&
        assignment.migration_state !== 'complete' &&
        assignment.migration_state !== 'rolled_back') ||
      assignment.lookup_shard_id === targetLookupShardId
    ) {
      throw new Error('control_lookup_bucket_migration_source_unavailable');
    }
    const target = await session
      .prepare(
        `SELECT shard.lookup_shard_id, shard.binding_ref, shard.residency_partition,
                shard.lookup_capacity_domain_id, shard.status
           FROM control_lookup_shards shard
           JOIN control_resources desired
             ON desired.environment_id = shard.environment_id
            AND desired.resource_id = shard.desired_resource_id
           JOIN control_residency_partitions residency
             ON residency.environment_id = shard.environment_id
            AND residency.residency_policy_id = shard.residency_policy_id
            AND residency.residency_partition = shard.residency_partition
            AND residency.status = 'active'
          WHERE shard.environment_id = ? AND shard.lookup_shard_id = ?`
      )
      .bind(environmentId, targetLookupShardId)
      .first<TargetShardRow>();
    if (
      !target ||
      target.status !== 'active' ||
      !SAFE_ID.test(target.lookup_capacity_domain_id) ||
      !SAFE_ID.test(assignment.source_lookup_capacity_domain_id ?? '') ||
      target.residency_partition !== assignment.source_residency_partition ||
      target.lookup_capacity_domain_id !== assignment.source_lookup_capacity_domain_id ||
      !SAFE_BINDING.test(target.binding_ref) ||
      !SAFE_BINDING.test(assignment.source_binding_ref)
    ) {
      throw new Error('control_lookup_bucket_migration_target_unavailable');
    }

    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 1) {
      throw new Error('control_lookup_bucket_migration_time_invalid');
    }
    const currentLease = await session
      .prepare(
        `SELECT operation_id, owner_id, fencing_token, lease_expires_at, mutation_started
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'`
      )
      .bind(environmentId)
      .first<LeaseRow>();
    const fencingToken = nextDirectoryRewriteFencingToken({
      current: currentLease
        ? {
            operationId: currentLease.operation_id,
            fencingToken: Number(currentLease.fencing_token),
            leaseExpiresAt: Number(currentLease.lease_expires_at),
            mutationStarted: currentLease.mutation_started === 1,
          }
        : null,
      nextOperationId: expectedOperationId,
      now,
    });
    const leaseExpiresAt = now + LEASE_SECONDS;
    const targetGeneration = Number(assignment.assignment_generation) + 1;
    const initialVerificationJson = JSON.stringify({ digest: null, attemptCount: 0 });
    const statements = [
      session
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, created_at, updated_at
           ) VALUES (?, ?, 'lookup_bucket_migration', ?, 'queued', 'scheduler', ?, ?, ?)`
        )
        .bind(expectedOperationId, environmentId, idempotencyKey, ownerId, now, now),
      ...(currentLease
        ? [
            session
              .prepare(
                `UPDATE control_leases
                    SET operation_id = ?, operation_kind = 'lookup_bucket_migration', owner_id = ?,
                        fencing_token = ?, checkpoint_json = '{}', lease_expires_at = ?,
                        mutation_started = 0, rollback_verified_at = NULL, updated_at = ?
                  WHERE environment_id = ?
                    AND lease_kind = 'directory_rewrite'
                    AND lease_key = 'singleton'
                    AND operation_id = ?
                    AND fencing_token = ?
                    AND lease_expires_at <= ?
                    AND mutation_started = 0`
              )
              .bind(
                expectedOperationId,
                ownerId,
                fencingToken,
                leaseExpiresAt,
                now,
                environmentId,
                currentLease.operation_id,
                currentLease.fencing_token,
                now
              ),
          ]
        : [
            session
              .prepare(
                `INSERT INTO control_leases (
                   environment_id, lease_kind, lease_key, owner_id, operation_id,
                   operation_kind, fencing_token, checkpoint_json, lease_expires_at,
                   mutation_started, updated_at
                 ) VALUES (?, 'directory_rewrite', 'singleton', ?, ?, 'lookup_bucket_migration', ?, '{}', ?, 0, ?)
                 ON CONFLICT(environment_id, lease_kind, lease_key) DO NOTHING`
              )
              .bind(environmentId, ownerId, expectedOperationId, fencingToken, leaseExpiresAt, now),
          ]),
      session
        .prepare(
          `UPDATE control_lookup_bucket_assignments
              SET state = 'copying',
                  target_lookup_shard_id = ?,
                  backfill_cursor = '{}',
                  source_row_count = NULL,
                  target_row_count = NULL,
                  verification_result_json = ?,
                  migration_operation_id = ?,
                  migration_state = 'planned',
                  migration_source_lookup_shard_id = ?,
                  migration_target_lookup_shard_id = ?,
                  source_assignment_generation = ?,
                  target_assignment_generation = ?,
                  cutover_started_at = NULL,
                  cutover_registry_generation = NULL,
                  grace_expires_at = NULL,
                  migration_last_error_code = NULL,
                  migration_created_at = ?,
                  migration_completed_at = NULL,
                  updated_at = ?
            WHERE environment_id = ?
              AND virtual_bucket = ?
              AND state = 'active'
              AND target_lookup_shard_id IS NULL
              AND lookup_shard_id = ?
              AND assignment_generation = ?
              AND (migration_state IS NULL OR migration_state IN ('complete', 'rolled_back'))
              AND NOT EXISTS (
                SELECT 1 FROM control_lookup_bucket_assignments active_mig
                 WHERE active_mig.environment_id = ?
                   AND active_mig.migration_state IS NOT NULL
                   AND active_mig.migration_state NOT IN ('complete', 'blocked', 'rolled_back')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations dr
                 WHERE dr.environment_id = ?
                   AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
              )
              AND EXISTS (
                SELECT 1 FROM control_leases
                 WHERE environment_id = ?
                   AND lease_kind = 'directory_rewrite'
                   AND lease_key = 'singleton'
                   AND operation_id = ?
                   AND owner_id = ?
                   AND fencing_token = ?
                   AND mutation_started = 0
              )`
        )
        .bind(
          targetLookupShardId,
          initialVerificationJson,
          expectedOperationId,
          assignment.lookup_shard_id,
          targetLookupShardId,
          assignment.assignment_generation,
          targetGeneration,
          now,
          now,
          environmentId,
          virtualBucket,
          assignment.lookup_shard_id,
          assignment.assignment_generation,
          environmentId,
          environmentId,
          environmentId,
          expectedOperationId,
          ownerId,
          fencingToken
        ),
      session
        .prepare(
          `UPDATE control_leases
              SET mutation_started = 1, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND mutation_started = 0
              AND EXISTS (
                SELECT 1 FROM control_lookup_bucket_assignments migration
                 WHERE migration.environment_id = ?
                   AND migration.virtual_bucket = ?
                   AND migration.migration_operation_id = ?
                   AND migration.migration_state = 'planned'
              )`
        )
        .bind(
          leaseExpiresAt,
          now,
          environmentId,
          expectedOperationId,
          ownerId,
          fencingToken,
          environmentId,
          virtualBucket,
          expectedOperationId
        ),
      session
        .prepare(
          `UPDATE control_operations
              SET status = 'running', requested_by_id = ?, lock_owner = ?,
                  lock_expires_at = ?, fencing_token = ?, started_at = COALESCE(started_at, ?),
                  attempt_count = attempt_count + 1, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'queued'
              AND EXISTS (
                SELECT 1 FROM control_leases
                 WHERE environment_id = ?
                   AND lease_kind = 'directory_rewrite'
                   AND lease_key = 'singleton'
                   AND operation_id = ?
                   AND owner_id = ?
                   AND fencing_token = ?
                   AND mutation_started = 1
              )
              AND EXISTS (
                SELECT 1 FROM control_lookup_bucket_assignments migration
                 WHERE migration.environment_id = ?
                   AND migration.virtual_bucket = ?
                   AND migration.migration_operation_id = ?
                   AND migration.migration_state = 'planned'
              )`
        )
        .bind(
          ownerId,
          ownerId,
          leaseExpiresAt,
          fencingToken,
          now,
          now,
          expectedOperationId,
          environmentId,
          environmentId,
          expectedOperationId,
          ownerId,
          fencingToken,
          environmentId,
          virtualBucket,
          expectedOperationId
        ),
      session
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND mutation_started = 0`
        )
        .bind(environmentId, expectedOperationId, ownerId, fencingToken),
      session
        .prepare(
          `DELETE FROM control_operations
            WHERE operation_id = ? AND environment_id = ? AND status = 'queued'
              AND NOT EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_operations.environment_id
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = control_operations.operation_id
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.mutation_started = 1
              )`
        )
        .bind(expectedOperationId, environmentId, ownerId, fencingToken),
    ];
    const started = await this.db.batch(statements);
    if (
      started.slice(0, -2).some((result) => (result.meta.changes ?? 0) !== 1) ||
      (started[started.length - 2]?.meta.changes ?? 0) !== 0 ||
      (started[started.length - 1]?.meta.changes ?? 0) !== 0
    ) {
      await this.assertNoActiveDisasterRecovery(session, environmentId);
      throw new Error('control_lookup_bucket_migration_start_stale');
    }
    return this.view(environmentId, expectedOperationId);
  }

  async claim(
    environmentId: string,
    input: ControlLookupBucketMigrationClaimRequest
  ): Promise<ControlLookupBucketMigrationView> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const operationIdValue = safeId(input.operationId, 'invalid_lookup_bucket_migration_operation');
    const ownerId = safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    const session = primary(this.db);
    await this.view(environmentId, operationIdValue);
    const lease = await session
      .prepare(
        `SELECT operation_id, owner_id, fencing_token, lease_expires_at, mutation_started
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'`
      )
      .bind(environmentId)
      .first<LeaseRow>();
    if (!lease || lease.operation_id !== operationIdValue || lease.mutation_started !== 1) {
      throw new Error('control_lookup_bucket_migration_lease_unavailable');
    }
    const now = this.now();
    if (lease.lease_expires_at > now) {
      if (lease.owner_id !== ownerId) throw new Error('directory_rewrite_lease_active');
      const renewed = await session
        .prepare(
          `UPDATE control_leases SET lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND mutation_started = 1
              AND lease_expires_at > ?`
        )
        .bind(
          now + LEASE_SECONDS,
          now,
          environmentId,
          operationIdValue,
          ownerId,
          lease.fencing_token,
          now
        )
        .run();
      if ((renewed.meta.changes ?? 0) !== 1) {
        throw new Error('control_lookup_bucket_migration_lease_raced');
      }
    } else {
      const nextToken = nextDirectoryRewriteFencingToken({
        current: {
          operationId: lease.operation_id,
          fencingToken: Number(lease.fencing_token),
          leaseExpiresAt: Number(lease.lease_expires_at),
          mutationStarted: true,
        },
        nextOperationId: operationIdValue,
        now,
      });
      const claimed = await session
        .prepare(
          `UPDATE control_leases
              SET owner_id = ?, fencing_token = ?, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND fencing_token = ?
              AND lease_expires_at <= ?
              AND mutation_started = 1`
        )
        .bind(
          ownerId,
          nextToken,
          now + LEASE_SECONDS,
          now,
          environmentId,
          operationIdValue,
          lease.fencing_token,
          now
        )
        .run();
      if ((claimed.meta.changes ?? 0) !== 1) {
        throw new Error('control_lookup_bucket_migration_lease_raced');
      }
    }
    const refreshed = await this.view(environmentId, operationIdValue);
    const operation = await session
      .prepare(
        `UPDATE control_operations
            SET lock_owner = ?, lock_expires_at = ?, fencing_token = ?,
                attempt_count = attempt_count + 1, updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND status IN ('running', 'waiting_retry', 'blocked')
            AND EXISTS (
              SELECT 1 FROM control_leases lease
               WHERE lease.environment_id = control_operations.environment_id
                 AND lease.lease_kind = 'directory_rewrite'
                 AND lease.lease_key = 'singleton'
                 AND lease.operation_id = control_operations.operation_id
                 AND lease.owner_id = ?
                 AND lease.fencing_token = ?
                 AND lease.mutation_started = 1
                 AND lease.lease_expires_at > ?
            )`
      )
      .bind(
        ownerId,
        refreshed.leaseExpiresAt,
        refreshed.fencingToken,
        now,
        operationIdValue,
        environmentId,
        ownerId,
        refreshed.fencingToken,
        now
      )
      .run();
    if ((operation.meta.changes ?? 0) !== 1) {
      throw new Error('control_lookup_bucket_migration_operation_stale');
    }
    return refreshed;
  }

  async claimNext(
    environmentId: string,
    ownerIdInput: string
  ): Promise<ControlLookupBucketMigrationView | null> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const ownerId = safeId(ownerIdInput, 'invalid_lookup_bucket_migration_owner');
    const now = this.now();
    const candidate = await primary(this.db)
      .prepare(
        `SELECT assignment.migration_operation_id AS operation_id,
                lease.owner_id,
                lease.lease_expires_at
           FROM control_lookup_bucket_assignments assignment
           JOIN control_leases lease
             ON lease.environment_id = assignment.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = assignment.migration_operation_id
          WHERE assignment.environment_id = ?
            AND assignment.migration_state IS NOT NULL
            AND assignment.migration_state NOT IN ('complete', 'blocked', 'rolled_back')
          ORDER BY assignment.updated_at, assignment.virtual_bucket LIMIT 1`
      )
      .bind(environmentId)
      .first<{ operation_id: string; owner_id: string; lease_expires_at: number }>();
    if (!candidate || Number(candidate.lease_expires_at) > now) return null;
    return this.claim(environmentId, { operationId: candidate.operation_id, ownerId });
  }

  async checkpoint(
    environmentId: string,
    input: ControlLookupBucketMigrationCheckpointRequest
  ): Promise<ControlLookupBucketMigrationView> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const operationIdValue = safeId(input.operationId, 'invalid_lookup_bucket_migration_operation');
    const ownerId = safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error('invalid_lookup_bucket_migration_fencing_token');
    }
    const allowed =
      (input.expectedState === 'dual_write' && input.nextState === 'backfilling') ||
      (input.expectedState === 'backfilling' &&
        (input.nextState === 'backfilling' || input.nextState === 'verifying')) ||
      (input.expectedState === 'verifying' &&
        (input.nextState === 'backfilling' ||
          input.nextState === 'verifying' ||
          input.nextState === 'cutover_pending'));
    if (!allowed) throw new Error('invalid_lookup_bucket_migration_checkpoint_transition');
    const cursor = validatedCursor(input.backfillCursor);
    const sourceRowCount = count(
      input.sourceRowCount,
      'invalid_lookup_bucket_migration_source_count'
    );
    const targetRowCount = count(
      input.targetRowCount,
      'invalid_lookup_bucket_migration_target_count'
    );
    const digest = input.verificationDigest;
    if (
      input.nextState === 'cutover_pending' &&
      (sourceRowCount === null ||
        targetRowCount === null ||
        sourceRowCount !== targetRowCount ||
        typeof digest !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(digest))
    ) {
      throw new Error('control_lookup_bucket_migration_verification_required');
    }
    if (digest !== null && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest))) {
      throw new Error('invalid_lookup_bucket_migration_verification_digest');
    }
    const now = this.now();
    const assignmentState =
      input.nextState === 'verifying'
        ? 'verifying'
        : input.nextState === 'cutover_pending'
          ? 'cutover_pending'
          : 'copying';
    const expectedDbState = toDbMigrationState(input.expectedState);
    const nextDbState = toDbMigrationState(input.nextState);
    const session = primary(this.db);
    const currentRow = await session
      .prepare(
        `SELECT migration_state, verification_result_json
           FROM control_lookup_bucket_assignments
          WHERE environment_id = ? AND migration_operation_id = ?`
      )
      .bind(environmentId, operationIdValue)
      .first<{
        migration_state: DbBucketMigrationState | null;
        verification_result_json: string | null;
      }>();
    if (!currentRow || currentRow.migration_state !== expectedDbState) {
      throw new Error('control_lookup_bucket_migration_assignment_stale');
    }
    const currentVerification = parseVerificationResult(currentRow.verification_result_json);
    const restartingBackfill =
      input.expectedState === 'verifying' && input.nextState === 'backfilling';
    if (restartingBackfill && currentVerification.attemptCount >= 3) {
      throw new Error('control_lookup_bucket_migration_assignment_stale');
    }
    const nextAttemptCount = currentVerification.attemptCount + (restartingBackfill ? 1 : 0);
    const nextVerificationJson = JSON.stringify({
      digest,
      attemptCount: nextAttemptCount,
    });
    const checkpointed = await session
      .prepare(
        `UPDATE control_lookup_bucket_assignments
            SET state = ?,
                migration_state = ?,
                backfill_cursor = ?,
                source_row_count = ?,
                target_row_count = ?,
                verification_result_json = ?,
                updated_at = ?
          WHERE environment_id = ?
            AND migration_operation_id = ?
            AND migration_state = ?
            AND COALESCE(verification_result_json, '') = COALESCE(?, '')
            AND target_lookup_shard_id = migration_target_lookup_shard_id
            AND EXISTS (
              SELECT 1 FROM control_leases lease
               WHERE lease.environment_id = control_lookup_bucket_assignments.environment_id
                 AND lease.lease_kind = 'directory_rewrite'
                 AND lease.lease_key = 'singleton'
                 AND lease.operation_id = control_lookup_bucket_assignments.migration_operation_id
                 AND lease.owner_id = ?
                 AND lease.fencing_token = ?
                 AND lease.mutation_started = 1
                 AND lease.lease_expires_at > ?
            )`
      )
      .bind(
        assignmentState,
        nextDbState,
        cursor,
        sourceRowCount,
        targetRowCount,
        nextVerificationJson,
        now,
        environmentId,
        operationIdValue,
        expectedDbState,
        currentRow.verification_result_json,
        ownerId,
        input.fencingToken,
        now
      )
      .run();
    if ((checkpointed.meta.changes ?? 0) !== 1) {
      throw new Error('control_lookup_bucket_migration_assignment_stale');
    }
    await this.renewOperationLease(
      session,
      environmentId,
      operationIdValue,
      ownerId,
      input.fencingToken,
      now
    );
    return this.view(environmentId, operationIdValue);
  }

  async release(
    environmentId: string,
    input: ControlLookupBucketMigrationCutoverRequest
  ): Promise<ControlLookupBucketMigrationView> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    safeId(input.operationId, 'invalid_lookup_bucket_migration_operation');
    safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error('invalid_lookup_bucket_migration_fencing_token');
    }
    const current = await this.view(environmentId, input.operationId);
    if (current.state === 'complete' || current.state === 'blocked') {
      throw new Error('control_lookup_bucket_migration_state_conflict');
    }
    await this.assertClaim(environmentId, input, current.state);
    const now = this.now();
    const session = primary(this.db);
    const released = await this.db.batch([
      session
        .prepare(
          `UPDATE control_leases
              SET lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND mutation_started = 1
              AND lease_expires_at > ?`
        )
        .bind(now, now, environmentId, input.operationId, input.ownerId, input.fencingToken, now),
      session
        .prepare(
          `UPDATE control_operations
              SET lock_expires_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'running'
              AND lock_owner = ? AND fencing_token = ?`
        )
        .bind(now, now, input.operationId, environmentId, input.ownerId, input.fencingToken),
    ]);
    if (released.some((result) => (result.meta.changes ?? 0) !== 1)) {
      throw new Error('control_lookup_bucket_migration_release_stale');
    }
    return this.view(environmentId, input.operationId);
  }

  async prepareCutover(
    environmentId: string,
    input: ControlLookupBucketMigrationCutoverRequest
  ): Promise<ControlLookupBucketMigrationView> {
    const current = await this.assertClaim(environmentId, input, 'cutover_pending');
    if (
      current.sourceRowCount === null ||
      current.targetRowCount === null ||
      current.sourceRowCount !== current.targetRowCount ||
      !current.verificationDigest
    ) {
      throw new Error('control_lookup_bucket_migration_verification_required');
    }
    const session = primary(this.db);
    await this.assertNoActiveDisasterRecovery(session, environmentId);
    const now = this.now();
    const switched = await session
      .prepare(
        `UPDATE control_lookup_bucket_assignments
            SET lookup_shard_id = ?, assignment_generation = ?, state = 'active',
                target_lookup_shard_id = NULL, updated_at = ?
          WHERE environment_id = ? AND virtual_bucket = ?
            AND lookup_shard_id = ? AND assignment_generation = ?
            AND state = 'cutover_pending' AND target_lookup_shard_id = ?
            AND migration_operation_id = ?
            AND migration_state = 'cutover_pending'
            AND NOT EXISTS (
              SELECT 1 FROM control_disaster_recovery_operations dr
               WHERE dr.environment_id = ?
                 AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
            )
            AND EXISTS (
              SELECT 1 FROM control_leases lease
               WHERE lease.environment_id = control_lookup_bucket_assignments.environment_id
                 AND lease.lease_kind = 'directory_rewrite'
                 AND lease.lease_key = 'singleton'
                 AND lease.operation_id = control_lookup_bucket_assignments.migration_operation_id
                 AND lease.owner_id = ?
                 AND lease.fencing_token = ?
                 AND lease.mutation_started = 1
                 AND lease.lease_expires_at > ?
            )`
      )
      .bind(
        current.target.lookupShardId,
        current.target.assignmentGeneration,
        now,
        environmentId,
        current.virtualBucket,
        current.source.lookupShardId,
        current.source.assignmentGeneration,
        current.target.lookupShardId,
        input.operationId,
        environmentId,
        input.ownerId,
        input.fencingToken,
        now
      )
      .run();
    if ((switched.meta.changes ?? 0) !== 1) {
      await this.assertNoActiveDisasterRecovery(session, environmentId);
      const reflected = await this.writeRoute(environmentId, current.virtualBucket);
      if (
        reflected.primary.lookupShardId !== current.target.lookupShardId ||
        reflected.primary.assignmentGeneration !== current.target.assignmentGeneration
      ) {
        throw new Error('control_lookup_bucket_migration_cutover_stale');
      }
    }
    await this.renewOperationLease(
      session,
      environmentId,
      input.operationId,
      input.ownerId,
      input.fencingToken,
      now
    );
    return this.view(environmentId, input.operationId);
  }

  async confirmCutover(
    environmentId: string,
    input: ControlLookupBucketMigrationCutoverRequest,
    registryGeneration: number
  ): Promise<ControlLookupBucketMigrationView> {
    if (!Number.isSafeInteger(registryGeneration) || registryGeneration < 1) {
      throw new Error('control_lookup_bucket_migration_registry_generation_invalid');
    }
    const current = await this.assertClaim(environmentId, input, 'cutover_pending');
    const route = await this.writeRoute(environmentId, current.virtualBucket);
    if (
      route.primary.lookupShardId !== current.target.lookupShardId ||
      route.primary.assignmentGeneration !== current.target.assignmentGeneration
    ) {
      throw new Error('control_lookup_bucket_migration_cutover_not_prepared');
    }
    const session = primary(this.db);
    await this.assertNoActiveDisasterRecovery(session, environmentId);
    const now = this.now();
    const graceExpiresAt = now + 15 * 60;
    const advanced = await session
      .prepare(
        `UPDATE control_lookup_bucket_assignments
            SET migration_state = 'cutover_grace',
                cutover_started_at = COALESCE(cutover_started_at, ?),
                cutover_registry_generation = ?,
                grace_expires_at = COALESCE(grace_expires_at, ?),
                updated_at = ?
          WHERE environment_id = ?
            AND migration_operation_id = ?
            AND migration_state = 'cutover_pending'
            AND NOT EXISTS (
              SELECT 1 FROM control_disaster_recovery_operations dr
               WHERE dr.environment_id = ?
                 AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
            )
            AND EXISTS (
              SELECT 1 FROM control_leases lease
               WHERE lease.environment_id = control_lookup_bucket_assignments.environment_id
                 AND lease.lease_kind = 'directory_rewrite'
                 AND lease.lease_key = 'singleton'
                 AND lease.operation_id = control_lookup_bucket_assignments.migration_operation_id
                 AND lease.owner_id = ?
                 AND lease.fencing_token = ?
                 AND lease.mutation_started = 1
                 AND lease.lease_expires_at > ?
            )`
      )
      .bind(
        now,
        registryGeneration,
        graceExpiresAt,
        now,
        environmentId,
        input.operationId,
        environmentId,
        input.ownerId,
        input.fencingToken,
        now
      )
      .run();
    if ((advanced.meta.changes ?? 0) !== 1) {
      await this.assertNoActiveDisasterRecovery(session, environmentId);
      throw new Error('control_lookup_bucket_migration_cutover_stale');
    }
    await this.renewOperationLease(
      session,
      environmentId,
      input.operationId,
      input.ownerId,
      input.fencingToken,
      now
    );
    return this.view(environmentId, input.operationId);
  }

  async complete(
    environmentId: string,
    input: ControlLookupBucketMigrationCompleteRequest
  ): Promise<ControlLookupBucketMigrationView> {
    if (input.oldRowsQuarantined !== true) {
      throw new Error('control_lookup_bucket_migration_quarantine_required');
    }
    const current = await this.assertClaim(environmentId, input, 'grace');
    const now = this.now();
    if (current.graceExpiresAt === null || now < current.graceExpiresAt) {
      throw new Error('control_lookup_bucket_migration_grace_active');
    }
    const session = primary(this.db);
    const completed = await this.db.batch([
      session
        .prepare(
          `UPDATE control_operations AS operation
              SET status = 'succeeded', completed_at = ?, lock_owner = NULL,
                  lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'running'
              AND fencing_token = ? AND lock_owner = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = operation.environment_id
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = operation.operation_id
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.mutation_started = 1
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          now,
          now,
          input.operationId,
          environmentId,
          input.fencingToken,
          input.ownerId,
          input.ownerId,
          input.fencingToken,
          now
        ),
      session
        .prepare(
          `UPDATE control_lookup_bucket_assignments
              SET migration_state = 'complete',
                  migration_completed_at = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND migration_operation_id = ?
              AND migration_state = 'cutover_grace'
              AND EXISTS (
                SELECT 1 FROM control_operations operation
                 WHERE operation.operation_id = control_lookup_bucket_assignments.migration_operation_id
                   AND operation.status = 'succeeded'
              )
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_lookup_bucket_assignments.environment_id
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = control_lookup_bucket_assignments.migration_operation_id
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.mutation_started = 1
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(now, now, environmentId, input.operationId, input.ownerId, input.fencingToken, now),
      session
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND mutation_started = 1
              AND EXISTS (
                SELECT 1 FROM control_operations operation
                 WHERE operation.operation_id = control_leases.operation_id
                   AND operation.status = 'succeeded'
              )`
        )
        .bind(environmentId, input.operationId, input.ownerId, input.fencingToken),
    ]);
    if (completed.some((result) => (result.meta.changes ?? 0) !== 1)) {
      throw new Error('control_lookup_bucket_migration_complete_stale');
    }
    return {
      ...current,
      state: 'complete',
      fencingToken: 0,
      leaseExpiresAt: 0,
    };
  }

  async block(
    environmentId: string,
    input: ControlLookupBucketMigrationBlockRequest
  ): Promise<ControlLookupBucketMigrationView> {
    if (!/^lookup_bucket_migration_[a-z0-9_]{1,96}$/u.test(input.errorCode)) {
      throw new Error('invalid_lookup_bucket_migration_error_code');
    }
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    safeId(input.operationId, 'invalid_lookup_bucket_migration_operation');
    safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error('invalid_lookup_bucket_migration_fencing_token');
    }
    const current = await this.view(environmentId, input.operationId);
    if (current.state === 'complete' || current.state === 'blocked') {
      throw new Error('control_lookup_bucket_migration_state_conflict');
    }
    await this.assertClaim(environmentId, input, current.state);
    const expectedDbState = toDbMigrationState(current.state);
    const now = this.now();
    const session = primary(this.db);
    const blocked = await this.db.batch([
      session
        .prepare(
          `UPDATE control_lookup_bucket_assignments
              SET state = CASE WHEN target_lookup_shard_id IS NOT NULL THEN 'blocked' ELSE state END,
                  migration_state = 'blocked',
                  migration_last_error_code = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND virtual_bucket = ?
              AND migration_operation_id = ?
              AND migration_state = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_lookup_bucket_assignments.environment_id
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = control_lookup_bucket_assignments.migration_operation_id
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.mutation_started = 1
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.errorCode,
          now,
          environmentId,
          current.virtualBucket,
          input.operationId,
          expectedDbState,
          input.ownerId,
          input.fencingToken,
          now
        ),
      session
        .prepare(
          `UPDATE control_operations AS operation
              SET status = 'blocked', last_error_code = ?, last_error_redacted = NULL,
                  lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'running'
              AND lock_owner = ? AND fencing_token = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = operation.environment_id
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = operation.operation_id
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.mutation_started = 1
                   AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.errorCode,
          now,
          input.operationId,
          environmentId,
          input.ownerId,
          input.fencingToken,
          input.ownerId,
          input.fencingToken,
          now
        ),
    ]);
    if (blocked.some((result) => (result.meta.changes ?? 0) !== 1)) {
      throw new Error('control_lookup_bucket_migration_block_stale');
    }
    return this.view(environmentId, input.operationId);
  }

  async writeRoute(
    environmentId: string,
    virtualBucketInput: number
  ): Promise<ControlLookupBucketWriteRoute> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    const virtualBucket = bucket(virtualBucketInput);
    const session = primary(this.db);
    const assignment = await session
      .prepare(
        `SELECT assignment.virtual_bucket, assignment.lookup_shard_id,
                assignment.assignment_generation, assignment.state,
                assignment.target_lookup_shard_id, assignment.migration_state,
                source.binding_ref AS source_binding_ref,
                source.residency_partition AS source_residency_partition
           FROM control_lookup_bucket_assignments assignment
           JOIN control_lookup_shards source
             ON source.environment_id = assignment.environment_id
            AND source.lookup_shard_id = assignment.lookup_shard_id
          WHERE assignment.environment_id = ? AND assignment.virtual_bucket = ?`
      )
      .bind(environmentId, virtualBucket)
      .first<AssignmentRow>();
    if (!assignment) throw new Error('control_lookup_bucket_assignment_not_found');
    const migration = await session
      .prepare(
        `SELECT assignment.migration_operation_id, assignment.environment_id,
                assignment.virtual_bucket,
                assignment.migration_source_lookup_shard_id,
                assignment.migration_target_lookup_shard_id,
                assignment.source_assignment_generation,
                assignment.target_assignment_generation,
                assignment.migration_state,
                assignment.backfill_cursor,
                assignment.source_row_count,
                assignment.target_row_count,
                assignment.verification_result_json,
                assignment.cutover_started_at,
                assignment.cutover_registry_generation,
                assignment.grace_expires_at,
                source.binding_ref AS source_binding_ref,
                target.binding_ref AS target_binding_ref,
                lease.fencing_token, lease.lease_expires_at
           FROM control_lookup_bucket_assignments assignment
           JOIN control_lookup_shards source
             ON source.environment_id = assignment.environment_id
            AND source.lookup_shard_id = assignment.migration_source_lookup_shard_id
           JOIN control_lookup_shards target
             ON target.environment_id = assignment.environment_id
            AND target.lookup_shard_id = assignment.migration_target_lookup_shard_id
           JOIN control_leases lease
             ON lease.environment_id = assignment.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = assignment.migration_operation_id
          WHERE assignment.environment_id = ?
            AND assignment.virtual_bucket = ?
            AND assignment.migration_operation_id IS NOT NULL
            AND assignment.migration_state IS NOT NULL
            AND assignment.migration_state NOT IN ('complete', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId, virtualBucket)
      .first<MigrationRow>();
    const primaryTarget = routeTarget(
      assignment.lookup_shard_id,
      assignment.source_binding_ref,
      assignment.assignment_generation
    );
    if (!migration) {
      if (assignment.state !== 'active' || assignment.target_lookup_shard_id !== null) {
        throw new Error('control_lookup_bucket_migration_state_missing');
      }
      return { virtualBucket, primary: primaryTarget, mirrors: [], migration: null };
    }
    const source = routeTarget(
      migration.migration_source_lookup_shard_id,
      migration.source_binding_ref,
      migration.source_assignment_generation
    );
    const target = routeTarget(
      migration.migration_target_lookup_shard_id,
      migration.target_binding_ref,
      migration.target_assignment_generation
    );
    const mirror = primaryTarget.lookupShardId === source.lookupShardId ? target : source;
    return {
      virtualBucket,
      primary: primaryTarget,
      mirrors: [mirror],
      migration: {
        operationId: migration.migration_operation_id,
        state: fromDbMigrationState(migration.migration_state),
      },
    };
  }

  async resolveRouteVersion(
    environmentId: string,
    virtualBucketInput: number,
    assignmentGeneration: number
  ): Promise<ControlLookupBucketRouteTarget> {
    if (!Number.isSafeInteger(assignmentGeneration) || assignmentGeneration < 1) {
      throw new Error('invalid_lookup_bucket_assignment_generation');
    }
    const route = await this.writeRoute(environmentId, virtualBucketInput);
    if (route.primary.assignmentGeneration === assignmentGeneration) return route.primary;
    const mirror = route.mirrors.find(
      (candidate) => candidate.assignmentGeneration === assignmentGeneration
    );
    if (mirror && route.migration?.state !== 'complete') return mirror;
    throw new Error('control_lookup_bucket_route_version_unavailable');
  }

  private async assertClaim(
    environmentId: string,
    input: ControlLookupBucketMigrationCutoverRequest,
    expectedState: ControlLookupBucketMigrationState
  ): Promise<ControlLookupBucketMigrationView> {
    safeId(environmentId, 'invalid_lookup_bucket_migration_environment');
    safeId(input.operationId, 'invalid_lookup_bucket_migration_operation');
    safeId(input.ownerId, 'invalid_lookup_bucket_migration_owner');
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken < 1) {
      throw new Error('invalid_lookup_bucket_migration_fencing_token');
    }
    const current = await this.view(environmentId, input.operationId);
    if (current.state !== expectedState) {
      throw new Error('control_lookup_bucket_migration_state_conflict');
    }
    const now = this.now();
    if (current.fencingToken !== input.fencingToken || current.leaseExpiresAt <= now) {
      throw new Error('control_lookup_bucket_migration_stale_claim');
    }
    const lease = await primary(this.db)
      .prepare(
        `SELECT owner_id
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND fencing_token = ?
            AND mutation_started = 1
            AND lease_expires_at > ?`
      )
      .bind(environmentId, input.operationId, input.fencingToken, now)
      .first<{ owner_id: string }>();
    if (lease?.owner_id !== input.ownerId) {
      throw new Error('control_lookup_bucket_migration_stale_claim');
    }
    return current;
  }

  private async renewOperationLease(
    session: D1DatabaseSession,
    environmentId: string,
    operationIdValue: string,
    ownerId: string,
    fencingToken: number,
    now: number
  ): Promise<void> {
    const leaseExpiresAt = now + LEASE_SECONDS;
    const renewed = await session
      .prepare(
        `UPDATE control_leases
            SET lease_expires_at = ?, updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND owner_id = ?
            AND fencing_token = ?
            AND mutation_started = 1
            AND lease_expires_at > ?`
      )
      .bind(leaseExpiresAt, now, environmentId, operationIdValue, ownerId, fencingToken, now)
      .run();
    if ((renewed.meta.changes ?? 0) !== 1) {
      throw new Error('control_lookup_bucket_migration_stale_claim');
    }
    const operation = await session
      .prepare(
        `UPDATE control_operations
            SET lock_owner = ?, lock_expires_at = ?, fencing_token = ?, updated_at = ?
          WHERE operation_id = ? AND environment_id = ? AND status = 'running'`
      )
      .bind(ownerId, leaseExpiresAt, fencingToken, now, operationIdValue, environmentId)
      .run();
    if ((operation.meta.changes ?? 0) !== 1) {
      throw new Error('control_lookup_bucket_migration_operation_stale');
    }
  }

  private async view(
    environmentId: string,
    operationIdValue: string
  ): Promise<ControlLookupBucketMigrationView> {
    const row = await primary(this.db)
      .prepare(
        `SELECT assignment.migration_operation_id, assignment.environment_id,
                assignment.virtual_bucket,
                assignment.migration_source_lookup_shard_id,
                assignment.migration_target_lookup_shard_id,
                assignment.source_assignment_generation,
                assignment.target_assignment_generation,
                assignment.migration_state,
                assignment.backfill_cursor,
                assignment.source_row_count,
                assignment.target_row_count,
                assignment.verification_result_json,
                assignment.cutover_started_at,
                assignment.cutover_registry_generation,
                assignment.grace_expires_at,
                source.binding_ref AS source_binding_ref,
                target.binding_ref AS target_binding_ref,
                lease.fencing_token, lease.lease_expires_at
           FROM control_lookup_bucket_assignments assignment
           JOIN control_lookup_shards source
             ON source.environment_id = assignment.environment_id
            AND source.lookup_shard_id = assignment.migration_source_lookup_shard_id
           JOIN control_lookup_shards target
             ON target.environment_id = assignment.environment_id
            AND target.lookup_shard_id = assignment.migration_target_lookup_shard_id
           LEFT JOIN control_leases lease
             ON lease.environment_id = assignment.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = assignment.migration_operation_id
          WHERE assignment.environment_id = ? AND assignment.migration_operation_id = ?`
      )
      .bind(environmentId, operationIdValue)
      .first<MigrationRow>();
    if (!row || !row.migration_state) {
      throw new Error('control_lookup_bucket_migration_not_found');
    }
    const domainState = fromDbMigrationState(row.migration_state);
    if (
      domainState !== 'complete' &&
      (row.fencing_token === null || row.lease_expires_at === null)
    ) {
      throw new Error('control_lookup_bucket_migration_not_found');
    }
    const verification = parseVerificationResult(row.verification_result_json);
    return {
      operationId: row.migration_operation_id,
      virtualBucket: Number(row.virtual_bucket),
      source: routeTarget(
        row.migration_source_lookup_shard_id,
        row.source_binding_ref,
        Number(row.source_assignment_generation)
      ),
      target: routeTarget(
        row.migration_target_lookup_shard_id,
        row.target_binding_ref,
        Number(row.target_assignment_generation)
      ),
      state: domainState,
      fencingToken: row.fencing_token === null ? 0 : Number(row.fencing_token),
      leaseExpiresAt: row.lease_expires_at === null ? 0 : Number(row.lease_expires_at),
      backfillCursor: row.backfill_cursor ?? '{}',
      sourceRowCount: row.source_row_count === null ? null : Number(row.source_row_count),
      targetRowCount: row.target_row_count === null ? null : Number(row.target_row_count),
      verificationDigest: verification.digest,
      verificationAttemptCount: verification.attemptCount,
      graceExpiresAt: row.grace_expires_at === null ? null : Number(row.grace_expires_at),
    };
  }
}
