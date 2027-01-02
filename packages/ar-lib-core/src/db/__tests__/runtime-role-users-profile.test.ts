import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CONTROL_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  PLUGIN_RUNNER_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  adminWriterReadTablesFor,
  buildPostgresAdminDirectoryWriterGrantStatements,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
  runtimeRolePrivileges,
  type RuntimeRolePermissionManifest,
} from '../runtime-role-permissions';

const ROLE = 'p_admin_runtime';
const CORE_WRITER = 'p_core_admin_writer';
const LOOKUP_WRITER = 'p_lookup_admin_writer';
const PII_WRITER = 'p_pii_admin_writer';
const FORBIDDEN = /TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER|migration_metadata/u;

describe('the Admin users grant profile', () => {
  it('gives the Admin runtime role the clients grants plus the identifier-write ban and team invitations, nothing else', () => {
    const clients = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ROLE,
      'clients'
    );
    const users = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ROLE,
      'users'
    );
    expect(users.slice(0, clients.length)).toEqual(clients);
    expect(users.slice(clients.length)).toEqual([
      `GRANT INSERT ON TABLE "admin_coordination_state" TO "${ROLE}"`,
      `GRANT UPDATE ("epoch_or_version") ON TABLE "admin_coordination_state" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_invitations" TO "${ROLE}"`,
      `GRANT UPDATE ("status", "pending_email_key", "code_hash", "enrollment_token_hash", "enrollment_phase", "enrollment_expires_at", "enrollment_json", "expires_at", "last_sent_at", "last_delivery_status", "last_delivery_error", "accepted_at", "accepted_ip", "updated_at") ON TABLE "admin_invitations" TO "${ROLE}"`,
      `GRANT INSERT ON TABLE "admin_users" TO "${ROLE}"`,
    ]);
    const clientsPrivileges = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'clients');
    const privileges = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'users');
    expect(privileges.slice(0, clientsPrivileges.length)).toEqual(clientsPrivileges);
    expect(privileges.slice(clientsPrivileges.length)).toEqual(
      expect.arrayContaining([
        { table: 'admin_coordination_state', privilege: 'INSERT' },
        { table: 'admin_coordination_state', privilege: 'UPDATE', column: 'epoch_or_version' },
        { table: 'admin_invitations', privilege: 'INSERT' },
        { table: 'admin_users', privilege: 'INSERT' },
      ])
    );
    // No DELETE of the identifier-write or invitation rows, no mapped_identifiers or admin_jobs write.
    expect(users.slice(clients.length).join('\n')).not.toMatch(
      /DELETE|mapped_identifiers|admin_jobs/u
    );
  });

  it('is refused by every family without the Admin lists', () => {
    for (const manifest of [
      CORE_RUNTIME_PERMISSION_MANIFEST,
      PII_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
      CONTROL_RUNTIME_PERMISSION_MANIFEST,
      PLUGIN_RUNNER_RUNTIME_PERMISSION_MANIFEST,
    ])
      expect(() => buildPostgresRuntimeGrantStatements(manifest, ROLE, 'users')).toThrow(
        'runtime_role_permission_invalid_profile:users'
      );
    // An Admin manifest without its users list refuses too.
    const { usersWriteExceptions: _users, ...withoutUsers } = ADMIN_RUNTIME_PERMISSION_MANIFEST;
    expect(() =>
      buildPostgresRuntimeGrantStatements(
        withoutUsers as RuntimeRolePermissionManifest,
        ROLE,
        'users'
      )
    ).toThrow('runtime_role_permission_invalid_profile:users');
  });
});

describe('adminWriterReadTablesFor', () => {
  it('gives every table where the family lists none, and the Lookup user tables only at users', () => {
    for (const level of ['directory', 'clients', 'users'] as const) {
      expect(adminWriterReadTablesFor(CORE_RUNTIME_PERMISSION_MANIFEST, level)).toBeUndefined();
      expect(adminWriterReadTablesFor(PII_RUNTIME_PERMISSION_MANIFEST, level)).toBeUndefined();
    }
    expect(adminWriterReadTablesFor(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'clients')).toEqual([
      'lookup_bucket_counters',
      'lookup_tenant_aliases',
    ]);
    expect(adminWriterReadTablesFor(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'users')).toEqual([
      'lookup_bucket_counters',
      'lookup_tenant_aliases',
      'lookup_identifier_claims',
      'lookup_identifiers',
    ]);
  });

  it('refuses user read tables without the shared list', () => {
    expect(() =>
      adminWriterReadTablesFor(
        { ...PII_RUNTIME_PERMISSION_MANIFEST, adminUserWriterReadTables: ['account_pii_records'] },
        'users'
      )
    ).toThrow('runtime_role_permission_invalid_profile:writer_read_tables');
  });
});

