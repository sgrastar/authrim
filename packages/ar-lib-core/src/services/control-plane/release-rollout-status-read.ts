import type {
  ControlOperationStatus,
  ControlReleaseRolloutStatus,
} from './control-plane-contracts';
import type { ControlManagedMigrationStreamId } from './migration-stream-contract';

/**
 * The read-only database surface the Control plane's shared reads need. It is deliberately a subset
 * of `DatabaseAdapter`, so a D1 facade and any lib-core adapter (PostgreSQL included) satisfy it.
 * Statements use `?` placeholders and always pass their values as parameters.
 */
export interface ControlReadPort {
  queryOne<T>(sql: string, params: unknown[]): Promise<T | null>;
  query<T>(sql: string, params: unknown[]): Promise<T[]>;
}

/**
 * node-pg returns BIGINT and COUNT(*) as decimal strings (and a configured driver may return
 * bigint). Only those two representations are converted, to the number D1 would have returned for
 * the same stored value, including a value beyond the safe range, which becomes the nearest double
 * just as it does on D1. Every other value passes through untouched, so the checks below (and the
 * callers' own validation) see exactly what they saw before this read was shared; this never throws.
 */
function controlReadInteger(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) return Number(value);
  // Typed as the column's declared type, exactly as the D1 row types always claimed.
  return value as number;
}

function controlReadNullableInteger(value: unknown): number | null {
  return controlReadInteger(value);
}

