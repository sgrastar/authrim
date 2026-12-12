import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/plugin-runner/d1'))) {
    db.exec(sql);
  }
  db.exec(
    `INSERT INTO plugin_installations (
       installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
       state, config_version, platform_concurrency_cap, platform_rate_per_minute,
       created_at, updated_at
     ) VALUES (
       'installation-a', 'installation', 'tenant-a', 'plugin-a', 'dynamic_worker', 'plugin-a',
       'enabled', 1, 2, 30, 1, 1
     );`
  );
  return db;
}

function insertRelease(
  db: DatabaseSync,
  suffix: string,
  manifestState: 'staging' | 'active' | 'revoked' | null,
  pluginId = 'plugin-a'
): string {
  const digest = suffix.repeat(64);
  const objectKey = `plugins/${pluginId}/${digest}.json`;
  db.prepare(
    `INSERT INTO plugin_releases (
       plugin_id, version_digest, code_sha256, code_object_key, source_manifest_hash,
       capability_manifest_digest, policy_json, state,
       manifest_state, manifest_updated_at, published_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, '{}', 'published', ?, ?, 1, 1)`
  ).run(
    pluginId,
    digest,
    digest,
    objectKey,
    'd'.repeat(64),
    'e'.repeat(64),
    manifestState,
    manifestState === null ? null : 1
  );
  return digest;
}

describe('Dynamic Worker pinned release and manifest head schema', () => {
  it('enforces one manifest head per plugin and transitions installation pins cleanly', () => {
    const db = database();
    const digestA = insertRelease(db, 'a', 'active');
    const digestB = insertRelease(db, 'b', null);

    db.prepare(
      `UPDATE plugin_installations
          SET pinned_version_digest = ?, pinned_activated_at = 1, updated_at = 1
        WHERE installation_id = 'installation-a'`
    ).run(digestA);

    expect(() =>
      db
        .prepare(
          `UPDATE plugin_releases
              SET manifest_state = 'active', manifest_updated_at = 2
            WHERE plugin_id = 'plugin-a' AND version_digest = ?`
        )
        .run(digestB)
    ).toThrow(/UNIQUE constraint failed: plugin_releases\.plugin_id/u);

    expect(() => insertRelease(db, 'c', 'staging')).toThrow(
      /UNIQUE constraint failed: plugin_releases\.plugin_id/u
    );

    db.exec(
      `UPDATE plugin_releases
          SET manifest_state = NULL, manifest_updated_at = NULL
        WHERE plugin_id = 'plugin-a' AND version_digest = '${digestA}';
       UPDATE plugin_releases
          SET manifest_state = 'active', manifest_updated_at = 2
        WHERE plugin_id = 'plugin-a' AND version_digest = '${digestB}';
       UPDATE plugin_installations
          SET pinned_version_digest = '${digestB}', pinned_activated_at = 2, updated_at = 2
        WHERE installation_id = 'installation-a';`
    );

    expect(
      db
        .prepare(
          `SELECT pinned_version_digest, pinned_activated_at
             FROM plugin_installations
            WHERE installation_id = 'installation-a'`
        )
        .get()
    ).toEqual({ pinned_version_digest: digestB, pinned_activated_at: 2 });
    db.close();
  });

  it('rejects non-existent or wrong-plugin pinned releases via composite foreign key', () => {
    const db = database();
    insertRelease(db, 'a', 'active');

    expect(() =>
      db.exec(
        `UPDATE plugin_installations
            SET pinned_version_digest = '${'b'.repeat(64)}', pinned_activated_at = 1
          WHERE installation_id = 'installation-a';`
      )
    ).toThrow(/FOREIGN KEY constraint failed/u);

    const wrongPluginDigest = insertRelease(db, 'c', 'active', 'plugin-b');
    expect(() =>
      db.exec(
        `UPDATE plugin_installations
            SET pinned_version_digest = '${wrongPluginDigest}', pinned_activated_at = 1
          WHERE installation_id = 'installation-a';`
      )
    ).toThrow(/FOREIGN KEY constraint failed/u);
    db.close();
  });
});
