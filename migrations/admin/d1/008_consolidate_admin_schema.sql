-- =============================================================================
-- v0.6.0 Step 4.4: Consolidate Admin Schema (174 -> 75 Tables + 1 View, 11 -> 0 Triggers)
-- =============================================================================
-- Retains 26 already-1:1 tables (16 from Step 3 + 10 from 001) + 9 D1 KEEP tables
-- + View admin_effective_role_assignments, drops all 11 remaining SQLite triggers,
-- drops all 114 retired/merged source tables, and creates/rebuilds 40 tables
-- (5 KEEP rebuilds + 35 consolidated MERGE tables) in 1:1 parity with PostgreSQL.
-- =============================================================================

PRAGMA foreign_keys = OFF;

-- 1. Drop all 11 remaining SQLite triggers in admin-d1.
DROP TRIGGER IF EXISTS trg_admin_agent_grants_expiry_insert;
DROP TRIGGER IF EXISTS trg_admin_agent_grants_expiry_update;
DROP TRIGGER IF EXISTS trg_admin_agent_grants_require_snapshot_active_update;
DROP TRIGGER IF EXISTS trg_admin_agent_grants_require_snapshot_insert;
DROP TRIGGER IF EXISTS trg_admin_passkeys_not_second_factor;
DROP TRIGGER IF EXISTS trg_admin_second_factors_not_passkey;
DROP TRIGGER IF EXISTS trg_tenant_placement_migration_job_fencing;
DROP TRIGGER IF EXISTS trg_tenant_placement_migration_job_identity_immutable;
DROP TRIGGER IF EXISTS trg_tenant_placement_migration_job_status_transition;
DROP TRIGGER IF EXISTS trg_tenant_placement_migration_job_step_transition;
DROP TRIGGER IF EXISTS trg_tenant_provisioning_placement_policy_immutable;

-- Normalize DESC indexes on retained elevation_grants for Aurora DSQL parity.
DROP INDEX IF EXISTS idx_elevation_grants_actor;
DROP INDEX IF EXISTS idx_elevation_grants_request;
DROP INDEX IF EXISTS idx_elevation_grants_tenant_status_issued;
CREATE INDEX idx_elevation_grants_actor
  ON elevation_grants(actor_subject_type, actor_subject_id, issued_at);
CREATE INDEX idx_elevation_grants_request
  ON elevation_grants(approval_request_id, issued_at);
CREATE INDEX idx_elevation_grants_tenant_status_issued
  ON elevation_grants(tenant_id, status, issued_at);

-- 2. Drop all 114 merged/retired source tables in admin-d1.
DROP TABLE IF EXISTS admin_agent_delegation_jtis;
DROP TABLE IF EXISTS admin_agent_login_handoffs;
DROP TABLE IF EXISTS admin_agent_mcp_sessions;
DROP TABLE IF EXISTS admin_agent_token_revocation_outbox;
DROP TABLE IF EXISTS admin_attribute_values;
DROP TABLE IF EXISTS admin_attributes;
DROP TABLE IF EXISTS admin_audit_coverage_status;
DROP TABLE IF EXISTS admin_audit_receipts;
DROP TABLE IF EXISTS admin_database_connection_usages;
DROP TABLE IF EXISTS admin_database_connections;
DROP TABLE IF EXISTS admin_destination_capabilities;
DROP TABLE IF EXISTS admin_destination_health_events;
DROP TABLE IF EXISTS admin_external_token_refresh_runs;
DROP TABLE IF EXISTS admin_external_token_refresh_tenant_runs;
DROP TABLE IF EXISTS admin_invitation_enrollments;
DROP TABLE IF EXISTS admin_invitation_groups;
DROP TABLE IF EXISTS admin_logging_critical_policies;
DROP TABLE IF EXISTS admin_logging_sensitive_detail_policies;
DROP TABLE IF EXISTS admin_login_attempts;
DROP TABLE IF EXISTS admin_machine_credential_permissions;
DROP TABLE IF EXISTS admin_machine_credential_tenant_scopes;
DROP TABLE IF EXISTS admin_machine_principal_permissions;
DROP TABLE IF EXISTS admin_machine_principal_tenant_scopes;
DROP TABLE IF EXISTS admin_machine_resource_scopes;
DROP TABLE IF EXISTS admin_notice_dismissals;
DROP TABLE IF EXISTS admin_notice_preferences;
DROP TABLE IF EXISTS admin_passkeys;
DROP TABLE IF EXISTS admin_rebac_definitions;
DROP TABLE IF EXISTS admin_second_factors;
DROP TABLE IF EXISTS admin_storage_destination_usages;
DROP TABLE IF EXISTS admin_storage_destinations;
DROP TABLE IF EXISTS agent_baseline_exceptions;
DROP TABLE IF EXISTS agent_baselines;
DROP TABLE IF EXISTS agent_bulk_plans;
DROP TABLE IF EXISTS agent_configuration_plan_steps;
DROP TABLE IF EXISTS agent_configuration_plans;
DROP TABLE IF EXISTS agent_configuration_templates;
DROP TABLE IF EXISTS agent_consents;
DROP TABLE IF EXISTS agent_elevation_challenges;
DROP TABLE IF EXISTS agent_management_executions;
DROP TABLE IF EXISTS agent_plan_confirmations;
DROP TABLE IF EXISTS agent_scope_policies;
DROP TABLE IF EXISTS agent_scope_policy_versions;
DROP TABLE IF EXISTS agent_task_set_versions;
DROP TABLE IF EXISTS agent_task_sets;
DROP TABLE IF EXISTS agent_template_copies;
DROP TABLE IF EXISTS approval_request_approvals;
DROP TABLE IF EXISTS authentication_method_profiles;
DROP TABLE IF EXISTS authrim_runtime_probes;
DROP TABLE IF EXISTS blind_index_rotation_jobs;
DROP TABLE IF EXISTS federation_metadata_refresh_jobs;
DROP TABLE IF EXISTS federation_metadata_validation_events;
DROP TABLE IF EXISTS idempotency_records;
DROP TABLE IF EXISTS identifier_replacement_scheduler_state;
DROP TABLE IF EXISTS identity_mapping_level_history;
DROP TABLE IF EXISTS internal_notification_delivery_attempts;
DROP TABLE IF EXISTS internal_notification_delivery_routes;
DROP TABLE IF EXISTS log_archive_cold_batches;
DROP TABLE IF EXISTS log_archive_cold_day_markers;
DROP TABLE IF EXISTS log_archive_cold_sweeps;
DROP TABLE IF EXISTS log_chunk_manifests;
DROP TABLE IF EXISTS log_iceberg_backup_seen;
DROP TABLE IF EXISTS log_iceberg_erasure_artifacts;
DROP TABLE IF EXISTS log_iceberg_event_receipts;
DROP TABLE IF EXISTS log_iceberg_export_batches;
DROP TABLE IF EXISTS log_iceberg_publications;
DROP TABLE IF EXISTS log_iceberg_read_watermarks;
DROP TABLE IF EXISTS log_iceberg_record_parts;
DROP TABLE IF EXISTS log_iceberg_restore_activations;
DROP TABLE IF EXISTS log_iceberg_restore_holds;
DROP TABLE IF EXISTS log_iceberg_retention_artifacts;
DROP TABLE IF EXISTS log_iceberg_retention_jobs;
DROP TABLE IF EXISTS log_iceberg_subject_erasures;
DROP TABLE IF EXISTS log_sign_in_attempt_receipts;
DROP TABLE IF EXISTS logging_catalog_repair_jobs;
DROP TABLE IF EXISTS logging_delivery_event_aggregates;
DROP TABLE IF EXISTS logging_destination_override_history;
DROP TABLE IF EXISTS logging_destination_overrides;
DROP TABLE IF EXISTS logging_dlq_items;
DROP TABLE IF EXISTS logging_export_jobs;
DROP TABLE IF EXISTS logging_fallback_policies;
DROP TABLE IF EXISTS logging_message_export_builds;
DROP TABLE IF EXISTS logging_message_idempotency_keys;
DROP TABLE IF EXISTS logging_message_repair_findings;
DROP TABLE IF EXISTS logging_policy_snapshots;
DROP TABLE IF EXISTS logging_quota_evaluations;
DROP TABLE IF EXISTS logging_quota_policies;
DROP TABLE IF EXISTS login_ui_themes;
DROP TABLE IF EXISTS mapping_activation_leases;
DROP TABLE IF EXISTS object_catalog_objects;
DROP TABLE IF EXISTS operational_notification_states;
DROP TABLE IF EXISTS platform_authentication_method_profiles;
DROP TABLE IF EXISTS platform_launcher_tenants;
DROP TABLE IF EXISTS platform_session_profiles;
DROP TABLE IF EXISTS platform_settings_documents;
DROP TABLE IF EXISTS projection_jobs;
DROP TABLE IF EXISTS projection_outbox;
DROP TABLE IF EXISTS provider_reprojection_jobs;
DROP TABLE IF EXISTS provider_reprojection_tenant_state;
DROP TABLE IF EXISTS replay_jobs;
DROP TABLE IF EXISTS rewrap_jobs;
DROP TABLE IF EXISTS scheduled_task_leases;
DROP TABLE IF EXISTS sensitive_detail_chunk_index;
DROP TABLE IF EXISTS session_profiles;
DROP TABLE IF EXISTS settings_legacy_import_state;
DROP TABLE IF EXISTS storage_destination_assignments;
DROP TABLE IF EXISTS tenant_database_active_pointers;
DROP TABLE IF EXISTS tenant_database_probe_results;
DROP TABLE IF EXISTS tenant_database_stats;
DROP TABLE IF EXISTS tenant_placement_migration_jobs;
DROP TABLE IF EXISTS tenant_provisioning_operation_steps;
DROP TABLE IF EXISTS tenant_provisioning_operations;
DROP TABLE IF EXISTS tenant_runtime_cache_generations;
DROP TABLE IF EXISTS tenant_settings_documents;

