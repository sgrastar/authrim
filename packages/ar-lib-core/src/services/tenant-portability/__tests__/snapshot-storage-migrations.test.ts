import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync } from 'node:sqlite';

import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { inventoryBackupSchemas } from '../../../../../../scripts/tenant-backup/schema-inventory';
import { SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY } from '../snapshot-boundary-table';

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));

const EXPECTED_STREAM_TABLES = [
  {
    id: 'admin-d1',
    directory: 'migrations/admin/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.admin,
  },
  {
    id: 'control-d1',
    directory: 'migrations/control/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.control,
  },
  {
    id: 'core-d1',
    directory: 'migrations/core/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.core,
  },
  { id: 'pii-d1', directory: 'migrations/pii/d1', table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.pii },
  {
    id: 'plugin-runner-d1',
    directory: 'migrations/plugin-runner/d1',
    table: SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY.plugin_runner,
  },
] as const;

it('installs consolidated trigger-free snapshot boundary storage in every D1 capture family', () => {
  const inspected = inventoryBackupSchemas(root).inspectedStreams;
  for (const expected of EXPECTED_STREAM_TABLES) {
    const stream = inspected.find((s) => s.id === expected.id);
    expect(stream?.tables.some((t) => t.name === expected.table)).toBe(true);
    expect(stream?.tables.some((t) => t.name === 'tenant_backup_snapshots')).toBe(false);
    expect(stream?.tables.some((t) => t.name === 'tenant_backup_preimages')).toBe(false);
    expect(stream?.tables.some((t) => t.name === 'tenant_backup_restore_targets')).toBe(false);
  }
});

it.each(EXPECTED_STREAM_TABLES)(
  '$id enforces boundary_kind, state, and non-null identity constraints without triggers',
  (entry) => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const sql of readCurrentStreamSql(root + entry.directory)) db.exec(sql);
      expect(() =>
        db.exec(
          `INSERT INTO "${entry.table}" (boundary_id, tenant_id, boundary_kind, state, boundary_clock, metadata_json, fencing_token, created_at, updated_at)
           VALUES (NULL, 'tenant-a', 'backup_snapshot', 'capturing', 100, '{}', 0, 100, 100)`
        )
      ).toThrow();
      expect(() =>
        db.exec(
          `INSERT INTO "${entry.table}" (boundary_id, tenant_id, boundary_kind, state, boundary_clock, metadata_json, fencing_token, created_at, updated_at)
           VALUES ('snap-bad', 'tenant-a', 'backup_snapshot', 'loading', 100, '{}', 0, 100, 100)`
        )
      ).toThrow();
      db.exec(
        `INSERT INTO "${entry.table}" (boundary_id, tenant_id, boundary_kind, state, boundary_clock, metadata_json, fencing_token, created_at, updated_at)
         VALUES ('snap-1', 'tenant-a', 'backup_snapshot', 'capturing', 100, '{}', 0, 100, 100)`
      );
      expect(
        db
          .prepare(`SELECT boundary_id, state FROM "${entry.table}" WHERE boundary_id = 'snap-1'`)
          .get()
      ).toEqual({ boundary_id: 'snap-1', state: 'capturing' });
    } finally {
      db.close();
    }
  }
);
