import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  buildPostgresAdminDirectoryWriterGrantStatements,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
} from '../runtime-role-permissions';
import {
  LOOKUP_ALIAS_LIVE_ACTIVATION_SQL,
  LOOKUP_ALIAS_SQL,
} from '../../services/lookup-directory/tenant-alias-directory';

const ROLE = 'p_admin_runtime';
const CORE_WRITER = 'p_core_admin_writer';
const LOOKUP_WRITER = 'p_lookup_admin_writer';

describe('the Admin clients grant profile', () => {
  it('gives the Admin runtime role exactly what the directory profile gives', () => {
    expect(
      buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, 'clients')
    ).toEqual(
      buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, 'directory')
    );
  });

  it('is refused by a family without the Admin lists', () => {
    for (const manifest of [
      CORE_RUNTIME_PERMISSION_MANIFEST,
      PII_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    ])
      expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'clients')).toThrow(
        /^runtime_role_permission_invalid_profile:/u
      );
  });
});

describe('the Admin API Core writer role at the clients level', () => {
  const directory = buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    CORE_WRITER,
    true
  );
  const clients = buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    CORE_WRITER,
    true,
    'clients'
  );

  it('is the directory grant set plus INSERT and DELETE on oauth_clients, and nothing else', () => {
    expect(clients.slice(0, directory.length)).toEqual(directory);
    expect(clients.slice(directory.length)).toEqual([
      `GRANT INSERT, DELETE ON TABLE "oauth_clients" TO "${CORE_WRITER}"`,
    ]);
    const privileges = adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients');
    expect(privileges.slice(-2)).toEqual([
      { table: 'oauth_clients', privilege: 'INSERT' },
      { table: 'oauth_clients', privilege: 'DELETE' },
    ]);
    expect(privileges.slice(0, -2)).toEqual(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST)
    );
  });

  it('holds no table right at all unless enabled', () => {
    const disabled = buildPostgresAdminDirectoryWriterGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      CORE_WRITER,
      false,
      'clients'
    );
    expect(disabled.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
  });
});

describe('the Admin API Lookup writer role', () => {
  const enabled = buildPostgresAdminDirectoryWriterGrantStatements(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    LOOKUP_WRITER,
    true,
    'clients'
  );
  const reader = buildPostgresSelectOnlyGrantStatements(
    {
      ...LOOKUP_RUNTIME_PERMISSION_MANIFEST,
      tables: ['lookup_bucket_counters', 'lookup_tenant_aliases'],
    },
    LOOKUP_WRITER
  );

  it('reads only the alias and counter tables, and writes exactly the alias rows and their bucket counters', () => {
    expect(enabled.slice(0, reader.length)).toEqual(reader);
    expect(enabled.filter((sql) => sql.startsWith('GRANT SELECT '))).toEqual([
      `GRANT SELECT ON TABLE "lookup_bucket_counters", "lookup_tenant_aliases" TO "${LOOKUP_WRITER}"`,
    ]);
    expect(enabled.join('\n')).not.toMatch(
      /lookup_identifiers|lookup_identifier_claims|lookup_discovery_otp_challenges|lookup_coordination_state/u
    );
    expect(
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients')
        .filter((item) => item.privilege === 'SELECT')
        .map((item) => item.table)
    ).toEqual(['lookup_bucket_counters', 'lookup_tenant_aliases']);
    expect(enabled.slice(reader.length)).toEqual([
      `GRANT INSERT ON TABLE "lookup_tenant_aliases" TO "${LOOKUP_WRITER}"`,
      `GRANT UPDATE ("route_schema_version", "route_projection_json", "tenant_lifecycle_state", "runtime_route_status", "lifecycle_state", "disabled_at", "updated_at") ON TABLE "lookup_tenant_aliases" TO "${LOOKUP_WRITER}"`,
      `GRANT UPDATE ("estimated_active_alias_count", "reconciliation_cursor", "reconciliation_error_code", "updated_at", "successful_route_publication_count", "publication_counter_updated_at") ON TABLE "lookup_bucket_counters" TO "${LOOKUP_WRITER}"`,
    ]);
    const writes = enabled.slice(reader.length).join('\n');
    expect(writes).not.toMatch(
      /DELETE|TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER|migration_metadata/u
    );
  });

  it('holds no table right at all unless enabled, and is refused at the directory level', () => {
    const disabled = buildPostgresAdminDirectoryWriterGrantStatements(
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_WRITER,
      false,
      'clients'
    );
    expect(disabled).toEqual(reader.filter((sql) => !sql.startsWith('GRANT SELECT ')));
    expect(disabled.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
    // The Lookup database has no directory-level writes: enabling it there is a mistake.
    expect(() =>
      buildPostgresAdminDirectoryWriterGrantStatements(
        LOOKUP_RUNTIME_PERMISSION_MANIFEST,
        LOOKUP_WRITER,
        true
      )
    ).toThrow('runtime_role_permission_invalid_profile:directory');
  });

  it('may UPDATE every column the alias directory statements set, and no other', () => {
    const set = (sql: string) =>
      [...sql.matchAll(/(?:SET|,)\s+([a-z_]+)\s*=/gu)].map((match) => match[1]);
    const granted = (table: string) =>
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients')
        .filter((item) => item.table === table && item.privilege === 'UPDATE')
        .map((item) => item.column)
        .sort();
    expect([...new Set(set(LOOKUP_ALIAS_SQL.upsert))].sort()).toEqual(
      granted('lookup_tenant_aliases')
    );
    expect(
      [
        ...new Set([
          ...set(LOOKUP_ALIAS_SQL.counterActivate),
          ...set(LOOKUP_ALIAS_SQL.counterDeactivate),
          ...set(LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.counterActivateIfPending),
        ]),
      ].sort()
    ).toEqual(granted('lookup_bucket_counters'));
    // The live activation's alias UPDATE sets only columns the upsert may set.
    for (const column of set(LOOKUP_ALIAS_LIVE_ACTIVATION_SQL.activateIfLive))
      expect(granted('lookup_tenant_aliases')).toContain(column);
  });

  it('reads with the alias directory statements only the tables it may SELECT', () => {
    const readable = new Set(
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients')
        .filter((item) => item.privilege === 'SELECT')
        .map((item) => item.table)
    );
    const named = new Set(
      [
        ...Object.values(LOOKUP_ALIAS_SQL),
        ...Object.values(LOOKUP_ALIAS_LIVE_ACTIVATION_SQL),
      ].flatMap((sql) =>
        [...sql.matchAll(/(?:FROM|INTO|UPDATE)\s+([a-z_]+)/gu)].map((match) => match[1])
      )
    );
    expect([...named].sort()).toEqual([...readable].sort());
    for (const table of LOOKUP_RUNTIME_PERMISSION_MANIFEST.tables)
      if (!readable.has(table)) expect(named.has(table)).toBe(false);
  });
});
