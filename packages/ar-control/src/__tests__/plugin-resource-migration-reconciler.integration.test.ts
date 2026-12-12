import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CloudflareD1QueryResult } from '@authrim/ar-lib-core/control-plane';
import type { R2Bucket } from '@cloudflare/workers-types';
import type { MigrationD1Executor } from '../migration-engine';
import { PluginResourceMigrationReconciler } from '../plugin-resource-migration-reconciler';
import { controlDatabase, d1Over } from './support/sqlite-d1';

const STREAM_ID = 'plugin/plugin-a/state';
const RELEASE_ID = '0.4.0';
const FINGERPRINT = 'a'.repeat(64);

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function artifact(sqlOverride?: string) {
  const sql = 'CREATE TABLE plugin_state (id TEXT PRIMARY KEY);';
  const manifest = `${JSON.stringify({
    formatVersion: 2,
    productVersion: RELEASE_ID,
    streams: [
      {
        id: STREAM_ID,
        schemaFamily: 'plugin_runner',
        dialect: 'sqlite',
        targetKind: 'cloudflare-d1',
        logicalRoles: ['plugin_runner'],
        files: [{ path: '001_state.sql', checksum: digest(sql) }],
      },
    ],
  })}\n`;
  const manifestDigest = digest(manifest);
  const root = `releases/${RELEASE_ID}/${manifestDigest}`;
  const objects = new Map<string, string>([
    [`${root}/manifest.json`, manifest],
    [`${root}/streams/${STREAM_ID}/001_state.sql`, sqlOverride ?? sql],
  ]);
  const bucket = {
    async get(key: string) {
      const value = objects.get(key);
      if (value === undefined) return null;
      const bytes = new TextEncoder().encode(value);
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>(),
        arrayBuffer: async () => bytes.slice().buffer,
      };
    },
  } as unknown as R2Bucket;
  return { bucket, manifestDigest, manifestObjectKey: `${root}/manifest.json` };
}

function api(manifestDigest: string): MigrationD1Executor {
  const history: Array<{ filename: string; checksum: string; applied_at: number }> = [];
  const success = (results: unknown[] = []): CloudflareD1QueryResult[] => [
    { success: true, results },
  ];
  return {
    async queryD1(_databaseId, sql) {
      if (sql.includes("name IN ('authrim_migrations', 'tenant_database_migration_state')")) {
        return success([
          { name: 'authrim_migrations' },
          { name: 'tenant_database_migration_state' },
        ]);
      }
      if (sql.startsWith('SELECT filename')) return success(history);
      if (sql.startsWith('SELECT stream_id')) {
        return success([
          {
            stream_id: STREAM_ID,
            release_id: RELEASE_ID,
            manifest_digest: manifestDigest,
            applied_file_count: 1,
            state: 'ready',
            last_filename: '001_state.sql',
          },
        ]);
      }
      throw new Error('unexpected_query');
    },
    async queryD1Batch(_databaseId, batch) {
      const record = batch.find((query) => query.sql.includes('INSERT INTO authrim_migrations'));
      if (record) {
        history.push({
          filename: String(record.params?.[0]),
          checksum: String(record.params?.[1]),
          applied_at: Number(record.params?.[2]),
        });
      }
      return batch.map(() => ({ success: true, results: [] }));
    },
  } satisfies MigrationD1Executor;
}

