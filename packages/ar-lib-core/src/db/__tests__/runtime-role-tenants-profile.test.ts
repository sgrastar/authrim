import { describe, expect, it } from 'vitest';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
  adminDirectoryWriterPrivileges,
  adminWriterReadTablesFor,
  buildPostgresAdminDirectoryWriterGrantStatements,
  buildPostgresRuntimeGrantStatements,
  runtimeRolePrivileges,
} from '../runtime-role-permissions';
import { enqueueStatementConsentProjection } from '../../services/statement-consent-generations';

const ADMIN_ROLE = 'p_admin_runtime';
const CORE_WRITER = 'p_core_admin_writer';
const LOOKUP_WRITER = 'p_lookup_admin_writer';
const PII_WRITER = 'p_pii_admin_writer';
const FORBIDDEN = /TRUNCATE|ALL PRIVILEGES|REFERENCES|TRIGGER|migration_metadata/u;

describe('the Admin tenants grant profile and writer level', () => {
  it('extends the Admin users grants with tenant provisioning tables and nothing forbidden', () => {
    const users = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ADMIN_ROLE,
      'users'
    );
    const tenants = buildPostgresRuntimeGrantStatements(
      ADMIN_RUNTIME_PERMISSION_MANIFEST,
      ADMIN_ROLE,
      'tenants'
    );
    expect(tenants.slice(0, users.length)).toEqual(users);
    expect(tenants.join('\n')).not.toMatch(FORBIDDEN);

    const added = runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'tenants').slice(
      runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, 'users').length
    );
    expect(added.map((item) => item.table)).toEqual(
      expect.arrayContaining([
        'admin_jobs',
        'admin_coordination_state',
        'tenant_database_registry',
        'tenant_runtime_registry_snapshots',
      ])
    );
  });

  it('lets the tenants profile alone rename and delete a named profile, never lock or retire one', () => {
    const held = (profile: Parameters<typeof runtimeRolePrivileges>[1]) =>
      runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile)
        .filter((item) => item.table === 'settings_documents' && item.privilege !== 'SELECT')
        .map((item) => (item.column ? `${item.privilege} ${item.column}` : item.privilege))
        .sort();
    const settings = [
      'INSERT',
      'UPDATE document_json',
      'UPDATE projected_at',
      'UPDATE projection_state',
      'UPDATE revision',
      'UPDATE updated_at',
      'UPDATE version_hash',
    ];
    expect(held('read_only')).toEqual([]);
    expect(held('settings')).toEqual(settings);
    expect(held('users')).toEqual(settings);
    expect(held('tenants')).toEqual(
      [...settings, 'DELETE', 'UPDATE category_or_key', 'UPDATE name', 'UPDATE name_key'].sort()
    );
  });

  it('lets the tenants profile alone save mappings, and never change what is written once', () => {
    const tables = [
      'admin_idempotency_records',
      'field_mapping_sets',
      'field_mapping_versions',
      'identity_mapping_reviews',
      'mapping_profile_versions',
      'mapping_profiles',
      'schema_catalog_versions',
      'schema_catalogs',
    ];
    const held = (profile: Parameters<typeof runtimeRolePrivileges>[1]) =>
      Object.fromEntries(
        tables.map((table) => [
          table,
          runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile)
            .filter((item) => item.table === table && item.privilege !== 'SELECT')
            .map((item) => (item.column ? `${item.privilege} ${item.column}` : item.privilege))
            .sort(),
        ])
      );
    const nothing = Object.fromEntries(tables.map((table) => [table, []]));
    expect(held('read_only')).toEqual(nothing);
    expect(held('users')).toEqual(nothing);
    expect(held('tenants')).toEqual({
      admin_idempotency_records: [
        'DELETE',
        'INSERT',
        'UPDATE id',
        'UPDATE response_ref',
        'UPDATE status',
        'UPDATE updated_at',
      ],
      field_mapping_sets: [
        'DELETE',
        'INSERT',
        'UPDATE activations_json',
        'UPDATE active_version_id',
        'UPDATE description',
        'UPDATE display_name',
        'UPDATE lifecycle_state',
        'UPDATE revision',
        'UPDATE updated_at',
      ],
      field_mapping_versions: [
        'DELETE',
        'INSERT',
        'UPDATE active_snapshot_id',
        'UPDATE catalog_version_id',
        'UPDATE compiled_snapshot_hash',
        'UPDATE compiled_snapshot_state',
        'UPDATE compiled_snapshots_json',
        'UPDATE dependency_graphs_json',
        'UPDATE lifecycle_state',
        'UPDATE published_at',
        'UPDATE updated_at',
      ],
      identity_mapping_reviews: ['DELETE', 'INSERT'],
      mapping_profile_versions: [],
      mapping_profiles: [],
      schema_catalog_versions: ['INSERT'],
      schema_catalogs: ['INSERT'],
    });
  });

  it('may take and let go of an activation lease, at the tenants profile only', () => {
    const lease = (profile: 'users' | 'tenants') =>
      runtimeRolePrivileges(ADMIN_RUNTIME_PERMISSION_MANIFEST, profile)
        .filter((item) => item.table === 'admin_coordination_state')
        .map((item) => (item.column ? `${item.privilege} ${item.column}` : item.privilege));
    expect(lease('tenants')).toEqual(
      expect.arrayContaining([
        'INSERT',
        'DELETE',
        'UPDATE lease_owner',
        'UPDATE lease_expires_at',
        'UPDATE updated_at',
      ])
    );
    expect(lease('users')).not.toContain('DELETE');
  });

  it('extends the Core writer level with tenant creation, seeding and flow preset tables while preserving Lookup and PII writer sets', () => {
    const coreUsers = buildPostgresAdminDirectoryWriterGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      CORE_WRITER,
      true,
      'users'
    );
    const coreTenants = buildPostgresAdminDirectoryWriterGrantStatements(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      CORE_WRITER,
      true,
      'tenants'
    );
    expect(coreTenants.slice(0, coreUsers.length)).toEqual(coreUsers);
    expect(coreTenants.join('\n')).not.toMatch(FORBIDDEN);

    const corePrivileges = adminDirectoryWriterPrivileges(
      CORE_RUNTIME_PERMISSION_MANIFEST,
      'tenants'
    );
    expect(corePrivileges).toEqual(
      expect.arrayContaining([
        { table: 'tenants', privilege: 'INSERT' },
        { table: 'custom_claim_schemas', privilege: 'INSERT' },
        { table: 'flows', privilege: 'INSERT' },
        { table: 'flow_versions', privilege: 'INSERT' },
        { table: 'flow_assignments', privilege: 'INSERT' },
        { table: 'core_audit_events', privilege: 'INSERT' },
        { table: 'external_identity_providers', privilege: 'UPDATE', column: 'config_json' },
        { table: 'external_identity_providers', privilege: 'UPDATE', column: 'provider_quirks' },
      ])
    );

    // A flow and its versions are never deleted; assignments and screens are.
    const held = (table: string) =>
      corePrivileges
        .filter((item) => item.table === table && item.privilege !== 'SELECT')
        .map((item) => (item.column ? `${item.privilege} ${item.column}` : item.privilege))
        .sort();
    expect(held('flows')).toEqual(
      [
        'INSERT',
        ...[
          'slug',
          'name',
          'display_name',
          'description',
          'template_id',
          'kind',
          'graph_definition',
          'compiled_plan',
          'draft_editor_json',
          'draft_runtime_base_json',
          'deleted_at',
          'status',
          'is_active',
          'is_builtin',
          'published_version_id',
          'updated_by',
          'updated_at',
        ].map((column) => `UPDATE ${column}`),
      ].sort()
    );
    expect(held('flow_versions')).toEqual(['INSERT']);
    expect(held('flow_assignments')).toEqual([
      'DELETE',
      'INSERT',
      'UPDATE enabled',
      'UPDATE flow_id',
      'UPDATE updated_at',
    ]);
    expect(held('screens')).toEqual(expect.arrayContaining(['DELETE', 'INSERT']));
    // A consent statement and its versions: written, and removed while they are drafts.
    expect(held('consent_statements')).toEqual(
      [
        'INSERT',
        'DELETE',
        ...[
          'slug',
          'category',
          'legal_basis',
          'processing_purpose',
          'display_order',
          'is_active',
          'record_retention_days',
          'withdrawal_allowed',
          'withdrawal_impact',
          'reconsent_interval_days',
          'definition_generation',
          'closed_generation',
          'required_consent_version',
          'retired_at',
          'updated_at',
        ].map((column) => `UPDATE ${column}`),
      ].sort()
    );
    expect(held('consent_statement_versions')).toEqual(
      [
        'INSERT',
        'DELETE',
        ...[
          'version',
          'content_type',
          'effective_at',
          'effective_until',
          'content_hash',
          'is_current',
          'current_statement_guard',
          'status',
          'localizations_json',
          'updated_at',
        ].map((column) => `UPDATE ${column}`),
      ].sort()
    );
    // Consent guards and enrolment links share this table with the projection jobs: no DELETE.
    expect(held('core_coordination_state')).not.toContain('DELETE');

    expect(
      buildPostgresAdminDirectoryWriterGrantStatements(
        LOOKUP_RUNTIME_PERMISSION_MANIFEST,
        LOOKUP_WRITER,
        true,
        'tenants'
      )
    ).toEqual(
      buildPostgresAdminDirectoryWriterGrantStatements(
        LOOKUP_RUNTIME_PERMISSION_MANIFEST,
        LOOKUP_WRITER,
        true,
        'users'
      )
    );
    expect(
      buildPostgresAdminDirectoryWriterGrantStatements(
        PII_RUNTIME_PERMISSION_MANIFEST,
        PII_WRITER,
        true,
        'tenants'
      )
    ).toEqual(
      buildPostgresAdminDirectoryWriterGrantStatements(
        PII_RUNTIME_PERMISSION_MANIFEST,
        PII_WRITER,
        true,
        'users'
      )
    );
    expect(adminWriterReadTablesFor(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'tenants')).toEqual(
      adminWriterReadTablesFor(LOOKUP_RUNTIME_PERMISSION_MANIFEST, 'users')
    );
  });

  // A signing key rotation from the Admin API (ar-runtime-aws keys/signing-key-seed.ts): the
  // batch guard, the key state row's compare-and-swap and the audit row.
  it('holds what a signing key rotation writes, at the tenants level', () => {
    const privileges = adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, 'tenants');
    expect(privileges).toEqual(
      expect.arrayContaining([
        { table: 'core_audit_events', privilege: 'INSERT' },
        { table: 'core_coordination_state', privilege: 'SELECT' },
        { table: 'core_coordination_state', privilege: 'UPDATE', column: 'value_json' },
        { table: 'core_coordination_state', privilege: 'UPDATE', column: 'epoch_or_version' },
        { table: 'core_coordination_state', privilege: 'UPDATE', column: 'updated_at' },
      ])
    );
  });

  it('may write every column of the consent projection job it upserts, at the tenants level only', () => {
    const { sql } = enqueueStatementConsentProjection('tenant-a', 'terms', 1);
    const assigned = [...(sql.split('DO UPDATE SET')[1] ?? '').matchAll(/^\s*(\w+)\s*=/gmu)].map(
      (match) => match[1]
    );
    expect(assigned).toContain('lease_owner');
    const columns = (level: 'users' | 'tenants') =>
      adminDirectoryWriterPrivileges(CORE_RUNTIME_PERMISSION_MANIFEST, level)
        .filter((item) => item.table === 'core_coordination_state' && item.privilege === 'UPDATE')
        .map((item) => item.column);
    expect(columns('tenants')).toEqual(expect.arrayContaining(assigned));
    expect(columns('users')).not.toContain('lease_owner');
  });
});