/** Reads the newest release migration rollout of one environment and derives its status. */
export async function readReleaseMigrationRolloutStatus(
  port: ControlReadPort,
  environmentId: string
): Promise<ControlReleaseRolloutStatus> {
  const operationRow = await port.queryOne<{
    operation_id: string;
    status: ControlOperationStatus;
    release_id: string | null;
    last_error_code: string | null;
    updated_at: unknown;
    source_version: string | null;
    target_version: string | null;
    handoff_state: string | null;
    admin_mutation_mode: 'available' | 'read_only' | null;
  }>(
    `SELECT operation.operation_id, operation.status, operation.release_id,
                operation.last_error_code, operation.updated_at,
                rollout.source_version, rollout.target_version, rollout.handoff_state,
                rollout.admin_mutation_mode
           FROM control_operations operation
      LEFT JOIN control_release_migration_rollouts rollout
             ON rollout.operation_id = operation.operation_id
            AND rollout.environment_id = operation.environment_id
          WHERE operation.environment_id = ?
            AND operation.operation_kind = 'release_migration_rollout'
          ORDER BY CASE
                     WHEN rollout.handoff_state IS NOT NULL
                      AND rollout.handoff_state <> 'completed' THEN 0
                     ELSE 1
                   END,
                   operation.created_at DESC,
                   operation.operation_id DESC
          LIMIT 1`,
    [environmentId]
  );
  if (!operationRow) {
    return {
      operationId: null,
      sourceVersion: null,
      targetVersion: null,
      phase: 'idle',
      completedTargets: 0,
      totalTargets: 0,
      adminMutationMode: 'available',
      lastErrorCode: null,
      updatedAt: null,
      blockedTargetCount: 0,
      blockedTargets: [],
    };
  }
  const operation = { ...operationRow, updated_at: controlReadInteger(operationRow.updated_at) };
  const [stepRows, blockedTargetRows, blockedTargetCountRow] = await Promise.all([
    port.query<{
      step_key: string;
      status: string;
      progress_current: unknown;
      progress_total: unknown;
    }>(
      `SELECT target_key AS step_key, status, progress_current, progress_total
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key IN ('apply_managed_migrations', 'await_setup', 'verify_release')`,
      [operation.operation_id]
    ),
    port.query<{
      target_id: string;
      stream_id: ControlManagedMigrationStreamId;
      attempt_count: unknown;
      last_error_code: string;
      updated_at: unknown;
    }>(
      `SELECT target_id, stream_id, attempt_count, last_error_code, updated_at
             FROM control_release_migration_targets
            WHERE operation_id = ? AND state = 'blocked' AND last_error_code IS NOT NULL
            ORDER BY updated_at, target_id
            LIMIT 100`,
      [operation.operation_id]
    ),
    port.queryOne<{ count: unknown }>(
      `SELECT COUNT(*) AS count FROM control_release_migration_targets
            WHERE operation_id = ? AND state = 'blocked'`,
      [operation.operation_id]
    ),
  ]);
  const steps = stepRows.map((step) => ({
    ...step,
    progress_current: controlReadNullableInteger(step.progress_current),
    progress_total: controlReadNullableInteger(step.progress_total),
  }));
  const blockedTargets = blockedTargetRows.map((target) => ({
    ...target,
    attempt_count: controlReadInteger(target.attempt_count),
    updated_at: controlReadInteger(target.updated_at),
  }));
  const blockedTargetCount = blockedTargetCountRow
    ? { count: controlReadInteger(blockedTargetCountRow.count) }
    : null;
  const byKey = new Map(steps.map((step) => [step.step_key, step]));
  const databaseStep = byKey.get('apply_managed_migrations');
  const setupStep = byKey.get('await_setup');
  const verificationStep = byKey.get('verify_release');
  const persistedPhase = operation.handoff_state;
  const numericProgressConsistent =
    databaseStep !== undefined &&
    Number.isSafeInteger(databaseStep.progress_current) &&
    Number.isSafeInteger(databaseStep.progress_total) &&
    (databaseStep.progress_current ?? -1) >= 0 &&
    (databaseStep.progress_total ?? -1) >= (databaseStep.progress_current ?? 0);
  const progressConsistent =
    (persistedPhase === 'requested' &&
      databaseStep?.progress_current === null &&
      databaseStep.progress_total === null) ||
    numericProgressConsistent;
  const stateConsistent =
    progressConsistent &&
    setupStep !== undefined &&
    verificationStep !== undefined &&
    ((persistedPhase === 'requested' &&
      (operation.status === 'queued' || operation.status === 'running') &&
      // A rollout re-armed after a target-set mismatch keeps its blocked step until the next
      // snapshot starts it again.
      (databaseStep.status === 'queued' || databaseStep.status === 'blocked') &&
      setupStep.status === 'queued' &&
      verificationStep.status === 'queued') ||
      (persistedPhase === 'database_rollout' &&
        operation.status === 'running' &&
        databaseStep.status === 'running' &&
        setupStep.status === 'queued' &&
        verificationStep.status === 'queued') ||
      (persistedPhase === 'blocked' &&
        operation.status === 'blocked' &&
        databaseStep.status === 'blocked' &&
        setupStep.status === 'queued' &&
        verificationStep.status === 'queued') ||
      (persistedPhase === 'awaiting_setup' &&
        operation.status === 'running' &&
        databaseStep.status === 'succeeded' &&
        setupStep.status === 'running' &&
        verificationStep.status === 'queued') ||
      (persistedPhase === 'verifying' &&
        operation.status === 'running' &&
        databaseStep.status === 'succeeded' &&
        setupStep.status === 'succeeded' &&
        verificationStep.status === 'running') ||
      (persistedPhase === 'completed' &&
        operation.status === 'succeeded' &&
        databaseStep.status === 'succeeded' &&
        databaseStep.progress_current === databaseStep.progress_total &&
        setupStep.status === 'succeeded' &&
        verificationStep.status === 'succeeded'));
  const persistedDerivedPhase: ControlReleaseRolloutStatus['phase'] = !stateConsistent
    ? 'blocked'
    : persistedPhase === 'requested'
      ? 'database_rollout'
      : persistedPhase === 'database_rollout' ||
          persistedPhase === 'blocked' ||
          persistedPhase === 'awaiting_setup' ||
          persistedPhase === 'verifying' ||
          persistedPhase === 'completed'
        ? persistedPhase
        : 'blocked';
  const phase: ControlReleaseRolloutStatus['phase'] =
    stateConsistent && (blockedTargetCount?.count ?? 0) > 0 ? 'blocked' : persistedDerivedPhase;
  const lastErrorCode = stateConsistent
    ? (operation.last_error_code ?? blockedTargets[0]?.last_error_code ?? null)
    : 'release_rollout_state_inconsistent';
  return {
    operationId: operation.operation_id,
    sourceVersion: operation.source_version,
    targetVersion: operation.target_version ?? operation.release_id,
    phase,
    completedTargets: databaseStep?.progress_current ?? 0,
    totalTargets: databaseStep?.progress_total ?? 0,
    adminMutationMode:
      stateConsistent && phase === 'completed'
        ? 'available'
        : (operation.admin_mutation_mode ?? 'read_only'),
    lastErrorCode,
    updatedAt: operation.updated_at,
    blockedTargetCount: blockedTargetCount?.count ?? 0,
    blockedTargets: blockedTargets.map((target) => ({
      targetId: target.target_id,
      streamId: target.stream_id,
      attemptCount: target.attempt_count,
      lastErrorCode: target.last_error_code,
      updatedAt: target.updated_at,
    })),
  };
}
