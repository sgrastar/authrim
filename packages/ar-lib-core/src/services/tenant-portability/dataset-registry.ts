import type { MigrationSchemaFamily } from '../control-plane/migration-stream-contract.js';

/** Dataset intent, not an authorization grant or a claim that an adapter is implemented. */
export type TenantDatasetKind =
  | 'tenant_state'
  | 'settings'
  | 'users'
  | 'admin'
  | 'audit'
  | 'history'
  | 'sensitive_logs'
  | 'delivery_state'
  | 'log_dependencies'
  | 'artifacts'
  | 'external'
  | 'rebuild'
  | 'ephemeral';

export interface TenantDatasetPolicy {
  family: MigrationSchemaFamily;
  table: string;
  kind: TenantDatasetKind;
}

export interface TenantDatasetRowPartition {
  family: MigrationSchemaFamily;
  table: string;
  column: string;
  values: readonly {
    value: string;
    kind: TenantDatasetKind;
  }[];
}

// Explicit lists make new tables fail the inventory check instead of silently disappearing.
// Logical families are shared across physical backends; schema/adapter parity is verified separately.
const TABLE_GROUPS: Partial<
  Record<MigrationSchemaFamily, Partial<Record<TenantDatasetKind, string>>>
> = {
  core: {
    // Consolidated v0.6.0 trigger-free Core schema (80 tables + engine sentinels).
    settings: `
      application_launchers check_api_keys check_resources
      consent_statement_versions consent_statements credential_configurations
      credential_issuance_settings
      custom_claim_schemas directory_connectors dynamic_group_rules
      external_identity_providers flow_assignments flow_versions flows
      group_role_assignments groups oauth_clients oidc_scopes
      policy_rules relation_definitions resource_permissions
      role_assignment_rules roles screens status_lists
      tenant_domains tenants token_claim_rules trusted_issuers
      web_origin_registry webhook_configs
    `,
    users: `
      contact_points core_event_outbox device_installations device_secrets
      directory_migration_user_states dynamic_group_evaluations external_lifecycle_signals
      group_memberships guest_accounts idempotency_records
      identity_accounts identity_bindings identity_onboarding_operations
      identity_subjects issued_credentials legal_holds
      notification_delivery_intents passkeys plugin_account_metadata
      protocol_release_consents relationships role_assignments
      subject_account_links subject_verifications
      tenant_invitation_redemptions tenant_invitations totp_credentials
      user_consent_records webhook_deliveries
    `,
    admin: `
      access_review_items access_reviews directory_migration_campaigns
      security_findings support_operation_actions support_operation_cohorts
    `,
    audit: `
      core_audit_events
    `,
    history: `
      config_change_history
    `,
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      core_coordination_state relationship_closure
    `,
    ephemeral: `
      ciba_requests core_snapshot_boundaries device_codes
      external_idp_auth_states external_idp_data_deletion_requests
      flow_interactions password_reset_tokens sessions
      user_token_families vc_interaction_sessions
    `,
  },
  pii: {
    // Consolidated v0.6.0 trigger-free PII schema (11 tables + engine sentinels).
    users: `
      account_pii_records linked_identities pii_erasure_tombstones
      pii_event_outbox pii_identity_operations screen_responses subject_identifiers
    `,
    sensitive_logs: `
      pii_audit_events
    `,
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      pii_coordination_state
    `,
    ephemeral: `
      pii_snapshot_boundaries
    `,
  },
  admin: {
    // Consolidated v0.6.0 trigger-free Admin schema (75 tables + engine sentinels).
    // Includes canonical route_status and quarantine denial state in value_json under
    // namespace='runtime_cache_generation'; other coordination namespaces are row-partitioned.
    tenant_state: 'admin_coordination_state',
    delivery_state: 'internal_notification_events',
    admin: `
      admin_agent_grants admin_audit_log admin_event_outbox admin_group_members
      admin_group_role_grants admin_groups admin_idempotency_records admin_invitations
      admin_jobs admin_relationships admin_role_assignments admin_user_attributes
      admin_users agent_bulk_tenant_executions agent_execution_plans approval_requests
      logging_delivery_events logging_message_jobs logging_usage_aggregates
    `,
    // Anonymous deletion denial is business state, independent of log selection.
    // The restore adapter discards source physical cursors and starts target GC anew.
    // Per-person identifiers kept from another IdP, and the values imported for accounts into
    // identifier sources (both bound to an account and erased with it), the exceptions to a step
    // (per account and recipient; the account's rows erased with it), and the HMACs of values
    // retired from them: user data, never in a settings-only backup.
    users: 'log_iceberg_governance mapped_identifiers',
    settings: `
      admin_config_history admin_destinations admin_ip_allowlist admin_policies admin_roles
      agent_baseline_assignments agent_policy_definitions agent_policy_versions
      federation_saml_runtime_entities federation_trust_sources
      field_mapping_sets field_mapping_versions identity_mapping_reviews
      internal_notification_routes mapping_profile_versions mapping_profiles
      schema_catalog_versions schema_catalogs secret_key_vault settings_documents
    `,
    log_dependencies: `
      log_chunk_record_index log_object_catalog
    `,
    artifacts: `
      object_catalog
    `,
    // settings_documents with scope_kind='platform' holds platform-wide settings, logging policies,
    // and platform profiles (partitioned to external); admin_coordination_state with
    // namespace='settings_legacy_import' holds environment legacy import state (partitioned to
    // external), as does namespace='tenant_runtime_bootstrap' (a new environment's tenant runtime
    // preparation). Physical external DB connections, storage destinations, machine principals, and
    // platform launchers belong to the target environment.
    external: `
      admin_machine_credentials admin_machine_principals external_database_connections
      platform_launchers storage_destinations
    `,
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      admin_search_projections log_iceberg_outbox log_iceberg_records
      tenant_database_registry tenant_discovery_indexes tenant_runtime_registry_snapshots
    `,
    ephemeral: `
      admin_agent_token_families admin_credentials admin_machine_assertion_jti
      admin_notice_channels admin_notice_deliveries admin_notices admin_onboarding_progress
      admin_second_factor_recoveries admin_sessions admin_setup_tokens admin_snapshot_boundaries
      agent_auth_sessions elevation_grants
      tenant_backup_artifacts tenant_backup_operation_datasets tenant_backup_operations
      tenant_backup_replication_grants
    `,
  },
  control: {
    // control_audit_events has environment/operation ownership and no tenant identity. Exporting
    // it from a tenant backup would leak other tenants' events. Governance projections (including
    // legal-hold projections) and physical placement/shard assignments are rebuilt on the target
    // environment after its identity and shards are allocated.
    external: `
      control_audit_events control_environments control_key_states control_residency_partitions
      control_resources control_service_bindings control_service_inventory
    `,
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      control_coordination_state control_disaster_recovery_operations
      control_governance_projections control_leases control_lookup_bucket_assignments
      control_lookup_shards control_migration_release_catalog control_operation_targets
      control_operations control_registry_publications control_release_migration_rollouts
      control_release_migration_targets control_tenant_allocations
      control_tenant_placement_migration_shards control_tenant_placement_migrations
      control_tenant_shard_assignments control_tenant_shards
    `,
    ephemeral: `control_backup_boundaries`,
  },
  lookup: {
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      lookup_bucket_counters lookup_coordination_state lookup_identifier_claims
      lookup_identifiers lookup_tenant_aliases
    `,
    ephemeral: `
      lookup_discovery_otp_challenges
    `,
  },
  plugin_runner: {
    settings: `
      plugin_encrypted_configs plugin_installations plugin_notification_routes plugin_releases
    `,
    admin: `
      plugin_rollouts
    `,
    audit: `
      plugin_egress_audit
    `,
    external: `
      plugin_resources
    `,
    rebuild: `
      authrim_migrations migration_metadata tenant_database_migration_state
      plugin_coordination_state plugin_runtime_limits
    `,
    ephemeral: `plugin_snapshot_boundaries`,
  },
};

export const TENANT_DATASET_POLICIES: readonly TenantDatasetPolicy[] = Object.entries(
  TABLE_GROUPS
).flatMap(([family, groups]) =>
  Object.entries(groups).flatMap(([kind, tables]) =>
    tables
      .trim()
      .split(/\s+/)
      .map((table) => ({
        family: family as MigrationSchemaFamily,
        table,
        kind: kind as TenantDatasetKind,
      }))
  )
);

/**
 * Finite row partitions for tables whose records belong to independently selectable categories.
 * Unknown values stop snapshot admission; they never fall through to a broader category.
 */
export const TENANT_DATASET_ROW_PARTITIONS: readonly TenantDatasetRowPartition[] = [
  {
    family: 'core',
    table: 'core_coordination_state',
    column: 'namespace',
    values: [
      { value: 'shard_metadata', kind: 'rebuild' },
      { value: 'schema_metadata', kind: 'rebuild' },
      { value: 'runtime_probe', kind: 'ephemeral' },
      { value: 'guest_mutation_epoch', kind: 'ephemeral' },
      { value: 'dynamic_group_epoch', kind: 'rebuild' },
      { value: 'policy_rules_version', kind: 'rebuild' },
      { value: 'refresh_token_shard_config', kind: 'rebuild' },
      { value: 'profile_registry', kind: 'external' },
      { value: 'did_document_cache', kind: 'rebuild' },
      { value: 'consent_retention_permit', kind: 'rebuild' },
      { value: 'directory_release_advisory', kind: 'rebuild' },
      { value: 'tenant_placement_capture', kind: 'rebuild' },
      { value: 'migration_state', kind: 'rebuild' },
      // Sealed signing-key state bound to one deployment's key-wrapping key. The row is never
      // copied; key state travels as the portable credentials.key_manager_tenant_state dataset
      // and the target seals it again under its own key.
      { value: 'key_manager_state', kind: 'rebuild' },
      // A passkey enrolment link is a short-lived, single-use secret bound to the environment
      // that issued it; it is never copied, and an administrator issues a new one after a move.
      { value: 'end_user_credential_enrolment', kind: 'ephemeral' },
    ],
  },
  {
    family: 'core',
    table: 'core_event_outbox',
    column: 'outbox_kind',
    values: [
      { value: 'account_lifecycle', kind: 'users' },
      { value: 'account_webhook', kind: 'users' },
      { value: 'plugin_hook', kind: 'users' },
      { value: 'guest_deletion_audit', kind: 'users' },
      { value: 'account_routing', kind: 'rebuild' },
      { value: 'legal_hold_projection', kind: 'rebuild' },
      { value: 'lookup_retention_projection', kind: 'rebuild' },
      { value: 'tenant_placement_migration', kind: 'rebuild' },
      // End-user credential revocation work is not copied: it lives in the tenant metadata
      // database beside the issuance settings, and a restored tenant re-evaluates every active
      // end-user credential from the restored accounts, roles and settings instead.
      { value: 'credential_revocation', kind: 'rebuild' },
    ],
  },
  {
    family: 'core',
    table: 'directory_connectors',
    column: 'record_kind',
    values: [
      { value: 'instance', kind: 'settings' },
      { value: 'tenant_policy', kind: 'settings' },
      { value: 'release_advisory', kind: 'rebuild' },
    ],
  },
  {
    family: 'core',
    table: 'dynamic_group_evaluations',
    column: 'eval_kind',
    values: [
      { value: 'user_evaluation', kind: 'users' },
      { value: 'shard_scan', kind: 'rebuild' },
    ],
  },
  {
    family: 'core',
    table: 'resource_permissions',
    column: 'subject_type',
    values: [
      { value: 'user', kind: 'users' },
      { value: 'role', kind: 'settings' },
      { value: 'group', kind: 'settings' },
    ],
  },
  {
    family: 'core',
    table: 'support_operation_actions',
    column: 'record_kind',
    values: [
      { value: 'action', kind: 'admin' },
      { value: 'account_receipt', kind: 'ephemeral' },
    ],
  },
  {
    family: 'admin',
    table: 'admin_audit_log',
    column: 'event_kind',
    values: [
      { value: 'audit', kind: 'audit' },
      { value: 'receipt', kind: 'admin' },
      { value: 'login_attempt', kind: 'history' },
      { value: 'federation_validation', kind: 'history' },
    ],
  },
  {
    family: 'admin',
    table: 'admin_config_history',
    column: 'resource_type',
    values: [
      { value: 'identity_mapping_level', kind: 'settings' },
      { value: 'logging_destination_override', kind: 'history' },
    ],
  },
  {
    family: 'admin',
    table: 'admin_coordination_state',
    column: 'namespace',
    values: [
      { value: 'runtime_cache_generation', kind: 'tenant_state' },
      { value: 'operational_notification', kind: 'admin' },
      { value: 'settings_legacy_import', kind: 'external' },
      // How far a new environment's tenant runtime was prepared, and the configuration documents
      // its maintenance wrote for it: the environment's own, never exported or restored.
      { value: 'tenant_runtime_bootstrap', kind: 'external' },
      // The account deletion's identifier write ban; restored with the tenant's accounts.
      { value: 'account_identifier_write', kind: 'users' },
      { value: 'runtime_probe', kind: 'ephemeral' },
      { value: 'shard_metadata', kind: 'rebuild' },
      { value: 'audit_coverage', kind: 'rebuild' },
      { value: 'identifier_scheduler', kind: 'rebuild' },
      { value: 'log_cold_day_marker', kind: 'rebuild' },
      { value: 'iceberg_watermark', kind: 'rebuild' },
      { value: 'mapping_activation_lease', kind: 'rebuild' },
      { value: 'scheduled_task_lease', kind: 'rebuild' },
    ],
  },
  {
    family: 'admin',
    table: 'admin_event_outbox',
    column: 'topic',
    values: [
      { value: 'agent.token_revocation', kind: 'admin' },
      { value: 'identity.projection', kind: 'rebuild' },
    ],
  },
  {
    family: 'admin',
    table: 'admin_user_attributes',
    column: 'record_kind',
    values: [
      { value: 'definition', kind: 'admin' },
      { value: 'assignment', kind: 'admin' },
    ],
  },
  {
    family: 'admin',
    table: 'agent_baseline_assignments',
    column: 'record_kind',
    values: [
      { value: 'baseline_assignment', kind: 'settings' },
      { value: 'agent_consent', kind: 'admin' },
    ],
  },
  {
    family: 'admin',
    table: 'identity_mapping_reviews',
    column: 'item_kind',
    values: [
      { value: 'test_fixture', kind: 'settings' },
      { value: 'review_task', kind: 'admin' },
      { value: 'review_task_group', kind: 'admin' },
      { value: 'failure_aggregate', kind: 'history' },
    ],
  },
  {
    family: 'admin',
    table: 'log_iceberg_governance',
    column: 'governance_kind',
    values: [
      { value: 'subject_erasure', kind: 'users' },
      { value: 'restore_hold', kind: 'rebuild' },
      { value: 'restore_activation', kind: 'rebuild' },
      { value: 'erasure_artifact', kind: 'rebuild' },
      { value: 'retention_artifact', kind: 'rebuild' },
    ],
  },
  {
    family: 'admin',
    table: 'log_object_catalog',
    column: 'object_kind',
    values: [
      { value: 'chunk', kind: 'log_dependencies' },
      { value: 'manifest', kind: 'log_dependencies' },
      { value: 'dlq_payload', kind: 'log_dependencies' },
      { value: 'export_artifact', kind: 'log_dependencies' },
      { value: 'chunk_manifest', kind: 'log_dependencies' },
      { value: 'cold_batch', kind: 'ephemeral' },
      { value: 'iceberg_batch', kind: 'rebuild' },
      { value: 'iceberg_publication', kind: 'rebuild' },
      { value: 'iceberg_backup_seen', kind: 'rebuild' },
    ],
  },
  {
    family: 'admin',
    table: 'logging_delivery_events',
    column: 'record_kind',
    values: [
      { value: 'delivery_event', kind: 'history' },
      { value: 'dlq_item', kind: 'admin' },
    ],
  },
  {
    family: 'admin',
    table: 'logging_usage_aggregates',
    column: 'aggregate_kind',
    values: [
      { value: 'usage', kind: 'admin' },
      { value: 'quota_evaluation', kind: 'admin' },
      { value: 'delivery_bucket', kind: 'history' },
    ],
  },
  {
    family: 'admin',
    table: 'settings_documents',
    column: 'scope_kind',
    values: [
      { value: 'platform', kind: 'external' },
      { value: 'tenant', kind: 'settings' },
      { value: 'client', kind: 'settings' },
    ],
  },
];

export interface TenantDatasetCoverage {
  unclassified: string[];
  stale: string[];
  duplicates: string[];
}

/** Compare a complete logical-family schema inventory; never equate classification with export support. */
export function checkTenantDatasetCoverage(
  family: MigrationSchemaFamily,
  tables: readonly string[],
  policies: readonly TenantDatasetPolicy[] = TENANT_DATASET_POLICIES
): TenantDatasetCoverage {
  const actual = new Set(tables);
  const declared = new Set<string>();
  const duplicates = new Set<string>();
  for (const policy of policies.filter((entry) => entry.family === family)) {
    if (declared.has(policy.table)) duplicates.add(policy.table);
    declared.add(policy.table);
  }
  return {
    unclassified: [...actual].filter((table) => !declared.has(table)).sort(),
    stale: [...declared].filter((table) => !actual.has(table)).sort(),
    duplicates: [...duplicates].sort(),
  };
}
