import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, type QueryResultRow } from 'pg';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import {
  type AdminWriterLevel,
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CONTROL_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  buildPostgresAdminDirectoryWriterGrantStatements,
  buildPostgresMaintenanceRoleGrantStatements,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
  buildPostgresTenantRuntimeRoleGrantStatements,
  type RuntimeRolePrivilege,
} from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { AWS_RUNTIME_SCHEMA_FILES } from '../import/aws-schema-bootstrap';
import { CONTROL_ROLLOUT_READER_TABLES } from '../control/control-rollout-tables';
import { ADMIN_SETTINGS_READER_TABLES } from '../tenant/tenant-reader-tables';
import {
  identityMappingReaderPrivileges,
  identityMappingReviewWriterPrivileges,
} from '../tenant/identity-mapping-grant-columns';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { adminSetupClosedSql } from '../admin/admin-setup-state';

export const DATABASE_FAMILIES = ['core', 'pii', 'state'] as const;
export type DatabaseFamily = (typeof DATABASE_FAMILIES)[number];
/**
 * Families an environment adds only by opting in. The Admin DB, the Control DB and the Lookup DB
 * (the clients' discovery aliases written by the `m4_clients` Admin API, every virtual bucket in
 * one database) each live in their own database and role, never beside another family; an
 * environment that does not opt in initializes exactly as before.
 */
export const OPTIONAL_DATABASE_FAMILIES = ['admin', 'control', 'lookup'] as const;
export type OptionalDatabaseFamily = (typeof OPTIONAL_DATABASE_FAMILIES)[number];
export type MaintenanceDatabaseFamily = DatabaseFamily | OptionalDatabaseFamily;
export type MaintenanceDatabases = Record<DatabaseFamily, MaintenanceDatabase> &
  Partial<Record<OptionalDatabaseFamily, MaintenanceDatabase>>;
export type MaintenanceMigrations = Record<DatabaseFamily, MaintenanceMigration> &
  Partial<Record<OptionalDatabaseFamily, MaintenanceMigration>>;
export interface MaintenanceMigration {
  digest: string;
  sql: string;
  files: string[];
}
export interface MaintenanceDatabase {
  name: string;
  user: string;
  password: string;
  connectionString: string;
}
/**
 * What the Admin database's restricted runtime role may do. `read_only` allows only the writes
 * Admin sign-in, the session check and logout make; `setup` adds the writes that enrol the first
 * platform administrator's passkey through a setup token (closed again by `close-admin-setup`);
 * `settings` adds the writes of a Settings API save committed with its admin audit record (the
 * `m1_settings` Admin API); `administration` adds to those the writes of managing the administrators
 * themselves, each committed with its audit record (the `m2_admin` Admin API); `directory` adds to
 * those the Admin side of the tenant and client writes (the `m3_directory` Admin API; their Core
 * side is the Core writer role's, see adminCoreWriterGrantStatements); `clients` is `directory`
 * on the Admin side and also gives the Core writer the client create and delete and the Lookup
 * writer its alias writes (the `m4_clients` Admin API); `users` adds to `clients` the Admin-side
 * writes of creating and deleting a user and gives the Core, Lookup and PII writers theirs;
 * `read_write` is for an AWS side that later becomes the writable
 * primary. No profile allows DDL,
 * TRUNCATE or ownership.
 */
export const ADMIN_DATABASE_PROFILES = [
  'read_only',
  'read_write',
  'setup',
  'settings',
  'administration',
  'directory',
  'clients',
  'users',
  'tenants',
] as const;
export type AdminDatabaseProfile = (typeof ADMIN_DATABASE_PROFILES)[number];
/** The login role the Admin runtime connects as; its database owner stays a separate role. */
export interface MaintenanceRuntimeRole {
  user: string;
  password: string;
  connectionString: string;
  profile: AdminDatabaseProfile;
}
/**
 * Every table of the admin-postgresql stream, listed explicitly so that a table a later migration
 * adds is only readable by the runtime role once it is added here on purpose.
 */
export const ADMIN_RUNTIME_TABLES = ADMIN_RUNTIME_PERMISSION_MANIFEST.tables;
export const ADMIN_RUNTIME_VIEWS = ADMIN_RUNTIME_PERMISSION_MANIFEST.views;
/**
 * The statements that set the runtime role's table rights. Everything is revoked first in the same
 * transaction, so a profile switch converges and a column or table dropped from a profile loses
 * its right on the next run.
 */
export function adminRuntimeGrantStatements(role: string, profile: AdminDatabaseProfile): string[] {
  identifier(role);
  if (!(ADMIN_DATABASE_PROFILES as readonly string[]).includes(profile)) invalid();
  return buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, role, profile);
}
/**
 * The tenant families the admin console reads through its own SELECT-only login roles
 * (`<database>_reader`), created only when the Admin database family takes part.
 */
export const ADMIN_READER_FAMILIES = ['core', 'pii'] as const;
export type AdminReaderFamily = (typeof ADMIN_READER_FAMILIES)[number];
/** A login role that may only SELECT its family's manifest tables; never any write. */
export interface MaintenanceReaderRole {
  user: string;
  password: string;
  connectionString: string;
}
export type MaintenanceAdminReaders = Record<AdminReaderFamily, MaintenanceReaderRole>;
const ADMIN_READER_MANIFESTS = {
  core: CORE_RUNTIME_PERMISSION_MANIFEST,
  pii: PII_RUNTIME_PERMISSION_MANIFEST,
} as const;
/** The statements that set an admin reader role's rights: revoke everything, then SELECT only. */
export function adminReaderGrantStatements(family: AdminReaderFamily, role: string): string[] {
  identifier(role);
  const manifest = ADMIN_READER_MANIFESTS[family] ?? invalid();
  return buildPostgresSelectOnlyGrantStatements(manifest, role);
}
/**
 * The writer level an Admin database profile gives the Admin API's writer roles: `directory`,
 * `clients` or `users` at those profiles, none at any other (the roles then hold no table right).
 */