-- 3. Drop the 25 existing target-named tables that are rebuilt below.
DROP TABLE IF EXISTS admin_agent_grants;
DROP TABLE IF EXISTS admin_audit_log;
DROP TABLE IF EXISTS admin_destinations;
DROP TABLE IF EXISTS admin_invitations;
DROP TABLE IF EXISTS admin_jobs;
DROP TABLE IF EXISTS admin_machine_credentials;
DROP TABLE IF EXISTS admin_machine_principals;
DROP TABLE IF EXISTS admin_notice_channels;
DROP TABLE IF EXISTS admin_notice_deliveries;
DROP TABLE IF EXISTS admin_policies;
DROP TABLE IF EXISTS agent_baseline_assignments;
DROP TABLE IF EXISTS agent_bulk_tenant_executions;
DROP TABLE IF EXISTS approval_requests;
DROP TABLE IF EXISTS internal_notification_events;
DROP TABLE IF EXISTS log_chunk_record_index;
DROP TABLE IF EXISTS log_iceberg_outbox;
DROP TABLE IF EXISTS log_iceberg_records;
DROP TABLE IF EXISTS log_object_catalog;
DROP TABLE IF EXISTS logging_delivery_events;
DROP TABLE IF EXISTS logging_message_jobs;
DROP TABLE IF EXISTS logging_usage_aggregates;
DROP TABLE IF EXISTS object_catalog;
DROP TABLE IF EXISTS platform_launchers;
DROP TABLE IF EXISTS tenant_database_registry;
DROP TABLE IF EXISTS tenant_runtime_registry_snapshots;

-- =============================================================================
-- 4. Consolidated & Rebuilt Tables (40 tables)
-- =============================================================================

-- 4.1 Admin credentials (merges admin_passkeys + admin_second_factors)
CREATE TABLE admin_credentials (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  factor_role TEXT NOT NULL CHECK (
    factor_role IN (
      'primary_passkey',
      'second_factor_webauthn',
      'second_factor_keyring',
      'second_factor_totp'
    )
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  credential_id TEXT,
  holder_jkt TEXT,
  public_key TEXT,
  counter INTEGER NOT NULL DEFAULT 0,
  totp_secret_encrypted TEXT,
  secret_key_version INTEGER,
  last_used_time_step INTEGER,
  backup_codes_json TEXT CHECK (
    backup_codes_json IS NULL OR (json_valid(backup_codes_json) AND json_type(backup_codes_json) = 'array')
  ),
  backup_eligible INTEGER CHECK (backup_eligible IS NULL OR backup_eligible IN (0, 1)),
  backup_state INTEGER CHECK (backup_state IS NULL OR backup_state IN (0, 1)),
  device_name TEXT,
  transports_json TEXT CHECK (
    transports_json IS NULL OR (json_valid(transports_json) AND json_type(transports_json) = 'array')
  ),
  attestation_type TEXT,
  aaguid TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  CHECK (
    (
      factor_role IN ('primary_passkey', 'second_factor_webauthn')
      AND credential_id IS NOT NULL
      AND public_key IS NOT NULL
      AND holder_jkt IS NULL
      AND totp_secret_encrypted IS NULL
    )
    OR (
      factor_role = 'second_factor_keyring'
      AND holder_jkt IS NOT NULL
      AND credential_id IS NULL
      AND totp_secret_encrypted IS NULL
    )
    OR (
      factor_role = 'second_factor_totp'
      AND totp_secret_encrypted IS NOT NULL
      AND secret_key_version IS NOT NULL
      AND credential_id IS NULL
      AND holder_jkt IS NULL
    )
  ),
  CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL)
    OR (status IN ('pending', 'active') AND revoked_at IS NULL)
  )
);

CREATE UNIQUE INDEX idx_admin_credentials_credential_id
  ON admin_credentials(credential_id)
  WHERE credential_id IS NOT NULL;
CREATE UNIQUE INDEX idx_admin_credentials_holder_jkt
  ON admin_credentials(holder_jkt)
  WHERE holder_jkt IS NOT NULL;
CREATE UNIQUE INDEX idx_admin_credentials_active_totp
  ON admin_credentials(admin_user_id)
  WHERE factor_role = 'second_factor_totp' AND status = 'active';
CREATE INDEX idx_admin_credentials_user_role
  ON admin_credentials(admin_user_id, factor_role, status, created_at);

-- 4.2 Admin invitations (merges admin_invitations + admin_invitation_groups + admin_invitation_enrollments)
CREATE TABLE admin_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  admin_user_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  pending_email_key TEXT,
  name TEXT,
  code_hash TEXT NOT NULL,
  code_delivery TEXT NOT NULL DEFAULT 'email' CHECK (code_delivery IN ('email', 'response')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  admin_role_id TEXT NOT NULL,
  admin_role_name TEXT NOT NULL,
  admin_role_display_name TEXT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'tenant')),
  scope_id TEXT,
  role_expires_at INTEGER,
  ip_restriction_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ip_restriction_enabled IN (0, 1)),
  allowed_ip_ranges_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(allowed_ip_ranges_json) AND json_type(allowed_ip_ranges_json) = 'array'),
  groups_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(groups_json) AND json_type(groups_json) = 'array'),
  enrollment_token_hash TEXT,
  enrollment_phase TEXT CHECK (
    enrollment_phase IS NULL OR enrollment_phase IN ('redeemed', 'registration', 'authentication')
  ),
  enrollment_expires_at INTEGER,
  enrollment_json TEXT CHECK (
    enrollment_json IS NULL OR (json_valid(enrollment_json) AND json_type(enrollment_json) = 'object')
  ),
  expires_at INTEGER NOT NULL,
  last_sent_at INTEGER NOT NULL,
  last_delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (last_delivery_status IN ('pending', 'sent', 'failed')),
  last_delivery_error TEXT,
  accepted_at INTEGER,
  accepted_ip TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, pending_email_key),
  CHECK (
    (status = 'pending' AND pending_email_key = email)
    OR (status IN ('accepted', 'revoked', 'expired') AND pending_email_key IS NULL)
  )
);

CREATE UNIQUE INDEX idx_admin_invitations_enrollment_token
  ON admin_invitations(enrollment_token_hash)
  WHERE enrollment_token_hash IS NOT NULL;
CREATE INDEX idx_admin_invitations_code_status
  ON admin_invitations(code_hash, status, expires_at);
CREATE INDEX idx_admin_invitations_tenant_email
  ON admin_invitations(tenant_id, email, status);
CREATE INDEX idx_admin_invitations_tenant_status
  ON admin_invitations(tenant_id, status, created_at);

-- 4.3 Admin notice channels & user preferences (merges admin_notice_channels + admin_notice_preferences)
CREATE TABLE admin_notice_channels (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'channel' CHECK (record_kind IN ('channel', 'user_preference')),
  scope_type TEXT CHECK (scope_type IS NULL OR scope_type IN ('platform', 'tenant')),
  tenant_id TEXT,
  admin_user_id TEXT REFERENCES admin_users(id) ON DELETE CASCADE,
  kind TEXT CHECK (kind IS NULL OR kind IN ('slack', 'email')),
  name TEXT,
  webhook_url_encrypted TEXT,
  webhook_url_hint TEXT,
  min_severity TEXT NOT NULL DEFAULT 'high'
    CHECK (min_severity IN ('critical', 'high', 'caution', 'info')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  preferences_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(preferences_json) AND json_type(preferences_json) = 'object'),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (
      record_kind = 'channel'
      AND admin_user_id IS NULL
      AND kind IS NOT NULL
      AND name IS NOT NULL
      AND (
        (scope_type = 'platform' AND tenant_id IS NULL)
        OR (scope_type = 'tenant' AND tenant_id IS NOT NULL)
      )
    )
    OR (
      record_kind = 'user_preference'
      AND admin_user_id IS NOT NULL
      AND scope_type IS NULL
    )
  )
);

CREATE UNIQUE INDEX ux_admin_notice_channels_user_pref
  ON admin_notice_channels(admin_user_id)
  WHERE record_kind = 'user_preference';
CREATE INDEX idx_admin_notice_channels_scope
  ON admin_notice_channels(record_kind, scope_type, tenant_id, enabled);

-- 4.4 Admin notice deliveries & dismissals (merges admin_notice_deliveries + admin_notice_dismissals)
CREATE TABLE admin_notice_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  notice_id TEXT NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'slack', 'in_app_dismissal')),
  target_id TEXT NOT NULL,
  admin_user_id TEXT REFERENCES admin_users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'sent', 'failed', 'dead_letter', 'skipped', 'dismissed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  lease_token TEXT,
  last_error TEXT,
  dismissed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (notice_id, channel, target_id)
);

CREATE INDEX idx_admin_notice_deliveries_due
  ON admin_notice_deliveries(next_attempt_at, id)
  WHERE status IN ('queued', 'failed');
CREATE INDEX idx_admin_notice_deliveries_admin_user
  ON admin_notice_deliveries(admin_user_id, channel)
  WHERE admin_user_id IS NOT NULL;
CREATE INDEX idx_admin_notice_deliveries_target
  ON admin_notice_deliveries(target_id);

-- 4.5 Admin policies & ReBAC definitions (merges admin_policies + admin_rebac_definitions)
CREATE TABLE admin_policies (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  policy_kind TEXT NOT NULL DEFAULT 'access_policy'
    CHECK (policy_kind IN ('access_policy', 'rebac_definition')),
  name TEXT NOT NULL,
  display_name TEXT,
  description TEXT,
  effect TEXT NOT NULL DEFAULT 'allow',
  priority INTEGER NOT NULL DEFAULT 0,
  resource_pattern TEXT,
  actions_json TEXT NOT NULL DEFAULT '["*"]'
    CHECK (json_valid(actions_json) AND json_type(actions_json) = 'array'),
  conditions_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(conditions_json) AND json_type(conditions_json) = 'object'),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, policy_kind, name),
  CHECK (policy_kind = 'rebac_definition' OR resource_pattern IS NOT NULL)
);

CREATE INDEX idx_admin_policies_tenant_kind
  ON admin_policies(tenant_id, policy_kind, is_active, priority);

