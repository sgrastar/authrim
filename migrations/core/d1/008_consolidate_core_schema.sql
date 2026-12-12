-- =============================================================================
-- v0.6.0 Step 4.5: Consolidate Core Schema (179 -> 80 Tables, 122 -> 0 Triggers, 2 -> 0 Views)
-- =============================================================================
-- Retains core_snapshot_boundaries (already 1:1 from 007), drops all 2 views,
-- drops all 122 SQLite triggers, drops all DEDUP / DROP / absorbed MERGE source tables,
-- normalizes and recreates the 79 remaining KEEP & MERGE tables in 1:1 parity with
-- core-postgresql (0 triggers, 0 views, 0 DESC indexes, 0 GLOB constraints,
-- cloud-neutralized details_object_key and provider_zone_id/provider_hostname_id),
-- and preserves all canonical built-in seed rows.
-- =============================================================================

PRAGMA foreign_keys = OFF;

-- 1. Drop legacy guest erasure views
DROP VIEW IF EXISTS guest_core_erasure_permit_rows;
DROP VIEW IF EXISTS guest_core_erasure_started;

-- 2. Drop all 122 SQLite triggers
DROP TRIGGER IF EXISTS account_webhook_contact_points_delete;
DROP TRIGGER IF EXISTS account_webhook_contact_points_insert;
DROP TRIGGER IF EXISTS account_webhook_contact_points_update;
DROP TRIGGER IF EXISTS account_webhook_created_activate;
DROP TRIGGER IF EXISTS account_webhook_created_insert;
DROP TRIGGER IF EXISTS account_webhook_deleted;
DROP TRIGGER IF EXISTS account_webhook_guest_committed;
DROP TRIGGER IF EXISTS account_webhook_guest_retention;
DROP TRIGGER IF EXISTS account_webhook_registration;
DROP TRIGGER IF EXISTS account_webhook_updated;
DROP TRIGGER IF EXISTS sg_contact_points_delete;
DROP TRIGGER IF EXISTS sg_contact_points_insert;
DROP TRIGGER IF EXISTS sg_contact_points_update;
DROP TRIGGER IF EXISTS sg_epoch_custom_claim_schemas_delete;
DROP TRIGGER IF EXISTS sg_epoch_custom_claim_schemas_insert;
DROP TRIGGER IF EXISTS sg_epoch_custom_claim_schemas_update;
DROP TRIGGER IF EXISTS sg_epoch_roles_delete;
DROP TRIGGER IF EXISTS sg_epoch_roles_insert;
DROP TRIGGER IF EXISTS sg_epoch_roles_update;
DROP TRIGGER IF EXISTS sg_epoch_scim_groups_delete;
DROP TRIGGER IF EXISTS sg_epoch_scim_groups_insert;
DROP TRIGGER IF EXISTS sg_epoch_scim_groups_update;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_delete;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_insert;
DROP TRIGGER IF EXISTS sg_group_memberships_scim_update;
DROP TRIGGER IF EXISTS sg_identity_accounts_delete;
DROP TRIGGER IF EXISTS sg_identity_accounts_insert;
DROP TRIGGER IF EXISTS sg_identity_accounts_update;
DROP TRIGGER IF EXISTS sg_write_boundary_delete;
DROP TRIGGER IF EXISTS sg_write_boundary_insert;
DROP TRIGGER IF EXISTS statement_consent_admission_immutable;
DROP TRIGGER IF EXISTS statement_consent_admissions_replace_guard;
DROP TRIGGER IF EXISTS statement_consent_consent_item_history_delete_guard;
DROP TRIGGER IF EXISTS statement_consent_consent_item_history_insert_collision;
DROP TRIGGER IF EXISTS statement_consent_consent_item_history_insert_guard;
DROP TRIGGER IF EXISTS statement_consent_consent_item_history_update_collision;
DROP TRIGGER IF EXISTS statement_consent_consent_item_history_update_guard;
DROP TRIGGER IF EXISTS statement_consent_guard_delete;
DROP TRIGGER IF EXISTS statement_consent_guard_monotonic;
DROP TRIGGER IF EXISTS statement_consent_guards_replace_guard;
DROP TRIGGER IF EXISTS statement_consent_key_delete_guard;
DROP TRIGGER IF EXISTS statement_consent_key_states_replace_guard;
DROP TRIGGER IF EXISTS statement_consent_key_update_guard;
DROP TRIGGER IF EXISTS statement_consent_operation_delete_guard;
DROP TRIGGER IF EXISTS statement_consent_operation_finalize_guard;
DROP TRIGGER IF EXISTS statement_consent_operation_insert_guard;
DROP TRIGGER IF EXISTS statement_consent_retention_permit_immutable;
DROP TRIGGER IF EXISTS statement_consent_user_consent_records_delete_guard;
DROP TRIGGER IF EXISTS statement_consent_user_consent_records_insert_collision;
DROP TRIGGER IF EXISTS statement_consent_user_consent_records_insert_guard;
DROP TRIGGER IF EXISTS statement_consent_user_consent_records_update_collision;
DROP TRIGGER IF EXISTS statement_consent_user_consent_records_update_guard;
DROP TRIGGER IF EXISTS trg_account_creation_operation_status_transition;
DROP TRIGGER IF EXISTS trg_account_lifecycle_event_outbox_initial_state;
DROP TRIGGER IF EXISTS trg_account_lifecycle_event_outbox_status_transition;
DROP TRIGGER IF EXISTS trg_account_routing_outbox_status_transition;
DROP TRIGGER IF EXISTS trg_account_support_context_account_immutable;
DROP TRIGGER IF EXISTS trg_account_support_context_account_tenant_insert;
DROP TRIGGER IF EXISTS trg_account_support_context_active_hold_delete;
DROP TRIGGER IF EXISTS trg_account_support_context_version;
DROP TRIGGER IF EXISTS trg_guest_core_boundary_hold_insert;
DROP TRIGGER IF EXISTS trg_guest_core_boundary_hold_update;
DROP TRIGGER IF EXISTS trg_guest_core_guest_devices_delete;
DROP TRIGGER IF EXISTS trg_guest_core_guest_devices_insert;
DROP TRIGGER IF EXISTS trg_guest_core_guest_devices_update;
DROP TRIGGER IF EXISTS trg_guest_core_hold_delete_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_hold_insert;
DROP TRIGGER IF EXISTS trg_guest_core_hold_insert_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_hold_update_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_identity_accounts_delete;
DROP TRIGGER IF EXISTS trg_guest_core_identity_accounts_insert;
DROP TRIGGER IF EXISTS trg_guest_core_identity_accounts_update;
DROP TRIGGER IF EXISTS trg_guest_core_lifecycle_delete;
DROP TRIGGER IF EXISTS trg_guest_core_lifecycle_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_lifecycle_insert;
DROP TRIGGER IF EXISTS trg_guest_core_lifecycle_monotone;
DROP TRIGGER IF EXISTS trg_guest_core_lifecycle_receipt;
DROP TRIGGER IF EXISTS trg_guest_core_owner_delete_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_owner_insert_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_owner_update_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_passkeys_delete;
DROP TRIGGER IF EXISTS trg_guest_core_passkeys_insert;
DROP TRIGGER IF EXISTS trg_guest_core_passkeys_update;
DROP TRIGGER IF EXISTS trg_guest_core_subject_delete_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_subject_insert_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_subject_update_epoch;
DROP TRIGGER IF EXISTS trg_guest_core_totp_backup_codes_delete;
DROP TRIGGER IF EXISTS trg_guest_core_totp_backup_codes_insert;
DROP TRIGGER IF EXISTS trg_guest_core_totp_backup_codes_update;
DROP TRIGGER IF EXISTS trg_guest_core_totp_credentials_delete;
DROP TRIGGER IF EXISTS trg_guest_core_totp_credentials_insert;
DROP TRIGGER IF EXISTS trg_guest_core_totp_credentials_update;
DROP TRIGGER IF EXISTS trg_identity_accounts_active_hold_delete;
DROP TRIGGER IF EXISTS trg_identity_accounts_legal_hold_state_insert;
DROP TRIGGER IF EXISTS trg_legal_hold_events_immutable_delete;
DROP TRIGGER IF EXISTS trg_legal_hold_events_immutable_update;
DROP TRIGGER IF EXISTS trg_legal_holds_account_tenant_insert;
DROP TRIGGER IF EXISTS trg_legal_holds_account_tenant_update;
DROP TRIGGER IF EXISTS trg_legal_holds_immutable_delete;
DROP TRIGGER IF EXISTS trg_legal_holds_one_active_account_insert;
DROP TRIGGER IF EXISTS trg_legal_holds_projection_state_insert;
DROP TRIGGER IF EXISTS trg_legal_holds_projection_state_update;
DROP TRIGGER IF EXISTS trg_legal_holds_transition;
DROP TRIGGER IF EXISTS trg_notification_delivery_history_recipient_immutable;
DROP TRIGGER IF EXISTS trg_notification_delivery_intent_initial_state;
DROP TRIGGER IF EXISTS trg_notification_delivery_intent_payload_immutable;
DROP TRIGGER IF EXISTS trg_notification_delivery_intent_state_transition;
DROP TRIGGER IF EXISTS trg_plugin_account_metadata_audit_immutable_delete;
DROP TRIGGER IF EXISTS trg_plugin_account_metadata_audit_immutable_update;
DROP TRIGGER IF EXISTS trg_plugin_account_metadata_mutation_immutable_delete;
DROP TRIGGER IF EXISTS trg_plugin_account_metadata_mutation_immutable_update;
DROP TRIGGER IF EXISTS trg_plugin_hook_outbox_claim_fencing;
DROP TRIGGER IF EXISTS trg_plugin_hook_outbox_initial_state;
DROP TRIGGER IF EXISTS trg_plugin_hook_outbox_status_transition;
DROP TRIGGER IF EXISTS trg_tenant_placement_capture_identity_immutable;
DROP TRIGGER IF EXISTS trg_tenant_placement_capture_no_delete;
DROP TRIGGER IF EXISTS trg_tenant_placement_capture_one_active_insert;
DROP TRIGGER IF EXISTS trg_tenant_placement_capture_one_active_update;
DROP TRIGGER IF EXISTS trg_tenant_placement_capture_transition;
DROP TRIGGER IF EXISTS trg_tenant_placement_outbox_payload_immutable;
DROP TRIGGER IF EXISTS trg_tenant_placement_policy_no_scope_weakening;
DROP TRIGGER IF EXISTS trg_tenants_lookup_retention_policy_insert;

-- 3. Drop retired, deduplicated, merged, and rebuilt tables (recreated normalized below)
DROP TABLE IF EXISTS "access_review_items";
DROP TABLE IF EXISTS "access_reviews";
DROP TABLE IF EXISTS "account_creation_operations";
DROP TABLE IF EXISTS "account_legal_hold_states";
DROP TABLE IF EXISTS "account_lifecycle_event_outbox";
DROP TABLE IF EXISTS "account_routing_outbox";
DROP TABLE IF EXISTS "account_support_contexts";
DROP TABLE IF EXISTS "account_webhook_outbox";
DROP TABLE IF EXISTS "admin_jobs";
DROP TABLE IF EXISTS "application_launchers";
DROP TABLE IF EXISTS "assurance_evidence";
DROP TABLE IF EXISTS "attribute_verifications";
DROP TABLE IF EXISTS "audit_log";
DROP TABLE IF EXISTS "authrim_control_plane_shard_metadata";
DROP TABLE IF EXISTS "authrim_runtime_probes";
DROP TABLE IF EXISTS "check_api_keys";
DROP TABLE IF EXISTS "check_resource_types";
DROP TABLE IF EXISTS "check_resources";
DROP TABLE IF EXISTS "ciba_requests";
DROP TABLE IF EXISTS "client_trust_policies";
DROP TABLE IF EXISTS "compliance_reports";
DROP TABLE IF EXISTS "consent_history";
DROP TABLE IF EXISTS "consent_item_history";
DROP TABLE IF EXISTS "consent_records";
DROP TABLE IF EXISTS "consent_statement_localizations";
DROP TABLE IF EXISTS "consent_statement_versions";
DROP TABLE IF EXISTS "consent_statements";
DROP TABLE IF EXISTS "contact_point_search_indexes";
DROP TABLE IF EXISTS "contact_points";
DROP TABLE IF EXISTS "contact_verifications";
DROP TABLE IF EXISTS "credential_configurations";
DROP TABLE IF EXISTS "credential_offers";
DROP TABLE IF EXISTS "custom_claim_schema_history";
DROP TABLE IF EXISTS "custom_claim_schemas";
DROP TABLE IF EXISTS "data_export_requests";
DROP TABLE IF EXISTS "device_codes";
DROP TABLE IF EXISTS "device_installations";
DROP TABLE IF EXISTS "device_secrets";
DROP TABLE IF EXISTS "did_document_cache";
DROP TABLE IF EXISTS "directory_auth_config_history";
DROP TABLE IF EXISTS "directory_auth_evidence_exports";
DROP TABLE IF EXISTS "directory_auth_migration_campaigns";
DROP TABLE IF EXISTS "directory_auth_migration_transaction_events";
DROP TABLE IF EXISTS "directory_auth_migration_transactions";
DROP TABLE IF EXISTS "directory_auth_migration_user_states";
DROP TABLE IF EXISTS "directory_auth_release_advisories";
DROP TABLE IF EXISTS "directory_auth_retention_policies";
DROP TABLE IF EXISTS "directory_auth_support_bundles";
DROP TABLE IF EXISTS "directory_auth_tenant_policies";
DROP TABLE IF EXISTS "directory_connector_instances";
DROP TABLE IF EXISTS "directory_connector_status_episodes";
DROP TABLE IF EXISTS "directory_identity_links";
DROP TABLE IF EXISTS "directory_jit_pending_users";
DROP TABLE IF EXISTS "dynamic_membership_publications";
DROP TABLE IF EXISTS "entitlements";
DROP TABLE IF EXISTS "event_log";
DROP TABLE IF EXISTS "external_idp_auth_states";
DROP TABLE IF EXISTS "external_idp_data_deletion_requests";
DROP TABLE IF EXISTS "external_lifecycle_signal_decisions";
DROP TABLE IF EXISTS "external_lifecycle_signal_events";
DROP TABLE IF EXISTS "field_usage_bindings";
DROP TABLE IF EXISTS "flow_assignments";
DROP TABLE IF EXISTS "flow_audit_events";
DROP TABLE IF EXISTS "flow_interaction_steps";
DROP TABLE IF EXISTS "flow_interactions";
DROP TABLE IF EXISTS "flow_versions";
DROP TABLE IF EXISTS "flows";
DROP TABLE IF EXISTS "group_memberships";
DROP TABLE IF EXISTS "group_role_assignments";
DROP TABLE IF EXISTS "groups";
DROP TABLE IF EXISTS "guest_account_lifecycle";
DROP TABLE IF EXISTS "guest_account_upgrades";
DROP TABLE IF EXISTS "guest_core_mutation_epoch";
DROP TABLE IF EXISTS "guest_deletion_audit_outbox";
DROP TABLE IF EXISTS "guest_devices";
DROP TABLE IF EXISTS "idempotency_keys";
DROP TABLE IF EXISTS "identity_accounts";
DROP TABLE IF EXISTS "identity_binding_lookup_indexes";
DROP TABLE IF EXISTS "identity_bindings";
DROP TABLE IF EXISTS "identity_providers";
DROP TABLE IF EXISTS "identity_resolution_candidates";
DROP TABLE IF EXISTS "identity_resolution_events";
DROP TABLE IF EXISTS "identity_subjects";
DROP TABLE IF EXISTS "issued_credentials";
DROP TABLE IF EXISTS "launcher_favorites";
DROP TABLE IF EXISTS "legal_hold_events";
DROP TABLE IF EXISTS "legal_hold_projection_outbox";
DROP TABLE IF EXISTS "legal_holds";
DROP TABLE IF EXISTS "log_iceberg_core_publications";
DROP TABLE IF EXISTS "lookup_retention_policies";
DROP TABLE IF EXISTS "lookup_retention_policy_projection_outbox";
DROP TABLE IF EXISTS "migration_metadata";
DROP TABLE IF EXISTS "notification_delivery_intents";
DROP TABLE IF EXISTS "oauth_client_consent_revocations";
DROP TABLE IF EXISTS "oauth_client_consents";
DROP TABLE IF EXISTS "oauth_clients";
DROP TABLE IF EXISTS "object_catalog";
DROP TABLE IF EXISTS "object_catalog_objects";
DROP TABLE IF EXISTS "oidc_scopes";
DROP TABLE IF EXISTS "operational_logs";
DROP TABLE IF EXISTS "passkeys";
DROP TABLE IF EXISTS "password_reset_tokens";
DROP TABLE IF EXISTS "permission_change_audit";
DROP TABLE IF EXISTS "permission_check_audit";
DROP TABLE IF EXISTS "plugin_account_metadata";
DROP TABLE IF EXISTS "plugin_account_metadata_audit";
DROP TABLE IF EXISTS "plugin_account_metadata_mutations";
DROP TABLE IF EXISTS "plugin_hook_outbox";
DROP TABLE IF EXISTS "policy_rules";
DROP TABLE IF EXISTS "policy_rules_version";
DROP TABLE IF EXISTS "policy_simulations";
DROP TABLE IF EXISTS "presentation_definitions";
DROP TABLE IF EXISTS "profile_registry";
DROP TABLE IF EXISTS "provisioning_assignment_events";
DROP TABLE IF EXISTS "provisioning_assignment_ownership";
DROP TABLE IF EXISTS "provisioning_assignment_rules";
DROP TABLE IF EXISTS "provisioning_revocation_events";
DROP TABLE IF EXISTS "provisioning_revocation_receipts";
DROP TABLE IF EXISTS "refresh_token_shard_configs";
DROP TABLE IF EXISTS "relation_definitions";
DROP TABLE IF EXISTS "relationship_closure";
DROP TABLE IF EXISTS "relationships";
DROP TABLE IF EXISTS "resource_permissions";
DROP TABLE IF EXISTS "role_assignment_rules";
DROP TABLE IF EXISTS "role_assignments";
DROP TABLE IF EXISTS "roles";
DROP TABLE IF EXISTS "saml_attribute_presets";
DROP TABLE IF EXISTS "saml_sp_release_consent_revocations";
DROP TABLE IF EXISTS "saml_sp_release_consents";
DROP TABLE IF EXISTS "screens";
DROP TABLE IF EXISTS "security_alerts";
DROP TABLE IF EXISTS "security_threats";
DROP TABLE IF EXISTS "sensitive_detail_chunk_index";
DROP TABLE IF EXISTS "service_group_audit";
DROP TABLE IF EXISTS "service_group_catalog";
DROP TABLE IF EXISTS "service_group_epoch";
DROP TABLE IF EXISTS "service_group_inputs";
DROP TABLE IF EXISTS "service_group_results";
DROP TABLE IF EXISTS "service_group_revisions";
DROP TABLE IF EXISTS "service_group_scans";
DROP TABLE IF EXISTS "service_group_write_boundaries";
DROP TABLE IF EXISTS "sessions";
DROP TABLE IF EXISTS "settings_history";
DROP TABLE IF EXISTS "shared_launcher_states";
DROP TABLE IF EXISTS "sign_in_confirmation_policies";
DROP TABLE IF EXISTS "statement_consent_admissions";
DROP TABLE IF EXISTS "statement_consent_guards";
DROP TABLE IF EXISTS "statement_consent_key_states";
DROP TABLE IF EXISTS "statement_consent_operations";
DROP TABLE IF EXISTS "statement_consent_projection_jobs";
DROP TABLE IF EXISTS "statement_consent_retention_permits";
DROP TABLE IF EXISTS "status_lists";
DROP TABLE IF EXISTS "subject_account_links";
DROP TABLE IF EXISTS "subject_lifecycle_timeline_events";
DROP TABLE IF EXISTS "support_operation_actions";
DROP TABLE IF EXISTS "support_operation_cohort_targets";
DROP TABLE IF EXISTS "support_operation_cohorts";
DROP TABLE IF EXISTS "support_ops_account_result_receipts";
DROP TABLE IF EXISTS "suspicious_activities";
DROP TABLE IF EXISTS "tenant_domain_mappings";
DROP TABLE IF EXISTS "tenant_invitation_redemptions";
DROP TABLE IF EXISTS "tenant_invitations";
DROP TABLE IF EXISTS "tenant_placement_migration_captures";
DROP TABLE IF EXISTS "tenant_placement_migration_outbox";
DROP TABLE IF EXISTS "tenant_vanity_domains";
DROP TABLE IF EXISTS "tenants";
DROP TABLE IF EXISTS "token_claim_rules";
DROP TABLE IF EXISTS "totp_backup_codes";
DROP TABLE IF EXISTS "totp_credentials";
DROP TABLE IF EXISTS "trusted_issuers";
DROP TABLE IF EXISTS "upstream_providers";
DROP TABLE IF EXISTS "user_consent_records";
DROP TABLE IF EXISTS "user_token_families";
DROP TABLE IF EXISTS "user_verified_attributes";
DROP TABLE IF EXISTS "vp_requests";
DROP TABLE IF EXISTS "web_origin_registry";
DROP TABLE IF EXISTS "webhook_configs";
DROP TABLE IF EXISTS "webhook_deliveries";

