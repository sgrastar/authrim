// The grant check of a writing fresh composition (assertAwsFreshAdminGrantsReady), over a stand-in
// that answers PostgreSQL's has_table_privilege / has_column_privilege from a set of held grants.
// The real catalogue answers are checked in admin-fresh-http.writes.postgres.test.ts.
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  runtimeRolePrivileges,
} from '@authrim/ar-lib-core/db/runtime-role-permissions';
import {
  AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY,
  AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED,
  AWS_FRESH_ADMIN_GRANTS_NOT_READY,
  AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY,
  AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY,
  AWS_FRESH_ADMIN_WRITING_GRANT_PROFILE,
  AWS_FRESH_ADMIN_WRITING_GRANT_PROFILES,
  assertAwsFreshAdminGrantsReady,
  assertAwsFreshCoreWriterGrantsReady,
  assertAwsFreshLookupWriterGrantsReady,
  assertAwsFreshPiiWriterGrantsReady,
  awsFreshAdminWritingGrantProfile,
} from './admin-fresh-env';

const key = (table: string, privilege: string, column?: string) =>
  `${table}|${privilege}|${column ?? ''}`;
/** Exactly the maintenance grants of a profile. */
const GRANTS = (profile: 'settings' | 'administration' | 'directory') =>
  new Set(
    runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile).map((item) =>
      key(item.table, item.privilege, item.column)
    )
  );
/** Exactly the maintenance `settings` grants. */
const SETTINGS_GRANTS = () => GRANTS('settings');

function catalogue(held: Set<string>, type = 'postgres') {
  const queryOne = vi.fn(async (sql: string, params: unknown[] = []) => {
    const row: Record<string, boolean> = {};
    let next = 0;
    for (const [index, part] of sql
      .replace(/^SELECT /u, '')
      .split(/, (?=has_|EXISTS\()/u)
      .entries()) {
      const count = part.split('?').length - 1;
      const values = params.slice(next, next + count) as string[];
      next += count;
      expect(part).toMatch(new RegExp(`current_user.* AS c${index}$`, 'u'));
      // The role itself: a membership, a refused attribute, or the ownership of a listed table.
      if (part.includes('pg_auth_members')) {
        row[`c${index}`] = held.has('role|member');
        continue;
      }
      if (part.includes('rolsuper')) {
        row[`c${index}`] = held.has('role|attribute');
        continue;
      }
      if (part.includes('nspowner')) {
        row[`c${index}`] = held.has('owner|schema');
        continue;
      }
      if (part.includes('datdba')) {
        row[`c${index}`] = held.has('owner|database');
        continue;
      }
      if (part.startsWith('has_schema_privilege')) {
        row[`c${index}`] = held.has(`schema|${String(values[0])}|CREATE`);
        continue;
      }
      if (part.includes('relowner')) {
        row[`c${index}`] = values.some((table) => held.has(`owner|${table}`));
        continue;
      }
      if (part.includes('c.relname NOT IN') && part.includes("'SELECT')")) {
        // Any SELECT (table-level or of a column) on a table or view not one of the listed names.
        const listed = new Set(values);
        row[`c${index}`] = [...held].some((item) => {
          const [t, privilege] = item.split('|');
          return !listed.has(t) && privilege === 'SELECT';
        });
        continue;
      }
      if (part.includes('c.relname NOT IN')) {
        // Any write right on a table or view of `public` that is not one of the listed names.
        const listed = new Set(values);
        row[`c${index}`] = [...held].some((item) => {
          const [t, privilege] = item.split('|');
          return (
            !listed.has(t) && ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].includes(privilege ?? '')
          );
        });
        continue;
      }
      if (part.startsWith('EXISTS(')) {
        // Any INSERT or UPDATE (as the call asks) on the table held: table-level, or a column
        // outside the listed ones.
        const asked = part.includes("'INSERT'") ? 'INSERT' : 'UPDATE';
        const [table, ...rest] = values;
        const allowed = new Set(rest.slice(0, -1));
        row[`c${index}`] = [...held].some((item) => {
          const [t, privilege, column] = item.split('|');
          return t === table && privilege === asked && (column === '' || !allowed.has(column));
        });
        continue;
      }
      if (part.startsWith('has_any_column_privilege')) {
        // Any INSERT or UPDATE (as the call asks) on the table, table-level or on any column.
        const table = String(values[0]).replace(/^public\./u, '');
        const asked = part.includes("'INSERT'") ? 'INSERT' : 'UPDATE';
        row[`c${index}`] = [...held].some((item) => {
          const [t, privilege] = item.split('|');
          return t === table && privilege === asked;
        });
        continue;
      }
      const column = part.startsWith('has_column_privilege');
      const table = String(values[0]).replace(/^public\./u, '');
      row[`c${index}`] = column
        ? held.has(key(table, String(values[2]), values[1])) ||
          held.has(key(table, String(values[2])))
        : held.has(key(table, String(values[1])));
    }
    expect(next).toBe(params.length);
    return row;
  });
  return { adapter: { getType: () => type, queryOne } as unknown as DatabaseAdapter, queryOne };
}