-- 4.6 Admin user attributes & values (merges admin_attributes + admin_attribute_values)
CREATE TABLE admin_user_attributes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  record_kind TEXT NOT NULL CHECK (record_kind IN ('definition', 'assignment')),
  name TEXT,
  display_name TEXT,
  description TEXT,
  attribute_type TEXT DEFAULT 'string',
  allowed_values_json TEXT CHECK (
    allowed_values_json IS NULL
    OR (json_valid(allowed_values_json) AND json_type(allowed_values_json) = 'array')
  ),
  min_value INTEGER,
  max_value INTEGER,
  regex_pattern TEXT,
  is_required INTEGER NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  is_multi_valued INTEGER NOT NULL DEFAULT 0 CHECK (is_multi_valued IN (0, 1)),
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  admin_user_id TEXT REFERENCES admin_users(id) ON DELETE CASCADE,
  admin_attribute_id TEXT REFERENCES admin_user_attributes(id),
  attribute_value TEXT,
  value_index INTEGER DEFAULT 0,
  source TEXT DEFAULT 'manual',
  expires_at INTEGER,
  assigned_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (record_kind = 'definition' AND name IS NOT NULL AND admin_user_id IS NULL AND admin_attribute_id IS NULL)
    OR (record_kind = 'assignment' AND admin_user_id IS NOT NULL AND admin_attribute_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_admin_user_attributes_def_name
  ON admin_user_attributes(tenant_id, name)
  WHERE record_kind = 'definition';
CREATE UNIQUE INDEX ux_admin_user_attributes_val
  ON admin_user_attributes(admin_user_id, admin_attribute_id, value_index)
  WHERE record_kind = 'assignment';
CREATE INDEX idx_admin_user_attributes_user
  ON admin_user_attributes(admin_user_id, expires_at)
  WHERE record_kind = 'assignment';
CREATE INDEX idx_admin_user_attributes_attr
  ON admin_user_attributes(admin_attribute_id)
  WHERE record_kind = 'assignment';

-- 4.7 Admin audit log (merges admin_audit_log + admin_audit_receipts + admin_login_attempts + federation_metadata_validation_events)
CREATE TABLE admin_audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  event_kind TEXT NOT NULL DEFAULT 'audit'
    CHECK (event_kind IN ('audit', 'receipt', 'login_attempt', 'federation_validation')),
  admin_user_id TEXT,
  admin_email TEXT,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  result TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  ip_address TEXT,
  user_agent TEXT,
  request_id TEXT,
  session_id TEXT,
  before_json TEXT,
  after_json TEXT,
  metadata_json TEXT,
  receipt_hmac TEXT CHECK (receipt_hmac IS NULL OR length(receipt_hmac) = 64),
  detail_object_catalog_id TEXT,
  actor_type TEXT,
  actor_sub TEXT,
  actor_mode TEXT,
  actor_assurance TEXT,
  token_binding TEXT,
  act_client_id TEXT,
  act_principal_id TEXT,
  grant_id TEXT,
  elevation_id TEXT,
  mcp_tool TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_admin_audit_log_tenant_kind_created
  ON admin_audit_log(tenant_id, event_kind, created_at);
CREATE INDEX idx_admin_audit_log_login_email
  ON admin_audit_log(tenant_id, admin_email, created_at)
  WHERE event_kind = 'login_attempt';
CREATE INDEX idx_admin_audit_log_login_ip
  ON admin_audit_log(ip_address, created_at)
  WHERE event_kind = 'login_attempt';
CREATE INDEX idx_admin_audit_log_resource
  ON admin_audit_log(tenant_id, resource_type, resource_id, created_at);
CREATE INDEX idx_admin_audit_log_actor
  ON admin_audit_log(tenant_id, actor_type, created_at);
CREATE INDEX idx_admin_audit_log_grant
  ON admin_audit_log(grant_id, created_at)
  WHERE grant_id IS NOT NULL;
CREATE INDEX idx_admin_audit_log_detail_catalog
  ON admin_audit_log(detail_object_catalog_id)
  WHERE detail_object_catalog_id IS NOT NULL;
CREATE INDEX idx_admin_audit_log_request
  ON admin_audit_log(request_id)
  WHERE request_id IS NOT NULL;

-- 4.8 Admin config history (merges identity_mapping_level_history + logging_destination_override_history)
CREATE TABLE admin_config_history (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'platform',
  resource_type TEXT NOT NULL
    CHECK (resource_type IN ('identity_mapping_level', 'logging_destination_override')),
  resource_id TEXT NOT NULL,
  tier_or_scope TEXT,
  client_id TEXT,
  log_type TEXT,
  plane TEXT,
  before_json TEXT,
  after_json TEXT,
  previous_version INTEGER,
  next_version INTEGER,
  source_version TEXT,
  actor_id TEXT,
  actor_type TEXT,
  via TEXT,
  bulk_id TEXT,
  change_reason TEXT,
  status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('pending', 'committed', 'aborted')),
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  committed_at INTEGER,
  last_reconciled_at INTEGER NOT NULL DEFAULT 0,
  receipt_acknowledged_at INTEGER
);

CREATE INDEX idx_admin_config_history_lookup
  ON admin_config_history(tenant_id, resource_type, tier_or_scope, client_id, status, created_at, id);
CREATE INDEX idx_admin_config_history_pending
  ON admin_config_history(status, resource_type, last_reconciled_at, created_at, id)
  WHERE status = 'pending';
CREATE INDEX idx_admin_config_history_resource
  ON admin_config_history(resource_type, resource_id, created_at);

-- 4.9 Admin coordination state
CREATE TABLE admin_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (
    namespace IN (
      'shard_metadata',
      'runtime_probe',
      'audit_coverage',
      'identifier_scheduler',
      'log_cold_day_marker',
      'iceberg_watermark',
      'mapping_activation_lease',
      'operational_notification',
      'scheduled_task_lease',
      'runtime_cache_generation',
      'settings_legacy_import'
    )
  ),
  state_key TEXT NOT NULL,
  status TEXT,
  epoch_or_version INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT,
  value_json TEXT CHECK (
    value_json IS NULL OR (json_valid(value_json) AND json_type(value_json) = 'object')
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);

CREATE INDEX idx_admin_coordination_state_ns_status
  ON admin_coordination_state(namespace, status, updated_at);
CREATE INDEX idx_admin_coordination_state_scope_ns
  ON admin_coordination_state(scope_id, namespace, updated_at, state_key);
CREATE INDEX idx_admin_coordination_state_correlation
  ON admin_coordination_state(correlation_id, status)
  WHERE correlation_id IS NOT NULL;

-- 4.10 Admin idempotency records (merges idempotency_records + logging_message_idempotency_keys)
CREATE TABLE admin_idempotency_records (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  scope_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'api' CHECK (record_kind IN ('api', 'logging_message')),
  request_hash TEXT NOT NULL,
  response_ref TEXT,
  message_job_id TEXT,
  job_kind TEXT,
  lane TEXT,
  criticality TEXT,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, scope_key, idempotency_key)
);

CREATE INDEX idx_admin_idempotency_records_expires
  ON admin_idempotency_records(status, expires_at);
CREATE INDEX idx_admin_idempotency_records_job
  ON admin_idempotency_records(message_job_id)
  WHERE message_job_id IS NOT NULL;

-- 4.11 Object catalog (merges object_catalog + object_catalog_objects)
CREATE TABLE object_catalog (
  id TEXT PRIMARY KEY NOT NULL,
  public_artifact_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  object_class TEXT NOT NULL CHECK (
    object_class IN (
      'admin_audit_detail',
      'event_log_detail',
      'pii_log_values',
      'webhook_delivery_payload',
      'operational_log_detail',
      'user_export',
      'user_import_input',
      'user_import_result',
      'admin_job_result',
      'directory_auth_evidence_export',
      'directory_auth_support_bundle',
      'approval_transport_detail',
      'dr_bundle'
    )
  ),
  primary_bucket_binding TEXT,
  primary_object_key TEXT,
  representations_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(representations_json) AND json_type(representations_json) = 'array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE INDEX idx_object_catalog_tenant_class
  ON object_catalog(tenant_id, object_class, created_at);
CREATE INDEX idx_object_catalog_primary_object
  ON object_catalog(primary_bucket_binding, primary_object_key)
  WHERE primary_object_key IS NOT NULL;

-- 4.12 Approval requests (merges approval_requests + approval_request_approvals)
CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY NOT NULL,
  public_request_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  investigation_id TEXT NOT NULL,
  requester_subject_type TEXT NOT NULL CHECK (
    requester_subject_type IN ('admin_user', 'end_user', 'customer_delegate', 'service_principal')
  ),
  requester_subject_id TEXT NOT NULL,
  target_subject_type TEXT NOT NULL CHECK (
    target_subject_type IN ('user', 'artifact', 'service_resource', 'tenant_resource')
  ),
  target_subject_id TEXT NOT NULL,
  request_surface TEXT NOT NULL,
  requested_action TEXT NOT NULL,
  redaction_level TEXT NOT NULL CHECK (redaction_level IN ('summary_only', 'masked', 'raw')),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'partially_approved', 'approved', 'denied', 'expired', 'cancelled')
  ),
  scope_canonical TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason_note TEXT,
  reference_system TEXT,
  reference_value TEXT,
  reference_url TEXT,
  ticket_reference_system TEXT,
  ticket_reference_value TEXT,
  ticket_reference_url TEXT,
  reuse_scope TEXT NOT NULL DEFAULT 'request' CHECK (reuse_scope IN ('request', 'case')),
  policy_preset TEXT NOT NULL,
  partial_access_allowed INTEGER NOT NULL DEFAULT 0 CHECK (partial_access_allowed IN (0, 1)),
  approvals_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(approvals_json) AND json_type(approvals_json) = 'array'),
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  detail_object_catalog_id TEXT REFERENCES object_catalog(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_approval_requests_tenant_status
  ON approval_requests(tenant_id, status, requested_at);
CREATE INDEX idx_approval_requests_requester
  ON approval_requests(requester_subject_type, requester_subject_id, requested_at);
CREATE INDEX idx_approval_requests_expires
  ON approval_requests(status, expires_at);

-- 4.13 Admin machine principals (merges admin_machine_principals + permissions/tenant_scopes/resource_scopes)
CREATE TABLE admin_machine_principals (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  principal_type TEXT NOT NULL CHECK (
    principal_type IN (
      'setup_tool',
      'admin_ui_bff',
      'automation',
      'ci',
      'mcp_server',
      'ai_agent',
      'internal_service',
      'integration'
    )
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
  default_audience TEXT NOT NULL DEFAULT 'authrim:admin-api',
  token_ttl_seconds INTEGER NOT NULL DEFAULT 600
    CHECK (token_ttl_seconds > 0 AND token_ttl_seconds <= 900),
  permissions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array'),
  tenant_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(tenant_scopes_json) AND json_type(tenant_scopes_json) = 'array'),
  resource_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(resource_scopes_json) AND json_type(resource_scopes_json) = 'array'),
  created_by_actor_type TEXT,
  created_by_actor_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_at INTEGER,
  disabled_by_actor_type TEXT,
  disabled_by_actor_id TEXT
);

CREATE INDEX idx_admin_machine_principals_type_status
  ON admin_machine_principals(principal_type, status);

