/**
 * Shared parity scenarios for `readReleaseMigrationRolloutStatus`.
 *
 * The same rows and expected statuses are asserted against D1/SQLite
 * (packages/ar-control/src/__tests__/release-rollout-status-parity.test.ts) and against PostgreSQL
 * (packages/ar-runtime-aws/src/control/rollout-status.postgres.test.ts). Expected values are written
 * out literally so both runtimes are held to the same answer, not to each other's output.
 */
import type { ControlReleaseRolloutStatus } from '../control-plane-contracts';

export type ReleaseRolloutStatusScenarioValue = string | number | null;
export type ReleaseRolloutStatusScenarioRow = Record<string, ReleaseRolloutStatusScenarioValue>;

/** Insertion order that satisfies the foreign keys between the five tables. */
export const RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES = [
  'control_environments',
  'control_operations',
  'control_operation_targets',
  'control_release_migration_rollouts',
  'control_release_migration_targets',
] as const;

export type ReleaseRolloutStatusScenarioTable =
  (typeof RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES)[number];

export interface ReleaseRolloutStatusScenario {
  name: string;
  environmentId: string;
  rows: Record<ReleaseRolloutStatusScenarioTable, ReleaseRolloutStatusScenarioRow[]>;
  expected: ControlReleaseRolloutStatus;
}

const ENVIRONMENT_ID = 'env-test';
const OTHER_ENVIRONMENT_ID = 'env-other';
const DIGEST = 'c'.repeat(64);
/** Above 2^32, so a 32-bit or string round trip would show. */
const LARGE_UPDATED_AT = 2_200_000_000_123;
const LARGE_TARGET_UPDATED_AT = 2_200_000_000_456;

type StepStatus = 'queued' | 'running' | 'succeeded' | 'blocked';

interface RolloutShape {
  operationId: string;
  environmentId?: string;
  operationStatus: 'queued' | 'running' | 'succeeded' | 'blocked';
  handoffState: string;
  steps: [StepStatus, StepStatus, StepStatus];
  progress: [number | null, number | null];
  createdAt: number;
  updatedAt: number;
  sourceVersion?: string | null;
  targetVersion?: string;
  adminMutationMode?: 'available' | 'read_only';
  lastErrorCode?: string | null;
}

function rollout(
  shape: RolloutShape
): Omit<ReleaseRolloutStatusScenario['rows'], 'control_release_migration_targets'> {
  const environmentId = shape.environmentId ?? ENVIRONMENT_ID;
  const targetVersion = shape.targetVersion ?? '0.5.0';
  const completed = shape.handoffState === 'completed';
  return {
    control_environments: [
      {
        environment_id: environmentId,
        environment_name: environmentId,
        issuer: `urn:authrim:control:${environmentId}`,
        created_at: 1,
        updated_at: 1,
      },
    ],
    control_operations: [
      {
        operation_id: shape.operationId,
        environment_id: environmentId,
        operation_kind: 'release_migration_rollout',
        idempotency_key: `release-rollout:${shape.operationId}`,
        status: shape.operationStatus,
        requested_by_type: 'setup',
        attempt_count: 1,
        release_id: targetVersion,
        release_stream_id: 'all',
        release_manifest_digest: DIGEST,
        last_error_code: shape.lastErrorCode ?? null,
        created_at: shape.createdAt,
        completed_at: shape.operationStatus === 'succeeded' ? shape.updatedAt : null,
        updated_at: shape.updatedAt,
      },
    ],
    control_operation_targets: (
      [
        ['apply_managed_migrations', 10, shape.steps[0], shape.progress[0], shape.progress[1]],
        ['await_setup', 20, shape.steps[1], null, null],
        ['verify_release', 30, shape.steps[2], null, null],
      ] as const
    ).map(([stepKey, displayOrder, status, current, total]) => ({
      operation_id: shape.operationId,
      target_kind: 'step',
      target_key: stepKey,
      environment_id: environmentId,
      display_order: displayOrder,
      status,
      attempt_count: status === 'queued' ? 0 : 1,
      progress_current: current,
      progress_total: total,
      created_at: shape.createdAt,
      updated_at: shape.updatedAt,
    })),
    control_release_migration_rollouts: [
      {
        operation_id: shape.operationId,
        environment_id: environmentId,
        source_version: shape.sourceVersion === undefined ? '0.4.0' : shape.sourceVersion,
        target_version: targetVersion,
        release_id: targetVersion,
        manifest_digest: DIGEST,
        manifest_object_key: `releases/${targetVersion}/${DIGEST}/manifest.json`,
        database_execution: 'setup_then_control',
        service_activation: 'after_required_databases',
        admin_mutation_mode: shape.adminMutationMode ?? 'read_only',
        handoff_state: shape.handoffState,
        active_environment_key: completed ? `completed:${shape.operationId}` : environmentId,
        completed_at: completed ? shape.updatedAt : null,
        created_at: shape.createdAt,
        updated_at: shape.updatedAt,
      },
    ],
  };
}

