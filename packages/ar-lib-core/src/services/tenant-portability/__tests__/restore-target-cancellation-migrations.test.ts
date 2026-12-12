import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync } from 'node:sqlite';

import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { inventoryBackupSchemas } from '../../../../../../scripts/tenant-backup/schema-inventory';
import { SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY } from '../snapshot-boundary-table';
import { invalidateSqliteRestoreTarget, SqliteRestoreTarget } from '../sqlite-restore-target';
import type { DatabaseAdapter } from '../../../db/adapter';

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));

const RESTORE_STREAMS = [
  {
    id: 'admin-d1',
    directory: 'migrations/admin/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.admin,
    sharedAcrossTenants: true,
  },
  {
    id: 'control-d1',
    directory: 'migrations/control/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.control,
    sharedAcrossTenants: false,
  },
  {
    id: 'core-d1',
    directory: 'migrations/core/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.core,
    sharedAcrossTenants: false,
  },
  {
    id: 'pii-d1',
    directory: 'migrations/pii/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.pii,
    sharedAcrossTenants: false,
  },
  {
    id: 'plugin-runner-d1',
    directory: 'migrations/plugin-runner/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.plugin_runner,
    sharedAcrossTenants: false,
  },
] as const;

it('installs consolidated restore-target boundary tables in every D1 restore family', () => {
  const inspected = inventoryBackupSchemas(root).inspectedStreams;
  for (const stream of RESTORE_STREAMS) {
    const found = inspected.find((candidate) => candidate.id === stream.id);
    expect(found?.tables.some((table) => table.name === stream.table)).toBe(true);
    expect(found?.tables.some((table) => table.name === 'tenant_backup_restore_targets')).toBe(
      false
    );
  }
});

it.each(RESTORE_STREAMS)(
  '$id enforces CAS fencing and keeps invalid terminal while allowing sealed cancellation',
  async (entry) => {
    const database = new DatabaseSync(':memory:');
    try {
      for (const sql of readCurrentStreamSql(root + entry.directory)) database.exec(sql);
      const adapter: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'> = {
        async query<T>(sql: string, params: unknown[] = []) {
          return database.prepare(sql).all(...(params as never[])) as T[];
        },
        async queryOne<T>(sql: string, params: unknown[] = []) {
          return (database.prepare(sql).get(...(params as never[])) as T | undefined) ?? null;
        },
        async execute(sql: string, params: unknown[] = []) {
          try {
            const res = database.prepare(sql).run(...(params as never[]));
            return { success: true, rowsAffected: Number(res.changes) };
          } catch {
            return { success: false, rowsAffected: 0 };
          }
        },
      };

      const identity = {
        id: 'target-1',
        tenantId: 'tenant-a',
        operationId: 'operation-1',
        resourceId: 'resource-1',
        planDigest: 'a'.repeat(64),
        seedFingerprint: 'b'.repeat(64),
      };

      await SqliteRestoreTarget.open({
        database: adapter,
        identity,
        lease: { owner: 'writer', fencingToken: 1, expiresAt: 100 },
        now: () => 50,
        authorize: async () => {},
        readSeedFingerprint: async () => identity.seedFingerprint,
        mode: 'write',
      });

      // Exclusive lock check: second target for same tenant always fails;
      // on dedicated DBs, second target for another tenant also fails, while shared admin admits it.
      const otherIdentity = { ...identity, id: 'target-2', tenantId: 'tenant-b' };
      const otherAttempt = SqliteRestoreTarget.open({
        database: adapter,
        identity: otherIdentity,
        lease: { owner: 'writer', fencingToken: 1, expiresAt: 100 },
        now: () => 50,
        authorize: async () => {},
        readSeedFingerprint: async () => otherIdentity.seedFingerprint,
        mode: 'write',
      });
      if (entry.sharedAcrossTenants) {
        await expect(otherAttempt).resolves.toBeDefined();
      } else {
        await expect(otherAttempt).rejects.toThrow('backup_restore_target_rejected');
      }

      // Advance target-1 to sealed, then invalidate with higher fencing token
      const sealTarget = await SqliteRestoreTarget.open({
        database: adapter,
        identity,
        lease: { owner: 'sealer', fencingToken: 2, expiresAt: 200 },
        now: () => 120,
        authorize: async () => {},
        mode: 'seal',
      });
      await sealTarget.seal();

      await expect(
        invalidateSqliteRestoreTarget({
          database: adapter,
          identity,
          lease: { owner: 'stale', fencingToken: 1, expiresAt: 300 },
          now: () => 150,
          authorize: async () => {},
        })
      ).rejects.toThrow('backup_restore_target_rejected');

      await expect(
        invalidateSqliteRestoreTarget({
          database: adapter,
          identity,
          lease: { owner: 'cleaner', fencingToken: 3, expiresAt: 300 },
          now: () => 150,
          authorize: async () => {},
        })
      ).resolves.toEqual({ found: true });

      // Invalid is terminal: reopening for write/seal/verify is rejected
      await expect(
        SqliteRestoreTarget.open({
          database: adapter,
          identity,
          lease: { owner: 'reviver', fencingToken: 4, expiresAt: 400 },
          now: () => 250,
          authorize: async () => {},
          mode: 'verify',
        })
      ).rejects.toThrow('backup_restore_target_rejected');
    } finally {
      database.close();
    }
  }
);
