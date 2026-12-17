// The tenant runtime's three SELECT-only roles on real PostgreSQL Core, Admin and PII databases, migrated
// as a fresh install and granted exactly as the bootstrap grants them: every granted table exists
// (a grant naming a missing table fails), each role may SELECT its tables and nothing else, the
// server refuses every write and every other table (migration_metadata included), the start-up
// grant check passes and fails once a right is added, and the Admin preparation rows (CAS writes
// as the owner, reads as the settings reader) behave on PostgreSQL as on D1. Skipped without
// AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  TENANT_RUNTIME_BOOTSTRAP_CONFLICT,
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  readTenantRuntimeConfigKv,
  tenantRuntimeBootstrapPhaseWriteStatement,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { CORE_RUNTIME_PERMISSION_MANIFEST } from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAwsAdminDatabaseAdapter } from '../admin/admin-database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import {
  AWS_END_USER_GRANTS_INVALID,
  AWS_PII_END_USER_GRANTS_INVALID,
  AWS_SETTINGS_READER_GRANTS_INVALID,
  assertAwsFreshEndUserGrantsReady,
} from '../tenant/end-user-grants';
import {
  ADMIN_SETTINGS_READER_TABLES,
  PII_END_USER_TABLES,
  adminSettingsReaderGrantStatements,
  tenantCoreEndUserGrantStatements,
  tenantPiiEndUserGrantStatements,
} from './database';

type Family = 'admin' | 'core' | 'pii';
const FAMILIES: readonly Family[] = ['admin', 'core', 'pii'];
const migrationsOf = (family: Family) =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const REFUSED = /permission denied/u;