export function adminWriterLevelOf(profile: AdminDatabaseProfile): AdminWriterLevel | undefined {
  return profile === 'directory' ||
    profile === 'clients' ||
    profile === 'users' ||
    profile === 'tenants'
    ? profile
    : undefined;
}
/**
 * The statements that set the Admin API's Core writer role's rights (`<core database>_admin_writer`):
 * revoke everything, then, only while the Admin database is at the `directory`, `clients` or
 * `users` profile, SELECT as the Core reader has plus the Core manifest's
 * adminDirectoryWriterExceptions (from `clients`, its adminClientWriterExceptions; at `users`,
 * its adminUserWriterExceptions). At any other profile the role keeps CONNECT and no table right
 * at all.
 */
export function adminCoreWriterGrantStatements(
  role: string,
  profile: AdminDatabaseProfile
): string[] {
  identifier(role);
  if (!(ADMIN_DATABASE_PROFILES as readonly string[]).includes(profile)) invalid();
  const level = adminWriterLevelOf(profile);
  return buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    role,
    level !== undefined,
    level ?? 'directory'
  );
}
/**
 * The statements that set the Admin API's Lookup writer role's rights
 * (`<lookup database>_admin_writer`): revoke everything, then, only while the Admin database is at
 * the `clients` or `users` profile, SELECT on the tables adminWriterReadTablesFor gives for that
 * level (`clients`: the two tables the alias statements read; `users`: also the identifier rows
 * and claims) plus its adminClientWriterExceptions (and, at `users`, its
 * adminUserWriterExceptions). At any other profile the role keeps CONNECT and no table right.
 */
export function adminLookupWriterGrantStatements(
  role: string,
  profile: AdminDatabaseProfile
): string[] {
  identifier(role);
  if (!(ADMIN_DATABASE_PROFILES as readonly string[]).includes(profile)) invalid();
  return buildPostgresAdminDirectoryWriterGrantStatements(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    role,
    profile === 'clients' || profile === 'users' || profile === 'tenants',
    profile === 'users' || profile === 'tenants' ? profile : 'clients'
  );
}
/**
 * The statements that set the Admin API's PII writer role's rights (`<pii database>_admin_writer`):
 * revoke everything, then, only while the Admin database is at the `users` profile, SELECT as the
 * PII reader has plus the PII manifest's adminUserWriterExceptions. At any other profile the role
 * keeps CONNECT and no table right.
 */
export function adminPiiWriterGrantStatements(
  role: string,
  profile: AdminDatabaseProfile
): string[] {
  identifier(role);
  if (!(ADMIN_DATABASE_PROFILES as readonly string[]).includes(profile)) invalid();
  return buildPostgresAdminDirectoryWriterGrantStatements(
    PII_RUNTIME_PERMISSION_MANIFEST,
    role,
    profile === 'users' || profile === 'tenants',
    profile === 'tenants' ? 'tenants' : 'users'
  );
}
/** The fence's Control tables (control/control-rollout-tables.ts), re-exported for maintenance callers. */
export { CONTROL_ROLLOUT_READER_TABLES };
/**
 * The canonical Control manifest narrowed to the fence's tables. Built from
 * POSTGRES_RUNTIME_PERMISSION_MANIFESTS' control entry so a table renamed or dropped there fails
 * here, at module load, instead of granting a name that no longer exists.
 */
const CONTROL_ROLLOUT_READER_MANIFEST = (() => {
  const wanted = new Set<string>(CONTROL_ROLLOUT_READER_TABLES);
  const tables = CONTROL_RUNTIME_PERMISSION_MANIFEST.tables.filter((table) => wanted.has(table));
  if (tables.length !== wanted.size) throw new Error('aws_control_reader_manifest_incomplete');
  return { ...CONTROL_RUNTIME_PERMISSION_MANIFEST, tables, views: [] };
})();
/**
 * The statements that set the Control database's restricted runtime role's rights: revoke
 * everything, then SELECT on the fence's tables only. No write, no other table and never
 * `migration_metadata` (buildPostgresSelectOnlyGrantStatements refuses it).
 */
export function controlRuntimeGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresSelectOnlyGrantStatements(CONTROL_ROLLOUT_READER_MANIFEST, role);
}
/**
 * The statements that set the tenant runtime's Core end-user role's rights
 * (`<core database>_end_user`): revoke everything, then SELECT on every Core manifest table (no
 * view, never `migration_metadata`) and exactly the writes of consuming a passkey enrolment link,
 * as the Core manifest lists them (`endUserWriteExceptions`). The readiness check reads the same
 * list, so the two cannot drift.
 */
export function tenantCoreEndUserGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresTenantRuntimeRoleGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    role,
    'end_user'
  );
}
/**
 * The statements that set the rights of the Core role that publishes an enrolled passkey's Lookup
 * route (`<core database>_end_user_route`): revoke everything, then the reads and the route
 * row's status moves the Core manifest lists (`endUserPublicationReadTables`,
 * `endUserPublicationWriteExceptions`). Nothing else.
 */
export function tenantCorePublicationGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresTenantRuntimeRoleGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    role,
    'end_user_publication'
  );
}
/**
 * The statements that set the rights of the Lookup role that publishes an enrolled passkey's route
 * (`<lookup database>_end_user_route`): revoke everything, then the identifier claim, the
 * identifier row and the bucket counter writes the Lookup manifest lists. No DELETE, no alias.
 */