describe('the Admin API Core writer role at the users level', () => {
  const clients = buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    CORE_WRITER,
    true,
    'clients'
  );
  const users = buildPostgresAdminDirectoryWriterGrantStatements(
    CORE_RUNTIME_PERMISSION_MANIFEST,
    CORE_WRITER,
    true,
    'users'
  );

  it('is the clients grant set plus the user create, update, lifecycle, delete, self-service and enrolment link writes', () => {
    expect(users.slice(0, clients.length)).toEqual(clients);
    expect(users.slice(clients.length)).toEqual([
      `GRANT DELETE ON TABLE "sessions" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "identity_onboarding_operations" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("status", "publication_json", "last_error_code", "completed_at", "updated_at") ON TABLE "identity_onboarding_operations" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "identity_subjects" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("primary_account_id", "lifecycle_state", "display_label", "locale", "zoneinfo", "profile_json", "deleted_at", "updated_at") ON TABLE "identity_subjects" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "identity_accounts" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("lifecycle_state", "display_label", "metadata_json", "version", "email_verified", "phone_number_verified", "pii_field_keys_json", "directory_publication_state", "custom_fields_json", "launcher_favorites_json", "registration_pending_flow", "registration_pending_created_at", "registration_pending_expires_at", "deleted_at", "updated_at") ON TABLE "identity_accounts" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "subject_account_links" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "contact_points" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("subject_id", "account_id", "contact_type", "purpose", "normalized_hash", "value_storage_ref", "display_label", "is_primary", "verification_state", "lifecycle_state", "updated_at", "deleted_at") ON TABLE "contact_points" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "subject_verifications" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "core_event_outbox" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("status", "attempt_count", "lease_owner", "lease_expires_at", "next_attempt_at", "last_error_code", "completed_at", "dead_lettered_at", "metadata_json", "updated_at") ON TABLE "core_event_outbox" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "core_coordination_state" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("status", "epoch_or_version", "fencing_token", "correlation_id", "value_json", "expires_at", "created_at", "updated_at") ON TABLE "core_coordination_state" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "tenant_invitations" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("use_count", "updated_at") ON TABLE "tenant_invitations" TO "${CORE_WRITER}"`,
      // External sign-in: its state, a provider registered on the way, its invitation, role and groups.
      `GRANT INSERT, DELETE ON TABLE "tenant_invitation_redemptions" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("status", "user_id", "expires_at", "updated_at") ON TABLE "tenant_invitation_redemptions" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "external_idp_auth_states" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("consumed_at", "original_auth_request") ON TABLE "external_idp_auth_states" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("slug", "name", "protocol", "provider_type", "enabled", "priority", "issuer", "client_id", "client_secret_encrypted", "authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri", "scopes", "token_endpoint_auth_method", "attribute_mapping", "auto_link_email", "jit_provisioning", "require_email_verified", "always_fetch_userinfo", "enable_sso", "provider_quirks", "icon_url", "icon_name", "button_color", "button_color_dark", "button_text", "use_request_object", "request_object_signing_alg", "private_key_jwk_encrypted", "public_key_jwk", "profile_update_fields", "updated_at") ON TABLE "external_identity_providers" TO "${CORE_WRITER}"`,
      `GRANT DELETE ON TABLE "role_assignments" TO "${CORE_WRITER}"`,
      `GRANT INSERT ("id", "tenant_id", "subject_id", "role_id", "scope_type", "scope_target", "assigned_by", "expires_at", "created_at", "updated_at") ON TABLE "role_assignments" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "roles" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("description", "permissions_json", "grant_tier", "updated_at") ON TABLE "roles" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "groups" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("display_name", "description", "parent_group_id", "lifecycle_state", "metadata_json", "updated_at") ON TABLE "groups" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "group_role_assignments" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("expires_at", "assigned_by", "metadata_json", "updated_at") ON TABLE "group_role_assignments" TO "${CORE_WRITER}"`,
      `GRANT DELETE ON TABLE "resource_permissions" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "role_assignment_rules" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("name", "description", "role_id", "scope_type", "scope_target", "conditions_json", "actions_json", "priority", "is_active", "stop_processing", "valid_from", "valid_until", "updated_at") ON TABLE "role_assignment_rules" TO "${CORE_WRITER}"`,
      `GRANT DELETE ON TABLE "group_memberships" TO "${CORE_WRITER}"`,
      `GRANT INSERT ("id", "tenant_id", "group_id", "subject_id", "assignment_source", "source_ref", "starts_at", "expires_at", "stale_after", "created_at", "updated_at") ON TABLE "group_memberships" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("lifecycle_state", "starts_at", "expires_at", "stale_after", "updated_at") ON TABLE "group_memberships" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "dynamic_group_evaluations" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("input_revision", "user_id", "result_json", "unknown_groups_json", "binding_ref", "publication_generation", "invalidation_pending", "cursor_id", "status", "lease_token", "lease_until", "error_code", "updated_at") ON TABLE "dynamic_group_evaluations" TO "${CORE_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "passkeys" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("device_name", "counter", "last_used_at") ON TABLE "passkeys" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "protocol_release_consents" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("id", "status", "scope", "selected_scopes", "granted_at", "expires_at", "privacy_policy_version", "tos_version", "consent_version", "consent_generation", "revocation_generation", "revoked_at", "presented_json", "approved_json", "declined_json", "labels_json", "release_mode", "release_basis", "operation_id", "decided_at", "created_at", "updated_at") ON TABLE "protocol_release_consents" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "user_consent_records" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("account_id", "version_id", "version", "status", "revision", "withdrawal_generation", "granted_at", "withdrawn_at", "expires_at", "client_id", "ip_address_hash", "user_agent", "receipt_id", "retain_until", "consent_settings_snapshot_at", "record_retention_days_snapshot", "reconsent_interval_days_snapshot", "content_hash", "history_json", "updated_at") ON TABLE "user_consent_records" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "device_installations" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("client_id", "trust_group_id", "source_installation_id", "source_client_id", "linked_device_secret_id", "session_id", "display_name", "device_platform", "last_seen_at", "revoked_at", "revoke_reason", "updated_at") ON TABLE "device_installations" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("device_name", "is_active", "revoked_at", "revoke_reason", "updated_at") ON TABLE "device_secrets" TO "${CORE_WRITER}"`,
      `GRANT INSERT ON TABLE "core_audit_events" TO "${CORE_WRITER}"`,
      `GRANT UPDATE ("retention_until", "event_at", "updated_at") ON TABLE "core_audit_events" TO "${CORE_WRITER}"`,
    ]);
    const writes = users.slice(clients.length).join('\n');
    expect(writes).not.toMatch(FORBIDDEN);
    // Never the password or external id, no session write but the DELETE, never a Core audit DELETE.
    expect(writes).not.toMatch(/password_hash|"external_id"/u);
    expect(writes).not.toMatch(/(INSERT|UPDATE)[^\n]*ON TABLE "sessions"/u);
    expect(writes).not.toMatch(/DELETE[^\n]*"core_audit_events"/u);
    // A resource permission is only removed, and a role rule never becomes a provisioning rule.
    expect(writes).not.toMatch(/(INSERT|UPDATE)[^\n]*"resource_permissions"/u);
    expect(writes).not.toMatch(/"rule_kind"/u);
    // The enrolment link row is never deleted, and its namespace columns are never rewritten.
    expect(writes).not.toMatch(/DELETE[^\n]*"core_coordination_state"/u);
    expect(writes).not.toMatch(/"(scope_id|namespace|state_key)"/u);
    expect(
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'users').slice(
        0,
        adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients').length
      )
    ).toEqual(adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'clients'));
  });

  it('holds no table right at all unless enabled', () => {
    const disabled = buildPostgresAdminDirectoryWriterGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      CORE_WRITER,
      false,
      'users'
    );
    expect(disabled.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
  });
});