-- 4. Create canonical 79 core tables (+ core_snapshot_boundaries from 007 = 80 tables)
CREATE TABLE migration_metadata (
  id TEXT PRIMARY KEY NOT NULL DEFAULT 'global',
  current_version INTEGER NOT NULL DEFAULT 0,
  last_migration_at INTEGER,
  environment TEXT DEFAULT 'development',
  metadata_json TEXT
);
CREATE TABLE tenants (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_code TEXT NOT NULL UNIQUE,
  tenant_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  default_tenant_guard TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('provisioning', 'active', 'suspended', 'frozen', 'migration_read_only', 'deleting', 'deleted', 'restore_pending', 'restore_validating')),
  isolation_policy TEXT NOT NULL DEFAULT 'tenant_exclusive' CHECK (isolation_policy IN ('shared_pool', 'tenant_exclusive')),
  settings_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json) AND json_type(settings_json) = 'object'),
  lookup_retention_policy_json TEXT NOT NULL DEFAULT '{"retention_days":180,"policy_generation":1}' CHECK (json_valid(lookup_retention_policy_json) AND json_type(lookup_retention_policy_json) = 'object'),
  sign_in_confirmation_policies_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sign_in_confirmation_policies_json) AND json_type(sign_in_confirmation_policies_json) = 'array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_tenants_is_default
  ON tenants(default_tenant_guard)
  WHERE default_tenant_guard IS NOT NULL;
CREATE TABLE core_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN ('shard_metadata', 'schema_metadata', 'runtime_probe', 'guest_mutation_epoch', 'dynamic_group_epoch', 'policy_rules_version', 'refresh_token_shard_config', 'profile_registry', 'did_document_cache', 'consent_retention_permit', 'directory_release_advisory', 'tenant_placement_capture', 'migration_state')),
  state_key TEXT NOT NULL,
  status TEXT,
  epoch_or_version INTEGER NOT NULL DEFAULT 0,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT,
  value_json TEXT CHECK (value_json IS NULL OR (json_valid(value_json) AND json_type(value_json) = 'object')),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);
CREATE INDEX idx_core_coordination_state_ns_status
  ON core_coordination_state(namespace, status, updated_at);
CREATE INDEX idx_core_coordination_state_scope_ns
  ON core_coordination_state(scope_id, namespace, updated_at, state_key);
CREATE INDEX idx_core_coordination_state_expires
  ON core_coordination_state(expires_at)
  WHERE expires_at IS NOT NULL;
CREATE UNIQUE INDEX idx_core_coordination_one_active_capture
  ON core_coordination_state(scope_id, namespace)
  WHERE namespace = 'tenant_placement_capture' AND status IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE TABLE core_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  outbox_kind TEXT NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration')),
  topic TEXT NOT NULL DEFAULT 'core.event',
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  subject_type TEXT,
  subject_id TEXT,
  operation_id TEXT,
  plugin_installation_id TEXT,
  dedupe_key TEXT,
  sequence_number INTEGER,
  route_generation INTEGER,
  route_schema_version INTEGER,
  hmac_key_generation INTEGER,
  fencing_token INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('prepared', 'queued', 'pending', 'leased', 'locked', 'processing', 'retry', 'waiting_retry', 'succeeded', 'delivered', 'applied', 'blocked', 'failed', 'dead_letter', 'dead_lettered', 'canceled', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  next_attempt_at INTEGER,
  lease_owner TEXT,
  claim_token TEXT,
  lease_expires_at INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  metadata_json TEXT CHECK (metadata_json IS NULL OR (json_valid(metadata_json) AND json_type(metadata_json) = 'object')),
  last_error_code TEXT,
  last_error_detail TEXT,
  completed_at INTEGER,
  dead_lettered_at INTEGER,
  canceled_at INTEGER,
  delete_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_core_event_outbox_dedupe
  ON core_event_outbox(tenant_id, outbox_kind, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE INDEX idx_core_event_outbox_dispatch
  ON core_event_outbox(outbox_kind, status, next_attempt_at, created_at);
CREATE INDEX idx_core_event_outbox_tenant_kind
  ON core_event_outbox(tenant_id, outbox_kind, status, created_at);
CREATE INDEX idx_core_event_outbox_subject
  ON core_event_outbox(tenant_id, outbox_kind, subject_id, sequence_number)
  WHERE subject_id IS NOT NULL;
CREATE INDEX idx_core_event_outbox_retention
  ON core_event_outbox(delete_after, status)
  WHERE delete_after IS NOT NULL;
CREATE TABLE core_audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  event_category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  result TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  actor_type TEXT,
  actor_id TEXT,
  account_id TEXT,
  subject_id TEXT,
  subject_type TEXT,
  anonymized_user_id TEXT,
  client_id TEXT,
  saml_sp_id TEXT,
  session_id TEXT,
  request_id TEXT,
  resource_type TEXT,
  resource_id TEXT,
  flow_id TEXT,
  flow_version_id TEXT,
  interaction_id TEXT,
  node_id TEXT,
  branch_handle_id TEXT,
  method TEXT,
  inquiry_number TEXT,
  subject_hash TEXT,
  hold_version INTEGER,
  projection_generation INTEGER,
  ip_address TEXT,
  ip_address_hash TEXT,
  user_agent TEXT,
  error_code TEXT,
  error_message TEXT,
  reason_code TEXT,
  duration_ms INTEGER,
  reason_detail_encrypted TEXT,
  encryption_key_version INTEGER,
  detail_object_catalog_id TEXT,
  details_object_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  iceberg_state TEXT NOT NULL DEFAULT 'none' CHECK (iceberg_state IN ('none', 'prepared', 'committed', 'published', 'aborted')),
  iceberg_storage_generation TEXT,
  iceberg_record_id TEXT,
  iceberg_source_dataset TEXT,
  iceberg_payload_hmac TEXT,
  iceberg_source_digest TEXT,
  iceberg_source_token TEXT,
  iceberg_body_prepared INTEGER NOT NULL DEFAULT 0 CHECK (iceberg_body_prepared IN (0, 1)),
  iceberg_admission_expires_at INTEGER,
  iceberg_admission_completed_at INTEGER,
  iceberg_lease_token TEXT,
  iceberg_lease_until INTEGER,
  retention_until INTEGER,
  event_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX idx_core_audit_events_tenant_cat_time
  ON core_audit_events(tenant_id, event_category, created_at, id);
CREATE INDEX idx_core_audit_events_tenant_type_time
  ON core_audit_events(tenant_id, event_type, created_at);
CREATE INDEX idx_core_audit_events_actor
  ON core_audit_events(tenant_id, actor_id, created_at)
  WHERE actor_id IS NOT NULL;
CREATE INDEX idx_core_audit_events_subject
  ON core_audit_events(tenant_id, subject_id, created_at)
  WHERE subject_id IS NOT NULL;
CREATE INDEX idx_core_audit_events_account
  ON core_audit_events(tenant_id, account_id, created_at)
  WHERE account_id IS NOT NULL;
CREATE INDEX idx_core_audit_events_client
  ON core_audit_events(tenant_id, client_id, created_at)
  WHERE client_id IS NOT NULL;
CREATE INDEX idx_core_audit_events_resource
  ON core_audit_events(tenant_id, resource_type, resource_id, created_at)
  WHERE resource_id IS NOT NULL;
CREATE UNIQUE INDEX idx_core_audit_events_inquiry
  ON core_audit_events(tenant_id, inquiry_number)
  WHERE inquiry_number IS NOT NULL;
CREATE UNIQUE INDEX idx_core_audit_events_hold_ver
  ON core_audit_events(resource_id, hold_version)
  WHERE event_category = 'legal_hold' AND hold_version IS NOT NULL;
CREATE INDEX idx_core_audit_events_iceberg_pending
  ON core_audit_events(tenant_id, iceberg_state, updated_at, id)
  WHERE iceberg_state <> 'none';
CREATE INDEX idx_core_audit_events_retention
  ON core_audit_events(tenant_id, retention_until, created_at, id)
  WHERE retention_until IS NOT NULL;
CREATE TABLE config_change_history (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  config_domain TEXT NOT NULL CHECK (config_domain IN ('settings', 'custom_claim_schema', 'directory_auth')),
  target_key TEXT NOT NULL,
  resource_type TEXT,
  version INTEGER,
  operation TEXT NOT NULL,
  actor_id TEXT,
  actor_type TEXT,
  change_source TEXT,
  change_reason TEXT,
  before_json TEXT CHECK (before_json IS NULL OR (json_valid(before_json))),
  after_json TEXT CHECK (after_json IS NULL OR (json_valid(after_json))),
  changes_json TEXT CHECK (changes_json IS NULL OR (json_valid(changes_json))),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_config_change_history_version
  ON config_change_history(tenant_id, config_domain, target_key, version)
  WHERE version IS NOT NULL;
CREATE INDEX idx_config_change_history_lookup
  ON config_change_history(tenant_id, config_domain, target_key, created_at);
CREATE TABLE idempotency_records (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  scope TEXT NOT NULL DEFAULT 'http_api' CHECK (scope IN ('http_api', 'statement_consent', 'client_history', 'custom')),
  actor_id TEXT NOT NULL,
  actor_type TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  resource_id TEXT,
  idempotency_key TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('executing', 'completed', 'applied', 'rejected', 'failed')),
  response_status INTEGER,
  response_body TEXT,
  user_id TEXT,
  account_id TEXT,
  statement_id TEXT,
  is_noop INTEGER NOT NULL DEFAULT 0 CHECK (is_noop IN (0, 1)),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (tenant_id, scope, idempotency_key)
);
CREATE INDEX idx_idempotency_records_expires
  ON idempotency_records(expires_at);
CREATE INDEX idx_idempotency_records_lookup
  ON idempotency_records(tenant_id, actor_id, idempotency_key);
CREATE TABLE identity_subjects (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_type TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  display_label TEXT,
  primary_account_id TEXT,
  risk_tier TEXT,
  assurance_level TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  locale TEXT,
  zoneinfo TEXT,
  profile_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(profile_json) AND json_type(profile_json) = 'object'),
  provenance_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(provenance_json) AND json_type(provenance_json) = 'object'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX idx_identity_subjects_tenant_type
  ON identity_subjects(tenant_id, subject_type, lifecycle_state);
CREATE TABLE identity_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  account_type TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  user_id TEXT,
  primary_subject_id TEXT REFERENCES identity_subjects(id) ON DELETE SET NULL,
  display_label TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  directory_publication_state TEXT NOT NULL DEFAULT 'pending' CHECK (directory_publication_state IN ('pending', 'active_pending_directory', 'active', 'disabled')),
  account_route_generation INTEGER NOT NULL DEFAULT 1 CHECK (account_route_generation >= 1),
  registration_state TEXT NOT NULL DEFAULT 'registered' CHECK (registration_state IN ('guest', 'registered')),
  password_hash TEXT,
  external_id TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_number_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_number_verified IN (0, 1)),
  legal_hold_active INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold_active IN (0, 1)),
  active_legal_hold_id TEXT,
  legal_hold_state TEXT NOT NULL DEFAULT 'inactive' CHECK (legal_hold_state IN ('active', 'inactive')),
  legal_hold_generation INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold_generation >= 0),
  pii_field_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pii_field_keys_json) AND json_type(pii_field_keys_json) = 'array'),
  custom_fields_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom_fields_json) AND json_type(custom_fields_json) = 'object'),
  registration_pending_flow TEXT CHECK (registration_pending_flow IS NULL OR registration_pending_flow IN ('email_code', 'passkey')),
  registration_pending_created_at INTEGER,
  registration_pending_expires_at INTEGER,
  agent_config_json TEXT,
  support_context_json TEXT CHECK (support_context_json IS NULL OR (json_valid(support_context_json) AND json_type(support_context_json) = 'object')),
  support_context_version INTEGER NOT NULL DEFAULT 0 CHECK (support_context_version >= 0),
  support_context_created_by TEXT,
  support_context_updated_by TEXT,
  support_context_created_at INTEGER,
  support_context_updated_at INTEGER,
  launcher_favorites_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(launcher_favorites_json) AND json_type(launcher_favorites_json) = 'array'),
  last_login_at INTEGER,
  suspended_at INTEGER,
  suspended_until INTEGER,
  locked_at INTEGER,
  locked_until INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, id)
);
CREATE INDEX idx_identity_accounts_directory_publication
  ON identity_accounts(tenant_id, directory_publication_state, created_at, id);
CREATE INDEX idx_identity_accounts_external
  ON identity_accounts(tenant_id, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX idx_identity_accounts_primary_subject
  ON identity_accounts(tenant_id, primary_subject_id, account_type);
CREATE INDEX idx_identity_accounts_registration_pending
  ON identity_accounts(tenant_id, registration_pending_created_at, registration_pending_expires_at, user_id)
  WHERE registration_pending_expires_at IS NOT NULL;
CREATE INDEX idx_identity_accounts_registration_state
  ON identity_accounts(tenant_id, registration_state);
CREATE INDEX idx_identity_accounts_tenant_state
  ON identity_accounts(tenant_id, account_type, lifecycle_state);
CREATE INDEX idx_identity_accounts_user
  ON identity_accounts(tenant_id, user_id);
CREATE UNIQUE INDEX idx_identity_accounts_tenant_user_unique
  ON identity_accounts(tenant_id, user_id)
  WHERE user_id IS NOT NULL;
CREATE TABLE subject_account_links (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_id TEXT NOT NULL REFERENCES identity_subjects(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES identity_accounts(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL DEFAULT 'primary',
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  source_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (tenant_id, subject_id, account_id, link_type)
);
CREATE INDEX idx_subject_account_links_account
  ON subject_account_links(tenant_id, account_id, lifecycle_state);
CREATE TABLE contact_points (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_id TEXT REFERENCES identity_subjects(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES identity_accounts(id) ON DELETE CASCADE,
  contact_type TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'primary',
  normalized_hash TEXT,
  search_hash TEXT,
  domain_hash TEXT,
  search_indexes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(search_indexes_json) AND json_type(search_indexes_json) = 'array'),
  value_storage_ref TEXT,
  display_label TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  verification_state TEXT NOT NULL DEFAULT 'unverified',
  verification_type TEXT,
  verification_evidence_ref TEXT,
  verified_at INTEGER,
  verification_expires_at INTEGER,
  verification_revoked_at INTEGER,
  verifications_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(verifications_json) AND json_type(verifications_json) = 'array'),
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX idx_contact_points_lookup
  ON contact_points(tenant_id, contact_type, normalized_hash);
CREATE INDEX idx_contact_points_search_hash
  ON contact_points(tenant_id, contact_type, search_hash)
  WHERE search_hash IS NOT NULL;
CREATE INDEX idx_contact_points_subject
  ON contact_points(tenant_id, subject_id, contact_type, lifecycle_state);
CREATE TABLE identity_bindings (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_id TEXT NOT NULL REFERENCES identity_subjects(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES identity_accounts(id) ON DELETE SET NULL,
  user_id TEXT,
  protocol TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider_subject_key_hash TEXT NOT NULL,
  directory_subject TEXT,
  binding_kind TEXT NOT NULL DEFAULT 'external_subject',
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  assurance_level TEXT,
  trust_context_snapshot_id TEXT,
  lookup_kind TEXT,
  lookup_hash TEXT,
  lookup_hash_version INTEGER NOT NULL DEFAULT 1,
  lookup_indexes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(lookup_indexes_json) AND json_type(lookup_indexes_json) = 'array'),
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  last_seen_at INTEGER,
  UNIQUE (tenant_id, protocol, source_id, provider_subject_key_hash)
);
CREATE INDEX idx_identity_bindings_subject
  ON identity_bindings(tenant_id, subject_id, lifecycle_state);
CREATE INDEX idx_identity_bindings_lookup
  ON identity_bindings(tenant_id, lookup_kind, lookup_hash, lookup_hash_version)
  WHERE lookup_hash IS NOT NULL;
CREATE TABLE identity_onboarding_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  operation_kind TEXT NOT NULL DEFAULT 'account_creation' CHECK (operation_kind IN ('account_creation', 'resolution_candidate', 'directory_jit')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  actor_id TEXT,
  idempotency_key TEXT,
  allocation_idempotency_key TEXT,
  request_hash TEXT,
  user_id TEXT,
  account_id TEXT,
  subject_id TEXT,
  binding_id TEXT,
  source_id TEXT,
  directory_subject TEXT,
  login_identifier TEXT,
  candidate_score INTEGER NOT NULL DEFAULT 0,
  risk_tier TEXT,
  review_task_id TEXT,
  status TEXT NOT NULL DEFAULT 'preparing',
  publication_json TEXT CHECK (publication_json IS NULL OR (json_valid(publication_json))),
  reason_codes_json TEXT CHECK (reason_codes_json IS NULL OR (json_valid(reason_codes_json) AND json_type(reason_codes_json) = 'array')),
  candidates_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidates_json) AND json_type(candidates_json) = 'array'),
  facts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(facts_json) AND json_type(facts_json) = 'object'),
  decided_by TEXT,
  decided_at INTEGER,
  decision_reason TEXT,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_identity_onboarding_actor_idem
  ON identity_onboarding_operations(tenant_id, actor_id, idempotency_key)
  WHERE operation_kind = 'account_creation' AND idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX idx_identity_onboarding_account
  ON identity_onboarding_operations(tenant_id, account_id)
  WHERE operation_kind = 'account_creation' AND account_id IS NOT NULL;
CREATE INDEX idx_identity_onboarding_status
  ON identity_onboarding_operations(tenant_id, operation_kind, status, updated_at);
CREATE TABLE guest_accounts (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  account_id TEXT,
  client_id TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'active' CHECK (phase IN ('active', 'upgrading', 'registered', 'deleting', 'deleted')),
  policy_version TEXT NOT NULL,
  retention_application_id TEXT,
  deletion_due_at INTEGER,
  upgrade_hold_until INTEGER,
  upgrade_operation_id TEXT,
  upgrade_admission_floor INTEGER NOT NULL DEFAULT 0,
  upgraded_at INTEGER,
  upgrade_finalized_at INTEGER,
  upgraded_user_id TEXT,
  upgrade_method TEXT,
  upgrade_provider_id TEXT,
  preserve_sub INTEGER NOT NULL DEFAULT 1 CHECK (preserve_sub IN (0, 1)),
  data_migrated INTEGER NOT NULL DEFAULT 0 CHECK (data_migrated IN (0, 1)),
  primary_device_id TEXT,
  primary_resume_credential_hash TEXT,
  devices_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(devices_json) AND json_type(devices_json) = 'array'),
  upgrades_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(upgrades_json) AND json_type(upgrades_json) = 'array'),
  deletion_operation_id TEXT,
  deletion_route_json TEXT CHECK (deletion_route_json IS NULL OR (json_valid(deletion_route_json))),
  deletion_started_at_ms INTEGER,
  deleted_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  CHECK (deletion_due_at IS NULL OR deletion_due_at >= created_at),
  CHECK (upgrade_hold_until IS NULL OR upgrade_hold_until >= created_at)
);
CREATE INDEX idx_guest_accounts_cleanup
  ON guest_accounts(tenant_id, phase, deletion_due_at, user_id);
