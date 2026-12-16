import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  decodeTenantBundleManifest,
  encodeTenantBundleManifest,
  type TenantBundleManifest,
  type TenantBundleManifestExpectation,
} from '../bundle-manifest';
import type { TenantBackupContainerManifestV2 } from '../backup-container-v2';
import { PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from '../phase8-sqlite-modules';
import { completeLegacyContainerManifest } from '../legacy-container-manifest';
import { SQLITE_COLUMNS_ADDED_LATER, upgradeLegacySqliteRowJson } from '../legacy-sqlite-compat';
import { createSqliteDatasetInspectorFactory } from '../sqlite-dataset-inspector';
import { sqliteSnapshotRowInsert } from '../sqlite-row-codec';
import type { CaptureSchema } from '../sqlite-snapshot';
import { tenantDatasetSelectionRule } from '../selection-contract';
import type { TenantPortableDataset } from '../module-contract';

const ISSUED = SQLITE_COLUMNS_ADDED_LATER[0].columns.map(({ column }) => column);
const OLD_ISSUED = ['id', 'tenant_id', 'credential_type'];
const issuedColumns = [...OLD_ISSUED, ...ISSUED];
const oldIssuedRow = {
  id: ['text', 'c1'],
  tenant_id: ['text', 'a'],
  credential_type: ['text', 'https://authrim.com/credentials/admin/v1'],
};
const oldListRow = { id: ['text', 'l1'], tenant_id: ['text', 'a'] };
const json = (value: unknown) => JSON.stringify(value);

describe('pre-migration-010 row compatibility', () => {
  it('fills the migration columns of an older issued_credentials row with NULL', () => {
    const upgraded = upgradeLegacySqliteRowJson('core.issued_credentials', json(oldIssuedRow));
    const row = JSON.parse(upgraded) as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual([...issuedColumns].sort());
    for (const column of ISSUED) expect(row[column]).toEqual(['null', null]);
    const db = new DatabaseSync(':memory:');
    db.exec(
      `CREATE TABLE issued_credentials (id TEXT, tenant_id TEXT, credential_type TEXT, ${ISSUED.map((c) => `${c} TEXT`).join(', ')})`
    );
    const insert = sqliteSnapshotRowInsert('issued_credentials', issuedColumns, upgraded);
    db.prepare(insert.sql).run(...(insert.params as never[]));
    expect(db.prepare('SELECT issuance_mode, consent_id FROM issued_credentials').get()).toEqual({
      issuance_mode: null,
      consent_id: null,
    });
  });

  it('gives an older status list the conservative haip_signing_required = 1', () => {
    const upgraded = upgradeLegacySqliteRowJson('core.status_lists', json(oldListRow));
    expect((JSON.parse(upgraded) as Record<string, unknown>).haip_signing_required).toEqual([
      'integer',
      '1',
    ]);
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE status_lists (id TEXT, tenant_id TEXT, haip_signing_required INTEGER)');
    const insert = sqliteSnapshotRowInsert(
      'status_lists',
      ['id', 'tenant_id', 'haip_signing_required'],
      upgraded
    );
    db.prepare(insert.sql).run(...(insert.params as never[]));
    expect(db.prepare('SELECT haip_signing_required AS v FROM status_lists').get()).toEqual({
      v: 1,
    });
  });

  it('never rewrites a row that carries the column, so a backup cannot change a value', () => {
    const row = json({ ...oldListRow, haip_signing_required: ['integer', '0'] });
    expect(upgradeLegacySqliteRowJson('core.status_lists', row)).toBe(row);
    const partial = json({ ...oldIssuedRow, issuance_mode: ['text', 'x'] });
    expect(upgradeLegacySqliteRowJson('core.issued_credentials', partial)).toBe(partial);
    // A partial column set is still a schema mismatch.
    expect(() => sqliteSnapshotRowInsert('issued_credentials', issuedColumns, partial)).toThrow(
      'snapshot_row_schema_mismatch'
    );
  });

  it('leaves every other dataset exact: a missing or extra column still fails', () => {
    const other = json({ id: ['text', 'r'] });
    expect(upgradeLegacySqliteRowJson('core.roles', other)).toBe(other);
    expect(() => sqliteSnapshotRowInsert('roles', ['id', 'tenant_id'], other)).toThrow(
      'snapshot_row_schema_mismatch'
    );
    const extra = upgradeLegacySqliteRowJson(
      'core.status_lists',
      json({ ...oldListRow, surprise: ['text', 'x'] })
    );
    expect(() =>
      sqliteSnapshotRowInsert('status_lists', ['id', 'tenant_id', 'haip_signing_required'], extra)
    ).toThrow('snapshot_row_schema_mismatch');
    // A listed table missing a non-listed column also fails after the upgrade.
    const missing = upgradeLegacySqliteRowJson('core.status_lists', json({ id: ['text', 'l1'] }));
    expect(() =>
      sqliteSnapshotRowInsert('status_lists', ['id', 'tenant_id', 'haip_signing_required'], missing)
    ).toThrow('snapshot_row_schema_mismatch');
  });

  it('lets the input inspector accept an older row and still reject an unknown column', async () => {
    const dataset: TenantPortableDataset = {
      id: 'core.status_lists',
      module: 'credentials',
      kind: 'settings',
      store: 'database',
      schemaVersion: 1,
      disposition: 'include',
    };
    const schema: CaptureSchema = {
      table: 'status_lists',
      columns: ['id', 'tenant_id', 'haip_signing_required'],
      primaryKey: ['id'],
      uniqueKeys: [],
      tenantColumn: 'tenant_id',
    };
    const manifest = {
      formatVersion: 1,
      bundleId: 'a'.repeat(32),
      source: { tenantId: 'a', issuer: 'https://issuer.example', productVersion: '0.4.2' },
      selection: {
        settings: true,
        users: false,
        admin: false,
        artifacts: false,
        logs: { audit: false, other: false, sensitive: false, period: 'all' },
      },
      snapshotId: 's',
      boundaryUnixMs: 100,
      inventoryDigestSha256: 'b'.repeat(64),
      datasets: [dataset],
    } as TenantBundleManifest;
    const factory = createSqliteDatasetInspectorFactory({
      dataset,
      schema,
      async inspectRow() {
        return [];
      },
    });
    const encode = (value: unknown) => new TextEncoder().encode(json(value) + '\n');
    const ok = await factory(dataset, manifest);
    expect((await ok.chunk(encode(oldListRow), 0)).records).toHaveLength(1);
    // One dataset is either all old schema or all current: a mix is rejected in either order.
    const current = { ...oldListRow, haip_signing_required: ['integer', '0'] };
    for (const mixed of [
      [oldListRow, { ...current, id: ['text', 'l2'] }],
      [current, { ...oldListRow, id: ['text', 'l2'] }],
    ]) {
      const inspector = await factory(dataset, manifest);
      await inspector.chunk(encode(mixed[0]), 0);
      await expect(inspector.chunk(encode(mixed[1]), 1)).rejects.toThrow();
    }
    const bad = await factory(dataset, manifest);
    await expect(
      bad.chunk(encode({ ...oldListRow, surprise: ['text', 'x'] }), 0)
    ).rejects.toThrow();
  });
});

describe('pre-migration-010 manifest compatibility', () => {
  const dataset = (id: string, module = 'credentials'): TenantPortableDataset => ({
    id,
    module: module as TenantPortableDataset['module'],
    kind: 'settings',
    store: 'database',
    schemaVersion: 1,
    disposition: 'include',
  });
  const expected: TenantBundleManifestExpectation = {
    bundleId: 'ab'.repeat(16),
    source: { tenantId: 'tenant-a', issuer: 'https://issuer.example', productVersion: '0.4.2' },
    selection: {
      settings: true,
      users: false,
      admin: false,
      logs: { audit: false, other: false, sensitive: false, period: 'all' },
      artifacts: false,
    },
    datasets: [
      dataset('core.oauth_clients', 'applications'),
      dataset('core.credential_issuance_settings'),
      dataset('core.roles', 'authorization'),
    ],
  };
  const full = (): TenantBundleManifest => ({
    formatVersion: 1,
    bundleId: expected.bundleId,
    source: expected.source,
    snapshotId: 'snapshot-1',
    boundaryUnixMs: 123,
    inventoryDigestSha256: '12'.repeat(32),
    selection: expected.selection,
    datasets: [...expected.datasets],
  });
  // Written the way an older export wrote it: canonical, without the new dataset.
  const older = (): TenantBundleManifest => {
    const canonical = JSON.parse(
      new TextDecoder().decode(encodeTenantBundleManifest(full(), expected))
    ) as TenantBundleManifest;
    canonical.datasets = canonical.datasets.filter(
      ({ id }) => id !== 'core.credential_issuance_settings'
    );
    return canonical;
  };
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

  it('accepts a backup lacking only the settings dataset and appends it as empty', () => {
    const decoded = decodeTenantBundleManifest(bytes(older()), expected);
    expect(decoded.datasets.map(({ id }) => id)).toEqual([
      'core.oauth_clients',
      'core.roles',
      'core.credential_issuance_settings',
    ]);
    // The completed manifest is what later stages re-encode and decode; it roundtrips.
    expect(
      decodeTenantBundleManifest(encodeTenantBundleManifest(older(), expected), expected)
    ).toEqual(decoded);
  });

  it('still rejects a backup missing any other dataset, or that dataset plus another', () => {
    const noRoles = older();
    noRoles.datasets = noRoles.datasets.filter(({ id }) => id !== 'core.roles');
    expect(() => decodeTenantBundleManifest(bytes(noRoles), expected)).toThrow(
      'invalid_tenant_bundle_manifest'
    );
    const noOther = older();
    noOther.datasets = noOther.datasets.filter(({ id }) => id !== 'core.oauth_clients');
    noOther.datasets.push(dataset('core.roles', 'authorization'));
    expect(() => decodeTenantBundleManifest(bytes(noOther), expected)).toThrow(
      'invalid_tenant_bundle_manifest'
    );
    const onlyOther: TenantBundleManifest = { ...older(), datasets: [older().datasets[0]] };
    expect(() => decodeTenantBundleManifest(bytes(onlyOther), expected)).toThrow(
      'invalid_tenant_bundle_manifest'
    );
  });

  it('adds a zero-length container entry for the absent dataset and nothing else', () => {
    const container: TenantBackupContainerManifestV2 = {
      formatVersion: 2,
      backup: older(),
      datasets: [
        { id: 'core.oauth_clients', rows: 1, bytes: 10, sha256: 'a'.repeat(64), offset: 0 },
        { id: 'core.roles', rows: 1, bytes: 5, sha256: 'b'.repeat(64), offset: 10 },
      ],
      totalRows: 2,
      totalBytes: 15,
      dataSha256: 'c'.repeat(64),
    };
    const completed = completeLegacyContainerManifest(container, expected);
    expect(completed.datasets.at(-1)).toMatchObject({
      id: 'core.credential_issuance_settings',
      rows: 0,
      bytes: 0,
      offset: 15,
    });
    expect(completed.backup.datasets.map(({ id }) => id)).toContain(
      'core.credential_issuance_settings'
    );
    // The container lists the dataset but the bundle manifest does not, and the reverse.
    const containerOnly = {
      ...container,
      datasets: [
        ...container.datasets,
        {
          id: 'core.credential_issuance_settings',
          rows: 0,
          bytes: 0,
          sha256: 'e'.repeat(64),
          offset: 15,
        },
      ],
    };
    expect(() => completeLegacyContainerManifest(containerOnly, expected)).toThrow();
    const backupOnly = {
      ...container,
      backup: JSON.parse(JSON.stringify(full())) as TenantBundleManifest,
    };
    expect(() => completeLegacyContainerManifest(backupOnly, expected)).toThrow();
    const noRoles = {
      ...container,
      backup: { ...older(), datasets: [older().datasets[0]] },
      datasets: [container.datasets[0]],
      totalBytes: 10,
    };
    expect(() => completeLegacyContainerManifest(noRoles, expected)).toThrow();
  });
});

describe('pre-migration-010 manifest compatibility with the real dataset registry', () => {
  // The installed registry is the current Phase 8 set; a backup from before core migration 010
  // lacks the settings dataset and, when it predates develop #1257 too, the identifier ban dataset.
  const SETTINGS = 'core.credential_issuance_settings';
  const BAN = 'admin.admin_coordination_state.users';
  const installed = PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(
    ({ dataset }) => dataset as TenantPortableDataset
  );
  const selection = (users: boolean, settings = true) => ({
    settings,
    users,
    admin: false,
    logs: { audit: false, other: false, sensitive: false, period: 'all' as const },
    artifacts: false,
  });
  const expectation = (users: boolean, settings = true): TenantBundleManifestExpectation => ({
    bundleId: 'ab'.repeat(16),
    source: { tenantId: 'tenant-a', issuer: 'https://issuer.example', productVersion: '0.4.2' },
    selection: selection(users, settings),
    // The datasets the selection covers, as an import request carries them.
    datasets: installed.filter(({ kind }) => {
      const rule = tenantDatasetSelectionRule(kind, selection(users, settings));
      return rule.action === 'selected' || rule.action === 'resolve_references';
    }),
  });
  const writtenWithout = (expected: TenantBundleManifestExpectation, absent: string[]) => {
    const canonical = JSON.parse(
      new TextDecoder().decode(
        encodeTenantBundleManifest(
          {
            formatVersion: 1,
            bundleId: expected.bundleId,
            source: expected.source,
            snapshotId: 'snapshot-1',
            boundaryUnixMs: 123,
            inventoryDigestSha256: '12'.repeat(32),
            selection: expected.selection,
            datasets: [...expected.datasets],
          },
          expected
        )
      )
    ) as TenantBundleManifest;
    canonical.datasets = canonical.datasets.filter(({ id }) => !absent.includes(id));
    return new TextEncoder().encode(JSON.stringify(canonical));
  };

  it('knows both datasets in the installed registry', () => {
    expect(installed.map(({ id }) => id)).toEqual(expect.arrayContaining([SETTINGS, BAN]));
  });

  it('accepts the pre-010 registration set (settings and users), completing both as empty', () => {
    const expected = expectation(true);
    const decoded = decodeTenantBundleManifest(writtenWithout(expected, [SETTINGS, BAN]), expected);
    const ids = decoded.datasets.map(({ id }) => id);
    expect(ids.slice(-2).sort()).toEqual([BAN, SETTINGS].sort());
  });

  it('accepts a backup from after the ban dataset existed that lacks only the settings dataset', () => {
    const expected = expectation(true);
    const decoded = decodeTenantBundleManifest(writtenWithout(expected, [SETTINGS]), expected);
    expect(decoded.datasets.map(({ id }) => id)).toContain(SETTINGS);
  });

  it('rejects a current backup that lacks only the ban dataset', () => {
    const expected = expectation(true);
    expect(() => decodeTenantBundleManifest(writtenWithout(expected, [BAN]), expected)).toThrow(
      'invalid_tenant_bundle_manifest'
    );
  });

  it('rejects the ban dataset missing when the settings dataset is not part of the selection', () => {
    const expected = expectation(true, false);
    expect(() => decodeTenantBundleManifest(writtenWithout(expected, [BAN]), expected)).toThrow(
      'invalid_tenant_bundle_manifest'
    );
  });

  it('rejects a pre-010 set that also lacks anything else', () => {
    const expected = expectation(true);
    const other = installed.find(({ id }) => id === 'core.roles')?.id ?? '';
    expect(other).not.toBe('');
    expect(() =>
      decodeTenantBundleManifest(writtenWithout(expected, [SETTINGS, BAN, other]), expected)
    ).toThrow('invalid_tenant_bundle_manifest');
  });
});