async function migrate(url: string, family: Family) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const filename of freshInstallMigrationFiles(await readdir(migrationsOf(family)))) {
      const sql = await readFile(new URL(filename, migrationsOf(family)), 'utf8');
      await client.query(
        `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
      );
    }
  } finally {
    await client.end();
  }
}

(databaseUrl ? describe : describe.skip)('the tenant runtime readers on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const names = Object.fromEntries(
    FAMILIES.map((family) => [family, `authrim_${family}_eu_${suffix}`])
  ) as Record<Family, string>;
  const roles = {
    core: `${names.core}_end_user`,
    admin: `${names.admin}_settings_reader`,
    pii: `${names.pii}_end_user`,
  } as const satisfies Record<Family, string>;
  const grantsOf: Record<Family, () => readonly string[]> = {
    core: () => tenantCoreEndUserGrantStatements(roles.core),
    admin: () => adminSettingsReaderGrantStatements(roles.admin),
    pii: () => tenantPiiEndUserGrantStatements(roles.pii),
  };
  const readable: Record<Family, readonly string[]> = {
    core: CORE_RUNTIME_PERMISSION_MANIFEST.tables,
    admin: ADMIN_SETTINGS_READER_TABLES,
    pii: PII_END_USER_TABLES,
  };
  const password = randomUUID().replaceAll('-', '');
  let master: Pool;
  const owners = {} as Record<Family, Pool>;
  const adapters = {} as Record<Family, DatabaseAdapter & { close(): Promise<void> }>;
  let adminOwner: DatabaseAdapter & { close(): Promise<void> };
  const created: string[] = [];
  const rolesCreated: string[] = [];
  const urlOf = (database: string, user?: string) => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${database}`;
    if (user) {
      url.username = user;
      url.password = password;
    }
    return url.toString();
  };
  const as = async <T>(family: Family, run: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: urlOf(names[family], roles[family]) });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };
  const regrant = async (family: Family) => {
    for (const sql of grantsOf[family]()) await owners[family].query(sql);
  };
  const ready = () =>
    assertAwsFreshEndUserGrantsReady({
      coreEndUser: adapters.core,
      settingsReader: adapters.admin,
      piiEndUser: adapters.pii,
    });

  beforeAll(async () => {
    master = new Pool({ connectionString: databaseUrl, max: 1 });
    for (const family of FAMILIES) {
      await master.query(`CREATE DATABASE "${names[family]}"`);
      created.push(names[family]);
      await migrate(urlOf(names[family]), family);
      owners[family] = new Pool({ connectionString: urlOf(names[family]), max: 1 });
      await master.query(`CREATE ROLE "${roles[family]}" LOGIN PASSWORD '${password}'`);
      rolesCreated.push(roles[family]);
      await master.query(`GRANT CONNECT ON DATABASE "${names[family]}" TO "${roles[family]}"`);
      // A grant naming a table the migrations do not create fails here.
      await regrant(family);
      adapters[family] = createAwsAdminDatabaseAdapter(urlOf(names[family], roles[family]));
    }
    adminOwner = createAwsAdminDatabaseAdapter(urlOf(names.admin));
  }, 180_000);

  afterAll(async () => {
    await Promise.allSettled(
      [...Object.values(adapters), ...(adminOwner ? [adminOwner] : [])].map((adapter) =>
        adapter.close()
      )
    );
    await Promise.allSettled(Object.values(owners).map((pool) => pool.end()));
    if (master) {
      for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
      for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
      await master.end();
    }
  });

  it('lets each role SELECT its tables and refuses every write on them', async () => {
    for (const family of FAMILIES) {
      // A column per table, from the owner, for the UPDATE probes.
      const columns = await owners[family].query<{ table_name: string; column_name: string }>(
        `SELECT CAST(table_name AS TEXT) AS table_name,
                MIN(CAST(column_name AS TEXT)) AS column_name
           FROM information_schema.columns
          WHERE table_schema = 'public' GROUP BY table_name`
      );
      const columnOf = new Map(columns.rows.map((row) => [row.table_name, row.column_name]));
      await as(family, async (client) => {
        for (const table of readable[family]) {
          await client.query(`SELECT 1 FROM "${table}" LIMIT 1`);
          const column = columnOf.get(table);
          expect(column, table).toBeDefined();
          for (const sql of [
            `INSERT INTO "${table}" DEFAULT VALUES`,
            `UPDATE "${table}" SET "${column}" = "${column}" WHERE false`,
            `DELETE FROM "${table}" WHERE false`,
            `TRUNCATE "${table}"`,
          ])
            await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
        }
      });
    }
  });

  it('refuses every other table of each database, migration_metadata included', async () => {
    for (const family of FAMILIES) {
      const tables = await owners[family].query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`
      );
      const all = tables.rows.map((row) => row.name);
      for (const table of readable[family]) expect(all).toContain(table);
      expect(all).toContain('migration_metadata');
      const others = all.filter((name) => !readable[family].includes(name));
      if (family === 'admin') expect(others.length).toBeGreaterThan(10);
      await as(family, async (client) => {
        for (const table of others)
          await expect(client.query(`SELECT 1 FROM "${table}" LIMIT 1`), table).rejects.toThrow(
            REFUSED
          );
        await expect(client.query('CREATE TABLE reader_probe (id text)')).rejects.toThrow(REFUSED);
      });
    }
  });

  it('refuses the PII role another PII table, another schema, and another database', async () => {
    const piiTables = await owners.pii.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`
    );
    const others = piiTables.rows
      .map((row) => row.name)
      .filter((name) => !PII_END_USER_TABLES.some((table) => table === name));
    // The PII audit, outbox, tombstone and screen-response tables are among them.
    for (const table of ['pii_audit_events', 'pii_erasure_tombstones', 'screen_responses'])
      expect(others).toContain(table);
    await owners.pii.query('CREATE SCHEMA other_schema');
    await owners.pii.query('CREATE TABLE other_schema.account_pii_records (id text)');
    try {
      await as('pii', async (client) => {
        for (const table of others)
          await expect(client.query(`SELECT 1 FROM "${table}" LIMIT 1`), table).rejects.toThrow(
            REFUSED
          );
        await expect(
          client.query('SELECT 1 FROM other_schema.account_pii_records')
        ).rejects.toThrow(REFUSED);
      });
    } finally {
      await owners.pii.query('DROP SCHEMA other_schema CASCADE');
    }
    // No CONNECT to the Core or Admin database (the bootstrap revokes PUBLIC's on every database
    // it creates; do the same here, so only a grant to the role itself could open one).
    for (const database of [names.core, names.admin]) {
      await master.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
      const client = new Client({ connectionString: urlOf(database, roles.pii) });
      await expect(client.connect(), database).rejects.toThrow(REFUSED);
      await client.end().catch(() => undefined);
    }
  });

  it('passes the start-up grant check, and fails it once either role holds more', async () => {
    await expect(ready()).resolves.toBeUndefined();
    await owners.admin.query(`GRANT INSERT ON settings_documents TO "${roles.admin}"`);
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await regrant('admin');
    await expect(ready()).resolves.toBeUndefined();
    await owners.admin.query(`GRANT SELECT ON admin_users TO "${roles.admin}"`);
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await regrant('admin');
    await owners.core.query(`GRANT SELECT ON migration_metadata TO "${roles.core}"`);
    await expect(ready()).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await regrant('core');
    await owners.core.query(`GRANT UPDATE (client_name) ON oauth_clients TO "${roles.core}"`);
    await expect(ready()).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    // Re-applying the grants (as every initialise does) converges.
    await regrant('core');
    await expect(ready()).resolves.toBeUndefined();
    // A role that lost a right is not ready either.
    await owners.admin.query(`REVOKE SELECT ON admin_coordination_state FROM "${roles.admin}"`);
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await regrant('admin');
    await expect(ready()).resolves.toBeUndefined();
    // The PII role: a write, another PII table, the migration ledger, a missing table.
    await owners.pii.query(`GRANT INSERT ON account_pii_records TO "${roles.pii}"`);
    await expect(ready()).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
    await regrant('pii');
    await owners.pii.query(`GRANT SELECT ON pii_audit_events TO "${roles.pii}"`);
    await expect(ready()).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
    await regrant('pii');
    await owners.pii.query(`GRANT SELECT ON migration_metadata TO "${roles.pii}"`);
    await expect(ready()).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
    await regrant('pii');
    await owners.pii.query(`REVOKE SELECT ON linked_identities FROM "${roles.pii}"`);
    await expect(ready()).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
    await regrant('pii');
    await expect(ready()).resolves.toBeUndefined();
  });

  it('fails the start-up grant check on grant options, PUBLIC rights and default privileges', async () => {
    await expect(ready()).resolves.toBeUndefined();
    // A right the role could pass on.
    await owners.admin.query(
      `GRANT SELECT ON settings_documents TO "${roles.admin}" WITH GRANT OPTION`
    );
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await regrant('admin');
    await expect(ready()).resolves.toBeUndefined();
    // A right granted to PUBLIC is the role's too: on a listed table, and on the migration ledger.
    await owners.admin.query('GRANT INSERT ON settings_documents TO PUBLIC');
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await owners.admin.query('REVOKE INSERT ON settings_documents FROM PUBLIC');
    await expect(ready()).resolves.toBeUndefined();
    await owners.core.query('GRANT SELECT ON migration_metadata TO PUBLIC');
    await expect(ready()).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await owners.core.query('REVOKE SELECT ON migration_metadata FROM PUBLIC');
    await expect(ready()).resolves.toBeUndefined();
    // Default privileges on relations created later, to PUBLIC or to the role itself.
    await owners.core.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC'
    );
    await expect(ready()).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await owners.core.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC'
    );
    await expect(ready()).resolves.toBeUndefined();
    await owners.admin.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT INSERT ON TABLES TO "${roles.admin}"`
    );
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await owners.admin.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE INSERT ON TABLES FROM "${roles.admin}"`
    );
    await expect(ready()).resolves.toBeUndefined();
  });

  it('fails the start-up grant check on MAINTAIN (PostgreSQL 17 on)', async () => {
    const version = await owners.core.query<{ version: string }>(
      "SELECT current_setting('server_version_num') AS version"
    );
    // MAINTAIN does not exist before PostgreSQL 17: nothing to grant there.
    if (Number(version.rows[0]?.version) < 170000) return;
    await expect(ready()).resolves.toBeUndefined();
    await owners.admin.query(`GRANT MAINTAIN ON settings_documents TO "${roles.admin}"`);
    await expect(ready()).rejects.toThrow(AWS_SETTINGS_READER_GRANTS_INVALID);
    await regrant('admin');
    await expect(ready()).resolves.toBeUndefined();
    await owners.core.query(`GRANT MAINTAIN ON migration_metadata TO "${roles.core}"`);
    await expect(ready()).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
    await regrant('core');
    await expect(ready()).resolves.toBeUndefined();
  });

  it('writes the preparation rows with CAS as the owner, and reads them as the settings reader', async () => {
    const tenantId = `t_${suffix}`;
    const prepared = { formatVersion: 1 as const, preparedAt: 1_000, surfaceStage: 'A' };
    const first = () =>
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId,
        phase: 'prepared',
        value: prepared,
        now: 1_000,
        expectedVersion: null,
      });
    await commitTenantRuntimeBootstrapWrites(adminOwner, {
      writes: [
        first(),
        tenantRuntimeConfigKvWriteStatement({
          tenantId,
          key: 'region_shard_config:default',
          value: { version: 2 },
          now: 1_000,
          expectedVersion: null,
        }),
      ],
    });
    await expect(
      commitTenantRuntimeBootstrapWrites(adminOwner, { writes: [first()] })
    ).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
    const stale = commitTenantRuntimeBootstrapWrites(adminOwner, {
      writes: [
        tenantRuntimeConfigKvWriteStatement({
          tenantId,
          key: 'region_shard_config:default',
          value: { version: 3 },
          now: 2_000,
          expectedVersion: 1,
        }),
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId,
          phase: 'enabled',
          value: { ...prepared, enabledAt: 2_000 },
          now: 2_000,
          expectedVersion: 9,
        }),
      ],
    });
    await expect(stale).rejects.toThrow(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
    // The reader sees the committed rows only: the stale batch rolled back as a whole.
    await expect(readTenantRuntimeBootstrapPhase(adapters.admin, tenantId)).resolves.toEqual({
      tenantId,
      phase: 'prepared',
      value: prepared,
      version: 1,
      updatedAt: 1_000,
    });
    await expect(
      readTenantRuntimeConfigKv(adapters.admin, tenantId, 'region_shard_config:default')
    ).resolves.toMatchObject({ value: { version: 2 }, version: 1 });
    await commitTenantRuntimeBootstrapWrites(adminOwner, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId,
          phase: 'enabled',
          value: { ...prepared, enabledAt: 2_000 },
          now: 2_000,
          expectedVersion: 1,
        }),
      ],
    });
    await expect(readTenantRuntimeBootstrapPhase(adapters.admin, tenantId)).resolves.toMatchObject({
      phase: 'enabled',
      version: 2,
    });
    // The settings reader cannot write them.
    await expect(
      commitTenantRuntimeBootstrapWrites(adapters.admin, {
        writes: [
          tenantRuntimeBootstrapPhaseWriteStatement({
            tenantId,
            phase: 'enabled',
            value: { ...prepared, enabledAt: 3_000 },
            now: 3_000,
            expectedVersion: 2,
          }),
        ],
      })
    ).rejects.toThrow(REFUSED);
  });
});
