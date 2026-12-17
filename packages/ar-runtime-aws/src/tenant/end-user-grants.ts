import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  tenantRuntimeRolePrivileges,
  type RuntimeRolePrivilege,
} from '@authrim/ar-lib-core/db/runtime-role-permissions';
import { ADMIN_SETTINGS_READER_TABLES, PII_END_USER_TABLES } from './tenant-reader-tables';

/**
 * The connected Core end-user role holds other rights than SELECT on the Core manifest tables and
 * the writes of consuming a passkey enrolment link.
 */
export const AWS_END_USER_GRANTS_INVALID = 'aws_end_user_grants_invalid';
/** The connected settings reader holds other rights than SELECT on its two Admin tables. */
export const AWS_SETTINGS_READER_GRANTS_INVALID = 'aws_settings_reader_grants_invalid';
/**
 * The connected PII end-user role holds other rights than SELECT on its three PII tables. Named
 * under the `aws_end_user_grants_` prefix so the guided setup's readiness pattern already
 * recognises it.
 */
export const AWS_PII_END_USER_GRANTS_INVALID = 'aws_end_user_grants_pii_invalid';
/**
 * The connected Core role that publishes an enrolled passkey's Lookup route holds other rights
 * than its listed reads and route row writes.
 */
export const AWS_CORE_PUBLICATION_GRANTS_INVALID = 'aws_end_user_grants_core_publication_invalid';
/**
 * The connected Lookup role that publishes an enrolled passkey's route holds other rights than its
 * listed reads and identifier writes.
 */
export const AWS_LOOKUP_PUBLICATION_GRANTS_INVALID =
  'aws_end_user_grants_lookup_publication_invalid';

/** SELECT on each table, nothing else. */
const selectOnly = (tables: readonly string[]): RuntimeRolePrivilege[] =>
  tables.map((table) => ({ table, privilege: 'SELECT' }));

/**
 * The connected role holds exactly `privileges` and can do nothing else: SELECT on each table it
 * names; the whole-table INSERT or DELETE it lists; UPDATE of exactly the columns it lists (never
 * of the whole table, never of another column); otherwise no INSERT, UPDATE, DELETE, TRUNCATE,
 * REFERENCES, TRIGGER or (PostgreSQL 17 on) MAINTAIN on them (not by column either), and none of
 * its listed rights WITH GRANT OPTION; no right of any kind on any other table, view or materialised view of
 * `public`, nor on `migration_metadata` in whatever schema; no right on any sequence of `public`.
 * The rights are the role's effective ones (has_table_privilege on `current_user`), so a right
 * granted to PUBLIC counts as the role's own. No right is held WITH GRANT OPTION, and no default
 * privilege (global or of `public`) gives the role, a role it is a member of, or PUBLIC anything
 * on relations or sequences created later. Like the Admin roles' checks, it must be a member of
 * no role (SET ROLE would reach that role's rights), have none of the attributes the bootstrap
 * refuses, own no table, neither the schema `public` nor the database, and may not CREATE in
 * `public`. One query of PostgreSQL's catalogue functions on `current_user`, after one reading the
 * server version (MAINTAIN is unknown before 17). PostgreSQL only: any other engine cannot show
 * the rights and is refused.
 */
