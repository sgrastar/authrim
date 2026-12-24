import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  buildPostgresAdminDirectoryWriterGrantStatements,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
} from '../runtime-role-permissions';

// Columns ClientRepository.update can set but PUT /api/admin/clients/:id never passes: its
// `updateInput` (ar-management admin-clients.ts, executeAdminClientUpdate) is built from the
// adminClientAdvancedSchema fields and the explicitly listed body fields, and none of these.
// They are deliberately not granted to the Admin API's Core writer.
const NEVER_PASSED_BY_ADMIN_CLIENT_UPDATE: readonly string[] = [
  'authorization_encrypted_response_alg',
  'authorization_encrypted_response_enc',
  'authorization_signed_response_alg',
  'software_id',
  'software_version',
];

const ROLE = 'p_admin_runtime';
const WRITER = 'p_core_admin_writer';

describe('the Admin directory grant profile', () => {
  it('is the administration profile followed by its own Admin-side writes', () => {
    const administration = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ROLE,
      'administration'
    );
    const directory = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ROLE,
      'directory'
    );
    expect(directory.slice(0, administration.length)).toEqual(administration);
    expect(directory.slice(administration.length)).toEqual([
      `GRANT INSERT ON TABLE "admin_config_history" TO "${ROLE}"`,
      `GRANT UPDATE ("status", "source_version", "updated_at", "committed_at", "receipt_acknowledged_at") ON TABLE "admin_config_history" TO "${ROLE}"`,
      // The fence a flow, screen or client write moves with its audit intent.
      `GRANT INSERT ON TABLE "admin_coordination_state" TO "${ROLE}"`,
      `GRANT UPDATE ("epoch_or_version", "value_json") ON TABLE "admin_coordination_state" TO "${ROLE}"`,
    ]);
  });

  it('is refused by a family without its lists', () => {
    for (const manifest of [CORE_RUNTIME_PERMISSION_MANIFEST, PII_RUNTIME_PERMISSION_MANIFEST])
      expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'directory')).toThrow(
        'runtime_role_permission_invalid_profile:directory'
      );
  });
});

