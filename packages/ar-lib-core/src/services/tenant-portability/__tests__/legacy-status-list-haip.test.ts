import { readMigrationSource } from '../../../../../../test/helpers/migration-source.mjs';
import { readSqliteRestoreSeedFingerprint } from '../sqlite-restore-seed';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteRestoreTarget } from '../sqlite-restore-target';
import type { SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';
import type { TenantBundleManifest } from '../bundle-manifest';
let db: DatabaseSync;
let now: number;
let denied: boolean;
const identity = {
  id: 'stage',
  tenantId: 'a',
  operationId: 'import',
  resourceId: 'isolated-db',
  planDigest: 'a'.repeat(64),
  seedFingerprint: 'b'.repeat(64),
};
import { SQLITE_COLUMNS_ADDED_LATER, upgradeLegacySqliteRowJson } from '../legacy-sqlite-compat';
const dataset = (id: string, module: 'credentials', kind: 'settings' | 'users') => ({
  id,
  module,
  kind,
  store: 'database' as const,
  schemaVersion: 1,
  disposition: 'include' as const,
});
const listPolicy: SqliteDatasetInspectionPolicy = {
  dataset: dataset('core.status_lists', 'credentials', 'settings'),
  schema: {
    table: 'status_lists',
    columns: ['id', 'tenant_id', 'internal_id', 'used_count', 'haip_signing_required'],
    primaryKey: ['id'],
    uniqueKeys: [],
    tenantColumn: 'tenant_id',
  },
  async inspectRow() {
    return [];
  },
};
const ADDED = SQLITE_COLUMNS_ADDED_LATER[0].columns.map(({ column }) => column);
const credentialPolicy: SqliteDatasetInspectionPolicy = {
  dataset: dataset('core.issued_credentials', 'credentials', 'users'),
  schema: {
    table: 'issued_credentials',
    columns: ['id', 'tenant_id', 'status_list_internal_id', 'credential_type', ...ADDED],
    primaryKey: ['id'],
    uniqueKeys: [],
    tenantColumn: 'tenant_id',
  },
  async inspectRow() {
    return [];
  },
};
const manifest: TenantBundleManifest = {
  formatVersion: 1,
  bundleId: 'a'.repeat(32),
  source: { tenantId: 'a', issuer: 'https://fixture.example', productVersion: '0.4.2' },
  selection: {
    settings: true,
    users: true,
    admin: false,
    artifacts: false,
    logs: { audit: false, other: false, sensitive: false, period: 'all' },
  },
  snapshotId: 's',
  boundaryUnixMs: 1,
  inventoryDigestSha256: 'c'.repeat(64),
  datasets: [listPolicy.dataset, credentialPolicy.dataset],
};
const text = (value: string) => ['text', value];
// Rows exactly as a pre-migration-010 backup wrote them: no added columns.
const oldList = (id: string) =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    internal_id: text('i-' + id),
    used_count: ['integer', '1'],
  });
const oldCredential = (id: string, list: string, type: string) =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    status_list_internal_id: text('i-' + list),
    credential_type: text(type),
  });
const ADMIN = 'https://authrim.com/credentials/admin/v1';
const lists = () =>
  db.prepare('SELECT id, haip_signing_required AS haip FROM status_lists ORDER BY id').all();

function input(fence = 1) {
  return {
    database: {
      async query<T>(sql: string, params: unknown[] = []) {
        return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      },
      async queryOne<T>(sql: string, params: unknown[] = []) {
        return (db.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
      },
      async execute(sql: string, params: unknown[] = []) {
        return {
          success: true,
          rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
        };
      },
      async batch(statements: { sql: string; params?: unknown[] }[]) {
        db.exec('BEGIN');
        try {
          const results = statements.map(({ sql, params = [] }) => ({
            success: true,
            rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
          }));
          db.exec('COMMIT');
          return results;
        } catch (cause) {
          db.exec('ROLLBACK');
          throw cause;
        }
      },
    },
    identity,
    lease: { owner: 'worker-' + fence, fencingToken: fence, expiresAt: 1000 },
    now: () => now,
    async authorize() {
      if (denied) throw new Error('not_authorized');
    },
  };
}
beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  now = 100;
  denied = false;
  db.exec(
    readMigrationSource(
      new URL('../../../../../../migrations/core/d1/', import.meta.url),
      '010_tenant_backup_restore_target.sql'
    )
  );
  db.exec(
    readMigrationSource(
      new URL('../../../../../../migrations/core/d1/', import.meta.url),
      '011_tenant_backup_restore_target_cancellation.sql'
    )
  );
  db.exec(
    `CREATE TABLE status_lists(id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL, internal_id TEXT NOT NULL, used_count INTEGER NOT NULL, haip_signing_required INTEGER NOT NULL);
     CREATE TABLE issued_credentials(id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL, status_list_internal_id TEXT, credential_type TEXT NOT NULL, ${ADDED.map((c) => `${c} TEXT`).join(', ')})`
  );
  identity.seedFingerprint = await readSqliteRestoreSeedFingerprint(
    input().database,
    async () => {}
  );
});
afterEach(() => db.close());

