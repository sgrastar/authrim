// The tenant runtime's login roles that write: the Core end-user role (the consumption of a passkey
// enrolment link) and the two publication roles (the passkey's Lookup route), read from the
// manifests as their grants and their readiness checks both read them.
import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  buildPostgresSelectOnlyGrantStatements,
  buildPostgresTenantRuntimeRoleGrantStatements,
  tenantRuntimeRoleGrant,
  tenantRuntimeRolePrivileges,
  type RuntimeRolePermissionManifest,
} from '../runtime-role-permissions';

const END_USER = 'p_core_end_user';
const CORE_PUBLICATION = 'p_core_end_user_route';
const LOOKUP_PUBLICATION = 'p_lookup_end_user_route';
const FORBIDDEN = /TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER|DELETE|migration_metadata/u;

describe('the Core end-user role', () => {
  const statements = buildPostgresTenantRuntimeRoleGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    END_USER,
    'end_user'
  );
  const reader = buildPostgresSelectOnlyGrantStatements(
    { ...CORE_RUNTIME_PERMISSION_MANIFEST, views: [] },
    END_USER
  );

  it('reads every Core table and writes exactly the enrolment link consumption', () => {
    expect(statements.slice(0, reader.length)).toEqual(reader);
    expect(statements.slice(reader.length)).toEqual([
      `GRANT UPDATE ("updated_at") ON TABLE "identity_accounts" TO "${END_USER}"`,
      `GRANT UPDATE ("status", "epoch_or_version", "correlation_id", "updated_at") ON TABLE "core_coordination_state" TO "${END_USER}"`,
      `GRANT INSERT ON TABLE "passkeys" TO "${END_USER}"`,
      `GRANT INSERT ON TABLE "core_event_outbox" TO "${END_USER}"`,
      `GRANT INSERT ON TABLE "core_audit_events" TO "${END_USER}"`,
    ]);
    expect(statements.slice(reader.length).join('\n')).not.toMatch(FORBIDDEN);
    // Never a link row of its own, nor a value or expiry of one.
    expect(statements.join('\n')).not.toMatch(/INSERT[^\n]*"core_coordination_state"/u);
    expect(statements.join('\n')).not.toMatch(/"value_json"|"expires_at"|"created_at"/u);
  });

  it('lists the same privileges the statements grant', () => {
    const privileges = tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user');
    expect(
      privileges.filter((item) => item.privilege === 'SELECT').map((item) => item.table)
    ).toEqual(CORE_RUNTIME_PERMISSION_MANIFEST.tables);
    expect(privileges.filter((item) => item.privilege !== 'SELECT')).toEqual([
      { table: 'identity_accounts', privilege: 'UPDATE', column: 'updated_at' },
      { table: 'core_coordination_state', privilege: 'UPDATE', column: 'status' },
      { table: 'core_coordination_state', privilege: 'UPDATE', column: 'epoch_or_version' },
      { table: 'core_coordination_state', privilege: 'UPDATE', column: 'correlation_id' },
      { table: 'core_coordination_state', privilege: 'UPDATE', column: 'updated_at' },
      { table: 'passkeys', privilege: 'INSERT' },
      { table: 'core_event_outbox', privilege: 'INSERT' },
      { table: 'core_audit_events', privilege: 'INSERT' },
    ]);
  });

  it('is SELECT only on a family that lists no end-user writes', () => {
    expect(
      buildPostgresTenantRuntimeRoleGrantStatements(
        PII_RUNTIME_PERMISSION_MANIFEST,
        END_USER,
        'end_user'
      )
    ).toEqual(buildPostgresSelectOnlyGrantStatements(PII_RUNTIME_PERMISSION_MANIFEST, END_USER));
  });
});

