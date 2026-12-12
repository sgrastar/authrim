/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- node:sqlite has no types in this package */
import { resolve } from 'node:path';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { updateTenantDatabaseLifecycleState } from '../tenant-deletion-jobs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function setup() {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1'))) {
    db.exec(sql);
  }
  db.prepare(
    `INSERT INTO tenant_database_registry (
       tenant_id, role, generation, shard_group, shard_index,
       provider, database_id, database_name, binding_ref, schema_version, status, shard_count,
       shard_key_strategy, runtime_generation, is_active_pointer, pointer_status,
       created_at, updated_at
     ) VALUES (
       't', 'tenant_core', 1, 'default', 0, 'd1', 'd', 'n', 'B', 2,
       'active', 1, 'none', 4, 1, 'active',
       '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
     )`
  ).run();
  const calls: string[] = [];
  const adapter = {
    async execute(sql: string, params: unknown[] = []) {
      calls.push(sql);
      const result = db.prepare(sql).run(...(params as never[]));
      return { rowsAffected: Number(result.changes) };
    },
  };
  const state = () => {
    const row = db
      .prepare(
        'SELECT status, pointer_status, runtime_generation FROM tenant_database_registry WHERE tenant_id = ?'
      )
      .get('t') as { status: string; pointer_status: string; runtime_generation: number };
    return {
      pointer: { status: row.pointer_status, runtime_generation: row.runtime_generation },
      registry: { status: row.status },
    };
  };
  return { adapter, calls, state, db };
}

describe('updateTenantDatabaseLifecycleState', () => {
  it('disables the pointers before touching the registry rows', async () => {
    const { adapter, calls } = setup();
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleting');
    expect(calls[0]).toContain("pointer_status = 'disabled'");
    expect(calls[1]).toContain('SET status = ?');
  });

  it('is idempotent: repeated calls do not bump the runtime generation again', async () => {
    const { adapter, state } = setup();
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleting');
    expect(state()).toEqual({
      pointer: { status: 'disabled', runtime_generation: 5 },
      registry: { status: 'deleting' },
    });
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleting');
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleted');
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleted');
    expect(state()).toEqual({
      pointer: { status: 'disabled', runtime_generation: 5 },
      registry: { status: 'deleted' },
    });
  });

  it('completes from the intermediate state (pointers disabled, registry still active)', async () => {
    const { adapter, state, db } = setup();
    db.prepare(
      "UPDATE tenant_database_registry SET pointer_status = 'disabled', runtime_generation = 5 WHERE tenant_id = 't'"
    ).run();
    await updateTenantDatabaseLifecycleState(adapter as never, 't', 'job-1', 'deleting');
    expect(state()).toEqual({
      pointer: { status: 'disabled', runtime_generation: 5 },
      registry: { status: 'deleting' },
    });
  });
});
