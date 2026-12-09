import { describe, expect, it, vi } from 'vitest';
import type { ControlReadPort } from '@authrim/ar-lib-core';
import { createLocalControlReadPort } from './local-control-port';

function port(operation: Record<string, unknown> | null): ControlReadPort {
  return {
    queryOne: vi.fn(async (sql: string) =>
      sql.includes('COUNT(*)') ? { count: 0 } : operation
    ) as ControlReadPort['queryOne'],
    query: vi.fn(async () => []),
  };
}

describe('createLocalControlReadPort', () => {
  it.each(['', '-env', 'env test', 'e'.repeat(129), 'env/test'])(
    'rejects the environment id %j',
    (environmentId) => {
      expect(() => createLocalControlReadPort({ database: port(null), environmentId })).toThrow(
        'local_control_environment_id_invalid'
      );
    }
  );

  it('reads the configured environment', async () => {
    const database = port(null);
    const control = createLocalControlReadPort({ database, environmentId: 'env.prod:1' });
    await expect(control.getReleaseMigrationRolloutStatus()).resolves.toMatchObject({
      phase: 'idle',
    });
    expect(database.queryOne).toHaveBeenCalledWith(expect.any(String), ['env.prod:1']);
  });

  it('refuses a status that carries a secret-looking value', async () => {
    const control = createLocalControlReadPort({
      database: port({
        operation_id: 'rollout-1',
        status: 'running',
        release_id: '0.5.0',
        last_error_code: null,
        updated_at: 1,
        source_version: 'Bearer abc',
        target_version: '0.5.0',
        handoff_state: 'awaiting_setup',
        admin_mutation_mode: 'read_only',
      }),
      environmentId: 'env-test',
    });
    await expect(control.getReleaseMigrationRolloutStatus()).rejects.toThrow(
      'control_plane_sensitive_value_forbidden'
    );
  });
});