describe('the Admin role grant check of a writing fresh composition', () => {
  it('accepts a role with exactly the settings grants, in one catalogue query', async () => {
    const { adapter, queryOne } = catalogue(SETTINGS_GRANTS());
    await expect(assertAwsFreshAdminGrantsReady(adapter)).resolves.toBeUndefined();
    expect(queryOne).toHaveBeenCalledTimes(1);
    const [sql, params] = queryOne.mock.calls[0] ?? [];
    expect(sql).toContain('has_table_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT))');
    expect(sql).toContain(
      'has_column_privilege(current_user, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT))'
    );
    expect(params).toEqual(expect.arrayContaining(['public.settings_documents', 'INSERT']));
  });

  it.each([
    ['settings_documents', 'INSERT', undefined],
    ['settings_documents', 'UPDATE', 'projected_at'],
    ['log_iceberg_records', 'INSERT', undefined],
    ['admin_audit_log', 'UPDATE', 'receipt_hmac'],
    ['admin_users', 'SELECT', undefined],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = SETTINGS_GRANTS();
    held.delete(key(table, privilege, column));
    await expect(assertAwsFreshAdminGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_NOT_READY
    );
  });

  it.each(['log_iceberg_records', 'admin_audit_log'])(
    'refuses a role that may DELETE from %s',
    async (table) => {
      const held = SETTINGS_GRANTS();
      held.add(key(table, 'DELETE'));
      await expect(assertAwsFreshAdminGrantsReady(catalogue(held).adapter)).rejects.toThrow(
        AWS_FRESH_ADMIN_GRANTS_NOT_READY
      );
    }
  );

  it.each([
    ['log_iceberg_records', 'TRUNCATE', undefined],
    ['admin_audit_log', 'TRUNCATE', undefined],
    ['log_iceberg_records', 'UPDATE', undefined],
    ['admin_audit_log', 'UPDATE', undefined],
    ['log_iceberg_records', 'UPDATE', 'parts_json'],
    ['admin_audit_log', 'UPDATE', 'metadata_json'],
  ] as const)(
    'refuses a role that also holds %s %s %s on an audit table',
    async (table, privilege, column) => {
      const held = SETTINGS_GRANTS();
      held.add(key(table, privilege, column));
      await expect(assertAwsFreshAdminGrantsReady(catalogue(held).adapter)).rejects.toThrow(
        AWS_FRESH_ADMIN_GRANTS_NOT_READY
      );
    }
  );

  it('asks for the audit tables in the same one query, allowing only the listed UPDATE columns', async () => {
    const { adapter, queryOne } = catalogue(SETTINGS_GRANTS());
    await assertAwsFreshAdminGrantsReady(adapter);
    expect(queryOne).toHaveBeenCalledTimes(1);
    const [sql, params] = queryOne.mock.calls[0] ?? [];
    expect(sql).toContain('information_schema.columns');
    expect(params).toEqual(
      expect.arrayContaining(['public.log_iceberg_records', 'TRUNCATE', 'state', 'receipt_hmac'])
    );
  });

  it.each([
    ['is a member of another role (SET ROLE reaches it, INHERIT FALSE or not)', 'role|member'],
    ['is superuser or holds CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS', 'role|attribute'],
    ['owns log_iceberg_records', 'owner|log_iceberg_records'],
    ['owns admin_audit_log', 'owner|admin_audit_log'],
    ['owns settings_documents', 'owner|settings_documents'],
    ['owns the schema public that holds the audit tables', 'owner|schema'],
    ['owns the current database', 'owner|database'],
    ['may CREATE in the schema public', 'schema|public|CREATE'],
  ])('refuses a role that %s, in the same one query', async (_name, fact) => {
    const held = SETTINGS_GRANTS();
    held.add(fact);
    const { adapter, queryOne } = catalogue(held);
    await expect(assertAwsFreshAdminGrantsReady(adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_NOT_READY
    );
    expect(queryOne).toHaveBeenCalledTimes(1);
    const [sql, params] = queryOne.mock.calls[0] ?? [];
    expect(sql).toContain('pg_auth_members');
    expect(sql).toContain('rolbypassrls');
    expect(sql).toContain('nspowner');
    expect(sql).toContain('datdba');
    expect(sql).toContain('has_schema_privilege');
    expect(params).toEqual(
      expect.arrayContaining(['log_iceberg_records', 'admin_audit_log', 'settings_documents'])
    );
  });

  it('refuses an empty answer, and any engine but PostgreSQL without asking it', async () => {
    const empty = { getType: () => 'postgres', queryOne: async () => null };
    await expect(
      assertAwsFreshAdminGrantsReady(empty as unknown as DatabaseAdapter)
    ).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    const { adapter, queryOne } = catalogue(SETTINGS_GRANTS(), 'sqlite');
    await expect(assertAwsFreshAdminGrantsReady(adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED
    );
    expect(queryOne).not.toHaveBeenCalled();
  });
});

describe('the grant profile each writing route profile needs', () => {
  it('pairs m1_settings with settings, m2_admin with administration, m3_directory with directory, m4_clients with clients, m5_users with users and m6_tenants with tenants, and nothing else', () => {
    expect(AWS_FRESH_ADMIN_WRITING_GRANT_PROFILES).toEqual({
      m1_settings: 'settings',
      m2_admin: 'administration',
      m3_directory: 'directory',
      m4_clients: 'clients',
      m5_users: 'users',
      m6_tenants: 'tenants',
    });
    expect(AWS_FRESH_ADMIN_WRITING_GRANT_PROFILE).toBe('settings');
    const origin = 'https://admin.example.test';
    expect(
      awsFreshAdminWritingGrantProfile({ profile: 'm1_settings', mode: 'read_write', origin })
    ).toBe('settings');
    expect(
      awsFreshAdminWritingGrantProfile({ profile: 'm2_admin', mode: 'read_write', origin })
    ).toBe('administration');
    for (const profile of ['m0', 'm0_setup'] as const)
      expect(() =>
        awsFreshAdminWritingGrantProfile({ profile, mode: 'read_only', origin })
      ).toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
  });

  it('accepts a role with exactly the administration grants under that profile', async () => {
    const { adapter, queryOne } = catalogue(GRANTS('administration'));
    await expect(
      assertAwsFreshAdminGrantsReady(adapter, 'administration')
    ).resolves.toBeUndefined();
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(queryOne.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['public.admin_role_assignments', 'INSERT'])
    );
  });

  it('refuses a role with only the settings grants under the administration profile', async () => {
    await expect(
      assertAwsFreshAdminGrantsReady(catalogue(SETTINGS_GRANTS()).adapter, 'administration')
    ).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
  });

  it.each([
    ['admin_role_assignments', 'INSERT', undefined],
    ['admin_users', 'UPDATE', 'status'],
    ['admin_credentials', 'DELETE', undefined],
    ['admin_ip_allowlist', 'UPDATE', 'enabled'],
    ['admin_audit_log', 'INSERT', undefined],
  ] as const)(
    'refuses an administration role without %s %s %s',
    async (table, privilege, column) => {
      const held = GRANTS('administration');
      held.delete(key(table, privilege, column));
      await expect(
        assertAwsFreshAdminGrantsReady(catalogue(held).adapter, 'administration')
      ).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    }
  );

  it.each([
    ['log_iceberg_records', 'DELETE', undefined],
    ['admin_audit_log', 'DELETE', undefined],
    ['admin_audit_log', 'UPDATE', 'metadata_json'],
  ] as const)(
    'refuses an administration role that also holds %s %s %s on an audit table',
    async (table, privilege, column) => {
      const held = GRANTS('administration');
      held.add(key(table, privilege, column));
      await expect(
        assertAwsFreshAdminGrantsReady(catalogue(held).adapter, 'administration')
      ).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    }
  );
});

describe('the Core writer grant check of the m3_directory composition', () => {
  const WRITER_GRANTS = () =>
    new Set(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST).map((item) =>
        key(item.table, item.privilege, item.column)
      )
    );

  it('accepts a role with exactly the Core writer grants, in one catalogue query', async () => {
    const { adapter, queryOne } = catalogue(WRITER_GRANTS());
    await expect(assertAwsFreshCoreWriterGrantsReady(adapter)).resolves.toBeUndefined();
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(queryOne.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['public.oauth_clients', 'public.idempotency_records', 'INSERT'])
    );
  });

  it.each([
    ['tenants', 'UPDATE', 'name'],
    ['oauth_clients', 'UPDATE', 'client_name'],
    ['web_origin_registry', 'INSERT', undefined],
    ['idempotency_records', 'INSERT', undefined],
    ['idempotency_records', 'UPDATE', 'expires_at'],
    ['passkeys', 'SELECT', undefined],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = WRITER_GRANTS();
    held.delete(key(table, privilege, column));
    await expect(assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY
    );
  });

  it.each([
    ['tenants', 'INSERT', undefined],
    ['tenants', 'DELETE', undefined],
    ['tenants', 'UPDATE', 'settings_json'],
    ['tenants', 'UPDATE', undefined],
    ['oauth_clients', 'INSERT', undefined],
    ['oauth_clients', 'INSERT', 'client_id'],
    ['tenants', 'INSERT', 'name'],
    ['oauth_clients', 'UPDATE', undefined],
    ['oauth_clients', 'UPDATE', 'tenant_id'],
    ['oauth_clients', 'UPDATE', 'created_at'],
    ['oauth_clients', 'DELETE', undefined],
    ['oauth_clients', 'TRUNCATE', undefined],
    ['unlisted_table', 'INSERT', undefined],
    ['unlisted_table', 'INSERT', 'id'],
    ['unlisted_table', 'UPDATE', undefined],
    ['unlisted_table', 'UPDATE', 'id'],
    ['unlisted_table', 'DELETE', undefined],
    ['unlisted_table', 'TRUNCATE', undefined],
    ['passkeys', 'UPDATE', 'counter'],
    ['passkeys', 'INSERT', undefined],
    ['idempotency_records', 'UPDATE', 'tenant_id'],
    ['web_origin_registry', 'UPDATE', 'origin'],
    ['role', 'member', undefined],
    ['role', 'attribute', undefined],
    ['owner', 'schema', undefined],
    ['owner', 'database', undefined],
    ['schema', 'public', 'CREATE'],
  ] as const)('refuses a role that also holds %s %s %s', async (table, privilege, column) => {
    const held = WRITER_GRANTS();
    held.add(
      table === 'schema'
        ? `schema|${privilege}|${column}`
        : table === 'role' || table === 'owner'
          ? `${table}|${privilege}`
          : key(table, privilege, column)
    );
    await expect(assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY
    );
  });

  it('refuses any engine but PostgreSQL without asking it', async () => {
    const { adapter, queryOne } = catalogue(WRITER_GRANTS(), 'sqlite');
    await expect(assertAwsFreshCoreWriterGrantsReady(adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED
    );
    expect(queryOne).not.toHaveBeenCalled();
  });
});