export function tenantLookupPublicationGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresTenantRuntimeRoleGrantStatements(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    role,
    'end_user_publication'
  );
}
/** The settings reader's Admin tables (tenant/tenant-reader-tables.ts), re-exported. */
export { ADMIN_SETTINGS_READER_TABLES };
/**
 * The canonical Admin manifest narrowed to ADMIN_SETTINGS_READER_TABLES (built from it so a table
 * renamed or dropped there fails here, at module load), with no view.
 */
const ADMIN_SETTINGS_READER_MANIFEST = (() => {
  const wanted = new Set<string>(ADMIN_SETTINGS_READER_TABLES);
  const tables = ADMIN_RUNTIME_PERMISSION_MANIFEST.tables.filter((table) => wanted.has(table));
  if (tables.length !== wanted.size) throw new Error('aws_settings_reader_manifest_incomplete');
  return { ...ADMIN_RUNTIME_PERMISSION_MANIFEST, tables, views: [] };
})();
/**
 * The statements that set the tenant runtime's Admin settings reader's rights
 * (`<admin database>_settings_reader`): revoke everything, then SELECT on the settings documents
 * and the coordination rows (which hold the tenant runtime's preparation state) only.
 */
export function adminSettingsReaderGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresSelectOnlyGrantStatements(ADMIN_SETTINGS_READER_MANIFEST, role);
}
/**
 * The statements that set the tenant runtime's PII end-user role's rights
 * (`<pii database>_end_user`): revoke everything, then the reads and the Flow screen writes the PII
 * manifest lists (`endUserReadTables`, `endUserWriteExceptions`). Nothing else.
 */
export function tenantPiiEndUserGrantStatements(role: string): string[] {
  identifier(role);
  return buildPostgresTenantRuntimeRoleGrantStatements(
    PII_RUNTIME_PERMISSION_MANIFEST,
    role,
    'end_user'
  );
}
/**
 * Revoke everything, then exactly `privileges`, each of a whole table or of the columns listed
 * (SELECT, INSERT and UPDATE by column; DELETE of a whole table only).
 */
function columnPrivilegeGrantStatements(
  role: string,
  privileges: readonly RuntimeRolePrivilege[]
): string[] {
  const grantee = identifier(role);
  const statements = [
    `GRANT USAGE ON SCHEMA public TO ${grantee}`,
    `REVOKE CREATE ON SCHEMA public FROM ${grantee}`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${grantee}`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${grantee}`,
  ];
  const tables = [...new Set(privileges.map((item) => item.table))];
  for (const table of tables) {
    if (table === 'migration_metadata') invalid();
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
      const items = privileges.filter(
        (item) => item.table === table && item.privilege === privilege
      );
      if (items.length === 0) continue;
      const columns = items.flatMap((item) => (item.column === undefined ? [] : [item.column]));
      if (columns.length === 0 && privilege !== 'UPDATE')
        statements.push(`GRANT ${privilege} ON TABLE ${identifier(table)} TO ${grantee}`);
      else if (columns.length === items.length && privilege !== 'DELETE')
        statements.push(
          `GRANT ${privilege} (${columns.map(identifier).join(', ')}) ON TABLE ${identifier(table)} TO ${grantee}`
        );
      else invalid();
    }
  }
  return statements;
}
/**
 * The statements that set the identity mapping reader's rights
 * (`<admin database>_mapping_reader`): revoke everything, then SELECT of exactly the columns the
 * tenant runtime's mapping reads name (tenant/identity-mapping-grant-columns.ts). No write.
 */
export function adminIdentityMappingReaderGrantStatements(role: string): string[] {
  return columnPrivilegeGrantStatements(role, identityMappingReaderPrivileges());
}
/**
 * The statements that set the mapping review writer's rights (`<admin database>_mapping_review`):
 * revoke everything, then the INSERT, UPDATE and SELECT columns of the one table a mapping failure
 * is counted in. Nothing else.
 */
export function adminIdentityMappingReviewWriterGrantStatements(role: string): string[] {
  return columnPrivilegeGrantStatements(role, identityMappingReviewWriterPrivileges());
}
/**
 * The tenant runtime's login roles; given together or not at all. The two publication roles need
 * the Lookup database.
 */
export interface MaintenanceTenantRuntimeReaders {
  /** `<core database>_end_user`, on the Core database. */
  coreEndUser: MaintenanceReaderRole;
  /** `<admin database>_settings_reader`, on the Admin database. */
  settingsReader: MaintenanceReaderRole;
  /** `<pii database>_end_user`, on the PII database. */
  piiEndUser: MaintenanceReaderRole;
  /** `<core database>_end_user_route`, on the Core database. */
  coreEndUserPublication: MaintenanceReaderRole;
  /** `<lookup database>_end_user_route`, on the Lookup database. */
  lookupEndUserPublication: MaintenanceReaderRole;
  /** `<admin database>_mapping_reader`, on the Admin database. */
  identityMappingReader: MaintenanceReaderRole;
  /** `<admin database>_mapping_review`, on the Admin database. */
  identityMappingReviewWriter: MaintenanceReaderRole;
}
/**
 * The name suffixes of the two identity mapping roles on the Admin database. Short, because a role
 * name is at most 63 characters: `<prefix>_admin_mapping_review` is no longer than
 * `<prefix>_lookup_end_user_route`, so a prefix that fits the existing roles fits these too.
 */
export const TENANT_MAPPING_READER_SUFFIX = '_mapping_reader';
export const TENANT_MAPPING_REVIEW_SUFFIX = '_mapping_review';
export const MAINTENANCE_TASK_ROLE_SUFFIX = '_maintenance';
export const MAINTENANCE_TASK_FAMILIES = ['admin', 'core', 'pii', 'control'] as const;
export type MaintenanceTaskFamily = (typeof MAINTENANCE_TASK_FAMILIES)[number];
export type MaintenanceTaskRoles = Record<MaintenanceTaskFamily, MaintenanceReaderRole>;
const MAINTENANCE_TASK_MANIFESTS = {
  admin: ADMIN_RUNTIME_PERMISSION_MANIFEST,
  core: CORE_RUNTIME_PERMISSION_MANIFEST,
  pii: PII_RUNTIME_PERMISSION_MANIFEST,
  control: CONTROL_RUNTIME_PERMISSION_MANIFEST,
} as const;
/**
 * The statements that set a scheduled background task (`AdminTaskFunction`) maintenance role's
 * rights (`<database>_maintenance`): revoke everything, then grant the family manifest's
 * maintenance privileges (never `migration_metadata`, never `DELETE`/`TRUNCATE` on `admin_audit_log`).
 */