it('restores an old non-HAIP tenant with 0 and a list holding an admin credential with 1', async () => {
  const target = await SqliteRestoreTarget.open(input());
  const upgrade = (datasetId: string, rows: string[]) =>
    rows.map((value) => upgradeLegacySqliteRowJson(datasetId, value));
  const listRows = upgrade('core.status_lists', [oldList('admin'), oldList('plain')]);
  const credentialRows = upgrade('core.issued_credentials', [
    oldCredential('c1', 'admin', ADMIN),
    oldCredential('c2', 'plain', 'https://example.com/other'),
  ]);
  await target.writeRows(listRows.length ? listPolicy : listPolicy, manifest, listRows);
  await target.writeRows(credentialPolicy, manifest, credentialRows);
  // Every list starts out conservative.
  expect(lists()).toEqual([
    { id: 'admin', haip: 1 },
    { id: 'plain', haip: 1 },
  ]);
  await target.remarkStatusListHaip(listPolicy, { legacy: true });
  expect(lists()).toEqual([
    { id: 'admin', haip: 1 },
    { id: 'plain', haip: 0 },
  ]);
  await target.verifyDataset(listPolicy, 2);
  await target.seal();
  // The sealed readback expects what the re-mark produced, compared exactly.
  const verifier = await SqliteRestoreTarget.open({ ...input(2), mode: 'verify' });
  verifier.expectStatusListHaip({ legacy: true });
  await verifier.verifyRows(listPolicy, manifest, listRows);
  await verifier.verifyRows(credentialPolicy, manifest, credentialRows);
});

it('keeps the conservative 1 when issued_credentials was not restored (nothing is lowered)', async () => {
  const target = await SqliteRestoreTarget.open(input());
  const listRows = [upgradeLegacySqliteRowJson('core.status_lists', oldList('plain'))];
  await target.writeRows(listPolicy, manifest, listRows);
  // The sequence only calls the re-mark when issued_credentials is part of the restore.
  await target.verifyRows(listPolicy, manifest, listRows);
  expect(lists()).toEqual([{ id: 'plain', haip: 1 }]);
});

it('does not let readback accept 0 for a list an admin credential references', async () => {
  const target = await SqliteRestoreTarget.open(input());
  const listRows = [upgradeLegacySqliteRowJson('core.status_lists', oldList('admin'))];
  const credentialRows = [
    upgradeLegacySqliteRowJson('core.issued_credentials', oldCredential('c1', 'admin', ADMIN)),
  ];
  await target.writeRows(listPolicy, manifest, listRows);
  await target.writeRows(credentialPolicy, manifest, credentialRows);
  await target.remarkStatusListHaip(listPolicy, { legacy: true });
  await target.seal();
  db.exec("UPDATE status_lists SET haip_signing_required = 0 WHERE id = 'admin'");
  const verifier = await SqliteRestoreTarget.open({ ...input(2), mode: 'verify' });
  verifier.expectStatusListHaip({ legacy: true });
  await expect(verifier.verifyRows(listPolicy, manifest, listRows)).rejects.toThrow();
});

it('only counts credentials of its own tenant', async () => {
  const target = await SqliteRestoreTarget.open(input());
  const listRows = [upgradeLegacySqliteRowJson('core.status_lists', oldList('plain'))];
  const credentialRows = [
    upgradeLegacySqliteRowJson(
      'core.issued_credentials',
      oldCredential('c1', 'plain', 'https://example.com/other')
    ),
  ];
  await target.writeRows(listPolicy, manifest, listRows);
  await target.writeRows(credentialPolicy, manifest, credentialRows);
  // Another tenant's administrator credential on the same internal id: neither a reference
  // that keeps the flag at 1 nor a credential that breaks the usage count.
  db.exec(
    `INSERT INTO issued_credentials(id, tenant_id, status_list_internal_id, credential_type)
     VALUES ('foreign', 'other-tenant', 'i-plain', '${ADMIN}')`
  );
  await target.remarkStatusListHaip(listPolicy, { legacy: true });
  expect(lists()).toEqual([{ id: 'plain', haip: 0 }]);
});