CREATE INDEX idx_guest_accounts_created
  ON guest_accounts(tenant_id, created_at, user_id);
CREATE UNIQUE INDEX idx_guest_accounts_resume_cred
  ON guest_accounts(tenant_id, primary_resume_credential_hash)
  WHERE primary_resume_credential_hash IS NOT NULL;
CREATE TABLE legal_holds (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 256),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  subject_type TEXT NOT NULL DEFAULT 'account' CHECK (subject_type = 'account'),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released', 'expired')),
  reason_code TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64),
  case_reference TEXT CHECK (case_reference IS NULL OR length(case_reference) BETWEEN 1 AND 256),
  expires_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 256),
  created_at INTEGER NOT NULL,
  released_by TEXT CHECK (released_by IS NULL OR length(released_by) BETWEEN 1 AND 256),
  released_at INTEGER,
  release_reason TEXT CHECK (release_reason IS NULL OR length(release_reason) BETWEEN 1 AND 256),
  updated_at INTEGER NOT NULL,
  CHECK (expires_at IS NULL OR expires_at >= created_at),
  CHECK ((state = 'active' AND released_by IS NULL AND released_at IS NULL AND release_reason IS NULL) OR (state IN ('released', 'expired') AND released_by IS NOT NULL AND released_at IS NOT NULL AND release_reason IS NOT NULL)),
  CHECK (released_at IS NULL OR released_at >= created_at),
  CHECK (updated_at >= created_at)
);
CREATE UNIQUE INDEX idx_legal_holds_one_active_account
  ON legal_holds(tenant_id, subject_id)
  WHERE subject_type = 'account' AND state = 'active';
CREATE INDEX idx_legal_holds_account_history
  ON legal_holds(tenant_id, subject_id, created_at, id);
CREATE INDEX idx_legal_holds_expiry
  ON legal_holds(state, expires_at, tenant_id, id)
  WHERE expires_at IS NOT NULL;
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  device_name TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  aaguid TEXT,
  rp_id TEXT,
  UNIQUE (tenant_id, credential_id)
);
CREATE INDEX idx_passkeys_credential
  ON passkeys(tenant_id, credential_id);
CREATE INDEX idx_passkeys_routing_authority
  ON passkeys(tenant_id, created_at, id);
CREATE INDEX idx_passkeys_tenant
  ON passkeys(tenant_id, id);
CREATE INDEX idx_passkeys_user
  ON passkeys(tenant_id, user_id);
CREATE TABLE totp_credentials (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  secret_encrypted TEXT NOT NULL,
  secret_key_version INTEGER NOT NULL DEFAULT 1,
  label TEXT,
  algorithm TEXT NOT NULL DEFAULT 'SHA1' CHECK (algorithm IN ('SHA1', 'SHA256')),
  digits INTEGER NOT NULL DEFAULT 6 CHECK (digits IN (6, 8)),
  period INTEGER NOT NULL DEFAULT 30 CHECK (period BETWEEN 15 AND 300),
  window INTEGER NOT NULL DEFAULT 1 CHECK (window BETWEEN 0 AND 2),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  last_used_time_step INTEGER,
  backup_codes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(backup_codes_json) AND json_type(backup_codes_json) = 'array'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  activated_at INTEGER,
  last_used_at INTEGER
);
CREATE INDEX idx_totp_credentials_active_user
  ON totp_credentials(tenant_id, user_id, status);
CREATE INDEX idx_totp_credentials_tenant_user
  ON totp_credentials(tenant_id, user_id);
CREATE TABLE password_reset_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
  created_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default'
);
CREATE INDEX idx_password_reset_user
  ON password_reset_tokens(tenant_id, user_id);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  external_provider_id TEXT,
  external_provider_sub TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  external_provider_sid TEXT
);
CREATE INDEX idx_sessions_expires
  ON sessions(expires_at);
CREATE INDEX idx_sessions_external_provider_sid
  ON sessions(tenant_id, external_provider_id, external_provider_sid)
  WHERE external_provider_sid IS NOT NULL;
CREATE INDEX idx_sessions_tenant
  ON sessions(tenant_id);
CREATE INDEX idx_sessions_user
  ON sessions(tenant_id, user_id);
CREATE TABLE user_token_families (
  jti TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  is_revoked INTEGER NOT NULL DEFAULT 0 CHECK (is_revoked IN (0, 1))
);
CREATE INDEX idx_token_families_client
  ON user_token_families(tenant_id, client_id);
CREATE INDEX idx_token_families_user
  ON user_token_families(tenant_id, user_id);
CREATE TABLE device_installations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  client_id TEXT,
  trust_group_id TEXT,
  source_installation_id TEXT,
  source_client_id TEXT,
  linked_device_secret_id TEXT,
  session_id TEXT,
  display_name TEXT,
  device_platform TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER,
  revoke_reason TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);
CREATE INDEX idx_device_installations_client
  ON device_installations(tenant_id, client_id, is_active);
CREATE INDEX idx_device_installations_linked_secret
  ON device_installations(tenant_id, linked_device_secret_id);
CREATE INDEX idx_device_installations_source
  ON device_installations(tenant_id, source_installation_id, client_id);
CREATE INDEX idx_device_installations_trust_group
  ON device_installations(tenant_id, trust_group_id, is_active);
CREATE INDEX idx_device_installations_user
  ON device_installations(tenant_id, user_id, is_active);
CREATE TABLE device_secrets (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  device_name TEXT,
  device_platform TEXT,
  installation_id TEXT,
  client_id TEXT,
  trust_group_id TEXT,
  source_installation_id TEXT,
  source_client_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  revoke_reason TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);
CREATE INDEX idx_device_secrets_active_expires
  ON device_secrets(is_active, expires_at);
CREATE INDEX idx_device_secrets_client
  ON device_secrets(tenant_id, client_id);
CREATE INDEX idx_device_secrets_installation
  ON device_secrets(tenant_id, installation_id);
CREATE INDEX idx_device_secrets_secret_hash
  ON device_secrets(secret_hash);
CREATE INDEX idx_device_secrets_session_id
  ON device_secrets(session_id);
CREATE INDEX idx_device_secrets_tenant_user
  ON device_secrets(tenant_id, user_id);
CREATE INDEX idx_device_secrets_trust_group
  ON device_secrets(tenant_id, trust_group_id);
CREATE TABLE oauth_clients (
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  description TEXT,
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  response_types TEXT NOT NULL,
  scope TEXT,
  logo_uri TEXT,
  client_uri TEXT,
  policy_uri TEXT,
  tos_uri TEXT,
  contacts TEXT,
  subject_type TEXT DEFAULT 'public',
  sector_identifier_uri TEXT,
  token_endpoint_auth_method TEXT DEFAULT 'client_secret_basic',
  token_exchange_allowed INTEGER NOT NULL DEFAULT 0 CHECK (token_exchange_allowed IN (0, 1)),
  allowed_subject_token_clients TEXT,
  allowed_token_exchange_resources TEXT,
  delegation_mode TEXT DEFAULT 'delegation',
  client_credentials_allowed INTEGER NOT NULL DEFAULT 0 CHECK (client_credentials_allowed IN (0, 1)),
  allowed_scopes TEXT,
  default_scope TEXT,
  default_audience TEXT,
  default_resource TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  is_trusted INTEGER NOT NULL DEFAULT 0 CHECK (is_trusted IN (0, 1)),
  skip_consent INTEGER NOT NULL DEFAULT 0 CHECK (skip_consent IN (0, 1)),
  allow_claims_without_scope INTEGER NOT NULL DEFAULT 0 CHECK (allow_claims_without_scope IN (0, 1)),
  claims_parameter_policy TEXT,
  asc_enabled INTEGER NOT NULL DEFAULT 1 CHECK (asc_enabled IN (0, 1)),
  asc_protected_request_required INTEGER NOT NULL DEFAULT 1 CHECK (asc_protected_request_required IN (0, 1)),
  asc_sao_enabled INTEGER NOT NULL DEFAULT 1 CHECK (asc_sao_enabled IN (0, 1)),
  asc_transformed_claims_enabled INTEGER NOT NULL DEFAULT 1 CHECK (asc_transformed_claims_enabled IN (0, 1)),
  asc_allowed_transformed_claims TEXT,
  backchannel_token_delivery_mode TEXT,
  backchannel_client_notification_endpoint TEXT,
  backchannel_authentication_request_signing_alg TEXT,
  backchannel_user_code_parameter INTEGER NOT NULL DEFAULT 0 CHECK (backchannel_user_code_parameter IN (0, 1)),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  jwks TEXT,
  jwks_uri TEXT,
  userinfo_signed_response_alg TEXT,
  post_logout_redirect_uris TEXT,
  allowed_redirect_origins TEXT,
  backchannel_logout_uri TEXT,
  backchannel_logout_session_required INTEGER NOT NULL DEFAULT 0 CHECK (backchannel_logout_session_required IN (0, 1)),
  frontchannel_logout_uri TEXT,
  frontchannel_logout_session_required INTEGER NOT NULL DEFAULT 0 CHECK (frontchannel_logout_session_required IN (0, 1)),
  logout_webhook_uri TEXT,
  logout_webhook_secret_encrypted TEXT,
  registration_access_token_hash TEXT,
  initiate_login_uri TEXT,
  login_ui_url TEXT,
  id_token_signed_response_alg TEXT,
  request_object_signing_alg TEXT,
  client_secret_hash TEXT,
  software_id TEXT,
  software_version TEXT,
  requestable_scopes TEXT,
  require_pkce INTEGER NOT NULL DEFAULT 0 CHECK (require_pkce IN (0, 1)),
  application_type TEXT DEFAULT 'web',
  trust_group TEXT,
  trust_group_id TEXT,
  browser_public_client_mode TEXT,
  browser_refresh_token_policy TEXT NOT NULL DEFAULT 'disabled',
  native_sso_enabled INTEGER CHECK (native_sso_enabled IS NULL OR native_sso_enabled IN (0, 1)),
  native_channel_allowed INTEGER CHECK (native_channel_allowed IS NULL OR native_channel_allowed IN (0, 1)),
  allowed_channels TEXT,
  device_secret_revoke_enabled INTEGER CHECK (device_secret_revoke_enabled IS NULL OR device_secret_revoke_enabled IN (0, 1)),
  device_secret_revoke_trust_groups TEXT,
  device_secret_introspection_enabled INTEGER CHECK (device_secret_introspection_enabled IS NULL OR device_secret_introspection_enabled IN (0, 1)),
  device_secret_introspection_trust_groups TEXT,
  identity_mapping TEXT,
  authorization_signed_response_alg TEXT,
  authorization_encrypted_response_alg TEXT,
  authorization_encrypted_response_enc TEXT,
  token_endpoint_auth_signing_alg TEXT,
  agent_access_registration_mode TEXT CHECK (agent_access_registration_mode IS NULL OR agent_access_registration_mode IN ('restricted_dcr', 'cimd')),
  agent_access_expires_at INTEGER,
  agent_access_last_used_at INTEGER,
  agent_access_registration_slot INTEGER CHECK (agent_access_registration_slot IS NULL OR (agent_access_registration_slot >= 0 AND agent_access_registration_slot < 20)),
  client_metadata_url TEXT,
  client_metadata_hash TEXT,
  client_metadata_fetched_at INTEGER,
  tls_client_certificate_bound_access_tokens INTEGER NOT NULL DEFAULT 0 CHECK (tls_client_certificate_bound_access_tokens IN (0, 1)),
  minimum_ial TEXT CHECK (minimum_ial IS NULL OR minimum_ial IN ('IAL1', 'IAL2', 'IAL3')),
  information_release_consent TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  webauthn_related_origins TEXT,
  trust_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(trust_policy_json) AND json_type(trust_policy_json) = 'object'),
  PRIMARY KEY (tenant_id, client_id)
);
CREATE INDEX idx_clients_claims_setting
  ON oauth_clients(allow_claims_without_scope);
CREATE INDEX idx_clients_created_at
  ON oauth_clients(created_at);
CREATE INDEX idx_clients_software_id_tenant
  ON oauth_clients(software_id, tenant_id);
CREATE INDEX idx_clients_trusted
  ON oauth_clients(is_trusted);
CREATE INDEX idx_oauth_clients_agent_access_lifecycle
  ON oauth_clients(tenant_id, agent_access_registration_mode, agent_access_expires_at);
CREATE UNIQUE INDEX idx_oauth_clients_agent_access_registration_slot
  ON oauth_clients(tenant_id, agent_access_registration_slot)
  WHERE agent_access_registration_mode = 'restricted_dcr' AND agent_access_registration_slot IS NOT NULL;
CREATE INDEX idx_oauth_clients_application_type
  ON oauth_clients(tenant_id, application_type);
CREATE INDEX idx_oauth_clients_tenant_id
  ON oauth_clients(tenant_id);
CREATE INDEX idx_oauth_clients_trust_group
  ON oauth_clients(tenant_id, trust_group);
CREATE TABLE ciba_requests (
  auth_req_id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  login_hint TEXT,
  login_hint_token TEXT,
  id_token_hint TEXT,
  binding_message TEXT,
  user_code TEXT,
  acr_values TEXT,
  requested_expiry INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('poll', 'ping', 'push')),
  client_notification_token TEXT,
  client_notification_endpoint TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_poll_at INTEGER,
  poll_count INTEGER DEFAULT 0,
  interval INTEGER NOT NULL DEFAULT 5,
  user_id TEXT,
  sub TEXT,
  nonce TEXT,
  token_issued INTEGER NOT NULL DEFAULT 0 CHECK (token_issued IN (0, 1)),
  token_issued_at INTEGER,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE
);
CREATE INDEX idx_ciba_client
  ON ciba_requests(tenant_id, client_id);
CREATE INDEX idx_ciba_status
  ON ciba_requests(tenant_id, status);
CREATE INDEX idx_ciba_user
  ON ciba_requests(tenant_id, user_id);
CREATE TABLE device_codes (
  device_code TEXT PRIMARY KEY NOT NULL,
  user_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  user_id TEXT,
  sub TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_poll_at INTEGER,
  token_issued INTEGER NOT NULL DEFAULT 0 CHECK (token_issued IN (0, 1)),
  token_issued_at INTEGER,
  poll_count INTEGER DEFAULT 0,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE
);
CREATE INDEX idx_device_codes_client_id
  ON device_codes(tenant_id, client_id);
CREATE INDEX idx_device_codes_expires_at
  ON device_codes(expires_at);
CREATE INDEX idx_device_codes_status
  ON device_codes(tenant_id, status);
CREATE INDEX idx_device_codes_user_code
  ON device_codes(user_code);
CREATE TABLE web_origin_registry (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  cors_allowed INTEGER NOT NULL DEFAULT 1 CHECK (cors_allowed IN (0, 1)),
  csp_frame_ancestors TEXT,
  handoff_allowed INTEGER NOT NULL DEFAULT 1 CHECK (handoff_allowed IN (0, 1)),
  iframe_allowed INTEGER NOT NULL DEFAULT 0 CHECK (iframe_allowed IN (0, 1)),
  environment TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, client_id, origin),
  FOREIGN KEY (tenant_id, client_id) REFERENCES oauth_clients(tenant_id, client_id) ON DELETE CASCADE
);
CREATE INDEX idx_web_origin_registry_client
  ON web_origin_registry(tenant_id, client_id, is_active);
CREATE INDEX idx_web_origin_registry_origin
  ON web_origin_registry(tenant_id, origin, is_active);
