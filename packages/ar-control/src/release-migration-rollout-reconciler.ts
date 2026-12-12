import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import {
  decideControlProvisioningFailure,
  type ApplyMigrationReleaseInput,
  type ApplyMigrationReleaseResult,
  type MigrationReleasePin,
} from '@authrim/ar-lib-core/control-plane';
import type { D1Result } from '@cloudflare/workers-types';

const SNAPSHOT_LEASE_SECONDS = 60;
const TARGET_LEASE_SECONDS = 5 * 60;
const PENDING_PROVIDER_RETRY_SECONDS = 30;
const PENDING_PROVIDER_BUDGET_SECONDS = 2 * 60 * 60;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_TARGETS_PER_RUN = 16;
const ARTIFACT_FORMAT_BLOCK_CODE = 'migration_artifact_manifest_invalid';
const ARTIFACT_FORMAT_RESUME_REASON = 'artifact_format_supported_after_control_update';
const MAX_ARTIFACT_FORMAT_RESUMES_PER_RUN = 2;
/**
 * Stable block code for a snapshot that differs from the target set Setup verified. It is not one
 * of the codes any resume path or the operator retry accepts: only a fresh Setup run that
 * recomputes and re-verifies the set can re-arm the rollout.
 */
export const RELEASE_TARGET_SET_MISMATCH_CODE = 'release_target_set_mismatch';
const MAX_MISMATCH_AUDIT_ENTRIES = 50;

interface StoredReleasePin {
  streamId: string;
  releaseId: string;
  manifestDigest: string;
  pinnedAt?: number;
}

interface StoredExpectedTarget {
  streamId: string;
  databaseId: string;
}

interface ComputedSnapshotTarget {
  targetId: string;
  targetKind: 'tenant_shard' | 'lookup_shard';
  shardId: string;
  desiredResourceId: string;
  providerDatabaseId: string | null;
  bindingRef: string;
  streamId: 'core-d1' | 'pii-d1' | 'lookup-d1';
  releaseId: string;
  manifestDigest: string;
}

function parseReleasePins(
  releasePinsJson: string | null,
  fallback: {
    releaseId: string | null;
    releaseStreamId: string | null;
    releaseManifestDigest: string | null;
  }
): Map<string, StoredReleasePin> {
  const byStream = new Map<string, StoredReleasePin>();
  if (releasePinsJson) {
    try {
      const parsed = JSON.parse(releasePinsJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>).streamId === 'string' &&
            typeof (item as Record<string, unknown>).releaseId === 'string' &&
            typeof (item as Record<string, unknown>).manifestDigest === 'string'
          ) {
            const record = item as Record<string, string>;
            byStream.set(record.streamId, {
              streamId: record.streamId,
              releaseId: record.releaseId,
              manifestDigest: record.manifestDigest,
            });
          }
        }
      }
    } catch {
      // Ignore malformed JSON and fall back.
    }
  }
  if (
    byStream.size === 0 &&
    fallback.releaseStreamId &&
    fallback.releaseId &&
    fallback.releaseManifestDigest
  ) {
    byStream.set(fallback.releaseStreamId, {
      streamId: fallback.releaseStreamId,
      releaseId: fallback.releaseId,
      manifestDigest: fallback.releaseManifestDigest,
    });
  }
  return byStream;
}

function parseExpectedTargets(raw: string | null): StoredExpectedTarget[] | null {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(RELEASE_TARGET_SET_MISMATCH_CODE);
  return parsed.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as Record<string, unknown>).streamId !== 'string' ||
      typeof (item as Record<string, unknown>).databaseId !== 'string'
    ) {
      throw new Error(RELEASE_TARGET_SET_MISMATCH_CODE);
    }
    return {
      streamId: (item as Record<string, string>).streamId,
      databaseId: (item as Record<string, string>).databaseId,
    };
  });
}

function evaluateTargetSetMismatch(
  expected: readonly StoredExpectedTarget[],
  snapshot: readonly ComputedSnapshotTarget[]
): {
  mismatch: boolean;
  auditPayload: string;
} {
  const expectedKeys = new Set(expected.map((entry) => `${entry.streamId}\0${entry.databaseId}`));
  const actualKeys = new Set(
    snapshot
      .filter((entry) => entry.providerDatabaseId !== null)
      .map((entry) => `${entry.streamId}\0${entry.providerDatabaseId}`)
  );
  const unexpected = snapshot
    .filter(
      (entry) =>
        entry.providerDatabaseId === null ||
        !expectedKeys.has(`${entry.streamId}\0${entry.providerDatabaseId}`)
    )
    .sort((left, right) => left.targetId.localeCompare(right.targetId))
    .slice(0, MAX_MISMATCH_AUDIT_ENTRIES)
    .map((entry) => ({
      target_id: entry.targetId,
      stream_id: entry.streamId,
      database_id: entry.providerDatabaseId,
    }));
  const missing = expected
    .filter((entry) => !actualKeys.has(`${entry.streamId}\0${entry.databaseId}`))
    .sort((left, right) => left.databaseId.localeCompare(right.databaseId))
    .slice(0, MAX_MISMATCH_AUDIT_ENTRIES)
    .map((entry) => ({
      stream_id: entry.streamId,
      database_id: entry.databaseId,
    }));
  const mismatch =
    unexpected.length > 0 ||
    missing.length > 0 ||
    snapshot.some((entry) => entry.providerDatabaseId === null) ||
    expectedKeys.size !== actualKeys.size;
  return {
    mismatch,
    auditPayload: JSON.stringify({
      reason_code: RELEASE_TARGET_SET_MISMATCH_CODE,
      expected_count: expected.length,
      snapshot_count: snapshot.length,
      unexpected_targets: unexpected,
      missing_targets: missing,
    }),
  };
}

interface ReleaseMigrationEngine {
  apply(input: ApplyMigrationReleaseInput): Promise<ApplyMigrationReleaseResult>;
}

