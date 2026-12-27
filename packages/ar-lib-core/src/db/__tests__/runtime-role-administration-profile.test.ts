import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresRuntimeGrantStatements,
  runtimeRolePrivileges,
  type RuntimeDatabaseProfile,
} from '../runtime-role-permissions';

const ROLE = 'p_admin_runtime';
const build = (profile: RuntimeDatabaseProfile) =>
  buildPostgresRuntimeGrantStatements(ADMIN_RUNTIME_PERMISSION_MANIFEST, ROLE, profile);
const AUDIT_TABLES = /"(?:log_iceberg_records|admin_audit_log)"/u;
const key = (item: { table: string; privilege: string; column?: string }) =>
  `${item.table}|${item.privilege}|${item.column ?? ''}`;

describe('the Admin administration grant profile', () => {
  it('is the settings profile followed by its own writes', () => {
    const settings = build('settings');
    const administration = build('administration');
    expect(administration.slice(0, settings.length)).toEqual(settings);
    expect(administration.length).toBeGreaterThan(settings.length);
  });

  it('adds exactly the writes of managing the administrators', () => {
    expect(build('administration').slice(build('settings').length)).toEqual([
      `GRANT UPDATE ("email", "name", "status", "mfa_enabled", "is_active", "failed_login_count", "locked_until", "second_factor_reenroll_until", "updated_at") ON TABLE "admin_users" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_credentials" TO "${ROLE}"`,
      `GRANT UPDATE ("device_name", "backup_state", "status", "revoked_at", "updated_at") ON TABLE "admin_credentials" TO "${ROLE}"`,
      `GRANT UPDATE ("passkey_verified_at", "passkey_credential_id", "second_factor_id", "second_factor_verified_at") ON TABLE "admin_sessions" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_roles" TO "${ROLE}"`,
      `GRANT UPDATE ("display_name", "description", "permissions_json", "hierarchy_level", "inherits_from", "updated_at") ON TABLE "admin_roles" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_role_assignments" TO "${ROLE}"`,
      `GRANT UPDATE ("scope_type", "scope_id", "expires_at") ON TABLE "admin_role_assignments" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_groups" TO "${ROLE}"`,
      `GRANT UPDATE ("display_name", "description", "revision", "updated_at") ON TABLE "admin_groups" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_group_members" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_group_role_grants" TO "${ROLE}"`,
      `GRANT UPDATE ("expires_at", "updated_at") ON TABLE "admin_group_role_grants" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_ip_allowlist" TO "${ROLE}"`,
      `GRANT UPDATE ("ip_range", "ip_version", "description", "enabled", "updated_at") ON TABLE "admin_ip_allowlist" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_notices" TO "${ROLE}"`,
      `GRANT UPDATE ("resolved_at", "resolved_by") ON TABLE "admin_notices" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "approval_requests" TO "${ROLE}"`,
      `GRANT UPDATE ("approvals_json", "status", "decided_at", "updated_at") ON TABLE "approval_requests" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_notice_deliveries" TO "${ROLE}"`,
      `GRANT UPDATE ("status", "updated_at", "last_error", "next_attempt_at") ON TABLE "internal_notification_events" TO "${ROLE}"`,
      `GRANT UPDATE ("status", "updated_at") ON TABLE "admin_coordination_state" TO "${ROLE}"`,
      `GRANT INSERT, DELETE ON TABLE "admin_onboarding_progress" TO "${ROLE}"`,
    ]);
  });

  it('grants nothing more on the audit tables than settings does', () => {
    const onAudit = (statements: string[]) => statements.filter((sql) => AUDIT_TABLES.test(sql));
    expect(onAudit(build('administration'))).toEqual(onAudit(build('settings')));
    for (const sql of onAudit(build('administration')))
      expect(sql).not.toMatch(/\bDELETE\b|TRUNCATE|ALL PRIVILEGES|GRANT UPDATE ON/u);
  });

  it('never creates or removes an admin account, nor touches setup tokens, invitations or machines', () => {
    const added = build('administration').slice(build('settings').length).join('\n');
    expect(added).not.toMatch(/TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER/u);
    expect(added).not.toMatch(
      /GRANT [A-Z, ]*\b(?:INSERT|DELETE)\b[A-Z, ]* ON TABLE "admin_users"/u
    );
    expect(added).not.toMatch(/GRANT UPDATE ON TABLE/u);
    for (const table of [
      'admin_setup_tokens',
      'admin_invitations',
      'settings_documents',
      'migration_metadata',
    ])
      expect(added).not.toContain(`"${table}"`);
    expect(added).not.toMatch(/"(?:admin_machine|agent_)[a-z_]*"/u);
  });

  it('keeps read_only, setup and settings as they were', () => {
    const managing = /"(?:admin_roles|admin_role_assignments|admin_groups|admin_ip_allowlist)"/u;
    for (const profile of ['read_only', 'setup', 'settings'] as const)
      expect(
        build(profile)
          .filter((sql) => !sql.startsWith('GRANT SELECT'))
          .join('\n')
      ).not.toMatch(managing);
  });

  it.each(
    Object.entries(POSTGRES_RUNTIME_PERMISSION_MANIFESTS).filter(([family]) => family !== 'admin')
  )('is refused for the %s family', (_family, manifest) => {
    expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'administration')).toThrow(
      'runtime_role_permission_invalid_profile:administration'
    );
  });

  it('is refused for a manifest without the settings list it builds on', () => {
    const { settingsWriteExceptions: _omitted, ...withoutSettings } =
      ADMIN_RUNTIME_PERMISSION_MANIFEST;
    expect(() =>
      buildPostgresRuntimeGrantStatements(withoutSettings, ROLE, 'administration')
    ).toThrow('runtime_role_permission_invalid_profile:administration');
    // The settings profile itself does not need the administration list.
    const { administrationWriteExceptions: _also, ...withoutAdministration } =
      ADMIN_RUNTIME_PERMISSION_MANIFEST;
    expect(buildPostgresRuntimeGrantStatements(withoutAdministration, ROLE, 'settings')).toEqual(
      build('settings')
    );
    expect(() =>
      buildPostgresRuntimeGrantStatements(withoutAdministration, ROLE, 'administration')
    ).toThrow('runtime_role_permission_invalid_profile:administration');
  });

  it('lists as privileges the settings privileges plus exactly what its own statements give', () => {
    const settings = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'settings');
    const privileges = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'administration');
    expect(privileges.slice(0, settings.length)).toEqual(settings);
    const added = privileges.slice(settings.length);
    // Regrouped as the statements group them, the added privileges are exactly the statements.
    const statements: string[] = [];
    for (const table of [...new Set(added.map((item) => item.table))]) {
      const own = added.filter((item) => item.table === table);
      const whole = own.filter((item) => item.column === undefined).map((item) => item.privilege);
      const columns = own.filter((item) => item.column !== undefined).map((item) => item.column);
      if (whole.length > 0)
        statements.push(`GRANT ${whole.join(', ')} ON TABLE "${table}" TO "${ROLE}"`);
      if (columns.length > 0)
        statements.push(
          `GRANT UPDATE (${columns.map((column) => `"${String(column)}"`).join(', ')}) ON TABLE "${table}" TO "${ROLE}"`
        );
    }
    expect(statements).toEqual(build('administration').slice(build('settings').length));
    // Nothing granted twice, and no DELETE or UPDATE on the audit tables beyond settings'.
    expect(new Set(privileges.map(key)).size).toBe(privileges.length);
    const onAudit = (list: typeof privileges) =>
      list
        .filter((item) => /^(?:log_iceberg_records|admin_audit_log)$/u.test(item.table))
        .filter((item) => item.privilege === 'DELETE' || item.privilege === 'UPDATE')
        .map(key);
    expect(onAudit(privileges)).toEqual(onAudit(settings));
  });
});