describe('the Core writer grant check of the m4_clients composition', () => {
  const CLIENT_GRANTS = () =>
    new Set(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients').map((item) =>
        key(item.table, item.privilege, item.column)
      )
    );

  it('accepts the directory grants plus the client create and delete', async () => {
    const held = CLIENT_GRANTS();
    expect(held.has(key('oauth_clients', 'INSERT'))).toBe(true);
    expect(held.has(key('oauth_clients', 'DELETE'))).toBe(true);
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, 'clients')
    ).resolves.toBeUndefined();
    // The same role is refused at the directory level: it holds more than m3_directory uses.
    await expect(assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY
    );
  });

  it.each([
    ['oauth_clients', 'INSERT'],
    ['oauth_clients', 'DELETE'],
  ] as const)('refuses a role without %s %s', async (table, privilege) => {
    const held = CLIENT_GRANTS();
    held.delete(key(table, privilege));
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, 'clients')
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  });

  it.each([
    ['device_codes', 'DELETE'],
    ['oauth_clients', 'TRUNCATE'],
    ['tenants', 'DELETE'],
  ] as const)('refuses a role that also holds %s %s', async (table, privilege) => {
    const held = CLIENT_GRANTS();
    held.add(key(table, privilege));
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, 'clients')
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  });
});