describe('PluginResourceMigrationReconciler', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
  });

  afterEach(() => database.close());

  function seed(manifestDigest: string, manifestObjectKey: string) {
    const operationId = 'op-plugin-resource-a';
    const resourceId = 'plugin-resource-v1-a';
    const prefix = `plugin_resource_${FINGERPRINT.slice(0, 20)}`;
    database.exec(`
      INSERT INTO control_environments (
        environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
      ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, attempt_count, created_at, completed_at, updated_at
      ) VALUES (
        'release-op', 'test', 'register_migration_release', 'release', 'succeeded',
        'setup', 1, 1, 1, 1
      );
    `);
    database
      .prepare(
        `INSERT INTO control_migration_release_catalog (
           environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
           state, registered_by_operation_id, registered_at, activated_at
         ) VALUES ('test', ?, ?, ?, ?, 'active', 'release-op', 1, 1)`
      )
      .run(STREAM_ID, RELEASE_ID, manifestDigest, manifestObjectKey);
    database
      .prepare(
        `INSERT INTO control_operations (
           operation_id, environment_id, operation_kind, idempotency_key, status,
           requested_by_type, attempt_count, release_id, release_stream_id,
           release_manifest_digest, release_pinned_at, release_pins_json,
           created_at, started_at, updated_at
         ) VALUES (
           ?, 'test', 'provision_plugin_resources', ?, 'running', 'admin', 1,
           ?, ?, ?, 2, ?, 2, 2, 2
         )`
      )
      .run(
        operationId,
        operationId,
        RELEASE_ID,
        STREAM_ID,
        manifestDigest,
        JSON.stringify([
          {
            streamId: STREAM_ID,
            releaseId: RELEASE_ID,
            manifestDigest,
            pinnedAt: 2,
          },
        ])
      );
    for (const [suffix, order, status] of [
      ['provider', 0, 'succeeded'],
      ['migration', 10, 'queued'],
      ['binding', 20, 'queued'],
    ] as const) {
      database
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, display_order,
             status, attempt_count, created_at, updated_at
           ) VALUES (?, 'step', ?, 'test', ?, ?, 0, 2, 2)`
        )
        .run(operationId, `${prefix}_${suffix}`, order, status);
    }
    database
      .prepare(
        `INSERT INTO control_resources (
           resource_id, environment_id, resource_class, resource_kind, resource_scope,
           logical_id, tenant_id, plugin_installation_id, binding_name, deterministic_name,
           ownership_fingerprint, lifecycle_mode, lifecycle_generation, desired_state,
           provisioning_state, origin_operation_id, desired_spec_json, plugin_metadata_json,
           provider_create_state, provider_resource_id, provider_name,
           provider_identity_checkpointed_at,
           migration_stream_id, migration_release_id, migration_manifest_digest,
           migration_operation_id, migration_state, created_at, updated_at
         ) VALUES (
           ?, 'test', 'plugin', 'd1', 'tenant', 'state', 'tenant-a', 'installation-a',
           'PLUGIN_STATE', 'db-name', ?, 'managed', 1, 'present', 'ready', ?, ?, '{}',
           'identified', 'db-a', 'db-name', 2,
           ?, ?, ?, ?, 'requested', 2, 2
         )`
      )
      .run(
        resourceId,
        FINGERPRINT,
        operationId,
        JSON.stringify({
          ownershipFingerprint: FINGERPRINT,
          ownership: 'authrim_managed',
          deleteProviderResource: true,
        }),
        STREAM_ID,
        RELEASE_ID,
        manifestDigest,
        operationId
      );
    return { operationId, resourceId, prefix };
  }

  it('applies the pinned checksum release and leaves binding activation pending', async () => {
    const release = artifact();
    const seeded = seed(release.manifestDigest, release.manifestObjectKey);
    const reconciler = new PluginResourceMigrationReconciler(
      d1Over(database),
      release.bucket,
      api(release.manifestDigest),
      () => 100
    );

    await expect(reconciler.reconcile()).resolves.toBe(1);

    expect(
      database
        .prepare(
          `SELECT migration_state AS state,
                  provider_resource_id AS provider_database_id,
                  migration_expected_file_count AS expected_file_count,
                  migration_applied_file_count AS applied_file_count,
                  migration_last_filename AS last_filename
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({
      state: 'ready',
      provider_database_id: 'db-a',
      expected_file_count: 1,
      applied_file_count: 1,
      last_filename: '001_state.sql',
    });
    expect(
      database
        .prepare(
          `SELECT provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({
      status: 'ready',
    });
    expect(
      database
        .prepare(
          `SELECT status FROM control_operation_targets
            WHERE target_kind = 'step' AND target_key = ?`
        )
        .get(`${seeded.prefix}_binding`)
    ).toEqual({ status: 'queued' });
  });

  it('blocks a replaced SQL object before activation and records only a stable error code', async () => {
    const release = artifact('SELECT 1;');
    seed(release.manifestDigest, release.manifestObjectKey);
    const reconciler = new PluginResourceMigrationReconciler(
      d1Over(database),
      release.bucket,
      api(release.manifestDigest),
      () => 100
    );

    await reconciler.reconcile();

    expect(
      database
        .prepare(
          `SELECT migration_state AS state, migration_last_error_code AS last_error_code
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({ state: 'blocked', last_error_code: 'migration_release_sql_checksum_mismatch' });
    expect(
      database
        .prepare(
          `SELECT status, last_error_redacted
             FROM control_operations
            WHERE operation_id = ?`
        )
        .get('op-plugin-resource-a')
    ).toEqual({
      status: 'blocked',
      last_error_redacted: 'migration_release_sql_checksum_mismatch',
    });
    expect(
      database
        .prepare(
          `SELECT provisioning_state AS status
             FROM control_resources
            WHERE resource_class = 'plugin'`
        )
        .get()
    ).toEqual({
      status: 'ready',
    });
  });
});
