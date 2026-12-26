// The tenant runtime's seven roles on real PostgreSQL Core, Admin, PII and Lookup databases, migrated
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
  assignTenantRoleToUser,
  claimInvitationReservation,
  consumeEnrolmentLink,
  deriveEnrolmentPasskeyId,
  findActiveInvitationByToken,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  markAccountDirectoryPublicationReady,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
  releaseInvitationReservation,
  reserveInvitationUse,
  ensureActiveAccountPiiAnchorStatement,
} from '@authrim/ar-lib-core';
import { recordLastLoginStatement } from '../../../ar-lib-core/src/db/protected-identity-mutations';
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
  PII_RUNTIME_PERMISSION_MANIFEST,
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
  AWS_IDENTITY_MAPPING_READER_GRANTS_INVALID,
  AWS_IDENTITY_MAPPING_REVIEW_WRITER_GRANTS_INVALID,
  AWS_LOOKUP_PUBLICATION_GRANTS_INVALID,
  AWS_PII_END_USER_GRANTS_INVALID,
  AWS_SETTINGS_READER_GRANTS_INVALID,
  assertAwsFreshEndUserGrantsReady,
} from '../tenant/end-user-grants';
import {
  identityMappingReaderPrivileges,
  identityMappingReviewWriterPrivileges,
} from '../tenant/identity-mapping-grant-columns';
import {
  ADMIN_SETTINGS_READER_TABLES,
  adminIdentityMappingReaderGrantStatements,
  adminIdentityMappingReviewWriterGrantStatements,
  adminSettingsReaderGrantStatements,
  tenantCoreEndUserGrantStatements,
  tenantCorePublicationGrantStatements,
  tenantLookupPublicationGrantStatements,
  tenantPiiEndUserGrantStatements,
} from './database';

type Family = 'admin' | 'core' | 'pii' | 'lookup';
const FAMILIES: readonly Family[] = ['admin', 'core', 'pii', 'lookup'];
/** The seven roles, by the name the tenant runtime gives their connection. */
type Role =
  | 'core'
  | 'admin'
  | 'pii'
  | 'corePublication'
  | 'lookupPublication'
  | 'mappingReader'
  | 'mappingReview';
const ROLES: readonly Role[] = [
  'core',
  'admin',
  'pii',
  'corePublication',
  'lookupPublication',
  'mappingReader',
  'mappingReview',
];
const FAMILY_OF: Record<Role, Family> = {
  core: 'core',
  admin: 'admin',
  pii: 'pii',
  corePublication: 'core',
  lookupPublication: 'lookup',
  mappingReader: 'admin',
  mappingReview: 'admin',
};
const selectOnly = (tables: readonly string[]): RuntimeRolePrivilege[] =>
  tables.map((table) => ({ table, privilege: 'SELECT' }));
