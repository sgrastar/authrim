// The account directory read port (RuntimeDataPorts.accountDirectory) on a real PostgreSQL with the
// core and pii migration streams: keyset pages, tenant scoping on one shared store, BIGINT values
// read back as numbers, exact search, the contacts of a page of user ids, and the tenant's account
// stores as the RBAC tallies read them. Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { PostgresAdapter } from '../../../ar-lib-core/src/db/adapters/postgres-adapter';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { countGroupMembers } from '../../../ar-lib-core/src/services/tenant-rbac-directory';
import {
  createLookupBlindIndex,
  type LookupIdentifierRow,
} from '@authrim/ar-lib-core/services/lookup-directory/index';
import type { RuntimeAccountDirectoryReadPort } from '@authrim/ar-lib-core/types/runtime-data-ports';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsRuntimeDataPorts } from '../data-runtime';
import { dropTestDatabase } from './postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const READ_KEY = { generation: 1, secret: 'lookup-secret-with-at-least-thirty-two-bytes' };
const ROUTE = {
  schemaVersion: 1,
  accountRouteGeneration: 1,
  residencyPolicyId: 'default',
  targets: [
    {
      dataRole: 'tenant_core/users',
      residencyPartition: 'global',
      shardId: 'core-1',
      bindingRef: 'TEST_CORE',
      requiredBindingRouteGeneration: 1,
    },
    {
      dataRole: 'tenant_pii',
      residencyPartition: 'global',
      shardId: 'pii-1',
      bindingRef: 'TEST_PII',
      requiredBindingRouteGeneration: 1,
    },
  ],
};

interface SeedAccount {
  tenantId: string;
  userId: string;
  createdAt: number;
  lifecycleState?: string;
  publication?: string;
  email?: string;
}

const ACCOUNTS: SeedAccount[] = [
  { tenantId: 'tenant-a', userId: 'a-1', createdAt: 1_700_000_001_000, email: 'a1@example.test' },
  { tenantId: 'tenant-a', userId: 'a-2', createdAt: 1_700_000_003_000, lifecycleState: 'locked' },
  { tenantId: 'tenant-a', userId: 'a-3', createdAt: 1_700_000_002_000 },
  { tenantId: 'tenant-a', userId: 'a-4', createdAt: 1_700_000_002_000 },
  { tenantId: 'tenant-a', userId: 'a-5', createdAt: 1_700_000_004_000, lifecycleState: 'deleting' },
  { tenantId: 'tenant-a', userId: 'a-6', createdAt: 1_700_000_005_000, publication: 'pending' },
  // Newer than every tenant-a account in the same store: never listed for tenant-a.
  { tenantId: 'tenant-b', userId: 'b-1', createdAt: 1_700_000_009_000, email: 'b1@example.test' },
];

