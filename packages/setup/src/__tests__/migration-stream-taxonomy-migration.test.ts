import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

describe('Control migration stream taxonomy baseline', () => {
  it('accepts canonical IDs and preserves managed-target and active-stream release guards', () => {
    const database = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    database.exec('PRAGMA foreign_keys = ON;');
    const digest = 'a'.repeat(64);
    const pinsJson = JSON.stringify([
      { streamId: 'core-d1', releaseId: '0.4.0', manifestDigest: digest, pinnedAt: 1 },
    ]);
    database.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, created_at, updated_at
      ) VALUES ('env-1', 'test', 'urn:authrim:control:env-1', 1, 1);
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, requested_by_type,
        release_id, release_stream_id, release_manifest_digest, release_pinned_at,
        release_pins_json, created_at, updated_at
      ) VALUES (
        'op-1', 'env-1', 'bootstrap', 'bootstrap-1', 'setup',
        '0.4.0', 'core-d1', '${digest}', 1, '${pinsJson}', 1, 1
      );
      INSERT INTO control_migration_release_catalog (
        environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
        state, registered_by_operation_id, registered_at, activated_at
      ) VALUES (
        'env-1', 'core-d1', '0.4.0', '${digest}',
        'releases/0.4.0/${digest}/manifest.json', 'active', 'op-1', 1, 1
      );
    `);

    expect(
      database
        .prepare(`SELECT release_stream_id FROM control_operations WHERE operation_id = 'op-1'`)
        .get()
    ).toEqual({ release_stream_id: 'core-d1' });
    expect(
      database
        .prepare(
          `SELECT stream_id FROM control_migration_release_catalog WHERE environment_id = 'env-1'`
        )
        .get()
    ).toEqual({ stream_id: 'core-d1' });
    const storedPins = JSON.parse(
      (
        database
          .prepare(`SELECT release_pins_json FROM control_operations WHERE operation_id = 'op-1'`)
          .get() as { release_pins_json: string }
      ).release_pins_json
    ) as Array<{ streamId: string }>;
    expect(storedPins[0]?.streamId).toBe('core-d1');
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const targetTableSql = database
      .prepare(
        `SELECT sql FROM sqlite_schema
          WHERE type = 'table' AND name = 'control_release_migration_targets'`
      )
      .get() as { sql: string };
    expect(targetTableSql.sql).toContain("'core-d1', 'pii-d1', 'lookup-d1'");
    expect(targetTableSql.sql).not.toContain("stream_id IN ('d1-core'");
    expect(() =>
      database.exec(`
        INSERT INTO control_migration_release_catalog (
          environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
          state, registered_by_operation_id, registered_at, activated_at
        ) VALUES (
          'env-1', 'core-d1', '0.5.0', '${'b'.repeat(64)}',
          'releases/0.5.0/${'b'.repeat(64)}/manifest.json', 'active', 'op-1', 2, 2
        )
      `)
    ).toThrow(/UNIQUE constraint failed/u);
    database.close();
  });
});