CREATE TABLE oidc_scopes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  scope_type TEXT NOT NULL DEFAULT 'custom' CHECK (scope_type IN ('system', 'custom')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  localizations_json TEXT CHECK (localizations_json IS NULL OR (json_valid(localizations_json) AND json_type(localizations_json) = 'object')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_oidc_scopes_enabled
  ON oidc_scopes(tenant_id, enabled, name);
CREATE TABLE external_identity_providers (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  slug TEXT,
  protocol TEXT NOT NULL DEFAULT 'oidc' CHECK (protocol IN ('oidc', 'oauth2', 'saml_idp', 'saml_sp')),
  provider_type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 0,
  entity_id TEXT,
  issuer TEXT,
  client_id TEXT,
  client_secret_encrypted TEXT,
  authorization_endpoint TEXT,
  token_endpoint TEXT,
  userinfo_endpoint TEXT,
  jwks_uri TEXT,
  scopes TEXT DEFAULT 'openid email profile',
  token_endpoint_auth_method TEXT DEFAULT 'client_secret_post',
  attribute_mapping TEXT DEFAULT '{}',
  auto_link_email INTEGER NOT NULL DEFAULT 1 CHECK (auto_link_email IN (0, 1)),
  jit_provisioning INTEGER NOT NULL DEFAULT 1 CHECK (jit_provisioning IN (0, 1)),
  require_email_verified INTEGER NOT NULL DEFAULT 1 CHECK (require_email_verified IN (0, 1)),
  always_fetch_userinfo INTEGER NOT NULL DEFAULT 0 CHECK (always_fetch_userinfo IN (0, 1)),
  enable_sso INTEGER NOT NULL DEFAULT 1 CHECK (enable_sso IN (0, 1)),
  use_request_object INTEGER NOT NULL DEFAULT 0 CHECK (use_request_object IN (0, 1)),
  request_object_signing_alg TEXT,
  private_key_jwk_encrypted TEXT,
  public_key_jwk TEXT,
  profile_update_fields TEXT CHECK (profile_update_fields IS NULL OR (json_valid(profile_update_fields) AND json_type(profile_update_fields) = 'array')),
  provider_quirks TEXT DEFAULT '{}',
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json) AND json_type(config_json) = 'object'),
  trust_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(trust_policy_json) AND json_type(trust_policy_json) = 'object'),
  icon_url TEXT,
  icon_name TEXT,
  button_color TEXT,
  button_color_dark TEXT,
  button_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_external_idp_tenant_slug
  ON external_identity_providers(tenant_id, slug)
  WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX idx_external_idp_saml_entity_id
  ON external_identity_providers(tenant_id, provider_type, entity_id)
  WHERE provider_type IN ('saml_idp', 'saml_sp') AND entity_id IS NOT NULL;
CREATE INDEX idx_external_idp_tenant_enabled
  ON external_identity_providers(tenant_id, protocol, enabled, priority);
CREATE INDEX idx_external_idp_provider_type
  ON external_identity_providers(tenant_id, provider_type);
CREATE TABLE external_idp_auth_states (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT,
  provider_id TEXT NOT NULL REFERENCES external_identity_providers(id) ON DELETE CASCADE,
  state TEXT NOT NULL UNIQUE,
  nonce TEXT,
  code_verifier TEXT,
  code_challenge TEXT,
  flow_id TEXT,
  redirect_uri TEXT NOT NULL,
  user_id TEXT,
  session_id TEXT,
  original_auth_request TEXT,
  max_age INTEGER,
  acr_values TEXT,
  prompt TEXT,
  enable_sso INTEGER NOT NULL DEFAULT 1 CHECK (enable_sso IN (0, 1)),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER,
  reauth_challenge_id TEXT,
  reauth_requested_at INTEGER,
  invite_id TEXT,
  invite_reservation_id TEXT,
  attempt_interaction_id TEXT,
  flow_challenge_id TEXT
);
CREATE INDEX idx_external_idp_auth_states_consumed_at
  ON external_idp_auth_states(consumed_at);
CREATE INDEX idx_external_idp_auth_states_expires_at
  ON external_idp_auth_states(expires_at);
CREATE INDEX idx_external_idp_auth_states_state
  ON external_idp_auth_states(state);
CREATE TABLE external_idp_data_deletion_requests (
  tenant_id TEXT NOT NULL,
  confirmation_code TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'retained')),
  account_id TEXT,
  unlink_operation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (tenant_id, confirmation_code),
  CHECK ((state = 'pending' AND account_id IS NOT NULL AND unlink_operation_id IS NOT NULL AND completed_at IS NULL) OR (state = 'completed' AND account_id IS NULL AND unlink_operation_id IS NULL AND completed_at IS NOT NULL) OR (state = 'retained' AND account_id IS NULL AND unlink_operation_id IS NULL AND completed_at IS NULL))
);
CREATE INDEX idx_external_idp_data_deletion_requests_created
  ON external_idp_data_deletion_requests(tenant_id, created_at);
CREATE TABLE external_lifecycle_signals (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'signal_event' CHECK (record_kind IN ('signal_event', 'revocation_receipt')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  source_type TEXT,
  source_id TEXT,
  source_event_id TEXT,
  source_timestamp INTEGER,
  observed_at INTEGER,
  binding_version TEXT,
  payload_ref TEXT,
  signal_type TEXT,
  dedupe_key TEXT,
  processing_state TEXT NOT NULL DEFAULT 'pending',
  subject_id TEXT,
  account_id TEXT,
  target_id TEXT,
  decision TEXT,
  propagation_targets_json TEXT CHECK (propagation_targets_json IS NULL OR (json_valid(propagation_targets_json))),
  reason_codes_json TEXT CHECK (reason_codes_json IS NULL OR (json_valid(reason_codes_json))),
  decision_json TEXT CHECK (decision_json IS NULL OR (json_valid(decision_json) AND json_type(decision_json) = 'object')),
  revocation_receipt_json TEXT CHECK (revocation_receipt_json IS NULL OR (json_valid(revocation_receipt_json) AND json_type(revocation_receipt_json) = 'object')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_external_lifecycle_signals_dedupe
  ON external_lifecycle_signals(tenant_id, source_type, source_id, dedupe_key)
  WHERE record_kind = 'signal_event' AND dedupe_key IS NOT NULL;
CREATE INDEX idx_external_lifecycle_signals_account
  ON external_lifecycle_signals(tenant_id, account_id, source_event_id, id)
  WHERE account_id IS NOT NULL;
CREATE INDEX idx_external_lifecycle_signals_state
  ON external_lifecycle_signals(tenant_id, record_kind, processing_state, created_at);
CREATE TABLE directory_connectors (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'instance' CHECK (record_kind IN ('instance', 'tenant_policy', 'release_advisory')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  connector_id TEXT,
  instance_id TEXT,
  display_name TEXT,
  transport TEXT,
  version TEXT,
  release_channel TEXT NOT NULL DEFAULT 'stable',
  started_at TEXT,
  first_seen_at INTEGER,
  last_seen_at INTEGER,
  status TEXT,
  health_status TEXT,
  health_summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(health_summary_json) AND json_type(health_summary_json) = 'object'),
  config_fingerprint TEXT,
  config_categories_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(config_categories_json) AND json_type(config_categories_json) = 'array'),
  drift_severity TEXT NOT NULL DEFAULT 'none' CHECK (drift_severity IN ('none', 'warning', 'critical')),
  deactivated_at INTEGER,
  deactivated_by TEXT,
  deactivation_reason TEXT,
  email_code_fallback_mode TEXT,
  authrim_audit_retention_days INTEGER,
  wordwarden_local_retention_days INTEGER,
  artifact_delete_grace_hours INTEGER,
  severity TEXT,
  affected_versions_json TEXT CHECK (affected_versions_json IS NULL OR (json_valid(affected_versions_json) AND json_type(affected_versions_json) = 'array')),
  fixed_version TEXT,
  summary TEXT,
  release_url TEXT,
  published_at INTEGER,
  policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy_json) AND json_type(policy_json) = 'object'),
  retention_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(retention_json) AND json_type(retention_json) = 'object'),
  advisories_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(advisories_json) AND json_type(advisories_json) = 'array'),
  episodes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(episodes_json) AND json_type(episodes_json) = 'array'),
  updated_by TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_directory_connectors_instance_unique
  ON directory_connectors(tenant_id, connector_id, instance_id)
  WHERE record_kind = 'instance';
CREATE UNIQUE INDEX idx_directory_connectors_tenant_policy_unique
  ON directory_connectors(tenant_id)
  WHERE record_kind = 'tenant_policy';
CREATE INDEX idx_directory_connectors_status
  ON directory_connectors(tenant_id, record_kind, connector_id, status, last_seen_at);
CREATE TABLE directory_migration_campaigns (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled', 'draft', 'active', 'paused', 'archived')),
  mode TEXT NOT NULL DEFAULT 'directory_login_allowed' CHECK (mode IN ('directory_login_allowed', 'prompt_passkey', 'grace_then_require_passkey', 'require_passkey_after_directory', 'disabled')),
  passkey_prompt_mode TEXT NOT NULL DEFAULT 'campaign_only' CHECK (passkey_prompt_mode IN ('none', 'optional', 'campaign_only')),
  email_code_fallback_mode TEXT NOT NULL DEFAULT 'migration_recovery' CHECK (email_code_fallback_mode IN ('tenant_default', 'migration_recovery', 'directory_unavailable_recovery', 'admin_invitation_only', 'login_method', 'disabled')),
  grace_period_days INTEGER NOT NULL DEFAULT 30,
  transaction_ttl_seconds INTEGER NOT NULL DEFAULT 600,
  enforcement_start_mode TEXT NOT NULL DEFAULT 'first_directory_login' CHECK (enforcement_start_mode IN ('first_directory_login')),
  target_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(target_policy_json) AND json_type(target_policy_json) = 'object'),
  is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1)),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_directory_migration_campaigns_status
  ON directory_migration_campaigns(tenant_id, status, updated_at);
CREATE TABLE directory_migration_user_states (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'user_state' CHECK (record_kind IN ('user_state', 'transaction', 'identity_link', 'jit_pending')),
  tenant_id TEXT NOT NULL,
  campaign_id TEXT,
  connector_id TEXT,
  directory_subject TEXT,
  user_id TEXT,
  account_id TEXT,
  login_identifier TEXT,
  cohort_key TEXT,
  state TEXT NOT NULL DEFAULT 'eligible',
  scope TEXT,
  token_hash TEXT,
  request_id TEXT,
  authorization_challenge_id TEXT,
  attempt_interaction_id TEXT,
  first_directory_login_at INTEGER,
  last_login_at INTEGER,
  prompted_at INTEGER,
  deferred_until INTEGER,
  passkey_required_at INTEGER,
  enrolled_at INTEGER,
  completed_at INTEGER,
  expires_at INTEGER,
  decided_at INTEGER,
  decided_by TEXT,
  decision_reason TEXT,
  linked_user_id TEXT,
  blocked_reason TEXT,
  recovery_reason TEXT,
  reset_count INTEGER NOT NULL DEFAULT 0,
  last_reset_at INTEGER,
  last_reset_by TEXT,
  last_reset_reason TEXT,
  facts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(facts_json) AND json_type(facts_json) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_dir_mig_user_states_camp_user
  ON directory_migration_user_states(tenant_id, campaign_id, user_id)
  WHERE record_kind = 'user_state' AND campaign_id IS NOT NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_dir_mig_user_states_camp_subj
  ON directory_migration_user_states(tenant_id, campaign_id, connector_id, directory_subject)
  WHERE record_kind = 'user_state' AND campaign_id IS NOT NULL AND connector_id IS NOT NULL AND directory_subject IS NOT NULL;
CREATE UNIQUE INDEX idx_dir_mig_user_states_tx_token
  ON directory_migration_user_states(tenant_id, token_hash)
  WHERE record_kind = 'transaction' AND token_hash IS NOT NULL;
CREATE UNIQUE INDEX idx_dir_mig_user_states_link_subj
  ON directory_migration_user_states(tenant_id, record_kind, connector_id, directory_subject)
  WHERE record_kind IN ('identity_link', 'jit_pending') AND connector_id IS NOT NULL AND directory_subject IS NOT NULL;
CREATE INDEX idx_dir_mig_user_states_lookup
  ON directory_migration_user_states(tenant_id, record_kind, state, updated_at);
CREATE INDEX idx_dir_mig_user_states_user
  ON directory_migration_user_states(tenant_id, user_id, updated_at)
  WHERE user_id IS NOT NULL;
CREATE TABLE screens (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  screen_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  screen_kind TEXT NOT NULL CHECK (screen_kind IN ('registration', 'profile_completion', 'login', 'consent', 'code_input', 'account', 'custom')),
  fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
  localizations_json TEXT CHECK (localizations_json IS NULL OR (json_valid(localizations_json) AND json_type(localizations_json) = 'object')),
  settings_json TEXT CHECK (settings_json IS NULL OR (json_valid(settings_json) AND json_type(settings_json) = 'object')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, screen_key)
);
CREATE INDEX idx_screens_kind
  ON screens(tenant_id, screen_kind, is_active);
CREATE TABLE flows (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT,
  profile_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  graph_definition TEXT NOT NULL CHECK (json_valid(graph_definition)),
  compiled_plan TEXT CHECK (compiled_plan IS NULL OR (json_valid(compiled_plan))),
  version TEXT NOT NULL DEFAULT '1.0.0',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  slug TEXT,
  display_name TEXT,
  kind TEXT NOT NULL DEFAULT 'login',
  status TEXT NOT NULL DEFAULT 'draft',
  draft_editor_json TEXT CHECK (draft_editor_json IS NULL OR (json_valid(draft_editor_json))),
  draft_runtime_base_json TEXT CHECK (draft_runtime_base_json IS NULL OR (json_valid(draft_runtime_base_json))),
  published_version_id TEXT,
  deleted_at INTEGER,
  template_id TEXT
);
CREATE INDEX idx_flows_builtin
  ON flows(is_builtin);
CREATE INDEX idx_flows_client
  ON flows(tenant_id, client_id);
CREATE INDEX idx_flows_lookup
  ON flows(tenant_id, client_id, profile_id, is_active);
CREATE INDEX idx_flows_profile
  ON flows(tenant_id, profile_id);
CREATE INDEX idx_flows_runtime_kind_status
  ON flows(tenant_id, kind, status);
CREATE INDEX idx_flows_runtime_slug
  ON flows(tenant_id, slug, deleted_at);
CREATE INDEX idx_flows_template_id
  ON flows(tenant_id, template_id);
CREATE INDEX idx_flows_tenant
  ON flows(tenant_id, is_active);
CREATE TABLE flow_versions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  schema_version TEXT NOT NULL,
  runtime_snapshot_json TEXT NOT NULL CHECK (json_valid(runtime_snapshot_json)),
  editor_snapshot_json TEXT CHECK (editor_snapshot_json IS NULL OR (json_valid(editor_snapshot_json))),
  validation_result_json TEXT NOT NULL CHECK (json_valid(validation_result_json)),
  published_by TEXT,
  published_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, flow_id, version_number)
);
CREATE INDEX idx_flow_versions_lookup
  ON flow_versions(tenant_id, flow_id, version_number);
CREATE INDEX idx_flow_versions_published
  ON flow_versions(tenant_id, flow_id, published_at);
CREATE TABLE flow_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  target_type TEXT NOT NULL CHECK (target_type IN ('tenant', 'oidc_client', 'saml_sp', 'credential_profile')),
  target_id TEXT,
  flow_kind TEXT NOT NULL,
  flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((target_type = 'tenant' AND target_id IS NULL) OR (target_type IN ('oidc_client', 'saml_sp', 'credential_profile') AND target_id IS NOT NULL))
);
CREATE INDEX idx_flow_assignments_flow
  ON flow_assignments(tenant_id, flow_id);
CREATE INDEX idx_flow_assignments_target
  ON flow_assignments(tenant_id, target_type, target_id, flow_kind);
CREATE UNIQUE INDEX idx_flow_assignments_tenant_unique
  ON flow_assignments(tenant_id, target_type, flow_kind)
  WHERE target_id IS NULL;
CREATE UNIQUE INDEX idx_flow_assignments_target_unique
  ON flow_assignments(tenant_id, target_type, target_id, flow_kind)
  WHERE target_id IS NOT NULL;
CREATE INDEX idx_flow_assignments_tenant_default
  ON flow_assignments(tenant_id, target_type, flow_kind, target_id);
CREATE TABLE flow_interactions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  flow_version_id TEXT NOT NULL REFERENCES flow_versions(id) ON DELETE CASCADE,
  user_id TEXT,
  client_id TEXT,
  saml_sp_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('created', 'active', 'completed', 'expired', 'failed')),
  current_node_id TEXT,
  current_step_id TEXT,
  current_step_index INTEGER NOT NULL DEFAULT 0,
  steps_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps_json) AND json_type(steps_json) = 'array'),
  contract_hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  context_json TEXT CHECK (context_json IS NULL OR (json_valid(context_json))),
  submit_claim_id TEXT,
  submit_claim_expires_at INTEGER
);
CREATE INDEX idx_flow_interactions_expiration
  ON flow_interactions(tenant_id, expires_at);
CREATE INDEX idx_flow_interactions_lookup
  ON flow_interactions(tenant_id, id);
CREATE INDEX idx_flow_interactions_state_expiration
  ON flow_interactions(tenant_id, state, expires_at);
CREATE INDEX idx_flow_interactions_state_updated
  ON flow_interactions(tenant_id, state, updated_at, id);
CREATE TABLE consent_statements (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  slug TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'custom',
  legal_basis TEXT NOT NULL DEFAULT 'consent',
  processing_purpose TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  record_retention_days INTEGER,
  withdrawal_allowed INTEGER NOT NULL DEFAULT 1 CHECK (withdrawal_allowed IN (0, 1)),
  withdrawal_impact TEXT,
  reconsent_on_version_change INTEGER NOT NULL DEFAULT 1 CHECK (reconsent_on_version_change IN (0, 1)),
  reconsent_interval_days INTEGER,
  definition_generation INTEGER NOT NULL DEFAULT 0 CHECK (definition_generation BETWEEN 0 AND 9007199254740991),
  closed_generation INTEGER NOT NULL DEFAULT 0 CHECK (closed_generation BETWEEN 0 AND 9007199254740991),
  retired_at INTEGER,
  required_consent_version TEXT,
  UNIQUE (tenant_id, slug)
);
CREATE INDEX idx_consent_statements_tenant
  ON consent_statements(tenant_id, is_active);
CREATE TABLE consent_statement_versions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  statement_id TEXT NOT NULL REFERENCES consent_statements(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'url',
  effective_at INTEGER NOT NULL,
  content_hash TEXT,
  is_current INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1)),
  current_statement_guard TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  localizations_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(localizations_json) AND json_type(localizations_json) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  effective_until INTEGER,
  UNIQUE (tenant_id, statement_id, version)
);
CREATE INDEX idx_csv_effective
  ON consent_statement_versions(effective_at);
CREATE INDEX idx_csv_statement
  ON consent_statement_versions(statement_id, is_current);
CREATE UNIQUE INDEX idx_csv_unique_current
  ON consent_statement_versions(tenant_id, current_statement_guard)
  WHERE current_statement_guard IS NOT NULL;