function dbUrl(name: string): string {
  if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL required');
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function migrate(db: Client, directory: URL): Promise<void> {
  for (const file of freshInstallMigrationFiles(await readdir(directory))) {
    await db.query('SET search_path TO public');
    await db.query(
      renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
    );
  }
  await db.query('SET search_path TO public');
}

async function lookupRow(
  tenantId: string,
  accountId: string,
  kind: 'account_id' | 'email_exact',
  identifier: string
): Promise<LookupIdentifierRow> {
  const index = await createLookupBlindIndex(kind, identifier, READ_KEY);
  return {
    virtual_bucket: index.virtualBucket,
    index_kind: index.indexKind,
    normalization_version: index.normalizationVersion,
    hmac_key_generation: index.hmacKeyGeneration,
    identifier_blind_digest: index.digest,
    tenant_id: tenantId,
    account_id: accountId,
    route_schema_version: 1,
    account_route_generation: 1,
    required_binding_route_generation: 1,
    residency_policy_id: 'default',
    route_projection_json: JSON.stringify(ROUTE),
    tenant_lifecycle_state: 'active',
    runtime_route_status: 'active',
    lifecycle_state: 'active',
  };
}

(databaseUrl ? describe : describe.skip)('AWS account directory port on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '');
  const names = [`aws_dir_core_${suffix}`, `aws_dir_pii_${suffix}`];
  let admin: Client;
  let created = 0;
  let corePool: Pool;
  let piiPool: Pool;
  const directories = new Map<string, RuntimeAccountDirectoryReadPort>();

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    for (const name of names) {
      await admin.query(`CREATE DATABASE "${name}"`);
      created += 1;
    }
    const core = new Client({ connectionString: dbUrl(names[0]) });
    const pii = new Client({ connectionString: dbUrl(names[1]) });
    await core.connect();
    await pii.connect();
    try {
      await migrate(core, new URL('../../../../migrations/core/postgresql/', import.meta.url));
      await migrate(pii, new URL('../../../../migrations/pii/postgresql/', import.meta.url));
      for (const account of ACCOUNTS) {
        await core.query(
          `INSERT INTO identity_accounts
             (id,tenant_id,account_type,lifecycle_state,user_id,directory_publication_state,
              registration_state,account_route_generation,created_at,updated_at)
           VALUES ($1,$2,'user',$3,$4,$5,'registered',1,$6,$6)`,
          [
            `account:${account.userId}`,
            account.tenantId,
            account.lifecycleState ?? 'active',
            account.userId,
            account.publication ?? 'active',
            account.createdAt,
          ]
        );
        await pii.query(
          `INSERT INTO account_pii_records
             (tenant_id,account_id,user_id,subject_id,lifecycle_state,email,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'active',$5,$6,$6)`,
          [
            account.tenantId,
            `account:${account.userId}`,
            account.userId,
            `subject:${account.userId}`,
            account.email ?? `${account.userId}@example.test`,
            account.createdAt,
          ]
        );
      }
      // Group memberships of both tenants in the one shared store (the table has no foreign key).
      for (const [id, tenantId, groupId, subjectId] of [
        ['gm-1', 'tenant-a', 'grp-1', 'a-1'],
        ['gm-2', 'tenant-a', 'grp-1', 'a-3'],
        ['gm-3', 'tenant-a', 'grp-2', 'a-3'],
        ['gm-4', 'tenant-b', 'grp-1', 'b-1'],
      ]) {
        await core.query(
          `INSERT INTO group_memberships
             (id,tenant_id,group_id,subject_id,assignment_source,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'manual',$5,$5)`,
          [id, tenantId, groupId, subjectId, 1_700_000_000]
        );
      }
    } finally {
      await core.end();
      await pii.end();
    }
    // No int8 type parser: BIGINT columns arrive as strings, as from the runtime pools.
    corePool = new Pool({ connectionString: dbUrl(names[0]), max: 2 });
    piiPool = new Pool({ connectionString: dbUrl(names[1]), max: 2 });
    const coreAdapter = new PostgresAdapter({
      connectionString: dbUrl(names[0]),
      clientFactory: () => corePool,
    });
    const piiAdapter = new PostgresAdapter({
      connectionString: dbUrl(names[1]),
      clientFactory: () => piiPool,
    });
    for (const tenantId of ['tenant-a', 'tenant-b']) {
      const accounts = ACCOUNTS.filter((account) => account.tenantId === tenantId);
      const lookupRows: LookupIdentifierRow[] = [];
      for (const account of accounts) {
        const accountId = `account:${account.userId}`;
        lookupRows.push(await lookupRow(tenantId, accountId, 'account_id', accountId));
        if (account.email) {
          lookupRows.push(await lookupRow(tenantId, accountId, 'email_exact', account.email));
        }
      }
      const directory = createAwsRuntimeDataPorts([
        {
          tenantId,
          allocationScope: 'shared_pool',
          metadataCoreDb: coreAdapter,
          accountCoreByBindingRef: { TEST_CORE: coreAdapter },
          accountPiiByBindingRef: { TEST_PII: piiAdapter },
          lookupRows,
          coreAccountRouteGenerations: Object.fromEntries(
            accounts.map((account) => [`account:${account.userId}`, 1])
          ),
          lookupReadKeys: [READ_KEY],
        },
      ]).accountDirectory;
      if (!directory) throw new Error('directory port missing');
      directories.set(tenantId, directory);
    }
  }, 120_000);

  function directoryFor(tenantId: string): RuntimeAccountDirectoryReadPort {
    const directory = directories.get(tenantId);
    if (!directory) throw new Error('directory port missing');
    return directory;
  }

  afterAll(async () => {
    await corePool?.end();
    await piiPool?.end();
    if (admin) {
      for (const name of names.slice(0, created)) {
        await dropTestDatabase(admin, name, { ifExists: true });
      }
      await admin.end();
    }
  });

  it('pages tenant-a newest first by keyset, with numbers, and never shows tenant-b', async () => {
    const directory = directoryFor('tenant-a');
    const seen: Array<[string, number, string]> = [];
    let after: { createdAt: number; id: string } | null = null;
    for (let page = 0; page < 5; page += 1) {
      const result = await directory.listAdminUsers({ tenantId: 'tenant-a', limit: 2, after });
      for (const entry of result.entries) {
        expect(entry.tenantId).toBe('tenant-a');
        expect(typeof entry.createdAt).toBe('number');
        seen.push([entry.id, entry.createdAt, entry.lifecycleState]);
      }
      if (!result.hasMore) break;
      const last = result.entries[result.entries.length - 1];
      after = { createdAt: last.createdAt, id: last.id };
    }
    expect(seen.map(([id]) => id)).toHaveLength(4);
    expect(seen[0]).toEqual(['account:a-2', 1_700_000_003_000, 'locked']);
    expect(new Set(seen.slice(1, 3).map(([id]) => id))).toEqual(
      new Set(['account:a-3', 'account:a-4'])
    );
    expect(seen[3]).toEqual(['account:a-1', 1_700_000_001_000, 'active']);
  });

  it('finds by email and by user id within the tenant only', async () => {
    const a = directoryFor('tenant-a');
    await expect(
      a.findAdminUser({ tenantId: 'tenant-a', identifier: 'a1@example.test' })
    ).resolves.toMatchObject([{ id: 'account:a-1', createdAt: 1_700_000_001_000 }]);
    await expect(
      a.findAdminUser({ tenantId: 'tenant-a', identifier: 'a-2' })
    ).resolves.toMatchObject([{ id: 'account:a-2', lifecycleState: 'locked' }]);
    await expect(a.findAdminUser({ tenantId: 'tenant-a', identifier: 'a-5' })).resolves.toEqual([]);
    await expect(a.findAdminUser({ tenantId: 'tenant-a', identifier: 'b-1' })).resolves.toEqual([]);
    await expect(
      a.findAdminUser({ tenantId: 'tenant-a', identifier: 'b1@example.test' })
    ).resolves.toEqual([]);
    await expect(
      a.listAdminUsers({ tenantId: 'tenant-b', limit: 10, after: null })
    ).rejects.toThrow('aws_data_tenant_not_found');
    const b = directoryFor('tenant-b');
    await expect(
      b.listAdminUsers({ tenantId: 'tenant-b', limit: 10, after: null })
    ).resolves.toMatchObject({ entries: [{ id: 'account:b-1' }], hasMore: false });
  });

  it('finds the contacts of a page of user ids in the admin view of the tenant only', async () => {
    const a = directoryFor('tenant-a');
    const found = await a.findAdminContacts({
      tenantId: 'tenant-a',
      userIds: ['a-1', 'a-2', 'a-5', 'a-6', 'b-1', 'nobody'],
    });
    expect(
      found
        .map((entry) => [entry.id, entry.tenantId, entry.lifecycleState, entry.createdAt])
        .sort(([left], [right]) => String(left).localeCompare(String(right)))
    ).toEqual([
      ['account:a-1', 'tenant-a', 'active', 1_700_000_001_000],
      ['account:a-2', 'tenant-a', 'locked', 1_700_000_003_000],
    ]);
    await expect(a.findAdminContacts({ tenantId: 'tenant-b', userIds: ['b-1'] })).rejects.toThrow(
      'aws_data_tenant_not_found'
    );
    await expect(
      directoryFor('tenant-b').findAdminContacts({ tenantId: 'tenant-b', userIds: ['b-1', 'a-1'] })
    ).resolves.toMatchObject([{ id: 'account:b-1', tenantId: 'tenant-b' }]);
  });

  it("names the tenant's account store, whose group member counts are the tenant's own", async () => {
    const stores = await directoryFor('tenant-a').listAccountStores({ tenantId: 'tenant-a' });
    expect(
      stores.map(({ coreBindingRef, piiBindingRef }) => [coreBindingRef, piiBindingRef])
    ).toEqual([['TEST_CORE', 'TEST_PII']]);
    // COUNT(DISTINCT ...) arrives as a string from node-pg; the tally reads it as a number.
    const counts = await countGroupMembers(
      stores.map(({ coreDb }) => coreDb as PostgresAdapter),
      'tenant-a',
      ['grp-1', 'grp-2'],
      1_700_000_100
    );
    expect(Object.fromEntries(counts)).toEqual({ 'grp-1': 2, 'grp-2': 1 });
  });
});
