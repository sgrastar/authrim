import { describe, expect, it } from 'vitest';
import {
  CORE_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
  type RuntimeRolePermissionManifest,
} from '../runtime-role-permissions';

const WRITE_VERB = /\b(INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL PRIVILEGES)\b/u;

describe('buildPostgresSelectOnlyGrantStatements', () => {
  it('revokes everything first, then grants SELECT only on the manifest tables and views', () => {
    const manifest: RuntimeRolePermissionManifest = {
      family: 'core',
      tables: ['b_table', 'a_table'],
      views: ['a_view'],
      migrationTables: ['migration_metadata'],
      readOnlyWriteExceptions: [{ table: 'a_table', tablePrivileges: ['INSERT', 'DELETE'] }],
    };
    expect(buildPostgresSelectOnlyGrantStatements(manifest, 'p_core_admin_reader')).toEqual([
      'GRANT USAGE ON SCHEMA public TO "p_core_admin_reader"',
      'REVOKE CREATE ON SCHEMA public FROM "p_core_admin_reader"',
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "p_core_admin_reader"',
      'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "p_core_admin_reader"',
      'GRANT SELECT ON TABLE "b_table", "a_table", "a_view" TO "p_core_admin_reader"',
    ]);
  });

  it.each([
    ['core', CORE_RUNTIME_PERMISSION_MANIFEST],
    ['pii', PII_RUNTIME_PERMISSION_MANIFEST],
  ] as const)(
    'grants no write verb and nothing on migration tables for %s',
    (_family, manifest) => {
      const statements = buildPostgresSelectOnlyGrantStatements(manifest, 'p_admin_reader');
      const grants = statements.filter((sql) => sql.startsWith('GRANT'));
      for (const sql of grants) expect(sql).not.toMatch(WRITE_VERB);
      expect(grants).toHaveLength(2);
      expect(grants[1]).toMatch(/^GRANT SELECT ON TABLE /u);
      for (const table of manifest.migrationTables ?? [])
        expect(statements.join('\n')).not.toContain(`"${table}"`);
      for (const table of manifest.tables) expect(grants[1]).toContain(`"${table}"`);
    }
  );

  it('differs from the read_only profile, whose core exceptions grant writes', () => {
    const readOnly = buildPostgresRuntimeGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      'p_reader',
      'read_only'
    );
    expect(readOnly.some((sql) => WRITE_VERB.test(sql))).toBe(true);
    const selectOnly = buildPostgresSelectOnlyGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      'p_reader'
    );
    expect(selectOnly.some((sql) => sql.startsWith('GRANT') && WRITE_VERB.test(sql))).toBe(false);
  });

  it('converges: a table that leaves the manifest is no longer granted after the revoke', () => {
    const before: RuntimeRolePermissionManifest = {
      family: 'pii',
      tables: ['kept', 'dropped'],
      views: [],
      readOnlyWriteExceptions: [],
    };
    const after = { ...before, tables: ['kept'] };
    const statements = buildPostgresSelectOnlyGrantStatements(after, 'p_pii_admin_reader');
    const revokeIndex = statements.indexOf(
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "p_pii_admin_reader"'
    );
    const grantIndex = statements.findIndex((sql) => sql.startsWith('GRANT SELECT'));
    expect(revokeIndex).toBeGreaterThanOrEqual(0);
    expect(grantIndex).toBeGreaterThan(revokeIndex);
    expect(statements.join('\n')).not.toContain('"dropped"');
  });

  it('emits no SELECT grant for an empty manifest', () => {
    expect(
      buildPostgresSelectOnlyGrantStatements(
        { family: 'pii', tables: [], views: [], readOnlyWriteExceptions: [] },
        'p_reader'
      ).filter((sql) => sql.startsWith('GRANT SELECT'))
    ).toEqual([]);
  });

  it('refuses a manifest that lists a migration table as readable', () => {
    expect(() =>
      buildPostgresSelectOnlyGrantStatements(
        {
          family: 'core',
          tables: ['migration_metadata'],
          views: [],
          migrationTables: ['migration_metadata'],
          readOnlyWriteExceptions: [],
        },
        'p_reader'
      )
    ).toThrow('runtime_role_permission_migration_table_granted');
  });

  it('refuses unsafe identifiers', () => {
    expect(() =>
      buildPostgresSelectOnlyGrantStatements(PII_RUNTIME_PERMISSION_MANIFEST, 'bad"role')
    ).toThrow('runtime_role_permission_invalid_identifier:bad"role');
    expect(() =>
      buildPostgresSelectOnlyGrantStatements(
        { family: 'pii', tables: ['x; DROP'], views: [], readOnlyWriteExceptions: [] },
        'p_reader'
      )
    ).toThrow('runtime_role_permission_invalid_identifier:x; DROP');
  });
});