describe('the Admin API Lookup writer role at the users level', () => {
  const clients = buildPostgresAdminDirectoryWriterGrantStatements(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    LOOKUP_WRITER,
    true,
    'clients'
  );
  const users = buildPostgresAdminDirectoryWriterGrantStatements(
    LOOKUP_RUNTIME_PERMISSION_MANIFEST,
    LOOKUP_WRITER,
    true,
    'users'
  );

  it('reads the identifier rows and claims only at users, and adds exactly the directory writes', () => {
    expect(clients.join('\n')).not.toMatch(/lookup_identifiers|lookup_identifier_claims/u);
    expect(users.filter((sql) => sql.startsWith('GRANT SELECT '))).toEqual([
      `GRANT SELECT ON TABLE "lookup_bucket_counters", "lookup_tenant_aliases", "lookup_identifier_claims", "lookup_identifiers" TO "${LOOKUP_WRITER}"`,
    ]);
    const reader = buildPostgresSelectOnlyGrantStatements(
      {
        ...LOOKUP_RUNTIME_PERMISSION_MANIFEST,
        tables: [
          'lookup_bucket_counters',
          'lookup_tenant_aliases',
          'lookup_identifier_claims',
          'lookup_identifiers',
        ],
      },
      LOOKUP_WRITER
    );
    expect(users.slice(0, reader.length)).toEqual(reader);
    // The clients writes, then the user writes.
    expect(users.slice(reader.length, reader.length + 3)).toEqual(
      clients.slice(clients.length - 3)
    );
    expect(users.slice(reader.length + 3)).toEqual([
      `GRANT INSERT ON TABLE "lookup_identifier_claims" TO "${LOOKUP_WRITER}"`,
      `GRANT UPDATE ("account_id", "claim_state", "operation_id", "lease_expires_at", "committed_at", "released_at", "created_at", "updated_at") ON TABLE "lookup_identifier_claims" TO "${LOOKUP_WRITER}"`,
      `GRANT INSERT ON TABLE "lookup_identifiers" TO "${LOOKUP_WRITER}"`,
      `GRANT UPDATE ("route_schema_version", "account_route_generation", "required_binding_route_generation", "residency_policy_id", "route_projection_json", "tenant_lifecycle_state", "runtime_route_status", "lifecycle_state", "disabled_at", "retired_at", "updated_at") ON TABLE "lookup_identifiers" TO "${LOOKUP_WRITER}"`,
      `GRANT UPDATE ("estimated_active_identifier_count") ON TABLE "lookup_bucket_counters" TO "${LOOKUP_WRITER}"`,
    ]);
    const writes = users.slice(reader.length).join('\n');
    expect(writes).not.toMatch(FORBIDDEN);
    expect(writes).not.toMatch(/DELETE|lookup_coordination_state|lookup_discovery_otp/u);
    expect(
      adminDirectoryWriterPrivileges(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'users')
        .filter((item) => item.privilege === 'SELECT')
        .map((item) => item.table)
    ).toEqual(adminWriterReadTablesFor(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'users'));
  });
});