describe('the Lookup writer grant check of the m4_clients composition', () => {
  const LOOKUP_GRANTS = () =>
    new Set(
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients').map((item) =>
        key(item.table, item.privilege, item.column)
      )
    );

  it('accepts a role with exactly the alias writes, in one catalogue query', async () => {
    const { adapter, queryOne } = catalogue(LOOKUP_GRANTS());
    await expect(assertAwsFreshLookupWriterGrantsReady(adapter)).resolves.toBeUndefined();
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(queryOne.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['public.lookup_tenant_aliases', 'public.lookup_bucket_counters'])
    );
    // It also refuses SELECT anywhere but the two tables; the Core writer's check refuses SELECT
    // outside the Core manifest's tables and views (so never on migration_metadata).
    const selectElsewhere = "has_any_column_privilege(current_user, c.oid, 'SELECT')";
    expect(queryOne.mock.calls[0]?.[0]).toContain(selectElsewhere);
    const core = catalogue(
      new Set(
        adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients').map((item) =>
          key(item.table, item.privilege, item.column)
        )
      )
    );
    await expect(
      assertAwsFreshCoreWriterGrantsReady(core.adapter, 'clients')
    ).resolves.toBeUndefined();
    expect(core.queryOne.mock.calls[0]?.[0]).toContain(selectElsewhere);
    expect(core.queryOne.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([
        ...CORE_RUNTIME_PERMISSION_MANIFEST.tables,
        ...CORE_RUNTIME_PERMISSION_MANIFEST.views,
      ])
    );
    expect(core.queryOne.mock.calls[0]?.[1]).not.toContain('migration_metadata');
  });

  it.each([
    ['lookup_tenant_aliases', 'INSERT', undefined],
    ['lookup_tenant_aliases', 'UPDATE', 'lifecycle_state'],
    ['lookup_tenant_aliases', 'UPDATE', 'disabled_at'],
    ['lookup_bucket_counters', 'UPDATE', 'estimated_active_alias_count'],
    ['lookup_tenant_aliases', 'SELECT', undefined],
    ['lookup_bucket_counters', 'SELECT', undefined],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = LOOKUP_GRANTS();
    held.delete(key(table, privilege, column));
    await expect(assertAwsFreshLookupWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY
    );
  });

  it.each([
    ['lookup_tenant_aliases', 'DELETE', undefined],
    ['lookup_tenant_aliases', 'UPDATE', undefined],
    ['lookup_tenant_aliases', 'UPDATE', 'tenant_id'],
    ['lookup_tenant_aliases', 'UPDATE', 'alias_sha256_digest'],
    ['lookup_tenant_aliases', 'TRUNCATE', undefined],
    ['lookup_bucket_counters', 'INSERT', undefined],
    ['lookup_bucket_counters', 'DELETE', undefined],
    ['lookup_bucket_counters', 'UPDATE', 'virtual_bucket'],
    ['lookup_identifiers', 'INSERT', undefined],
    ['lookup_identifier_claims', 'UPDATE', 'claim_status'],
    // SELECT only on the two tables the alias statements read.
    ['lookup_identifiers', 'SELECT', undefined],
    ['lookup_identifier_claims', 'SELECT', undefined],
    ['lookup_discovery_otp_challenges', 'SELECT', 'id'],
    ['lookup_coordination_state', 'SELECT', undefined],
    ['migration_metadata', 'SELECT', undefined],
    ['unlisted_table', 'SELECT', undefined],
    ['unlisted_table', 'INSERT', undefined],
    ['role', 'member', undefined],
    ['role', 'attribute', undefined],
    ['owner', 'schema', undefined],
    ['owner', 'database', undefined],
    ['schema', 'public', 'CREATE'],
  ] as const)('refuses a role that also holds %s %s %s', async (table, privilege, column) => {
    const held = LOOKUP_GRANTS();
    held.add(
      table === 'schema'
        ? `schema|${privilege}|${column}`
        : table === 'role' || table === 'owner'
          ? `${table}|${privilege}`
          : key(table, privilege, column)
    );
    await expect(assertAwsFreshLookupWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY
    );
  });

  it('refuses any engine but PostgreSQL without asking it', async () => {
    const { adapter, queryOne } = catalogue(LOOKUP_GRANTS(), 'sqlite');
    await expect(assertAwsFreshLookupWriterGrantsReady(adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED
    );
    expect(queryOne).not.toHaveBeenCalled();
  });
});