async function assertExactGrants(
  database: DatabaseAdapter,
  privileges: readonly RuntimeRolePrivilege[],
  notReady: string
): Promise<void> {
  const tables = [
    ...new Set(privileges.filter((item) => item.privilege === 'SELECT').map((item) => item.table)),
  ];
  // Every write names a table the role reads (the manifest refuses any other list).
  if (tables.length === 0 || privileges.some((item) => !tables.includes(item.table)))
    throw new Error(notReady);
  const whole = (name: string, privilege: string) =>
    privileges.some(
      (item) => item.table === name && item.privilege === privilege && item.column === undefined
    );
  const updatable = (name: string) =>
    privileges
      .filter((item) => item.table === name && item.privilege === 'UPDATE' && item.column)
      .map((item) => item.column as string);
  if (database.getType() !== 'postgres') throw new Error(notReady);
  let maintain: boolean;
  try {
    const version = await database.queryOne<{ version: unknown }>(
      "SELECT current_setting('server_version_num') AS version"
    );
    const number = Number(version?.version);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(notReady);
    maintain = number >= 170000;
  } catch {
    throw new Error(notReady);
  }
  const forbidden = [
    'INSERT',
    'UPDATE',
    'DELETE',
    'TRUNCATE',
    'REFERENCES',
    'TRIGGER',
    ...(maintain ? ['MAINTAIN'] : []),
  ];
  const anyRelationRight = (oid: string) =>
    [
      ...['SELECT', ...forbidden].map(
        (privilege) => `has_table_privilege(current_user, ${oid}, '${privilege}')`
      ),
      ...['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'].map(
        (privilege) => `has_any_column_privilege(current_user, ${oid}, '${privilege}')`
      ),
    ].join(' OR ');
  const params: unknown[] = [];
  const columns: string[] = [];
  const held: boolean[] = [];
  const add = (sql: string, values: unknown[], expected: boolean) => {
    columns.push(`${sql} AS c${columns.length}`);
    params.push(...values);
    held.push(expected);
  };
  const table = (name: string, privilege: string, expected: boolean) =>
    add(
      'has_table_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
      [`public.${name}`, privilege],
      expected
    );
  const anyColumn = (name: string, privilege: string, expected: boolean) =>
    add(
      'has_any_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
      [`public.${name}`, privilege],
      expected
    );
  for (const name of tables) {
    table(name, 'SELECT', true);
    table(name, 'SELECT WITH GRANT OPTION', false);
    // A whole-table INSERT or DELETE only where listed, and never passed on; UPDATE never of the
    // whole table.
    for (const privilege of forbidden) {
      const listed = whole(name, privilege);
      table(name, privilege, listed);
      if (listed) table(name, `${privilege} WITH GRANT OPTION`, false);
    }
    // A table-level INSERT is an INSERT of every column: held by column exactly when listed.
    anyColumn(name, 'INSERT', whole(name, 'INSERT'));
    for (const privilege of ['INSERT WITH GRANT OPTION', 'REFERENCES', 'SELECT WITH GRANT OPTION'])
      anyColumn(name, privilege, false);
    const columnsOf = updatable(name);
    if (columnsOf.length === 0) {
      anyColumn(name, 'UPDATE', false);
      continue;
    }
    for (const column of columnsOf) {
      for (const [privilege, expected] of [
        ['UPDATE', true],
        ['UPDATE WITH GRANT OPTION', false],
      ] as const)
        add(
          'has_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT))',
          [`public.${name}`, column, privilege],
          expected
        );
    }
    // No UPDATE of a column the list does not name.
    add(
      `EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = CAST(? AS TEXT) AND column_name NOT IN (${columnsOf
        .map(() => 'CAST(? AS TEXT)')
        .join(
          ', '
        )}) AND has_column_privilege(current_user, CAST(? AS TEXT), CAST(column_name AS TEXT), 'UPDATE'))`,
      [name, ...columnsOf, `public.${name}`],
      false
    );
  }
  const listed = tables.map(() => 'CAST(? AS TEXT)').join(', ');
  // Any right at all on a relation of `public` the list does not name.
  add(
    `EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname NOT IN (${listed}) AND (${anyRelationRight('c.oid')}))`,
    [...tables],
    false
  );
  // Any right at all on the migration ledger, whichever schema holds it (listed or not).
  add(
    `EXISTS(SELECT 1 FROM pg_class c WHERE c.relname = 'migration_metadata' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (${anyRelationRight('c.oid')}))`,
    [],
    false
  );
  // A default privilege (global or of `public`) for future relations or sequences that names the
  // role, a role it is a member of, or PUBLIC (grantee 0).
  add(
    "EXISTS(SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a WHERE d.defaclobjtype IN ('r', 'S') AND (d.defaclnamespace = 0 OR d.defaclnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) AND (a.grantee = 0 OR a.grantee IN (SELECT r.oid FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'MEMBER'))))",
    [],
    false
  );
  // No right on the schema or the database that the role could pass on.
  for (const privilege of ['USAGE WITH GRANT OPTION', 'CREATE WITH GRANT OPTION'])
    add(
      'has_schema_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
      ['public', privilege],
      false
    );
  for (const privilege of [
    'CONNECT WITH GRANT OPTION',
    'TEMPORARY WITH GRANT OPTION',
    'CREATE WITH GRANT OPTION',
  ])
    add(
      'has_database_privilege(current_user, current_database(), CAST(? AS TEXT))',
      [privilege],
      false
    );
  add(
    "EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'S' AND (has_sequence_privilege(current_user, c.oid, 'USAGE') OR has_sequence_privilege(current_user, c.oid, 'SELECT') OR has_sequence_privilege(current_user, c.oid, 'UPDATE')))",
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user)',
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))',
    [],
    false
  );
  add(
    "EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_roles r ON r.oid = t.relowner WHERE n.nspname = 'public' AND r.rolname = current_user)",
    [],
    false
  );
  add(
    "EXISTS(SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'public' AND r.rolname = current_user)",
    [],
    false
  );
  add(
    'EXISTS(SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = current_database() AND r.rolname = current_user)',
    [],
    false
  );
  add("has_schema_privilege(current_user, CAST(? AS TEXT), 'CREATE')", ['public'], false);
  let row: Record<string, unknown> | null;
  try {
    row = await database.queryOne<Record<string, unknown>>(`SELECT ${columns.join(', ')}`, params);
  } catch {
    // A listed table the role cannot see (or that does not exist) fails the whole query.
    throw new Error(notReady);
  }
  if (!row || held.some((expected, index) => (row[`c${index}`] === true) !== expected))
    throw new Error(notReady);
}