/** Each role's exact rights, as the bootstrap grants them and the readiness checks them. */
const PRIVILEGES: Record<Role, readonly RuntimeRolePrivilege[]> = {
  core: tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user'),
  admin: selectOnly(ADMIN_SETTINGS_READER_TABLES),
  pii: tenantRuntimeRolePrivileges(PII_RUNTIME_PERMISSION_MANIFEST, 'end_user'),
  corePublication: tenantRuntimeRolePrivileges(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    'end_user_publication'
  ),
  lookupPublication: tenantRuntimeRolePrivileges(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    'end_user_publication'
  ),
  mappingReader: identityMappingReaderPrivileges(),
  mappingReview: identityMappingReviewWriterPrivileges(),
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
    mappingReader: `${names.admin}_mapping_reader`,
    mappingReview: `${names.admin}_mapping_review`,
  } as const satisfies Record<Role, string>;
  const grantsOf: Record<Role, () => readonly string[]> = {
    core: () => tenantCoreEndUserGrantStatements(roles.core),
    admin: () => adminSettingsReaderGrantStatements(roles.admin),
    pii: () => tenantPiiEndUserGrantStatements(roles.pii),
    corePublication: () => tenantCorePublicationGrantStatements(roles.corePublication),
    lookupPublication: () => tenantLookupPublicationGrantStatements(roles.lookupPublication),
    mappingReader: () => adminIdentityMappingReaderGrantStatements(roles.mappingReader),
    mappingReview: () => adminIdentityMappingReviewWriterGrantStatements(roles.mappingReview),
  };
  const readable = Object.fromEntries(
    ROLES.map((role) => [
      role,
      [
        ...new Set(
          PRIVILEGES[role].filter((item) => item.privilege === 'SELECT').map((item) => item.table)
        ),
      ],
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
      identityMappingReader: adapters.mappingReader,
      identityMappingReviewWriter: adapters.mappingReview,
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
      const columnsHeld = (table: string, privilege: string) =>
        PRIVILEGES[role]
          .filter((item) => item.table === table && item.privilege === privilege && item.column)
          .map((item) => item.column as string);
      await as(role, async (client) => {
        for (const table of readable[role]) {
          await client.query(`SELECT 1 FROM "${table}" LIMIT 1`);
          // SELECT of the listed columns only, where it is granted by column.
          const selectable = columnsHeld(table, 'SELECT');
          if (selectable.length > 0) {
            await client.query(
              `SELECT ${selectable.map((column) => `"${column}"`).join(', ')} FROM "${table}" LIMIT 1`
            );
            const hidden = columnsOf(table).filter((column) => !selectable.includes(column));
            for (const column of hidden)
              await expect(
                client.query(`SELECT "${column}" FROM "${table}" LIMIT 1`),
                `${table}.${column}`
              ).rejects.toThrow(REFUSED);
          }
          const updatable = columnsHeld(table, 'UPDATE');
          const others = columnsOf(table).filter((column) => !updatable.includes(column));
          expect(others.length, table).toBeGreaterThan(0);
          // `= NULL` reads no column, so only the UPDATE right is asked for (no row matches).
          for (const column of updatable)
            await client.query(`UPDATE "${table}" SET "${column}" = NULL WHERE false`);
          // An INSERT by column: the listed columns only.
          const insertable = columnsHeld(table, 'INSERT');
          for (const column of insertable)
            await client.query(`INSERT INTO "${table}" ("${column}") SELECT NULL WHERE false`);
          const refused = [
            `UPDATE "${table}" SET "${others[0]}" = NULL WHERE false`,
            `TRUNCATE "${table}"`,
            ...(listed(table, 'INSERT') || insertable.length > 0
              ? []
              : [`INSERT INTO "${table}" DEFAULT VALUES`]),
            ...(insertable.length > 0
              ? columnsOf(table)
                  .filter((column) => !insertable.includes(column))
                  .map((column) => `INSERT INTO "${table}" ("${column}") SELECT NULL WHERE false`)
              : []),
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
      .filter((name) => !readable.pii.includes(name));
    // The PII audit table is among them.
    expect(others).toContain('pii_audit_events');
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
    // The PII role: a profile value of the PII record, an erasure tombstone, a lost answer write.
    for (const grant of [
      `GRANT UPDATE (claims_json) ON account_pii_records TO "${roles.pii}"`,
      `GRANT DELETE ON pii_erasure_tombstones TO "${roles.pii}"`,
      `REVOKE DELETE ON screen_responses FROM "${roles.pii}"`,
      `REVOKE INSERT (subject_id) ON account_pii_records FROM "${roles.pii}"`,
    ]) {
      await owners.pii.query(grant);
      await expect(ready(), grant).rejects.toThrow(AWS_PII_END_USER_GRANTS_INVALID);
      await regrant('pii');
      await expect(ready()).resolves.toBeUndefined();
    }
    // The mapping reader: a whole table, a column not read, any write.
    for (const grant of [
      `GRANT SELECT ON field_mapping_sets TO "${roles.mappingReader}"`,
      `GRANT SELECT ON settings_documents TO "${roles.mappingReader}"`,
      `GRANT INSERT (tenant_id) ON mapped_identifiers TO "${roles.mappingReader}"`,
      `REVOKE SELECT (salt_name) ON mapped_identifiers FROM "${roles.mappingReader}"`,
    ]) {
      await owners.admin.query(grant);
      await expect(ready(), grant).rejects.toThrow(AWS_IDENTITY_MAPPING_READER_GRANTS_INVALID);
      await regrant('mappingReader');
      await expect(ready()).resolves.toBeUndefined();
    }
    // The review writer: a DELETE, a whole-table INSERT, a lost column, another table.
    for (const grant of [
      `GRANT DELETE ON identity_mapping_reviews TO "${roles.mappingReview}"`,
      `GRANT INSERT ON identity_mapping_reviews TO "${roles.mappingReview}"`,
      `REVOKE UPDATE (occurrence_count) ON identity_mapping_reviews FROM "${roles.mappingReview}"`,
      `GRANT SELECT ON mapped_identifiers TO "${roles.mappingReview}"`,
    ]) {
      await owners.admin.query(grant);
      await expect(ready(), grant).rejects.toThrow(
        AWS_IDENTITY_MAPPING_REVIEW_WRITER_GRANTS_INVALID
      );
      await regrant('mappingReview');
      await expect(ready()).resolves.toBeUndefined();
    }
  });

  it('fails the start-up grant check once a writing role holds more or less than its list', async () => {
    await expect(ready()).resolves.toBeUndefined();
    // The Core end-user role: a link row of its own, its value, a lost INSERT, a DELETE.
    for (const grant of [
      `GRANT INSERT ON core_coordination_state TO "${roles.core}"`,
      `GRANT INSERT (expires_at) ON core_coordination_state TO "${roles.core}"`,
      `GRANT INSERT (lease_owner) ON core_coordination_state TO "${roles.core}"`,
      `GRANT UPDATE (value_json) ON core_coordination_state TO "${roles.core}"`,
      `GRANT UPDATE (credential_id) ON passkeys TO "${roles.core}"`,
      `GRANT DELETE ON flow_interactions TO "${roles.core}"`,
      `REVOKE UPDATE (signature) ON flow_interactions FROM "${roles.core}"`,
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

  it('records a sign-in and a Flow screen answer as the end-user roles, and refuses a link row of their own', async () => {
    const coreOwner = createAwsAdminDatabaseAdapter(urlOf(names.core));
    try {
      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      const tenantId = `signin-${id}`;
      const userId = `user-${id}`;
      const accountId = `account-${id}`;
      await coreOwner.execute(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
         VALUES (?, ?, 'user', 'active', ?, '{"status":"active"}', 1, 1, 'active', 1)`,
        [accountId, tenantId, userId]
      );
      // The last sign-in, as the passkey sign-in records it.
      const login = recordLastLoginStatement('postgres', {
        tenantId,
        userId,
        accountId,
        operationId: `login-${id}`,
        observedAtMs: 1_800_000_000_000,
      });
      await adapters.core.execute(login.sql, login.params);
      const account = await coreOwner.queryOne<{ metadata_json: string }>(
        'SELECT metadata_json FROM identity_accounts WHERE id = ?',
        [accountId]
      );
      expect(JSON.parse(account?.metadata_json ?? '{}')).toMatchObject({
        last_login_at: 1_800_000_000_000,
      });
      // Never the account's lifecycle.
      await expect(
        adapters.core.execute(
          "UPDATE identity_accounts SET lifecycle_state = 'active' WHERE id = ?",
          [accountId]
        )
      ).rejects.toThrow(REFUSED);
      // A consent statement guard, with the columns its statement names; never a row that has
      // an expiry (the shape an enrolment link row needs to be consumed).
      await adapters.core.execute(
        `INSERT INTO core_coordination_state (scope_id, namespace, state_key, status,
           epoch_or_version, fencing_token, correlation_id, value_json, created_at, updated_at)
         VALUES (?, 'schema_metadata', ?, 'enforced', 0, 0, NULL, NULL, 1, 1)
         ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
        [tenantId, `statement-${id}`]
      );
      await expect(
        adapters.core.execute(
          `INSERT INTO core_coordination_state (scope_id, namespace, state_key, status, expires_at,
             created_at, updated_at) VALUES (?, 'passkey_enrolment_link', ?, 'issued', ?, 1, 1)`,
          [tenantId, userId, 9_999_999_999_999]
        )
      ).rejects.toThrow(REFUSED);
      await expect(
        adapters.core.execute(
          'UPDATE core_coordination_state SET expires_at = NULL WHERE scope_id = ?',
          [tenantId]
        )
      ).rejects.toThrow(REFUSED);
      // A Flow screen's answers, committed with the account's PII anchor, then cleared.
      const now = 1_800_000_000_000;
      const rowId = `screen-${id}`;
      await adapters.pii.batch([
        ensureActiveAccountPiiAnchorStatement({ tenantId, userId, accountId, now }),
        {
          sql: `INSERT INTO screen_responses (
                  id, tenant_id, user_id, screen_id, screen_key, flow_id, flow_version_id,
                  interaction_id, step_id, answers_json, created_at, updated_at, account_id
                )
                SELECT ?, ?, ?, 'screen-1', 'profile', 'flow-1', 'flow-version-1', 'interaction-1',
                       'step-1', '{"a":1}', ?, ?, ?
                  FROM (SELECT 1) AS guard
                 WHERE NOT EXISTS (
                   SELECT 1 FROM pii_erasure_tombstones
                    WHERE tenant_id = ? AND (user_id = ? OR account_id = ?)
                 ) AND NOT EXISTS (
                   SELECT 1 FROM account_pii_records
                    WHERE tenant_id = ? AND account_id = ? AND lifecycle_state <> 'active'
                 )
                ON CONFLICT (id) DO UPDATE SET answers_json = excluded.answers_json,
                  updated_at = excluded.updated_at
                WHERE screen_responses.tenant_id = excluded.tenant_id
                  AND screen_responses.user_id = excluded.user_id`,
          params: [
            rowId,
            tenantId,
            userId,
            now,
            now,
            accountId,
            tenantId,
            userId,
            accountId,
            tenantId,
            accountId,
          ],
        },
      ]);
      // The second anchor bumps the version only.
      const anchor = ensureActiveAccountPiiAnchorStatement({ tenantId, userId, accountId, now });
      await adapters.pii.execute(anchor.sql, anchor.params);
      const piiOwner = owners.pii;
      const record = await piiOwner.query<{ version: string | number; claims_json: string }>(
        'SELECT version, claims_json FROM account_pii_records WHERE tenant_id = $1 AND account_id = $2',
        [tenantId, accountId]
      );
      expect(Number(record.rows[0]?.version)).toBe(2);
      expect(record.rows[0]?.claims_json).toBe('{}');
      await adapters.pii.execute(
        'DELETE FROM screen_responses WHERE tenant_id = ? AND user_id = ? AND id = ?',
        [tenantId, userId, rowId]
      );
      // Never a profile value, nor another account's PII.
      await expect(
        adapters.pii.execute("UPDATE account_pii_records SET claims_json = '{}' WHERE false")
      ).rejects.toThrow(REFUSED);
      await expect(
        adapters.pii.execute('DELETE FROM account_pii_records WHERE false')
      ).rejects.toThrow(REFUSED);
    } finally {
      await coreOwner.close();
    }
  });

  it('reserves, applies and gives back a use of an invitation with its role as the Core end-user role', async () => {
    const coreOwner = createAwsAdminDatabaseAdapter(urlOf(names.core));
    try {
      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      const tenantId = `invite-${id}`;
      const userId = `user-${id}`;
      const roleId = `role-${id}`;
      const invitationId = `invitation-${id}`;
      const token = `token-${id}`;
      await coreOwner.execute(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
         VALUES (?, ?, ?, 'Invites', 1, 1)`,
        [tenantId, tenantId, tenantId]
      );
      await coreOwner.execute(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state, account_route_generation)
         VALUES (?, ?, 'user', 'active', ?, '{}', 1, 1, 'active', 1)`,
        [`account-${id}`, tenantId, userId]
      );
      await coreOwner.execute(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at)
         VALUES (?, ?, 'member', '[]', 1)`,
        [roleId, tenantId]
      );
      await coreOwner.execute(
        `INSERT INTO tenant_invitations (id, token, tenant_id, invited_by, role_id, max_uses,
           use_count, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'admin-1', ?, 1, 0, 9999999999, 1, 1)`,
        [invitationId, token, tenantId, roleId]
      );
      const core = adapters.core;
      const uses = async () => (await findActiveInvitationByToken(core, token))?.use_count;
      const reserve = (holder: string) =>
        reserveInvitationUse(core, { invitationId, tenantId, holder });

      const first = await reserve('email:a');
      if (first.status !== 'reserved') throw new Error(`unexpected ${first.status}`);
      expect(await uses()).toBe(1);
      expect(await reserve('email:a')).toMatchObject({ status: 'held' });
      expect((await reserve('email:b')).status).toBe('unavailable');
      await releaseInvitationReservation(core, {
        reservationId: first.reservationId,
        invitationId,
        tenantId,
      });
      expect(await uses()).toBe(0);

      const second = await reserve('email:b');
      if (second.status !== 'reserved') throw new Error(`unexpected ${second.status}`);
      expect(
        await claimInvitationReservation(core, {
          reservationId: second.reservationId,
          invitationId,
          tenantId,
          userId,
        })
      ).toBe(true);
      expect(
        await assignTenantRoleToUser({ metadata: core, account: core }, userId, roleId, tenantId)
      ).toMatchObject({ success: true });

      // Never an invitation of its own, nor a change of what one gives.
      for (const sql of [
        "UPDATE tenant_invitations SET role_id = 'other' WHERE id = ?",
        'UPDATE tenant_invitations SET max_uses = -1 WHERE id = ?',
        'DELETE FROM tenant_invitations WHERE id = ?',
      ])
        await expect(core.execute(sql, [invitationId]), sql).rejects.toThrow(REFUSED);
    } finally {
      await coreOwner.close();
    }
  });

  it('lets concurrent sign-ups on two connections take only the uses an invitation has', async () => {
    const coreOwner = createAwsAdminDatabaseAdapter(urlOf(names.core));
    const connections = [
      createAwsAdminDatabaseAdapter(urlOf(names.core, roles.core)),
      createAwsAdminDatabaseAdapter(urlOf(names.core, roles.core)),
    ];
    try {
      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      const tenantId = `race-${id}`;
      await coreOwner.execute(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
         VALUES (?, ?, ?, 'Races', 1, 1)`,
        [tenantId, tenantId, tenantId]
      );
      const createInvitation = async (invitationId: string, maxUses: number) => {
        await coreOwner.execute(
          `INSERT INTO tenant_invitations (id, token, tenant_id, invited_by, max_uses, use_count,
             expires_at, created_at, updated_at)
           VALUES (?, ?, ?, 'admin-1', ?, 0, 9999999999, 1, 1)`,
          [invitationId, `token-${invitationId}`, tenantId, maxUses]
        );
      };
      const uses = async (invitationId: string) =>
        (await findActiveInvitationByToken(coreOwner, `token-${invitationId}`))?.use_count;
      const held = async (invitationId: string) =>
        Number(
          (
            await coreOwner.queryOne<{ n: string | number }>(
              'SELECT COUNT(*) AS n FROM tenant_invitation_redemptions WHERE invitation_id = ?',
              [invitationId]
            )
          )?.n
        );

      // Two sign-ups start together with one use left. Many rounds, since each only may overlap.
      for (let round = 0; round < 25; round += 1) {
        const invitationId = `last-use-${id}-${round}`;
        await createInvitation(invitationId, 1);
        const results = await Promise.all(
          connections.map((connection, index) =>
            reserveInvitationUse(connection, { invitationId, tenantId, holder: `user:${index}` })
          )
        );
        expect(results.map(({ status }) => status).sort()).toEqual(['reserved', 'unavailable']);
        expect(await uses(invitationId)).toBe(1);
        expect(await held(invitationId)).toBe(1);
      }

      // The overlap made certain: the owner holds the invitation while both sign-ups start.
      const invitationId = `held-${id}`;
      await createInvitation(invitationId, 1);
      const holder = await owners.core.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('UPDATE tenant_invitations SET use_count = use_count WHERE id = $1', [
          invitationId,
        ]);
        const both = Promise.all(
          connections.map((connection, index) =>
            reserveInvitationUse(connection, { invitationId, tenantId, holder: `user:${index}` })
          )
        );
        await new Promise((settle) => setTimeout(settle, 300));
        await holder.query('COMMIT');
        const results = await both;
        expect(results.map(({ status }) => status).sort()).toEqual(['reserved', 'unavailable']);
        expect(await uses(invitationId)).toBe(1);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }

      // One reservation given back twice at once returns one use, not the other sign-up's too.
      for (let round = 0; round < 25; round += 1) {
        const releasedId = `released-${id}-${round}`;
        await createInvitation(releasedId, 2);
        const given = await reserveInvitationUse(connections[0], {
          invitationId: releasedId,
          tenantId,
          holder: 'user:given-back',
        });
        await reserveInvitationUse(connections[0], {
          invitationId: releasedId,
          tenantId,
          holder: 'user:kept',
        });
        if (given.status !== 'reserved') throw new Error(`unexpected ${given.status}`);
        await Promise.all(
          connections.map((connection) =>
            releaseInvitationReservation(connection, {
              reservationId: given.reservationId,
              invitationId: releasedId,
              tenantId,
            })
          )
        );
        expect(await uses(releasedId)).toBe(1);
        expect(await held(releasedId)).toBe(1);
      }
    } finally {
      await Promise.allSettled([...connections, coreOwner].map((connection) => connection.close()));
    }
  }, 60_000);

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
