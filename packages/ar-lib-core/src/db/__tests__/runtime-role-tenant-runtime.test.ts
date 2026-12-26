// The tenant runtime's login roles that write: the Core end-user role (consuming a passkey
// enrolment link and signing in), the PII end-user role (a Flow screen's answers) and the two
// publication roles (the passkey's Lookup route), read from the manifests as their grants and
// their readiness checks both read them.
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
  type RuntimeRolePrivilege,
  type StandbyWriteException,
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

  it('reads every Core table and writes exactly what enrolment and sign-in write', () => {
    expect(statements.slice(0, reader.length)).toEqual(reader);
    const writes = statements.slice(reader.length);
    expect(writes).toHaveLength(23);
    // The one DELETE: a reserved use of an invitation that expired or was given back.
    const redemptions = `GRANT INSERT, DELETE ON TABLE "tenant_invitation_redemptions" TO "${END_USER}"`;
    expect(writes).toContain(redemptions);
    expect(writes.filter((sql) => sql !== redemptions).join('\n')).not.toMatch(FORBIDDEN);
    // The coordination rows: inserted with the columns the consent statements name only, never
    // an expiry or a lease (a link row needs an expiry to be consumed), and never a value moved.
    expect(writes).toContain(
      `GRANT INSERT ("scope_id", "namespace", "state_key", "status", "epoch_or_version", "fencing_token", "correlation_id", "value_json", "created_at", "updated_at") ON TABLE "core_coordination_state" TO "${END_USER}"`
    );
    expect(writes.join('\n')).not.toMatch(/INSERT ON TABLE "core_coordination_state"/u);
    expect(writes.join('\n')).not.toMatch(/"lease_owner"|"lease_expires_at"/u);
    // An invitation: its count of uses only, never its token, role, group, limit or expiry.
    expect(writes.filter((sql) => sql.includes('"tenant_invitations"'))).toEqual([
      `GRANT UPDATE ("use_count", "updated_at") ON TABLE "tenant_invitations" TO "${END_USER}"`,
    ]);
    // The role and group an invitation gives: a new row, never a change of whose it is.
    expect(writes.filter((sql) => /"role_assignments"|"group_memberships"/u.test(sql))).toEqual([
      `GRANT INSERT ("id", "tenant_id", "subject_id", "role_id", "scope_type", "scope_target", "created_at", "updated_at") ON TABLE "role_assignments" TO "${END_USER}"`,
      `GRANT INSERT ("id", "tenant_id", "group_id", "subject_id", "assignment_source", "source_ref", "starts_at", "expires_at", "stale_after", "created_at", "updated_at") ON TABLE "group_memberships" TO "${END_USER}"`,
      `GRANT UPDATE ("lifecycle_state", "starts_at", "expires_at", "stale_after", "updated_at") ON TABLE "group_memberships" TO "${END_USER}"`,
    ]);
    expect(
      writes.filter((sql) => sql.includes('"core_coordination_state"')).join('\n')
    ).not.toMatch(/"expires_at"|UPDATE \([^)]*"value_json"/u);
    // An account: its last sign-in and pending sign-up settlement only, never its identity or lifecycle.
    expect(writes).toContain(
      `GRANT UPDATE ("updated_at", "metadata_json", "registration_pending_flow", "registration_pending_created_at", "registration_pending_expires_at") ON TABLE "identity_accounts" TO "${END_USER}"`
    );
    expect(writes).toContain(
      `GRANT UPDATE ("verification_state", "updated_at") ON TABLE "contact_points" TO "${END_USER}"`
    );
    // A passkey: its counter mirror only, never its credential id or key.
    expect(writes).toContain(
      `GRANT UPDATE ("counter", "last_used_at") ON TABLE "passkeys" TO "${END_USER}"`
    );
    expect(writes.join('\n')).not.toMatch(/"credential_id"|"public_key"/u);
  });

  it('lists the same privileges the statements grant', () => {
    const privileges = tenantRuntimeRolePrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'end_user');
    expect(
      privileges.filter((item) => item.privilege === 'SELECT').map((item) => item.table)
    ).toEqual(CORE_RUNTIME_PERMISSION_MANIFEST.tables);
    const writes: RuntimeRolePrivilege[] = privileges.filter((item) => item.privilege !== 'SELECT');
    const exceptions: readonly StandbyWriteException[] =
      CORE_RUNTIME_PERMISSION_MANIFEST.endUserWriteExceptions ?? [];
    for (const write of exceptions) {
      for (const privilege of write.tablePrivileges ?? [])
        expect(writes).toContainEqual({ table: write.table, privilege });
      for (const column of write.insertableColumns ?? [])
        expect(writes).toContainEqual({ table: write.table, privilege: 'INSERT', column });
      for (const column of write.updatableColumns ?? [])
        expect(writes).toContainEqual({ table: write.table, privilege: 'UPDATE', column });
    }
    expect(writes).toHaveLength(
      exceptions.reduce(
        (total, write) =>
          total +
          (write.tablePrivileges?.length ?? 0) +
          (write.insertableColumns?.length ?? 0) +
          (write.updatableColumns?.length ?? 0),
        0
      )
    );
  });

  it('PII: reads its five tables and writes a Flow screen and the PII anchor only', () => {
    const pii = 'p_pii_end_user';
    const statements = buildPostgresTenantRuntimeRoleGrantStatements(
      PII_RUNTIME_PERMISSION_MANIFEST,
      pii,
      'end_user'
    );
    expect(statements).toEqual([
      `GRANT USAGE ON SCHEMA public TO "${pii}"`,
      `REVOKE CREATE ON SCHEMA public FROM "${pii}"`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${pii}"`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${pii}"`,
      `GRANT SELECT ON TABLE "account_pii_records", "linked_identities", "pii_erasure_tombstones", "screen_responses", "subject_identifiers" TO "${pii}"`,
      `GRANT INSERT ("tenant_id", "account_id", "user_id", "subject_id", "lifecycle_state", "claims_json", "custom_attributes_json", "version", "created_at", "updated_at") ON TABLE "account_pii_records" TO "${pii}"`,
      `GRANT UPDATE ("version", "updated_at") ON TABLE "account_pii_records" TO "${pii}"`,
      `GRANT INSERT, DELETE ON TABLE "screen_responses" TO "${pii}"`,
      `GRANT UPDATE ("answers_json", "updated_at") ON TABLE "screen_responses" TO "${pii}"`,
    ]);
    expect(tenantRuntimeRolePrivileges(PII_RUNTIME_PERMISSION_MANIFEST, 'end_user')).toContainEqual(
      { table: 'account_pii_records', privilege: 'INSERT', column: 'claims_json' }
    );
  });

  it('refuses a column INSERT beside a whole-table INSERT', () => {
    expect(() =>
      tenantRuntimeRoleGrant(
        {
          ...CORE_RUNTIME_PERMISSION_MANIFEST,
          endUserWriteExceptions: [
            { table: 'passkeys', tablePrivileges: ['INSERT'], insertableColumns: ['counter'] },
          ],
        },
        'end_user'
      )
    ).toThrow('runtime_role_permission_invalid_profile:end_user');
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
      PII_RUNTIME_PERMISSION_MANIFEST,
    ] as RuntimeRolePermissionManifest[])
      for (const item of [
        ...(manifest.endUserReadTables ?? []).map((table) => ({ table })),
        ...(manifest.endUserWriteExceptions ?? []),
        ...(manifest.endUserPublicationWriteExceptions ?? []),
      ]) {
        expect(manifest.tables).toContain(item.table);
        expect(manifest.migrationTables ?? []).not.toContain(item.table);
      }
  });
});
