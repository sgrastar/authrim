import { describe, expect, it } from 'vitest';
import {
  readReleaseMigrationRolloutStatus,
  type ControlReadPort,
} from '../release-rollout-status-read';

interface FakeRows {
  operation?: Record<string, unknown> | null;
  steps?: Record<string, unknown>[];
  targets?: Record<string, unknown>[];
  count?: unknown;
}

interface RecordedCall {
  method: 'query' | 'queryOne';
  sql: string;
  params: unknown[];
}

function fakePort(rows: FakeRows): { port: ControlReadPort; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const port: ControlReadPort = {
    async queryOne<T>(sql: string, params: unknown[]) {
      calls.push({ method: 'queryOne', sql, params });
      if (sql.includes('COUNT(*)')) return { count: rows.count ?? 0 } as T;
      if (sql.includes('FROM control_operations operation')) return (rows.operation ?? null) as T;
      throw new Error('unexpected_queryOne');
    },
    async query<T>(sql: string, params: unknown[]) {
      calls.push({ method: 'query', sql, params });
      if (sql.includes('FROM control_operation_steps')) return (rows.steps ?? []) as T[];
      if (sql.includes('FROM control_release_migration_targets'))
        return (rows.targets ?? []) as T[];
      throw new Error('unexpected_query');
    },
  };
  return { port, calls };
}

function operation(
  handoffState: string,
  status: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    operation_id: 'rollout-1',
    status,
    release_id: '0.5.0',
    last_error_code: null,
    updated_at: 120,
    source_version: '0.4.0',
    target_version: '0.5.0',
    handoff_state: handoffState,
    admin_mutation_mode: 'read_only',
    ...overrides,
  };
}

function steps(
  statuses: [string, string, string],
  progress: [unknown, unknown]
): Record<string, unknown>[] {
  return [
    {
      step_key: 'apply_managed_migrations',
      status: statuses[0],
      progress_current: progress[0],
      progress_total: progress[1],
    },
    { step_key: 'await_setup', status: statuses[1], progress_current: null, progress_total: null },
    {
      step_key: 'verify_release',
      status: statuses[2],
      progress_current: null,
      progress_total: null,
    },
  ];
}

function expectParameterisedCalls(calls: RecordedCall[], count: number): void {
  expect(calls).toHaveLength(count);
  expect(calls[0]).toMatchObject({ method: 'queryOne', params: ['env-test'] });
  for (const call of calls.slice(1)) expect(call.params).toEqual(['rollout-1']);
  for (const call of calls) {
    expect(call.sql).not.toContain('env-test');
    expect(call.sql).not.toContain('rollout-1');
    expect(call.sql).toContain('?');
  }
}

const blockedRows: FakeRows = {
  operation: operation('awaiting_setup', 'running'),
  steps: steps(['succeeded', 'running', 'queued'], [3, 3]),
  targets: [
    {
      target_id: 'target-c',
      stream_id: 'pii-d1',
      attempt_count: 3,
      last_error_code: 'migration_failed_c',
      updated_at: 10,
    },
    {
      target_id: 'target-a',
      stream_id: 'core-d1',
      attempt_count: 2,
      last_error_code: 'migration_failed_a',
      updated_at: 50,
    },
  ],
  count: 2,
};

const blockedStatus = {
  operationId: 'rollout-1',
  sourceVersion: '0.4.0',
  targetVersion: '0.5.0',
  phase: 'blocked',
  completedTargets: 3,
  totalTargets: 3,
  adminMutationMode: 'read_only',
  lastErrorCode: 'migration_failed_c',
  updatedAt: 120,
  blockedTargetCount: 2,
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
  ],
};

