/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion -- in-memory fake client */
import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import type { VerifiedTenantBackupV2 } from './backup-reader';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from './postgres-restore-table-contract';
import { POSTGRES_RESTORE_EXTENSION_CONTRACTS } from './postgres-restore-extension-contract';
import { restoreVerifiedPostgresFamily, verifyPostgresFamilyStagingRows } from './postgres-restore';

vi.mock('pg', () => ({
  Client: class {
    constructor() {
      throw new Error('real pg Client construction is forbidden');
    }
  },
}));
// The baseline seed rows of a real database are not part of this fake.
vi.mock('./postgres-restore-reference-seeds', () => ({
  hasPostgresReferenceSeed: () => false,
  preparePostgresReferenceSeeds: async () => undefined,
  verifyPostgresReferenceSeed: async () => undefined,
}));

const INVALID = 'aws_postgres_restore_invalid';
const TENANT = 'tenant-a';
const TARGET = '11111111-1111-4111-8111-111111111111';
const ADMIN = 'https://authrim.com/credentials/admin/v1';
const ALL = [...POSTGRES_RESTORE_TABLE_CONTRACTS, ...POSTGRES_RESTORE_EXTENSION_CONTRACTS];
const spec = (datasetId: string) => ALL.find((entry) => entry.datasetId === datasetId)!;
const ADDED = [
  'credential_configuration_id',
  'wallet_client_id',
  'wallet_instance_key_thumbprint',
  'wallet_label',
  'included_claims',
  'claims_digest',
  'claims_digest_key_generation',
  'policy_revision',
  'consent_id',
  'account_lifecycle_version',
  'reevaluate_at',
  'issuance_mode',
];

function portable(datasetId: string, values: Record<string, string>, omit: string[] = []) {
  const s = spec(datasetId);
  return JSON.stringify(
    Object.fromEntries(
      s.columns
        .filter((column) => !omit.includes(column))
        .map((column) => [
          column,
          column in values
            ? [s.sqliteIntegerColumns.includes(column) ? 'integer' : 'text', values[column]]
            : ['null', null],
        ])
    )
  );
}
const list = (id: string, omit: string[] = ['haip_signing_required'], haip = '1', used = '1') =>
  portable(
    'core.status_lists',
    {
      internal_id: `${id}-internal`,
      public_id: id,
      tenant_id: TENANT,
      purpose: 'revocation',
      encoded_list: 'eJwDAAAAAAE',
      capacity: '8',
      used_count: used,
      version: '0',
      format: 'ietf_tsl_v1',
      bits: '2',
      haip_signing_required: haip,
    },
    omit
  );
const credential = (id: string, listId: string, type: string, omit: string[] = ADDED) =>
  portable(
    'core.issued_credentials',
    {
      internal_id: `${id}-internal`,
      public_id: id,
      tenant_id: TENANT,
      user_id: 'u1',
      credential_type: type,
      format: 'dc+sd-jwt',
      claims: '{}',
      status: 'active',
      status_list_id: listId,
      status_list_internal_id: `${listId}-internal`,
      status_list_index: '1',
      created_at: '1',
      updated_at: '1',
    },
    omit
  );

function backupOf(
  extension: Record<string, string[]>,
  legacyCompletedDatasetIds: string[] = []
): VerifiedTenantBackupV2 {
  const ids = [
    ...new Set([
      ...POSTGRES_RESTORE_TABLE_CONTRACTS.filter((entry) => entry.family === 'core').map(
        (entry) => entry.datasetId
      ),
      ...Object.keys(extension),
    ]),
  ];
  return {
    legacyCompletedDatasetIds,
    manifest: {
      bundleId: 'b'.repeat(32),
      snapshotId: 'snap',
      inventoryDigestSha256: 'd'.repeat(64),
      source: { tenantId: TENANT, issuer: 'https://t.example.test', productVersion: '1' },
      datasets: ids.map((id) => ({
        id,
        module: 'users',
        kind: 'users',
        store: 'database',
        schemaVersion: 1,
        disposition: 'include',
      })),
    },
    dataset(id: string) {
      const rows = extension[id] ?? [];
      return {
        id,
        rows: rows.length,
        bytes: rows.reduce((total, row) => total + row.length, 0),
        async readNextRow(cursor: string | null) {
          const index = cursor === null ? 0 : Number(cursor);
          return index < rows.length
            ? { rowJson: rows[index], nextCursor: String(index + 1) }
            : null;
        },
      };
    },
    close: async () => undefined,
  } as unknown as VerifiedTenantBackupV2;
}