const writerGrants = (
  manifest: Parameters<typeof adminDirectoryWriterPrivileges>[0],
  level: Parameters<typeof adminDirectoryWriterPrivileges>[1]
) =>
  new Set(
    adminDirectoryWriterPrivileges(manifest, level).map((item) =>
      key(item.table, item.privilege, item.column)
    )
  );

describe('the Core writer grant check at the users level', () => {
  it('accepts exactly the users grants, and refuses them at clients and a clients role at users', async () => {
    const users = writerGrants(CORE_RUNTIME_PERMISSION_MANIFEST, 'users');
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(users).adapter, 'users')
    ).resolves.toBeUndefined();
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(users).adapter, 'clients')
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
    await expect(
      assertAwsFreshCoreWriterGrantsReady(
        catalogue(writerGrants(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients')).adapter,
        'users'
      )
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  });

  it.each([
    ['identity_accounts', 'INSERT', undefined],
    ['identity_accounts', 'UPDATE', 'directory_publication_state'],
    ['identity_accounts', 'UPDATE', 'registration_pending_expires_at'],
    ['core_event_outbox', 'UPDATE', 'dead_lettered_at'],
    ['dynamic_group_evaluations', 'DELETE', undefined],
    // The admin user update (S6 PR 3): the group-input boundary and the schema-managed copies.
    ['dynamic_group_evaluations', 'UPDATE', 'input_revision'],
    ['identity_accounts', 'UPDATE', 'version'],
    // Account Self-Service consent withdrawals (S7): audit event INSERT/retention and guard fencing.
    ['core_audit_events', 'INSERT', undefined],
    ['core_audit_events', 'UPDATE', 'retention_until'],
    ['core_coordination_state', 'UPDATE', 'fencing_token'],
    // External sign-in
    ['external_idp_auth_states', 'INSERT', undefined],
    ['role_assignments', 'INSERT', 'role_id'],
    // A role an administrator gives a user
    ['role_assignments', 'INSERT', 'assigned_by'],
    ['role_assignments', 'INSERT', 'expires_at'],
    // End-user roles and groups
    ['roles', 'INSERT', undefined],
    ['roles', 'UPDATE', 'grant_tier'],
    ['groups', 'DELETE', undefined],
    ['groups', 'UPDATE', 'parent_group_id'],
    ['group_role_assignments', 'INSERT', undefined],
    ['group_role_assignments', 'UPDATE', 'expires_at'],
    ['resource_permissions', 'DELETE', undefined],
    ['dynamic_group_evaluations', 'UPDATE', 'invalidation_pending'],
    // Role assignment rules
    ['role_assignment_rules', 'INSERT', undefined],
    ['role_assignment_rules', 'DELETE', undefined],
    ['role_assignment_rules', 'UPDATE', 'conditions_json'],
    // Ending a user's sign-ins
    ['sessions', 'DELETE', undefined],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = writerGrants(CORE_RUNTIME_PERMISSION_MANIFEST, 'users');
    held.delete(key(table, privilege, column));
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, 'users')
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  });

  it.each([
    ['identity_accounts', 'UPDATE', 'password_hash'],
    ['identity_accounts', 'DELETE', undefined],
    ['sessions', 'INSERT', undefined],
    ['sessions', 'UPDATE', 'expires_at'],
    ['core_audit_events', 'DELETE', undefined],
    ['identity_subjects', 'TRUNCATE', undefined],
    ['role_assignments', 'INSERT', 'granted_by'],
    ['role_assignments', 'UPDATE', 'expires_at'],
    ['roles', 'UPDATE', 'name'],
    ['groups', 'UPDATE', 'group_key'],
    ['group_role_assignments', 'UPDATE', 'role_id'],
    ['resource_permissions', 'INSERT', undefined],
    ['role_assignment_rules', 'UPDATE', 'rule_kind'],
  ] as const)('refuses a role that also holds %s %s %s', async (table, privilege, column) => {
    const held = writerGrants(CORE_RUNTIME_PERMISSION_MANIFEST, 'users');
    held.add(key(table, privilege, column));
    await expect(
      assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, 'users')
    ).rejects.toThrow(AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY);
  });
});