export function maintenanceTaskRoleGrantStatements(
  family: MaintenanceTaskFamily,
  role: string
): string[] {
  identifier(role);
  const manifest = MAINTENANCE_TASK_MANIFESTS[family] ?? invalid();
  return buildPostgresMaintenanceRoleGrantStatements(manifest, role);
}
export interface MaintenanceSqlClient {
  connect(this: void): Promise<void>;
  query<T extends QueryResultRow = QueryResultRow>(
    this: void,
    sql: string,
    values?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  end(this: void): Promise<void>;
}
export type MaintenanceSqlFactory = (connectionString: string) => MaintenanceSqlClient;
export const createMaintenanceSqlClient: MaintenanceSqlFactory = (connectionString) => {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 120_000,
  });
  return {
    connect: async () => {
      await client.connect();
    },
    query: (sql, values) => client.query(sql, values),
    end: () => client.end(),
  };
};

function invalid(): never {
  throw new Error('aws_database_initialization_invalid');
}
function identifier(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(value)) invalid();
  return `"${value}"`;
}
function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
export function maintenanceDatabaseUrl(input: {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
}): string {
  if (
    !/^[a-z0-9.-]+\.rds\.amazonaws\.com$/u.test(input.host) ||
    input.port !== 5432 ||
    !/^[a-z][a-z0-9_]{0,62}$/u.test(input.database) ||
    !/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/u.test(input.username) ||
    input.password.length < 16 ||
    input.password.length > 256
  )
    invalid();
  const url = new URL(`postgresql://${input.host}:${input.port}/${input.database}`);
  url.username = input.username;
  url.password = input.password;
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}

/** The database itself confirms TLS, rather than relying on a URI label alone. */
export async function assertMaintenanceTls(client: MaintenanceSqlClient): Promise<void> {
  const result = await client.query<{ ssl: boolean }>(
    'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
  );
  if (result.rows.length !== 1 || result.rows[0].ssl !== true)
    throw new Error('aws_database_tls_required');
}

export async function withMaintenanceLock<T>(
  masterUrl: string,
  initializationId: string,
  run: (master: MaintenanceSqlClient) => Promise<T>,
  clientFactory: MaintenanceSqlFactory = createMaintenanceSqlClient
): Promise<T> {
  const client = clientFactory(masterUrl);
  await client.connect();
  try {
    await assertMaintenanceTls(client);
    const lock = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
      [`authrim:maintenance:${initializationId}`]
    );
    if (lock.rows[0]?.acquired !== true) throw new Error('aws_database_maintenance_busy');
    return await run(client);
  } finally {
    // A session-scoped advisory lock is released even after an interrupted transaction.
    await client.end();
  }
}

export async function inspectMaintenanceTargets(
  master: MaintenanceSqlClient,
  names: readonly string[]
): Promise<{
  databases: Array<{ name: string; owner: string; marker: string | null }>;
  roles: Array<{ name: string; marker: string | null; safe: boolean }>;
}> {
  for (const name of names) identifier(name);
  const [databases, roles] = await Promise.all([
    master.query<{ name: string; owner: string; marker: string | null }>(
      `SELECT d.datname AS name, r.rolname AS owner,
              shobj_description(d.oid, 'pg_database') AS marker
         FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
        WHERE d.datname=ANY($1::text[])`,
      [names]
    ),
    master.query<{ name: string; marker: string | null; safe: boolean }>(
      `SELECT r.rolname AS name, shobj_description(r.oid, 'pg_authid') AS marker,
              (r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreaterole AND
               NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls
               AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)) AS safe
         FROM pg_roles r WHERE r.rolname=ANY($1::text[])`,
      [names]
    ),
  ]);
  return { databases: databases.rows, roles: roles.rows };
}

export async function loadMaintenanceMigrations(
  family: MaintenanceDatabaseFamily,
  root: URL = new URL('./', import.meta.url)
): Promise<MaintenanceMigration> {
  // In the built artifact import.meta.url is /var/task/maintenance.mjs.
  const directory =
    family === 'state'
      ? new URL('storage/', root)
      : new URL(`migrations/${family}/postgresql/`, root);
  const files =
    family === 'state'
      ? [...AWS_RUNTIME_SCHEMA_FILES]
      : freshInstallMigrationFiles(await readdir(directory));
  if (files.length === 0) invalid();
  const sources = await Promise.all(
    files.map(async (file) => {
      const sql = await readFile(new URL(file, directory), 'utf8');
      if (!sql.trim()) invalid();
      return { file, sql: family === 'state' ? sql : renderPortableMigrationSql(sql, 'postgres') };
    })
  );
  const digest = createHash('sha256').update(JSON.stringify(sources)).digest('hex');
  return {
    digest,
    files,
    // Fresh baselines reset search_path like pg_dump; later forward deltas use public.
    sql: `${sources.map((source) => `SET search_path TO public;\n${source.sql}`).join('\n')}\nSET search_path TO public;`,
  };
}