-- 4.14 Admin machine credentials (merges admin_machine_credentials + permissions/tenant_scopes/resource_scopes)
CREATE TABLE admin_machine_credentials (
  id TEXT PRIMARY KEY NOT NULL,
  principal_id TEXT NOT NULL REFERENCES admin_machine_principals(id) ON DELETE CASCADE,
  kid TEXT NOT NULL,
  public_jwk_json TEXT NOT NULL,
  alg TEXT NOT NULL CHECK (alg IN ('ES256', 'PS256', 'RS256')),
  display_name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'rotating', 'revoked', 'expired')),
  permissions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array'),
  tenant_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(tenant_scopes_json) AND json_type(tenant_scopes_json) = 'array'),
  resource_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(resource_scopes_json) AND json_type(resource_scopes_json) = 'array'),
  not_before INTEGER,
  expires_at INTEGER,
  last_used_at INTEGER,
  last_used_ip TEXT,
  last_used_user_agent TEXT,
  created_by_actor_type TEXT,
  created_by_actor_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by_actor_type TEXT,
  revoked_by_actor_id TEXT,
  revoke_reason TEXT,
  UNIQUE (principal_id, kid)
);

CREATE INDEX idx_admin_machine_credentials_principal_status
  ON admin_machine_credentials(principal_id, status);

-- 4.15 Admin agent grants (KEEP table rebuilt trigger-free & without SQLite GLOB)
CREATE TABLE admin_agent_grants (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  machine_principal_id TEXT REFERENCES admin_machine_principals(id),
  grantor_id TEXT NOT NULL REFERENCES admin_users(id),
  delegator_id TEXT NOT NULL REFERENCES admin_users(id),
  permissions TEXT NOT NULL,
  task_sets TEXT,
  task_set_id TEXT,
  task_set_version INTEGER,
  resolved_tools TEXT,
  scope_policy_id TEXT,
  scope_policy_version INTEGER,
  scope_overrides TEXT,
  resolved_scope_constraints TEXT,
  access_snapshot_hash TEXT,
  scopes TEXT NOT NULL,
  authorization_details TEXT,
  delegation_mode TEXT NOT NULL DEFAULT 'user_consent'
    CHECK (delegation_mode IN ('user_consent', 'admin_pre_authorized', 'task_approved')),
  management_mode TEXT NOT NULL DEFAULT 'managed'
    CHECK (management_mode IN ('managed', 'system_managed')),
  purpose TEXT,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  consent_version INTEGER NOT NULL DEFAULT 1 CHECK (consent_version > 0),
  approval_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  active_uniqueness_key TEXT NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  client_metadata_url TEXT,
  client_metadata_hash TEXT,
  client_metadata_fetched_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  last_mutation_id TEXT,
  CHECK (
    (status = 'active' AND active_uniqueness_key = 'active')
    OR (status IN ('suspended', 'revoked') AND active_uniqueness_key = id)
  ),
  CHECK (
    task_set_id IS NOT NULL
    AND length(trim(task_set_id)) > 0
    AND task_set_version IS NOT NULL
    AND task_set_version >= 1
    AND scope_policy_id IS NOT NULL
    AND length(trim(scope_policy_id)) > 0
    AND scope_policy_version IS NOT NULL
    AND scope_policy_version >= 1
    AND resolved_tools IS NOT NULL
    AND json_valid(resolved_tools)
    AND json_type(resolved_tools) = 'array'
    AND resolved_scope_constraints IS NOT NULL
    AND json_valid(resolved_scope_constraints)
    AND json_type(resolved_scope_constraints) = 'object'
    AND access_snapshot_hash IS NOT NULL
    AND length(access_snapshot_hash) = 43
  ),
  CHECK (
    status <> 'active'
    OR (
      expires_at IS NOT NULL
      AND expires_at >= created_at + 3600000
      AND expires_at <= updated_at + 7776000000
    )
  )
);

CREATE UNIQUE INDEX idx_admin_agent_grants_active_unique
  ON admin_agent_grants(tenant_id, delegator_id, client_id, active_uniqueness_key);
CREATE INDEX idx_admin_agent_grants_client
  ON admin_agent_grants(tenant_id, client_id, status);
CREATE INDEX idx_admin_agent_grants_delegator
  ON admin_agent_grants(tenant_id, delegator_id, status);
CREATE INDEX idx_admin_agent_grants_management_mode
  ON admin_agent_grants(tenant_id, management_mode, status);
CREATE INDEX idx_admin_agent_grants_principal
  ON admin_agent_grants(machine_principal_id, status);

-- 4.16 Admin event outbox (merges admin_agent_token_revocation_outbox + projection_outbox)
CREATE TABLE admin_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  topic TEXT NOT NULL CHECK (topic IN ('agent.token_revocation', 'identity.projection')),
  event_type TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  grant_id TEXT REFERENCES admin_agent_grants(id),
  grant_generation INTEGER,
  subject_id TEXT,
  payload_json TEXT NOT NULL
    CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'delivered', 'completed', 'dead_lettered', 'dead_letter')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  next_attempt_at INTEGER NOT NULL,
  lock_owner TEXT,
  lock_expires_at INTEGER,
  last_error TEXT,
  completion_transition_id TEXT,
  failure_transition_id TEXT,
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_admin_event_outbox_due
  ON admin_event_outbox(status, topic, next_attempt_at, lock_expires_at);
CREATE INDEX idx_admin_event_outbox_tenant_topic
  ON admin_event_outbox(tenant_id, topic, created_at);
CREATE UNIQUE INDEX idx_admin_event_outbox_completion_transition
  ON admin_event_outbox(completion_transition_id)
  WHERE completion_transition_id IS NOT NULL;
CREATE UNIQUE INDEX idx_admin_event_outbox_failure_transition
  ON admin_event_outbox(failure_transition_id)
  WHERE failure_transition_id IS NOT NULL;

-- 4.17 Agent policy definitions (merges agent_scope_policies + agent_task_sets + agent_baselines + agent_configuration_templates + agent_template_copies)
CREATE TABLE agent_policy_definitions (
  id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  policy_kind TEXT NOT NULL CHECK (
    policy_kind IN ('scope_policy', 'task_set', 'baseline', 'template', 'template_copy')
  ),
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  origin_kind TEXT,
  management_mode TEXT NOT NULL DEFAULT 'managed'
    CHECK (management_mode IN ('managed', 'system_managed')),
  status TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  source_template_id TEXT,
  source_template_version INTEGER,
  definition_digest TEXT,
  definition_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
  last_transition_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (policy_kind, id, version)
);

CREATE UNIQUE INDEX ux_agent_policy_defs_singleton_id
  ON agent_policy_definitions(policy_kind, id)
  WHERE policy_kind IN ('scope_policy', 'task_set');
CREATE UNIQUE INDEX ux_agent_policy_defs_name
  ON agent_policy_definitions(tenant_id, policy_kind, name)
  WHERE policy_kind IN ('scope_policy', 'task_set');
CREATE UNIQUE INDEX ux_agent_policy_defs_template_copy
  ON agent_policy_definitions(source_template_id, source_template_version, tenant_id)
  WHERE policy_kind = 'template_copy';
CREATE UNIQUE INDEX ux_agent_policy_defs_transition
  ON agent_policy_definitions(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE INDEX idx_agent_policy_defs_tenant_kind
  ON agent_policy_definitions(tenant_id, policy_kind, status, updated_at);

-- 4.18 Agent policy versions (merges agent_scope_policy_versions + agent_task_set_versions)
CREATE TABLE agent_policy_versions (
  policy_kind TEXT NOT NULL CHECK (policy_kind IN ('scope_policy', 'task_set')),
  policy_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  definition_json TEXT NOT NULL,
  resolved_permissions_json TEXT,
  definition_digest TEXT NOT NULL,
  catalog_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'archived')),
  last_transition_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (policy_kind, policy_id, version)
);