CREATE TABLE user_consent_records (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'statement' CHECK (record_kind IN ('statement', 'flow_decision')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  account_id TEXT,
  actor_user_id TEXT,
  statement_id TEXT NOT NULL,
  version_id TEXT,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'granted',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  withdrawal_generation INTEGER NOT NULL DEFAULT 0,
  granted_at INTEGER,
  withdrawn_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER,
  client_id TEXT,
  saml_sp_id TEXT,
  protocol TEXT,
  consent_kind TEXT,
  recipient_type TEXT,
  recipient_id TEXT,
  binding_type TEXT,
  binding_key TEXT,
  resource_type TEXT,
  resource_id TEXT,
  purpose_key TEXT,
  policy_id TEXT,
  flow_id TEXT,
  flow_version_id TEXT,
  flow_node_id TEXT,
  decision TEXT,
  selected_value TEXT,
  selected_options_json TEXT CHECK (selected_options_json IS NULL OR (json_valid(selected_options_json))),
  released_scopes_json TEXT CHECK (released_scopes_json IS NULL OR (json_valid(released_scopes_json))),
  released_claims_json TEXT CHECK (released_claims_json IS NULL OR (json_valid(released_claims_json))),
  released_attributes_json TEXT CHECK (released_attributes_json IS NULL OR (json_valid(released_attributes_json))),
  evidence_json TEXT CHECK (evidence_json IS NULL OR (json_valid(evidence_json))),
  ip_address_hash TEXT,
  user_agent TEXT,
  receipt_id TEXT,
  retain_until INTEGER,
  consent_settings_snapshot_at INTEGER,
  record_retention_days_snapshot INTEGER,
  reconsent_interval_days_snapshot INTEGER,
  content_hash TEXT,
  history_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(history_json) AND json_type(history_json) = 'array'),
  retention_permit_json TEXT CHECK (retention_permit_json IS NULL OR (json_valid(retention_permit_json) AND json_type(retention_permit_json) = 'object')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_ucr_unique_statement
  ON user_consent_records(tenant_id, user_id, statement_id)
  WHERE record_kind = 'statement';
CREATE INDEX idx_ucr_expires
  ON user_consent_records(expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX idx_ucr_retain_until
  ON user_consent_records(retain_until)
  WHERE retain_until IS NOT NULL;
CREATE INDEX idx_ucr_statement
  ON user_consent_records(tenant_id, statement_id);
CREATE INDEX idx_ucr_status
  ON user_consent_records(status);
CREATE INDEX idx_ucr_user
  ON user_consent_records(tenant_id, user_id, record_kind);
CREATE INDEX idx_ucr_recipient
  ON user_consent_records(tenant_id, recipient_type, recipient_id, created_at)
  WHERE recipient_id IS NOT NULL;
CREATE TABLE protocol_release_consents (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  protocol TEXT NOT NULL CHECK (protocol IN ('oauth2', 'saml')),
  user_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'refused')),
  scope TEXT,
  selected_scopes TEXT,
  privacy_policy_version TEXT,
  tos_version TEXT,
  consent_version INTEGER NOT NULL DEFAULT 1,
  consent_generation INTEGER NOT NULL DEFAULT 0,
  decision_revision INTEGER NOT NULL DEFAULT 1,
  refused INTEGER NOT NULL DEFAULT 0 CHECK (refused IN (0, 1)),
  presented_json TEXT CHECK (presented_json IS NULL OR (json_valid(presented_json))),
  approved_json TEXT CHECK (approved_json IS NULL OR (json_valid(approved_json))),
  declined_json TEXT CHECK (declined_json IS NULL OR (json_valid(declined_json))),
  labels_json TEXT CHECK (labels_json IS NULL OR (json_valid(labels_json))),
  release_mode TEXT,
  release_basis TEXT,
  operation_id TEXT,
  granted_at INTEGER,
  decided_at INTEGER,
  expires_at INTEGER,
  revocation_generation INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, protocol, user_id, target_id)
);
CREATE INDEX idx_protocol_release_consents_target
  ON protocol_release_consents(tenant_id, protocol, target_id);
CREATE INDEX idx_protocol_release_consents_user
  ON protocol_release_consents(tenant_id, user_id, protocol);
CREATE INDEX idx_protocol_release_consents_expires
  ON protocol_release_consents(expires_at)
  WHERE expires_at IS NOT NULL;
CREATE TABLE custom_claim_schemas (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  field_key TEXT NOT NULL,
  active_field_key TEXT,
  display_label TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'string',
  is_pii INTEGER NOT NULL DEFAULT 0 CHECK (is_pii IN (0, 1)),
  is_required INTEGER NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  validation_rules TEXT CHECK (validation_rules IS NULL OR (json_valid(validation_rules))),
  include_in_id_token INTEGER NOT NULL DEFAULT 0 CHECK (include_in_id_token IN (0, 1)),
  include_in_userinfo INTEGER NOT NULL DEFAULT 0 CHECK (include_in_userinfo IN (0, 1)),
  include_in_introspection INTEGER NOT NULL DEFAULT 0 CHECK (include_in_introspection IN (0, 1)),
  required_scopes TEXT CHECK (required_scopes IS NULL OR (json_valid(required_scopes))),
  scope_mode TEXT NOT NULL DEFAULT 'any' CHECK (scope_mode IN ('all', 'any')),
  is_searchable INTEGER NOT NULL DEFAULT 1 CHECK (is_searchable IN (0, 1)),
  is_exportable INTEGER NOT NULL DEFAULT 1 CHECK (is_exportable IN (0, 1)),
  is_vc_claim INTEGER NOT NULL DEFAULT 0 CHECK (is_vc_claim IN (0, 1)),
  claim_namespace TEXT,
  description TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  schema_version INTEGER NOT NULL DEFAULT 1,
  operation_status TEXT NOT NULL DEFAULT 'active',
  operation_detail TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  show_on_registration INTEGER NOT NULL DEFAULT 0 CHECK (show_on_registration IN (0, 1)),
  registration_required INTEGER NOT NULL DEFAULT 0 CHECK (registration_required IN (0, 1)),
  registration_order INTEGER NOT NULL DEFAULT 0,
  registration_placeholder TEXT,
  ui_group_key TEXT,
  ui_group_label TEXT,
  ui_group_order INTEGER NOT NULL DEFAULT 0,
  ui_field_order INTEGER NOT NULL DEFAULT 0,
  examples_json TEXT CHECK (examples_json IS NULL OR (json_valid(examples_json))),
  cardinality TEXT NOT NULL DEFAULT 'single' CHECK (cardinality IN ('single', 'multi')),
  usage_bindings_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(usage_bindings_json) AND json_type(usage_bindings_json) = 'array')
);
CREATE INDEX idx_ccs_operation
  ON custom_claim_schemas(operation_status);
CREATE INDEX idx_ccs_tenant_active
  ON custom_claim_schemas(tenant_id, is_active, display_order);
CREATE INDEX idx_ccs_tenant_key
  ON custom_claim_schemas(tenant_id, field_key);
CREATE UNIQUE INDEX uniq_ccs_active_key
  ON custom_claim_schemas(tenant_id, active_field_key)
  WHERE active_field_key IS NOT NULL;
CREATE TABLE roles (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  description TEXT,
  permissions_json TEXT NOT NULL CHECK (json_valid(permissions_json)),
  created_at INTEGER NOT NULL,
  role_type TEXT NOT NULL DEFAULT 'custom',
  is_assignable INTEGER NOT NULL DEFAULT 1 CHECK (is_assignable IN (0, 1)),
  display_name TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  updated_at INTEGER,
  grant_tier INTEGER NOT NULL DEFAULT 1 CHECK (grant_tier >= 1),
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_roles_name
  ON roles(tenant_id, name);
CREATE INDEX idx_roles_role_type
  ON roles(role_type);
CREATE INDEX idx_roles_tenant_id
  ON roles(tenant_id, id);
CREATE TABLE role_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  subject_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_target TEXT NOT NULL DEFAULT '',
  assignment_source TEXT NOT NULL DEFAULT 'manual',
  source_id TEXT,
  ownership_policy TEXT,
  revoke_policy TEXT,
  protected_until INTEGER,
  ownership_json TEXT CHECK (ownership_json IS NULL OR (json_valid(ownership_json) AND json_type(ownership_json) = 'object')),
  expires_at INTEGER,
  assigned_by TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_role_assignments_role
  ON role_assignments(tenant_id, role_id);
CREATE INDEX idx_role_assignments_subject
  ON role_assignments(tenant_id, subject_id);
CREATE TABLE role_assignment_rules (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  rule_kind TEXT NOT NULL DEFAULT 'rbac' CHECK (rule_kind IN ('rbac', 'provisioning')),
  name TEXT NOT NULL,
  description TEXT,
  role_id TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT,
  scope_target TEXT NOT NULL DEFAULT '',
  provisioning_rule_type TEXT,
  target_type TEXT,
  target_id TEXT,
  conditions_json TEXT NOT NULL CHECK (json_valid(conditions_json)),
  actions_json TEXT NOT NULL CHECK (json_valid(actions_json)),
  priority INTEGER NOT NULL DEFAULT 0,
  stop_processing INTEGER NOT NULL DEFAULT 0 CHECK (stop_processing IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  valid_from INTEGER,
  valid_until INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_rar_evaluation
  ON role_assignment_rules(tenant_id, rule_kind, is_active, priority);
CREATE INDEX idx_rar_role
  ON role_assignment_rules(role_id);
CREATE TABLE groups (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  group_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  parent_group_id TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'static' CHECK (kind IN ('static', 'dynamic', 'scim', 'provisioned')),
  external_id TEXT,
  rule_revision INTEGER,
  UNIQUE (tenant_id, group_key),
  CHECK (kind = 'dynamic' OR rule_revision IS NULL)
);
CREATE INDEX idx_groups_tenant_state
  ON groups(tenant_id, lifecycle_state, display_name);
CREATE TABLE group_memberships (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  assignment_source TEXT NOT NULL CHECK (assignment_source IN ('manual', 'scim', 'rule', 'dynamic', 'invitation', 'provisioning')),
  source_ref TEXT NOT NULL DEFAULT '',
  ownership_json TEXT CHECK (ownership_json IS NULL OR (json_valid(ownership_json) AND json_type(ownership_json) = 'object')),
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  starts_at INTEGER,
  expires_at INTEGER,
  stale_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, group_id, subject_id, assignment_source, source_ref)
);
CREATE INDEX idx_group_memberships_group
  ON group_memberships(tenant_id, group_id, lifecycle_state);
CREATE INDEX idx_group_memberships_subject
  ON group_memberships(tenant_id, subject_id, lifecycle_state);
CREATE TABLE group_role_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_target TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  assigned_by TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, group_id, role_id, scope_type, scope_target)
);
CREATE INDEX idx_group_roles_group
  ON group_role_assignments(tenant_id, group_id);
CREATE INDEX idx_group_roles_role
  ON group_role_assignments(tenant_id, role_id);
CREATE TABLE dynamic_group_rules (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  write_token TEXT NOT NULL,
  actor_id TEXT,
  revisions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(revisions_json) AND json_type(revisions_json) = 'array'),
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE dynamic_group_evaluations (
  tenant_id TEXT NOT NULL,
  eval_kind TEXT NOT NULL CHECK (eval_kind IN ('user_evaluation', 'shard_scan')),
  eval_key TEXT NOT NULL,
  user_id TEXT,
  binding_ref TEXT,
  input_revision INTEGER NOT NULL DEFAULT 1,
  generation INTEGER NOT NULL DEFAULT 0,
  publication_generation TEXT,
  rule_version INTEGER NOT NULL DEFAULT 0,
  core_version INTEGER NOT NULL DEFAULT -1,
  pii_version INTEGER NOT NULL DEFAULT -1,
  metadata_version INTEGER NOT NULL DEFAULT -1,
  epoch INTEGER NOT NULL DEFAULT -1,
  result_json TEXT CHECK (result_json IS NULL OR (json_valid(result_json))),
  route_version TEXT NOT NULL DEFAULT '',
  evaluated_at INTEGER,
  published_at INTEGER,
  invalidation_pending INTEGER NOT NULL DEFAULT 0 CHECK (invalidation_pending IN (0, 1)),
  unknown_groups_json TEXT CHECK (unknown_groups_json IS NULL OR (json_valid(unknown_groups_json))),
  cursor_id TEXT NOT NULL DEFAULT '',
  processed INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, eval_kind, eval_key)
);
CREATE INDEX idx_dynamic_group_eval_pending_pub
  ON dynamic_group_evaluations(tenant_id, invalidation_pending)
  WHERE eval_kind = 'user_evaluation' AND invalidation_pending = 1;
CREATE INDEX idx_dynamic_group_eval_status
  ON dynamic_group_evaluations(tenant_id, eval_kind, status, updated_at);
CREATE TABLE policy_rules (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  effect TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  resource_types TEXT,
  actions TEXT,
  conditions TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(conditions) AND json_type(conditions) = 'array'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_policy_rules_priority
  ON policy_rules(tenant_id, priority);
CREATE INDEX idx_policy_rules_tenant
  ON policy_rules(tenant_id, enabled);
CREATE TABLE token_claim_rules (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  description TEXT,
  token_type TEXT NOT NULL DEFAULT 'access',
  conditions_json TEXT NOT NULL CHECK (json_valid(conditions_json)),
  actions_json TEXT NOT NULL CHECK (json_valid(actions_json)),
  priority INTEGER NOT NULL DEFAULT 0,
  stop_processing INTEGER NOT NULL DEFAULT 0 CHECK (stop_processing IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  valid_from INTEGER,
  valid_until INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, name)
);
CREATE INDEX idx_tcr_evaluation
  ON token_claim_rules(tenant_id, token_type, is_active, priority, created_at);
CREATE TABLE relation_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  relation_name TEXT NOT NULL,
  definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
  description TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, object_type, relation_name)
);
CREATE INDEX idx_relation_defs_active
  ON relation_definitions(tenant_id, is_active);
CREATE INDEX idx_relation_defs_lookup
  ON relation_definitions(tenant_id, object_type, relation_name);
CREATE INDEX idx_relation_defs_tenant_object
  ON relation_definitions(tenant_id, object_type);
CREATE TABLE relationships (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  relationship_type TEXT NOT NULL,
  from_type TEXT NOT NULL DEFAULT 'subject',
  from_id TEXT NOT NULL,
  to_type TEXT NOT NULL DEFAULT 'subject',
  to_id TEXT NOT NULL,
  permission_level TEXT NOT NULL DEFAULT 'full',
  expires_at INTEGER,
  is_bidirectional INTEGER NOT NULL DEFAULT 0 CHECK (is_bidirectional IN (0, 1)),
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  evidence_type TEXT DEFAULT 'manual',
  evidence_ref TEXT,
  from_relation TEXT
);
CREATE INDEX idx_relationships_evidence_type
  ON relationships(tenant_id, evidence_type);
CREATE INDEX idx_relationships_expires_at
  ON relationships(expires_at);
CREATE INDEX idx_relationships_from
  ON relationships(tenant_id, from_type, from_id);
CREATE INDEX idx_relationships_tenant_id
  ON relationships(tenant_id, id);
CREATE INDEX idx_relationships_to
  ON relationships(tenant_id, to_type, to_id);
CREATE INDEX idx_relationships_type
  ON relationships(tenant_id, relationship_type);
CREATE UNIQUE INDEX idx_relationships_unique
  ON relationships(tenant_id, relationship_type, from_type, from_id, to_type, to_id);
CREATE TABLE relationship_closure (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  ancestor_type TEXT NOT NULL,
  ancestor_id TEXT NOT NULL,
  descendant_type TEXT NOT NULL,
  descendant_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  depth INTEGER NOT NULL,
  path_json TEXT,
  effective_permission TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, ancestor_type, ancestor_id, descendant_type, descendant_id, relation)
);
CREATE INDEX idx_closure_ancestor_lookup
  ON relationship_closure(tenant_id, ancestor_type, ancestor_id, relation);
CREATE INDEX idx_closure_depth
  ON relationship_closure(tenant_id, depth);
CREATE INDEX idx_closure_descendant_lookup
  ON relationship_closure(tenant_id, descendant_type, descendant_id, relation);
CREATE TABLE resource_permissions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  permission_kind TEXT NOT NULL DEFAULT 'resource_permission' CHECK (permission_kind IN ('resource_permission', 'entitlement')),
  subject_type TEXT NOT NULL DEFAULT 'user',
  subject_id TEXT NOT NULL,
  account_id TEXT,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  actions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(actions_json)),
  condition_json TEXT CHECK (condition_json IS NULL OR (json_valid(condition_json))),
  value_json TEXT CHECK (value_json IS NULL OR (json_valid(value_json))),
  source_id TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active',
  expires_at INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  granted_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_rp_unique_resource_perm
  ON resource_permissions(tenant_id, subject_type, subject_id, resource_type, resource_id)
  WHERE permission_kind = 'resource_permission';
CREATE UNIQUE INDEX idx_rp_unique_entitlement_no_acc
  ON resource_permissions(tenant_id, resource_type, resource_id, subject_id)
  WHERE permission_kind = 'entitlement' AND account_id IS NULL;
CREATE UNIQUE INDEX idx_rp_unique_entitlement_with_acc
  ON resource_permissions(tenant_id, resource_type, resource_id, subject_id, account_id)
  WHERE permission_kind = 'entitlement' AND account_id IS NOT NULL;
CREATE INDEX idx_rp_expires
  ON resource_permissions(expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX idx_rp_lookup
  ON resource_permissions(tenant_id, permission_kind, subject_type, subject_id, resource_type, is_active);
CREATE INDEX idx_rp_resource
  ON resource_permissions(tenant_id, resource_type, resource_id, is_active);
CREATE TABLE check_api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  allowed_operations TEXT DEFAULT '["check"]',
  rate_limit_tier TEXT DEFAULT 'moderate',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  expires_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_check_api_keys_client
  ON check_api_keys(client_id);
CREATE UNIQUE INDEX idx_check_api_keys_hash
  ON check_api_keys(key_hash);
CREATE INDEX idx_check_api_keys_prefix
  ON check_api_keys(key_prefix);
CREATE INDEX idx_check_api_keys_tenant_active
  ON check_api_keys(tenant_id, is_active);
CREATE TABLE check_resources (
  tenant_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL DEFAULT 'resource' CHECK (entry_kind IN ('resource', 'resource_type')),
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  owner_id TEXT,
  group_id TEXT,
  attributes_json TEXT CHECK (attributes_json IS NULL OR (json_valid(attributes_json))),
  relations_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(relations_json) AND json_type(relations_json) = 'object'),
  row_token TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, entry_kind, resource_type, resource_id)
);
CREATE TABLE access_reviews (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  description TEXT,
  scope TEXT NOT NULL,
  scope_value TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  total_items INTEGER NOT NULL DEFAULT 0,
  reviewed_items INTEGER NOT NULL DEFAULT 0,
  approved_items INTEGER NOT NULL DEFAULT 0,
  revoked_items INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  due_date TEXT,
  created_by TEXT,
  completed_by TEXT,
  inactive_days INTEGER CHECK (inactive_days IS NULL OR (inactive_days >= 1 AND inactive_days <= 3650))
);
CREATE INDEX idx_access_reviews_created
  ON access_reviews(tenant_id, created_at);
