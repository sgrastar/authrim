// The tenant runtime's five roles on real PostgreSQL Core, Admin, PII and Lookup databases, migrated
// as a fresh install and granted exactly as the bootstrap grants them: every granted table exists
// (a grant naming a missing table fails), each role may SELECT its tables and write exactly its
// listed writes, the server refuses every other write and every other table (migration_metadata
// included), the start-up grant check passes and fails once a right is added or lost, and the
// Admin preparation rows (CAS writes as the owner, reads as the settings reader) behave on
// PostgreSQL as on D1. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  consumeEnrolmentLink,
  deriveEnrolmentPasskeyId,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  markAccountDirectoryPublicationReady,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  TENANT_RUNTIME_BOOTSTRAP_CONFLICT,
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  readTenantRuntimeConfigKv,
  tenantRuntimeBootstrapPhaseWriteStatement,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import {
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  tenantRuntimeRolePrivileges,
  type RuntimeRolePrivilege,
} from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAwsAdminDatabaseAdapter } from '../admin/admin-database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import {
  AWS_CORE_PUBLICATION_GRANTS_INVALID,
  AWS_END_USER_GRANTS_INVALID,
  AWS_LOOKUP_PUBLICATION_GRANTS_INVALID,
  AWS_PII_END_USER_GRANTS_INVALID,
  AWS_SETTINGS_READER_GRANTS_INVALID,
  assertAwsFreshEndUserGrantsReady,
} from '../tenant/end-user-grants';
import {
  ADMIN_SETTINGS_READER_TABLES,
  PII_END_USER_TABLES,
  adminSettingsReaderGrantStatements,
  tenantCoreEndUserGrantStatements,
  tenantCorePublicationGrantStatements,
  tenantLookupPublicationGrantStatements,
  tenantPiiEndUserGrantStatements,
} from './database';

type Family = 'admin' | 'core' | 'pii' | 'lookup';
const FAMILIES: readonly Family[] = ['admin', 'core', 'pii', 'lookup'];
/** The five roles, by the name the tenant runtime gives their connection. */
type Role = 'core' | 'admin' | 'pii' | 'corePublication' | 'lookupPublication';
const ROLES: readonly Role[] = ['core', 'admin', 'pii', 'corePublication', 'lookupPublication'];
const FAMILY_OF: Record<Role, Family> = {
  core: 'core',
  admin: 'admin',
  pii: 'pii',
  corePublication: 'core',
  lookupPublication: 'lookup',
};
const selectOnly = (tables: readonly string[]): RuntimeRolePrivilege[] =>
  tables.map((table) => ({ table, privilege: 'SELECT' }));
