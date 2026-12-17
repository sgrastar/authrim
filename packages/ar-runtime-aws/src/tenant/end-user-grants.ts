import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { CORE_RUNTIME_PERMISSION_MANIFEST } from '@authrim/ar-lib-core/db/runtime-role-permissions';
import { ADMIN_SETTINGS_READER_TABLES, PII_END_USER_TABLES } from './tenant-reader-tables';

/** The connected Core end-user role holds other rights than SELECT on the Core manifest tables. */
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
 * The connected role reads exactly `tables` and can do nothing else: SELECT on each of them; no
 * INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER or (PostgreSQL 17 on) MAINTAIN on them
 * (not by column either); no right of any kind on any other table, view or materialised view of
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
async function assertSelectOnlyGrants(
  database: DatabaseAdapter,
  tables: readonly string[],
  notReady: string
): Promise<void> {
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
  for (const name of tables) {
    table(name, 'SELECT', true);
    table(name, 'SELECT WITH GRANT OPTION', false);
    for (const privilege of forbidden) table(name, privilege, false);
    for (const privilege of ['INSERT', 'UPDATE', 'REFERENCES', 'SELECT WITH GRANT OPTION'])
      add(
        'has_any_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))',
        [`public.${name}`, privilege],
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

/**
 * The tenant runtime's three SELECT-only roles hold exactly their grants: the Core end-user role
 * SELECT on every Core manifest table and nothing else (AWS_END_USER_GRANTS_INVALID), the
 * settings reader SELECT on the settings documents and the coordination rows and nothing else
 * (AWS_SETTINGS_READER_GRANTS_INVALID), the PII end-user role SELECT on the account PII record
 * and the two identifier tables and nothing else (AWS_PII_END_USER_GRANTS_INVALID). Checked in
 * that order; the first failure is thrown.
 */
export async function assertAwsFreshEndUserGrantsReady(input: {
  coreEndUser: DatabaseAdapter;
  settingsReader: DatabaseAdapter;
  piiEndUser: DatabaseAdapter;
}): Promise<void> {
  await assertSelectOnlyGrants(
    input.coreEndUser,
    CORE_RUNTIME_PERMISSION_MANIFEST.tables,
    AWS_END_USER_GRANTS_INVALID
  );
  await assertSelectOnlyGrants(
    input.settingsReader,
    ADMIN_SETTINGS_READER_TABLES,
    AWS_SETTINGS_READER_GRANTS_INVALID
  );
  await assertSelectOnlyGrants(
    input.piiEndUser,
    PII_END_USER_TABLES,
    AWS_PII_END_USER_GRANTS_INVALID
  );
}