describe('the Admin API PII writer role', () => {
  const users = buildPostgresAdminDirectoryWriterGrantStatements(
    PII_RUNTIME_PERMISSION_MANIFEST,
    PII_WRITER,
    true,
    'users'
  );
  const reader = buildPostgresSelectOnlyGrantStatements(
    PII_RUNTIME_PERMISSION_MANIFEST,
    PII_WRITER
  );

  it('reads what the PII reader reads, and writes exactly the user create, update and delete rows', () => {
    expect(users.slice(0, reader.length)).toEqual(reader);
    expect(users.slice(reader.length)).toEqual([
      `GRANT INSERT ON TABLE "account_pii_records" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("subject_id", "email", "phone_number", "preferred_username", "display_name", "claims_json", "custom_attributes_json", "webhook_snapshot_json", "lifecycle_state", "version", "updated_at") ON TABLE "account_pii_records" TO "${PII_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "pii_erasure_tombstones" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("retention_until", "email_blind_index", "deleted_at", "deleted_by", "deletion_reason", "deletion_metadata_json", "updated_at") ON TABLE "pii_erasure_tombstones" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("state", "consumed_at", "challenge_verifier", "raw_payload_json", "projections_json", "raw_values_erased_at", "error_code", "lease_owner", "lease_expires_at", "next_attempt_at", "updated_at") ON TABLE "pii_identity_operations" TO "${PII_WRITER}"`,
      `GRANT INSERT ON TABLE "pii_event_outbox" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("status", "last_error", "lock_owner", "lock_expires_at", "next_attempt_at", "updated_at") ON TABLE "pii_event_outbox" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("old_value_json", "new_value_json", "raw_values_erased_at") ON TABLE "pii_audit_events" TO "${PII_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "linked_identities" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("provisioning_state", "profile_data", "access_token_encrypted", "refresh_token_encrypted", "token_expires_at", "raw_claims", "last_login_at", "updated_at") ON TABLE "linked_identities" TO "${PII_WRITER}"`,
      `GRANT DELETE ON TABLE "screen_responses" TO "${PII_WRITER}"`,
      `GRANT DELETE ON TABLE "subject_identifiers" TO "${PII_WRITER}"`,
      `GRANT UPDATE ("epoch_or_version", "updated_at") ON TABLE "pii_coordination_state" TO "${PII_WRITER}"`,
    ]);
    const writes = users.slice(reader.length).join('\n');
    expect(writes).not.toMatch(FORBIDDEN);
    // The one PII outbox INSERT is the update's `account.updated` row (S6 PR 3): no other PII
    // table gains an INSERT beyond the record, the tombstone and an external sign-in's link.
    expect(writes.match(/GRANT INSERT[^\n]*/gu)).toEqual([
      `GRANT INSERT ON TABLE "account_pii_records" TO "${PII_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "pii_erasure_tombstones" TO "${PII_WRITER}"`,
      `GRANT INSERT ON TABLE "pii_event_outbox" TO "${PII_WRITER}"`,
      `GRANT INSERT, DELETE ON TABLE "linked_identities" TO "${PII_WRITER}"`,
    ]);
  });

  it('holds no table right unless enabled, and exists only at the users level', () => {
    const disabled = buildPostgresAdminDirectoryWriterGrantStatements(
      PII_RUNTIME_PERMISSION_MANIFEST,
      PII_WRITER,
      false,
      'users'
    );
    expect(disabled).toEqual(reader.filter((sql) => !sql.startsWith('GRANT SELECT ')));
    expect(() =>
      buildPostgresAdminDirectoryWriterGrantStatements(
        PII_RUNTIME_PERMISSION_MANIFEST,
        PII_WRITER,
        true,
        'clients'
      )
    ).toThrow('runtime_role_permission_invalid_profile:clients');
    expect(() =>
      buildPostgresAdminDirectoryWriterGrantStatements(
        PII_RUNTIME_PERMISSION_MANIFEST,
        PII_WRITER,
        true,
        'directory'
      )
    ).toThrow('runtime_role_permission_invalid_profile:directory');
    // A family with no writer list at all refuses at every level.
    for (const level of ['directory', 'clients', 'users'] as const)
      expect(() =>
        buildPostgresAdminDirectoryWriterGrantStatements(
          CONTROL_RUNTIME_PERMISSION_MANIFEST,
          PII_WRITER,
          true,
          level
        )
      ).toThrow('runtime_role_permission_invalid_profile:directory');
  });
});

describe('the users lists', () => {
  it('name only tables of their own family, never migration_metadata', () => {
    for (const manifest of [
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      CORE_RUNTIME_PERMISSION_MANIFEST,
      LOOKUP_RUNTIME_PERMISSION_MANIFEST,
      PII_RUNTIME_PERMISSION_MANIFEST,
    ] as RuntimeRolePermissionManifest[]) {
      const tables = [
        ...(manifest.usersWriteExceptions ?? []),
        ...(manifest.adminUserWriterExceptions ?? []),
      ].map((exception) => exception.table);
      for (const table of [...tables, ...(manifest.adminUserWriterReadTables ?? [])]) {
        expect(manifest.tables).toContain(table);
        expect(manifest.migrationTables ?? []).not.toContain(table);
      }
    }
  });
});
