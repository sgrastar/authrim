import type { MigrationSchemaFamily } from '../services/control-plane/migration-stream-contract';

/**
 * `setup` exists for the Admin family only: `read_only` plus the writes that enrol the first
 * platform administrator's passkey through a setup token (see `setupWriteExceptions`).
 * `settings` likewise: `read_only` plus the writes of a Settings API save committed with its admin
 * audit record (see `settingsWriteExceptions`).
 * `administration` likewise: `settings` plus the writes of managing the administrators themselves,
 * each committed with its admin audit record (see `administrationWriteExceptions`).
 * `directory` likewise: `administration` plus the Admin-side writes of the tenant and client writes
 * of the Admin API (see `directoryWriteExceptions`). Their Core-side writes are not a profile of the
 * Core runtime role: a separate login role holds them (see `adminDirectoryWriterExceptions`).
 * `clients` likewise: `directory` on the Admin side (it adds no Admin-side write: the client create
 * and delete record only audit intents and outcomes), with the Admin API's writer roles also given
 * `adminClientWriterExceptions` (Core: creating and deleting a client; Lookup: its discovery alias).
 * `users` likewise: `clients` plus the Admin-side writes of creating and deleting a user (see
 * `usersWriteExceptions`), with the writer roles also given `adminUserWriterExceptions` (Core,
 * Lookup and PII).
 */
export type RuntimeDatabaseProfile =
  | 'read_write'
  | 'read_only'
  | 'setup'
  | 'settings'
  | 'administration'
  | 'directory'
  | 'clients'
  | 'users'
  | 'tenants';

/**
 * The level an Admin API writer login role (`<database>_admin_writer`) is granted at: `directory`
 * (`m3_directory`), `clients` (`m4_clients`), `users` (`m5_users`) or `tenants` (`m6_tenants`).
 * Each includes the one before it.
 */
export type AdminWriterLevel = 'directory' | 'clients' | 'users' | 'tenants';

export interface StandbyWriteException {
  table: string;
  /**
   * Whole-table privileges granted even in `read_only` standby mode (e.g. session create/logout).
   */
  tablePrivileges?: readonly ('INSERT' | 'DELETE')[];
  /** Specific columns permitted for `UPDATE` in `read_only` standby mode (e.g. passkey counter). */
  updatableColumns?: readonly string[];
  /**
   * An `INSERT` of these columns only (never beside a whole-table INSERT): a column the list does
   * not name keeps its default, so a role that inserts a row of one kind cannot fill in what a row
   * of another kind needs.
   */
  insertableColumns?: readonly string[];
}

export interface RuntimeRolePermissionManifest {
  family: MigrationSchemaFamily;
  /** Every runtime-accessible table in the PostgreSQL stream for this family. */
  tables: readonly string[];
  /** Every runtime-accessible view in the PostgreSQL stream for this family. */
  views: readonly string[];
  /** Migration bookkeeping tables excluded from runtime role grants (if present in the stream). */
  migrationTables?: readonly string[];
  /** Minimal write exceptions permitted when the runtime is mounted in `read_only` mode. */
  readOnlyWriteExceptions: readonly StandbyWriteException[];
  /**
   * The writes the `setup` profile adds to `read_only`. A family without this list refuses the
   * `setup` profile.
   */
  setupWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes the `settings` profile adds to `read_only`. A family without this list refuses the
   * `settings` profile.
   */
  settingsWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes the `administration` profile adds to `settings` (whose list it also needs). A
   * family without both lists refuses the `administration` profile.
   */
  administrationWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes the `directory` profile adds to `administration` (whose lists it also needs). A
   * family without all three lists refuses the `directory` profile.
   */
  directoryWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes the `users` profile adds to `clients` (whose lists it also needs). A family
   * without all four lists refuses the `users` profile.
   */
  usersWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes the `tenants` profile adds to `users` (whose lists it also needs). A family
   * without all five lists refuses the `tenants` profile.
   */
  tenantsWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The writes of the Admin API's own Core login role (`<core database>_admin_writer`): SELECT on
   * every manifest table, as the SELECT-only reader, plus these and nothing else. Never the Core
   * runtime role's profile: none of `readOnlyWriteExceptions` applies to it.
   */
  adminDirectoryWriterExceptions?: readonly StandbyWriteException[];
  /**
   * What the same writer login role (`<database>_admin_writer`) holds in addition at the `clients`
   * profile (the `m4_clients` Admin API: client create and delete). A family may have this list
   * alone (Lookup: its writer exists only for that profile).
   */
  adminClientWriterExceptions?: readonly StandbyWriteException[];
  /**
   * What the same writer login role holds in addition at the `users` level (creating and deleting
   * a user). A family may have this list alone (PII: its writer exists only for that level).
   */
  adminUserWriterExceptions?: readonly StandbyWriteException[];
  /**
   * What the same writer login role holds in addition at the `tenants` level (creating and
   * provisioning a tenant).
   */
  adminTenantWriterExceptions?: readonly StandbyWriteException[];
  /**
   * The tables the writer login role may SELECT, where that is fewer than every manifest table and
   * view (Lookup: only the tables its alias statements read). Absent: every manifest table and
   * view, as the SELECT-only reader (Core, PII). Read through `adminWriterReadTablesFor`.
   */
  adminWriterReadTables?: readonly string[];
  /**
   * The tables the writer login role may SELECT in addition at the `users` level only (Lookup:
   * the identifier rows and claims of the account directory). Only beside `adminWriterReadTables`.
   */
  adminUserWriterReadTables?: readonly string[];
  /**
   * The tables the tenant runtime's end-user login role (`<database>_end_user`) may SELECT, where
   * that is fewer than every manifest table (PII: what sign-in reads and writes there). Absent:
   * every manifest table (Core). Read through `tenantRuntimeRoleGrant`.
   */
  endUserReadTables?: readonly string[];
  /**
   * The writes of that end-user role besides its reads (Core: consuming a passkey enrolment link
   * and signing in; PII: the answers of a Flow screen). Absent: the role writes nothing. Read
   * through `tenantRuntimeRoleGrant`.
   */
  endUserWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The tables the tenant runtime's publication login role (`<database>_end_user_route`)
   * may SELECT: what publishing a passkey's Lookup route reads on this database. A family without
   * the list has no such role.
   */
  endUserPublicationReadTables?: readonly string[];
  /** The writes of that publication role, beside its reads. */
  endUserPublicationWriteExceptions?: readonly StandbyWriteException[];
  /**
   * The tables the scheduled maintenance login role (`<database>_maintenance`, used only by the
   * non-HTTP scheduled task function) may SELECT when fewer than every manifest table and view.
   * Absent: every manifest table and view.
   */
  maintenanceReadTables?: readonly string[];
  /**
   * The exact least-privilege writes of `<database>_maintenance` (scheduled Iceberg log
   * export/GC/erasure, audit subject anonymization mapping, publication reconciliation, and
   * expired operational row cleanup). Never inherits Admin API client/directory/user writer roles.
   */
  maintenanceWriteExceptions?: readonly StandbyWriteException[];
}

const PG_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;

function pgIdentifier(name: string): string {
  if (!PG_IDENTIFIER.test(name)) {
    throw new Error(`runtime_role_permission_invalid_identifier:${name}`);
  }
  return `"${name}"`;
}

function exceptionGrantStatements(
  exceptions: readonly StandbyWriteException[],
  grantee: string
): string[] {
  const statements: string[] = [];
  for (const exception of exceptions) {
    const targetTable = pgIdentifier(exception.table);
    if (exception.tablePrivileges && exception.tablePrivileges.length > 0) {
      statements.push(
        `GRANT ${exception.tablePrivileges.join(', ')} ON TABLE ${targetTable} TO ${grantee}`
      );
    }
    if (exception.insertableColumns && exception.insertableColumns.length > 0) {
      if (exception.tablePrivileges?.includes('INSERT'))
        throw new Error(`runtime_role_permission_insert_ambiguous:${exception.table}`);
      const cols = exception.insertableColumns.map(pgIdentifier).join(', ');
      statements.push(`GRANT INSERT (${cols}) ON TABLE ${targetTable} TO ${grantee}`);
    }
    if (exception.updatableColumns && exception.updatableColumns.length > 0) {
      const cols = exception.updatableColumns.map(pgIdentifier).join(', ');
      statements.push(`GRANT UPDATE (${cols}) ON TABLE ${targetTable} TO ${grantee}`);
    }
  }
  return statements;
}

/**
 * Generate revocable, idempotent PostgreSQL GRANT statements for a family's runtime role.
 * Everything in `public` is revoked first in the same transaction so switching between
 * `read_write`, `read_only` and `setup` (or dropping a column/table) converges cleanly.
 */
export function buildPostgresRuntimeGrantStatements(
  manifest: RuntimeRolePermissionManifest,
  granteeRole: string,
  profile: RuntimeDatabaseProfile
): string[] {
  if (
    (profile !== 'read_write' &&
      profile !== 'read_only' &&
      profile !== 'setup' &&
      profile !== 'settings' &&
      profile !== 'administration' &&
      profile !== 'directory' &&
      profile !== 'clients' &&
      profile !== 'users' &&
      profile !== 'tenants') ||
    (profile === 'setup' && !manifest.setupWriteExceptions?.length) ||
    (profile === 'settings' && !manifest.settingsWriteExceptions?.length) ||
    ((profile === 'administration' ||
      profile === 'directory' ||
      profile === 'clients' ||
      profile === 'users' ||
      profile === 'tenants') &&
      (!manifest.settingsWriteExceptions?.length ||
        !manifest.administrationWriteExceptions?.length)) ||
    ((profile === 'directory' ||
      profile === 'clients' ||
      profile === 'users' ||
      profile === 'tenants') &&
      !manifest.directoryWriteExceptions?.length) ||
    ((profile === 'users' || profile === 'tenants') && !manifest.usersWriteExceptions?.length) ||
    (profile === 'tenants' && !manifest.tenantsWriteExceptions?.length)
  ) {
    throw new Error(`runtime_role_permission_invalid_profile:${String(profile)}`);
  }
  const grantee = pgIdentifier(granteeRole);
  const tables = manifest.tables.map(pgIdentifier);
  const views = manifest.views.map(pgIdentifier);
  const statements: string[] = [
    `GRANT USAGE ON SCHEMA public TO ${grantee}`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${grantee}`,
  ];

  if (profile === 'read_write') {
    if (tables.length > 0) {
      statements.push(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${tables.join(', ')} TO ${grantee}`
      );
    }
    if (views.length > 0) {
      statements.push(`GRANT SELECT ON TABLE ${views.join(', ')} TO ${grantee}`);
    }
    return statements;
  }

  const readTargets = [...tables, ...views];
  if (readTargets.length > 0) {
    statements.push(`GRANT SELECT ON TABLE ${readTargets.join(', ')} TO ${grantee}`);
  }
  for (const exceptions of profileWriteExceptions(manifest, profile)) {
    statements.push(...exceptionGrantStatements(exceptions, grantee));
  }
  return statements;
}

/** The write exceptions a restricted profile grants, in grant order (`read_only`'s first). */
function profileWriteExceptions(
  manifest: RuntimeRolePermissionManifest,
  profile: Exclude<RuntimeDatabaseProfile, 'read_write'>
): ReadonlyArray<readonly StandbyWriteException[]> {
  return [
    manifest.readOnlyWriteExceptions,
    ...(profile === 'setup' ? [manifest.setupWriteExceptions ?? []] : []),
    ...(profile === 'settings' ||
    profile === 'administration' ||
    profile === 'directory' ||
    profile === 'clients' ||
    profile === 'users' ||
    profile === 'tenants'
      ? [manifest.settingsWriteExceptions ?? []]
      : []),
    ...(profile === 'administration' ||
    profile === 'directory' ||
    profile === 'clients' ||
    profile === 'users' ||
    profile === 'tenants'
      ? [manifest.administrationWriteExceptions ?? []]
      : []),
    ...(profile === 'directory' ||
    profile === 'clients' ||
    profile === 'users' ||
    profile === 'tenants'
      ? [manifest.directoryWriteExceptions ?? []]
      : []),
    ...(profile === 'users' || profile === 'tenants' ? [manifest.usersWriteExceptions ?? []] : []),
    ...(profile === 'tenants' ? [manifest.tenantsWriteExceptions ?? []] : []),
  ];
}