CREATE INDEX idx_access_reviews_due
  ON access_reviews(tenant_id, due_date);
CREATE INDEX idx_access_reviews_reviewer
  ON access_reviews(tenant_id, reviewer_id);
CREATE INDEX idx_access_reviews_status
  ON access_reviews(tenant_id, status);
CREATE INDEX idx_access_reviews_tenant
  ON access_reviews(tenant_id, id);
CREATE TABLE access_review_items (
  id TEXT PRIMARY KEY NOT NULL,
  review_id TEXT NOT NULL REFERENCES access_reviews(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  permission_type TEXT NOT NULL,
  permission_value TEXT NOT NULL,
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  justification TEXT,
  created_at TEXT NOT NULL,
  store_ref TEXT,
  entitlement_ref TEXT,
  apply_status TEXT CHECK (apply_status IS NULL OR apply_status IN ('applying', 'applied', 'incomplete', 'failed', 'skipped')),
  apply_claimed_at TEXT,
  apply_first_at TEXT,
  apply_attempts INTEGER NOT NULL DEFAULT 0,
  applied_at TEXT,
  apply_error TEXT
);
CREATE INDEX idx_access_review_items_decision
  ON access_review_items(review_id, decision);
CREATE UNIQUE INDEX idx_access_review_items_entitlement
  ON access_review_items(review_id, permission_type, entitlement_ref)
  WHERE entitlement_ref IS NOT NULL;
CREATE INDEX idx_access_review_items_review
  ON access_review_items(review_id);
CREATE INDEX idx_access_review_items_user
  ON access_review_items(tenant_id, user_id);
CREATE TABLE credential_configurations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  configuration_id TEXT NOT NULL,
  format TEXT NOT NULL,
  vct TEXT NOT NULL,
  display TEXT,
  claims TEXT,
  proof_types_supported TEXT,
  signing_alg TEXT DEFAULT 'ES256',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  updated_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  UNIQUE (tenant_id, configuration_id)
);
CREATE INDEX idx_credential_configurations_tenant
  ON credential_configurations(tenant_id, id);
CREATE TABLE status_lists (
  internal_id TEXT PRIMARY KEY NOT NULL,
  public_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'revocation',
  encoded_list TEXT NOT NULL,
  current_index INTEGER DEFAULT 0,
  capacity INTEGER DEFAULT 131072,
  used_count INTEGER DEFAULT 0,
  state TEXT DEFAULT 'active',
  sealed_at TEXT,
  created_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  updated_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  version INTEGER NOT NULL DEFAULT 0,
  format TEXT NOT NULL DEFAULT 'w3c_bitstring_v1',
  bits INTEGER NOT NULL DEFAULT 1,
  last_operation_id TEXT,
  UNIQUE (tenant_id, public_id)
);
CREATE INDEX idx_status_lists_tenant
  ON status_lists(tenant_id, internal_id);
CREATE INDEX idx_status_lists_tenant_public
  ON status_lists(tenant_id, public_id);
CREATE TABLE issued_credentials (
  internal_id TEXT PRIMARY KEY NOT NULL,
  public_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  credential_type TEXT NOT NULL,
  format TEXT NOT NULL,
  claims TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  status_list_id TEXT,
  status_list_internal_id TEXT REFERENCES status_lists(internal_id),
  status_list_index INTEGER,
  holder_binding TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT,
  UNIQUE (tenant_id, public_id)
);
CREATE INDEX idx_issued_credentials_status
  ON issued_credentials(tenant_id, status);
CREATE INDEX idx_issued_credentials_status_list
  ON issued_credentials(tenant_id, status_list_internal_id, status_list_index);
CREATE UNIQUE INDEX idx_issued_credentials_status_slot
  ON issued_credentials(status_list_internal_id, status_list_index)
  WHERE status_list_internal_id IS NOT NULL AND status_list_index IS NOT NULL;
CREATE INDEX idx_issued_credentials_type
  ON issued_credentials(tenant_id, credential_type);
CREATE INDEX idx_issued_credentials_user
  ON issued_credentials(tenant_id, user_id);
CREATE TABLE trusted_issuers (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  issuer_did TEXT NOT NULL,
  display_name TEXT,
  credential_types TEXT,
  trust_level TEXT DEFAULT 'standard',
  jwks_uri TEXT,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  updated_at TEXT DEFAULT '1970-01-01T00:00:00Z',
  UNIQUE (tenant_id, issuer_did)
);
CREATE INDEX idx_trusted_issuers_did
  ON trusted_issuers(issuer_did);
CREATE INDEX idx_trusted_issuers_tenant
  ON trusted_issuers(tenant_id, id);
CREATE TABLE vc_interaction_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  session_kind TEXT NOT NULL CHECK (session_kind IN ('credential_offer', 'vp_request')),
  user_id TEXT,
  client_id TEXT,
  credential_configuration_id TEXT,
  pre_authorized_code TEXT,
  tx_code TEXT,
  grants_json TEXT CHECK (grants_json IS NULL OR (json_valid(grants_json))),
  nonce TEXT,
  state TEXT,
  presentation_definition_json TEXT CHECK (presentation_definition_json IS NULL OR (json_valid(presentation_definition_json))),
  response_uri TEXT,
  response_mode TEXT DEFAULT 'direct_post',
  status TEXT NOT NULL DEFAULT 'pending',
  error_code TEXT,
  error_description TEXT,
  issued_credential_id TEXT,
  issued_credential_internal_id TEXT REFERENCES issued_credentials(internal_id),
  issued_at TEXT,
  verified_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00Z',
  updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00Z'
);
CREATE INDEX idx_vc_interaction_sessions_code
  ON vc_interaction_sessions(pre_authorized_code)
  WHERE pre_authorized_code IS NOT NULL;
CREATE INDEX idx_vc_interaction_sessions_nonce
  ON vc_interaction_sessions(nonce)
  WHERE nonce IS NOT NULL;
CREATE INDEX idx_vc_interaction_sessions_status
  ON vc_interaction_sessions(tenant_id, session_kind, status);
CREATE TABLE subject_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL CHECK (record_kind IN ('verified_attribute', 'attribute_verification', 'assurance_evidence')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT,
  subject_id TEXT,
  binding_id TEXT,
  attribute_name TEXT,
  attribute_value TEXT,
  source_type TEXT,
  verification_id TEXT,
  vp_request_id TEXT,
  issuer_did TEXT,
  issuer_ref TEXT,
  credential_type TEXT,
  format TEXT,
  verification_result TEXT,
  holder_binding_verified INTEGER NOT NULL DEFAULT 0 CHECK (holder_binding_verified IN (0, 1)),
  issuer_trusted INTEGER NOT NULL DEFAULT 0 CHECK (issuer_trusted IN (0, 1)),
  status_valid INTEGER NOT NULL DEFAULT 0 CHECK (status_valid IN (0, 1)),
  mapped_attribute_ids TEXT,
  credential_profile_id TEXT,
  credential_profile_version_id TEXT,
  mapping_version_id TEXT,
  mapping_snapshot_hash TEXT,
  policy_version TEXT,
  evidence_type TEXT,
  assurance_framework TEXT,
  assurance_level TEXT,
  evidence_fingerprint TEXT,
  evidence_hash TEXT,
  evidence_storage_ref TEXT,
  status_checked_at INTEGER,
  status_fresh_until INTEGER,
  revalidate_after INTEGER,
  invalidated_at INTEGER,
  invalidation_reason TEXT,
  verified_at TEXT,
  expires_at TEXT,
  revoked_at INTEGER,
  revoked_by TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_subject_verifications_user_attr
  ON subject_verifications(tenant_id, user_id, attribute_name)
  WHERE record_kind = 'verified_attribute';
CREATE INDEX idx_subject_verifications_user
  ON subject_verifications(tenant_id, record_kind, user_id)
  WHERE user_id IS NOT NULL;
CREATE INDEX idx_subject_verifications_subject
  ON subject_verifications(tenant_id, record_kind, subject_id, evidence_type)
  WHERE subject_id IS NOT NULL;
CREATE INDEX idx_subject_verifications_validity
  ON subject_verifications(tenant_id, verification_result, invalidated_at, revalidate_after)
  WHERE record_kind = 'attribute_verification';
CREATE TABLE application_launchers (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  id TEXT NOT NULL,
  entry_kind TEXT NOT NULL DEFAULT 'tenant_launcher' CHECK (entry_kind IN ('tenant_launcher', 'shared_state')),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  sort_order INTEGER CHECK (sort_order IS NULL OR sort_order BETWEEN 0 AND 1000000),
  copy_json TEXT CHECK (copy_json IS NULL OR (json_valid(copy_json))),
  copy_from_version INTEGER,
  shared_state_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(shared_state_json) AND json_type(shared_state_json) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX idx_application_launchers_updated
  ON application_launchers(tenant_id, updated_at, id);
CREATE TABLE tenant_domains (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain_kind TEXT NOT NULL CHECK (domain_kind IN ('email_mapping', 'vanity_domain')),
  domain_hash TEXT,
  active_domain_hash TEXT,
  hash_version INTEGER NOT NULL DEFAULT 1,
  hostname TEXT,
  active_hostname TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  primary_active_tenant_key TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending',
  verification_token TEXT,
  verification_expires_at INTEGER,
  provider_zone_id TEXT,
  provider_hostname_id TEXT,
  ssl_status TEXT,
  ownership_status TEXT,
  validation_method TEXT,
  validation_records_json TEXT CHECK (validation_records_json IS NULL OR (json_valid(validation_records_json))),
  last_sync_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_tenant_domains_active_hash
  ON tenant_domains(active_domain_hash)
  WHERE domain_kind = 'email_mapping' AND active_domain_hash IS NOT NULL;
CREATE UNIQUE INDEX idx_tenant_domains_active_hostname
  ON tenant_domains(active_hostname)
  WHERE domain_kind = 'vanity_domain' AND active_hostname IS NOT NULL;
CREATE UNIQUE INDEX idx_tenant_domains_primary_active
  ON tenant_domains(primary_active_tenant_key)
  WHERE domain_kind = 'vanity_domain' AND primary_active_tenant_key IS NOT NULL;
CREATE INDEX idx_tenant_domains_hash_lookup
  ON tenant_domains(domain_hash, is_active, verified, priority)
  WHERE domain_hash IS NOT NULL;
CREATE INDEX idx_tenant_domains_hostname_lookup
  ON tenant_domains(hostname, is_active)
  WHERE hostname IS NOT NULL;
CREATE INDEX idx_tenant_domains_tenant
  ON tenant_domains(tenant_id, domain_kind, id);
CREATE TABLE tenant_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  token TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  invited_email TEXT,
  invited_by TEXT NOT NULL,
  role_id TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  group_id TEXT
);
CREATE INDEX idx_ti_tenant
  ON tenant_invitations(tenant_id, created_at);
CREATE INDEX idx_ti_token
  ON tenant_invitations(token, expires_at);
CREATE TABLE tenant_invitation_redemptions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  invitation_id TEXT NOT NULL,
  holder TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'reserved', 'applied')),
  user_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_tenant_invitation_redemptions_expiry
  ON tenant_invitation_redemptions(tenant_id, invitation_id, status, expires_at);
CREATE UNIQUE INDEX idx_tenant_invitation_redemptions_holder
  ON tenant_invitation_redemptions(tenant_id, invitation_id, holder);
CREATE INDEX idx_tenant_invitation_redemptions_tenant
  ON tenant_invitation_redemptions(tenant_id, id);
CREATE TABLE plugin_account_metadata (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  account_id TEXT NOT NULL REFERENCES identity_accounts(id) ON DELETE CASCADE,
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 256),
  plugin_installation_id TEXT NOT NULL CHECK (length(plugin_installation_id) BETWEEN 1 AND 256),
  metadata_key TEXT NOT NULL CHECK (length(metadata_key) BETWEEN 1 AND 64),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)) CHECK (length(value_json) BETWEEN 1 AND 16384),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_operation_id TEXT,
  last_request_fingerprint TEXT,
  last_fingerprint_key_id TEXT,
  last_request_id TEXT,
  last_capability TEXT,
  residency_partition TEXT,
  mutations_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mutations_json) AND json_type(mutations_json) = 'array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, account_id, plugin_id, metadata_key)
);
CREATE INDEX idx_plugin_account_metadata_installation
  ON plugin_account_metadata(tenant_id, plugin_installation_id, account_id);
CREATE INDEX idx_plugin_account_metadata_last_op
  ON plugin_account_metadata(tenant_id, plugin_installation_id, last_operation_id)
  WHERE last_operation_id IS NOT NULL;
CREATE TABLE notification_delivery_intents (
  intent_id TEXT PRIMARY KEY NOT NULL CHECK (length(intent_id) BETWEEN 1 AND 256),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  plugin_installation_id TEXT NOT NULL CHECK (length(plugin_installation_id) BETWEEN 1 AND 256),
  provider_order_version INTEGER NOT NULL CHECK (provider_order_version >= 1),
  provider_installation_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(provider_installation_ids_json) AND json_type(provider_installation_ids_json) = 'array'),
  active_provider_index INTEGER NOT NULL DEFAULT 0 CHECK (active_provider_index BETWEEN 0 AND 7),
  provider_started_at INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  notification_kind TEXT NOT NULL CHECK (length(notification_kind) BETWEEN 1 AND 128),
  payload_version INTEGER NOT NULL DEFAULT 1 CHECK (payload_version = 1),
  payload_key_id TEXT,
  payload_envelope_json TEXT CHECK (payload_envelope_json IS NULL OR (json_valid(payload_envelope_json))),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 256),
  request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) = 64),
  fingerprint_key_id TEXT NOT NULL CHECK (length(fingerprint_key_id) BETWEEN 1 AND 128),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'canceled', 'expired', 'dead_letter')),
  expires_at INTEGER NOT NULL,
  delivered_at INTEGER,
  canceled_at INTEGER,
  dead_lettered_at INTEGER,
  delete_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  account_id TEXT,
  recipient_masked TEXT,
  recipient_encrypted TEXT,
  recipient_encryption_key_version INTEGER,
  provider_message_id TEXT,
  provider_accepted_at INTEGER,
  delivery_status TEXT NOT NULL DEFAULT 'requested' CHECK (delivery_status IN ('requested', 'provider_accepted', 'delivered', 'deferred', 'bounced', 'failed', 'rejected', 'complained', 'unknown')),
  delivery_status_updated_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code TEXT,
  UNIQUE (tenant_id, idempotency_key),
  CHECK (expires_at > created_at),
  CHECK (provider_started_at >= created_at),
  CHECK (delete_after >= expires_at),
  CHECK ((state = 'pending' AND payload_key_id IS NOT NULL AND length(payload_key_id) BETWEEN 1 AND 128 AND payload_envelope_json IS NOT NULL AND length(payload_envelope_json) BETWEEN 1 AND 196608 AND delivered_at IS NULL AND canceled_at IS NULL AND dead_lettered_at IS NULL) OR (state = 'delivered' AND payload_key_id IS NULL AND payload_envelope_json IS NULL AND delivered_at IS NOT NULL AND canceled_at IS NULL AND dead_lettered_at IS NULL) OR (state IN ('canceled', 'expired') AND payload_key_id IS NULL AND payload_envelope_json IS NULL AND canceled_at IS NOT NULL AND delivered_at IS NULL AND dead_lettered_at IS NULL) OR (state = 'dead_letter' AND payload_key_id IS NULL AND payload_envelope_json IS NULL AND dead_lettered_at IS NOT NULL AND delivered_at IS NULL AND canceled_at IS NULL))
);
CREATE INDEX idx_notification_delivery_history_account_created
  ON notification_delivery_intents(tenant_id, account_id, created_at, intent_id);
CREATE INDEX idx_notification_delivery_history_tenant_created
  ON notification_delivery_intents(tenant_id, created_at, intent_id);
CREATE INDEX idx_notification_delivery_intents_pending
  ON notification_delivery_intents(tenant_id, state, expires_at, intent_id);
CREATE INDEX idx_notification_delivery_intents_retention
  ON notification_delivery_intents(delete_after, state, intent_id);