type Row = Record<string, unknown>;
class FakePg {
  tables = new Map<string, Row[]>();
  journal: Row[] = [];
  /** Make the HAIP statements misbehave, to prove the read-back does not trust them. */
  faults = { skipRaise: false, raiseAlsoLowers: false, lowerIgnoresConditions: false };
  readonly client = {
    connect: async () => undefined,
    end: async () => undefined,
    query: async (sql: string, values: unknown[] = []) => this.run(sql, values),
  } as unknown as Client;
  factory = () => this.client;
  private run(sql: string, values: unknown[]): any {
    const ok = (rows: Row[] = []) => ({ rows, rowCount: rows.length });
    const text = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)/u.test(text)) return { rows: [], rowCount: null };
    if (text.startsWith('CREATE TABLE')) return { rows: [], rowCount: null };
    if (text.startsWith('SELECT target_id FROM authrim_aws_import_staging LIMIT 1'))
      return ok(this.journal);
    if (text.includes('SELECT DISTINCT c.relname')) return ok();
    if (text.startsWith('INSERT INTO authrim_aws_import_staging')) {
      this.journal.push({
        target_id: values[0],
        tenant_id: values[1],
        family: values[2],
        receipt_json: values[3],
      });
      return ok();
    }
    if (text.startsWith('SELECT target_id,tenant_id,family,receipt_json'))
      return ok(this.journal.filter((entry) => entry.target_id === values[0]));
    if (text.startsWith('UPDATE status_lists')) {
      const credentials = this.tables.get('issued_credentials') ?? [];
      const raise = text.includes('SET haip_signing_required = 1');
      for (const entry of this.tables.get('status_lists') ?? []) {
        const referencing = credentials.filter(
          (c) => c.tenant_id === entry.tenant_id && c.status_list_internal_id === entry.internal_id
        );
        const admin = referencing.some((c) => c.credential_type === values[1]);
        if (entry.tenant_id !== values[0]) continue;
        if (raise && entry.haip_signing_required === '0' && admin && !this.faults.skipRaise)
          entry.haip_signing_required = '1';
        if (raise && this.faults.raiseAlsoLowers && !admin) entry.haip_signing_required = '0';
        if (
          !raise &&
          entry.haip_signing_required === '1' &&
          (this.faults.lowerIgnoresConditions ||
            (!admin && entry.used_count === String(referencing.length)))
        )
          entry.haip_signing_required = '0';
      }
      return ok();
    }
    if (text.startsWith('SELECT c.status_list_internal_id AS list')) {
      const perList = new Map<string, { total: number; admin: boolean }>();
      for (const c of this.tables.get('issued_credentials') ?? []) {
        if (c.tenant_id !== values[0] || c.status_list_internal_id == null) continue;
        const key = c.status_list_internal_id as string;
        const entry = perList.get(key) ?? { total: 0, admin: false };
        entry.total++;
        entry.admin ||= c.credential_type === values[1];
        perList.set(key, entry);
      }
      return ok(
        [...perList].map(([list, e]) => ({ list, total: String(e.total), admin: e.admin }))
      );
    }
    let m = /^SELECT 1 FROM "(\w+)" WHERE "(\w+)" = \$1 LIMIT 1/u.exec(text);
    if (m) return ok((this.tables.get(m[1]) ?? []).filter((r) => r[m![2]] === values[0]));
    m = /^SELECT 1 FROM "(\w+)" WHERE "(\w+)" IS DISTINCT FROM \$1/u.exec(text);
    if (m) return ok((this.tables.get(m[1]) ?? []).filter((r) => r[m![2]] !== values[0]));
    m = /^SELECT 1 FROM "(\w+)" WHERE tenant_id=\$1 LIMIT 1/u.exec(text);
    if (m) return ok((this.tables.get(m[1]) ?? []).filter((r) => r.tenant_id === values[0]));
    m = /^INSERT INTO "(\w+)" \(([^)]*)\) VALUES/u.exec(text);
    if (m) {
      const s = ALL.find((entry) => entry.table === m![1])!;
      const row: Row = {};
      s.columns.forEach((column, i) => {
        const raw = values[i];
        row[column] = raw;
      });
      this.tables.set(m[1], [...(this.tables.get(m[1]) ?? []), row]);
      return ok([{ ...row }]);
    }
    m = /^SELECT .* FROM "(\w+)" WHERE "(\w+)"\s*=\s*\$1( LIMIT \$2)?$/su.exec(text);
    if (m) {
      const rows = (this.tables.get(m[1]) ?? []).filter((r) => r[m[2]] === values[0]);
      return ok((m[3] ? rows.slice(0, values[1] as number) : rows).map((r) => ({ ...r })));
    }
    throw new Error(`unhandled sql: ${text.slice(0, 100)}`);
  }
}