/**
 * Reads and validates a release artifact exactly as the migration engine does (the
 * MigrationReleaseArtifactReader satisfies this). It only reads; it never touches a database.
 */
interface ReleaseArtifactProbe {
  load(pin: MigrationReleasePin): Promise<unknown>;
}

interface ReconcilerOptions {
  concurrency?: number;
  maxTargetsPerRun?: number;
  executorAvailable?: boolean;
  artifactProbe?: ReleaseArtifactProbe;
}

interface ArtifactFormatBlockedTarget extends Record<string, unknown> {
  environment_id: string;
  operation_id: string;
  target_id: string;
  stream_id: string;
  release_id: string;
  manifest_digest: string;
  manifest_object_key: string;
  source_version: string | null;
}

interface SnapshotCandidate extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
}

interface TargetCandidate extends Record<string, unknown> {
  operation_id: string;
  environment_id: string;
  target_id: string;
  provider_database_id: string;
  stream_id: 'core-d1' | 'pii-d1' | 'lookup-d1';
  release_id: string;
  manifest_digest: string;
  manifest_object_key: string;
  source_version: string | null;
  attempt_count: number;
  retry_budget_started_at: number;
  created_at: number;
}

interface ClaimedTarget extends TargetCandidate {
  leaseOwner: string;
  fencingToken: number;
}

export interface ReleaseMigrationRolloutReconcileResult {
  snapshots: number;
  attempted: number;
  succeeded: number;
  retried: number;
  blocked: number;
  awaitingSetup: number;
}

function changes(result: D1Result<unknown>): number {
  const count = result.meta?.changes;
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error('release_migration_rollout_reconciler_limit_invalid');
  }
  return value;
}

export class ReleaseMigrationRolloutReconciler {
  private readonly concurrency: number;
  private readonly maxTargetsPerRun: number;
  private readonly executorAvailable: boolean;
  private readonly artifactProbe: ReleaseArtifactProbe | null;

  constructor(
    private readonly db: D1Database,
    private readonly engine: ReleaseMigrationEngine | null,
    private readonly now: () => number,
    options: ReconcilerOptions = {}
  ) {
    this.concurrency = positiveInteger(options.concurrency, DEFAULT_CONCURRENCY, 16);
    this.maxTargetsPerRun = positiveInteger(
      options.maxTargetsPerRun,
      DEFAULT_MAX_TARGETS_PER_RUN,
      128
    );
    this.executorAvailable = options.executorAvailable ?? engine !== null;
    this.artifactProbe = options.artifactProbe ?? null;
    if (this.executorAvailable && !this.engine) {
      throw new Error('release_migration_rollout_engine_required');
    }
  }

  async reconcile(): Promise<ReleaseMigrationRolloutReconcileResult> {
    const now = this.now();
    await this.recoverExpiredTargetLeases(now);
    await this.refreshPendingProviders(now);
    await this.resumeProviderBlockedRollouts(now);
    if (this.executorAvailable) await this.resumeExecutorBlockedRollouts(now);
    if (this.executorAvailable) await this.resumeArtifactFormatBlockedRollouts(now);

    let snapshots = 0;
    let snapshotBlocked = 0;
    const candidates = await this.db
      .prepare(
        `SELECT rollout.operation_id, rollout.environment_id
           FROM control_release_migration_rollouts rollout
           JOIN control_operations operation ON operation.operation_id = rollout.operation_id
          WHERE rollout.handoff_state = 'requested'
            AND (
              operation.status = 'queued' OR
              (operation.status = 'running' AND operation.lock_expires_at IS NOT NULL
                AND operation.lock_expires_at <= ?)
            )
          ORDER BY rollout.created_at, rollout.operation_id
          LIMIT 4`
      )
      .bind(now)
      .all<SnapshotCandidate>();
    for (const candidate of candidates.results) {
      const outcome = await this.snapshotOperation(candidate, now);
      if (outcome === 'snapshotted') snapshots += 1;
      else if (outcome === 'blocked') snapshotBlocked += 1;
    }

    if (!this.executorAvailable) {
      await this.blockExecutorUnavailable(now);
    }

    const runnable = await this.db
      .prepare(
        `SELECT target.operation_id, target.environment_id, target.target_id,
                target.provider_database_id, target.stream_id, target.release_id,
                target.manifest_digest, rollout.manifest_object_key,
                rollout.source_version,
                target.attempt_count, target.retry_budget_started_at, target.created_at
           FROM control_release_migration_targets target
           JOIN control_release_migration_rollouts rollout
             ON rollout.operation_id = target.operation_id
           JOIN control_operations operation ON operation.operation_id = target.operation_id
          WHERE rollout.handoff_state = 'database_rollout' AND operation.status = 'running'
            AND target.provider_database_id IS NOT NULL
            AND (
              target.state = 'queued' OR
              (target.state = 'waiting_retry' AND target.next_attempt_at IS NOT NULL
                AND target.next_attempt_at <= ?)
            )
          ORDER BY target.updated_at, target.operation_id, target.target_id
          LIMIT ?`
      )
      .bind(now, this.maxTargetsPerRun)
      .all<TargetCandidate>();

    let next = 0;
    let succeeded = 0;
    let retried = 0;
    let blocked = 0;
    const workers = Array.from(
      { length: Math.min(this.concurrency, runnable.results.length) },
      async () => {
        while (next < runnable.results.length) {
          const candidate = runnable.results[next++];
          const result = await this.reconcileTarget(candidate);
          if (result === 'succeeded') succeeded += 1;
          else if (result === 'retried') retried += 1;
          else if (result === 'blocked') blocked += 1;
        }
      }
    );
    await samlDrAll(workers);

    const awaitingSetup = await this.advanceActiveOperations(this.now());
    return {
      snapshots,
      attempted: succeeded + retried + blocked,
      succeeded,
      retried,
      blocked: blocked + snapshotBlocked,
      awaitingSetup,
    };
  }