CREATE TABLE support_operation_cohorts (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  resource TEXT NOT NULL,
  intended_action TEXT NOT NULL,
  selector_json TEXT NOT NULL CHECK (json_valid(selector_json)),
  selector_hash TEXT NOT NULL,
  matched_count INTEGER NOT NULL,
  actionable_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  blocked_summary_json TEXT CHECK (blocked_summary_json IS NULL OR (json_valid(blocked_summary_json))),
  targets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets_json) AND json_type(targets_json) = 'array'),
  snapshot_status TEXT NOT NULL DEFAULT 'completed' CHECK (snapshot_status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  snapshot_job_id TEXT,
  snapshot_error TEXT,
  risk_json TEXT NOT NULL CHECK (json_valid(risk_json)),
  created_by TEXT NOT NULL,
  support_case_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_soc_selector_hash
  ON support_operation_cohorts(tenant_id, resource, selector_hash);
CREATE INDEX idx_soc_snapshot_status
  ON support_operation_cohorts(tenant_id, snapshot_status, created_at);
CREATE INDEX idx_soc_tenant_created
  ON support_operation_cohorts(tenant_id, created_at);
CREATE INDEX idx_soc_tenant_expires
  ON support_operation_cohorts(tenant_id, expires_at);
CREATE TABLE support_operation_actions (
  id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'action' CHECK (record_kind IN ('action', 'account_receipt')),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  cohort_id TEXT REFERENCES support_operation_cohorts(id) ON DELETE CASCADE,
  resource TEXT,
  action TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  reason TEXT,
  support_case_id TEXT,
  approval_request_id TEXT,
  job_id TEXT,
  result_summary_json TEXT CHECK (result_summary_json IS NULL OR (json_valid(result_summary_json))),
  account_receipts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(account_receipts_json) AND json_type(account_receipts_json) = 'object'),
  requested_by TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  action_id TEXT,
  account_id TEXT,
  user_id TEXT,
  operation_id TEXT,
  source_version_ms INTEGER,
  actor_id TEXT,
  request_hash TEXT,
  attempt_token TEXT,
  succeeded INTEGER CHECK (succeeded IS NULL OR succeeded IN (0, 1)),
  applied INTEGER CHECK (applied IS NULL OR applied IN (0, 1)),
  acknowledged_at_ms INTEGER,
  delete_after_ms INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_soa_receipt_unique
  ON support_operation_actions(tenant_id, action_id, account_id, operation_id, source_version_ms)
  WHERE record_kind = 'account_receipt';
CREATE INDEX idx_soa_receipt_cleanup
  ON support_operation_actions(delete_after_ms, id)
  WHERE record_kind = 'account_receipt' AND acknowledged_at_ms IS NOT NULL;
CREATE INDEX idx_soa_receipt_unack
  ON support_operation_actions(tenant_id, created_at, id)
  WHERE record_kind = 'account_receipt' AND acknowledged_at_ms IS NULL;
CREATE INDEX idx_soa_approval_request
  ON support_operation_actions(tenant_id, approval_request_id);
CREATE INDEX idx_soa_cohort
  ON support_operation_actions(tenant_id, cohort_id);
CREATE INDEX idx_soa_tenant_created
  ON support_operation_actions(tenant_id, record_kind, created_at);
CREATE INDEX idx_soa_tenant_status
  ON support_operation_actions(tenant_id, record_kind, status, updated_at);
CREATE TABLE security_findings (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  finding_kind TEXT NOT NULL CHECK (finding_kind IN ('alert', 'threat', 'suspicious_activity')),
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  title TEXT,
  description TEXT,
  source TEXT,
  source_ip TEXT,
  user_agent TEXT,
  user_id TEXT,
  client_id TEXT,
  affected_resources TEXT CHECK (affected_resources IS NULL OR (json_valid(affected_resources))),
  indicators TEXT CHECK (indicators IS NULL OR (json_valid(indicators))),
  metadata TEXT CHECK (metadata IS NULL OR (json_valid(metadata))),
  detected_at INTEGER,
  mitigated_at INTEGER,
  acknowledged_at INTEGER,
  acknowledged_by TEXT,
  resolved_at INTEGER,
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_security_findings_tenant_kind
  ON security_findings(tenant_id, finding_kind, status, created_at);
CREATE INDEX idx_security_findings_severity
  ON security_findings(tenant_id, severity, created_at);
CREATE INDEX idx_security_findings_type
  ON security_findings(tenant_id, type, created_at);
CREATE INDEX idx_security_findings_user
  ON security_findings(tenant_id, user_id, created_at)
  WHERE user_id IS NOT NULL;
CREATE TABLE webhook_configs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT,
  scope TEXT NOT NULL DEFAULT 'tenant',
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  events TEXT NOT NULL,
  secret_encrypted TEXT,
  headers TEXT,
  retry_policy TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  last_failure_at TEXT,
  payload_fields TEXT NOT NULL DEFAULT '[]',
  registration_states TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_webhook_configs_active
  ON webhook_configs(tenant_id, active);
CREATE INDEX idx_webhook_configs_client
  ON webhook_configs(tenant_id, client_id);
CREATE INDEX idx_webhook_configs_scope
  ON webhook_configs(tenant_id, scope);
CREATE INDEX idx_webhook_configs_tenant
  ON webhook_configs(tenant_id, id);
CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhook_configs(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  event_type TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'retrying')),
  status_code INTEGER,
  request_headers TEXT,
  request_body TEXT,
  response_body TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  next_retry_at INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  duration_ms INTEGER,
  detail_object_catalog_id TEXT
);
CREATE INDEX idx_webhook_deliveries_detail_object_catalog
  ON webhook_deliveries(detail_object_catalog_id);
CREATE INDEX idx_webhook_deliveries_status_created
  ON webhook_deliveries(status, created_at);
CREATE INDEX idx_webhook_deliveries_tenant_created
  ON webhook_deliveries(tenant_id, created_at);
CREATE INDEX idx_webhook_deliveries_webhook_created
  ON webhook_deliveries(webhook_id, created_at);