function target(
  operationId: string,
  targetId: string,
  state: 'queued' | 'blocked',
  lastErrorCode: string | null,
  updatedAt: number,
  options: { streamId?: 'core-d1' | 'pii-d1' | 'lookup-d1'; attemptCount?: number } = {}
): ReleaseRolloutStatusScenarioRow {
  return {
    operation_id: operationId,
    environment_id: ENVIRONMENT_ID,
    target_id: targetId,
    target_kind: 'tenant_shard',
    shard_id: targetId,
    desired_resource_id: targetId,
    binding_ref: 'DB_TARGET',
    stream_id: options.streamId ?? 'core-d1',
    release_id: '0.5.0',
    manifest_digest: DIGEST,
    state,
    attempt_count: options.attemptCount ?? 2,
    retry_budget_started_at: 1,
    last_error_code: lastErrorCode,
    created_at: 1,
    updated_at: updatedAt,
  };
}

function merge(
  ...parts: Partial<ReleaseRolloutStatusScenario['rows']>[]
): ReleaseRolloutStatusScenario['rows'] {
  const rows: ReleaseRolloutStatusScenario['rows'] = {
    control_environments: [],
    control_operations: [],
    control_operation_targets: [],
    control_release_migration_rollouts: [],
    control_release_migration_targets: [],
  };
  const seenEnvironments = new Set<string>();
  for (const part of parts) {
    for (const table of RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES) {
      for (const row of part[table] ?? []) {
        if (table === 'control_environments') {
          const envId = String(row.environment_id);
          if (seenEnvironments.has(envId)) continue;
          seenEnvironments.add(envId);
        }
        rows[table].push(row);
      }
    }
  }
  return rows;
}

const awaitingSetup = (operationId: string, environmentId = ENVIRONMENT_ID) =>
  rollout({
    operationId,
    environmentId,
    operationStatus: 'running',
    handoffState: 'awaiting_setup',
    steps: ['succeeded', 'running', 'queued'],
    progress: [3, 3],
    createdAt: 100,
    updatedAt: 120,
  });