/** Each role's exact rights, as the bootstrap grants them and the readiness checks them. */
const PRIVILEGES: Record<Role, readonly RuntimeRolePrivilege[]> = {
  core: tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user'),
  admin: selectOnly(ADMIN_SETTINGS_READER_TABLES),
  pii: selectOnly(PII_END_USER_TABLES),
  corePublication: tenantRuntimeRolePrivileges(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    'end_user_publication'
  ),
  lookupPublication: tenantRuntimeRolePrivileges(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    'end_user_publication'
  ),
};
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
    corePublication: `${names.core}_end_user_route`,
    lookupPublication: `${names.lookup}_end_user_route`,
  } as const satisfies Record<Role, string>;
  const grantsOf: Record<Role, () => readonly string[]> = {
    core: () => tenantCoreEndUserGrantStatements(roles.core),
    admin: () => adminSettingsReaderGrantStatements(roles.admin),
    pii: () => tenantPiiEndUserGrantStatements(roles.pii),
    corePublication: () => tenantCorePublicationGrantStatements(roles.corePublication),
    lookupPublication: () => tenantLookupPublicationGrantStatements(roles.lookupPublication),
  };
  const readable = Object.fromEntries(
    ROLES.map((role) => [
      role,
      PRIVILEGES[role].filter((item) => item.privilege === 'SELECT').map((item) => item.table),
    ])
  ) as unknown as Record<Role, readonly string[]>;
  const password = randomUUID().replaceAll('-', '');
  let master: Pool;
  const owners = {} as Record<Family, Pool>;
  const adapters = {} as Record<Role, DatabaseAdapter & { close(): Promise<void> }>;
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
  const as = async <T>(role: Role, run: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: urlOf(names[FAMILY_OF[role]], roles[role]) });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };
  const regrant = async (role: Role) => {
    for (const sql of grantsOf[role]()) await owners[FAMILY_OF[role]].query(sql);
  };
  const ready = () =>
    assertAwsFreshEndUserGrantsReady({
      coreEndUser: adapters.core,
      settingsReader: adapters.admin,
      piiEndUser: adapters.pii,
      coreEndUserPublication: adapters.corePublication,
      lookupEndUserPublication: adapters.lookupPublication,
    });

  beforeAll(async () => {
    master = new Pool({ connectionString: databaseUrl, max: 1 });
    for (const family of FAMILIES) {
      await master.query(`CREATE DATABASE "${names[family]}"`);
      created.push(names[family]);
      await migrate(urlOf(names[family]), family);
      owners[family] = new Pool({ connectionString: urlOf(names[family]), max: 1 });
    }
    for (const role of ROLES) {
      const database = names[FAMILY_OF[role]];
      await master.query(`CREATE ROLE "${roles[role]}" LOGIN PASSWORD '${password}'`);
      rolesCreated.push(roles[role]);
      await master.query(`GRANT CONNECT ON DATABASE "${database}" TO "${roles[role]}"`);
      // A grant naming a table or column the migrations do not create fails here.
      await regrant(role);
      adapters[role] = createAwsAdminDatabaseAdapter(urlOf(database, roles[role]));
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

  it('lets each role SELECT its tables and write exactly its listed writes, refusing every other', async () => {
    for (const role of ROLES) {
      // Every column per table, from the owner, for the UPDATE probes.
      const columns = await owners[FAMILY_OF[role]].query<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT CAST(table_name AS TEXT) AS table_name, CAST(column_name AS TEXT) AS column_name
           FROM information_schema.columns WHERE table_schema = 'public'`
      );
      const columnsOf = (table: string) =>
        columns.rows.filter((row) => row.table_name === table).map((row) => row.column_name);
      const listed = (table: string, privilege: string) =>
        PRIVILEGES[role].some(
          (item) => item.table === table && item.privilege === privilege && !item.column
        );
      await as(role, async (client) => {
        for (const table of readable[role]) {
          await client.query(`SELECT 1 FROM "${table}" LIMIT 1`);
          const updatable = PRIVILEGES[role]
            .filter((item) => item.table === table && item.privilege === 'UPDATE')
            .map((item) => item.column as string);
          const others = columnsOf(table).filter((column) => !updatable.includes(column));
          expect(others.length, table).toBeGreaterThan(0);
          for (const column of updatable)
            await client.query(`UPDATE "${table}" SET "${column}" = "${column}" WHERE false`);
          const refused = [
            `UPDATE "${table}" SET "${others[0]}" = "${others[0]}" WHERE false`,
            `TRUNCATE "${table}"`,
            ...(listed(table, 'INSERT') ? [] : [`INSERT INTO "${table}" DEFAULT VALUES`]),
            ...(listed(table, 'DELETE') ? [] : [`DELETE FROM "${table}" WHERE false`]),
          ];
          for (const sql of refused) await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
        }
      });
    }
  });

  it('refuses every other table of each database, migration_metadata included', async () => {
    for (const role of ROLES) {
      const family = FAMILY_OF[role];
      const tables = await owners[family].query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`
      );
      const all = tables.rows.map((row) => row.name);
      for (const table of readable[role]) expect(all).toContain(table);
      expect(all).toContain('migration_metadata');
      const others = all.filter((name) => !readable[role].includes(name));
      if (family === 'admin') expect(others.length).toBeGreaterThan(10);
      if (role === 'lookupPublication') expect(others).toContain('lookup_tenant_aliases');
      await as(role, async (client) => {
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
    // No CONNECT to the Core, Admin or Lookup database (the bootstrap revokes PUBLIC's on every
    // database it creates; do the same here, so only a grant to the role itself could open one).
    for (const database of [names.core, names.admin, names.lookup]) {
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

  it('fails the start-up grant check once a writing role holds more or less than its list', async () => {
    await expect(ready()).resolves.toBeUndefined();
    // The Core end-user role: a link row of its own, its value, a lost INSERT, a DELETE.
    for (const grant of [
      `GRANT INSERT ON core_coordination_state TO "${roles.core}"`,
      `GRANT UPDATE (value_json) ON core_coordination_state TO "${roles.core}"`,
      `GRANT DELETE ON passkeys TO "${roles.core}"`,
      `GRANT UPDATE ON identity_accounts TO "${roles.core}"`,
      `REVOKE INSERT ON passkeys FROM "${roles.core}"`,
      `REVOKE UPDATE (correlation_id) ON core_coordination_state FROM "${roles.core}"`,
      `GRANT INSERT ON passkeys TO "${roles.core}" WITH GRANT OPTION`,
    ]) {
      await owners.core.query(grant);
      await expect(ready(), grant).rejects.toThrow(AWS_END_USER_GRANTS_INVALID);
      await regrant('core');
      await expect(ready()).resolves.toBeUndefined();
    }
    // The Core publication role: an INSERT or DELETE of route rows, another table, a lost UPDATE.
    for (const grant of [
      `GRANT INSERT ON core_event_outbox TO "${roles.corePublication}"`,
      `GRANT DELETE ON core_event_outbox TO "${roles.corePublication}"`,
      `GRANT UPDATE (payload_json) ON core_event_outbox TO "${roles.corePublication}"`,
      `GRANT SELECT ON sessions TO "${roles.corePublication}"`,
      `REVOKE UPDATE (status) ON core_event_outbox FROM "${roles.corePublication}"`,
    ]) {
      await owners.core.query(grant);
      await expect(ready(), grant).rejects.toThrow(AWS_CORE_PUBLICATION_GRANTS_INVALID);
      await regrant('corePublication');
      await expect(ready()).resolves.toBeUndefined();
    }
    // The Lookup publication role: a DELETE, the alias table, the retirement column, a lost INSERT.
    for (const grant of [
      `GRANT DELETE ON lookup_identifiers TO "${roles.lookupPublication}"`,
      `GRANT SELECT ON lookup_tenant_aliases TO "${roles.lookupPublication}"`,
      `GRANT UPDATE (retired_at) ON lookup_identifiers TO "${roles.lookupPublication}"`,
      `REVOKE INSERT ON lookup_identifier_claims FROM "${roles.lookupPublication}"`,
      `GRANT SELECT ON migration_metadata TO "${roles.lookupPublication}"`,
    ]) {
      await owners.lookup.query(grant);
      await expect(ready(), grant).rejects.toThrow(AWS_LOOKUP_PUBLICATION_GRANTS_INVALID);
      await regrant('lookupPublication');
      await expect(ready()).resolves.toBeUndefined();
    }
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

  it('consumes an enrolment link as the Core end-user role, and readies its route as the publication role', async () => {
    const coreOwner = createAwsAdminDatabaseAdapter(urlOf(names.core));
    try {
      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      const tenantId = `enrol-${id}`;
      const userId = `user-${id}`;
      const now = 1_800_000_000_000;
      await coreOwner.execute(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
         VALUES (?, ?, 'user', 'active', ?, '{"status":"active","lifecycle_version":1}', 1, 1, 'active', 3)`,
        [`account-${id}`, tenantId, userId]
      );
      // Issued by the owner here (the Admin API's writer issues it in production).
      const observe = async (db: DatabaseAdapter) => {
        const account = await readAccountGateSnapshot(db, tenantId, userId);
        if (!account) throw new Error('test account missing');
        return { account, link: await readEnrolmentLink(db, tenantId, userId) };
      };
      const token = generateEnrolmentToken();
      const issued = await issueEnrolmentLink(coreOwner, {
        tenantId,
        userId,
        operationId: `issue-${id}`,
        now,
        ttlSeconds: 3600,
        tokenSha256: await hashEnrolmentToken(token),
        issuedBy: 'admin-1',
        issuerEnvironmentId: 'env-1',
        allowAdditional: false,
        loginOrigin: 'https://login.example.test',
        rpId: 'example.test',
        observed: await observe(coreOwner),
      });
      expect(issued.ok).toBe(true);
      // The consumption, as the tenant runtime runs it: the end-user role reads and writes.
      const operationId = `consume-${id}`;
      const passkeyId = await deriveEnrolmentPasskeyId(tenantId, userId, operationId);
      const observed = await observe(adapters.core);
      const consumed = await consumeEnrolmentLink(adapters.core, {
        tenantId,
        userId,
        operationId,
        token,
        now: now + 1000,
        minIssuedAtMs: 0,
        observed,
        passkey: {
          credentialId: `cred-${id}`,
          publicKey: 'public-key',
          counter: 0,
          transports: ['internal'],
          deviceName: 'Laptop',
          aaguid: 'aaguid-1',
        },
        outbox: {
          id: passkeyRouteOutboxId(passkeyId),
          operationId: passkeyRouteOperationId(passkeyId),
          routeGeneration: observed.account.accountRouteGeneration,
          routeSchemaVersion: 1,
          hmacKeyGeneration: 1,
          payloadJson: JSON.stringify({ passkeyId }),
          createdAtSeconds: Math.floor(now / 1000),
          updatedAtSeconds: Math.floor(now / 1000),
        },
      });
      expect(consumed).toMatchObject({ ok: true });
      expect((await readEnrolmentLink(coreOwner, tenantId, userId))?.status).toBe('consumed');
      const outbox = () =>
        coreOwner.queryOne<{ status: string }>(
          'SELECT status FROM core_event_outbox WHERE id = ?',
          [passkeyRouteOutboxId(passkeyId)]
        );
      expect(await outbox()).toEqual({ status: 'prepared' });
      // The end-user role cannot move the route on; the publication role can, and only that.
      await expect(
        markAccountDirectoryPublicationReady(
          adapters.core,
          passkeyRouteOperationId(passkeyId),
          now + 2000
        )
      ).rejects.toThrow(REFUSED);
      await markAccountDirectoryPublicationReady(
        adapters.corePublication,
        passkeyRouteOperationId(passkeyId),
        now + 2000
      );
      expect(await outbox()).toEqual({ status: 'pending' });
      await expect(
        adapters.corePublication.execute('DELETE FROM passkeys WHERE tenant_id = ?', [tenantId])
      ).rejects.toThrow(REFUSED);
      await expect(
        adapters.corePublication.execute(
          "UPDATE core_coordination_state SET status = 'issued' WHERE scope_id = ?",
          [tenantId]
        )
      ).rejects.toThrow(REFUSED);
    } finally {
      await coreOwner.close();
    }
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