const restore = (
  fake: FakePg,
  extension: Record<string, string[]>,
  legacyCompleted: string[] = []
) =>
  restoreVerifiedPostgresFamily({
    backup: backupOf(extension, legacyCompleted),
    family: 'core',
    tenantId: TENANT,
    targetId: TARGET,
    connectionString: 'postgres://x/core',
    clientFactory: fake.factory,
  });
const verify = (fake: FakePg) =>
  verifyPostgresFamilyStagingRows({
    connectionString: 'postgres://x/core',
    targetId: TARGET,
    clientFactory: fake.factory,
  });
const haip = (fake: FakePg) =>
  Object.fromEntries(
    (fake.tables.get('status_lists') ?? []).map((r) => [r.public_id, r.haip_signing_required])
  );

describe('restoring a PostgreSQL backup from before core migration 010', () => {
  it('marks only a list holding an admin credential for HAIP and verifies afterwards', async () => {
    const fake = new FakePg();
    const extension = {
      'core.status_lists': [
        list('admin-list'),
        list('other-list'),
        // 5 slots were issued but only one credential was backed up: not provably complete.
        list('partial-list', ['haip_signing_required'], '1', '5'),
      ],
      'core.issued_credentials': [
        credential('c1', 'admin-list', ADMIN),
        credential('c2', 'other-list', 'https://example.test/other'),
        credential('c3', 'partial-list', 'https://example.test/other'),
      ],
    };
    const receipt = await restore(fake, extension);
    expect(haip(fake)).toEqual({ 'admin-list': '1', 'other-list': '0', 'partial-list': '1' });
    await expect(verify(fake)).resolves.toEqual(receipt);
    // The receipt covers the final flag: lowering it again after the restore is detected.
    fake.tables
      .get('status_lists')!
      .find((r) => r.public_id === 'admin-list')!.haip_signing_required = '0';
    await expect(verify(fake)).rejects.toThrow(INVALID);
  });

  it('keeps the conservative 1 when issued_credentials is not part of the backup', async () => {
    const fake = new FakePg();
    await restore(fake, { 'core.status_lists': [list('plain')] });
    expect(haip(fake)).toEqual({ plain: '1' });
    await expect(verify(fake)).resolves.toBeDefined();
  });

  it('leaves the flag of a current-schema backup as written, except an unmarked admin list', async () => {
    const fake = new FakePg();
    const receipt = await restore(fake, {
      'core.status_lists': [
        list('plain', [], '1'),
        list('admin-list', [], '0'),
        list('zero', [], '0'),
      ],
      'core.issued_credentials': [
        credential('c2', 'plain', 'https://example.test/other', []),
        credential('c1', 'admin-list', ADMIN, []),
      ],
    });
    // 'plain' stays 1 and 'zero' stays 0, but a list holding an admin credential is never 0.
    expect(haip(fake)).toEqual({ plain: '1', 'admin-list': '1', zero: '0' });
    await expect(verify(fake)).resolves.toEqual(receipt);
  });

  describe('a backup completed for being older than migration 010', () => {
    const completed = ['core.credential_issuance_settings', 'admin.admin_coordination_state.users'];
    it('restores old-schema rows', async () => {
      const fake = new FakePg();
      await restore(
        fake,
        {
          'core.status_lists': [list('l1')],
          'core.issued_credentials': [credential('c1', 'l1', 'https://example.test/a')],
        },
        completed
      );
      expect(haip(fake)).toEqual({ l1: '0' });
    });

    it('restores an OAuth client that has the older webauthn_related_origins column', async () => {
      // The column predates migration 010, so it says nothing about the generation of the backup.
      const fake = new FakePg();
      const client = portable('core.oauth_clients', {
        client_id: 'client-1',
        tenant_id: TENANT,
        client_name: 'c',
        redirect_uris: '[]',
        grant_types: '[]',
        response_types: '[]',
        scope: 'openid',
      });
      expect(JSON.parse(client)).toHaveProperty('webauthn_related_origins');
      await restore(
        fake,
        {
          'core.oauth_clients': [client],
          'core.status_lists': [list('l1')],
          'core.issued_credentials': [credential('c1', 'l1', 'https://example.test/a')],
        },
        completed
      );
      expect(haip(fake)).toEqual({ l1: '0' });
    });

    it('rejects rows that carry the 010 columns, as the schema contradicts the completion', async () => {
      const fake = new FakePg();
      await expect(
        restore(fake, { 'core.status_lists': [list('l1', [], '1')] }, completed)
      ).rejects.toThrow();
      // The same rows restore when nothing was completed.
      await restore(new FakePg(), { 'core.status_lists': [list('l1', [], '1')] });
    });
  });

  describe('a backup that really holds the settings dataset', () => {
    const SETTINGS = 'core.credential_issuance_settings';
    it('rejects old-shape credential and status list rows', async () => {
      await expect(
        restore(new FakePg(), { [SETTINGS]: [], 'core.status_lists': [list('l1')] })
      ).rejects.toThrow(INVALID);
      await expect(
        restore(new FakePg(), {
          [SETTINGS]: [],
          'core.status_lists': [list('l1', [])],
          'core.issued_credentials': [credential('c1', 'l1', 'https://example.test/a')],
        })
      ).rejects.toThrow(INVALID);
    });

    it('accepts current rows, and is not affected when settings are not selected', async () => {
      await restore(new FakePg(), { [SETTINGS]: [], 'core.status_lists': [list('l1', [])] });
      await restore(new FakePg(), { 'core.status_lists': [list('l1')] });
    });
  });

  describe('does not trust the HAIP statements', () => {
    const current = {
      'core.status_lists': [list('admin-list', [], '0'), list('other', [], '1')],
      'core.issued_credentials': [
        credential('c1', 'admin-list', ADMIN, []),
        credential('c2', 'other', 'https://example.test/other', []),
      ],
    };
    it('accepts the expected flags of a current-schema backup', async () => {
      const fake = new FakePg();
      await restore(fake, current);
      expect(haip(fake)).toEqual({ 'admin-list': '1', other: '1' });
    });

    it('rejects a restore where the admin correction was not applied', async () => {
      const fake = new FakePg();
      fake.faults.skipRaise = true;
      await expect(restore(fake, current)).rejects.toThrow();
    });

    it('rejects a restore where a normal list was wrongly lowered', async () => {
      const fake = new FakePg();
      fake.faults.raiseAlsoLowers = true;
      await expect(restore(fake, current)).rejects.toThrow();
    });

    it('rejects an old-backup list lowered without complete credential data', async () => {
      const fake = new FakePg();
      fake.faults.lowerIgnoresConditions = true;
      await expect(
        restore(fake, {
          'core.status_lists': [
            list('admin-list'),
            list('partial-list', ['haip_signing_required'], '1', '5'),
          ],
          'core.issued_credentials': [
            credential('c1', 'admin-list', ADMIN),
            credential('c3', 'partial-list', 'https://example.test/other'),
          ],
        })
      ).rejects.toThrow();
    });
  });

  it('rejects a partial set of the added issued_credentials columns', async () => {
    const fake = new FakePg();
    await expect(
      restore(fake, {
        'core.status_lists': [list('plain')],
        'core.issued_credentials': [
          credential(
            'c',
            'plain',
            ADMIN,
            ADDED.filter((column) => column !== 'issuance_mode')
          ),
        ],
      })
    ).rejects.toThrow(INVALID);
  });

  it('rejects a dataset mixing old and current schema rows', async () => {
    const fake = new FakePg();
    await expect(
      restore(fake, {
        'core.status_lists': [list('old'), list('new', [], '1')],
      })
    ).rejects.toThrow(INVALID);
  });

  it('requires credential_issuance_settings to be empty under a receipt that predates it', async () => {
    const fake = new FakePg();
    await restore(fake, { 'core.status_lists': [list('plain')] });
    await expect(verify(fake)).resolves.toBeDefined();
    fake.tables.set('credential_issuance_settings', [{ tenant_id: TENANT }]);
    await expect(verify(fake)).rejects.toThrow(INVALID);
    // Another tenant's row is not this tenant's.
    fake.tables.set('credential_issuance_settings', [{ tenant_id: 'other' }]);
    await expect(verify(fake)).resolves.toBeDefined();
  });
});