CREATE UNIQUE INDEX ux_agent_policy_versions_transition
  ON agent_policy_versions(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE INDEX idx_agent_policy_versions_tenant
  ON agent_policy_versions(tenant_id, policy_kind, policy_id, status);

-- 4.19 Agent auth sessions (merges admin_agent_mcp_sessions + admin_agent_login_handoffs + agent_elevation_challenges + admin_agent_delegation_jtis)
CREATE TABLE agent_auth_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  session_kind TEXT NOT NULL CHECK (
    session_kind IN ('mcp_session', 'login_handoff', 'elevation_challenge', 'delegation_jti')
  ),
  tenant_id TEXT NOT NULL,
  grant_id TEXT REFERENCES admin_agent_grants(id),
  user_id TEXT REFERENCES admin_users(id),
  machine_principal_id TEXT,
  client_id TEXT,
  actor_sub TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  active_uniqueness_key TEXT,
  code_hash TEXT,
  tool_name TEXT,
  args_hash TEXT,
  approval_request_id TEXT,
  approval_artifact_id TEXT,
  elevation_grant_id TEXT,
  successor_id TEXT REFERENCES agent_auth_sessions(id),
  execution_owner_id TEXT,
  execution_lease_expires_at INTEGER,
  execution_attempt INTEGER NOT NULL DEFAULT 0,
  execution_fence INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_transition_id TEXT,
  payload_purge_at INTEGER,
  payload_purged_at INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  last_active_at INTEGER,
  issued_at INTEGER,
  executing_at INTEGER,
  consumed_at INTEGER,
  terminal_at INTEGER,
  expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_agent_auth_sessions_code_hash
  ON agent_auth_sessions(code_hash)
  WHERE session_kind = 'login_handoff' AND code_hash IS NOT NULL;
CREATE UNIQUE INDEX ux_agent_auth_sessions_transition
  ON agent_auth_sessions(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE UNIQUE INDEX ux_agent_auth_sessions_approval_req
  ON agent_auth_sessions(approval_request_id)
  WHERE approval_request_id IS NOT NULL;
CREATE UNIQUE INDEX ux_agent_auth_sessions_approval_art
  ON agent_auth_sessions(approval_artifact_id)
  WHERE approval_artifact_id IS NOT NULL;
CREATE UNIQUE INDEX ux_agent_auth_sessions_elevation_active
  ON agent_auth_sessions(tenant_id, grant_id, actor_sub, tool_name, args_hash, active_uniqueness_key)
  WHERE session_kind = 'elevation_challenge';
CREATE INDEX idx_agent_auth_sessions_kind_status
  ON agent_auth_sessions(session_kind, status, expires_at);
CREATE INDEX idx_agent_auth_sessions_grant
  ON agent_auth_sessions(grant_id, session_kind, status)
  WHERE grant_id IS NOT NULL;

-- 4.20 Agent baseline assignments & consents (merges agent_baseline_assignments + agent_baseline_exceptions + agent_consents)
CREATE TABLE agent_baseline_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'baseline_assignment'
    CHECK (record_kind IN ('baseline_assignment', 'agent_consent')),
  tenant_id TEXT NOT NULL,
  baseline_id TEXT,
  baseline_version INTEGER,
  source_bulk_plan_id TEXT,
  source_bulk_plan_version INTEGER,
  assigned_by TEXT,
  assigned_at INTEGER,
  last_evaluated_at INTEGER,
  drift_status TEXT CHECK (drift_status IS NULL OR drift_status IN ('in_sync', 'drifted', 'unknown')),
  drift_digest TEXT,
  remediation_bulk_plan_id TEXT,
  remediation_bulk_plan_version INTEGER,
  remediation_drift_digest TEXT,
  remediation_requested_at INTEGER,
  exceptions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(exceptions_json) AND json_type(exceptions_json) = 'array'),
  consent_type TEXT CHECK (consent_type IS NULL OR consent_type IN ('delegation', 'oauth_client')),
  grant_id TEXT REFERENCES admin_agent_grants(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES admin_users(id),
  client_id TEXT,
  consent_version INTEGER,
  scopes_json TEXT,
  granted_at INTEGER,
  revoked_at INTEGER,
  revoked_reason TEXT,
  last_transition_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_agent_baseline_assign_tenant
  ON agent_baseline_assignments(baseline_id, baseline_version, tenant_id)
  WHERE record_kind = 'baseline_assignment';
CREATE UNIQUE INDEX ux_agent_baseline_assign_remediation
  ON agent_baseline_assignments(remediation_bulk_plan_id, remediation_bulk_plan_version)
  WHERE record_kind = 'baseline_assignment' AND remediation_bulk_plan_id IS NOT NULL;
CREATE UNIQUE INDEX ux_agent_baseline_consent
  ON agent_baseline_assignments(grant_id, client_id, consent_type)
  WHERE record_kind = 'agent_consent';
CREATE UNIQUE INDEX ux_agent_baseline_transition
  ON agent_baseline_assignments(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE INDEX idx_agent_baseline_tenant_kind
  ON agent_baseline_assignments(tenant_id, record_kind, updated_at);

-- 4.21 Agent execution plans (merges agent_configuration_plans + steps + confirmations + agent_bulk_plans + agent_management_executions)
CREATE TABLE agent_execution_plans (
  id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  plan_kind TEXT NOT NULL CHECK (plan_kind IN ('configuration', 'bulk', 'management_execution')),
  tenant_id TEXT NOT NULL,
  grant_id TEXT REFERENCES admin_agent_grants(id),
  grant_generation INTEGER,
  consent_version INTEGER,
  actor_sub TEXT,
  client_id TEXT,
  idempotency_key TEXT,
  execution_attempt INTEGER,
  execution_fence INTEGER,
  operation TEXT,
  status TEXT NOT NULL,
  stage TEXT,
  definition_digest TEXT,
  definition_json TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(steps_json) AND json_type(steps_json) = 'array'),
  confirmation_json TEXT,
  execution_result_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
  applied_step_count INTEGER NOT NULL DEFAULT 0,
  current_wave INTEGER NOT NULL DEFAULT 0,
  succeeded_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  indeterminate_count INTEGER NOT NULL DEFAULT 0,
  revocation_outbox_id TEXT,
  last_transition_id TEXT,
  lease_expires_at INTEGER,
  expires_at INTEGER,
  payload_purge_at INTEGER,
  payload_purged_at INTEGER,
  cancelled_at INTEGER,
  cancelled_by TEXT,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE UNIQUE INDEX ux_agent_exec_plans_mgmt_idem
  ON agent_execution_plans(tenant_id, idempotency_key, execution_attempt, execution_fence)
  WHERE plan_kind = 'management_execution';
CREATE UNIQUE INDEX ux_agent_exec_plans_transition
  ON agent_execution_plans(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE INDEX idx_agent_exec_plans_tenant_kind
  ON agent_execution_plans(tenant_id, plan_kind, status, updated_at);
CREATE INDEX idx_agent_exec_plans_purge
  ON agent_execution_plans(payload_purge_at, payload_purged_at)
  WHERE payload_purge_at IS NOT NULL AND payload_purged_at IS NULL;

-- 4.22 Agent bulk tenant executions (KEEP table rebuilt with FK -> agent_execution_plans(id, version))
CREATE TABLE agent_bulk_tenant_executions (
  id TEXT PRIMARY KEY NOT NULL,
  bulk_plan_id TEXT NOT NULL,
  bulk_plan_version INTEGER NOT NULL,
  target_tenant_id TEXT NOT NULL,
  target_sequence INTEGER NOT NULL CHECK (target_sequence >= 0),
  is_canary INTEGER NOT NULL CHECK (is_canary IN (0, 1)),
  wave_number INTEGER CHECK (wave_number IS NULL OR wave_number >= 1),
  stage TEXT NOT NULL CHECK (stage IN ('validate', 'apply', 'verify')),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'indeterminate')),
  plan_digest TEXT NOT NULL,
  child_capability_digest TEXT,
  child_capability_expires_at INTEGER,
  precondition_snapshot_digest TEXT,
  execution_attempt INTEGER NOT NULL DEFAULT 0 CHECK (execution_attempt >= 0),
  execution_fence INTEGER NOT NULL DEFAULT 0 CHECK (execution_fence >= 0),
  execution_owner_id TEXT,
  execution_lease_expires_at INTEGER,
  idempotency_key TEXT NOT NULL,
  result_json TEXT,
  result_digest TEXT,
  failure_kind TEXT,
  last_transition_id TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (bulk_plan_id, bulk_plan_version, target_tenant_id),
  UNIQUE (bulk_plan_id, bulk_plan_version, target_sequence),
  FOREIGN KEY (bulk_plan_id, bulk_plan_version) REFERENCES agent_execution_plans(id, version)
);

CREATE INDEX idx_agent_bulk_children_capability
  ON agent_bulk_tenant_executions(
    bulk_plan_id, bulk_plan_version, target_tenant_id,
    execution_attempt, execution_fence, child_capability_digest
  );
CREATE INDEX idx_agent_bulk_tenant_claim
  ON agent_bulk_tenant_executions(bulk_plan_id, bulk_plan_version, status, is_canary, wave_number);
CREATE INDEX idx_agent_bulk_tenant_lease
  ON agent_bulk_tenant_executions(status, execution_lease_expires_at);
CREATE UNIQUE INDEX idx_agent_bulk_tenant_transition
  ON agent_bulk_tenant_executions(last_transition_id)
  WHERE last_transition_id IS NOT NULL;

-- 4.23 Admin destinations (merges admin_destinations + capabilities + health_events + logging_destination_overrides)
CREATE TABLE admin_destinations (
  id TEXT PRIMARY KEY NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'shared')),
  scope_id TEXT NOT NULL,
  destination_kind TEXT NOT NULL CHECK (
    destination_kind IN ('object_storage', 'http_sink', 'external_collector', 'database', 'custom')
  ),
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  lifecycle_status TEXT NOT NULL DEFAULT 'active'
    CHECK (lifecycle_status IN ('active', 'disabled', 'deleted')),
  health_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'failing', 'unreachable')),
  rotation_status TEXT NOT NULL DEFAULT 'none'
    CHECK (rotation_status IN ('none', 'testing', 'ready', 'active', 'retiring', 'failed')),
  provider_config TEXT NOT NULL DEFAULT '{}',
  capabilities_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(capabilities_json) AND json_type(capabilities_json) = 'object'),
  latest_health_json TEXT CHECK (
    latest_health_json IS NULL
    OR (json_valid(latest_health_json) AND json_type(latest_health_json) = 'object')
  ),
  health_events_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(health_events_json) AND json_type(health_events_json) = 'array'),
  overrides_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(overrides_json) AND json_type(overrides_json) = 'array'),
  credential_ref TEXT,
  credential_version INTEGER NOT NULL DEFAULT 0,
  next_credential_ref TEXT,
  next_credential_version INTEGER,
  previous_credential_ref TEXT,
  previous_credential_retire_after INTEGER,
  allowed_tenant_ids TEXT,
  allowed_log_types TEXT,
  allowed_planes TEXT,
  region TEXT,
  critical_allowed INTEGER NOT NULL DEFAULT 0 CHECK (critical_allowed IN (0, 1)),
  default_fallback_eligible INTEGER NOT NULL DEFAULT 0 CHECK (default_fallback_eligible IN (0, 1)),
  retention_days INTEGER,
  encryption_mode TEXT NOT NULL DEFAULT 'platform_managed'
    CHECK (encryption_mode IN ('platform_managed', 'external_managed', 'none')),
  last_health_check_at INTEGER,
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX idx_admin_destinations_scope_status
  ON admin_destinations(scope_type, scope_id, lifecycle_status);
CREATE INDEX idx_admin_destinations_scope_name
  ON admin_destinations(scope_type, scope_id, name, deleted_at);
CREATE INDEX idx_admin_destinations_kind_provider
  ON admin_destinations(destination_kind, provider);
CREATE INDEX idx_admin_destinations_health
  ON admin_destinations(health_status, last_health_check_at);

-- 4.24 Storage destinations (merges admin_storage_destinations + usages + storage_destination_assignments)
CREATE TABLE storage_destinations (
  id TEXT PRIMARY KEY NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant', 'platform')),
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  provider TEXT NOT NULL
    CHECK (provider IN ('r2', 's3', 'aws_s3', 'azure_blob', 'local', 'sftp', 'custom')),
  config_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(config_json) AND json_type(config_json) = 'object'),
  credential_encrypted TEXT,
  credential_key_version INTEGER,
  credential_updated_at INTEGER,
  credential_updated_by TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  usages_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(usages_json) AND json_type(usages_json) = 'array'),
  assignments_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(assignments_json) AND json_type(assignments_json) = 'array'),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_type, scope_id, name)
);

CREATE INDEX idx_storage_destinations_scope_active
  ON storage_destinations(scope_type, scope_id, is_active, status);

-- 4.25 External database connections (merges admin_database_connections + admin_database_connection_usages)
CREATE TABLE external_database_connections (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  provider TEXT NOT NULL
    CHECK (provider IN ('d1', 'hyperdrive', 'postgres', 'postgresql', 'dsql', 'mysql', 'custom')),
  config_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(config_json) AND json_type(config_json) = 'object'),
  credential_encrypted TEXT,
  credential_key_version INTEGER,
  credential_updated_at INTEGER,
  credential_updated_by TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  usages_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(usages_json) AND json_type(usages_json) = 'array'),
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_external_db_connections_provider_status
  ON external_database_connections(provider, status, is_active);

