import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresRuntimeGrantStatements,
  runtimeRolePrivileges,
} from '../runtime-role-permissions';

const ROLE = 'p_admin_runtime';
const build = (profile: 'read_only' | 'setup' | 'settings') =>
  buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, profile);

describe('the Admin settings grant profile', () => {
  it('is read_only plus exactly the settings save and its co-committed audit record', () => {
    expect(build('settings')).toEqual([
      ...build('read_only'),
      `GRANT INSERT ON TABLE "settings_documents" TO "${ROLE}"`,
      `GRANT UPDATE ("document_json", "version_hash", "revision", "projection_state", "updated_at", "projected_at") ON TABLE "settings_documents" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "log_iceberg_records" TO "${ROLE}"`,
      `GRANT UPDATE ("state") ON TABLE "log_iceberg_records" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_audit_log" TO "${ROLE}"`,
      `GRANT UPDATE ("receipt_hmac") ON TABLE "admin_audit_log" TO "${ROLE}"`,
    ]);
  });

  it('adds no DELETE and nothing on administrators, roles, assignments or credentials', () => {
    const added = build('settings').slice(build('read_only').length);
    for (const sql of added) expect(sql).not.toMatch(/\bDELETE\b|TRUNCATE|ALL PRIVILEGES/u);
    for (const table of [
      'admin_users',
      'admin_roles',
      'admin_role_assignments',
      'admin_credentials',
      'admin_setup_tokens',
    ])
      expect(added.join('\n')).not.toContain(`"${table}"`);
    // Not the setup profile's enrolment writes either.
    expect(build('settings')).not.toContain(
      `GRANT INSERT ON TABLE "admin_credentials" TO "${ROLE}"`
    );
  });

  it('keeps read_only and setup as they were', () => {
    const writes =
      /GRANT (?:INSERT|UPDATE)[^\n]*"(?:settings_documents|log_iceberg_records|admin_audit_log)"/u;
    expect(build('read_only').join('\n')).not.toMatch(writes);
    expect(build('setup').join('\n')).not.toMatch(writes);
  });

  it.each(
    Object.entries(POSTGRES_RUNTIME_PERMISSION_MANIFESTS).filter(([family]) => family !== 'admin')
  )('is refused for the %s family', (_family, manifest) => {
    expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'settings')).toThrow(
      'runtime_role_permission_invalid_profile:settings'
    );
  });

  it('lists as privileges exactly what its grant statements give (the readiness check reads it)', () => {
    const privileges = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'settings');
    const selected = privileges.filter((item) => item.privilege === 'SELECT');
    expect(selected.map((item) => item.table)).toEqual([
      ...ADMIN_RUNTIME_PERMISSION_MANIFEST.tables,
      ...ADMIN_RUNTIME_PERMISSION_MANIFEST.views,
    ]);
    expect(selected.every((item) => item.column === undefined)).toBe(true);
    // Each write privilege, regrouped as the statements group them, is exactly the statements.
    const writes = privileges.filter((item) => item.privilege !== 'SELECT');
    const statements: string[] = [];
    for (const table of [...new Set(writes.map((item) => item.table))]) {
      const own = writes.filter((item) => item.table === table);
      const whole = own.filter((item) => item.column === undefined).map((item) => item.privilege);
      const columns = own.filter((item) => item.column !== undefined).map((item) => item.column);
      if (whole.length > 0)
        statements.push(`GRANT ${whole.join(', ')} ON TABLE "${table}" TO "${ROLE}"`);
      if (columns.length > 0)
        statements.push(
          `GRANT UPDATE (${columns.map((column) => `"${String(column)}"`).join(', ')}) ON TABLE "${table}" TO "${ROLE}"`
        );
    }
    expect(statements).toEqual(build('settings').slice(3));
    expect(
      writes.some((item) => item.privilege === 'DELETE' && item.table !== 'admin_sessions')
    ).toBe(false);
    expect(() => runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'nope' as never)).toThrow(
      'runtime_role_permission_invalid_profile:nope'
    );
  });
});