/** One privilege a runtime role holds under a profile: on a table, or on one column of it. */
export interface RuntimeRolePrivilege {
  table: string;
  privilege: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  /**
   * Set for a column privilege: `UPDATE` of one column, or an `INSERT` or `SELECT` limited to the
   * columns listed this way.
   */
  column?: string;
}

/** The privileges one write exception grants, in the order its statements grant them. */
function exceptionPrivileges(exception: StandbyWriteException): RuntimeRolePrivilege[] {
  return [
    ...(exception.tablePrivileges ?? []).map((privilege) => ({
      table: exception.table,
      privilege,
    })),
    ...(exception.insertableColumns ?? []).map((column) => ({
      table: exception.table,
      privilege: 'INSERT' as const,
      column,
    })),
    ...(exception.updatableColumns ?? []).map((column) => ({
      table: exception.table,
      privilege: 'UPDATE' as const,
      column,
    })),
  ];
}

/**
 * Every privilege `buildPostgresRuntimeGrantStatements` grants for a profile, one per table (or
 * column), read from the same manifest lists: what a role left as that profile's grants holds.
 * For a readiness check of a connected role.
 */
export function runtimeRolePrivileges(
  manifest: RuntimeRolePermissionManifest,
  profile: RuntimeDatabaseProfile
): RuntimeRolePrivilege[] {
  // The same profile validation as the grant statements (unknown or unsupported profiles throw).
  buildPostgresRuntimeGrantStatements(manifest, 'runtime_role_privileges_check', profile);
  const targets = [...manifest.tables, ...manifest.views];
  if (profile === 'read_write')
    return [
      ...manifest.tables.flatMap((table) =>
        (['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const).map((privilege) => ({
          table,
          privilege,
        }))
      ),
      ...manifest.views.map((table) => ({ table, privilege: 'SELECT' as const })),
    ];
  const privileges: RuntimeRolePrivilege[] = targets.map((table) => ({
    table,
    privilege: 'SELECT',
  }));
  for (const exceptions of profileWriteExceptions(manifest, profile))
    for (const exception of exceptions) privileges.push(...exceptionPrivileges(exception));
  return privileges;
}

/**
 * Generate PostgreSQL statements for a role that may only read a family's manifest tables and
 * views (e.g. the admin console's reader of a tenant's Core or PII database). Unlike the
 * `read_only` profile, no `readOnlyWriteExceptions` apply: those exist for a standby tenant
 * runtime, not for a reader. Everything in `public` is revoked first so re-runs converge.
 */