async function assertSchemaState(
  client: MaintenanceSqlClient,
  initializationId: string,
  family: MaintenanceDatabaseFamily,
  digest: string
): Promise<'empty' | 'initialized'> {
  const namespaces = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_namespace
      WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public','information_schema')`
  );
  if (namespaces.rows[0]?.count !== '0') invalid();
  const objects = await client.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')`
  );
  if (objects.rows.length > 0) {
    if (!objects.rows.some((row) => row.name === 'authrim_aws_schema_initialization')) invalid();
    const prior = await client.query<{ initialization_id: string; family: string; digest: string }>(
      'SELECT initialization_id, family, digest FROM authrim_aws_schema_initialization'
    );
    if (
      prior.rows.length !== 1 ||
      prior.rows[0].initialization_id !== initializationId ||
      prior.rows[0].family !== family ||
      prior.rows[0].digest !== digest
    )
      invalid();
    return 'initialized';
  }
  // Standalone functions and enum/domain/composite types also make a fresh target nonempty.
  const functions = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'`
  );
  const types = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'`
  );
  if (functions.rows[0]?.count !== '0' || types.rows[0]?.count !== '0') invalid();
  return 'empty';
}

export async function initializeMaintenanceDatabases(input: {
  master: MaintenanceSqlClient;
  initializationId: string;
  databases: MaintenanceDatabases;
  migrations: MaintenanceMigrations;
  /** Required exactly when the admin family takes part. */
  adminRuntime?: MaintenanceRuntimeRole;
  /** The SELECT-only Core and PII roles of the admin console; required exactly with adminRuntime. */
  adminReaders?: MaintenanceAdminReaders;
  /**
   * The Admin API's Core writer role (`<core database>_admin_writer`); only with adminRuntime, and
   * required when its profile is `directory` or `clients`. Granted writes only at those profiles.
   */
  adminCoreWriter?: MaintenanceReaderRole;
  /**
   * The Admin API's Lookup writer role (`<lookup database>_admin_writer`); required exactly when the
   * lookup family takes part, which needs adminRuntime and adminCoreWriter, and required by the
   * `clients` profile. Granted writes only at that profile.
   */
  adminLookupWriter?: MaintenanceReaderRole;
  /**
   * The Admin API's PII writer role (`<pii database>_admin_writer`); only with adminLookupWriter,
   * and required by the `users` profile. Granted writes only at that profile.
   */
  adminPiiWriter?: MaintenanceReaderRole;
  /** The Control database's SELECT-only runtime role; required exactly when control takes part. */
  controlRuntime?: MaintenanceReaderRole;
  /**
   * The tenant runtime's roles (a fresh environment's Core and PII end-user roles, Admin settings
   * reader and the two passkey route publication roles); only with adminRuntime and the Lookup
   * family. Absent: none is created nor granted.
   */
  tenantRuntimeReaders?: MaintenanceTenantRuntimeReaders;
  /**
   * The scheduled background task (`AdminTaskFunction`) login roles (`<family>_maintenance` on
   * `admin`, `core`, `pii`, `control`); only with `adminRuntime` and `controlRuntime`.
   */
  maintenanceTaskRoles?: MaintenanceTaskRoles;
  clientFactory?: MaintenanceSqlFactory;
  /** Told the Admin runtime role's profile actually applied (see `effectiveAdminRuntimeProfile`). */
  onAdminRuntimeProfile?: (profile: AdminDatabaseProfile) => void;
  now?: () => number;
}): Promise<Array<{ family: MaintenanceDatabaseFamily; database: string; schemaSha256: string }>> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.initializationId)) invalid();
  const factory = input.clientFactory ?? createMaintenanceSqlClient;
  // An optional family takes part only when both its database and its migrations are given.
  const optional = OPTIONAL_DATABASE_FAMILIES.filter((family) => {
    if ((input.databases[family] === undefined) !== (input.migrations[family] === undefined))
      invalid();
    return input.databases[family] !== undefined;
  });
  const families: MaintenanceDatabaseFamily[] = [...DATABASE_FAMILIES, ...optional];
  const target = (family: MaintenanceDatabaseFamily) => input.databases[family] ?? invalid();
  const schemaFor = (family: MaintenanceDatabaseFamily) => input.migrations[family] ?? invalid();
  const names = families.map((family) => target(family).name);
  if (new Set(names).size !== families.length) invalid();
  const runtime = input.adminRuntime;
  if ((runtime === undefined) !== (input.databases.admin === undefined)) invalid();
  if (
    runtime &&
    (runtime.user !== `${target('admin').name}_runtime` ||
      names.includes(runtime.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(runtime.password) ||
      !(ADMIN_DATABASE_PROFILES as readonly string[]).includes(runtime.profile))
  )
    invalid();
  const readers = input.adminReaders;
  if ((readers === undefined) !== (runtime === undefined)) invalid();
  const readerRoles = readers
    ? ADMIN_READER_FAMILIES.map((family) => ({ family, role: readers[family] ?? invalid() }))
    : [];
  for (const { family, role } of readerRoles) {
    if (
      role.user !== `${target(family).name}_reader` ||
      names.includes(role.user) ||
      role.user === runtime?.user ||
      !/^[A-Za-z0-9_-]{43}$/u.test(role.password)
    )
      invalid();
    identifier(role.user);
  }
  const writer = input.adminCoreWriter;
  if (writer !== undefined && runtime === undefined) invalid();
  if (
    (runtime?.profile === 'directory' ||
      runtime?.profile === 'clients' ||
      runtime?.profile === 'users' ||
      runtime?.profile === 'tenants') &&
    writer === undefined
  )
    invalid();
  if (
    writer &&
    (writer.user !== `${target('core').name}_admin_writer` ||
      names.includes(writer.user) ||
      writer.user === runtime?.user ||
      readerRoles.some(({ role }) => role.user === writer.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(writer.password))
  )
    invalid();
  if (writer) identifier(writer.user);
  const lookupWriter = input.adminLookupWriter;
  if ((lookupWriter === undefined) !== (input.databases.lookup === undefined)) invalid();
  if (lookupWriter !== undefined && writer === undefined) invalid();
  if (
    (runtime?.profile === 'clients' ||
      runtime?.profile === 'users' ||
      runtime?.profile === 'tenants') &&
    lookupWriter === undefined
  )
    invalid();
  if (
    lookupWriter &&
    (lookupWriter.user !== `${target('lookup').name}_admin_writer` ||
      names.includes(lookupWriter.user) ||
      lookupWriter.user === runtime?.user ||
      lookupWriter.user === writer?.user ||
      readerRoles.some(({ role }) => role.user === lookupWriter.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(lookupWriter.password))
  )
    invalid();
  if (lookupWriter) identifier(lookupWriter.user);
  const piiWriter = input.adminPiiWriter;
  if (piiWriter !== undefined && lookupWriter === undefined) invalid();
  if ((runtime?.profile === 'users' || runtime?.profile === 'tenants') && piiWriter === undefined)
    invalid();
  if (
    piiWriter &&
    (piiWriter.user !== `${target('pii').name}_admin_writer` ||
      names.includes(piiWriter.user) ||
      piiWriter.user === runtime?.user ||
      piiWriter.user === writer?.user ||
      piiWriter.user === lookupWriter?.user ||
      readerRoles.some(({ role }) => role.user === piiWriter.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(piiWriter.password))
  )
    invalid();
  if (piiWriter) identifier(piiWriter.user);
  const control = input.controlRuntime;
  if ((control === undefined) !== (input.databases.control === undefined)) invalid();
  if (
    control &&
    (control.user !== `${target('control').name}_runtime` ||
      names.includes(control.user) ||
      control.user === runtime?.user ||
      control.user === writer?.user ||
      control.user === lookupWriter?.user ||
      control.user === piiWriter?.user ||
      readerRoles.some(({ role }) => role.user === control.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(control.password))
  )
    invalid();
  if (control) identifier(control.user);
  const tenantReaders = input.tenantRuntimeReaders;
  if (tenantReaders !== undefined && runtime === undefined) invalid();
  const tenantReaderRoles = tenantReaders
    ? [
        { family: 'core' as const, role: tenantReaders.coreEndUser, suffix: '_end_user' },
        {
          family: 'admin' as const,
          role: tenantReaders.settingsReader,
          suffix: '_settings_reader',
        },
        { family: 'pii' as const, role: tenantReaders.piiEndUser, suffix: '_end_user' },
        {
          family: 'core' as const,
          role: tenantReaders.coreEndUserPublication,
          suffix: '_end_user_route',
        },
        {
          family: 'lookup' as const,
          role: tenantReaders.lookupEndUserPublication,
          suffix: '_end_user_route',
        },
        {
          family: 'admin' as const,
          role: tenantReaders.identityMappingReader,
          suffix: TENANT_MAPPING_READER_SUFFIX,
        },
        {
          family: 'admin' as const,
          role: tenantReaders.identityMappingReviewWriter,
          suffix: TENANT_MAPPING_REVIEW_SUFFIX,
        },
      ]
    : [];
  const otherRoles = [
    runtime?.user,
    writer?.user,
    lookupWriter?.user,
    piiWriter?.user,
    control?.user,
    ...readerRoles.map(({ role }) => role.user),
  ];
  for (const { family, role, suffix } of tenantReaderRoles) {
    if (
      role === undefined ||
      role.user !== `${target(family).name}${suffix}` ||
      names.includes(role.user) ||
      otherRoles.includes(role.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(role.password)
    )
      invalid();
    identifier(role.user);
  }
  if (
    tenantReaders &&
    new Set(tenantReaderRoles.map(({ role }) => role?.user)).size !== tenantReaderRoles.length
  )
    invalid();
  const taskRolesInput = input.maintenanceTaskRoles;
  if (taskRolesInput !== undefined && (runtime === undefined || control === undefined)) invalid();
  const taskRoles = taskRolesInput
    ? MAINTENANCE_TASK_FAMILIES.map((family) => ({
        family,
        role: taskRolesInput[family] ?? invalid(),
      }))
    : [];
  const preTaskRoleUsers = [...otherRoles, ...tenantReaderRoles.map(({ role }) => role.user)];
  for (const { family, role } of taskRoles) {
    if (
      role.user !== `${target(family).name}${MAINTENANCE_TASK_ROLE_SUFFIX}` ||
      names.includes(role.user) ||
      preTaskRoleUsers.includes(role.user) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(role.password)
    )
      invalid();
    identifier(role.user);
  }
  if (taskRolesInput && new Set(taskRoles.map(({ role }) => role.user)).size !== taskRoles.length)
    invalid();
  const marker = `authrim-initialization:${input.initializationId}`;
  const before = await inspectMaintenanceTargets(input.master, [
    ...names,
    ...(runtime ? [runtime.user] : []),
    ...readerRoles.map(({ role }) => role.user),
    ...(writer ? [writer.user] : []),
    ...(lookupWriter ? [lookupWriter.user] : []),
    ...(piiWriter ? [piiWriter.user] : []),
    ...(control ? [control.user] : []),
    ...tenantReaderRoles.map(({ role }) => role.user),
    ...taskRoles.map(({ role }) => role.user),
  ]);
  // Preflight all destinations before changing any one of them.
  for (const family of families) {
    const db = target(family);
    identifier(db.name);
    identifier(db.user);
    if (db.name !== db.user || !/^[A-Za-z0-9_-]{43}$/u.test(db.password)) invalid();
    const role = before.roles.find((row) => row.name === db.user);
    const existing = before.databases.find((row) => row.name === db.name);
    if (role && (role.marker !== marker || !role.safe)) invalid();
    if (
      existing &&
      (!role ||
        existing.owner !== db.user ||
        (existing.marker !== null && existing.marker !== marker))
    )
      invalid();
  }
  if (runtime) {
    const role = before.roles.find((row) => row.name === runtime.user);
    if (
      (role && (role.marker !== marker || !role.safe)) ||
      before.databases.some((row) => row.name === runtime.user)
    )
      invalid();
  }
  for (const reader of [
    ...readerRoles.map(({ role }) => role),
    ...(writer ? [writer] : []),
    ...(lookupWriter ? [lookupWriter] : []),
    ...(piiWriter ? [piiWriter] : []),
    ...(control ? [control] : []),
    ...tenantReaderRoles.map(({ role }) => role),
    ...taskRoles.map(({ role }) => role),
  ]) {
    const role = before.roles.find((row) => row.name === reader.user);
    if (
      (role && (role.marker !== marker || !role.safe)) ||
      before.databases.some((row) => row.name === reader.user)
    )
      invalid();
  }
  for (const family of families) {
    const db = target(family);
    if (!before.databases.some((row) => row.name === db.name)) continue;
    const client = factory(db.connectionString);
    await client.connect();
    try {
      await assertMaintenanceTls(client);
      await assertSchemaState(client, input.initializationId, family, schemaFor(family).digest);
    } finally {
      await client.end();
    }
  }
  const masterIdentity = await input.master.query<{ name: string }>('SELECT current_user AS name');
  const masterName = masterIdentity.rows[0]?.name;
  if (!masterName) invalid();
  const receipt: Array<{
    family: MaintenanceDatabaseFamily;
    database: string;
    schemaSha256: string;
  }> = [];
  for (const family of families) {
    const db = target(family);
    if (!before.roles.some((role) => role.name === db.user)) {
      await input.master.query('BEGIN');
      try {
        await input.master.query(
          `CREATE ROLE ${identifier(db.user)} LOGIN PASSWORD ${literal(db.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        await input.master.query(`COMMENT ON ROLE ${identifier(db.user)} IS ${literal(marker)}`);
        // PostgreSQL 17 requires membership with SET for a non-superuser creating a DB owner.
        await input.master.query(
          `GRANT ${identifier(db.user)} TO ${identifier(masterName)} WITH SET TRUE, INHERIT FALSE`
        );
        await input.master.query('COMMIT');
      } catch (error) {
        await input.master.query('ROLLBACK');
        throw error;
      }
    }
    if (!before.databases.some((database) => database.name === db.name)) {
      await input.master.query(
        `CREATE DATABASE ${identifier(db.name)} OWNER ${identifier(db.user)} TEMPLATE template0 ENCODING 'UTF8'`
      );
    }
    await input.master.query(`SET ROLE ${identifier(db.user)}`);
    try {
      await input.master.query(`REVOKE ALL ON DATABASE ${identifier(db.name)} FROM PUBLIC`);
      await input.master.query(`COMMENT ON DATABASE ${identifier(db.name)} IS ${literal(marker)}`);
    } finally {
      await input.master.query('RESET ROLE');
    }
    const client = factory(db.connectionString);
    await client.connect();
    try {
      await assertMaintenanceTls(client);
      const schema = schemaFor(family);
      await client.query('BEGIN');
      try {
        const priorState = await assertSchemaState(
          client,
          input.initializationId,
          family,
          schema.digest
        );
        if (priorState === 'empty') {
          await client.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
          await client.query(schema.sql);
          await client.query(`CREATE TABLE authrim_aws_schema_initialization (
            initialization_id text PRIMARY KEY, family text NOT NULL, digest text NOT NULL)`);
          await client.query('INSERT INTO authrim_aws_schema_initialization VALUES ($1,$2,$3)', [
            input.initializationId,
            family,
            schema.digest,
          ]);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      receipt.push({ family, database: db.name, schemaSha256: schema.digest });
    } finally {
      await client.end();
    }
  }
  let appliedProfile: AdminDatabaseProfile | undefined;
  if (runtime) {
    const now = input.now ?? Date.now;
    await applyRuntimeRole({
      master: input.master,
      owner: target('admin'),
      runtime,
      // Chosen inside the grant transaction, under the maintenance lock that issue-admin-setup
      // and close-admin-setup also hold: setup cannot close between the check and the grant.
      statements: async (client) => {
        const profile = await effectiveAdminRuntimeProfile(client, runtime.profile, now());
        appliedProfile = profile;
        input.onAdminRuntimeProfile?.(profile);
        return adminRuntimeGrantStatements(runtime.user, profile);
      },
      marker,
      exists: before.roles.some((role) => role.name === runtime.user),
      factory,
    });
  }
  for (const { family, role } of readerRoles)
    await applyRuntimeRole({
      master: input.master,
      owner: target(family),
      runtime: role,
      statements: adminReaderGrantStatements(family, role.user),
      marker,
      exists: before.roles.some((row) => row.name === role.user),
      factory,
    });
  // After the Admin role's: its writes follow the profile the Admin role was actually given.
  if (writer)
    await applyRuntimeRole({
      master: input.master,
      owner: target('core'),
      runtime: writer,
      statements: adminCoreWriterGrantStatements(writer.user, appliedProfile ?? invalid()),
      marker,
      exists: before.roles.some((row) => row.name === writer.user),
      factory,
    });
  if (lookupWriter)
    await applyRuntimeRole({
      master: input.master,
      owner: target('lookup'),
      runtime: lookupWriter,
      statements: adminLookupWriterGrantStatements(lookupWriter.user, appliedProfile ?? invalid()),
      marker,
      exists: before.roles.some((row) => row.name === lookupWriter.user),
      factory,
    });
  if (piiWriter)
    await applyRuntimeRole({
      master: input.master,
      owner: target('pii'),
      runtime: piiWriter,
      statements: adminPiiWriterGrantStatements(piiWriter.user, appliedProfile ?? invalid()),
      marker,
      exists: before.roles.some((row) => row.name === piiWriter.user),
      factory,
    });
  if (control)
    await applyRuntimeRole({
      master: input.master,
      owner: target('control'),
      runtime: control,
      statements: controlRuntimeGrantStatements(control.user),
      marker,
      exists: before.roles.some((row) => row.name === control.user),
      factory,
    });
  // The tenant runtime's roles: created once, their rights re-applied on every run.
  for (const { family, role, suffix } of tenantReaderRoles)
    await applyRuntimeRole({
      master: input.master,
      owner: target(family),
      runtime: role,
      statements: tenantRuntimeRoleGrantStatements(family, suffix, role.user),
      marker,
      exists: before.roles.some((row) => row.name === role.user),
      factory,
    });
  for (const { family, role } of taskRoles)
    await applyRuntimeRole({
      master: input.master,
      owner: target(family),
      runtime: role,
      statements: maintenanceTaskRoleGrantStatements(family, role.user),
      marker,
      exists: before.roles.some((row) => row.name === role.user),
      factory,
    });
  return receipt;
}

/** The grant statements of the tenant runtime's role on `family` named with `suffix`. */
function tenantRuntimeRoleGrantStatements(
  family: MaintenanceDatabaseFamily,
  suffix: string,
  user: string
): string[] {
  if (family === 'lookup') return tenantLookupPublicationGrantStatements(user);
  if (family === 'pii') return tenantPiiEndUserGrantStatements(user);
  if (family === 'core')
    return suffix === '_end_user'
      ? tenantCoreEndUserGrantStatements(user)
      : tenantCorePublicationGrantStatements(user);
  if (suffix === TENANT_MAPPING_READER_SUFFIX)
    return adminIdentityMappingReaderGrantStatements(user);
  if (suffix === TENANT_MAPPING_REVIEW_SUFFIX)
    return adminIdentityMappingReviewWriterGrantStatements(user);
  return adminSettingsReaderGrantStatements(user);
}

/**
 * The Admin runtime profile `initialize` applies. `setup` falls back to `read_only` once setup is
 * closed on the Admin database (the first administrator has a super-admin assignment and an
 * active passkey: `adminSetupClosedSql`, the predicate of close-admin-setup and the m0_setup
 * routes). So re-running `initialize` after close-admin-setup, with the stack still at the setup
 * profile, never grants the setup writes again. A database with no administrator yet gets `setup`.
 */
export async function effectiveAdminRuntimeProfile(
  client: MaintenanceSqlClient,
  configured: AdminDatabaseProfile,
  now: number
): Promise<AdminDatabaseProfile> {
  if (configured !== 'setup') return configured;
  const closed = await client.query(adminSetupClosedSql('$1'), [now]);
  return closed.rows.length > 0 ? 'read_only' : 'setup';
}

/**
 * Creates a restricted login role once and re-applies its rights on every run: CONNECT on its
 * own database only, and the given table statements run as that database's owner.
 */
async function applyRuntimeRole({
  master,
  owner,
  runtime,
  statements,
  marker,
  exists,
  factory,
}: {
  master: MaintenanceSqlClient;
  owner: MaintenanceDatabase;
  runtime: Pick<MaintenanceRuntimeRole, 'user' | 'password'>;
  /** Fixed statements, or chosen on the owner connection inside the grant transaction. */
  statements: readonly string[] | ((client: MaintenanceSqlClient) => Promise<readonly string[]>);
  marker: string;
  exists: boolean;
  factory: MaintenanceSqlFactory;
}): Promise<void> {
  if (!exists) {
    await master.query('BEGIN');
    try {
      await master.query(
        `CREATE ROLE ${identifier(runtime.user)} LOGIN PASSWORD ${literal(runtime.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      await master.query(`COMMENT ON ROLE ${identifier(runtime.user)} IS ${literal(marker)}`);
      await master.query('COMMIT');
    } catch (error) {
      await master.query('ROLLBACK');
      throw error;
    }
  }
  await master.query(`SET ROLE ${identifier(owner.user)}`);
  try {
    await master.query(
      `GRANT CONNECT ON DATABASE ${identifier(owner.name)} TO ${identifier(runtime.user)}`
    );
  } finally {
    await master.query('RESET ROLE');
  }
  const client = factory(owner.connectionString);
  await client.connect();
  try {
    await assertMaintenanceTls(client);
    await client.query('BEGIN');
    try {
      const chosen = typeof statements === 'function' ? await statements(client) : statements;
      for (const sql of chosen) await client.query(sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** Nonsecret reconciliation counts for the restored tenant, not database-wide row values. */
export async function countMaintenanceRows(
  databases: Record<DatabaseFamily, MaintenanceDatabase>,
  tenantId: string,
  clientFactory: MaintenanceSqlFactory = createMaintenanceSqlClient
): Promise<Record<string, number>> {
  const tables: Record<DatabaseFamily, string[]> = {
    core: ['identity_accounts', 'passkeys', 'external_identity_providers'],
    pii: ['account_pii_records'],
    state: [
      'authrim_aws_account_auth_state',
      'authrim_aws_passkey_counters',
      'authrim_aws_saml_persistent_nameids',
      'authrim_aws_restore_activations',
    ],
  };
  const counts: Record<string, number> = {};
  for (const family of DATABASE_FAMILIES) {
    const client = clientFactory(databases[family].connectionString);
    await client.connect();
    try {
      await assertMaintenanceTls(client);
      for (const table of tables[family]) {
        const result = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ${identifier(table)} WHERE tenant_id=$1`,
          [tenantId]
        );
        const count = Number(result.rows[0]?.count);
        if (!Number.isSafeInteger(count) || count < 0) invalid();
        counts[`${family}.${table}`] = count;
      }
    } finally {
      await client.end();
    }
  }
  return counts;
}