-- 4.26 Tenant database registry (merges registry + active_pointers + probe_results + stats; worker_shard -> compute_shard)
CREATE TABLE tenant_database_registry (
  tenant_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('tenant_core', 'tenant_pii', 'tenant_audit', 'tenant_custom')),
  generation INTEGER NOT NULL DEFAULT 1,
  shard_group TEXT NOT NULL DEFAULT 'default',
  shard_index INTEGER NOT NULL DEFAULT 0,
  is_active_pointer INTEGER NOT NULL DEFAULT 0 CHECK (is_active_pointer IN (0, 1)),
  pointer_status TEXT CHECK (
    pointer_status IS NULL OR pointer_status IN ('active', 'degraded_pending_snapshot', 'disabled')
  ),
  runtime_generation INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL
    CHECK (provider IN ('d1', 'hyperdrive', 'postgres', 'postgresql', 'dsql', 'mysql', 'custom')),
  database_id TEXT,
  database_name TEXT,
  binding_ref TEXT,
  connection_ref TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (
    status IN (
      'requested',
      'provisioning',
      'ready',
      'active',
      'degraded',
      'degraded_pending_snapshot',
      'restored_pending',
      'failed',
      'disabled',
      'retired',
      'deleting',
      'deleted'
    )
  ),
  shard_count INTEGER NOT NULL DEFAULT 1,
  shard_key_strategy TEXT NOT NULL DEFAULT 'none',
  compute_shard TEXT,
  deployment_target TEXT,
  region_hint TEXT,
  jurisdiction TEXT,
  signature TEXT,
  signature_key_id TEXT,
  warning_state TEXT NOT NULL DEFAULT 'ok'
    CHECK (warning_state IN ('ok', 'warning', 'strong_warning')),
  latest_stats_json TEXT,
  latest_probe_json TEXT,
  metadata_json TEXT,
  created_by TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, role, generation, shard_group, shard_index)
);

CREATE UNIQUE INDEX ux_tenant_database_registry_active_pointer
  ON tenant_database_registry(tenant_id, role, shard_group)
  WHERE is_active_pointer = 1;
CREATE INDEX idx_tenant_database_registry_status
  ON tenant_database_registry(status, provider, role);
CREATE INDEX idx_tenant_database_registry_connection
  ON tenant_database_registry(connection_ref)
  WHERE connection_ref IS NOT NULL;

-- 4.27 Tenant runtime registry snapshots (KEEP table rebuilt with multi-cloud backend_provider CHECK)
CREATE TABLE tenant_runtime_registry_snapshots (
  tenant_id TEXT NOT NULL,
  snapshot_scope TEXT NOT NULL DEFAULT 'tenant'
    CHECK (snapshot_scope IN ('tenant', 'deployment_target')),
  deployment_target TEXT NOT NULL DEFAULT 'default',
  runtime_generation INTEGER NOT NULL CHECK (runtime_generation >= 1),
  backend_provider TEXT NOT NULL
    CHECK (backend_provider IN ('d1', 'postgresql', 'postgres', 'dsql', 'external')),
  placement_policy TEXT NOT NULL
    CHECK (placement_policy IN ('shared_pool', 'tenant_exclusive')),
  placement_policy_generation INTEGER NOT NULL CHECK (placement_policy_generation >= 1),
  snapshot_version INTEGER NOT NULL DEFAULT 3 CHECK (snapshot_version >= 3),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded', 'expired', 'invalid')),
  object_ref TEXT,
  published_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  signature TEXT,
  signature_key_id TEXT,
  metadata_json TEXT,
  PRIMARY KEY (tenant_id, snapshot_scope, deployment_target, runtime_generation)
);

CREATE INDEX idx_tenant_runtime_registry_snapshots_active
  ON tenant_runtime_registry_snapshots(status, expires_at, backend_provider, placement_policy);

-- 4.28 Internal notification routes (renamed from internal_notification_delivery_routes)
CREATE TABLE internal_notification_routes (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'platform' CHECK (scope_type IN ('platform', 'tenant')),
  scope_id TEXT NOT NULL DEFAULT 'global',
  provider TEXT NOT NULL CHECK (provider IN ('webhook', 'email', 'slack', 'custom')),
  destination_id TEXT,
  categories_json TEXT,
  severities_json TEXT,
  min_severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (min_severity IN ('critical', 'high', 'medium', 'low', 'info')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  failure_policy TEXT NOT NULL DEFAULT 'retry_until_dead_letter'
    CHECK (failure_policy IN ('best_effort', 'retry_until_dead_letter', 'fail_closed')),
  max_attempts INTEGER NOT NULL DEFAULT 5,
  retry_after_seconds INTEGER NOT NULL DEFAULT 300,
  suppression_key TEXT,
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX idx_internal_notification_routes_lookup
  ON internal_notification_routes(scope_type, scope_id, enabled, provider);

-- 4.29 Internal notification events (merges internal_notification_events + internal_notification_delivery_attempts)
CREATE TABLE internal_notification_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN (
      'identity_mapping_signal',
      'identity_mapping_manual_review',
      'identity_mapping_propagation_failure',
      'identity_mapping_bulk_impact',
      'storage_registry_security',
      'storage_registry_health',
      'tenant_database_stats',
      'tenant_database_health',
      'control_plane_drift',
      'logging_destination_health',
      'logging_delivery_failure',
      'logging_fallback_used',
      'logging_dlq_backlog',
      'logging_quota_warning',
      'logging_repair_job_status',
      'notification_delivery_failure'
    )
  ),
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'delivered', 'failed', 'dead_letter', 'suppressed')),
  deduplication_key TEXT,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  attempts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(attempts_json) AND json_type(attempts_json) = 'array'),
  last_error TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE UNIQUE INDEX ux_internal_notification_events_dedup
  ON internal_notification_events(deduplication_key)
  WHERE deduplication_key IS NOT NULL;
CREATE INDEX idx_internal_notification_events_due
  ON internal_notification_events(status, next_attempt_at, created_at);
CREATE INDEX idx_internal_notification_events_tenant_cat
  ON internal_notification_events(tenant_id, category, created_at);

-- 4.30 Platform launchers (merges platform_launchers + platform_launcher_tenants)
CREATE TABLE platform_launchers (
  id TEXT PRIMARY KEY NOT NULL,
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  share_mode TEXT NOT NULL DEFAULT 'none' CHECK (share_mode IN ('none', 'all', 'selected')),
  tenant_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(tenant_ids_json) AND json_type(tenant_ids_json) = 'array'),
  tenant_change_allowed INTEGER NOT NULL DEFAULT 1 CHECK (tenant_change_allowed IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 1000000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  write_token TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_platform_launchers_sort
  ON platform_launchers(sort_order, id);

-- 4.31 Settings documents (merges platform/tenant settings_documents + login_ui_themes + logging policies/snapshots + auth/session profiles)
CREATE TABLE settings_documents (
  id TEXT PRIMARY KEY NOT NULL,
  doc_kind TEXT NOT NULL CHECK (
    doc_kind IN (
      'settings_document',
      'login_ui_theme',
      'logging_critical_policy',
      'logging_sensitive_detail_policy',
      'logging_fallback_policy',
      'logging_quota_policy',
      'logging_policy_snapshot',
      'authentication_method_profile',
      'session_profile'
    )
  ),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('platform', 'tenant', 'client')),
  tenant_id TEXT NOT NULL DEFAULT 'platform',
  scope_id TEXT NOT NULL DEFAULT 'platform',
  category_or_key TEXT NOT NULL,
  name TEXT,
  name_key TEXT,
  base_profile_id TEXT,
  base_version INTEGER,
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active',
  state_token TEXT,
  document_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(document_json) AND length(document_json) <= 1048576),
  version_hash TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  projection_state TEXT CHECK (projection_state IS NULL OR projection_state IN ('pending', 'applied')),
  projected_at INTEGER,
  reconciled_at INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER,
  deleted_at INTEGER,
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_settings_docs_canonical
  ON settings_documents(scope_kind, tenant_id, scope_id, category_or_key)
  WHERE doc_kind = 'settings_document';
CREATE UNIQUE INDEX ux_settings_docs_named_tenant
  ON settings_documents(doc_kind, tenant_id, name_key)
  WHERE doc_kind IN ('login_ui_theme', 'authentication_method_profile', 'session_profile')
    AND scope_kind = 'tenant'
    AND base_profile_id IS NULL;
CREATE UNIQUE INDEX ux_settings_docs_profile_override
  ON settings_documents(doc_kind, tenant_id, base_profile_id)
  WHERE doc_kind IN ('authentication_method_profile', 'session_profile')
    AND scope_kind = 'tenant'
    AND base_profile_id IS NOT NULL;
CREATE UNIQUE INDEX ux_settings_docs_platform_profile
  ON settings_documents(doc_kind, name_key)
  WHERE doc_kind IN ('authentication_method_profile', 'session_profile')
    AND scope_kind = 'platform'
    AND status <> 'deleted';
CREATE UNIQUE INDEX ux_settings_docs_critical_key
  ON settings_documents(category_or_key)
  WHERE doc_kind = 'logging_critical_policy';
CREATE UNIQUE INDEX ux_settings_docs_fallback_scope
  ON settings_documents(scope_kind, scope_id, category_or_key)
  WHERE doc_kind = 'logging_fallback_policy';
CREATE UNIQUE INDEX ux_settings_docs_snapshot_ver
  ON settings_documents(scope_kind, scope_id, revision)
  WHERE doc_kind = 'logging_policy_snapshot';
CREATE INDEX idx_settings_docs_kind_tenant
  ON settings_documents(doc_kind, scope_kind, tenant_id, status, updated_at);
CREATE INDEX idx_settings_docs_projection
  ON settings_documents(projection_state, reconciled_at, updated_at)
  WHERE doc_kind = 'settings_document' AND projection_state = 'pending';

-- 4.32 Admin jobs (merges 17 background job/operation tables; input_object_key/result_object_key)
CREATE TABLE admin_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'platform',
  tenant_key TEXT,
  environment_id TEXT,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  current_step TEXT,
  active_job_key TEXT CHECK (active_job_key IS NULL OR active_job_key = 'active'),
  scope_key TEXT,
  control_operation_id TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  progress TEXT,
  config TEXT,
  cursor_json TEXT,
  steps_json TEXT,
  result TEXT,
  input_object_key TEXT,
  result_object_key TEXT,
  object_catalog_id TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_run_at INTEGER,
  estimated_completion INTEGER,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  purge_state TEXT NOT NULL DEFAULT 'none' CHECK (purge_state IN ('none', 'requested', 'completed')),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  expires_at INTEGER,
  dead_lettered_at INTEGER
);

CREATE UNIQUE INDEX ux_admin_jobs_placement_active
  ON admin_jobs(environment_id, tenant_id, active_job_key)
  WHERE job_type = 'tenant_placement_migration' AND active_job_key IS NOT NULL;
