import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresRuntimeGrantStatements,
} from '../runtime-role-permissions';

const ROLE = 'p_admin_runtime';
const readOnly = () =>
  buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, 'read_only');
const setup = () =>
  buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, 'setup');

describe('the Admin setup grant profile', () => {
  it('is read_only plus exactly the setup-token enrolment writes', () => {
    expect(setup()).toEqual([
      ...readOnly(),
      `GRANT UPDATE ("status", "used_at", "used_ip") ON TABLE "admin_setup_tokens" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_credentials" TO "${ROLE}"`,
      `GRANT UPDATE ("passkey_setup_completed", "updated_at") ON TABLE "admin_users" TO "${ROLE}"`,
    ]);
  });

  it('grants no INSERT on admin users or role assignments and no DELETE beyond read_only', () => {
    const added = setup().slice(readOnly().length);
    for (const sql of added) expect(sql).not.toMatch(/\bDELETE\b|TRUNCATE|ALL PRIVILEGES/u);
    const all = setup().join('\n');
    expect(all).not.toMatch(/GRANT [^\n]*INSERT[^\n]*"admin_users"/u);
    expect(all).not.toMatch(/GRANT [^\n]*INSERT[^\n]*"admin_role_assignments"/u);
    expect(all).not.toMatch(/GRANT [^\n]*UPDATE[^\n]*"admin_role_assignments"/u);
    // The only whole-table DELETE stays the read_only session exception.
    expect(setup().filter((sql) => /\bDELETE\b/u.test(sql))).toEqual(
      readOnly().filter((sql) => /\bDELETE\b/u.test(sql))
    );
  });

  it('does not widen read_only', () => {
    expect(readOnly().join('\n')).not.toMatch(/admin_setup_tokens"? TO|"admin_users" TO/u);
    expect(readOnly()).not.toContain(`GRANT INSERT ON TABLE "admin_credentials" TO "${ROLE}"`);
  });

  it('revokes everything before granting, so setup -> read_only converges', () => {
    const statements = readOnly();
    const revoke = statements.indexOf(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${ROLE}"`);
    expect(revoke).toBe(1);
    expect(statements.slice(0, revoke).every((sql) => !sql.includes('ON TABLE'))).toBe(true);
    expect(setup().indexOf(statements[revoke])).toBe(1);
  });

  it.each(
    Object.entries(POSTGRES_RUNTIME_PERMISSION_MANIFESTS).filter(([family]) => family !== 'admin')
  )('is refused for the %s family', (_family, manifest) => {
    expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'setup')).toThrow(
      'runtime_role_permission_invalid_profile:setup'
    );
  });

  it('still refuses an unknown profile', () => {
    expect(() =>
      buildPostgresRuntimeGrantStatements(
        ADMIN_RUNTIME_PERMISSION_MANIFEST,
        ROLE,
        'owner' as unknown as 'setup'
      )
    ).toThrow('runtime_role_permission_invalid_profile:owner');
  });
});