export function buildPostgresSelectOnlyGrantStatements(
  manifest: RuntimeRolePermissionManifest,
  granteeRole: string
): string[] {
  const grantee = pgIdentifier(granteeRole);
  const excluded = new Set(manifest.migrationTables ?? []);
  const readTargets = [...manifest.tables, ...manifest.views];
  if (readTargets.some((name) => excluded.has(name))) {
    throw new Error('runtime_role_permission_migration_table_granted');
  }
  const statements: string[] = [
    `GRANT USAGE ON SCHEMA public TO ${grantee}`,
    `REVOKE CREATE ON SCHEMA public FROM ${grantee}`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${grantee}`,
    `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${grantee}`,
  ];
  if (readTargets.length > 0) {
    statements.push(
      `GRANT SELECT ON TABLE ${readTargets.map(pgIdentifier).join(', ')} TO ${grantee}`
    );
  }
  return statements;
}

/**
 * The writes an Admin API writer login role holds when enabled at a level:
 * `adminDirectoryWriterExceptions`, plus `adminClientWriterExceptions` from the `clients` level,
 * plus `adminUserWriterExceptions` at the `users` level. A manifest without the list of the level
 * asked for (`clients`: the client list; `users`: the user list), or with no list at all at
 * `directory`, refuses.
 */
function adminWriterExceptions(
  manifest: RuntimeRolePermissionManifest,
  level: AdminWriterLevel
): StandbyWriteException[] {
  if (level === 'clients' && !manifest.adminClientWriterExceptions?.length)
    throw new Error('runtime_role_permission_invalid_profile:clients');
  if (level === 'users' && !manifest.adminUserWriterExceptions?.length)
    throw new Error('runtime_role_permission_invalid_profile:users');
  if (
    level === 'tenants' &&
    !manifest.adminUserWriterExceptions?.length &&
    !manifest.adminTenantWriterExceptions?.length
  )
    throw new Error('runtime_role_permission_invalid_profile:tenants');
  const exceptions = [
    ...(manifest.adminDirectoryWriterExceptions ?? []),
    ...(level !== 'directory' ? (manifest.adminClientWriterExceptions ?? []) : []),
    ...(level === 'users' || level === 'tenants' ? (manifest.adminUserWriterExceptions ?? []) : []),
    ...(level === 'tenants' ? (manifest.adminTenantWriterExceptions ?? []) : []),
  ];
  if (!exceptions.length) throw new Error('runtime_role_permission_invalid_profile:directory');
  return exceptions;
}

/**
 * The tables a family's writer login role may SELECT at a level: `undefined` when the family has
 * no `adminWriterReadTables` (every manifest table and view, as the SELECT-only reader), else
 * `adminWriterReadTables`, plus `adminUserWriterReadTables` at the `users` level. The one source
 * for the writer's grants (adminWriterReadManifest) and for the start-up check's SELECT
 * prohibition, so neither can drift from the other.
 */
export function adminWriterReadTablesFor(
  manifest: RuntimeRolePermissionManifest,
  level: AdminWriterLevel
): readonly string[] | undefined {
  const read = manifest.adminWriterReadTables;
  if (read === undefined) {
    if (manifest.adminUserWriterReadTables !== undefined)
      throw new Error('runtime_role_permission_invalid_profile:writer_read_tables');
    return undefined;
  }
  if (level !== 'users' && level !== 'tenants') return read;
  return [...new Set([...read, ...(manifest.adminUserWriterReadTables ?? [])])];
}

/**
 * The manifest narrowed to what the writer login role reads at a level (adminWriterReadTablesFor;
 * each table must be one of the family's), else every table and view.
 */
function adminWriterReadManifest(
  manifest: RuntimeRolePermissionManifest,
  level: AdminWriterLevel
): RuntimeRolePermissionManifest {
  const read = adminWriterReadTablesFor(manifest, level);
  if (read === undefined) return manifest;
  if (!read.length || read.some((table) => !manifest.tables.includes(table)))
    throw new Error('runtime_role_permission_invalid_profile:writer_read_tables');
  return { ...manifest, tables: [...read], views: [] };
}

/**
 * The statements that set an Admin API writer role's rights (`<core database>_admin_writer`, used
 * by the `m3_directory` and `m4_clients` Admin APIs; `<lookup database>_admin_writer`, used by
 * `m4_clients`; all three and `<pii database>_admin_writer` at the `users` level): revoke
 * everything, then SELECT on every manifest table and view as the SELECT-only reader has (only the
 * tables adminWriterReadTablesFor gives, where the family lists them), plus the level's writes
 * (adminWriterExceptions) and nothing else. `enabled: false` (the Admin database is at a profile
 * that does not use the role) leaves the role with no table right at all. A manifest with none of
 * the writer lists refuses.
 */
export function buildPostgresAdminDirectoryWriterGrantStatements(
  manifest: RuntimeRolePermissionManifest,
  granteeRole: string,
  enabled: boolean,
  level: AdminWriterLevel = 'directory'
): string[] {
  if (
    !manifest.adminDirectoryWriterExceptions?.length &&
    !manifest.adminClientWriterExceptions?.length &&
    !manifest.adminUserWriterExceptions?.length &&
    !manifest.adminTenantWriterExceptions?.length
  )
    throw new Error('runtime_role_permission_invalid_profile:directory');
  const reader = buildPostgresSelectOnlyGrantStatements(
    adminWriterReadManifest(manifest, level),
    granteeRole
  );
  if (!enabled) return reader.filter((sql) => !sql.startsWith('GRANT SELECT '));
  return [
    ...reader,
    ...exceptionGrantStatements(adminWriterExceptions(manifest, level), pgIdentifier(granteeRole)),
  ];
}

/**
 * Every privilege a writer role holds when enabled at a level (one per table, or per column), read
 * from the same lists as its grants: for the readiness check of the connected role.
 */
export function adminDirectoryWriterPrivileges(
  manifest: RuntimeRolePermissionManifest,
  level: AdminWriterLevel = 'directory'
): RuntimeRolePrivilege[] {
  const exceptions = adminWriterExceptions(manifest, level);
  const read = adminWriterReadManifest(manifest, level);
  const privileges: RuntimeRolePrivilege[] = [...read.tables, ...read.views].map((table) => ({
    table,
    privilege: 'SELECT',
  }));
  for (const exception of exceptions) privileges.push(...exceptionPrivileges(exception));
  return privileges;
}

/** The tenant runtime's login roles whose grants a manifest lists (tenantRuntimeRoleGrant). */
export type TenantRuntimeRoleKind = 'end_user' | 'end_user_publication';

/** What a tenant runtime login role may do: SELECT on `readTables`, plus `writes`. */
export interface TenantRuntimeRoleGrant {
  readTables: readonly string[];
  writes: readonly StandbyWriteException[];
}

/**
 * The grant of a tenant runtime login role, read from its manifest's lists: the end-user role reads
 * `endUserReadTables` (absent: every manifest table) and holds `endUserWriteExceptions`; the
 * publication role reads
 * `endUserPublicationReadTables` and holds `endUserPublicationWriteExceptions`. The one source for
 * the role's GRANT statements and for the readiness check of the connected role, so the two cannot
 * drift. A family without a publication list, a read table that is not one of the family's, a
 * write on a table the role may not read, or a migration table refuses.
 */
export function tenantRuntimeRoleGrant(
  manifest: RuntimeRolePermissionManifest,
  kind: TenantRuntimeRoleKind
): TenantRuntimeRoleGrant {
  const fail = (): never => {
    throw new Error(`runtime_role_permission_invalid_profile:${kind}`);
  };
  const grant =
    kind === 'end_user'
      ? {
          readTables: manifest.endUserReadTables ?? manifest.tables,
          writes: manifest.endUserWriteExceptions ?? [],
        }
      : kind === 'end_user_publication'
        ? {
            readTables: manifest.endUserPublicationReadTables ?? fail(),
            writes: manifest.endUserPublicationWriteExceptions ?? [],
          }
        : fail();
  const migration = new Set(manifest.migrationTables ?? []);
  if (
    grant.readTables.length === 0 ||
    grant.readTables.some((table) => !manifest.tables.includes(table) || migration.has(table)) ||
    grant.writes.some(
      (write) =>
        !grant.readTables.includes(write.table) ||
        (!write.tablePrivileges?.length &&
          !write.insertableColumns?.length &&
          !write.updatableColumns?.length) ||
        Boolean(write.tablePrivileges?.includes('INSERT') && write.insertableColumns?.length)
    )
  )
    fail();
  return grant;
}

/**
 * The statements that set a tenant runtime login role's rights (tenantRuntimeRoleGrant): revoke
 * everything, SELECT on its read tables only (as buildPostgresSelectOnlyGrantStatements, so never
 * a migration table), then its writes and nothing else.
 */
export function buildPostgresTenantRuntimeRoleGrantStatements(
  manifest: RuntimeRolePermissionManifest,
  granteeRole: string,
  kind: TenantRuntimeRoleKind
): string[] {
  const grant = tenantRuntimeRoleGrant(manifest, kind);
  return [
    ...buildPostgresSelectOnlyGrantStatements(
      { ...manifest, tables: grant.readTables, views: [] },
      granteeRole
    ),
    ...exceptionGrantStatements(grant.writes, pgIdentifier(granteeRole)),
  ];
}

/**
 * Every privilege a tenant runtime login role holds (one per table, or per column), read from the
 * same lists as its grants: for the readiness check of the connected role.
 */
export function tenantRuntimeRolePrivileges(
  manifest: RuntimeRolePermissionManifest,
  kind: TenantRuntimeRoleKind
): RuntimeRolePrivilege[] {
  const grant = tenantRuntimeRoleGrant(manifest, kind);
  const privileges: RuntimeRolePrivilege[] = grant.readTables.map((table) => ({
    table,
    privilege: 'SELECT',
  }));
  for (const write of grant.writes) privileges.push(...exceptionPrivileges(write));
  return privileges;
}

export interface MaintenanceRoleGrant {
  readTables: readonly string[];
  readViews: readonly string[];
  writes: readonly StandbyWriteException[];
}

/**
 * The grant of a family's scheduled maintenance login role (`<database>_maintenance`), used only
 * by the non-HTTP background task function. Validates every referenced table against the family
 * manifest and excludes `migrationTables`.
 */
export function maintenanceRoleGrant(
  manifest: RuntimeRolePermissionManifest
): MaintenanceRoleGrant {
  const fail = (): never => {
    throw new Error(`runtime_role_permission_invalid_profile:maintenance:${manifest.family}`);
  };
  const writes = [...(manifest.maintenanceWriteExceptions ?? [])];
  if (writes.length === 0) fail();
  const readTables = manifest.maintenanceReadTables ?? manifest.tables;
  const readViews = manifest.maintenanceReadTables ? [] : manifest.views;
  const migration = new Set(manifest.migrationTables ?? []);
  if (
    readTables.length === 0 ||
    readTables.some((table) => !manifest.tables.includes(table) || migration.has(table)) ||
    writes.some(
      (write) =>
        !readTables.includes(write.table) ||
        (!write.tablePrivileges?.length &&
          !write.insertableColumns?.length &&
          !write.updatableColumns?.length) ||
        Boolean(write.tablePrivileges?.includes('INSERT') && write.insertableColumns?.length)
    )
  ) {
    fail();
  }
  return { readTables, readViews, writes };
}

export function buildPostgresMaintenanceRoleGrantStatements(
  manifest: RuntimeRolePermissionManifest,
  granteeRole: string
): string[] {
  const grant = maintenanceRoleGrant(manifest);
  return [
    ...buildPostgresSelectOnlyGrantStatements(
      { ...manifest, tables: grant.readTables, views: grant.readViews },
      granteeRole
    ),
    ...exceptionGrantStatements(grant.writes, pgIdentifier(granteeRole)),
  ];
}

export function maintenanceRolePrivileges(
  manifest: RuntimeRolePermissionManifest
): RuntimeRolePrivilege[] {
  const grant = maintenanceRoleGrant(manifest);
  const seen = new Set<string>();
  const privileges: RuntimeRolePrivilege[] = [];
  const push = (item: RuntimeRolePrivilege) => {
    const key = `${item.table}:${item.privilege}:${item.column ?? '*'}`;
    if (!seen.has(key)) {
      seen.add(key);
      privileges.push(item);
    }
  };
  for (const table of [...grant.readTables, ...grant.readViews]) {
    push({ table, privilege: 'SELECT' });
  }
  for (const write of grant.writes) {
    for (const item of exceptionPrivileges(write)) push(item);
  }
  return privileges;
}

export const ADMIN_RUNTIME_PERMISSION_MANIFEST = {
  family: 'admin',
  tables: [
    'admin_agent_grants',
    'admin_agent_token_families',
    'admin_audit_log',
    'admin_config_history',
    'admin_coordination_state',
    'admin_credentials',
    'admin_destinations',
    'admin_event_outbox',
    'admin_group_members',
    'admin_group_role_grants',
    'admin_groups',
    'admin_idempotency_records',
    'admin_invitations',
    'admin_ip_allowlist',
    'admin_jobs',
    'admin_machine_assertion_jti',
    'admin_machine_credentials',
    'admin_machine_principals',
    'admin_notice_channels',
    'admin_notice_deliveries',
    'admin_notices',
    'admin_onboarding_progress',
    'admin_role_assignments',
    'admin_roles',
    'admin_search_projections',
    'admin_second_factor_recoveries',
    'admin_sessions',
    'admin_setup_tokens',
    'admin_snapshot_boundaries',
    'admin_users',
    'agent_auth_sessions',
    'agent_baseline_assignments',
    'agent_bulk_tenant_executions',
    'agent_execution_plans',
    'agent_policy_definitions',
    'agent_policy_versions',
    'approval_requests',
    'elevation_grants',
    'external_database_connections',
    'federation_saml_runtime_entities',
    'federation_trust_sources',
    'field_mapping_sets',
    'field_mapping_versions',
    'identity_mapping_reviews',
    'internal_notification_events',
    'internal_notification_routes',
    'log_chunk_record_index',
    'log_iceberg_governance',
    'log_iceberg_outbox',
    'log_iceberg_records',
    'log_object_catalog',
    'logging_delivery_events',
    'logging_message_jobs',
    'logging_usage_aggregates',
    'mapped_identifiers',
    'mapping_profile_versions',
    'mapping_profiles',
    'object_catalog',
    'platform_launchers',
    'schema_catalog_versions',
    'schema_catalogs',
    'secret_key_vault',
    'settings_documents',
    'storage_destinations',
    'tenant_backup_artifacts',
    'tenant_backup_operation_datasets',
    'tenant_backup_operations',
    'tenant_backup_replication_grants',
    'tenant_database_registry',
    'tenant_discovery_indexes',
    'tenant_runtime_registry_snapshots',
  ],
  views: ['admin_effective_role_assignments'],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [
    {
      table: 'admin_sessions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['last_activity_at'],
    },
    {
      table: 'admin_credentials',
      updatableColumns: ['counter', 'last_used_at'],
    },
  ],
  // Setup-token passkey enrolment (ar-auth admin-setup-api.ts, consumed atomically by
  // AdminPasskeyRepository.createFirstPasskeyConsumingSetupToken): mark the token used, insert
  // the credential, mark the admin's passkey setup complete. Its WHERE/EXISTS reads are SELECT.
  // No INSERT of an admin user or of a role assignment, and no DELETE: those stay with the owner.
  setupWriteExceptions: [
    {
      table: 'admin_setup_tokens',
      updatableColumns: ['status', 'used_at', 'used_ip'],
    },
    {
      table: 'admin_credentials',
      tablePrivileges: ['INSERT'],
    },
    {
      table: 'admin_users',
      updatableColumns: ['passkey_setup_completed', 'updated_at'],
    },
  ],
  // A Settings API save with its admin audit record in one batch (ar-management settings-support
  // coCommitAudit). Each grant names the statements that need it; reads (WHERE/EXISTS, the
  // `revision+1` and ON CONFLICT arbiters) are SELECT. No DELETE anywhere, and nothing on admin
  // users, roles, assignments or credentials beyond `read_only`.
  settingsWriteExceptions: [
    {
      // INSERT: DatabaseSettingsCanonicalStore.createWith (a document's first save, a plain INSERT
      // in the batch of its record; no view creates one when the audit is co-committed) and
      // compareAndSetWith's closing guard row (refused by NOT NULL unless the save won). UPDATE:
      // compareAndSetWith's guarded update (all six columns); markProjected and markPending after
      // the projection (projection_state, projected_at).
      table: 'settings_documents',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'document_json',
        'version_hash',
        'revision',
        'projection_state',
        'updated_at',
        'projected_at',
      ],
    },
    {
      // SqlLogIcebergRecordStore.preparePut: the event receipt and the encrypted record rows,
      // each INSERT ... ON CONFLICT(id) DO UPDATE SET state=...
      table: 'log_iceberg_records',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['state'],
    },
    {
      // adminAuditReceiptStatement: INSERT ... ON CONFLICT(id) DO UPDATE SET receipt_hmac=...
      table: 'admin_audit_log',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['receipt_hmac'],
    },
  ],
  // Managing the administrators themselves (ar-management's `m2_admin` routes), each change in
  // one transaction with its audit record (admin-audited-mutation.ts). Each grant names the
  // repository methods that need it. Nothing on the audit tables beyond `settings`, nothing on
  // invitations, setup tokens, machine principals or agent tables, and no INSERT of an admin
  // user: an account is still created only by the setup enrolment's owner.
  administrationWriteExceptions: [
    {
      // AdminUserRepository.updateAdminUser (email, name, status, mfa_enabled), suspendAccount,
      // activateAccount, unlockAccount, deactivateAccount (is_active). Never a DELETE.
      table: 'admin_users',
      updatableColumns: [
        'email',
        'name',
        'status',
        'mfa_enabled',
        'is_active',
        'failed_login_count',
        'locked_until',
        // AdminSecondFactorRepository.insertWebAuthn: the re-enrolment window it uses up.
        'second_factor_reenroll_until',
        'updated_at',
      ],
    },
    {
      // AdminPasskeyRepository.createPasskey, updateDeviceName, deletePasskeyIfUserHasAnother;
      // AdminSecondFactorRepository.insertWebAuthn, recordUse (backup_state) and revoke (status,
      // revoked_at). `counter` and `last_used_at` are `read_only`'s.
      table: 'admin_credentials',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['device_name', 'backup_state', 'status', 'revoked_at', 'updated_at'],
    },
    {
      // AdminSessionRepository.recordPasskeyVerification and recordSecondFactorVerification (the
      // caller's re-authentication evidence); AdminSecondFactorRepository.revoke clears the
      // second factor's. INSERT, DELETE and `last_activity_at` are `read_only`'s.
      table: 'admin_sessions',
      updatableColumns: [
        'passkey_verified_at',
        'passkey_credential_id',
        'second_factor_id',
        'second_factor_verified_at',
      ],
    },
    {
      // AdminRoleRepository.createRole, updateRole, deleteRole.
      table: 'admin_roles',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'display_name',
        'description',
        'permissions_json',
        'hierarchy_level',
        'inherits_from',
        'updated_at',
      ],
    },
    {
      // AdminRoleAssignmentRepository.assignRole, updateAssignment, removeAssignment(ById).
      table: 'admin_role_assignments',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['scope_type', 'scope_id', 'expires_at'],
    },
    {
      // AdminGroupRepository.create, update, delete; `revision` moves with each role grant change.
      table: 'admin_groups',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['display_name', 'description', 'revision', 'updated_at'],
    },
    {
      // AdminGroupRepository.addMember, removeMember (and the group's own delete).
      table: 'admin_group_members',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
    {
      // AdminGroupRepository.addGrant, updateGrantExpiry, removeGrant (and the group's delete).
      table: 'admin_group_role_grants',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['expires_at', 'updated_at'],
    },
    {
      // AdminIpAllowlistRepository.createEntry, updateEntry, enableEntry, disableEntry,
      // deleteEntry.
      table: 'admin_ip_allowlist',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['ip_range', 'ip_version', 'description', 'enabled', 'updated_at'],
    },
    {
      // AdminNoticeRepository.create (the console notice a group change leaves) and resolve /
      // resolveWithEvent.
      table: 'admin_notices',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['resolved_at', 'resolved_by'],
    },
    {
      // Two-person approval of an admin operation (step-up L3): ApprovalRequestRepository
      // .prepareStepUpApprovalRequest (INSERT), decideSingleStepRequestStatement,
      // cancelSingleStepRequestStatement and markStepUsedStatement. Never a DELETE, and nothing on
      // `elevation_grants`: such an approval gives no grant.
      table: 'approval_requests',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['approvals_json', 'status', 'decided_at', 'updated_at'],
    },
    {
      // AdminNoticeRepository.dismiss: the caller's own dismissal row, ON CONFLICT DO NOTHING.
      table: 'admin_notice_deliveries',
      tablePrivileges: ['INSERT'],
    },
    {
      // AdminNoticeRepository.resolveWithEvent: the operational notification behind the notice.
      table: 'internal_notification_events',
      updatableColumns: ['status', 'updated_at', 'last_error', 'next_attempt_at'],
    },
    {
      // AdminNoticeRepository.resolveWithEvent: that notification's coordination row.
      table: 'admin_coordination_state',
      updatableColumns: ['status', 'updated_at'],
    },
    {
      // AdminOnboardingRepository: the caller's own marks, set and cleared.
      table: 'admin_onboarding_progress',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
  ],
  // The Admin side of the tenant and client writes (ar-management's `m3_directory` routes). Their
  // audit intents, outcomes and reconciliation records use `settings`' audit grants. Two
  // things need more. The client update's identity-mapping change history:
  // prepareIdentityMappingLevelHistory
  // (INSERT), commitIdentityMappingLevelHistory (status, source_version, updated_at, committed_at),
  // abortIdentityMappingLevelHistory (status, updated_at) and the receipt acknowledgement
  // (receipt_acknowledged_at). And the fence below. No DELETE.
  directoryWriteExceptions: [
    {
      table: 'admin_config_history',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'source_version',
        'updated_at',
        'committed_at',
        'receipt_acknowledged_at',
      ],
    },
    // The fence of the writes a sign-in is judged by (settings-write-fence.ts), settings saves
    // included: its row is made the first time, and a flow, screen or client write moves it,
    // naming its audit intent.
    {
      table: 'admin_coordination_state',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['epoch_or_version', 'value_json'],
    },
  ],
  // The Admin side of creating and deleting a user (ar-management's user create and delete
  // routes at the `users` profile). Their audit records use `settings`' audit grants. Only the
  // deletion's ban of the account's identifier writes needs more: accountIdentifierWriteBanStatement
  // (account-identifier-write-ban.ts) inserts the account's row of the identifier-write namespace
  // or, on its key, sets status, epoch_or_version and updated_at (`administration` has status and
  // updated_at). Not granted: INSERT or DELETE of `mapped_identifiers` (no AWS writer creates such
  // rows; a row that exists stops the deletion at its DELETE, fail closed), the open and close of
  // an import's identifier-write window, and `admin_jobs` (the AWS log store is hot-only).
  usersWriteExceptions: [
    {
      table: 'admin_coordination_state',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['epoch_or_version'],
    },
    {
      // Admin team invitations (`/api/admin/admin-invitations*` and `/api/admin/invitations/*`):
      // create, resend, revoke, expire, enrolment challenge CAS and acceptance.
      table: 'admin_invitations',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'pending_email_key',
        'code_hash',
        'enrollment_token_hash',
        'enrollment_phase',
        'enrollment_expires_at',
        'enrollment_json',
        'expires_at',
        'last_sent_at',
        'last_delivery_status',
        'last_delivery_error',
        'accepted_at',
        'accepted_ip',
        'updated_at',
      ],
    },
    {
      // Activated invitation inserts the new administrator row (`admin-invitation-enrollment.ts`).
      table: 'admin_users',
      tablePrivileges: ['INSERT'],
    },
  ],
  tenantsWriteExceptions: [
    {
      // A tenant's named profiles and its copies of the platform's (NamedProfileRepository), over
      // the settings grants. DELETE: deleteStatement, deleteOverrideStatement. UPDATE: a rename
      // through updateStatement (all three columns) and updateOverrideStatement (name, name_key);
      // the other columns those two set are granted by the settings grants. Not granted: what only
      // the platform's own profiles write (locked, status, state_token).
      table: 'settings_documents',
      tablePrivileges: ['DELETE'],
      updatableColumns: ['category_or_key', 'name', 'name_key'],
    },
    {
      table: 'admin_jobs',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'attempt_count',
        'current_step',
        'next_run_at',
        'error_code',
        'result',
        'steps_json',
        'lease_owner',
        'lease_expires_at',
        'fencing_token',
        'started_at',
        'completed_at',
        'updated_at',
      ],
    },
    {
      // DELETE: a mapping set's save lets go of the lease it activated a version under, and a
      // connection's of the hold on its mapping (releaseActivationLease and releaseBindingHold in
      // identity-mapping-control-plane.ts). Taking either (INSERT ... ON CONFLICT DO UPDATE of
      // lease_owner, lease_expires_at and updated_at), and counting the replacements of a tenant's
      // test users (epoch_or_version, lease_owner, updated_at), uses the grants here and those of
      // `users` and `administration`.
      table: 'admin_coordination_state',
      tablePrivileges: ['DELETE'],
      updatableColumns: ['correlation_id', 'value_json', 'lease_expires_at', 'lease_owner'],
    },
    // Attribute mappings (IdentityMappingControlPlaneRepository in identity-mapping-control-plane.ts,
    // as the set pages and a connection's incoming mapping call it).
    {
      // createFieldMappingSet; discardUncommittedFieldMappingSet and
      // deleteFieldMappingSetEndingActivation;
      // the name and description (setDetailsStatement), and what activating and deactivating a
      // version set. Not granted: what no save changes (its key, its owner, is_template).
      table: 'field_mapping_sets',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'display_name',
        'description',
        'lifecycle_state',
        'active_version_id',
        'activations_json',
        'revision',
        'updated_at',
      ],
    },
    {
      // createFieldMappingVersion; the deletes of a set and discardUnusedFieldMappingVersion;
      // publishing, compiling, activating and deactivating a version. Not granted: its content
      // (authoring_graph_json, policies_json, field_mapping_hash), which is written once.
      table: 'field_mapping_versions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'lifecycle_state',
        'published_at',
        'dependency_graphs_json',
        'compiled_snapshots_json',
        'catalog_version_id',
        'compiled_snapshot_hash',
        'compiled_snapshot_state',
        'active_snapshot_id',
        'updated_at',
      ],
    },
    {
      // createCatalog: the field catalog of a connection's incoming mapping, never changed after.
      table: 'schema_catalogs',
      tablePrivileges: ['INSERT'],
    },
    {
      table: 'schema_catalog_versions',
      tablePrivileges: ['INSERT'],
    },
    {
      // The saved test users (identity-mapping-test-users.ts): the list is replaced as a DELETE
      // and its INSERTs in one batch.
      table: 'identity_mapping_reviews',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
    {
      // The kept answers of the mapping saves (admin-replay-idempotency.ts): reserve (INSERT),
      // claim again after a step-up (id), store the outcome, release or drop one that ran out.
      table: 'admin_idempotency_records',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['id', 'status', 'response_ref', 'updated_at'],
    },
    {
      table: 'tenant_database_registry',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'is_active_pointer',
        'pointer_status',
        'runtime_generation',
        'provider',
        'database_id',
        'database_name',
        'binding_ref',
        'connection_ref',
        'schema_version',
        'status',
        'shard_count',
        'shard_key_strategy',
        'compute_shard',
        'deployment_target',
        'region_hint',
        'jurisdiction',
        'signature',
        'signature_key_id',
        'metadata_json',
        'updated_at',
        'updated_by',
      ],
    },
    {
      table: 'tenant_runtime_registry_snapshots',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'backend_provider',
        'placement_policy',
        'placement_policy_generation',
        'snapshot_version',
        'status',
        'object_ref',
        'published_at',
        'expires_at',
        'signature',
        'signature_key_id',
        'metadata_json',
      ],
    },
  ],
  // Scheduled background task role (`<admin database>_maintenance`, AdminTaskFunction only):
  // audit event staging drain, scheduled Iceberg S3 export/retention/GC/subject-erasure,
  // admin notice delivery/retention, and expired session/token/replay cleanup.
  // Never granted: DELETE or broad UPDATE on `admin_audit_log`, or writes to `admin_users` /
  // `admin_roles` / `admin_credentials` / `settings_documents`.
  maintenanceWriteExceptions: [
    {
      table: 'log_iceberg_records',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['state', 'batch_id'],
    },
    {
      table: 'log_object_catalog',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'status',
        'finalized',
        'attempt_count',
        'next_attempt_at',
        'metadata_json',
        'last_error_code',
        'updated_at',
        'deleted_at',
      ],
    },
    {
      table: 'log_iceberg_governance',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'object_path',
        'origin',
        'witness_snapshot_id',
        'owner_identity',
        'operation_id',
        'state',
        'snapshot_id',
        'scan_cursor_json',
        'mutation_receipt_json',
        'mutation_history_json',
        'removed_count',
        'removed_at',
        'expires_at',
        'cleanup_completed_at',
        'updated_at',
      ],
    },
    {
      table: 'log_iceberg_outbox',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'state',
        'attempt_count',
        'next_attempt_at',
        'last_error_code',
        'payload_erased_at',
        'stream_observed_count',
        'updated_at',
      ],
    },
    {
      table: 'admin_jobs',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'status',
        'purge_state',
        'config',
        'cursor_json',
        'steps_json',
        'result',
        'progress',
        'current_step',
        'error_code',
        'error_message',
        'attempt_count',
        'next_run_at',
        'lease_owner',
        'lease_expires_at',
        'fencing_token',
        'started_at',
        'completed_at',
        'dead_lettered_at',
        'updated_at',
        'object_catalog_id',
        'result_object_key',
      ],
    },
    {
      table: 'admin_coordination_state',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'status',
        'epoch_or_version',
        'correlation_id',
        'value_json',
        'lease_owner',
        'lease_expires_at',
        'updated_at',
      ],
    },
    {
      table: 'object_catalog',
      updatableColumns: ['representations_json', 'deleted_at', 'updated_at'],
    },
    {
      table: 'admin_sessions',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'admin_idempotency_records',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'admin_setup_tokens',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'admin_invitations',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'admin_notices',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['delivery_planned_at', 'resolved_at', 'resolved_by'],
    },
    {
      table: 'admin_notice_deliveries',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'status',
        'attempts',
        'next_attempt_at',
        'lease_until',
        'lease_token',
        'last_error',
        'updated_at',
      ],
    },
    {
      table: 'internal_notification_events',
      tablePrivileges: ['DELETE'],
      updatableColumns: ['status', 'updated_at', 'last_error', 'next_attempt_at'],
    },
  ],
} as const satisfies RuntimeRolePermissionManifest;

export const CONTROL_RUNTIME_PERMISSION_MANIFEST = {
  family: 'control',
  tables: [
    'control_audit_events',
    'control_backup_boundaries',
    'control_coordination_state',
    'control_disaster_recovery_operations',
    'control_environments',
    'control_governance_projections',
    'control_key_states',
    'control_leases',
    'control_lookup_bucket_assignments',
    'control_lookup_shards',
    'control_migration_release_catalog',
    'control_operation_targets',
    'control_operations',
    'control_registry_publications',
    'control_release_migration_rollouts',
    'control_release_migration_targets',
    'control_residency_partitions',
    'control_resources',
    'control_service_bindings',
    'control_service_inventory',
    'control_tenant_allocations',
    'control_tenant_placement_migration_shards',
    'control_tenant_placement_migrations',
    'control_tenant_shard_assignments',
    'control_tenant_shards',
  ],
  views: [],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [],
  maintenanceReadTables: [
    'control_backup_boundaries',
    'control_environments',
    'control_migration_release_catalog',
    'control_operation_targets',
    'control_operations',
    'control_release_migration_rollouts',
    'control_release_migration_targets',
  ],
  maintenanceWriteExceptions: [
    {
      table: 'control_backup_boundaries',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['state', 'completed_at', 'updated_at'],
    },
  ],
} as const satisfies RuntimeRolePermissionManifest;

export const LOOKUP_RUNTIME_PERMISSION_MANIFEST = {
  family: 'lookup',
  tables: [
    'lookup_bucket_counters',
    'lookup_coordination_state',
    'lookup_discovery_otp_challenges',
    'lookup_identifier_claims',
    'lookup_identifiers',
    'lookup_tenant_aliases',
  ],
  views: [],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [],
  // The Admin API's Lookup writer (`<lookup database>_admin_writer`, the `m4_clients` routes only):
  // exactly the discovery alias writes of POST and DELETE /api/admin/clients(/:id), through the
  // tenant alias directory (lookup-directory/tenant-alias-directory.ts). Its upsert inserts a row
  // or, on its primary key, sets the lifecycle columns below (an ON CONFLICT DO UPDATE needs the
  // UPDATE right on each column it sets); each alias write updates its bucket's counter row. Reads
  // (the transition check, the counter row, the read-back, the upsert's arbiter) are SELECT. No
  // DELETE anywhere.
  // SELECT on exactly the two tables those statements read (LOOKUP_ALIAS_SQL and the SQL-backed
  // port's counter row claim), none on the other Lookup tables.
  adminWriterReadTables: ['lookup_bucket_counters', 'lookup_tenant_aliases'],
  // At the `users` level only: the identifier rows and their claims, which the account directory's
  // reservation, publication and removal read (account-directory-reservation.ts,
  // account-directory-coordinator.ts, account-directory-removal.ts).
  adminUserWriterReadTables: ['lookup_identifier_claims', 'lookup_identifiers'],
  adminClientWriterExceptions: [
    {
      table: 'lookup_tenant_aliases',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'route_schema_version',
        'route_projection_json',
        'tenant_lifecycle_state',
        'runtime_route_status',
        'lifecycle_state',
        'disabled_at',
        'updated_at',
      ],
    },
    {
      table: 'lookup_bucket_counters',
      updatableColumns: [
        'estimated_active_alias_count',
        'reconciliation_cursor',
        'reconciliation_error_code',
        'updated_at',
        'successful_route_publication_count',
        'publication_counter_updated_at',
      ],
    },
  ],
  // What the same writer adds at the `users` level: the account directory's writes of creating and
  // deleting a user. Each ON CONFLICT DO UPDATE needs the UPDATE right on every column it sets.
  // Not granted: `lookup_coordination_state` (the Cloudflare scheduler's lease) and the bucket
  // counter reconciliation, which the AWS runtime does not run; no DELETE anywhere.
  adminUserWriterExceptions: [
    {
      // InitialAccountIdentifierReservationService: reserve (INSERT ... ON CONFLICT DO UPDATE),
      // extend the lease and release; the publication commits the claim and the removal releases
      // it.
      table: 'lookup_identifier_claims',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'account_id',
        'claim_state',
        'operation_id',
        'lease_expires_at',
        'committed_at',
        'released_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      // AccountDirectoryCoordinator: the pending row, its re-activation and activation;
      // AccountDirectoryRemovalCoordinator: the disabled row (INSERT ... ON CONFLICT DO UPDATE)
      // and the disable of a live row.
      table: 'lookup_identifiers',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'route_schema_version',
        'account_route_generation',
        'required_binding_route_generation',
        'residency_policy_id',
        'route_projection_json',
        'tenant_lifecycle_state',
        'runtime_route_status',
        'lifecycle_state',
        'disabled_at',
        'retired_at',
        'updated_at',
      ],
    },
    {
      // The publication's and the removal's bucket counter update (the other columns they set are
      // the `clients` level's).
      table: 'lookup_bucket_counters',
      updatableColumns: ['estimated_active_identifier_count'],
    },
  ],
  // The tenant runtime's publication role (`<lookup database>_end_user_route`): publishing
  // the Lookup route of a passkey registered through an enrolment link, and reading an account's
  // route by its account id (the live membership reader). It reads the identifier rows and claims
  // the reservation and the publication check, and the bucket counter row the publication updates
  // (account-directory-reservation.ts, account-directory-coordinator.ts, data-runtime.ts); nothing
  // of the tenant aliases, the coordination rows or the discovery challenges.
  endUserPublicationReadTables: [
    'lookup_bucket_counters',
    'lookup_identifier_claims',
    'lookup_identifiers',
  ],
  // Each ON CONFLICT DO UPDATE needs the UPDATE right on every column it sets. Not granted: DELETE
  // anywhere, the release of a reservation (InitialAccountIdentifierReservationService.release,
  // which an enrolment never runs), the removal's disable and retirement (`disabled_at` is set back
  // to NULL by the revival only), and the bucket's alias counters.
  endUserPublicationWriteExceptions: [
    {
      // InitialAccountIdentifierReservationService.reserve: the reservation (INSERT ... ON CONFLICT
      // DO UPDATE of the columns below) and its lease extension (lease_expires_at, updated_at);
      // AccountDirectoryCoordinator.publish: its commit (claim_state, committed_at, updated_at).
      table: 'lookup_identifier_claims',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'account_id',
        'claim_state',
        'operation_id',
        'lease_expires_at',
        'committed_at',
        'released_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      // AccountDirectoryCoordinator.publish: the pending route (INSERT ... ON CONFLICT DO NOTHING),
      // the revival of a route this account's identifier left disabled, and the activation.
      table: 'lookup_identifiers',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'route_schema_version',
        'account_route_generation',
        'required_binding_route_generation',
        'residency_policy_id',
        'route_projection_json',
        'tenant_lifecycle_state',
        'runtime_route_status',
        'lifecycle_state',
        'disabled_at',
        'updated_at',
      ],
    },
    {
      // AccountDirectoryCoordinator.publish: the bucket's identifier and publication counters.
      table: 'lookup_bucket_counters',
      updatableColumns: [
        'estimated_active_identifier_count',
        'reconciliation_cursor',
        'reconciliation_error_code',
        'updated_at',
        'successful_route_publication_count',
        'publication_counter_updated_at',
      ],
    },
  ],
} as const satisfies RuntimeRolePermissionManifest;

export const PLUGIN_RUNNER_RUNTIME_PERMISSION_MANIFEST = {
  family: 'plugin_runner',
  tables: [
    'plugin_coordination_state',
    'plugin_egress_audit',
    'plugin_encrypted_configs',
    'plugin_installations',
    'plugin_notification_routes',
    'plugin_releases',
    'plugin_resources',
    'plugin_rollouts',
    'plugin_runtime_limits',
    'plugin_snapshot_boundaries',
  ],
  views: [],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [],
} as const satisfies RuntimeRolePermissionManifest;

/** What updateProvider (ar-bridge provider-store.ts) sets: never the id, tenant or creation time. */
const EXTERNAL_PROVIDER_UPDATE_COLUMNS = [
  'slug',
  'name',
  'protocol',
  'provider_type',
  'enabled',
  'priority',
  'issuer',
  'client_id',
  'client_secret_encrypted',
  'authorization_endpoint',
  'token_endpoint',
  'userinfo_endpoint',
  'jwks_uri',
  'scopes',
  'token_endpoint_auth_method',
  'attribute_mapping',
  'auto_link_email',
  'jit_provisioning',
  'require_email_verified',
  'always_fetch_userinfo',
  'enable_sso',
  'provider_quirks',
  'icon_url',
  'icon_name',
  'button_color',
  'button_color_dark',
  'button_text',
  'use_request_object',
  'request_object_signing_alg',
  'private_key_jwk_encrypted',
  'public_key_jwk',
  'profile_update_fields',
  'updated_at',
] as const;

export const CORE_RUNTIME_PERMISSION_MANIFEST = {
  family: 'core',
  tables: [
    'access_review_items',
    'access_reviews',
    'application_launchers',
    'check_api_keys',
    'check_resources',
    'ciba_requests',
    'config_change_history',
    'consent_statement_versions',
    'consent_statements',
    'contact_points',
    'core_audit_events',
    'core_coordination_state',
    'core_event_outbox',
    'core_snapshot_boundaries',
    'credential_configurations',
    'credential_issuance_settings',
    'custom_claim_schemas',
    'device_codes',
    'device_installations',
    'device_secrets',
    'directory_connectors',
    'directory_migration_campaigns',
    'directory_migration_user_states',
    'dynamic_group_evaluations',
    'dynamic_group_rules',
    'external_identity_providers',
    'external_idp_auth_states',
    'external_idp_data_deletion_requests',
    'external_lifecycle_signals',
    'flow_assignments',
    'flow_interactions',
    'flow_versions',
    'flows',
    'group_memberships',
    'group_role_assignments',
    'groups',
    'guest_accounts',
    'idempotency_records',
    'identity_accounts',
    'identity_bindings',
    'identity_onboarding_operations',
    'identity_subjects',
    'issued_credentials',
    'legal_holds',
    'notification_delivery_intents',
    'oauth_clients',
    'oidc_scopes',
    'passkeys',
    'password_reset_tokens',
    'plugin_account_metadata',
    'policy_rules',
    'protocol_release_consents',
    'relation_definitions',
    'relationship_closure',
    'relationships',
    'resource_permissions',
    'role_assignment_rules',
    'role_assignments',
    'roles',
    'screens',
    'security_findings',
    'sessions',
    'status_lists',
    'subject_account_links',
    'subject_verifications',
    'support_operation_actions',
    'support_operation_cohorts',
    'tenant_domains',
    'tenant_invitation_redemptions',
    'tenant_invitations',
    'tenants',
    'token_claim_rules',
    'totp_credentials',
    'trusted_issuers',
    'user_consent_records',
    'user_token_families',
    'vc_interaction_sessions',
    'web_origin_registry',
    'webhook_configs',
    'webhook_deliveries',
  ],
  views: [],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [
    {
      table: 'sessions',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
    {
      table: 'passkeys',
      updatableColumns: ['counter', 'last_used_at'],
    },
    {
      table: 'identity_accounts',
      updatableColumns: ['last_login_at'],
    },
    {
      table: 'flow_interactions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'state',
        'current_node_id',
        'current_step_id',
        'current_step_index',
        'steps_json',
        'signature',
        'updated_at',
        'completed_at',
        'context_json',
        'submit_claim_id',
        'submit_claim_expires_at',
      ],
    },
  ],
  // The Admin API's Core writer (`<core database>_admin_writer`, the `m3_directory` routes only):
  // exactly the Core writes of PATCH /api/admin/tenants/:id, PUT /api/admin/clients/:id and POST
  // /api/admin/clients/:id/regenerate-secret, with their directory audit markers. Reads (WHERE,
  // EXISTS, INSERT ... SELECT sources, ON CONFLICT arbiters) are SELECT.
  adminDirectoryWriterExceptions: [
    {
      // adminTenantUpdateHandler: name, tenant_code, description and updated_at only.
      table: 'tenants',
      updatableColumns: ['name', 'tenant_code', 'description', 'updated_at'],
    },
    {
      // The columns PUT /api/admin/clients/:id (executeAdminClientUpdate's `updateInput`, through
      // ClientRepository.update; its PostgreSQL row lock needs a column UPDATE right too) can set,
      // and the secret rotation (client_secret_hash, updated_at). Repository columns that handler
      // never passes (authorization_*_response_*, software_id, software_version) are not granted;
      // a test keeps the two lists in step. Never tenant_id, client_id or created_at.
      table: 'oauth_clients',
      updatableColumns: [
        'allow_claims_without_scope',
        'allowed_channels',
        'allowed_redirect_origins',
        'allowed_scopes',
        'allowed_subject_token_clients',
        'allowed_token_exchange_resources',
        'application_type',
        'asc_allowed_transformed_claims',
        'asc_enabled',
        'asc_protected_request_required',
        'asc_sao_enabled',
        'asc_transformed_claims_enabled',
        'backchannel_authentication_request_signing_alg',
        'backchannel_client_notification_endpoint',
        'backchannel_logout_session_required',
        'backchannel_logout_uri',
        'backchannel_token_delivery_mode',
        'backchannel_user_code_parameter',
        'browser_public_client_mode',
        'browser_refresh_token_policy',
        'claims_parameter_policy',
        'client_credentials_allowed',
        'client_name',
        'client_secret_hash',
        'client_uri',
        'contacts',
        'default_audience',
        'default_resource',
        'default_scope',
        'delegation_mode',
        'description',
        'device_secret_introspection_enabled',
        'device_secret_introspection_trust_groups',
        'device_secret_revoke_enabled',
        'device_secret_revoke_trust_groups',
        'enabled',
        'frontchannel_logout_session_required',
        'frontchannel_logout_uri',
        'grant_types',
        'id_token_signed_response_alg',
        'identity_mapping',
        'information_release_consent',
        'initiate_login_uri',
        'is_trusted',
        'jwks',
        'jwks_uri',
        'login_ui_url',
        'logo_uri',
        'minimum_ial',
        'native_channel_allowed',
        'native_sso_enabled',
        'policy_uri',
        'post_logout_redirect_uris',
        'redirect_uris',
        'requestable_scopes',
        'require_pkce',
        'response_types',
        'scope',
        'sector_identifier_uri',
        'skip_consent',
        'subject_type',
        'tls_client_certificate_bound_access_tokens',
        'token_endpoint_auth_method',
        'token_endpoint_auth_signing_alg',
        'token_exchange_allowed',
        'tos_uri',
        'trust_group',
        'trust_group_id',
        'userinfo_signed_response_alg',
        'webauthn_related_origins',
        'updated_at',
      ],
    },
    {
      // clientOriginReplacementStatements: a client update replaces its registered origins.
      table: 'web_origin_registry',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
    {
      // The directory audit marker and its reconciliation fence, inserted (admin-directory-audited-
      // mutation.ts); its acknowledgement (expires_at, updated_at). The client update's identity-
      // mapping receipt (INSERT, acknowledgement). The secret rotation route's idempotency
      // middleware: reserve (INSERT), store the outcome (status, response_status, response_body,
      // updated_at, expires_at) and drop an expired, unswept key (DELETE).
      table: 'idempotency_records',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['status', 'response_status', 'response_body', 'updated_at', 'expires_at'],
    },
  ],
  // What the same writer adds at the `clients` profile (the `m4_clients` routes): POST
  // /api/admin/clients inserts the client row (its web origin rows and its audit marker use the
  // grants above; the create's idempotency middleware too) and DELETE /api/admin/clients/:id
  // deletes it. Its ON DELETE CASCADE children (web_origin_registry, device_codes, ciba_requests)
  // are deleted by PostgreSQL's referential action, which runs as the owner of each child table,
  // so no right on those tables is needed for it (and none is granted here).
  adminClientWriterExceptions: [
    {
      table: 'oauth_clients',
      tablePrivileges: ['INSERT', 'DELETE'],
    },
  ],
  // What the same writer adds at the `users` level: creating a user (the creation operation, the
  // identity graph, its contact points and initial assurance, the directory publication) and
  // deleting one (the deletion runner's Core steps, the removal rows, the routing and lifecycle
  // outbox). The idempotency and audit marker rows are the directory level's. Not granted:
  // `identity_accounts.password_hash` and `external_id` (the admin create never sets them),
  // INSERT or UPDATE of `sessions`, DELETE of `core_audit_events`.
  // Nor what only a create carrying custom claim fields runs, which is refused at the AWS ingress
  // (C4): persistCustomClaimWrite returns before any statement when the validation holds no value
  // and no key to delete; with one it runs the group-input boundary (beginGroupInputBoundary:
  // `dynamic_group_evaluations.input_revision` UPDATE through bumpGroupInputRevisionStatement's
  // ON CONFLICT) and, for a non-PII field, mutateUserCustomFields
  // (`identity_accounts.version` UPDATE with `custom_fields_json`).
  adminUserWriterExceptions: [
    {
      // Ending a user's sign-ins (adminUserRevokeAllSessionsHandler), once the revocation epoch has
      // moved: `DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?`. No other write.
      table: 'sessions',
      tablePrivileges: ['DELETE'],
    },
    {
      // AccountCreationOperationRepository: acquire (INSERT), publication saved, outcome,
      // resume and abandon.
      table: 'identity_onboarding_operations',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'publication_json',
        'last_error_code',
        'completed_at',
        'updated_at',
      ],
    },
    {
      // CanonicalIdentityRepository: the graph's subject, its primary account, lifecycle and
      // runtime fields, profile document and version bump; the deletion's subject delete.
      table: 'identity_subjects',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'primary_account_id',
        'lifecycle_state',
        'display_label',
        'locale',
        'zoneinfo',
        'profile_json',
        'deleted_at',
        'updated_at',
      ],
    },
    {
      // The graph's account and its runtime fields (resume); the directory publication state;
      // the lifecycle CAS (core-store.ts); the deletion's acceptance and custom field erasure.
      // The admin user update (S6 PR 3) adds `version`: the copy of the built-in profile values
      // into their schema-managed copies (mutateUserCustomFields' compare-and-set), proven by the
      // AWS PostgreSQL user-update test. An environment initialised with the older `users`
      // manifest fails the grant readiness check until its grants are applied again.
      table: 'identity_accounts',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'lifecycle_state',
        'display_label',
        'metadata_json',
        'version',
        'email_verified',
        'phone_number_verified',
        'pii_field_keys_json',
        'directory_publication_state',
        'custom_fields_json',
        'launcher_favorites_json',
        'registration_pending_flow',
        'registration_pending_created_at',
        'registration_pending_expires_at',
        'deleted_at',
        'updated_at',
      ],
    },
    {
      table: 'subject_account_links',
      tablePrivileges: ['INSERT'],
    },
    {
      // createContactPoint; upsertContactPoint on a resumed creation (ON CONFLICT DO UPDATE).
      table: 'contact_points',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'subject_id',
        'account_id',
        'contact_type',
        'purpose',
        'normalized_hash',
        'value_storage_ref',
        'display_label',
        'is_primary',
        'verification_state',
        'lifecycle_state',
        'updated_at',
        'deleted_at',
      ],
    },
    {
      // recordInitialAssurance: the tenant's default IAL above 1.
      table: 'subject_verifications',
      tablePrivileges: ['INSERT'],
    },
    {
      // The routing, removal, webhook and lifecycle rows, and their processing (lease, outcome,
      // retry, dead letter, the lifecycle event's metadata).
      // DELETE: the admin task's removal of a passkey route row left `prepared` whose passkey no
      // longer exists (recoverPreparedPasskeyRoutes; the statement deletes nothing while the row is
      // past `prepared` or the passkey exists).
      table: 'core_event_outbox',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'status',
        'attempt_count',
        'lease_owner',
        'lease_expires_at',
        'next_attempt_at',
        'last_error_code',
        'completed_at',
        'dead_lettered_at',
        'metadata_json',
        'updated_at',
      ],
    },
    {
      // A user's passkey enrolment link (passkey-enrolment-link/issue.ts and revoke.ts): the issue
      // inserts the user's row or rewrites it at the version read; the revocation sets status,
      // epoch_or_version, correlation_id and updated_at. Its audit marker is the directory level's
      // `idempotency_records` INSERT; the account hold is `identity_accounts.updated_at` above. No
      // DELETE: a link row stays as the record of the last link.
      table: 'core_coordination_state',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'epoch_or_version',
        'fencing_token',
        'correlation_id',
        'value_json',
        'expires_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      // Creating and cancelling an invitation (admin-tenant-invitations.ts). UPDATE: its uses are
      // counted by the sign-up, which runs under this role for an external provider.
      table: 'tenant_invitations',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['use_count', 'updated_at'],
    },
    {
      // The use an external sign-in reserves, applies or gives back (invitation-auth-core.ts).
      table: 'tenant_invitation_redemptions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['status', 'user_id', 'expires_at', 'updated_at'],
    },
    {
      // An external sign-in's state (ar-bridge utils/state.ts): stored at the start, consumed once
      // by the answer; its request object is kept in `original_auth_request`. Expired states are
      // removed by the maintenance role.
      table: 'external_idp_auth_states',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['consumed_at', 'original_auth_request'],
    },
    {
      // Registering this deployment at a provider on its first sign-in (ar-bridge
      // dynamic-registration.ts through updateProvider), which writes the provider whole.
      table: 'external_identity_providers',
      updatableColumns: EXTERNAL_PROVIDER_UPDATE_COLUMNS,
    },
    {
      // deleteAccountAuthorizationRows, and a role an administrator takes from a user. INSERT: the
      // role a first external sign-in gives (a rule's, the default, or its invitation's), and one
      // an administrator gives, with who gave it and when it ends.
      table: 'role_assignments',
      tablePrivileges: ['DELETE'],
      insertableColumns: [
        'id',
        'tenant_id',
        'subject_id',
        'role_id',
        'scope_type',
        'scope_target',
        'assigned_by',
        'expires_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      // An end-user role an administrator creates (every column), changes or deletes
      // (admin-rbac.ts). The grants of a deleted role go by the foreign key's own action. Its name,
      // type and system mark are never rewritten.
      table: 'roles',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['description', 'permissions_json', 'grant_tier', 'updated_at'],
    },
    {
      // An end-user group an administrator creates (createGroup: every column), changes, moves or
      // deletes (admin-groups.ts). Its key, kind and rule revision are never rewritten.
      table: 'groups',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'display_name',
        'description',
        'parent_group_id',
        'lifecycle_state',
        'metadata_json',
        'updated_at',
      ],
    },
    {
      // A role given to a group (writeGroupRoleGrant: INSERT of every column, ON CONFLICT DO
      // UPDATE) and taken away, or removed with the group.
      table: 'group_role_assignments',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['expires_at', 'assigned_by', 'metadata_json', 'updated_at'],
    },
    {
      // The permissions granted to a group, removed with it. No other write.
      table: 'resource_permissions',
      tablePrivileges: ['DELETE'],
    },
    {
      // A role assignment rule an administrator creates, changes or deletes
      // (routes/settings/role-assignment-rules.ts). Its kind, which tells it from a provisioning
      // rule of the same table, its tenant and its creation are never rewritten.
      table: 'role_assignment_rules',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'name',
        'description',
        'role_id',
        'scope_type',
        'scope_target',
        'conditions_json',
        'actions_json',
        'priority',
        'is_active',
        'stop_processing',
        'valid_from',
        'valid_until',
        'updated_at',
      ],
    },
    {
      // INSERT ... ON CONFLICT DO UPDATE: the groups a first external sign-in joins, and a member
      // an administrator adds; UPDATE also revokes one. DELETE: the members of a deleted group too.
      table: 'group_memberships',
      tablePrivileges: ['DELETE'],
      insertableColumns: [
        'id',
        'tenant_id',
        'group_id',
        'subject_id',
        'assignment_source',
        'source_ref',
        'starts_at',
        'expires_at',
        'stale_after',
        'created_at',
        'updated_at',
      ],
      updatableColumns: ['lifecycle_state', 'starts_at', 'expires_at', 'stale_after', 'updated_at'],
    },
    {
      // deleteAccountAuthorizationRows (DELETE) and the evaluation tombstone (INSERT ... ON
      // CONFLICT DO UPDATE): the tenant metadata store is the Core database on AWS. The admin
      // user update (S6 PR 3) adds `input_revision`: its group-input boundary
      // (beginGroupInputBoundary) bumps it through bumpGroupInputRevisionStatement's ON CONFLICT,
      // and the boundary's settlement bumps it again (proven by the AWS PostgreSQL user-update
      // test). Widening this list changes the `users` grant digest: an environment initialised
      // with the older `users` manifest fails the grant readiness check until its grants are
      // applied again. `invalidation_pending`: a member taken out of a group marks what the service
      // groups derived from it stale (markDynamicMembershipsStale).
      table: 'dynamic_group_evaluations',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'input_revision',
        'user_id',
        'result_json',
        'unknown_groups_json',
        'binding_ref',
        'publication_generation',
        'invalidation_pending',
        'cursor_id',
        'status',
        'lease_token',
        'lease_until',
        'error_code',
        'updated_at',
      ],
    },
    {
      // Account Self-Service Portal (`/api/account/passkeys*`, `/api/account/reauth/passkey/*`):
      // register, rename, delete and counter/last-use mirror.
      table: 'passkeys',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['device_name', 'counter', 'last_used_at'],
    },
    {
      // Account Self-Service Portal consent withdrawals (`/api/account/consents/*`,
      // `/api/user/consents*`).
      table: 'protocol_release_consents',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'id',
        'status',
        'scope',
        'selected_scopes',
        'granted_at',
        'expires_at',
        'privacy_policy_version',
        'tos_version',
        'consent_version',
        'consent_generation',
        'revocation_generation',
        'revoked_at',
        'presented_json',
        'approved_json',
        'declined_json',
        'labels_json',
        'release_mode',
        'release_basis',
        'operation_id',
        'decided_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      table: 'user_consent_records',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'account_id',
        'version_id',
        'version',
        'status',
        'revision',
        'withdrawal_generation',
        'granted_at',
        'withdrawn_at',
        'expires_at',
        'client_id',
        'ip_address_hash',
        'user_agent',
        'receipt_id',
        'retain_until',
        'consent_settings_snapshot_at',
        'record_retention_days_snapshot',
        'reconsent_interval_days_snapshot',
        'content_hash',
        'history_json',
        'updated_at',
      ],
    },
    {
      // Account Self-Service device inventory (`/api/account/devices*`, `/me/devices*`).
      table: 'device_installations',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'client_id',
        'trust_group_id',
        'source_installation_id',
        'source_client_id',
        'linked_device_secret_id',
        'session_id',
        'display_name',
        'device_platform',
        'last_seen_at',
        'revoked_at',
        'revoke_reason',
        'updated_at',
      ],
    },
    {
      table: 'device_secrets',
      updatableColumns: ['device_name', 'is_active', 'revoked_at', 'revoke_reason', 'updated_at'],
    },
    {
      // Account Self-Service Portal consent withdrawals (oauth-client-consent-withdrawal.ts,
      // saml-release-consent-store.ts, statement-consent-transitions.ts): INSERT for the
      // consent withdrawal audit record and UPDATE (retention_until, event_at, updated_at) for
      // extending retention on prior consent_item audit events.
      table: 'core_audit_events',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['retention_until', 'event_at', 'updated_at'],
    },
  ],
  adminTenantWriterExceptions: [
    {
      // External providers created and deleted by an administrator (ar-bridge provider-store.ts);
      // the update is the `users` level's.
      // `config_json`: the incoming mapping a SAML IdP connection is bound to
      // (bindConnectionInboundMapping; an OIDC one's is in `provider_quirks`, the `users` level's).
      table: 'external_identity_providers',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['config_json'],
    },
    {
      table: 'tenants',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['lifecycle_state'],
    },
    {
      table: 'oauth_clients',
      updatableColumns: ['request_object_signing_alg'],
    },
    {
      table: 'custom_claim_schemas',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'field_key',
        'display_label',
        'field_type',
        'is_pii',
        'is_required',
        'is_active',
        'validation_rules',
        'include_in_id_token',
        'include_in_userinfo',
        'include_in_introspection',
        'required_scopes',
        'scope_mode',
        'is_searchable',
        'is_exportable',
        'is_vc_claim',
        'claim_namespace',
        'description',
        'display_order',
        'schema_version',
        'operation_status',
        'operation_detail',
        'is_system',
        'created_by',
        'updated_at',
        'show_on_registration',
        'registration_required',
        'registration_order',
        'registration_placeholder',
        'ui_group_key',
        'ui_group_label',
        'ui_group_order',
        'ui_field_order',
        'examples_json',
        'cardinality',
        'usage_bindings_json',
      ],
    },
    {
      // The admin screen handlers (admin-screens.ts): the built-in screens a new tenant, the list
      // and the detail seed (ensureDefaultScreensIn), and an administrator's own screens. DELETE:
      // deleting one of the latter (adminScreenDeleteHandler).
      table: 'screens',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'display_name',
        'description',
        'screen_kind',
        'fields_json',
        'localizations_json',
        'settings_json',
        'is_active',
        'is_system',
        'updated_at',
        'version',
      ],
    },
    {
      // The admin flow handlers (admin-flows.ts). The names, `template_id`, `kind` and the draft
      // documents: the draft update (adminFlowUpdateHandler). The draft documents again, and
      // `deleted_at` (cleared, a client's flow is used again): saving a client's service flow
      // (adminRpServiceFlowPutHandler). `published_version_id`: publishing. `is_builtin`: the
      // protection switch (adminFlowProtectionHandler).
      table: 'flows',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'slug',
        'name',
        'display_name',
        'description',
        'template_id',
        'kind',
        'graph_definition',
        'compiled_plan',
        'draft_editor_json',
        'draft_runtime_base_json',
        'deleted_at',
        'status',
        'is_active',
        'is_builtin',
        'published_version_id',
        'updated_by',
        'updated_at',
      ],
    },
    {
      table: 'flow_versions',
      tablePrivileges: ['INSERT'],
    },
    {
      // DELETE: an assignment is replaced as a DELETE and an INSERT in one batch, for a tenant or a
      // client (adminFlowAssignmentUpsertHandler) and for a client's own service flow
      // (adminRpServiceFlowPutHandler).
      table: 'flow_assignments',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['flow_id', 'enabled', 'updated_at'],
    },
    {
      // The admin consent statement handlers (admin-consent-statements.ts) and the statements a new
      // tenant is seeded with. The definition's fields and `is_active`: the update. The two
      // generations and `retired_at`: the retirement. DELETE: a draft that was never active and
      // that nothing refers to.
      table: 'consent_statements',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'slug',
        'category',
        'legal_basis',
        'processing_purpose',
        'display_order',
        'is_active',
        'record_retention_days',
        'withdrawal_allowed',
        'withdrawal_impact',
        'reconsent_interval_days',
        'definition_generation',
        'closed_generation',
        'required_consent_version',
        'retired_at',
        'updated_at',
      ],
    },
    {
      // The version, its content type and its period: the update of a draft. DELETE: a draft
      // version, alone or with its statement.
      table: 'consent_statement_versions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'version',
        'content_type',
        'effective_at',
        'effective_until',
        'content_hash',
        'is_current',
        'current_statement_guard',
        'status',
        'localizations_json',
        'updated_at',
      ],
    },
    {
      // A statement's projection job (enqueueStatementConsentProjection) names its statement in
      // `lease_owner`: PostgreSQL asks for this right on every such upsert, whether or not the row
      // exists, so seeding a new tenant needs it too. The scheduled task clears the column when the
      // job is done. No DELETE: the table also holds the consent guards and the passkey enrolment
      // links, and a grant cannot tell the rows apart.
      table: 'core_coordination_state',
      updatableColumns: ['lease_owner'],
    },
  ],
  // The tenant runtime's end-user role (`<core database>_end_user`): SELECT on every table, and
  // exactly the writes of what an end user does through it, each traced to its statements:
  // - consuming a passkey enrolment link (passkey-enrolment-link/consume.ts), one batch: the
  //   account hold (`identity_accounts.updated_at = updated_at`), the link row `issued` ->
  //   `consumed`, the passkey, its route publication row `prepared` and the audit event;
  // - signing in with a passkey (direct-auth.ts): the counter mirror (PasskeyRepository
  //   .mirrorCounterAfterAuth: counter, last_used_at) and the last sign-in (recordLastLoginStatement:
  //   metadata_json, updated_at). Not `credential_id`: its rewrite only repairs a passkey stored
  //   in the old base64 form, which an enrolment never writes;
  // - the login Flow's interaction (login-runtime-flow.ts, flow-authentication.ts,
  //   flow-screen-answer-cleanup.ts): its row and the columns its steps move on;
  // - the OIDC release consent (consent-store.ts): the decision row and its history event;
  // - a consent statement (statement-consent-writes.ts, statement-consent-transitions.ts): the
  //   record, its idempotency key, its history event and the retention of earlier events, and the
  //   guard rows. The guard rows are INSERTed with the columns their statements name only: never
  //   `expires_at` (nor the lease columns), which an enrolment link row must carry to be consumed,
  //   so the role cannot make a link of its own. PostgreSQL cannot narrow an INSERT by row, so
  //   which namespace it writes is held by its statements (pinned by
  //   end-user-coordination-inserts.test.ts);
  // - signing up with an invitation (invitation-auth-core.ts): the use it reserves, applies or
  //   gives back and the invitation's count of them, then the role and the group the invitation
  //   names. The invitation itself is never created, changed or removed here.
  // No DELETE but that of a reserved use that expired or was given back.
  endUserWriteExceptions: [
    {
      table: 'identity_accounts',
      updatableColumns: [
        'updated_at',
        'metadata_json',
        'registration_pending_flow',
        'registration_pending_created_at',
        'registration_pending_expires_at',
      ],
    },
    {
      table: 'contact_points',
      updatableColumns: ['verification_state', 'updated_at'],
    },
    {
      table: 'core_coordination_state',
      insertableColumns: [
        'scope_id',
        'namespace',
        'state_key',
        'status',
        'epoch_or_version',
        'fencing_token',
        'correlation_id',
        'value_json',
        'created_at',
        'updated_at',
      ],
      updatableColumns: [
        'status',
        'epoch_or_version',
        'correlation_id',
        'updated_at',
        'fencing_token',
      ],
    },
    {
      table: 'passkeys',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['counter', 'last_used_at'],
    },
    { table: 'core_event_outbox', tablePrivileges: ['INSERT'] },
    {
      // UPDATE: the retention of a consent item's earlier history events when a statement is
      // answered again (statement-consent-transitions.ts: retention_until, event_at, updated_at).
      // These columns exist on every audit row, so the grant also lets the role move the
      // retention and time of any audit event, not only consent history; only the statement's
      // WHERE (event_category 'consent_item', the subject, a later retention only) keeps it there.
      table: 'core_audit_events',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['retention_until', 'event_at', 'updated_at'],
    },
    {
      table: 'flow_interactions',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'state',
        'user_id',
        'current_node_id',
        'current_step_id',
        'current_step_index',
        'steps_json',
        'context_json',
        'contract_hash',
        'signature',
        'submit_claim_id',
        'submit_claim_expires_at',
        'completed_at',
        'updated_at',
      ],
    },
    {
      // A decision re-granted after a revocation rewrites the row as a new one (id, status,
      // created_at); otherwise the scopes, versions and release columns move on.
      table: 'protocol_release_consents',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'id',
        'status',
        'scope',
        'selected_scopes',
        'granted_at',
        'expires_at',
        'privacy_policy_version',
        'tos_version',
        'consent_version',
        'consent_generation',
        'presented_json',
        'approved_json',
        'declined_json',
        'release_mode',
        'release_basis',
        'decided_at',
        'created_at',
        'updated_at',
      ],
    },
    {
      table: 'user_consent_records',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'account_id',
        'version_id',
        'version',
        'status',
        'revision',
        'withdrawal_generation',
        'granted_at',
        'withdrawn_at',
        'expires_at',
        'client_id',
        'ip_address_hash',
        'user_agent',
        'receipt_id',
        'retain_until',
        'consent_settings_snapshot_at',
        'record_retention_days_snapshot',
        'reconsent_interval_days_snapshot',
        'content_hash',
        'history_json',
        'updated_at',
      ],
    },
    {
      table: 'idempotency_records',
      tablePrivileges: ['INSERT'],
      updatableColumns: ['status', 'response_body', 'updated_at'],
    },
    { table: 'tenant_invitations', updatableColumns: ['use_count', 'updated_at'] },
    {
      table: 'tenant_invitation_redemptions',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['status', 'user_id', 'expires_at', 'updated_at'],
    },
    {
      // assignTenantRoleToUser. PostgreSQL cannot narrow an INSERT by row, so which role is given
      // to whom is held by the statement; the columns it leaves out (the grantor, an expiry) stay
      // at their defaults.
      table: 'role_assignments',
      insertableColumns: [
        'id',
        'tenant_id',
        'subject_id',
        'role_id',
        'scope_type',
        'scope_target',
        'created_at',
        'updated_at',
      ],
    },
    {
      // joinInvitationGroup (upsertGroupMembership: INSERT ... ON CONFLICT DO UPDATE).
      table: 'group_memberships',
      insertableColumns: [
        'id',
        'tenant_id',
        'group_id',
        'subject_id',
        'assignment_source',
        'source_ref',
        'starts_at',
        'expires_at',
        'stale_after',
        'created_at',
        'updated_at',
      ],
      updatableColumns: ['lifecycle_state', 'starts_at', 'expires_at', 'stale_after', 'updated_at'],
    },
  ],
  // The tenant runtime's publication role (`<core database>_end_user_route`): publishing the
  // Lookup route of a passkey the end-user role registered. It reads the passkey
  // (publishPasskeyRoute), the account's route generation and state (AccountDirectoryCoordinator)
  // and the route row (account-identifier-addition.ts, publication.ts).
  endUserPublicationReadTables: ['core_event_outbox', 'identity_accounts', 'passkeys'],
  // The route row's move to `pending` (markAccountDirectoryPublicationReady: status,
  // next_attempt_at, updated_at) and its completion (AccountDirectoryCoordinator.publish: status,
  // completed_at, lease_owner, lease_expires_at, next_attempt_at, last_error_code, updated_at).
  // No INSERT: the consumption wrote the row, so the publication finds it and never inserts one.
  // No DELETE: the admin task removes a row whose passkey is gone.
  endUserPublicationWriteExceptions: [
    {
      table: 'core_event_outbox',
      updatableColumns: [
        'status',
        'next_attempt_at',
        'completed_at',
        'lease_owner',
        'lease_expires_at',
        'last_error_code',
        'updated_at',
      ],
    },
  ],
  // Least-privilege writes of `<core database>_maintenance` (used only by `platformMaintenance` on
  // `AdminTaskFunction`): expired operational sweeps and Core log publication reconciliation. No
  // directory, client, or user management privileges are inherited or granted.
  maintenanceWriteExceptions: [
    {
      table: 'flow_interactions',
      updatableColumns: ['state', 'updated_at', 'context_json'],
    },
    {
      // External sign-in states past their use.
      table: 'external_idp_auth_states',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'password_reset_tokens',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'idempotency_records',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'device_secrets',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'core_audit_events',
      insertableColumns: [
        'id',
        'tenant_id',
        'event_category',
        'event_type',
        'iceberg_storage_generation',
        'iceberg_record_id',
        'iceberg_source_dataset',
        'iceberg_payload_hmac',
        'iceberg_source_digest',
        'iceberg_source_token',
        'iceberg_state',
        'iceberg_body_prepared',
        'iceberg_admission_expires_at',
        'created_at',
        'updated_at',
      ],
      updatableColumns: [
        'iceberg_state',
        'iceberg_lease_token',
        'iceberg_lease_until',
        'iceberg_admission_completed_at',
        'updated_at',
      ],
    },
  ],
} as const satisfies RuntimeRolePermissionManifest;

