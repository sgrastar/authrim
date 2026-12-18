// The identity mapping ports on a real PostgreSQL Admin database, migrated as a fresh install,
// each under a role holding exactly the column rights identity-mapping-grant-columns.ts lists:
// every read and the failure count succeed, give the answers the SQLite stand-in gives for the
// same rows, and the server refuses every column and statement outside those rights.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAwsAdminDatabaseAdapter } from '../admin/admin-database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { IDENTITY_MAPPING_READER_SELECT_COLUMNS } from './identity-mapping-grant-columns';
import {
  adminIdentityMappingReaderGrantStatements,
  adminIdentityMappingReviewWriterGrantStatements,
  TENANT_MAPPING_READER_SUFFIX,
  TENANT_MAPPING_REVIEW_SUFFIX,
} from '../maintenance/database';
import {
  createAwsIdentityMappingReadPorts,
  createAwsIdentityMappingReviewWritePorts,
} from './identity-mapping-ports';

type SQLInputValue = null | number | bigint | string | Uint8Array;
interface SQLiteDatabase {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...params: SQLInputValue[]): { changes: number | bigint };
    get(...params: SQLInputValue[]): unknown;
    all(...params: SQLInputValue[]): unknown[];
  };
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (
    filename: string,
    options?: { enableForeignKeyConstraints?: boolean }
  ) => SQLiteDatabase;
};
/** The Admin seeding helpers the shared mapping tests use (loaded at run time, untyped here). */
interface MappingSeeds {
  seedMapping(
    db: SQLiteDatabase,
    input: { owner: string; id: string; scope?: unknown; profiles?: string[] }
  ): void;
  seedDestinationProfile(db: SQLiteDatabase, input: { owner: string; id: string }): void;
}
const FIXTURE = '../../../ar-lib-core/src/services/__tests__/identity-mapping-sqlite-fixture';
const loadSeeds = (): Promise<MappingSeeds> =>
  import(/* @vite-ignore */ new URL(`${FIXTURE}.ts`, import.meta.url).href);

const TENANT = 'default';
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const REFUSED = /permission denied/u;
/** In foreign key order. */
const SEEDED_TABLES = [
  'schema_catalogs',
  'schema_catalog_versions',
  'field_mapping_sets',
  'field_mapping_versions',
  'mapping_profiles',
  'mapping_profile_versions',
] as const;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * The mapping rows the SQLite fixture seeds, from the D1 stream (the schemas are 1:1). Rows the
 * migrations themselves insert (the built-in schema catalogue versions) are left out: the
 * PostgreSQL migrations insert the same rows.
 */
async function fixtureRows(): Promise<Record<string, Record<string, unknown>[]>> {
  const { seedMapping, seedDestinationProfile } = await loadSeeds();
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (const sql of readCurrentStreamSql(resolve(__dirname, '../../../../migrations/admin/d1/')))
    db.exec(sql);
  const all = (table: string) =>
    db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  const migrated = new Map(
    SEEDED_TABLES.map((table) => [table, new Set(all(table).map((row) => JSON.stringify(row)))])
  );
  seedMapping(db, { owner: TENANT, id: 'own' });
  seedDestinationProfile(db, { owner: TENANT, id: 'profile-own' });
  seedMapping(db, { owner: 'platform', id: 'plat' });
  seedDestinationProfile(db, { owner: 'platform', id: 'profile-plat' });
  // A Resource Server `rs-1` owning a profile, and an introspection mapping releasing into it.
  db.prepare(
    `INSERT INTO mapping_profiles (
       id, tenant_id, profile_kind, profile_type, profile_key, display_name, owner_scope_type,
       owner_scope_id, lifecycle_state, active_version_id, created_at, updated_at
     ) VALUES ('rs-profile', ?, 'destination', 'resource_server', 'key-rs', 'RS', 'client',
               'rs-1', 'active', 'rs-profile-v1', 1, 1)`
  ).run(TENANT);
  db.prepare(
    `INSERT INTO mapping_profile_versions (
       id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
       schema_json, details_json, created_at, updated_at
     ) VALUES ('rs-profile-v1', ?, 'destination_version', 'rs-profile', 'v1', 'active', 'hash',
               ?, '{}', 1, 1)`
  ).run(
    TENANT,
    JSON.stringify({
      destinationType: 'resource_server',
      claims: [{ claimName: 'active', required: true }, { claimName: 'email' }],
    })
  );
  seedMapping(db, {
    owner: TENANT,
    id: 'introspection',
    scope: { protocol: 'introspection', role: 'authorization_server', clientId: 'rs-1' },
    profiles: ['rs-profile'],
  });
  const rows = Object.fromEntries(
    SEEDED_TABLES.map((table) => [
      table,
      all(table).filter((row) => !migrated.get(table)?.has(JSON.stringify(row))),
    ])
  );
  db.close();
  return rows;
}

