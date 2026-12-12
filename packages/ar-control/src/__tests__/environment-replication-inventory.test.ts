import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import type { ControlEnv } from '../types';
import { readControlEnvironmentReplicationInventory } from '../environment-replication-inventory';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const HASH = 'a'.repeat(64);

it('reads only authenticated environment placements and rejects partial inventory at the bound', async () => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  try {
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      db.exec(sql);
    }
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
      ) VALUES
        ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1),
        ('other', 'other', 'urn:authrim:control:other', 'active', 1, 1);
      INSERT INTO control_tenant_shard_assignments (
        environment_id, record_kind, tenant_id, data_role, residency_partition,
        shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
        created_at, updated_at
      ) VALUES
        ('test', 'placement_policy', 'tenant-a', '__policy__', 'default', '__policy__',
         1, 'active', 'shared_pool', 'default', 1, 1),
        ('other', 'placement_policy', 'foreign', '__policy__', 'default', '__policy__',
         1, 'active', 'shared_pool', 'default', 1, 1);
    `);
    const adapter = {
      prepare(sql: string) {
        return {
          bind(...params: SQLInputValue[]) {
            return {
              async all() {
                return { results: db.prepare(sql).all(...params) };
              },
              async first() {
                return db.prepare(sql).get(...params) ?? null;
              },
            };
          },
        };
      },
    } as unknown as ControlEnv['CONTROL_DB'];
    expect(await readControlEnvironmentReplicationInventory(adapter, 'test')).toEqual({
      environmentId: 'test',
      complete: true,
      pendingOperations: false,
      tenants: [{ tenantId: 'tenant-a', policyState: 'active', policyGeneration: 1 }],
    });
    db.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, created_at, updated_at
      ) VALUES ('dr-a', 'test', 'tenant_disaster_recovery', 'dr-a', 'running', 'admin', 1, 1);
      INSERT INTO control_disaster_recovery_operations (
        operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
        restore_reference, pinned_release_id, pinned_core_manifest_digest,
        pinned_pii_manifest_digest, previous_route_generation, recovery_route_generation,
        state, created_at, updated_at
      ) VALUES (
        'dr-a', 'test', 'tenant-a', 'tenant_exclusive', 'operator_disaster_recovery',
        '', '0.6.0', '${HASH}', '${HASH}', 1, 2, 'fencing', 1, 1
      );
    `);
    expect(
      (await readControlEnvironmentReplicationInventory(adapter, 'test')).pendingOperations
    ).toBe(true);
    for (let i = 0; i < 128; i++)
      db.prepare(
        `INSERT INTO control_tenant_shard_assignments (
           environment_id, record_kind, tenant_id, data_role, residency_partition,
           shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
           created_at, updated_at
         ) VALUES (?, 'placement_policy', ?, '__policy__', 'default', '__policy__',
                   1, ?, 'shared_pool', 'default', 1, 1)`
      ).run('test', `extra-${i}`, 'active');
    await expect(readControlEnvironmentReplicationInventory(adapter, 'test')).rejects.toThrow(
      'inventory_limit'
    );
  } finally {
    db.close();
  }
});