export const RELEASE_ROLLOUT_STATUS_SCENARIOS: readonly ReleaseRolloutStatusScenario[] = [
  {
    name: 'reports idle when only another environment has a rollout',
    environmentId: ENVIRONMENT_ID,
    rows: merge(awaitingSetup('rollout-other', OTHER_ENVIRONMENT_ID)),
    expected: {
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
    },
  },
  {
    name: 'reports a consistent completed rollout and releases the Admin mutation fence',
    environmentId: ENVIRONMENT_ID,
    rows: merge(
      rollout({
        operationId: 'rollout-completed',
        operationStatus: 'succeeded',
        handoffState: 'completed',
        steps: ['succeeded', 'succeeded', 'succeeded'],
        progress: [4, 4],
        createdAt: 100,
        updatedAt: 140,
      })
    ),
    expected: {
      operationId: 'rollout-completed',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'completed',
      completedTargets: 4,
      totalTargets: 4,
      adminMutationMode: 'available',
      lastErrorCode: null,
      updatedAt: 140,
      blockedTargetCount: 0,
      blockedTargets: [],
    },
  },
  {
    name: 'turns a consistent rollout blocked and lists blocked targets by updated_at, target_id',
    environmentId: ENVIRONMENT_ID,
    rows: merge(awaitingSetup('rollout-blocked'), {
      control_release_migration_targets: [
        target('rollout-blocked', 'target-b', 'blocked', 'migration_failed_b', 50),
        target('rollout-blocked', 'target-a', 'blocked', 'migration_failed_a', 50),
        target('rollout-blocked', 'target-c', 'blocked', 'migration_failed_c', 10, {
          streamId: 'pii-d1',
          attemptCount: 3,
        }),
        // Counted as blocked, but not listed without an error code.
        target('rollout-blocked', 'target-d', 'blocked', null, 5),
        target('rollout-blocked', 'target-e', 'queued', 'not_blocked', 1),
      ],
    }),
    expected: {
      operationId: 'rollout-blocked',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'blocked',
      completedTargets: 3,
      totalTargets: 3,
      adminMutationMode: 'read_only',
      lastErrorCode: 'migration_failed_c',
      updatedAt: 120,
      blockedTargetCount: 4,
      blockedTargets: [
        {
          targetId: 'target-c',
          streamId: 'pii-d1',
          attemptCount: 3,
          lastErrorCode: 'migration_failed_c',
          updatedAt: 10,
        },
        {
          targetId: 'target-a',
          streamId: 'core-d1',
          attemptCount: 2,
          lastErrorCode: 'migration_failed_a',
          updatedAt: 50,
        },
        {
          targetId: 'target-b',
          streamId: 'core-d1',
          attemptCount: 2,
          lastErrorCode: 'migration_failed_b',
          updatedAt: 50,
        },
      ],
    },
  },
  {
    name: 'fails closed for a completed rollout whose progress is incomplete',
    environmentId: ENVIRONMENT_ID,
    rows: merge(
      rollout({
        operationId: 'rollout-inconsistent',
        operationStatus: 'succeeded',
        handoffState: 'completed',
        steps: ['succeeded', 'succeeded', 'succeeded'],
        progress: [2, 3],
        createdAt: 100,
        updatedAt: 150,
      })
    ),
    expected: {
      operationId: 'rollout-inconsistent',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'blocked',
      completedTargets: 2,
      totalTargets: 3,
      adminMutationMode: 'read_only',
      lastErrorCode: 'release_rollout_state_inconsistent',
      updatedAt: 150,
      blockedTargetCount: 0,
      blockedTargets: [],
    },
  },
  {
    name: 'prefers a rollout that is not completed over a newer completed one',
    environmentId: ENVIRONMENT_ID,
    rows: merge(
      rollout({
        operationId: 'rollout-newer-completed',
        operationStatus: 'succeeded',
        handoffState: 'completed',
        steps: ['succeeded', 'succeeded', 'succeeded'],
        progress: [5, 5],
        createdAt: 400,
        updatedAt: 420,
        sourceVersion: '0.5.0',
        targetVersion: '0.6.0',
      }),
      rollout({
        operationId: 'rollout-older-active',
        operationStatus: 'running',
        handoffState: 'database_rollout',
        steps: ['running', 'queued', 'queued'],
        progress: [2, 5],
        createdAt: 300,
        updatedAt: 310,
        sourceVersion: '0.4.0',
        targetVersion: '0.5.0',
      })
    ),
    expected: {
      operationId: 'rollout-older-active',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'database_rollout',
      completedTargets: 2,
      totalTargets: 5,
      adminMutationMode: 'read_only',
      lastErrorCode: null,
      updatedAt: 310,
      blockedTargetCount: 0,
      blockedTargets: [],
    },
  },
  {
    name: 'never returns another environment rollout that would otherwise win the ordering',
    environmentId: ENVIRONMENT_ID,
    rows: merge(
      rollout({
        operationId: 'rollout-own-completed',
        operationStatus: 'succeeded',
        handoffState: 'completed',
        steps: ['succeeded', 'succeeded', 'succeeded'],
        progress: [1, 1],
        createdAt: 100,
        updatedAt: 130,
      }),
      awaitingSetup('rollout-other-active', OTHER_ENVIRONMENT_ID)
    ),
    expected: {
      operationId: 'rollout-own-completed',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'completed',
      completedTargets: 1,
      totalTargets: 1,
      adminMutationMode: 'available',
      lastErrorCode: null,
      updatedAt: 130,
      blockedTargetCount: 0,
      blockedTargets: [],
    },
  },
  {
    name: 'round-trips timestamps above 2^31 as numbers',
    environmentId: ENVIRONMENT_ID,
    rows: merge(
      rollout({
        operationId: 'rollout-large',
        operationStatus: 'blocked',
        handoffState: 'blocked',
        steps: ['blocked', 'queued', 'queued'],
        progress: [1, 2],
        createdAt: LARGE_UPDATED_AT - 1_000,
        updatedAt: LARGE_UPDATED_AT,
        lastErrorCode: 'migration_failed',
      }),
      {
        control_release_migration_targets: [
          target(
            'rollout-large',
            'target-large',
            'blocked',
            'target_failed',
            LARGE_TARGET_UPDATED_AT,
            {
              attemptCount: 1,
            }
          ),
        ],
      }
    ),
    expected: {
      operationId: 'rollout-large',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'blocked',
      completedTargets: 1,
      totalTargets: 2,
      adminMutationMode: 'read_only',
      lastErrorCode: 'migration_failed',
      updatedAt: 2_200_000_000_123,
      blockedTargetCount: 1,
      blockedTargets: [
        {
          targetId: 'target-large',
          streamId: 'core-d1',
          attemptCount: 1,
          lastErrorCode: 'target_failed',
          updatedAt: 2_200_000_000_456,
        },
      ],
    },
  },
];
