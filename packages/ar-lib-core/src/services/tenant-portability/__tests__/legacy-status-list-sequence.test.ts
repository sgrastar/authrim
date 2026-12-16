import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import {
  persistSqliteRestoreSequence,
  runSqliteRestoreSequenceStep,
} from '../restore-sqlite-sequence';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TenantBackupOperationStore } from '../operation-store';
import { TenantBackupExecutionInventory } from '../execution-inventory';
import type { TenantBackupStepContext } from '../operation-executor';
import { persistInitializedSqliteRestoreTarget } from '../sqlite-restore-plan';
import { type SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';
import type { TenantBundleManifest } from '../bundle-manifest';
import { SQLITE_COLUMNS_ADDED_LATER } from '../legacy-sqlite-compat';
const ADDED = SQLITE_COLUMNS_ADDED_LATER[0].columns.map(({ column }) => column);
let admin: DatabaseSync, target: DatabaseSync, now: number;
// Readback statements for status list rows (the flag comparison), in issue order.
const readbacks: string[] = [];
function adapter(db: DatabaseSync) {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      if (sql.includes('CASE WHEN') && sql.includes('haip_signing_required')) readbacks.push(sql);
      return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      if (sql.includes('CASE WHEN') && sql.includes('haip_signing_required')) readbacks.push(sql);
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
  readbacks.length = 0;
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
     CREATE TABLE status_lists(id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, internal_id TEXT NOT NULL, used_count INTEGER NOT NULL, encoded_list TEXT NOT NULL, haip_signing_required INTEGER NOT NULL);
     CREATE TABLE credential_issuance_settings(tenant_id TEXT PRIMARY KEY NOT NULL, pre_authorized INTEGER NOT NULL);
     CREATE TABLE coord(id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, ns TEXT NOT NULL);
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
    columns: [
      'id',
      'tenant_id',
      'internal_id',
      'used_count',
      'encoded_list',
      'haip_signing_required',
    ],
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
    encoded_list: text(`enc-${id}`),
  });
const oldCredential = (id: string, list: string, type: string) =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    status_list_internal_id: text(`i-${list}`),
    credential_type: text(type),
  });

type Era = 'legacy' | 'current';
/**
 * Restore the lists (and the credentials, unless null) through the real sequence step up to the
 * sealed readback. `finish` runs the readback; a test may change the target before calling it.
 */