CREATE UNIQUE INDEX ux_admin_jobs_placement_idem
  ON admin_jobs(environment_id, idempotency_key)
  WHERE job_type = 'tenant_placement_migration' AND idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX ux_admin_jobs_placement_control_op
  ON admin_jobs(environment_id, control_operation_id)
  WHERE job_type = 'tenant_placement_migration' AND control_operation_id IS NOT NULL;
CREATE UNIQUE INDEX ux_admin_jobs_provisioning_tenant
  ON admin_jobs(environment_id, tenant_id)
  WHERE job_type = 'tenant_provisioning';
CREATE UNIQUE INDEX ux_admin_jobs_provisioning_idem
  ON admin_jobs(environment_id, idempotency_key)
  WHERE job_type = 'tenant_provisioning' AND idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX ux_admin_jobs_scope_key
  ON admin_jobs(job_type, scope_key)
  WHERE scope_key IS NOT NULL;
CREATE INDEX idx_admin_jobs_claim
  ON admin_jobs(job_type, status, next_run_at, lease_expires_at, created_at);
CREATE INDEX idx_admin_jobs_tenant_type
  ON admin_jobs(tenant_id, job_type, status, created_at);
CREATE INDEX idx_admin_jobs_completed
  ON admin_jobs(status, completed_at);
CREATE INDEX idx_admin_jobs_object_catalog
  ON admin_jobs(object_catalog_id)
  WHERE object_catalog_id IS NOT NULL;

-- 4.33 Log object catalog (merges log_object_catalog + log_chunk_manifests + log_archive_cold_batches + log_iceberg_export_batches + log_iceberg_publications + log_iceberg_backup_seen)
CREATE TABLE log_object_catalog (
  id TEXT PRIMARY KEY NOT NULL,
  object_kind TEXT NOT NULL CHECK (
    object_kind IN (
      'chunk',
      'manifest',
      'dlq_payload',
      'export_artifact',
      'chunk_manifest',
      'cold_batch',
      'iceberg_batch',
      'iceberg_publication',
      'iceberg_backup_seen'
    )
  ),
  tenant_id TEXT,
  tenant_key TEXT NOT NULL DEFAULT 'platform',
  log_type TEXT,
  plane TEXT,
  surface TEXT,
  storage_generation TEXT,
  cold_table_uuid TEXT,
  source_dataset TEXT,
  source_table TEXT,
  operation_id TEXT,
  resource_id TEXT,
  record_id TEXT,
  object_key TEXT,
  status TEXT NOT NULL,
  bucket_start_at INTEGER,
  bucket_end_at INTEGER,
  shard TEXT,
  bucket INTEGER,
  chunk_id TEXT,
  chunk_count INTEGER,
  record_count INTEGER NOT NULL DEFAULT 0,
  byte_count INTEGER NOT NULL DEFAULT 0,
  page_ordinal INTEGER,
  checksum_sha256 TEXT,
  payload_hmac TEXT,
  compression TEXT,
  encryption_scope TEXT,
  key_version INTEGER,
  first_event_at INTEGER,
  last_event_at INTEGER,
  max_expires_at INTEGER,
  never_expires INTEGER CHECK (never_expires IS NULL OR never_expires IN (0, 1)),
  finalized INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  backup_seen_at INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  committed_at INTEGER,
  deleted_at INTEGER
);

CREATE UNIQUE INDEX ux_log_object_catalog_key
  ON log_object_catalog(object_key)
  WHERE object_kind IN ('chunk', 'manifest', 'dlq_payload', 'export_artifact')
    AND object_key IS NOT NULL;
CREATE UNIQUE INDEX ux_log_object_catalog_chunk_manifest
  ON log_object_catalog(tenant_key, log_type, plane, bucket_start_at, shard)
  WHERE object_kind = 'chunk_manifest';
CREATE UNIQUE INDEX ux_log_object_catalog_iceberg_batch_open
  ON log_object_catalog(storage_generation, tenant_key, source_dataset)
  WHERE object_kind = 'iceberg_batch' AND status <> 'done';
CREATE UNIQUE INDEX ux_log_object_catalog_publication_rec
  ON log_object_catalog(record_id)
  WHERE object_kind = 'iceberg_publication';
CREATE UNIQUE INDEX ux_log_object_catalog_backup_seen
  ON log_object_catalog(operation_id, resource_id, record_id)
  WHERE object_kind = 'iceberg_backup_seen';
CREATE INDEX idx_log_object_catalog_kind_status
  ON log_object_catalog(object_kind, status, next_attempt_at, created_at);
CREATE INDEX idx_log_object_catalog_tenant_kind
  ON log_object_catalog(tenant_key, object_kind, log_type, plane, created_at);

-- 4.34 Log chunk record index (merges log_chunk_record_index + sensitive_detail_chunk_index)
CREATE TABLE log_chunk_record_index (
  index_kind TEXT NOT NULL DEFAULT 'log_record'
    CHECK (index_kind IN ('log_record', 'sensitive_detail')),
  tenant_key TEXT NOT NULL,
  log_type TEXT NOT NULL,
  plane TEXT NOT NULL,
  record_id TEXT NOT NULL,
  tenant_id TEXT,
  object_class TEXT,
  surface TEXT,
  object_catalog_id TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'object_storage',
  bucket_binding TEXT,
  object_key TEXT,
  content_encoding TEXT,
  chunk_id TEXT,
  line_number INTEGER,
  block_offset INTEGER,
  block_length INTEGER,
  record_offset INTEGER,
  record_length INTEGER,
  key_version INTEGER,
  checksum_sha256 TEXT,
  event_at INTEGER NOT NULL,
  index_profile TEXT,
  indexed_fields TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'deleted')),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (index_kind, tenant_key, log_type, plane, record_id)
);

CREATE UNIQUE INDEX ux_log_chunk_record_index_sensitive_catalog
  ON log_chunk_record_index(record_id)
  WHERE index_kind = 'sensitive_detail';
CREATE INDEX idx_log_chunk_record_index_event
  ON log_chunk_record_index(index_kind, tenant_key, log_type, plane, status, event_at);
CREATE INDEX idx_log_chunk_record_index_catalog
  ON log_chunk_record_index(object_catalog_id);

-- 4.35 Log Iceberg outbox (KEEP table rebuilt without STRICT and with FK -> log_object_catalog(id))
CREATE TABLE log_iceberg_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  publication_id TEXT REFERENCES log_object_catalog(id),
  tenant_id TEXT NOT NULL,
  storage_generation TEXT NOT NULL,
  source_dataset TEXT NOT NULL,
  subject_id TEXT,
  payload_hmac TEXT NOT NULL CHECK (length(payload_hmac) = 64),
  payload_key TEXT NOT NULL,
  payload_digest TEXT CHECK (payload_digest IS NULL OR length(payload_digest) = 64),
  payload_bytes INTEGER CHECK (payload_bytes IS NULL OR payload_bytes BETWEEN 1 AND 4194304),
  expires_at INTEGER CHECK (expires_at IS NULL OR expires_at >= 0),
  state TEXT NOT NULL CHECK (state IN ('preparing', 'pending', 'queued', 'ingested', 'erased')),
  payload_erased_at INTEGER CHECK (payload_erased_at IS NULL OR payload_erased_at >= 0),
  stream_obligation_at INTEGER CHECK (stream_obligation_at IS NULL OR stream_obligation_at >= 0),
  stream_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (stream_attempt_count >= 0),
  stream_observed_count INTEGER NOT NULL DEFAULT 0 CHECK (stream_observed_count >= 0),
  stream_acknowledged_at INTEGER CHECK (stream_acknowledged_at IS NULL OR stream_acknowledged_at >= 0),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (payload_digest IS NULL AND payload_bytes IS NULL)
    OR (payload_digest IS NOT NULL AND payload_bytes IS NOT NULL)
  ),
  CHECK (state IN ('preparing', 'erased') OR payload_digest IS NOT NULL),
  CHECK (payload_erased_at IS NULL OR state = 'erased'),
  CHECK (
    (stream_attempt_count = 0 AND stream_obligation_at IS NULL AND stream_acknowledged_at IS NULL)
    OR (
      stream_attempt_count > 0
      AND stream_obligation_at IS NOT NULL
      AND (stream_acknowledged_at IS NULL OR stream_acknowledged_at >= stream_obligation_at)
    )
  )
);

CREATE INDEX idx_log_iceberg_outbox_delivery
  ON log_iceberg_outbox(storage_generation, state, next_attempt_at, created_at, id);
CREATE INDEX idx_log_iceberg_outbox_subject
  ON log_iceberg_outbox(tenant_id, source_dataset, subject_id, state, id);

-- 4.36 Log Iceberg records (merges log_iceberg_records + parts + event_receipts + sign_in_attempt_receipts)
CREATE TABLE log_iceberg_records (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'record'
    CHECK (record_kind IN ('record', 'event_receipt', 'sign_in_attempt_receipt')),
  publication_id TEXT REFERENCES log_object_catalog(id),
  tenant_id TEXT NOT NULL,
  tenant_key TEXT,
  source_dataset TEXT NOT NULL DEFAULT 'sign_in_attempt',
  event_id TEXT,
  storage_generation TEXT,
  state TEXT NOT NULL DEFAULT 'published',
  event_at INTEGER NOT NULL CHECK (event_at >= 0),
  ingested_at INTEGER CHECK (ingested_at IS NULL OR ingested_at >= 0),
  expires_at INTEGER CHECK (expires_at IS NULL OR expires_at >= 0),
  logical_hmac TEXT CHECK (logical_hmac IS NULL OR length(logical_hmac) = 64),
  payload_hmac TEXT CHECK (payload_hmac IS NULL OR length(payload_hmac) = 64),
  envelope_digest TEXT CHECK (envelope_digest IS NULL OR length(envelope_digest) = 64),
  header_json TEXT,
  parts_json TEXT CHECK (
    parts_json IS NULL OR (json_valid(parts_json) AND json_type(parts_json) = 'array')
  ),
  body_bytes INTEGER,
  part_count INTEGER,
  batch_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (id, tenant_id)
);

CREATE UNIQUE INDEX ux_log_iceberg_records_event
  ON log_iceberg_records(tenant_key, source_dataset, event_id)
  WHERE record_kind = 'record';
CREATE UNIQUE INDEX ux_log_iceberg_records_signin
  ON log_iceberg_records(tenant_id, event_id)
  WHERE record_kind = 'sign_in_attempt_receipt';
CREATE INDEX idx_log_iceberg_records_export
  ON log_iceberg_records(record_kind, storage_generation, tenant_key, source_dataset, batch_id, event_at);