-- 5. Seed canonical built-in rows
INSERT INTO tenants (id, tenant_code, tenant_key, name, description, is_default, default_tenant_guard, lifecycle_state, isolation_policy, settings_json, lookup_retention_policy_json, sign_in_confirmation_policies_json, created_at, updated_at) VALUES ('default', 'default', 't_c23cf24c627502bdc01a679e42257da779c6', 'Default', NULL, 1, 'default', 'active', 'tenant_exclusive', '{}', '{"retention_days":180,"policy_generation":1,"updated_by":"migration:051","created_at":1797030464,"updated_at":1797030464}', '[]', 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO core_coordination_state (scope_id, namespace, state_key, status, epoch_or_version, fencing_token, value_json, created_at, updated_at) VALUES ('__shard__', 'guest_mutation_epoch', 'singleton', 'active', 0, 0, '{}', 0, 0) ON CONFLICT (scope_id, namespace, state_key) DO NOTHING;
INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type, subject_id, operation_id, dedupe_key, sequence_number, status, attempt_count, max_attempts, next_attempt_at, payload_json, created_at, updated_at) VALUES ('lookup-retention-policy:init:fff7abc638ccc1726de5b28867fcfd87', 'default', 'lookup_retention_projection', 'lookup.retention_policy', 'lookup.retention_policy.updated', 1, 'tenant', 'default', 'lookup-retention-policy:init:fff7abc638ccc1726de5b28867fcfd87', 'lookup_retention:1', 1, 'pending', 0, 10, 1797030464, '{"policy_generation":1,"retention_days":180}', 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO oidc_scopes (id, tenant_id, name, display_name, description, scope_type, enabled, localizations_json, created_at, updated_at) VALUES ('scope-openid-default', 'default', 'openid', 'OpenID', 'Sign in with an OpenID Connect identity.', 'system', 1, NULL, 0, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO oidc_scopes (id, tenant_id, name, display_name, description, scope_type, enabled, localizations_json, created_at, updated_at) VALUES ('scope-profile-default', 'default', 'profile', 'Profile', 'Access basic profile claims such as name and preferred username.', 'system', 1, NULL, 0, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO oidc_scopes (id, tenant_id, name, display_name, description, scope_type, enabled, localizations_json, created_at, updated_at) VALUES ('scope-email-default', 'default', 'email', 'Email', 'Access email address and email verification status.', 'system', 1, NULL, 0, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO oidc_scopes (id, tenant_id, name, display_name, description, scope_type, enabled, localizations_json, created_at, updated_at) VALUES ('scope-vc-attribute-default', 'default', 'vc.attribute', 'Verified attributes', 'Present and read verified attributes through the VC attribute-elevation service.', 'system', 1, NULL, 0, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO screens (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json, localizations_json, settings_json, is_active, is_system, created_at, updated_at, version) VALUES ('screen-registration-default', 'default', 'registration', 'Registration', 'Default registration screen.', 'registration', '[{"field":"heading.registration","label":"Create your account","required":false,"block_type":"heading","order":0},{"field":"auth.passkey","label":"Create Account with Passkey","required":false,"block_type":"auth_widget","auth_method":"passkey","order":10}]', '{"en":{"fields":{"heading.registration-0":{"label":"Create your account"}}},"ja":{"fields":{"heading.registration-0":{"label":"アカウントを作成"}}},"es":{"fields":{"heading.registration-0":{"label":"Crea tu cuenta"}}},"pt":{"fields":{"heading.registration-0":{"label":"Crie sua conta"}}},"fr":{"fields":{"heading.registration-0":{"label":"Créez votre compte"}}},"de":{"fields":{"heading.registration-0":{"label":"Konto erstellen"}}},"ko":{"fields":{"heading.registration-0":{"label":"계정 만들기"}}},"ru":{"fields":{"heading.registration-0":{"label":"Создайте учетную запись"}}},"id":{"fields":{"heading.registration-0":{"label":"Buat akun Anda"}}},"zh-CN":{"fields":{"heading.registration-0":{"label":"创建你的账户"}}},"zh-TW":{"fields":{"heading.registration-0":{"label":"建立你的帳戶"}}}}', '{"canvas_layout":"narrow"}', 1, 1, 0, 0, 1) ON CONFLICT (id) DO NOTHING;
INSERT INTO screens (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json, localizations_json, settings_json, is_active, is_system, created_at, updated_at, version) VALUES ('screen-profile-completion-default', 'default', 'profile_completion', 'Profile completion', 'Default profile completion screen.', 'profile_completion', '[{"field":"name","label":"Name","required":true},{"field":"preferred_username","label":"Preferred username","required":false}]', NULL, '{"canvas_layout":"narrow"}', 1, 1, 0, 0, 1) ON CONFLICT (id) DO NOTHING;
INSERT INTO screens (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json, localizations_json, settings_json, is_active, is_system, created_at, updated_at, version) VALUES ('screen-login-default', 'default', 'login', 'Login', 'Default login screen.', 'login', '[{"field":"heading.login","label":"Sign in","required":false,"block_type":"heading","order":0},{"field":"auth.passkey","label":"Sign in with Passkey","required":false,"block_type":"auth_widget","auth_method":"passkey","order":10},{"field":"divider.or","label":"or","required":false,"block_type":"divider","text":"or","display_condition":{"mode":"feature_enabled","feature":"mail_otp"},"order":20},{"field":"auth.mail_otp","label":"Send code by email","required":false,"block_type":"auth_widget","auth_method":"mail_otp","order":30},{"field":"auth.totp","label":"Sign in with authenticator app","required":false,"block_type":"auth_widget","auth_method":"totp","order":35},{"field":"divider.other_accounts","label":"Continue with another account","required":false,"block_type":"divider","text":"Continue with another account","display_condition":{"mode":"feature_enabled","feature":"external_idp"},"order":40},{"field":"auth.external_idp","label":"Ext. IdP","required":false,"block_type":"auth_widget","auth_method":"external_idp","external_idp_show_action_text":false,"order":50},{"field":"divider.directory_password","label":"or","required":false,"block_type":"divider","text":"or","display_condition":{"mode":"feature_enabled","feature":"directory_password"},"order":55},{"field":"auth.directory_password","label":"Sign in with directory password","required":false,"block_type":"auth_widget","auth_method":"directory_password","order":60}]', '{"en":{"fields":{"heading.login-0":{"label":"Sign in"}}},"ja":{"fields":{"heading.login-0":{"label":"ログイン"}}},"es":{"fields":{"heading.login-0":{"label":"Iniciar sesión"}}},"pt":{"fields":{"heading.login-0":{"label":"Entrar"}}},"fr":{"fields":{"heading.login-0":{"label":"Se connecter"}}},"de":{"fields":{"heading.login-0":{"label":"Anmelden"}}},"ko":{"fields":{"heading.login-0":{"label":"로그인"}}},"ru":{"fields":{"heading.login-0":{"label":"Войти"}}},"id":{"fields":{"heading.login-0":{"label":"Masuk"}}},"zh-CN":{"fields":{"heading.login-0":{"label":"登录"}}},"zh-TW":{"fields":{"heading.login-0":{"label":"登入"}}}}', '{"canvas_layout":"narrow"}', 1, 1, 0, 0, 1) ON CONFLICT (id) DO NOTHING;
INSERT INTO screens (id, tenant_id, screen_key, display_name, description, screen_kind, fields_json, localizations_json, settings_json, is_active, is_system, created_at, updated_at, version) VALUES ('screen-code-input-default', 'default', 'code_input', 'Code input', 'Default code input screen.', 'code_input', '[{"field":"heading.code_input","label":"Enter verification code","required":false,"block_type":"heading","order":0},{"field":"auth.code_input","label":"Authentication code","required":true,"block_type":"code_input_widget","auth_method":"mail_otp","code_input_mode":"auto","text":"Enter the code from your email or authenticator app.","order":10}]', '{"en":{"fields":{"heading.code_input-0":{"label":"Enter verification code"}}},"ja":{"fields":{"heading.code_input-0":{"label":"認証コードを入力"}}},"es":{"fields":{"heading.code_input-0":{"label":"Introduce el código de verificación"}}},"pt":{"fields":{"heading.code_input-0":{"label":"Insira o código de verificação"}}},"fr":{"fields":{"heading.code_input-0":{"label":"Saisissez le code de vérification"}}},"de":{"fields":{"heading.code_input-0":{"label":"Bestätigungscode eingeben"}}},"ko":{"fields":{"heading.code_input-0":{"label":"인증 코드를 입력하세요"}}},"ru":{"fields":{"heading.code_input-0":{"label":"Введите код подтверждения"}}},"id":{"fields":{"heading.code_input-0":{"label":"Masukkan kode verifikasi"}}},"zh-CN":{"fields":{"heading.code_input-0":{"label":"输入验证码"}}},"zh-TW":{"fields":{"heading.code_input-0":{"label":"輸入驗證碼"}}}}', '{"canvas_layout":"narrow"}', 1, 1, 0, 0, 1) ON CONFLICT (id) DO NOTHING;
INSERT INTO flows (id, tenant_id, client_id, profile_id, name, description, graph_definition, compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by, updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json, published_version_id, deleted_at, template_id) VALUES ('flow-default-login-no-consent', 'default', NULL, 'human-basic', 'Authentication-only Login', NULL, '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":522,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete","type":"complete","title":"Complete","position":{"x":108,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete","type":"complete","title":"Complete","position":{"x":594,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->saml-attribute-release-complete","source":"session-check","source_handle":"continue","target":"saml-attribute-release-complete"},{"id":"session-check:continue->oidc-authorization-complete","source":"session-check","source_handle":"continue","target":"oidc-authorization-complete"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->saml-attribute-release-complete","source":"authentication","source_handle":"mail_otp","target":"saml-attribute-release-complete"},{"id":"authentication:mail_otp->oidc-authorization-complete","source":"authentication","source_handle":"mail_otp","target":"oidc-authorization-complete"},{"id":"authentication:totp->saml-attribute-release-complete","source":"authentication","source_handle":"totp","target":"saml-attribute-release-complete"},{"id":"authentication:totp->oidc-authorization-complete","source":"authentication","source_handle":"totp","target":"oidc-authorization-complete"},{"id":"authentication:passkey->saml-attribute-release-complete","source":"authentication","source_handle":"passkey","target":"saml-attribute-release-complete"},{"id":"authentication:passkey->oidc-authorization-complete","source":"authentication","source_handle":"passkey","target":"oidc-authorization-complete"},{"id":"authentication:facebook->saml-attribute-release-complete","source":"authentication","source_handle":"facebook","target":"saml-attribute-release-complete"},{"id":"authentication:facebook->oidc-authorization-complete","source":"authentication","source_handle":"facebook","target":"oidc-authorization-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"login","flow_id":"flow-default-login-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete:step","source_node_id":"saml-attribute-release-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete:step","source_node_id":"oidc-authorization-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', '1.0.0', 1, 0, 'system', 1797030464, 'system', 1797030464, 'default-login-no-consent', 'Authentication-only Login', 'login', 'published', '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":522,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete","type":"complete","title":"Complete","position":{"x":108,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete","type":"complete","title":"Complete","position":{"x":594,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->saml-attribute-release-complete","source":"session-check","source_handle":"continue","target":"saml-attribute-release-complete"},{"id":"session-check:continue->oidc-authorization-complete","source":"session-check","source_handle":"continue","target":"oidc-authorization-complete"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->saml-attribute-release-complete","source":"authentication","source_handle":"mail_otp","target":"saml-attribute-release-complete"},{"id":"authentication:mail_otp->oidc-authorization-complete","source":"authentication","source_handle":"mail_otp","target":"oidc-authorization-complete"},{"id":"authentication:totp->saml-attribute-release-complete","source":"authentication","source_handle":"totp","target":"saml-attribute-release-complete"},{"id":"authentication:totp->oidc-authorization-complete","source":"authentication","source_handle":"totp","target":"oidc-authorization-complete"},{"id":"authentication:passkey->saml-attribute-release-complete","source":"authentication","source_handle":"passkey","target":"saml-attribute-release-complete"},{"id":"authentication:passkey->oidc-authorization-complete","source":"authentication","source_handle":"passkey","target":"oidc-authorization-complete"},{"id":"authentication:facebook->saml-attribute-release-complete","source":"authentication","source_handle":"facebook","target":"saml-attribute-release-complete"},{"id":"authentication:facebook->oidc-authorization-complete","source":"authentication","source_handle":"facebook","target":"oidc-authorization-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"login","flow_id":"flow-default-login-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete:step","source_node_id":"saml-attribute-release-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete:step","source_node_id":"oidc-authorization-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', 'flow-version-default-login-no-consent-v1', NULL, 'default-login-no-consent') ON CONFLICT (id) DO NOTHING;
INSERT INTO flows (id, tenant_id, client_id, profile_id, name, description, graph_definition, compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by, updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json, published_version_id, deleted_at, template_id) VALUES ('flow-default-registration-no-consent', 'default', NULL, 'human-basic', 'Registration (No consent)', NULL, '{"nodes":[{"id":"request","type":"entry","title":"Registration Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"registration-method","type":"registration","title":"Registration Method","position":{"x":360,"y":144},"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create","type":"account_action","title":"Account Creation","position":{"x":360,"y":288},"config":{"ui_kind":"account"}},{"id":"output","type":"complete","title":"Complete","position":{"x":360,"y":432},"config":{"ui_kind":"end"}}],"edges":[{"id":"request:next->registration-method","source":"request","source_handle":"next","target":"registration-method"},{"id":"registration-method:mail_otp->account-create","source":"registration-method","source_handle":"mail_otp","target":"account-create"},{"id":"registration-method:totp->account-create","source":"registration-method","source_handle":"totp","target":"account-create"},{"id":"registration-method:passkey->account-create","source":"registration-method","source_handle":"passkey","target":"account-create"},{"id":"registration-method:facebook->account-create","source":"registration-method","source_handle":"facebook","target":"account-create"},{"id":"account-create:completed->output","source":"account-create","source_handle":"completed","target":"output"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"registration","flow_id":"flow-default-registration-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"registration-method:step","source_node_id":"registration-method","component":"registration_method_selector","render":true,"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create:step","source_node_id":"account-create","component":"account_action","render":false,"config":{"ui_kind":"account"}},{"id":"output:step","source_node_id":"output","component":"completion","render":true,"config":{"ui_kind":"end"}}]}}', '1.0.0', 1, 0, 'system', 1797030464, 'system', 1797030464, 'default-registration-no-consent', 'Registration (No consent)', 'registration', 'published', '{"nodes":[{"id":"request","type":"entry","title":"Registration Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"registration-method","type":"registration","title":"Registration Method","position":{"x":360,"y":144},"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create","type":"account_action","title":"Account Creation","position":{"x":360,"y":288},"config":{"ui_kind":"account"}},{"id":"output","type":"complete","title":"Complete","position":{"x":360,"y":432},"config":{"ui_kind":"end"}}],"edges":[{"id":"request:next->registration-method","source":"request","source_handle":"next","target":"registration-method"},{"id":"registration-method:mail_otp->account-create","source":"registration-method","source_handle":"mail_otp","target":"account-create"},{"id":"registration-method:totp->account-create","source":"registration-method","source_handle":"totp","target":"account-create"},{"id":"registration-method:passkey->account-create","source":"registration-method","source_handle":"passkey","target":"account-create"},{"id":"registration-method:facebook->account-create","source":"registration-method","source_handle":"facebook","target":"account-create"},{"id":"account-create:completed->output","source":"account-create","source_handle":"completed","target":"output"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"registration","flow_id":"flow-default-registration-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"registration-method:step","source_node_id":"registration-method","component":"registration_method_selector","render":true,"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create:step","source_node_id":"account-create","component":"account_action","render":false,"config":{"ui_kind":"account"}},{"id":"output:step","source_node_id":"output","component":"completion","render":true,"config":{"ui_kind":"end"}}]}}', 'flow-version-default-registration-no-consent-v1', NULL, 'default-registration-no-consent') ON CONFLICT (id) DO NOTHING;
INSERT INTO flows (id, tenant_id, client_id, profile_id, name, description, graph_definition, compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by, updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json, published_version_id, deleted_at, template_id) VALUES ('flow-saml-sp-oidc-rp', 'default', NULL, 'human-basic', 'SAML SP/OIDC RP Flow', 'No-consent login Flow that branches to SAML or OIDC completion after authentication.', '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"entry"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":520,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition","type":"condition","title":"Protocol Branch","position":{"x":360,"y":432},"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete","type":"complete","title":"SAML End","position":{"x":120,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete","type":"complete","title":"OIDC End","position":{"x":600,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->protocol-condition","source":"session-check","source_handle":"continue","target":"protocol-condition"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->protocol-condition","source":"authentication","source_handle":"mail_otp","target":"protocol-condition"},{"id":"authentication:totp->protocol-condition","source":"authentication","source_handle":"totp","target":"protocol-condition"},{"id":"authentication:passkey->protocol-condition","source":"authentication","source_handle":"passkey","target":"protocol-condition"},{"id":"authentication:facebook->protocol-condition","source":"authentication","source_handle":"facebook","target":"protocol-condition"},{"id":"protocol-condition:saml->saml-complete","source":"protocol-condition","source_handle":"saml","target":"saml-complete"},{"id":"protocol-condition:oidc->oidc-complete","source":"protocol-condition","source_handle":"oidc","target":"oidc-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"login","flow_id":"flow-saml-sp-oidc-rp","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"entry"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition:step","source_node_id":"protocol-condition","component":"condition","render":false,"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete:step","source_node_id":"saml-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete:step","source_node_id":"oidc-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', '1.0.0', 1, 0, 'system', 1797030464, 'system', 1797030464, 'saml-sp-oidc-rp', 'SAML SP/OIDC RP Flow', 'login', 'published', '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"entry"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":520,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition","type":"condition","title":"Protocol Branch","position":{"x":360,"y":432},"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete","type":"complete","title":"SAML End","position":{"x":120,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete","type":"complete","title":"OIDC End","position":{"x":600,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->protocol-condition","source":"session-check","source_handle":"continue","target":"protocol-condition"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->protocol-condition","source":"authentication","source_handle":"mail_otp","target":"protocol-condition"},{"id":"authentication:totp->protocol-condition","source":"authentication","source_handle":"totp","target":"protocol-condition"},{"id":"authentication:passkey->protocol-condition","source":"authentication","source_handle":"passkey","target":"protocol-condition"},{"id":"authentication:facebook->protocol-condition","source":"authentication","source_handle":"facebook","target":"protocol-condition"},{"id":"protocol-condition:saml->saml-complete","source":"protocol-condition","source_handle":"saml","target":"saml-complete"},{"id":"protocol-condition:oidc->oidc-complete","source":"protocol-condition","source_handle":"oidc","target":"oidc-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"flow_kind":"login","flow_id":"flow-saml-sp-oidc-rp","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"entry"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition:step","source_node_id":"protocol-condition","component":"condition","render":false,"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete:step","source_node_id":"saml-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete:step","source_node_id":"oidc-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', 'flow-version-saml-sp-oidc-rp-v1', NULL, 'saml-sp-oidc-rp') ON CONFLICT (id) DO NOTHING;
INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json, editor_snapshot_json, validation_result_json, published_by, published_at, created_at) VALUES ('flow-version-default-login-no-consent-v1', 'default', 'flow-default-login-no-consent', 1, 'authrim.login_ui.contract.v1', '{"flow_kind":"login","flow_id":"flow-default-login-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete:step","source_node_id":"saml-attribute-release-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete:step","source_node_id":"oidc-authorization-complete","component":"completion","render":true,"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":522,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"saml-attribute-release-complete","type":"complete","title":"Complete","position":{"x":108,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-authorization-complete","type":"complete","title":"Complete","position":{"x":594,"y":612},"config":{"ui_kind":"end","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->saml-attribute-release-complete","source":"session-check","source_handle":"continue","target":"saml-attribute-release-complete"},{"id":"session-check:continue->oidc-authorization-complete","source":"session-check","source_handle":"continue","target":"oidc-authorization-complete"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->saml-attribute-release-complete","source":"authentication","source_handle":"mail_otp","target":"saml-attribute-release-complete"},{"id":"authentication:mail_otp->oidc-authorization-complete","source":"authentication","source_handle":"mail_otp","target":"oidc-authorization-complete"},{"id":"authentication:totp->saml-attribute-release-complete","source":"authentication","source_handle":"totp","target":"saml-attribute-release-complete"},{"id":"authentication:totp->oidc-authorization-complete","source":"authentication","source_handle":"totp","target":"oidc-authorization-complete"},{"id":"authentication:passkey->saml-attribute-release-complete","source":"authentication","source_handle":"passkey","target":"saml-attribute-release-complete"},{"id":"authentication:passkey->oidc-authorization-complete","source":"authentication","source_handle":"passkey","target":"oidc-authorization-complete"},{"id":"authentication:facebook->saml-attribute-release-complete","source":"authentication","source_handle":"facebook","target":"saml-attribute-release-complete"},{"id":"authentication:facebook->oidc-authorization-complete","source":"authentication","source_handle":"facebook","target":"oidc-authorization-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"valid":true,"errors":[],"warnings":[],"issues":[]}', 'system', 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json, editor_snapshot_json, validation_result_json, published_by, published_at, created_at) VALUES ('flow-version-default-registration-no-consent-v1', 'default', 'flow-default-registration-no-consent', 1, 'authrim.login_ui.contract.v1', '{"flow_kind":"registration","flow_id":"flow-default-registration-no-consent","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"start"}},{"id":"registration-method:step","source_node_id":"registration-method","component":"registration_method_selector","render":true,"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create:step","source_node_id":"account-create","component":"account_action","render":false,"config":{"ui_kind":"account"}},{"id":"output:step","source_node_id":"output","component":"completion","render":true,"config":{"ui_kind":"end"}}]}}', '{"nodes":[{"id":"request","type":"entry","title":"Registration Request","position":{"x":360,"y":0},"config":{"ui_kind":"start"}},{"id":"registration-method","type":"registration","title":"Registration Method","position":{"x":360,"y":144},"config":{"ui_kind":"registration","authentication_profile_ref":"default","screen_ref":"registration","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"account-create","type":"account_action","title":"Account Creation","position":{"x":360,"y":288},"config":{"ui_kind":"account"}},{"id":"output","type":"complete","title":"Complete","position":{"x":360,"y":432},"config":{"ui_kind":"end"}}],"edges":[{"id":"request:next->registration-method","source":"request","source_handle":"next","target":"registration-method"},{"id":"registration-method:mail_otp->account-create","source":"registration-method","source_handle":"mail_otp","target":"account-create"},{"id":"registration-method:totp->account-create","source":"registration-method","source_handle":"totp","target":"account-create"},{"id":"registration-method:passkey->account-create","source":"registration-method","source_handle":"passkey","target":"account-create"},{"id":"registration-method:facebook->account-create","source":"registration-method","source_handle":"facebook","target":"account-create"},{"id":"account-create:completed->output","source":"account-create","source_handle":"completed","target":"output"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"valid":true,"errors":[],"warnings":[],"issues":[]}', 'system', 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json, editor_snapshot_json, validation_result_json, published_by, published_at, created_at) VALUES ('flow-version-saml-sp-oidc-rp-v1', 'default', 'flow-saml-sp-oidc-rp', 1, 'authrim.login_ui.contract.v1', '{"flow_kind":"login","flow_id":"flow-saml-sp-oidc-rp","ui":{"steps":[{"id":"request:step","source_node_id":"request","component":"interaction_context","render":false,"config":{"ui_kind":"entry"}},{"id":"session-check:step","source_node_id":"session-check","component":"session_check","render":false,"config":{"ui_kind":"session"}},{"id":"authentication:step","source_node_id":"authentication","component":"authentication_method_selector","render":true,"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition:step","source_node_id":"protocol-condition","component":"condition","render":false,"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete:step","source_node_id":"saml-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete:step","source_node_id":"oidc-complete","component":"completion","render":true,"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}]}}', '{"nodes":[{"id":"request","type":"entry","title":"Login Request","position":{"x":360,"y":0},"config":{"ui_kind":"entry"}},{"id":"session-check","type":"session_check","title":"Session Check","position":{"x":360,"y":144},"config":{"ui_kind":"session"}},{"id":"authentication","type":"authentication","title":"Authentication Method","position":{"x":520,"y":288},"config":{"ui_kind":"authentication","authentication_profile_ref":"default","screen_ref":"login","outputs":[{"id":"mail_otp","label":"Email OTP"},{"id":"totp","label":"Authenticator app"},{"id":"passkey","label":"Passkey"},{"id":"facebook","label":"Facebook"}]}},{"id":"protocol-condition","type":"condition","title":"Protocol Branch","position":{"x":360,"y":432},"config":{"ui_kind":"condition","conditions":{"rows":[{"id":"saml","label":"SAML","condition":{"type":"protocol","value":"saml"},"output_handle":"saml"},{"id":"oidc","label":"OIDC","condition":{"type":"protocol","value":"oidc"},"output_handle":"oidc"}],"otherwise":{"terminal_error":{"error":"unsupported_protocol","message":"This Flow accepts only SAML and OIDC login requests."}}}}},{"id":"saml-complete","type":"complete","title":"SAML End","position":{"x":120,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"saml-attribute-release-completion","label":"SAML Attribute Release Completion","protocol":"saml","purpose":"attribute_release","role":"output"}}},{"id":"oidc-complete","type":"complete","title":"OIDC End","position":{"x":600,"y":600},"config":{"ui_kind":"complete","completion_block":{"id":"oidc-authorization-completion","label":"OIDC Authorization Completion","protocol":"oidc","purpose":"authorization","role":"output"}}}],"edges":[{"id":"request:next->session-check","source":"request","source_handle":"next","target":"session-check"},{"id":"session-check:continue->protocol-condition","source":"session-check","source_handle":"continue","target":"protocol-condition"},{"id":"session-check:authenticate->authentication","source":"session-check","source_handle":"authenticate","target":"authentication"},{"id":"authentication:mail_otp->protocol-condition","source":"authentication","source_handle":"mail_otp","target":"protocol-condition"},{"id":"authentication:totp->protocol-condition","source":"authentication","source_handle":"totp","target":"protocol-condition"},{"id":"authentication:passkey->protocol-condition","source":"authentication","source_handle":"passkey","target":"protocol-condition"},{"id":"authentication:facebook->protocol-condition","source":"authentication","source_handle":"facebook","target":"protocol-condition"},{"id":"protocol-condition:saml->saml-complete","source":"protocol-condition","source_handle":"saml","target":"saml-complete"},{"id":"protocol-condition:oidc->oidc-complete","source":"protocol-condition","source_handle":"oidc","target":"oidc-complete"}],"viewport":{"x":36,"y":36,"zoom":1}}', '{"valid":true,"errors":[],"warnings":[],"issues":[]}', 'system', 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO flow_assignments (id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at, updated_at) VALUES ('flow-assignment-default-login', 'default', 'tenant', NULL, 'login', 'flow-default-login-no-consent', 1, 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO flow_assignments (id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at, updated_at) VALUES ('flow-assignment-default-registration', 'default', 'tenant', NULL, 'registration', 'flow-default-registration-no-consent', 1, 1797030464, 1797030464) ON CONFLICT (id) DO NOTHING;
INSERT INTO consent_statements (id, tenant_id, slug, category, legal_basis, processing_purpose, display_order, is_active, created_at, updated_at, record_retention_days, withdrawal_allowed, withdrawal_impact, reconsent_on_version_change, reconsent_interval_days, definition_generation, closed_generation, retired_at, required_consent_version) VALUES ('cst_default_terms:default', 'default', 'terms-of-service', 'terms_of_service', 'consent', NULL, 0, 1, 1797030464000, 1797030464000, NULL, 1, NULL, 1, NULL, 1, 0, NULL, '20261118') ON CONFLICT (id) DO NOTHING;
INSERT INTO consent_statements (id, tenant_id, slug, category, legal_basis, processing_purpose, display_order, is_active, created_at, updated_at, record_retention_days, withdrawal_allowed, withdrawal_impact, reconsent_on_version_change, reconsent_interval_days, definition_generation, closed_generation, retired_at, required_consent_version) VALUES ('cst_default_privacy:default', 'default', 'privacy-policy', 'privacy_policy', 'consent', NULL, 0, 1, 1797030464000, 1797030464000, NULL, 1, NULL, 1, NULL, 1, 0, NULL, '20261118') ON CONFLICT (id) DO NOTHING;
INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, content_type, effective_at, content_hash, is_current, current_statement_guard, status, localizations_json, created_at, updated_at, effective_until) VALUES ('csv_default_terms:default', 'default', 'cst_default_terms:default', '20261118', 'url', 1797030464000, '93b2806611c768398c2970d31ad962c2abfe4659dcfe24be428e0a2edd705741', 1, 'cst_default_terms:default', 'active', '{"ar":{"id":"csl_default_terms_ar:default","title":"شروط الخدمة","description":"لقد قرأت شروط الخدمة وأوافق عليها.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"de":{"id":"csl_default_terms_de:default","title":"Nutzungsbedingungen","description":"Ich habe die Nutzungsbedingungen gelesen und stimme ihnen zu.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"en":{"id":"csl_default_terms_en:default","title":"Terms of Service","description":"I have read and agree to the Terms of Service.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"ja":{"id":"csl_default_terms_ja:default","title":"利用規約","description":"利用規約を読み、その内容に同意します。","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000}}', 1797030464000, 1797030464000, NULL) ON CONFLICT (id) DO NOTHING;
INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, content_type, effective_at, content_hash, is_current, current_statement_guard, status, localizations_json, created_at, updated_at, effective_until) VALUES ('csv_default_privacy:default', 'default', 'cst_default_privacy:default', '20261118', 'url', 1797030464000, '93b2806611c768398c2970d31ad962c2abfe4659dcfe24be428e0a2edd705741', 1, 'cst_default_privacy:default', 'active', '{"ar":{"id":"csl_default_privacy_ar:default","title":"سياسة الخصوصية","description":"لقد قرأت سياسة الخصوصية وأوافق عليها.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"de":{"id":"csl_default_privacy_de:default","title":"Datenschutzerklärung","description":"Ich habe die Datenschutzerklärung gelesen und stimme ihr zu.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"en":{"id":"csl_default_privacy_en:default","title":"Privacy Policy","description":"I have read and agree to the Privacy Policy.","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000},"ja":{"id":"csl_default_privacy_ja:default","title":"プライバシーポリシー","description":"プライバシーポリシーを読み、その内容に同意します。","document_url":null,"inline_content":null,"processing_purpose":null,"withdrawal_impact":null,"created_at":1797030464000,"updated_at":1797030464000}}', 1797030464000, 1797030464000, NULL) ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:display_name', 'default', 'display_name', 'display_name', 'Display Name', 'string', 1, 0, 1, NULL, 0, 0, 0, NULL, 'any', 1, 1, 0, NULL, NULL, 1, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 1, '{"values":["John Doe","山田 太郎"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:locale', 'default', 'locale', 'locale', 'Locale', 'string', 0, 0, 1, NULL, 0, 0, 0, NULL, 'any', 0, 1, 0, NULL, NULL, 6, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 6, '{"values":["ja-JP","en-US"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:email', 'default', 'email', 'email', 'Email', 'string', 1, 0, 1, NULL, 0, 0, 0, NULL, 'any', 1, 1, 0, NULL, NULL, 20, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'contact', 'Contact', 20, 1, '{"values":["john@example.com"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:email_verified', 'default', 'email_verified', 'email_verified', 'Email Verified', 'boolean', 0, 0, 1, NULL, 0, 0, 0, NULL, 'any', 0, 0, 0, NULL, NULL, 21, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'contact', 'Contact', 20, 2, '{"values":[true]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:given_name', 'default', 'given_name', 'given_name', 'Given Name', 'string', 1, 0, 1, NULL, 0, 0, 0, NULL, 'any', 1, 1, 0, NULL, NULL, 2, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 2, '{"values":["John","太郎"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:family_name', 'default', 'family_name', 'family_name', 'Family Name', 'string', 1, 0, 1, NULL, 0, 0, 0, NULL, 'any', 1, 1, 0, NULL, NULL, 3, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 3, '{"values":["Doe","山田"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:preferred_username', 'default', 'preferred_username', 'preferred_username', 'Preferred Username', 'string', 0, 0, 1, NULL, 0, 0, 0, NULL, 'any', 1, 1, 0, NULL, NULL, 4, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 4, '{"values":["jdoe"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;
INSERT INTO custom_claim_schemas (id, tenant_id, field_key, active_field_key, display_label, field_type, is_pii, is_required, is_active, validation_rules, include_in_id_token, include_in_userinfo, include_in_introspection, required_scopes, scope_mode, is_searchable, is_exportable, is_vc_claim, claim_namespace, description, display_order, schema_version, operation_status, operation_detail, is_system, created_by, created_at, updated_at, show_on_registration, registration_required, registration_order, registration_placeholder, ui_group_key, ui_group_label, ui_group_order, ui_field_order, examples_json, cardinality, usage_bindings_json) VALUES ('builtin:default:picture_url', 'default', 'picture_url', 'picture_url', 'Picture URL', 'string', 1, 0, 1, NULL, 0, 0, 0, NULL, 'any', 0, 1, 0, NULL, NULL, 5, 1, 'active', NULL, 1, NULL, 1797030464, 1797030464, 0, 0, 0, NULL, 'profile', 'Profile', 10, 5, '{"values":["https://example.com/users/jdoe/photo.jpg"]}', 'single', '[]') ON CONFLICT (id) DO NOTHING;

PRAGMA foreign_keys = ON;