describe('readReleaseMigrationRolloutStatus', () => {
  it('reports idle with a single read when the environment has no rollout', async () => {
    const { port, calls } = fakePort({ operation: null });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual({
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
    });
    expectParameterisedCalls(calls, 1);
  });

  it('reports a consistent completed rollout as available', async () => {
    const { port, calls } = fakePort({
      operation: operation('completed', 'succeeded', { updated_at: 140 }),
      steps: steps(['succeeded', 'succeeded', 'succeeded'], [4, 4]),
      count: 0,
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual({
      operationId: 'rollout-1',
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
    });
    expectParameterisedCalls(calls, 4);
  });

  it('turns a consistent rollout blocked when targets are blocked', async () => {
    const { port, calls } = fakePort(blockedRows);
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual(
      blockedStatus
    );
    expectParameterisedCalls(calls, 4);
  });

  it('fails closed for an inconsistent state', async () => {
    const { port, calls } = fakePort({
      operation: operation('completed', 'succeeded'),
      steps: steps(['succeeded', 'succeeded', 'succeeded'], [2, 3]),
      count: 0,
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual({
      operationId: 'rollout-1',
      sourceVersion: '0.4.0',
      targetVersion: '0.5.0',
      phase: 'blocked',
      completedTargets: 2,
      totalTargets: 3,
      adminMutationMode: 'read_only',
      lastErrorCode: 'release_rollout_state_inconsistent',
      updatedAt: 120,
      blockedTargetCount: 0,
      blockedTargets: [],
    });
    expectParameterisedCalls(calls, 4);
  });

  it('falls back to read_only for an inconsistent rollout without a handoff row', async () => {
    const { port } = fakePort({
      operation: operation('', 'running', {
        handoff_state: null,
        admin_mutation_mode: null,
        source_version: null,
        target_version: null,
      }),
      steps: steps(['queued', 'queued', 'queued'], [null, null]),
      count: 0,
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toMatchObject({
      phase: 'blocked',
      targetVersion: '0.5.0',
      adminMutationMode: 'read_only',
      lastErrorCode: 'release_rollout_state_inconsistent',
    });
  });

  it('reads integer strings from the port exactly like numbers', async () => {
    const { port, calls } = fakePort({
      operation: operation('awaiting_setup', 'running', { updated_at: '120' }),
      steps: steps(['succeeded', 'running', 'queued'], ['3', '3']),
      targets: [
        {
          target_id: 'target-c',
          stream_id: 'pii-d1',
          attempt_count: '3',
          last_error_code: 'migration_failed_c',
          updated_at: '10',
        },
        {
          target_id: 'target-a',
          stream_id: 'core-d1',
          attempt_count: '2',
          last_error_code: 'migration_failed_a',
          updated_at: '50',
        },
      ],
      count: '2',
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual(
      blockedStatus
    );
    expectParameterisedCalls(calls, 4);
  });

  it('keeps nullable progress null and reads a requested rollout as database_rollout', async () => {
    const { port } = fakePort({
      operation: operation('requested', 'queued', { updated_at: '2200000000123' }),
      steps: steps(['queued', 'queued', 'queued'], [null, null]),
      count: '0',
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toMatchObject({
      phase: 'database_rollout',
      completedTargets: 0,
      totalTargets: 0,
      updatedAt: 2_200_000_000_123,
      blockedTargetCount: 0,
    });
  });

  it('passes non-integer numbers through unchanged, as D1 did', async () => {
    const { port } = fakePort({
      operation: operation('database_rollout', 'running'),
      steps: steps(['running', 'queued', 'queued'], [1.5, 4]),
      count: 0,
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toMatchObject({
      phase: 'blocked',
      completedTargets: 1.5,
      totalTargets: 4,
      lastErrorCode: 'release_rollout_state_inconsistent',
    });
  });

  it('reports a non-numeric progress value as inconsistent instead of throwing, as D1 did', async () => {
    // D1 tables are not STRICT, so an INTEGER column can hold text.
    const { port } = fakePort({
      operation: operation('database_rollout', 'running'),
      steps: steps(['running', 'queued', 'queued'], ['bad', null]),
      count: 0,
    });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toMatchObject({
      phase: 'blocked',
      completedTargets: 'bad',
      totalTargets: 0,
      adminMutationMode: 'read_only',
      lastErrorCode: 'release_rollout_state_inconsistent',
    });
  });

  it('treats a BIGINT string beyond the safe range like the same number from D1', async () => {
    const asStrings = fakePort({
      operation: operation('database_rollout', 'running'),
      steps: steps(['running', 'queued', 'queued'], ['9007199254740992', '9007199254740992']),
      count: '0',
    });
    const asNumbers = fakePort({
      operation: operation('database_rollout', 'running'),
      steps: steps(['running', 'queued', 'queued'], [9007199254740992, 9007199254740992]),
      count: 0,
    });
    const expected = {
      phase: 'blocked',
      completedTargets: 9007199254740992,
      totalTargets: 9007199254740992,
      lastErrorCode: 'release_rollout_state_inconsistent',
    };
    await expect(
      readReleaseMigrationRolloutStatus(asStrings.port, 'env-test')
    ).resolves.toMatchObject(expected);
    await expect(
      readReleaseMigrationRolloutStatus(asNumbers.port, 'env-test')
    ).resolves.toMatchObject(expected);
  });

  it.each([
    ['a decimal string', '1.5'],
    ['a padded string', ' 3'],
    ['an empty string', ''],
    ['a boolean', true],
  ] as [string, unknown][])(
    'passes %s through untouched in a column no check depends on',
    async (_label, value) => {
      const { port } = fakePort({
        ...blockedRows,
        targets: [{ ...blockedRows.targets?.[0], attempt_count: value }],
      } as FakeRows);
      const status = await readReleaseMigrationRolloutStatus(port, 'env-test');
      expect(status.blockedTargets[0]?.attemptCount).toBe(value);
    }
  );

  it('converts a bigint from the driver to a number', async () => {
    const { port } = fakePort({ ...blockedRows, count: 2n });
    await expect(readReleaseMigrationRolloutStatus(port, 'env-test')).resolves.toEqual(
      blockedStatus
    );
  });
});