(databaseUrl ? describe : describe.skip)('identity mapping ports on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const database = `authrim_admin_im_${suffix}`;
  // Named and granted as the database initialization names and grants them.
  const reader = `${database}${TENANT_MAPPING_READER_SUFFIX}`;
  const writer = `${database}${TENANT_MAPPING_REVIEW_SUFFIX}`;
  const password = randomUUID().replaceAll('-', '');
  let master: Pool;
  let owner: Pool;
  let readerDb: DatabaseAdapter & { close(): Promise<void> };
  let writerDb: DatabaseAdapter & { close(): Promise<void> };
  const urlOf = (user?: string) => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${database}`;
    if (user) {
      url.username = user;
      url.password = password;
    }
    return url.toString();
  };
  const as = async <T>(role: string, run: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: urlOf(role) });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    // A longer name would be cut to 63 characters by the server, and the role would not be the one
    // the test connects as.
    for (const role of [reader, writer]) expect(role.length).toBeLessThanOrEqual(63);
    master = new Pool({ connectionString: databaseUrl, max: 1 });
    await master.query(`CREATE DATABASE ${quote(database)}`);
    const migrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
    const migrator = new Client({ connectionString: urlOf() });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(migrations))) {
        const sql = await readFile(new URL(filename, migrations), 'utf8');
        await migrator.query(
          `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
        );
      }
    } finally {
      await migrator.end();
    }
    owner = new Pool({ connectionString: urlOf(), max: 1 });
    for (const [table, rows] of Object.entries(await fixtureRows())) {
      for (const row of rows) {
        const columns = Object.keys(row);
        await owner.query(
          `INSERT INTO public.${table} (${columns.map(quote).join(', ')})
           VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
          columns.map((column) => row[column])
        );
      }
    }
    await owner.query(
      `INSERT INTO public.mapped_identifiers
         (id, tenant_id, record_kind, scope_name, audience, account_id, identifier_value,
          exception_action, salt_name, created_at, updated_at)
       VALUES ('a', $1, 'stored_value', 'kept', 'client-a', 'acct-1', 'KEPT', NULL, NULL, 1, 1),
              ('b', $1, 'source_value', 'staff', NULL, 'acct-1', 'E-1', NULL, NULL, 1, 1),
              ('c', $1, 'exception', 'list', '*', 'acct-1', NULL, 'block', NULL, 1, 1)`,
      [TENANT]
    );
    for (const [role, grants] of [
      [reader, adminIdentityMappingReaderGrantStatements(reader)],
      [writer, adminIdentityMappingReviewWriterGrantStatements(writer)],
    ] as const) {
      await master.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD '${password}'`);
      await master.query(`GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(role)}`);
      for (const sql of grants) await owner.query(sql);
    }
    readerDb = createAwsAdminDatabaseAdapter(urlOf(reader));
    writerDb = createAwsAdminDatabaseAdapter(urlOf(writer));
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled([readerDb?.close(), writerDb?.close(), owner?.end()]);
    if (master) {
      await dropTestDatabase(master, database, { ifExists: true });
      for (const role of [reader, writer]) await master.query(`DROP ROLE IF EXISTS ${quote(role)}`);
      await master.end();
    }
  });

  it('reads every mapping input under the reader role alone', async () => {
    const ports = createAwsIdentityMappingReadPorts({ tenantId: TENANT, reader: readerDb });
    for (const [setId, tier] of [
      ['set-own', 'tenant_default'],
      ['set-plat', 'platform_default'],
    ] as const) {
      const binding = await ports.loadBinding({ tenantId: TENANT, setId, tier });
      expect(binding.fieldMappingSetId).toBe(setId);
      expect(binding.destinationProfileIds).toHaveLength(1);
    }
    await expect(
      ports.loadDestinationProfile({ tenantId: 'platform', profileId: 'profile-plat' })
    ).resolves.toMatchObject({ destinationType: 'oidc', profileId: 'profile-plat' });
    await expect(
      ports.lookupStoredIdentifier({
        tenantId: TENANT,
        store: 'kept',
        audience: 'client-a',
        accountId: 'acct-1',
      })
    ).resolves.toBe('KEPT');
    await expect(
      ports.lookupSourceValue({ tenantId: TENANT, source: 'staff', accountId: 'acct-1' })
    ).resolves.toBe('E-1');
    await expect(
      ports.lookupException({ tenantId: TENANT, list: 'list', accountId: 'acct-1', audience: 'x' })
    ).resolves.toEqual({ action: 'block' });
  });

  it("reads a Resource Server's profile and introspection mapping under the reader role alone", async () => {
    const ports = createAwsIdentityMappingReadPorts({ tenantId: TENANT, reader: readerDb });
    await expect(
      ports.loadResourceServerProfile!({ tenantId: TENANT, resourceServerId: 'rs-1' })
    ).resolves.toMatchObject({
      profileId: 'rs-profile',
      profileVersionId: 'rs-profile-v1',
      destinationType: 'resource_server',
      fields: [
        expect.objectContaining({ key: 'active' }),
        expect.objectContaining({ key: 'email' }),
      ],
    });
    await expect(
      ports.loadResourceServerProfile!({ tenantId: TENANT, resourceServerId: 'rs-2' })
    ).resolves.toBeNull();
    const binding = await ports.loadIntrospectionBinding!({
      tenantId: TENANT,
      resourceServerId: 'rs-1',
      destinationProfileId: 'rs-profile',
    });
    expect(binding).toMatchObject({
      fieldMappingSetId: 'set-introspection',
      destinationProfileIds: ['rs-profile'],
    });
    await expect(
      ports.loadIntrospectionBinding!({
        tenantId: TENANT,
        resourceServerId: 'rs-2',
        destinationProfileId: 'rs-profile',
      })
    ).resolves.toBeNull();
  });

  it('counts a failure under the review writer role alone', async () => {
    const ports = createAwsIdentityMappingReviewWritePorts({ tenantId: TENANT, writer: writerDb });
    const failure = { tenantId: TENANT, clientId: 'client-a', code: 'set_missing' };
    await ports.recordFailure({ ...failure, now: 1_000 });
    await ports.recordFailure({ ...failure, now: 2_000 });
    const { rows } = await owner.query<{
      occurrence_count: string;
      first_at: string;
      last_at: string;
    }>('SELECT occurrence_count, first_at, last_at FROM public.identity_mapping_reviews');
    expect(rows.map((row) => ({ ...row, occurrence_count: Number(row.occurrence_count) }))).toEqual(
      [{ occurrence_count: 2, first_at: '1000', last_at: '2000' }]
    );
  });

  it('refuses the reader every column and statement outside its rights', async () => {
    const { rows } = await owner.query<{ table_name: string; column_name: string }>(
      `SELECT CAST(table_name AS TEXT) AS table_name, CAST(column_name AS TEXT) AS column_name
         FROM information_schema.columns WHERE table_schema = 'public'`
    );
    const granted = IDENTITY_MAPPING_READER_SELECT_COLUMNS as Record<string, readonly string[]>;
    await as(reader, async (client) => {
      for (const { table_name: table, column_name: column } of rows) {
        const allowed = granted[table]?.includes(column) ?? false;
        const probe = client.query(`SELECT ${quote(column)} FROM public.${table} LIMIT 0`);
        if (allowed) await expect(probe).resolves.toBeDefined();
        else await expect(probe).rejects.toThrow(REFUSED);
      }
      for (const table of Object.keys(granted)) {
        await expect(client.query(`DELETE FROM public.${table}`)).rejects.toThrow(REFUSED);
        await expect(
          client.query(`UPDATE public.${table} SET tenant_id = tenant_id`)
        ).rejects.toThrow(REFUSED);
      }
      await expect(client.query('SELECT 1 FROM public.migration_metadata')).rejects.toThrow(
        REFUSED
      );
    });
  });

  it('refuses the review writer everything but its one table and columns', async () => {
    await as(writer, async (client) => {
      await expect(
        client.query('SELECT label FROM public.identity_mapping_reviews LIMIT 0')
      ).rejects.toThrow(REFUSED);
      await expect(client.query('DELETE FROM public.identity_mapping_reviews')).rejects.toThrow(
        REFUSED
      );
      await expect(
        client.query("UPDATE public.identity_mapping_reviews SET status = 'closed'")
      ).rejects.toThrow(REFUSED);
      await expect(
        client.query('SELECT id FROM public.mapped_identifiers LIMIT 0')
      ).rejects.toThrow(REFUSED);
    });
  });
});