/** The tenant runtime's five login roles, each over its own connection. */
export interface AwsFreshEndUserGrantRoles {
  coreEndUser: DatabaseAdapter;
  settingsReader: DatabaseAdapter;
  piiEndUser: DatabaseAdapter;
  coreEndUserPublication: DatabaseAdapter;
  lookupEndUserPublication: DatabaseAdapter;
}

/**
 * The tenant runtime's five roles hold exactly their grants, read from the same manifest lists
 * the maintenance job grants from: the Core end-user role SELECT on every Core manifest table and
 * the writes of consuming a passkey enrolment link (AWS_END_USER_GRANTS_INVALID), the settings
 * reader SELECT on the settings documents and the coordination rows (AWS_SETTINGS_READER_GRANTS_INVALID),
 * the PII end-user role SELECT on the account PII record and the two identifier tables
 * (AWS_PII_END_USER_GRANTS_INVALID), and the two roles that publish an enrolled passkey's Lookup
 * route their listed reads and writes (AWS_CORE_PUBLICATION_GRANTS_INVALID,
 * AWS_LOOKUP_PUBLICATION_GRANTS_INVALID). Checked in that order; the first failure is thrown.
 */
export async function assertAwsFreshEndUserGrantsReady(
  input: AwsFreshEndUserGrantRoles
): Promise<void> {
  await assertExactGrants(
    input.coreEndUser,
    tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user'),
    AWS_END_USER_GRANTS_INVALID
  );
  await assertExactGrants(
    input.settingsReader,
    selectOnly(ADMIN_SETTINGS_READER_TABLES),
    AWS_SETTINGS_READER_GRANTS_INVALID
  );
  await assertExactGrants(
    input.piiEndUser,
    selectOnly(PII_END_USER_TABLES),
    AWS_PII_END_USER_GRANTS_INVALID
  );
  await assertExactGrants(
    input.coreEndUserPublication,
    tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user_publication'),
    AWS_CORE_PUBLICATION_GRANTS_INVALID
  );
  await assertExactGrants(
    input.lookupEndUserPublication,
    tenantRuntimeRolePrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'end_user_publication'),
    AWS_LOOKUP_PUBLICATION_GRANTS_INVALID
  );
}