export const PII_RUNTIME_PERMISSION_MANIFEST = {
  family: 'pii',
  tables: [
    'account_pii_records',
    'linked_identities',
    'pii_audit_events',
    'pii_coordination_state',
    'pii_erasure_tombstones',
    'pii_event_outbox',
    'pii_identity_operations',
    'pii_snapshot_boundaries',
    'screen_responses',
    'subject_identifiers',
  ],
  views: [],
  migrationTables: ['migration_metadata'],
  readOnlyWriteExceptions: [],
  // The tenant runtime's end-user role (`<pii database>_end_user`): what sign-in reads (the
  // account's PII record and identifiers) and what a login Flow screen step writes
  // (login-runtime-flow.ts saveRuntimeScreenResponse, clearRuntimeScreenResponse): the answers,
  // committed with the account's PII anchor (ensureActiveAccountPiiAnchorStatement), which reads
  // the erasure tombstones so nothing is kept for an account being erased. The anchor inserts
  // the record's identity and empty claims only, never a profile value, and bumps its version.
  endUserReadTables: [
    'account_pii_records',
    'linked_identities',
    'pii_erasure_tombstones',
    'screen_responses',
    'subject_identifiers',
  ],
  endUserWriteExceptions: [
    {
      table: 'account_pii_records',
      insertableColumns: [
        'tenant_id',
        'account_id',
        'user_id',
        'subject_id',
        'lifecycle_state',
        'claims_json',
        'custom_attributes_json',
        'version',
        'created_at',
        'updated_at',
      ],
      updatableColumns: ['version', 'updated_at'],
    },
    {
      table: 'screen_responses',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: ['answers_json', 'updated_at'],
    },
  ],
  // The Admin API's PII writer (`<pii database>_admin_writer`, the `users` level only): the PII
  // writes of creating a user (mutateAccountPiiRecord) and of deleting one (the freeze, the
  // retention tombstone, the deletion snapshot, the erasure and its anchor), and the webhook
  // snapshot prune. Reads are SELECT, as the PII reader has. Not granted: INSERT into
  // `pii_event_outbox` (only a changed email of an active account writes it; a resumed creation
  // carries the same request, so the same email). Nor the `account.updated` outbox row of a PII
  // custom claim field (persistCustomClaimWrite's extraBatchStatements, written for an active
  // account even when the value is unchanged, e.g. on a resumed creation): custom claim fields are
  // refused at the AWS ingress (C4), and without one persistCustomClaimWrite writes nothing.
  adminUserWriterExceptions: [
    {
      table: 'account_pii_records',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'subject_id',
        'email',
        'phone_number',
        'preferred_username',
        'display_name',
        'claims_json',
        'custom_attributes_json',
        'webhook_snapshot_json',
        'lifecycle_state',
        'version',
        'updated_at',
      ],
    },
    {
      // The account marker, the retention tombstone (INSERT ... ON CONFLICT DO UPDATE) and the
      // erasure's DELETE of the audit pseudonym (`anonymization_map`).
      table: 'pii_erasure_tombstones',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'retention_until',
        'email_blind_index',
        'deleted_at',
        'deleted_by',
        'deletion_reason',
        'deletion_metadata_json',
        'updated_at',
      ],
    },
    {
      // The freeze's replacement cancel and the erasure's neutralisation.
      table: 'pii_identity_operations',
      updatableColumns: [
        'state',
        'consumed_at',
        'challenge_verifier',
        'raw_payload_json',
        'projections_json',
        'raw_values_erased_at',
        'error_code',
        'lease_owner',
        'lease_expires_at',
        'next_attempt_at',
        'updated_at',
      ],
    },
    {
      // The freeze's block of the replacements' outbox rows. INSERT: the admin user update
      // (S6 PR 3) copies the built-in profile values into their schema-managed copies
      // (persistCustomClaimWrite through mutateAccountPiiRecord), whose batch carries the
      // `account.updated` row (buildPiiAccountWebhookOutboxInsert); proven by the AWS PostgreSQL
      // user-update test. An environment initialised with the older `users` manifest fails the
      // grant readiness check until its grants are applied again.
      table: 'pii_event_outbox',
      tablePrivileges: ['INSERT'],
      updatableColumns: [
        'status',
        'last_error',
        'lock_owner',
        'lock_expires_at',
        'next_attempt_at',
        'updated_at',
      ],
    },
    {
      table: 'pii_audit_events',
      updatableColumns: ['old_value_json', 'new_value_json', 'raw_values_erased_at'],
    },
    {
      // INSERT and UPDATE: an external sign-in links the identity, makes a pending link active and
      // keeps its tokens and claims (ar-bridge linked-identity-store.ts).
      table: 'linked_identities',
      tablePrivileges: ['INSERT', 'DELETE'],
      updatableColumns: [
        'provisioning_state',
        'profile_data',
        'access_token_encrypted',
        'refresh_token_encrypted',
        'token_expires_at',
        'raw_claims',
        'last_login_at',
        'updated_at',
      ],
    },
    {
      table: 'screen_responses',
      tablePrivileges: ['DELETE'],
    },
    {
      table: 'subject_identifiers',
      tablePrivileges: ['DELETE'],
    },
    {
      // The deletion batches' guest epoch bump (PostgreSQL only; the row is seeded).
      table: 'pii_coordination_state',
      updatableColumns: ['epoch_or_version', 'updated_at'],
    },
  ],
  // Least-privilege writes of `<pii database>_maintenance` (used only by `platformMaintenance` on
  // `AdminTaskFunction`): empty PII anchor serialization + `anonymization_map` insert when draining
  // audit events, expired `tombstone` deletion, and completed `pii_log_purge` coordination cleanup.
  // Never profile column mutations (`email`, `phone_number`, `display_name`, etc.).
  maintenanceWriteExceptions: [
    {
      table: 'account_pii_records',
      insertableColumns: [
        'tenant_id',
        'account_id',
        'user_id',
        'subject_id',
        'lifecycle_state',
        'claims_json',
        'custom_attributes_json',
        'version',
        'created_at',
        'updated_at',
      ],
      updatableColumns: ['version', 'updated_at'],
    },
    {
      table: 'pii_erasure_tombstones',
      tablePrivileges: ['DELETE'],
      insertableColumns: [
        'tenant_id',
        'erasure_kind',
        'record_id',
        'user_id',
        'anonymized_user_id',
        'created_at',
        'updated_at',
      ],
    },
    {
      table: 'pii_coordination_state',
      tablePrivileges: ['DELETE'],
    },
  ],
} as const satisfies RuntimeRolePermissionManifest;

export const POSTGRES_RUNTIME_PERMISSION_MANIFESTS = {
  admin: ADMIN_RUNTIME_PERMISSION_MANIFEST,
  control: CONTROL_RUNTIME_PERMISSION_MANIFEST,
  core: CORE_RUNTIME_PERMISSION_MANIFEST,
  lookup: LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  pii: PII_RUNTIME_PERMISSION_MANIFEST,
  plugin_runner: PLUGIN_RUNNER_RUNTIME_PERMISSION_MANIFEST,
} as const;