describe('the Lookup writer grant check at the users level', () => {
  const USERS = () => writerGrants(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'users');

  it('accepts the users grants, reading the identifier rows and claims too', async () => {
    const { adapter, queryOne } = catalogue(USERS());
    await expect(assertAwsFreshLookupWriterGrantsReady(adapter, 'users')).resolves.toBeUndefined();
    expect(queryOne.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(['public.lookup_identifiers', 'public.lookup_identifier_claims'])
    );
    // At clients the same role reads too much.
    await expect(
      assertAwsFreshLookupWriterGrantsReady(catalogue(USERS()).adapter, 'clients')
    ).rejects.toThrow(AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY);
  });

  it('refuses a clients role that also reads the identifier rows', async () => {
    const held = writerGrants(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients');
    held.add(key('lookup_identifiers', 'SELECT'));
    await expect(
      assertAwsFreshLookupWriterGrantsReady(catalogue(held).adapter, 'clients')
    ).rejects.toThrow(AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY);
  });

  it.each([
    ['lookup_tenant_aliases', 'SELECT', undefined],
    ['lookup_identifiers', 'SELECT', undefined],
    ['lookup_identifier_claims', 'INSERT', undefined],
    ['lookup_identifiers', 'UPDATE', 'runtime_route_status'],
    ['lookup_bucket_counters', 'UPDATE', 'estimated_active_identifier_count'],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = USERS();
    held.delete(key(table, privilege, column));
    await expect(
      assertAwsFreshLookupWriterGrantsReady(catalogue(held).adapter, 'users')
    ).rejects.toThrow(AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY);
  });

  it.each([
    ['lookup_coordination_state', 'SELECT', undefined],
    ['lookup_discovery_otp_challenges', 'SELECT', undefined],
    ['lookup_identifiers', 'DELETE', undefined],
    ['lookup_identifiers', 'UPDATE', 'identifier_sha256_digest'],
    ['migration_metadata', 'SELECT', undefined],
  ] as const)('refuses a role that also holds %s %s %s', async (table, privilege, column) => {
    const held = USERS();
    held.add(key(table, privilege, column));
    await expect(
      assertAwsFreshLookupWriterGrantsReady(catalogue(held).adapter, 'users')
    ).rejects.toThrow(AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY);
  });
});

describe('the PII writer grant check', () => {
  const PII = () => writerGrants(PII_RUNTIME_PERMISSION_MANIFEST, 'users');

  it('accepts exactly the users grants', async () => {
    await expect(
      assertAwsFreshPiiWriterGrantsReady(catalogue(PII()).adapter)
    ).resolves.toBeUndefined();
  });

  it.each([
    ['account_pii_records', 'INSERT', undefined],
    ['account_pii_records', 'UPDATE', 'webhook_snapshot_json'],
    ['pii_erasure_tombstones', 'DELETE', undefined],
    ['pii_coordination_state', 'UPDATE', 'epoch_or_version'],
    ['account_pii_records', 'SELECT', undefined],
    // The admin user update's `account.updated` row (S6 PR 3).
    ['pii_event_outbox', 'INSERT', undefined],
  ] as const)('refuses a role without %s %s %s', async (table, privilege, column) => {
    const held = PII();
    held.delete(key(table, privilege, column));
    await expect(assertAwsFreshPiiWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY
    );
  });

  it.each([
    ['account_pii_records', 'DELETE', undefined],
    ['account_pii_records', 'UPDATE', 'tenant_id'],
    ['pii_event_outbox', 'DELETE', undefined],
    ['pii_erasure_tombstones', 'TRUNCATE', undefined],
    ['unlisted_table', 'INSERT', undefined],
    ['role', 'member', undefined],
    ['schema', 'public', 'CREATE'],
  ] as const)('refuses a role that also holds %s %s %s', async (table, privilege, column) => {
    const held = PII();
    held.add(
      table === 'schema'
        ? `schema|${privilege}|${column}`
        : table === 'role'
          ? `${table}|${privilege}`
          : key(table, privilege, column)
    );
    await expect(assertAwsFreshPiiWriterGrantsReady(catalogue(held).adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY
    );
  });

  it('refuses any engine but PostgreSQL without asking it', async () => {
    const { adapter, queryOne } = catalogue(PII(), 'sqlite');
    await expect(assertAwsFreshPiiWriterGrantsReady(adapter)).rejects.toThrow(
      AWS_FRESH_ADMIN_GRANTS_ENGINE_UNSUPPORTED
    );
    expect(queryOne).not.toHaveBeenCalled();
  });
});

describe('the SELECT rule of the writer families that read every manifest table', () => {
  it.each([
    ['Core', 'directory'],
    ['Core', 'clients'],
    ['Core', 'users'],
    ['Core', 'tenants'],
    ['PII', 'users'],
    ['PII', 'tenants'],
  ] as const)(
    'refuses a %s writer at %s that may also read migration_metadata, table-level or by column',
    async (family, level) => {
      const manifest =
        family === 'Core' ? CORE_RUNTIME_PERMISSION_MANIFEST : PII_RUNTIME_PERMISSION_MANIFEST;
      const check = (held: Set<string>) =>
        family === 'Core'
          ? assertAwsFreshCoreWriterGrantsReady(catalogue(held).adapter, level)
          : assertAwsFreshPiiWriterGrantsReady(catalogue(held).adapter);
      const notReady =
        family === 'Core'
          ? AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY
          : AWS_FRESH_ADMIN_PII_WRITER_GRANTS_NOT_READY;
      await expect(check(writerGrants(manifest, level))).resolves.toBeUndefined();
      for (const extra of [
        key('migration_metadata', 'SELECT'),
        key('migration_metadata', 'SELECT', 'version'),
        key('unlisted_table', 'SELECT'),
      ]) {
        const held = writerGrants(manifest, level);
        held.add(extra);
        await expect(check(held), extra).rejects.toThrow(notReady);
      }
    }
  );
});