async function runSequence(
  lists: string[],
  credentials: string[] | null,
  era: Era = 'legacy',
  extra: { policy: SqliteDatasetInspectionPolicy; rows: string[] }[] = [],
  /** The credentials come from a second, newer bundle that also lists the status lists' dataset */
  split?: { credentialEra: Era }
) {
  const policies = [
    ...(credentials ? [listPolicy, credentialPolicy] : [listPolicy]),
    ...extra.map(({ policy: candidate }) => candidate),
  ];
  const sourceManifest = {
    ...manifest,
    selection: { ...manifest.selection, users: true },
    datasets: policies.map(({ dataset }) => dataset),
  };
  const newerManifest = {
    ...sourceManifest,
    bundleId: 'c'.repeat(32),
    boundaryUnixMs: 2,
    datasets: [credentialPolicy.dataset],
  };
  const manifestOf = (datasetId: string) =>
    split && datasetId === 'core.issued_credentials' ? newerManifest : sourceManifest;
  const sourceFor = (datasetId: string) =>
    datasetId === 'core.status_lists'
      ? lists
      : datasetId === 'core.issued_credentials'
        ? (credentials ?? [])
        : (extra.find(({ policy: candidate }) => candidate.dataset.id === datasetId)?.rows ?? []);
  await persist();
  await persistSqliteRestoreSequence(
    inventory,
    1,
    policies.map((candidate) => {
      const rows = sourceFor(candidate.dataset.id);
      return {
        targetId: 'target',
        ordinal: 0,
        policy: candidate,
        manifest: manifestOf(candidate.dataset.id),
        recordCount: rows.length,
        byteCount: rows.reduce((sum, value) => sum + value.length, 0),
        schemaEra:
          candidate === listPolicy ? era : split && credentials ? split.credentialEra : null,
      };
    })
  );
  await seal();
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
        policy: policies.find((candidate) => candidate.dataset.id === job.datasetId) as never,
        manifest: manifestOf(job.datasetId),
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
  const advance = async (until: string) => {
    for (let step = 0; step < 80 && phase !== until; step++) {
      const result = await runSqliteRestoreSequenceStep(
        {
          ...context,
          operation: {
            ...context.operation,
            phase: phase === 'restore_other_stores' ? 'verify_restore_targets' : phase,
            cursor_json: cursor,
          },
        },
        stepInput
      );
      phase = result.phase;
      cursor = result.cursor;
      phases.push(phase);
    }
    expect(phase).toBe(until);
  };
  await advance('restore_other_stores');
  return { phases, finish: () => advance('verify_other_restore_stores') };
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
const plain = 'https://example.test/a';

it('re-marks the lists of an old backup when the datasets complete in one batch', async () => {
  const { phases, finish } = await runSequence(
    [oldList('admin', 1), oldList('plain', 2), oldList('partial', 5), oldList('empty', 0)],
    [
      oldCredential('c1', 'admin', ADMIN),
      oldCredential('c2', 'plain', plain),
      oldCredential('c3', 'plain', plain),
      oldCredential('c4', 'partial', plain),
    ]
  );
  // One transition writes everything: this is the batch completion path.
  expect(phases).not.toContain('apply_sqlite_dataset');
  // admin: referenced by an admin credential; plain/empty: complete, no admin -> 0;
  // partial: used_count 5 but one restored credential, so the data is not provably complete.
  expect(flags()).toEqual({ admin: 1, plain: 0, partial: 1, empty: 0 });
  // The sealed readback expects exactly that result.
  await finish();
});

it('re-marks the same way when the datasets complete one at a time', async () => {
  const filler = Array.from({ length: 500 }, (_, i) => oldCredential(`f${i}`, 'plain', plain));
  const { phases, finish } = await runSequence(
    [oldList('admin', 1), oldList('plain', 500), oldList('partial', 5)],
    [oldCredential('c1', 'admin', ADMIN), ...filler, oldCredential('c4', 'partial', 'x')]
  );
  // More rows than one batch carries: the per-dataset completion path.
  expect(phases).toContain('apply_sqlite_dataset');
  expect(flags()).toEqual({ admin: 1, plain: 0, partial: 1 });
  await finish();
});

const current = (id: string, haip: string, used = '1') =>
  JSON.stringify({
    id: text(id),
    tenant_id: text('a'),
    internal_id: text(`i-${id}`),
    used_count: ['integer', used],
    encoded_list: text(`enc-${id}`),
    haip_signing_required: ['integer', haip],
  });
const currentCredential = (id: string, list: string, type: string) =>
  JSON.stringify({
    ...JSON.parse(oldCredential(id, list, type)),
    ...Object.fromEntries(ADDED.map((column) => [column, ['null', null]])),
  });

it('corrects a 0 on a list an admin credential references, in a current-schema backup', async () => {
  const { finish } = await runSequence(
    [current('admin', '0'), current('other', '0')],
    [currentCredential('c1', 'admin', ADMIN)],
    'current'
  );
  // The unmarked admin list is corrected; another list a backup stored as 0 is left alone.
  expect(flags()).toEqual({ admin: 1, other: 0 });
  await finish();
});

it('reads back many current-schema lists in several statements, the admin list only in the first', async () => {
  const lists = [
    current('admin', '0'),
    ...Array.from({ length: 20 }, (_, i) => current(`n${String(i).padStart(2, '0')}`, '1')),
  ];
  const credentials = [
    currentCredential('c0', 'admin', ADMIN),
    ...Array.from({ length: 20 }, (_, i) =>
      currentCredential(`c${i + 1}`, `n${String(i).padStart(2, '0')}`, plain)
    ),
  ];
  const { finish } = await runSequence(lists, credentials, 'current');
  // The admin 0 is corrected; the 1 of every other list the backup carried stays.
  expect(Object.values(flags()).every((flag) => flag === 1)).toBe(true);
  readbacks.length = 0;
  await finish();
  // More than one readback statement was needed to cover the lists.
  expect(readbacks.length).toBeGreaterThan(1);
});

it('catches a changed list in a later readback group of a current-schema backup', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `n${String(i).padStart(2, '0')}`);
  const { finish } = await runSequence(
    [current('admin', '0'), ...ids.map((id) => current(id, '1'))],
    [
      currentCredential('c0', 'admin', ADMIN),
      ...ids.map((id, i) => currentCredential(`c${i + 1}`, id, plain)),
    ],
    'current'
  );
  target.exec("UPDATE status_lists SET encoded_list = 'tampered' WHERE id = 'n19'");
  await expect(finish()).rejects.toThrow();
});

describe('the sealed readback compares the re-marked value exactly', () => {
  const lists = () => [oldList('admin', 1), oldList('plain', 1)];
  const credentials = () => [
    oldCredential('c1', 'admin', ADMIN),
    oldCredential('c2', 'plain', plain),
  ];

  it('rejects another list changed after the re-mark', async () => {
    const { finish } = await runSequence(lists(), credentials());
    target.exec("UPDATE status_lists SET encoded_list = 'tampered' WHERE id = 'plain'");
    await expect(finish()).rejects.toThrow();
  });

  it('rejects a changed encoded list of the admin list, whatever its flag', async () => {
    const { finish } = await runSequence(lists(), credentials());
    target.exec("UPDATE status_lists SET encoded_list = 'tampered' WHERE id = 'admin'");
    await expect(finish()).rejects.toThrow();
  });

  it('rejects a flag the re-mark would not have produced', async () => {
    const { finish } = await runSequence(lists(), credentials());
    // plain was lowered to 0 by the re-mark; an admin list at 0 or a plain list at 1 is wrong.
    target.exec("UPDATE status_lists SET haip_signing_required = 1 WHERE id = 'plain'");
    await expect(finish()).rejects.toThrow();
  });

  it('rejects an admin list at 0', async () => {
    const { finish } = await runSequence(lists(), credentials());
    target.exec("UPDATE status_lists SET haip_signing_required = 0 WHERE id = 'admin'");
    await expect(finish()).rejects.toThrow();
  });

  it('matches exactly when issued_credentials was not part of the restore', async () => {
    // No re-mark ran, so an old backup's list stays 1 and 0 is not accepted, even with no usage.
    const { finish } = await runSequence([oldList('unused', 0)], null);
    expect(flags()).toEqual({ unused: 1 });
    target.exec("UPDATE status_lists SET haip_signing_required = 0 WHERE id = 'unused'");
    await expect(finish()).rejects.toThrow();
  });

  it('matches a current-schema backup exactly, accepting only the admin correction', async () => {
    const { finish } = await runSequence(
      [current('admin', '0'), current('other', '1', '1')],
      [currentCredential('c1', 'admin', ADMIN), currentCredential('c2', 'other', plain)],
      'current'
    );
    // 'other' keeps the 1 the backup carried; it is not lowered for a current-schema backup.
    expect(flags()).toEqual({ admin: 1, other: 1 });
    target.exec("UPDATE status_lists SET haip_signing_required = 0 WHERE id = 'other'");
    await expect(finish()).rejects.toThrow();
  });
});

