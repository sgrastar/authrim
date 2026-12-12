import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { POSTGRES_RUNTIME_PERMISSION_MANIFESTS } from '../../packages/ar-lib-core/src/db/runtime-role-permissions.js';
import { MIGRATION_SCHEMA_FAMILIES } from '../../packages/ar-lib-core/src/services/control-plane/migration-stream-contract.js';
import { inspectPostgresStreams } from './postgres-parity.js';
import { inventorySchemas } from './schema-inventory.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Families that have already reached 100% 1:1 SQLite (D1) <-> PostgreSQL table parity.
 * All 6 canonical schema families are now at 100% 1:1 parity under v0.6.0.
 */
const FULL_PARITY_FAMILIES = new Set([
  'admin',
  'control',
  'core',
  'lookup',
  'plugin_runner',
  'pii',
]);

/**
 * PostgreSQL streams built under the v0.6.0 trigger-free multi-cloud contract.
 */
const TRIGGER_FREE_POSTGRES_STREAMS = new Set([
  'admin-postgresql',
  'control-postgresql',
  'core-postgresql',
  'lookup-postgresql',
  'plugin-runner-postgresql',
  'pii-postgresql',
]);

/**
 * SQLite (D1) streams that have reached 0 triggers under the v0.6.0 contract.
 */
const TRIGGER_FREE_SQLITE_STREAMS = new Set([
  'admin-d1',
  'core-d1',
  'pii-d1',
  'control-d1',
  'lookup-d1',
  'plugin-runner-d1',
]);

void test('every canonical schema family has both SQLite (D1) and PostgreSQL streams', () => {
  const sqliteInventory = inventorySchemas(REPO_ROOT);
  const postgresStreams = inspectPostgresStreams(REPO_ROOT);

  assert.equal(sqliteInventory.inspectedStreams.length, MIGRATION_SCHEMA_FAMILIES.length);
  assert.equal(postgresStreams.length, MIGRATION_SCHEMA_FAMILIES.length);

  for (const family of MIGRATION_SCHEMA_FAMILIES) {
    assert.equal(
      postgresStreams.some((stream) => stream.family === family && stream.tables.length > 0),
      true,
      `Missing non-empty PostgreSQL stream for family: ${family}`
    );
  }
});

void test('trigger-free SQLite streams contain zero triggers', () => {
  const sqliteInventory = inventorySchemas(REPO_ROOT);
  for (const stream of sqliteInventory.inspectedStreams) {
    if (!TRIGGER_FREE_SQLITE_STREAMS.has(stream.id)) continue;
    const triggers = stream.objects
      .filter((object) => object.type === 'trigger')
      .map((object) => object.name);
    assert.deepEqual(
      triggers,
      [],
      `${stream.id} must not define triggers: ${triggers.join(', ')}`
    );
  }
});

void test('trigger-free PostgreSQL streams contain zero triggers and zero PL/pgSQL functions', () => {
  const postgresStreams = inspectPostgresStreams(REPO_ROOT);
  for (const stream of postgresStreams) {
    if (!TRIGGER_FREE_POSTGRES_STREAMS.has(stream.streamId)) continue;
    assert.deepEqual(
      stream.triggers,
      [],
      `${stream.streamId} must not define triggers: ${stream.triggers.join(', ')}`
    );
    assert.deepEqual(
      stream.functions,
      [],
      `${stream.streamId} must not define PL/pgSQL functions: ${stream.functions.join(', ')}`
    );
  }
});

void test('PostgreSQL streams maintain 1:1 table parity (or strict subset for in-flight families) with D1', () => {
  const sqliteInventory = inventorySchemas(REPO_ROOT);
  const postgresStreams = inspectPostgresStreams(REPO_ROOT);

  for (const pgStream of postgresStreams) {
    const sqliteStream = sqliteInventory.inspectedStreams.find(
      (candidate) => candidate.id === `${pgStream.family.replace('_', '-')}-d1`
    );
    assert.ok(sqliteStream, `Matching SQLite stream not found for ${pgStream.streamId}`);
    const sqliteTables = sqliteStream.tables.map((table) => table.name).sort();

    if (FULL_PARITY_FAMILIES.has(pgStream.family)) {
      assert.deepEqual(
        pgStream.tables,
        sqliteTables,
        `1:1 table parity mismatch between ${sqliteStream.id} and ${pgStream.streamId}`
      );
    } else if (TRIGGER_FREE_POSTGRES_STREAMS.has(pgStream.streamId)) {
      const sqliteSet = new Set(sqliteTables);
      const unknownInPg = pgStream.tables.filter((table) => !sqliteSet.has(table));
      assert.deepEqual(
        unknownInPg,
        [],
        `${pgStream.streamId} defines tables absent from ${sqliteStream.id}: ${unknownInPg.join(', ')}`
      );
    }
  }
});

void test('runtime role permission manifests match physical PostgreSQL stream tables and views 1:1', () => {
  const postgresStreams = inspectPostgresStreams(REPO_ROOT);

  for (const [family, manifest] of Object.entries(POSTGRES_RUNTIME_PERMISSION_MANIFESTS)) {
    const pgStream = postgresStreams.find((stream) => stream.family === family);
    assert.ok(pgStream, `PostgreSQL stream missing for permission manifest: ${family}`);

    const declaredTables = [...manifest.tables, ...(manifest.migrationTables ?? [])].sort();
    assert.deepEqual(
      declaredTables,
      pgStream.tables,
      `Runtime permission manifest table drift for ${pgStream.streamId}`
    );
    assert.deepEqual(
      [...manifest.views].sort(),
      pgStream.views,
      `Runtime permission manifest view drift for ${pgStream.streamId}`
    );
  }
});