describe('the publication roles', () => {
  it('Core: reads the route row, the account and the passkey; moves the route row on only', () => {
    expect(
      buildPostgresTenantRuntimeRoleGrantStatements(
        CORE_RUNTIME_PERMISSION_MANIFEST,
        CORE_PUBLICATION,
        'end_user_publication'
      )
    ).toEqual([
      `GRANT USAGE ON SCHEMA public TO "${CORE_PUBLICATION}"`,
      `REVOKE CREATE ON SCHEMA public FROM "${CORE_PUBLICATION}"`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${CORE_PUBLICATION}"`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${CORE_PUBLICATION}"`,
      `GRANT SELECT ON TABLE "core_event_outbox", "identity_accounts", "passkeys" TO "${CORE_PUBLICATION}"`,
      `GRANT UPDATE ("status", "next_attempt_at", "completed_at", "lease_owner", "lease_expires_at", "last_error_code", "updated_at") ON TABLE "core_event_outbox" TO "${CORE_PUBLICATION}"`,
    ]);
  });

  it('Lookup: exactly the reservation and directory publication writes, no DELETE', () => {
    const statements = buildPostgresTenantRuntimeRoleGrantStatements(
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_PUBLICATION,
      'end_user_publication'
    );
    expect(statements).toEqual([
      `GRANT USAGE ON SCHEMA public TO "${LOOKUP_PUBLICATION}"`,
      `REVOKE CREATE ON SCHEMA public FROM "${LOOKUP_PUBLICATION}"`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${LOOKUP_PUBLICATION}"`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${LOOKUP_PUBLICATION}"`,
      `GRANT SELECT ON TABLE "lookup_bucket_counters", "lookup_identifier_claims", "lookup_identifiers" TO "${LOOKUP_PUBLICATION}"`,
      `GRANT INSERT ON TABLE "lookup_identifier_claims" TO "${LOOKUP_PUBLICATION}"`,
      `GRANT UPDATE ("account_id", "claim_state", "operation_id", "lease_expires_at", "committed_at", "released_at", "created_at", "updated_at") ON TABLE "lookup_identifier_claims" TO "${LOOKUP_PUBLICATION}"`,
      `GRANT INSERT ON TABLE "lookup_identifiers" TO "${LOOKUP_PUBLICATION}"`,
      `GRANT UPDATE ("route_schema_version", "account_route_generation", "required_binding_route_generation", "residency_policy_id", "route_projection_json", "tenant_lifecycle_state", "runtime_route_status", "lifecycle_state", "disabled_at", "updated_at") ON TABLE "lookup_identifiers" TO "${LOOKUP_PUBLICATION}"`,
      `GRANT UPDATE ("estimated_active_identifier_count", "reconciliation_cursor", "reconciliation_error_code", "updated_at", "successful_route_publication_count", "publication_counter_updated_at") ON TABLE "lookup_bucket_counters" TO "${LOOKUP_PUBLICATION}"`,
    ]);
    expect(statements.join('\n')).not.toMatch(FORBIDDEN);
    expect(statements.join('\n')).not.toMatch(
      /lookup_tenant_aliases|lookup_coordination_state|lookup_discovery_otp|"retired_at"/u
    );
  });

  it('exists only where a family lists its reads', () => {
    for (const manifest of [ADMIN_RUNTIME_PERMISSION_MANIFEST, PII_RUNTIME_PERMISSION_MANIFEST])
      expect(() =>
        tenantRuntimeRoleGrant(manifest as RuntimeRolePermissionManifest, 'end_user_publication')
      ).toThrow('runtime_role_permission_invalid_profile:end_user_publication');
  });
});

describe('a tenant runtime role list', () => {
  const base = { ...CORE_RUNTIME_PERMISSION_MANIFEST } as RuntimeRolePermissionManifest;

  it('refuses a table outside the family, a migration table, and a write on an unread table', () => {
    for (const manifest of [
      { ...base, endUserPublicationReadTables: ['admin_users'] },
      { ...base, endUserPublicationReadTables: ['migration_metadata'] },
      { ...base, endUserPublicationReadTables: [] },
      {
        ...base,
        endUserPublicationReadTables: ['passkeys'],
        endUserPublicationWriteExceptions: [{ table: 'sessions', tablePrivileges: ['INSERT'] }],
      },
      {
        ...base,
        endUserPublicationReadTables: ['passkeys'],
        endUserPublicationWriteExceptions: [{ table: 'passkeys' }],
      },
    ] as RuntimeRolePermissionManifest[])
      expect(() => tenantRuntimeRoleGrant(manifest, 'end_user_publication')).toThrow(
        'runtime_role_permission_invalid_profile:end_user_publication'
      );
    expect(() =>
      tenantRuntimeRoleGrant({ ...base, migrationTables: ['passkeys'] }, 'end_user')
    ).toThrow('runtime_role_permission_invalid_profile:end_user');
  });

  it('names only tables of its own family, never migration_metadata', () => {
    for (const manifest of [
      CORE_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    ] as RuntimeRolePermissionManifest[])
      for (const item of [
        ...(manifest.endUserWriteExceptions ?? []),
        ...(manifest.endUserPublicationWriteExceptions ?? []),
      ]) {
        expect(manifest.tables).toContain(item.table);
        expect(manifest.migrationTables ?? []).not.toContain(item.table);
      }
  });
});