describe('the Admin API Core writer role', () => {
  const enabled = buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    WRITER,
    true
  );
  const reader = buildPostgresSelectOnlyGrantStatements(CORE_RUNTIME_PERMISSION_MANIFEST, WRITER);

  it('reads what the Core reader reads, and writes exactly the three handlers’ tables', () => {
    expect(enabled.slice(0, reader.length)).toEqual(reader);
    expect(enabled.slice(reader.length)).toEqual([
      `GRANT UPDATE ("name", "tenant_code", "description", "updated_at") ON TABLE "tenants" TO "${WRITER}"`,
      expect.stringMatching(
        /^GRANT UPDATE \("allow_claims_without_scope", .*"updated_at"\) ON TABLE "oauth_clients" TO "p_core_admin_writer"$/u
      ),
      `GRANT INSERT, DELETE ON TABLE "web_origin_registry" TO "${WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "idempotency_records" TO "${WRITER}"`,
      `GRANT UPDATE ("status", "response_status", "response_body", "updated_at", "expires_at") ON TABLE "idempotency_records" TO "${WRITER}"`,
    ]);
    const writes = enabled.slice(reader.length).join('\n');
    expect(writes).not.toMatch(/TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER|migration_metadata/u);
    expect(writes).not.toMatch(
      /GRANT [A-Z, ]*\bINSERT\b[A-Z, ]* ON TABLE "(?:tenants|oauth_clients)"/u
    );
  });

  it('holds no table right at all unless enabled', () => {
    const disabled = buildPostgresAdminDirectoryWriterGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      WRITER,
      false
    );
    expect(disabled).toEqual(reader.filter((sql) => !sql.startsWith('GRANT SELECT ')));
    expect(disabled.join('\n')).toContain(
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${WRITER}"`
    );
    expect(disabled.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
  });

  it('is refused by a family without the list', () => {
    expect(() =>
      buildPostgresAdminDirectoryWriterGrantStatements(
        ADMIN_RUNTIME_PERMISSION_MANIFEST,
        WRITER,
        true
      )
    ).toThrow('runtime_role_permission_invalid_profile:directory');
  });

  it('lists for its readiness check exactly the privileges its grants give', () => {
    const privileges = adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST);
    const writes = privileges.filter((item) => item.privilege !== 'SELECT');
    expect(writes).toEqual([
      { table: 'tenants', privilege: 'UPDATE', column: 'name' },
      { table: 'tenants', privilege: 'UPDATE', column: 'tenant_code' },
      { table: 'tenants', privilege: 'UPDATE', column: 'description' },
      { table: 'tenants', privilege: 'UPDATE', column: 'updated_at' },
      ...(
        CORE_RUNTIME_PERMISSION_MANIFEST.adminDirectoryWriterExceptions[1] as {
          updatableColumns: readonly string[];
        }
      ).updatableColumns.map((column) => ({
        table: 'oauth_clients',
        privilege: 'UPDATE',
        column,
      })),
      { table: 'web_origin_registry', privilege: 'INSERT' },
      { table: 'web_origin_registry', privilege: 'DELETE' },
      { table: 'idempotency_records', privilege: 'INSERT' },
      { table: 'idempotency_records', privilege: 'DELETE' },
      { table: 'idempotency_records', privilege: 'UPDATE', column: 'status' },
      { table: 'idempotency_records', privilege: 'UPDATE', column: 'response_status' },
      { table: 'idempotency_records', privilege: 'UPDATE', column: 'response_body' },
      { table: 'idempotency_records', privilege: 'UPDATE', column: 'updated_at' },
      { table: 'idempotency_records', privilege: 'UPDATE', column: 'expires_at' },
    ]);
    expect(
      privileges.filter((item) => item.privilege === 'SELECT').map((item) => item.table)
    ).toEqual([
      ...CORE_RUNTIME_PERMISSION_MANIFEST.tables,
      ...CORE_RUNTIME_PERMISSION_MANIFEST.views,
    ]);
  });

  it('lists every column ClientRepository.update can set for oauth_clients', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../repositories/core/client.ts', import.meta.url)),
      'utf8'
    );
    const start = source.indexOf('  async update(');
    const end = source.indexOf('  async delete(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const set = new Set<string>(['updated_at']);
    for (const match of source.slice(start, end).matchAll(/updates\.push\('([a-z_0-9]+) = \?'\)/gu))
      set.add(match[1]);
    expect(set.size).toBeGreaterThan(50);
    const granted = CORE_RUNTIME_PERMISSION_MANIFEST.adminDirectoryWriterExceptions.find(
      (item) => item.table === 'oauth_clients'
    ) as { updatableColumns: readonly string[] };
    const grantedColumns = new Set(granted.updatableColumns);
    // Every granted or excluded column is one the repository can set (no stale entries).
    for (const column of NEVER_PASSED_BY_ADMIN_CLIENT_UPDATE) expect(set).toContain(column);
    // (1) Every repository-settable column is granted, or deliberately not granted.
    for (const column of set)
      expect(
        grantedColumns.has(column) || NEVER_PASSED_BY_ADMIN_CLIENT_UPDATE.includes(column)
      ).toBe(true);
    // (2) A column the handler never passes is not granted.
    for (const column of NEVER_PASSED_BY_ADMIN_CLIENT_UPDATE)
      expect(grantedColumns.has(column)).toBe(false);
    // (3) Identity and creation columns are never writable.
    for (const never of ['tenant_id', 'client_id', 'created_at'])
      expect(grantedColumns.has(never)).toBe(false);
    // Nothing is granted that the repository cannot set (client_secret_hash is in the set).
    for (const column of grantedColumns) expect(set).toContain(column);
  });
});