CREATE INDEX idx_log_iceberg_records_tenant_kind
  ON log_iceberg_records(tenant_id, record_kind, source_dataset, event_at);

-- 4.37 Log Iceberg governance (merges subject_erasures + restore_holds + restore_activations + erasure/retention artifacts)
CREATE TABLE log_iceberg_governance (
  id TEXT PRIMARY KEY NOT NULL,
  governance_kind TEXT NOT NULL CHECK (
    governance_kind IN (
      'subject_erasure',
      'restore_hold',
      'restore_activation',
      'erasure_artifact',
      'retention_artifact'
    )
  ),
  tenant_id TEXT NOT NULL DEFAULT 'platform',
  tenant_key TEXT,
  operation_id TEXT,
  parent_id TEXT,
  table_uuid TEXT,
  storage_generation TEXT,
  source_dataset TEXT,
  subject_id TEXT,
  payload_hmac TEXT,
  plan_digest TEXT,
  path_digest TEXT,
  object_path TEXT,
  origin TEXT,
  owner_identity TEXT,
  witness_snapshot_id TEXT,
  state TEXT NOT NULL,
  snapshot_id TEXT,
  scan_cursor_json TEXT,
  mutation_receipt_json TEXT,
  mutation_history_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(mutation_history_json) AND json_type(mutation_history_json) = 'array'),
  removed_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  activated_at INTEGER,
  cleanup_completed_at INTEGER,
  removed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_log_iceberg_gov_subject_erasure
  ON log_iceberg_governance(tenant_id, source_dataset, subject_id)
  WHERE governance_kind = 'subject_erasure';
CREATE UNIQUE INDEX ux_log_iceberg_gov_artifact
  ON log_iceberg_governance(governance_kind, parent_id, table_uuid, path_digest)
  WHERE governance_kind IN ('erasure_artifact', 'retention_artifact');
CREATE INDEX idx_log_iceberg_gov_artifact_scan
  ON log_iceberg_governance(governance_kind, parent_id, table_uuid, state, path_digest)
  WHERE governance_kind IN ('erasure_artifact', 'retention_artifact');
CREATE INDEX idx_log_iceberg_gov_kind_state
  ON log_iceberg_governance(governance_kind, tenant_id, state, updated_at);

-- 4.38 Logging delivery events & DLQ items (merges logging_delivery_events + logging_dlq_items)
CREATE TABLE logging_delivery_events (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'delivery_event'
    CHECK (record_kind IN ('delivery_event', 'dlq_item')),
  tenant_key TEXT NOT NULL,
  destination_id TEXT,
  log_type TEXT,
  plane TEXT,
  payload_type TEXT,
  schema_version INTEGER,
  lane TEXT NOT NULL CHECK (lane IN ('critical', 'default', 'bulk')),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'delivered', 'retrying', 'failed', 'dlq', 'open', 'replayed', 'deleted', 'purged')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_class TEXT,
  object_catalog_id TEXT,
  payload_object_ref TEXT,
  next_retry_at INTEGER,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_logging_delivery_events_tenant_kind
  ON logging_delivery_events(tenant_key, record_kind, status, created_at);
CREATE INDEX idx_logging_delivery_events_retry
  ON logging_delivery_events(record_kind, status, next_retry_at);
CREATE INDEX idx_logging_delivery_events_dest
  ON logging_delivery_events(destination_id, status, created_at)
  WHERE destination_id IS NOT NULL;

-- 4.39 Logging message jobs (merges logging_message_jobs + export_builds + repair_findings)
CREATE TABLE logging_message_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('retry_delivery', 'export_build', 'catalog_repair')),
  status TEXT NOT NULL CHECK (
    status IN (
      'queued',
      'claimed',
      'running',
      'retrying',
      'completed',
      'failed',
      'dlq',
      'cancelled',
      'expired',
      'blocked'
    )
  ),
  lane TEXT NOT NULL CHECK (lane IN ('critical', 'default', 'bulk')),
  criticality TEXT NOT NULL CHECK (criticality IN ('standard', 'critical')),
  priority INTEGER NOT NULL DEFAULT 0,
  tenant_id TEXT,
  tenant_key TEXT,
  topology_type TEXT NOT NULL CHECK (
    topology_type IN ('platform', 'control_plane_d1', 'managed_relational', 'external_db', 'unknown')
  ),
  database_binding_ref TEXT,
  connection_ref TEXT,
  topology_snapshot_version INTEGER,
  topology_resolved_at INTEGER,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'shared')),
  scope_id TEXT,
  scope_key TEXT NOT NULL,
  source_type TEXT CHECK (
    source_type IS NULL OR source_type IN ('dlq_item', 'delivery_event', 'payload_object')
  ),
  source_id TEXT,
  root_job_id TEXT,
  parent_job_id TEXT,
  export_job_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  payload_object_ref TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload_type TEXT NOT NULL,
  payload_schema_version INTEGER NOT NULL,
  redacted_summary_json TEXT,
  validation_summary_json TEXT,
  export_builds_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(export_builds_json) AND json_type(export_builds_json) = 'array'),
  repair_findings_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(repair_findings_json) AND json_type(repair_findings_json) = 'array'),
  idempotency_key TEXT,
  dedupe_until INTEGER NOT NULL,
  not_before INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 10,
  attempt_policy_json TEXT,
  claim_token TEXT,
  claimed_at INTEGER,
  claimed_until INTEGER,
  requested_by TEXT,
  reason TEXT,
  error_class TEXT,
  last_error TEXT,
  blocked_reason TEXT,
  cancel_requested_at INTEGER,
  cancelled_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  expires_at INTEGER
);

CREATE INDEX idx_logging_message_jobs_claim
  ON logging_message_jobs(status, lane, priority, not_before, claimed_until, created_at);
CREATE INDEX idx_logging_message_jobs_tenant
  ON logging_message_jobs(tenant_key, kind, status, created_at);
CREATE INDEX idx_logging_message_jobs_export
  ON logging_message_jobs(export_job_id)
  WHERE export_job_id IS NOT NULL;

-- 4.40 Logging usage aggregates (merges logging_usage_aggregates + delivery_event_aggregates + quota_evaluations)
CREATE TABLE logging_usage_aggregates (
  id TEXT PRIMARY KEY NOT NULL,
  aggregate_kind TEXT NOT NULL DEFAULT 'usage'
    CHECK (aggregate_kind IN ('usage', 'delivery_bucket', 'quota_evaluation')),
  scope_uniqueness_key TEXT,
  tenant_id TEXT,
  tenant_key TEXT,
  destination_id TEXT,
  quota_policy_id TEXT,
  log_type TEXT,
  plane TEXT,
  lane TEXT CHECK (lane IS NULL OR lane IN ('critical', 'default', 'bulk')),
  status TEXT,
  metric_name TEXT,
  window_kind TEXT,
  bucket_shard TEXT,
  window_start_at INTEGER NOT NULL,
  window_end_at INTEGER NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  batch_count INTEGER NOT NULL DEFAULT 0,
  record_count INTEGER NOT NULL DEFAULT 0,
  byte_count INTEGER NOT NULL DEFAULT 0,
  attempt_count_sum INTEGER NOT NULL DEFAULT 0,
  soft_limit INTEGER,
  hard_limit INTEGER,
  quota_state TEXT,
  enforcement_action TEXT,
  notification_event_id TEXT,
  source_table TEXT,
  quota_evaluation_json TEXT,
  metadata_json TEXT,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  refreshed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_logging_usage_agg_delivery_bucket
  ON logging_usage_aggregates(
    window_start_at, bucket_shard, tenant_key, destination_id, log_type, plane, lane, status
  )
  WHERE aggregate_kind = 'delivery_bucket';
CREATE UNIQUE INDEX ux_logging_usage_agg_scope_key
  ON logging_usage_aggregates(scope_uniqueness_key)
  WHERE aggregate_kind = 'usage' AND scope_uniqueness_key IS NOT NULL;
CREATE INDEX idx_logging_usage_agg_lookup
  ON logging_usage_aggregates(aggregate_kind, tenant_key, metric_name, window_kind, window_start_at);
CREATE INDEX idx_logging_usage_agg_policy
  ON logging_usage_aggregates(quota_policy_id, window_start_at)
  WHERE quota_policy_id IS NOT NULL;

-- =============================================================================
-- 5. Re-seed canonical system rows into consolidated tables
-- =============================================================================

INSERT INTO admin_policies (
  id, tenant_id, policy_kind, name, display_name, description,
  effect, priority, resource_pattern, actions_json, conditions_json,
  is_active, is_system, created_at, updated_at
) VALUES
  (
    'rebac_def_supervises', 'default', 'rebac_definition', 'admin_supervises',
    'Supervises', 'Admin user supervises another admin user',
    'allow', 100, NULL, '["*"]', '{}', 1, 1, 1797021302000, 1797021302000
  ),
  (
    'rebac_def_team_member', 'default', 'rebac_definition', 'admin_team_member',
    'Team Member', 'Admin user is a member of a team',
    'allow', 50, NULL, '["*"]', '{}', 1, 1, 1797021302000, 1797021302000
  ),
  (
    'rebac_def_escalation', 'default', 'rebac_definition', 'admin_escalation_chain',
    'Escalation Chain', 'Admin user is in escalation chain for another admin user',
    'allow', 75, NULL, '["*"]', '{}', 1, 1, 1797021302000, 1797021302000
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO admin_user_attributes (
  id, tenant_id, record_kind, name, display_name, description,
  attribute_type, allowed_values_json, min_value, max_value, regex_pattern,
  is_required, is_multi_valued, is_system, created_at, updated_at
) VALUES
  (
    'attr_department', 'default', 'definition', 'department', 'Department',
    'The department this admin belongs to', 'enum',
    '["engineering", "security", "operations", "support", "management"]',
    NULL, NULL, NULL, 0, 0, 1, 1797021302000, 1797021302000
  ),
  (
    'attr_clearance_level', 'default', 'definition', 'clearance_level', 'Clearance Level',
    'Security clearance level (1-5, higher = more access)', 'number',
    NULL, 1, 5, NULL, 0, 0, 1, 1797021302000, 1797021302000
  ),
  (
    'attr_location', 'default', 'definition', 'location', 'Location',
    'Physical or regional location of the admin', 'string',
    NULL, NULL, NULL, NULL, 0, 0, 1, 1797021302000, 1797021302000
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO admin_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, value_json, updated_at
) VALUES (
  '__platform__', 'identifier_scheduler', 'singleton', 0, '{}', 0
)
ON CONFLICT (scope_id, namespace, state_key) DO NOTHING;

PRAGMA foreign_keys = ON;