describe('datasets registered with zero rows are read back as empty', () => {
  const dataset = (id: string) => ({ ...policy.dataset, id, module: 'credentials' as const });
  const settingsPolicy: SqliteDatasetInspectionPolicy = {
    dataset: dataset('core.credential_issuance_settings'),
    schema: {
      table: 'credential_issuance_settings',
      columns: ['tenant_id', 'pre_authorized'],
      primaryKey: ['tenant_id'],
      uniqueKeys: [],
      tenantColumn: 'tenant_id',
    },
    async inspectRow() {
      return [];
    },
  };
  const coordPolicy = (id: string, partition: string): SqliteDatasetInspectionPolicy => ({
    dataset: dataset(id),
    partitions: [partition],
    schema: {
      table: 'coord',
      columns: ['id', 'tenant_id', 'ns'],
      primaryKey: ['id'],
      uniqueKeys: [],
      tenantColumn: 'tenant_id',
      rowPartition: { column: 'ns', values: ['a', 'b'] },
    },
    async inspectRow() {
      return [];
    },
  });
  const old = [oldList('l', 0)];

  it('accepts an old restore whose settings dataset (completed as empty) is empty', async () => {
    const { finish } = await runSequence(old, null, 'legacy', [
      { policy: settingsPolicy, rows: [] },
    ]);
    await finish();
  });

  it('fails an old restore when the target holds a settings row of the tenant', async () => {
    const { finish } = await runSequence(old, null, 'legacy', [
      { policy: settingsPolicy, rows: [] },
    ]);
    target.exec("INSERT INTO credential_issuance_settings VALUES ('a', 1)");
    await expect(finish()).rejects.toThrow();
  });

  it('ignores the settings of another tenant', async () => {
    const { finish } = await runSequence(old, null, 'legacy', [
      { policy: settingsPolicy, rows: [] },
    ]);
    target.exec("INSERT INTO credential_issuance_settings VALUES ('other', 1)");
    await finish();
  });

  describe('where an empty dataset shares a table with a non-empty one', () => {
    const row = JSON.stringify({ id: text('x'), tenant_id: text('a'), ns: text('a') });
    const shared = [
      { policy: coordPolicy('admin.coord.a', 'a'), rows: [row] },
      { policy: coordPolicy('admin.coord.b', 'b'), rows: [] },
    ];

    it('checks only the empty dataset’s own partition', async () => {
      const { finish } = await runSequence(old, null, 'legacy', shared);
      // The restored row of the other partition does not count against the empty one.
      await finish();
    });

    it('fails when a row sits in the empty dataset’s partition', async () => {
      const { finish } = await runSequence(old, null, 'legacy', shared);
      target.exec("INSERT INTO coord VALUES ('y', 'a', 'b')");
      await expect(finish()).rejects.toThrow();
    });
  });
});

describe('a restore combining several bundles', () => {
  it('restores lists of one bundle with the credentials another, newer bundle owns', async () => {
    const { finish } = await runSequence(
      [oldList('admin', 1), oldList('plain', 1)],
      [oldCredential('c1', 'admin', ADMIN), oldCredential('c2', 'plain', plain)],
      'legacy',
      [],
      { credentialEra: 'legacy' }
    );
    // The administrator credential comes from the other bundle and still forces the flag.
    expect(flags()).toEqual({ admin: 1, plain: 0 });
    await finish();
  });

  it('keeps the flag when the credentials are of another era than the list', async () => {
    const { finish } = await runSequence(
      [oldList('admin', 1), oldList('plain', 1)],
      [currentCredential('c1', 'admin', ADMIN), currentCredential('c2', 'plain', plain)],
      'legacy',
      [],
      { credentialEra: 'current' }
    );
    // Not provably complete: the restored 1 stays; the admin list is 1 either way.
    expect(flags()).toEqual({ admin: 1, plain: 1 });
    await finish();
  });
});