  private async snapshotOperation(
    candidate: SnapshotCandidate,
    now: number
  ): Promise<'snapshotted' | 'blocked' | 'skipped'> {
    const leaseOwner = `release-snapshot:${crypto.randomUUID()}`;
    const claim = await this.db
      .prepare(
        `UPDATE control_operations
            SET status = 'running', attempt_count = attempt_count + 1,
                lock_owner = ?, lock_expires_at = ?, fencing_token = fencing_token + 1,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND operation_kind = 'release_migration_rollout'
            AND (
              status = 'queued' OR
              (status = 'running' AND lock_expires_at IS NOT NULL AND lock_expires_at <= ?)
            )
            AND EXISTS (
              SELECT 1 FROM control_release_migration_rollouts rollout
               WHERE rollout.operation_id = control_operations.operation_id
                 AND rollout.handoff_state = 'requested'
            )`
      )
      .bind(
        leaseOwner,
        now + SNAPSHOT_LEASE_SECONDS,
        now,
        now,
        candidate.operation_id,
        candidate.environment_id,
        now
      )
      .run();
    if (changes(claim) !== 1) return 'skipped';
    const lease = await this.db
      .prepare(
        `SELECT operation.fencing_token,
                operation.release_id,
                operation.release_stream_id,
                operation.release_manifest_digest,
                operation.release_pins_json,
                rollout.expected_targets_json
           FROM control_operations operation
           JOIN control_release_migration_rollouts rollout
             ON rollout.operation_id = operation.operation_id
          WHERE operation.operation_id = ?
            AND operation.environment_id = ?
            AND operation.lock_owner = ?
            AND rollout.handoff_state = 'requested'`
      )
      .bind(candidate.operation_id, candidate.environment_id, leaseOwner)
      .first<{
        fencing_token: number;
        release_id: string | null;
        release_stream_id: string | null;
        release_manifest_digest: string | null;
        release_pins_json: string | null;
        expected_targets_json: string | null;
      }>();
    if (!lease) return 'skipped';

    const pinsByStream = parseReleasePins(lease.release_pins_json, {
      releaseId: lease.release_id,
      releaseStreamId: lease.release_stream_id,
      releaseManifestDigest: lease.release_manifest_digest,
    });

    const [tenantShardRows, lookupShardRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT shard.shard_id, shard.data_role, shard.binding_ref,
                  res.resource_id AS desired_resource_id,
                  CASE
                    WHEN res.observed_state = 'present' AND res.resource_kind IN ('d1', 'relational_db')
                    THEN res.provider_resource_id
                    ELSE NULL
                  END AS provider_database_id
             FROM control_tenant_shards shard
             JOIN control_resources res
               ON res.resource_id = shard.desired_resource_id
              AND res.environment_id = shard.environment_id
              AND res.resource_class = 'managed'
              AND res.desired_state = 'present'
            WHERE shard.environment_id = ?
              AND shard.status IN ('requested', 'provisioning', 'ready', 'active')
            ORDER BY shard.shard_id`
        )
        .bind(candidate.environment_id)
        .all<{
          shard_id: string;
          data_role: string;
          binding_ref: string;
          desired_resource_id: string;
          provider_database_id: string | null;
        }>(),
      this.db
        .prepare(
          `SELECT shard.lookup_shard_id, shard.binding_ref,
                  res.resource_id AS desired_resource_id,
                  CASE
                    WHEN res.observed_state = 'present' AND res.resource_kind IN ('d1', 'relational_db')
                    THEN res.provider_resource_id
                    ELSE NULL
                  END AS provider_database_id
             FROM control_lookup_shards shard
             JOIN control_resources res
               ON res.resource_id = shard.desired_resource_id
              AND res.environment_id = shard.environment_id
              AND res.resource_class = 'managed'
              AND res.desired_state = 'present'
            WHERE shard.environment_id = ?
              AND shard.status IN ('requested', 'provisioning', 'ready', 'active', 'draining')
            ORDER BY shard.lookup_shard_id`
        )
        .bind(candidate.environment_id)
        .all<{
          lookup_shard_id: string;
          binding_ref: string;
          desired_resource_id: string;
          provider_database_id: string | null;
        }>(),
    ]);

    const snapshotTargets: ComputedSnapshotTarget[] = [];
    for (const shard of tenantShardRows.results) {
      const streamId = shard.data_role === 'tenant_pii' ? 'pii-d1' : 'core-d1';
      const pin = pinsByStream.get(streamId);
      if (!pin) continue;
      snapshotTargets.push({
        targetId: `tenant:${shard.shard_id}`,
        targetKind: 'tenant_shard',
        shardId: shard.shard_id,
        desiredResourceId: shard.desired_resource_id,
        providerDatabaseId: shard.provider_database_id,
        bindingRef: shard.binding_ref,
        streamId,
        releaseId: pin.releaseId,
        manifestDigest: pin.manifestDigest,
      });
    }
    for (const shard of lookupShardRows.results) {
      const pin = pinsByStream.get('lookup-d1');
      if (!pin) continue;
      snapshotTargets.push({
        targetId: `lookup:${shard.lookup_shard_id}`,
        targetKind: 'lookup_shard',
        shardId: shard.lookup_shard_id,
        desiredResourceId: shard.desired_resource_id,
        providerDatabaseId: shard.provider_database_id,
        bindingRef: shard.binding_ref,
        streamId: 'lookup-d1',
        releaseId: pin.releaseId,
        manifestDigest: pin.manifestDigest,
      });
    }

    const expectedTargets = parseExpectedTargets(lease.expected_targets_json);
    const mismatchEvaluation =
      expectedTargets !== null ? evaluateTargetSetMismatch(expectedTargets, snapshotTargets) : null;

    const guarded = `EXISTS (
      SELECT 1 FROM control_operations operation
        JOIN control_release_migration_rollouts rollout
          ON rollout.operation_id = operation.operation_id
       WHERE operation.operation_id = ? AND operation.environment_id = ?
         AND operation.lock_owner = ? AND operation.fencing_token = ?
         AND rollout.handoff_state = 'requested'
         AND COALESCE(rollout.expected_targets_json, '') = ?
    ) AND (
      SELECT COUNT(*) FROM control_tenant_shards shard
        JOIN control_resources res
          ON res.resource_id = shard.desired_resource_id
         AND res.environment_id = shard.environment_id
         AND res.resource_class = 'managed'
         AND res.desired_state = 'present'
       WHERE shard.environment_id = ?
         AND shard.status IN ('requested', 'provisioning', 'ready', 'active')
    ) = ? AND (
      SELECT COUNT(*) FROM control_lookup_shards shard
        JOIN control_resources res
          ON res.resource_id = shard.desired_resource_id
         AND res.environment_id = shard.environment_id
         AND res.resource_class = 'managed'
         AND res.desired_state = 'present'
       WHERE shard.environment_id = ?
         AND shard.status IN ('requested', 'provisioning', 'ready', 'active', 'draining')
    ) = ?`;
    const guardBinds = [
      candidate.operation_id,
      candidate.environment_id,
      leaseOwner,
      lease.fencing_token,
      lease.expected_targets_json ?? '',
      candidate.environment_id,
      tenantShardRows.results.length,
      candidate.environment_id,
      lookupShardRows.results.length,
    ] as const;

    if (mismatchEvaluation?.mismatch) {
      const results = await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, operation_id, event_type, actor_type,
               resource_kind, resource_id, outcome, redacted_payload_json, created_at
             ) SELECT ?, rollout.environment_id, rollout.operation_id,
                      'control.release_migration.target_set_mismatch', 'reconciler',
                      'release_migration_rollout', rollout.operation_id, 'blocked', ?, ?
                 FROM control_release_migration_rollouts rollout
                WHERE rollout.operation_id = ? AND rollout.environment_id = ?
                  AND rollout.handoff_state = 'requested' AND ${guarded}
             ON CONFLICT(event_id) DO NOTHING`
          )
          .bind(
            `audit:${candidate.operation_id}:target-set-mismatch:${lease.fencing_token}`,
            mismatchEvaluation.auditPayload,
            now,
            candidate.operation_id,
            candidate.environment_id,
            ...guardBinds
          ),
        this.db
          .prepare(
            `UPDATE control_release_migration_rollouts
                SET handoff_state = 'blocked', updated_at = ?
              WHERE operation_id = ? AND environment_id = ? AND handoff_state = 'requested'
                AND ${guarded}`
          )
          .bind(now, candidate.operation_id, candidate.environment_id, ...guardBinds),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'blocked', last_error_code = ?, progress_current = 0,
                    progress_total = 0, updated_at = ?
              WHERE operation_id = ?
                AND target_kind = 'step'
                AND target_key = 'apply_managed_migrations'
                AND status IN ('queued', 'blocked')`
          )
          .bind(RELEASE_TARGET_SET_MISMATCH_CODE, now, candidate.operation_id),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'blocked', last_error_code = ?, lock_owner = NULL,
                    lock_expires_at = NULL, updated_at = ?
              WHERE operation_id = ? AND environment_id = ? AND status = 'running'
                AND lock_owner = ? AND fencing_token = ?`
          )
          .bind(
            RELEASE_TARGET_SET_MISMATCH_CODE,
            now,
            candidate.operation_id,
            candidate.environment_id,
            leaseOwner,
            lease.fencing_token
          ),
        this.db
          .prepare(
            `DELETE FROM control_release_migration_targets
              WHERE operation_id = ?
                AND EXISTS (
                  SELECT 1
                    FROM control_operations operation
                    JOIN control_release_migration_rollouts rollout
                      ON rollout.operation_id = operation.operation_id
                   WHERE operation.operation_id = ? AND operation.status = 'blocked'
                     AND operation.last_error_code = ? AND operation.lock_owner IS NULL
                     AND operation.fencing_token = ? AND rollout.handoff_state = 'blocked'
                )`
          )
          .bind(
            candidate.operation_id,
            candidate.operation_id,
            RELEASE_TARGET_SET_MISMATCH_CODE,
            lease.fencing_token
          ),
      ]);
      return changes(results[1]) === 1 ? 'blocked' : 'skipped';
    }

    const insertStatements = snapshotTargets.map((target) =>
      this.db
        .prepare(
          `INSERT INTO control_release_migration_targets (
             operation_id, environment_id, target_id, target_kind, shard_id,
             desired_resource_id, provider_database_id, binding_ref, stream_id,
             release_id, manifest_digest, state, attempt_count, retry_budget_started_at,
             next_attempt_at, last_error_code, created_at, updated_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?
            WHERE ${guarded}
           ON CONFLICT(operation_id, target_id) DO NOTHING`
        )
        .bind(
          candidate.operation_id,
          candidate.environment_id,
          target.targetId,
          target.targetKind,
          target.shardId,
          target.desiredResourceId,
          target.providerDatabaseId,
          target.bindingRef,
          target.streamId,
          target.releaseId,
          target.manifestDigest,
          target.providerDatabaseId === null ? 'waiting_retry' : 'queued',
          now,
          target.providerDatabaseId === null ? now + PENDING_PROVIDER_RETRY_SECONDS : null,
          target.providerDatabaseId === null ? 'release_target_provider_database_pending' : null,
          now,
          now,
          ...guardBinds
        )
    );

    const startRolloutIndex = insertStatements.length;
    const results = await this.db.batch([
      ...insertStatements,
      this.db
        .prepare(
          `UPDATE control_release_migration_rollouts
              SET handoff_state = 'database_rollout', target_snapshot_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND handoff_state = 'requested'
              AND ${guarded}`
        )
        .bind(now, now, candidate.operation_id, candidate.environment_id, ...guardBinds),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  progress_current = 0, last_error_code = NULL,
                  progress_total = (SELECT COUNT(*) FROM control_release_migration_targets
                    WHERE operation_id = ?),
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = 'apply_managed_migrations'
              AND status IN ('queued', 'blocked')
              AND EXISTS (
                SELECT 1 FROM control_release_migration_rollouts rollout
                 WHERE rollout.operation_id = ? AND rollout.handoff_state = 'database_rollout'
              )`
        )
        .bind(candidate.operation_id, now, now, candidate.operation_id, candidate.operation_id),
      this.db
        .prepare(
          `UPDATE control_operations SET lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND lock_owner = ? AND fencing_token = ?`
        )
        .bind(
          now,
          candidate.operation_id,
          candidate.environment_id,
          leaseOwner,
          lease.fencing_token
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, ?, 'control.release_migration.targets_snapshotted', 'reconciler',
                    'release_migration_rollout', ?, 'succeeded', ?, ?
              WHERE EXISTS (
                SELECT 1 FROM control_release_migration_rollouts rollout
                 WHERE rollout.operation_id = ? AND rollout.handoff_state = 'database_rollout'
              )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${candidate.operation_id}:targets-snapshotted`,
          candidate.environment_id,
          candidate.operation_id,
          candidate.operation_id,
          JSON.stringify({ target_count: snapshotTargets.length }),
          now,
          candidate.operation_id
        ),
    ]);
    if (changes(results[startRolloutIndex]) !== 1) return 'skipped';
    await this.advanceOperation(candidate.operation_id, now);
    return 'snapshotted';
  }

  private async claimTarget(candidate: TargetCandidate): Promise<ClaimedTarget | null> {
    const now = this.now();
    const leaseOwner = `release-migration:${crypto.randomUUID()}`;
    const result = await this.db
      .prepare(
        `UPDATE control_release_migration_targets
            SET state = 'running', attempt_count = attempt_count + 1,
                next_attempt_at = NULL, lease_owner = ?, lease_expires_at = ?,
                fencing_token = fencing_token + 1, last_error_code = NULL,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND target_id = ?
            AND (
              state = 'queued' OR
              (state = 'waiting_retry' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
            )
            AND EXISTS (
              SELECT 1 FROM control_release_migration_rollouts rollout
              JOIN control_operations operation ON operation.operation_id = rollout.operation_id
               WHERE rollout.operation_id = control_release_migration_targets.operation_id
                 AND rollout.handoff_state = 'database_rollout'
                 AND operation.status = 'running'
            )`
      )
      .bind(
        leaseOwner,
        now + TARGET_LEASE_SECONDS,
        now,
        now,
        candidate.operation_id,
        candidate.target_id,
        now
      )
      .run();
    if (changes(result) !== 1) return null;
    const row = await this.db
      .prepare(
        `SELECT fencing_token, attempt_count FROM control_release_migration_targets
          WHERE operation_id = ? AND target_id = ? AND lease_owner = ? AND state = 'running'`
      )
      .bind(candidate.operation_id, candidate.target_id, leaseOwner)
      .first<{ fencing_token: number; attempt_count: number }>();
    return row
      ? {
          ...candidate,
          attempt_count: row.attempt_count,
          leaseOwner,
          fencingToken: row.fencing_token,
        }
      : null;
  }

  private async reconcileTarget(
    candidate: TargetCandidate
  ): Promise<'succeeded' | 'retried' | 'blocked' | 'skipped'> {
    const claimed = await this.claimTarget(candidate);
    if (!claimed) return 'skipped';
    try {
      const engine = this.engine;
      if (!engine) throw new Error('release_migration_rollout_engine_unavailable');
      const result = await engine.apply({
        databaseId: claimed.provider_database_id,
        pin: {
          environmentId: claimed.environment_id,
          streamId: claimed.stream_id,
          releaseId: claimed.release_id,
          manifestDigest: claimed.manifest_digest,
          manifestObjectKey: claimed.manifest_object_key,
          ...(claimed.source_version ? { sourceProductVersion: claimed.source_version } : {}),
        },
      });
      const now = this.now();
      const updated = await this.db
        .prepare(
          `UPDATE control_release_migration_targets
              SET state = 'succeeded', expected_file_count = ?, applied_file_count = ?,
                  skipped_file_count = ?, response_loss_recoveries = ?, last_filename = ?,
                  last_error_code = NULL, lease_owner = NULL, lease_expires_at = NULL,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_id = ? AND state = 'running'
              AND lease_owner = ? AND fencing_token = ?`
        )
        .bind(
          result.totalFiles,
          result.appliedFiles,
          result.skippedFiles,
          result.responseLossRecoveries,
          result.lastFilename,
          now,
          now,
          claimed.operation_id,
          claimed.target_id,
          claimed.leaseOwner,
          claimed.fencingToken
        )
        .run();
      if (changes(updated) !== 1) throw new Error('release_migration_target_lease_lost');
      await this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'control.release_migration.target_applied', 'reconciler',
             'd1', ?, 'succeeded', ?, ?)
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${claimed.operation_id}:${claimed.target_id}:${claimed.fencingToken}:succeeded`,
          claimed.environment_id,
          claimed.operation_id,
          claimed.provider_database_id,
          JSON.stringify({
            target_id: claimed.target_id,
            stream_id: claimed.stream_id,
            release_id: claimed.release_id,
            total_files: result.totalFiles,
            applied_files: result.appliedFiles,
            skipped_files: result.skippedFiles,
          }),
          now
        )
        .run();
      return 'succeeded';
    } catch (error) {
      const failedAt = this.now();
      const decision = decideControlProvisioningFailure({
        effect: 'apply_migrations',
        operation: {
          operationId: `${claimed.operation_id}:${claimed.target_id}`,
          attemptCount: claimed.attempt_count,
          retryBudgetStartedAt: claimed.retry_budget_started_at,
          createdAt: claimed.created_at,
        },
        error,
        failedAt,
      });
      const state = decision.disposition === 'retry' ? 'waiting_retry' : 'blocked';
      const updated = await this.db
        .prepare(
          `UPDATE control_release_migration_targets
              SET state = ?, next_attempt_at = ?, last_error_code = ?,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND target_id = ? AND state = 'running'
              AND lease_owner = ? AND fencing_token = ?`
        )
        .bind(
          state,
          decision.nextAttemptAt,
          decision.code,
          failedAt,
          claimed.operation_id,
          claimed.target_id,
          claimed.leaseOwner,
          claimed.fencingToken
        )
        .run();
      if (changes(updated) !== 1) return 'skipped';
      return decision.disposition === 'retry' ? 'retried' : 'blocked';
    } finally {
      await this.advanceOperation(claimed.operation_id, this.now());
    }
  }

  private async recoverExpiredTargetLeases(now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE control_release_migration_targets
            SET state = 'waiting_retry', next_attempt_at = ?,
                last_error_code = 'release_migration_target_lease_expired',
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`
      )
      .bind(now, now, now)
      .run();
  }

  private async refreshPendingProviders(now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE control_release_migration_targets
            SET provider_database_id = (
                  SELECT res.provider_resource_id
                    FROM control_resources res
                   WHERE res.resource_id =
                         control_release_migration_targets.desired_resource_id
                     AND res.environment_id = control_release_migration_targets.environment_id
                     AND res.resource_class = 'managed'
                     AND res.resource_kind IN ('d1', 'relational_db')
                     AND res.observed_state = 'present'
                     AND res.provider_resource_id IS NOT NULL
                   LIMIT 1
                ),
                state = 'queued', next_attempt_at = NULL, last_error_code = NULL, updated_at = ?
          WHERE provider_database_id IS NULL AND state IN ('waiting_retry', 'blocked')
            AND last_error_code IN (
              'release_target_provider_database_pending',
              'release_target_provider_database_unavailable'
            )
            AND EXISTS (
              SELECT 1
                FROM control_resources res
               WHERE res.resource_id =
                     control_release_migration_targets.desired_resource_id
                 AND res.environment_id = control_release_migration_targets.environment_id
                 AND res.resource_class = 'managed'
                 AND res.resource_kind IN ('d1', 'relational_db')
                 AND res.observed_state = 'present'
                 AND res.provider_resource_id IS NOT NULL
            )`
      )
      .bind(now)
      .run();
    await this.db
      .prepare(
        `UPDATE control_release_migration_targets
            SET state = 'blocked', next_attempt_at = NULL,
                last_error_code = 'release_target_provider_database_unavailable', updated_at = ?
          WHERE provider_database_id IS NULL AND state = 'waiting_retry'
            AND last_error_code = 'release_target_provider_database_pending'
            AND retry_budget_started_at + ? <= ?`
      )
      .bind(now, PENDING_PROVIDER_BUDGET_SECONDS, now)
      .run();
  }

  private async resumeProviderBlockedRollouts(now: number): Promise<void> {
    const operations = await this.db
      .prepare(
        `SELECT rollout.operation_id
           FROM control_release_migration_rollouts rollout
           JOIN control_operations operation ON operation.operation_id = rollout.operation_id
          WHERE rollout.handoff_state = 'blocked' AND operation.status = 'blocked'
            AND operation.last_error_code = 'release_target_provider_database_unavailable'
            AND NOT EXISTS (
              SELECT 1 FROM control_release_migration_targets target
               WHERE target.operation_id = rollout.operation_id AND target.state = 'blocked'
            )`
      )
      .bind()
      .all<{ operation_id: string }>();
    for (const operation of operations.results) {
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', last_error_code = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step'
                AND target_key = 'apply_managed_migrations'
                AND status = 'blocked'`
          )
          .bind(now, operation.operation_id),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'running', last_error_code = NULL, updated_at = ?
              WHERE operation_id = ? AND status = 'blocked'
                AND last_error_code = 'release_target_provider_database_unavailable'`
          )
          .bind(now, operation.operation_id),
        this.db
          .prepare(
            `UPDATE control_release_migration_rollouts
                SET handoff_state = 'database_rollout', updated_at = ?
              WHERE operation_id = ? AND handoff_state = 'blocked'`
          )
          .bind(now, operation.operation_id),
      ]);
    }
  }

  private async blockExecutorUnavailable(now: number): Promise<void> {
    const operations = await this.db
      .prepare(
        `SELECT DISTINCT rollout.operation_id
           FROM control_release_migration_rollouts rollout
           JOIN control_release_migration_targets target
             ON target.operation_id = rollout.operation_id
          WHERE rollout.handoff_state = 'database_rollout'
            AND target.provider_database_id IS NOT NULL
            AND target.state IN ('queued', 'waiting_retry')`
      )
      .bind()
      .all<{ operation_id: string }>();
    for (const operation of operations.results) {
      await this.db
        .prepare(
          // next_attempt_at stays: the executor that takes the target over (a later Control or
          // setup) keeps the backoff of the failure that put it in waiting_retry.
          `UPDATE control_release_migration_targets
              SET state = 'blocked',
                  last_error_code = 'release_migration_executor_unavailable', updated_at = ?
            WHERE operation_id = ? AND provider_database_id IS NOT NULL
              AND state IN ('queued', 'waiting_retry')`
        )
        .bind(now, operation.operation_id)
        .run();
      await this.advanceOperation(operation.operation_id, now);
    }
  }

  private async resumeExecutorBlockedRollouts(now: number): Promise<void> {
    const operations = await this.db
      .prepare(
        `SELECT rollout.operation_id
           FROM control_release_migration_rollouts rollout
           JOIN control_operations operation ON operation.operation_id = rollout.operation_id
          WHERE rollout.handoff_state = 'blocked' AND operation.status = 'blocked'
            AND operation.last_error_code = 'release_migration_executor_unavailable'
            AND NOT EXISTS (
              SELECT 1 FROM control_release_migration_targets target
               WHERE target.operation_id = rollout.operation_id
                 AND target.state = 'blocked'
                 AND target.last_error_code <> 'release_migration_executor_unavailable'
            )`
      )
      .bind()
      .all<{ operation_id: string }>();
    for (const operation of operations.results) {
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_release_migration_targets
                SET state = CASE WHEN next_attempt_at IS NOT NULL AND next_attempt_at > ?
                                 THEN 'waiting_retry' ELSE 'queued' END,
                    last_error_code = NULL, updated_at = ?
              WHERE operation_id = ? AND state = 'blocked'
                AND last_error_code = 'release_migration_executor_unavailable'`
          )
          .bind(now, now, operation.operation_id),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', last_error_code = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step'
                AND target_key = 'apply_managed_migrations'
                AND status = 'blocked'`
          )
          .bind(now, operation.operation_id),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'running', last_error_code = NULL, updated_at = ?
              WHERE operation_id = ? AND status = 'blocked'
                AND last_error_code = 'release_migration_executor_unavailable'`
          )
          .bind(now, operation.operation_id),
        this.db
          .prepare(
            `UPDATE control_release_migration_rollouts
                SET handoff_state = 'database_rollout', updated_at = ?
              WHERE operation_id = ? AND handoff_state = 'blocked'`
          )
          .bind(now, operation.operation_id),
      ]);
    }
  }

  /**
   * A rollout blocked by `migration_artifact_manifest_invalid` was most likely read by a Control
   * older than the release it was handed (the release can introduce a manifest format that only
   * its own Control understands). The artifact is content-addressed, so if this Control now reads
   * and validates the very same objects, the earlier failure was the Control version and the
   * rollout resumes without an operator (who may not be able to sign in until the update ends).
   * A rollout the artifact still fails for is left untouched: the probe only reads. Because that
   * leaves no write to move a candidate out of the way, the bounded selection is random so a few
   * permanently unreadable rollouts cannot starve the others.
   *
   * The snapshot step cannot produce this block: it is pure SQL over Control's own tables and
   * never reads the artifact, so only target execution (via advanceOperation) can set it.
   */
  private async resumeArtifactFormatBlockedRollouts(now: number): Promise<void> {
    const probe = this.artifactProbe;
    if (!probe) return;
    const allOperations = await this.db
      .prepare(
        `SELECT rollout.operation_id
           FROM control_release_migration_rollouts rollout
           JOIN control_operations operation ON operation.operation_id = rollout.operation_id
          WHERE rollout.handoff_state = 'blocked' AND operation.status = 'blocked'
            AND operation.last_error_code = ?
            AND EXISTS (
              SELECT 1 FROM control_release_migration_targets target
               WHERE target.operation_id = rollout.operation_id AND target.state = 'blocked'
                 AND target.last_error_code = ?
            )
            AND NOT EXISTS (
              SELECT 1 FROM control_release_migration_targets target
               WHERE target.operation_id = rollout.operation_id AND target.state = 'blocked'
                 AND COALESCE(target.last_error_code, '') <> ?
            )
          ORDER BY rollout.created_at, rollout.operation_id`
      )
      .bind(ARTIFACT_FORMAT_BLOCK_CODE, ARTIFACT_FORMAT_BLOCK_CODE, ARTIFACT_FORMAT_BLOCK_CODE)
      .all<{ operation_id: string }>();
    const shuffled = [...allOperations.results];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      const temp = shuffled[index];
      shuffled[index] = shuffled[swapIndex];
      shuffled[swapIndex] = temp;
    }
    const selectedOperations = shuffled.slice(0, MAX_ARTIFACT_FORMAT_RESUMES_PER_RUN);
    for (const operation of selectedOperations) {
      const targets = await this.db
        .prepare(
          `SELECT rollout.environment_id, target.operation_id, target.target_id, target.stream_id,
                  target.release_id, target.manifest_digest, rollout.manifest_object_key,
                  rollout.source_version
             FROM control_release_migration_targets target
             JOIN control_release_migration_rollouts rollout
               ON rollout.operation_id = target.operation_id
            WHERE target.operation_id = ? AND target.state = 'blocked'
              AND target.last_error_code = ?
            ORDER BY target.target_id`
        )
        .bind(operation.operation_id, ARTIFACT_FORMAT_BLOCK_CODE)
        .all<ArtifactFormatBlockedTarget>();
      if (targets.results.length === 0) continue;
      const probed = new Set<string>();
      let supported = true;
      for (const target of targets.results) {
        const pinKey = `${target.stream_id}:${target.release_id}:${target.manifest_digest}`;
        if (probed.has(pinKey)) continue;
        probed.add(pinKey);
        try {
          await probe.load({
            environmentId: target.environment_id,
            streamId: target.stream_id,
            releaseId: target.release_id,
            manifestDigest: target.manifest_digest,
            manifestObjectKey: target.manifest_object_key,
            ...(target.source_version ? { sourceProductVersion: target.source_version } : {}),
          });
        } catch {
          supported = false;
          break;
        }
      }
      if (!supported) continue;

      const stillBlocked = `EXISTS (
        SELECT 1 FROM control_release_migration_rollouts rollout
          JOIN control_operations operation ON operation.operation_id = rollout.operation_id
         WHERE rollout.operation_id = ? AND rollout.handoff_state = 'blocked'
           AND operation.status = 'blocked' AND operation.last_error_code = ?
      ) AND NOT EXISTS (
        SELECT 1 FROM control_release_migration_targets other
         WHERE other.operation_id = ? AND other.state = 'blocked'
           AND COALESCE(other.last_error_code, '') <> ?
      )`;
      const guard = [
        operation.operation_id,
        ARTIFACT_FORMAT_BLOCK_CODE,
        operation.operation_id,
        ARTIFACT_FORMAT_BLOCK_CODE,
      ] as const;
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO control_audit_events (
               event_id, environment_id, operation_id, event_type, actor_type,
               resource_kind, resource_id, outcome, redacted_payload_json, created_at
             ) SELECT ?, rollout.environment_id, rollout.operation_id,
                      'control.release_migration.rollout_resumed', 'reconciler',
                      'release_migration_rollout', rollout.operation_id, 'succeeded', ?, ?
                 FROM control_release_migration_rollouts rollout
                WHERE rollout.operation_id = ? AND ${stillBlocked}
             ON CONFLICT(event_id) DO NOTHING`
          )
          .bind(
            `audit:${operation.operation_id}:artifact-format-resume:${now}`,
            JSON.stringify({
              reason_code: ARTIFACT_FORMAT_RESUME_REASON,
              previous_error_code: ARTIFACT_FORMAT_BLOCK_CODE,
              target_ids: targets.results.map((target) => target.target_id),
            }),
            now,
            operation.operation_id,
            ...guard
          ),
        this.db
          .prepare(
            `UPDATE control_release_migration_targets
                SET state = 'queued', retry_budget_started_at = ?, next_attempt_at = NULL,
                    last_error_code = NULL, lease_owner = NULL, lease_expires_at = NULL,
                    updated_at = ?
              WHERE operation_id = ? AND state = 'blocked' AND last_error_code = ?
                AND ${stillBlocked}`
          )
          .bind(now, now, operation.operation_id, ARTIFACT_FORMAT_BLOCK_CODE, ...guard),
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'running', attempt_count = attempt_count + 1,
                    last_error_code = NULL, completed_at = NULL, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step'
                AND target_key = 'apply_managed_migrations'
                AND status = 'blocked' AND last_error_code = ?
                AND ${stillBlocked}`
          )
          .bind(now, operation.operation_id, ARTIFACT_FORMAT_BLOCK_CODE, ...guard),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'running', last_error_code = NULL, next_attempt_at = NULL,
                    completed_at = NULL, lock_owner = NULL, lock_expires_at = NULL,
                    updated_at = ?
              WHERE operation_id = ? AND status = 'blocked' AND last_error_code = ?
                AND ${stillBlocked}`
          )
          .bind(now, operation.operation_id, ARTIFACT_FORMAT_BLOCK_CODE, ...guard),
        this.db
          .prepare(
            `UPDATE control_release_migration_rollouts
                SET handoff_state = 'database_rollout', updated_at = ?
              WHERE operation_id = ? AND handoff_state = 'blocked'
                AND EXISTS (
                  SELECT 1 FROM control_operations operation
                   WHERE operation.operation_id = control_release_migration_rollouts.operation_id
                     AND operation.status = 'running' AND operation.last_error_code IS NULL
                ) AND NOT EXISTS (
                  SELECT 1 FROM control_release_migration_targets other
                   WHERE other.operation_id = ? AND other.state = 'blocked'
                )`
          )
          .bind(now, operation.operation_id, operation.operation_id),
      ]);
    }
  }

  private async advanceActiveOperations(now: number): Promise<number> {
    const operations = await this.db
      .prepare(
        `SELECT operation_id FROM control_release_migration_rollouts
          WHERE handoff_state = 'database_rollout' ORDER BY created_at, operation_id`
      )
      .bind()
      .all<{ operation_id: string }>();
    let awaitingSetup = 0;
    for (const operation of operations.results) {
      if (await this.advanceOperation(operation.operation_id, now)) awaitingSetup += 1;
    }
    return awaitingSetup;
  }

  private async advanceOperation(operationId: string, now: number): Promise<boolean> {
    const counts = await this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN state = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) AS blocked
           FROM control_release_migration_targets WHERE operation_id = ?`
      )
      .bind(operationId)
      .first<{
        total: number;
        succeeded: number | null;
        blocked: number | null;
      }>();
    if (!counts) return false;
    const total = counts.total;
    const succeeded = counts.succeeded ?? 0;
    const blocked = counts.blocked ?? 0;
    await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET progress_current = ?, progress_total = ?, updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step'
            AND target_key = 'apply_managed_migrations'
            AND status = 'running'`
      )
      .bind(succeeded, total, now, operationId)
      .run();
    if (blocked > 0) {
      const stillBlocked = `EXISTS (
        SELECT 1 FROM control_release_migration_targets target
         WHERE target.operation_id = ? AND target.state = 'blocked'
      )`;
      const blockedCode = `COALESCE((
        SELECT MIN(target.last_error_code) FROM control_release_migration_targets target
         WHERE target.operation_id = ? AND target.state = 'blocked'
      ), 'release_migration_target_blocked')`;
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = 'blocked', last_error_code = ${blockedCode}, updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step'
                AND target_key = 'apply_managed_migrations'
                AND status = 'running' AND ${stillBlocked}`
          )
          .bind(operationId, now, operationId, operationId),
        this.db
          .prepare(
            `UPDATE control_operations
                SET status = 'blocked', last_error_code = ${blockedCode},
                    lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
              WHERE operation_id = ? AND status = 'running' AND ${stillBlocked}`
          )
          .bind(operationId, now, operationId, operationId),
        this.db
          .prepare(
            `UPDATE control_release_migration_rollouts
                SET handoff_state = 'blocked', updated_at = ?
              WHERE operation_id = ? AND handoff_state = 'database_rollout' AND ${stillBlocked}`
          )
          .bind(now, operationId, operationId),
      ]);
      return false;
    }
    if (succeeded !== total) return false;
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', progress_current = ?, progress_total = ?,
                  last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'apply_managed_migrations'
              AND status = 'running'`
        )
        .bind(total, total, now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', attempt_count = attempt_count + 1,
                  progress_current = 0, progress_total = 1,
                  started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'await_setup' AND status = 'queued'`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_release_migration_rollouts
              SET handoff_state = 'awaiting_setup', updated_at = ?
            WHERE operation_id = ? AND handoff_state = 'database_rollout'
              AND NOT EXISTS (
                SELECT 1 FROM control_release_migration_targets target
                 WHERE target.operation_id = ? AND target.state <> 'succeeded'
              )`
        )
        .bind(now, operationId, operationId),
      this.db
        .prepare(
          `UPDATE control_operations SET last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND status = 'running'`
        )
        .bind(now, operationId),
    ]);
    return changes(result[2]) === 1;
  }
}
