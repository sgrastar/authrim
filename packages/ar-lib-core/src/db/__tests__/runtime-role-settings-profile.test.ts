import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresRuntimeGrantStatements,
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
});
