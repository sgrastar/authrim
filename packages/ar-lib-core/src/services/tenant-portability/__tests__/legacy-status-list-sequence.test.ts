import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import {
  persistSqliteRestoreSequence,
  runSqliteRestoreSequenceStep,
} from '../restore-sqlite-sequence';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { TenantBackupOperationStore } from '../operation-store';
import { TenantBackupExecutionInventory } from '../execution-inventory';
import type { TenantBackupStepContext } from '../operation-executor';
import { persistInitializedSqliteRestoreTarget } from '../sqlite-restore-plan';
import { type SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';
import type { TenantBundleManifest } from '../bundle-manifest';
import { SQLITE_COLUMNS_ADDED_LATER } from '../legacy-sqlite-compat';
const ADDED = SQLITE_COLUMNS_ADDED_LATER[0].columns.map(({ column }) => column);
let admin: DatabaseSync, target: DatabaseSync, now: number;
function adapter(db: DatabaseSync) {
  return {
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
  };
}
let store: TenantBackupOperationStore,
  context: TenantBackupStepContext,
  inventory: TenantBackupExecutionInventory;
const resource = () => ({
  targetId: 'target',
  resourceId: 'physical',
  provisioningId: 'provision-op',
  database: adapter(target),
});
const policy: SqliteDatasetInspectionPolicy = {
  dataset: {
    id: 'core.tenants',
    module: 'tenant-runtime',
    kind: 'settings',
    store: 'database',
    schemaVersion: 1,
    disposition: 'include',
  },
  schema: {
    table: 'tenants',
    columns: ['id', 'value'],
    primaryKey: ['id'],
    uniqueKeys: [],
    tenantColumn: 'id',
  },
  async inspectRow() {
    return [];
  },
};
const manifest: TenantBundleManifest = {
  formatVersion: 1,
  bundleId: 'a'.repeat(32),
  source: { tenantId: 'a', issuer: 'https://example.test', productVersion: '0.4.2' },
  selection: {
    settings: true,
    users: false,
    admin: false,
    artifacts: false,
    logs: { audit: false, other: false, sensitive: false, period: 'all' },
  },
  snapshotId: 's',
  boundaryUnixMs: 1,
  inventoryDigestSha256: 'b'.repeat(64),
  datasets: [policy.dataset],
};
const CORE_SNAPSHOT_BOUNDARIES_DDL = `
CREATE TABLE core_snapshot_boundaries (
  boundary_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  boundary_kind TEXT NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock INTEGER NOT NULL,
  operation_id TEXT,
  resource_id TEXT,
  tenant_key TEXT,
  exclusive_lock_key TEXT CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_core_snapshot_boundaries_exclusive_restore
  ON core_snapshot_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_core_snapshot_boundaries_active_placement
  ON core_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_core_snapshot_boundaries_tenant
  ON core_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);
`;

beforeEach(async () => {
  admin = new DatabaseSync(':memory:');
  target = new DatabaseSync(':memory:');
  now = 101;
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    admin.exec(sql);
  target.exec(CORE_SNAPSHOT_BOUNDARIES_DDL);
  target.exec(
    `CREATE TABLE tenants(id TEXT PRIMARY KEY NOT NULL,value TEXT);
     CREATE TABLE status_lists(id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, internal_id TEXT NOT NULL, used_count INTEGER NOT NULL, haip_signing_required INTEGER NOT NULL);
     CREATE TABLE issued_credentials(id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, status_list_internal_id TEXT, credential_type TEXT NOT NULL, ${ADDED.map((c) => `${c} TEXT`).join(', ')})`
  );
  store = new TenantBackupOperationStore(adapter(admin));
  await store.create({
    id: 'import',
    tenantId: 'a',
    kind: 'import',
    idempotencyKey: 'request',
    requestDigest: 'a'.repeat(64),
    actorId: 'admin',
    now: 100,
  });
  await claim('worker');
  await inventory.create();
});
afterEach(() => {
  admin.close();
  target.close();
});
async function claim(owner: string) {
  const operation = await store.claim('a', 'import', owner, now);
  if (!operation) throw new Error('claim_missing');
  const lease = {
    tenantId: 'a',
    operationId: 'import',
    owner,
    fencingToken: operation.fencing_token,
  };
  context = { operation, lease, signal: new AbortController().signal };
  inventory = new TenantBackupExecutionInventory(adapter(admin), lease, () => now);
}
async function persist() {
  await persistInitializedSqliteRestoreTarget({
    context,
    inventory,
    ordinal: 0,
    resource: resource(),
    async assertProvisioningOwnership() {},
  });
}
async function seal() {
  const head = await inventory.head();
  await inventory.seal(head.item_count, head.chain_digest);
  // These target-unit tests start after input validation. The runtime suite builds the real proof.
  admin
    .prepare("UPDATE tenant_backup_operations SET validation_summary_json=? WHERE id='import'")
    .run(
      JSON.stringify({
        sessions: {
          'validated-input': {
            fencing_token: context.lease.fencingToken,
            state: 'sealed',
            created_at: now,
          },
        },
        finalized: {
          session_id: 'validated-input',
          input_inventory_digest: head.chain_digest,
          examined_references: 0,
          unresolved_provenance: 0,
        },
      })
    );
}

const ADMIN = 'https://authrim.com/credentials/admin/v1';
const text = (value: string) => ['text', value];
const listPolicy: SqliteDatasetInspectionPolicy = {
  dataset: { ...policy.dataset, id: 'core.status_lists', module: 'credentials' },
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
const credentialPolicy: SqliteDatasetInspectionPolicy = {
  dataset: {
    ...policy.dataset,
    id: 'core.issued_credentials',
    module: 'credentials',
    kind: 'users',
  },
  restoreAfter: ['core.status_lists'],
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
// Rows as a backup from before migration 010 wrote them: no added columns.
const oldList = (id: string, used: number) =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    internal_id: text(`i-${id}`),
    used_count: ['integer', String(used)],
  });
const oldCredential = (id: string, list: string, type: string) =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    status_list_internal_id: text(`i-${list}`),
    credential_type: text(type),
  });

async function runSequence(lists: string[], credentials: string[]) {
  const sourceManifest = {
    ...manifest,
    selection: { ...manifest.selection, users: true },
    datasets: [listPolicy.dataset, credentialPolicy.dataset],
  };
  await persist();
  await persistSqliteRestoreSequence(
    inventory,
    1,
    [
      { policy: listPolicy, rows: lists },
      { policy: credentialPolicy, rows: credentials },
    ].map(({ policy: candidate, rows }) => ({
      targetId: 'target',
      ordinal: 0,
      policy: candidate,
      manifest: sourceManifest,
      recordCount: rows.length,
      byteCount: rows.reduce((sum, value) => sum + value.length, 0),
    }))
  );
  await seal();
  const sourceFor = (datasetId: string) =>
    datasetId === 'core.status_lists' ? lists : credentials;
  const stepInput = {
    inventory,
    sequenceOrdinal: 1,
    now: () => now,
    async resolve() {
      return resource();
    },
    async assertValidatedUnpublishedPlan() {},
    async loadValidatedDataset(job: { datasetId: string }) {
      const rows = sourceFor(job.datasetId);
      return {
        policy: job.datasetId === 'core.status_lists' ? listPolicy : credentialPolicy,
        manifest: sourceManifest,
        async readNextValidatedRow({ sourceCursor }: { sourceCursor: string | null }) {
          const index = sourceCursor === null ? 0 : Number(sourceCursor);
          return index < rows.length
            ? { rowJson: rows[index], nextCursor: String(index + 1) }
            : null;
        },
      };
    },
  };
  let phase = 'start_sqlite_restore_sequence';
  let cursor: string | null = JSON.stringify({
    version: 1,
    sequenceOrdinal: 1,
    jobIndex: 0,
    datasetCursor: null,
    completedRows: [],
    emptyPrepared: true,
  });
  const phases: string[] = [];
  for (let step = 0; step < 60 && phase !== 'restore_other_stores'; step++) {
    const result = await runSqliteRestoreSequenceStep(
      { ...context, operation: { ...context.operation, phase, cursor_json: cursor } },
      stepInput
    );
    phase = result.phase;
    cursor = result.cursor;
    phases.push(phase);
  }
  expect(phase).toBe('restore_other_stores');
  return phases;
}
const flags = () =>
  Object.fromEntries(
    (
      target.prepare('SELECT id, haip_signing_required AS haip FROM status_lists').all() as {
        id: string;
        haip: number;
      }[]
    ).map((entry) => [entry.id, entry.haip])
  );

it('re-marks the lists of an old backup when the datasets complete in one batch', async () => {
  const phases = await runSequence(
    [oldList('admin', 1), oldList('plain', 2), oldList('partial', 5), oldList('empty', 0)],
    [
      oldCredential('c1', 'admin', ADMIN),
      oldCredential('c2', 'plain', 'https://example.test/a'),
      oldCredential('c3', 'plain', 'https://example.test/a'),
      oldCredential('c4', 'partial', 'https://example.test/a'),
    ]
  );
  // One transition writes everything: this is the batch completion path.
  expect(phases).not.toContain('apply_sqlite_dataset');
  // admin: referenced by an admin credential; plain/empty: complete, no admin -> 0;
  // partial: used_count 5 but one restored credential, so the data is not provably complete.
  expect(flags()).toEqual({ admin: 1, plain: 0, partial: 1, empty: 0 });
});

it('re-marks the same way when the datasets complete one at a time', async () => {
  const filler = Array.from({ length: 500 }, (_, i) =>
    oldCredential(`f${i}`, 'plain', 'https://example.test/a')
  );
  const phases = await runSequence(
    [oldList('admin', 1), oldList('plain', 500), oldList('partial', 5)],
    [oldCredential('c1', 'admin', ADMIN), ...filler, oldCredential('c4', 'partial', 'x')]
  );
  // More rows than one batch carries: the per-dataset completion path.
  expect(phases).toContain('apply_sqlite_dataset');
  expect(flags()).toEqual({ admin: 1, plain: 0, partial: 1 });
});

it('corrects a 0 on a list an admin credential references, in a current-schema backup', async () => {
  const current = (id: string, haip: string) =>
    JSON.stringify({
      id: text(id),
      tenant_id: text('a'),
      internal_id: text(`i-${id}`),
      used_count: ['integer', '1'],
      haip_signing_required: ['integer', haip],
    });
  const credential = JSON.stringify({
    id: text('c1'),
    tenant_id: text('a'),
    status_list_internal_id: text('i-admin'),
    credential_type: text(ADMIN),
    ...Object.fromEntries(ADDED.map((column) => [column, ['null', null]])),
  });
  await runSequence([current('admin', '0'), current('other', '0')], [credential]);
  // The unmarked admin list is corrected; another list a backup stored as 0 is left alone.
  expect(flags()).toEqual({ admin: 1, other: 0 });
});
