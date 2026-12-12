-- =============================================================================
-- v0.6.0 Step 4.4: Consolidate Admin Schema in PostgreSQL (28 -> 75 Tables + 1 View, 0 Triggers)
-- =============================================================================
-- Brings admin-postgresql to 100% 1:1 table, view, constraint, and seed parity
-- with admin-d1 (75 tables + View admin_effective_role_assignments + 0 triggers).
-- Drops the 2 merged tables from 001_admin_identity.sql (admin_passkeys,
-- admin_notice_dismissals) and adds all 49 remaining tables (9 pure KEEP additions,
-- 5 rebuilt KEEP tables, and 35 consolidated MERGE tables) plus built-in seeds.
-- =============================================================================

DROP TABLE IF EXISTS admin_passkeys;
DROP TABLE IF EXISTS admin_notice_dismissals;

-- 1. Engine migration bookkeeping table
CREATE TABLE migration_metadata (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL DEFAULT 'global',
  current_version BIGINT NOT NULL DEFAULT 0,
  last_migration_at BIGINT,
  environment TEXT DEFAULT 'development',
  metadata_json TEXT
);

-- 2. Admin credentials (merges admin_passkeys + admin_second_factors)
CREATE TABLE admin_credentials (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  factor_role TEXT COLLATE "C" NOT NULL CHECK (
    factor_role IN (
      'primary_passkey',
      'second_factor_webauthn',
      'second_factor_keyring',
      'second_factor_totp'
    )
  ),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  credential_id TEXT COLLATE "C",
  holder_jkt TEXT COLLATE "C",
  public_key TEXT,
  counter BIGINT NOT NULL DEFAULT 0,
  totp_secret_encrypted TEXT,
  secret_key_version BIGINT,
  last_used_time_step BIGINT,
  backup_codes_json TEXT CHECK (
    backup_codes_json IS NULL OR jsonb_typeof(backup_codes_json::jsonb) = 'array'
  ),
  backup_eligible BIGINT CHECK (backup_eligible IS NULL OR backup_eligible IN (0, 1)),
  backup_state BIGINT CHECK (backup_state IS NULL OR backup_state IN (0, 1)),
  device_name TEXT,
  transports_json TEXT CHECK (
    transports_json IS NULL OR jsonb_typeof(transports_json::jsonb) = 'array'
  ),
  attestation_type TEXT,
  aaguid TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at BIGINT,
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

-- 3. Admin second factor recoveries (KEEP 1:1 addition)
CREATE TABLE admin_second_factor_recoveries (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  tenant_id TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL,
  kind TEXT COLLATE "C" NOT NULL DEFAULT 'webauthn_credential',
  credential_id TEXT COLLATE "C",
  public_key TEXT,
  counter BIGINT NOT NULL DEFAULT 0,
  transports_json TEXT,
  aaguid TEXT,
  label TEXT,
  holder_jkt TEXT COLLATE "C",
  admin_credential_id TEXT COLLATE "C",
  requested_session_id TEXT COLLATE "C" NOT NULL,
  notified_at BIGINT,
  requested_at BIGINT NOT NULL,
  not_before BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  completed_at BIGINT,
  cancelled_at BIGINT,
  cancelled_by TEXT COLLATE "C",
  cancel_reason TEXT,
  CHECK (
    (
      kind = 'webauthn_credential'
      AND credential_id IS NOT NULL
      AND public_key IS NOT NULL
      AND holder_jkt IS NULL
      AND admin_credential_id IS NULL
    )
    OR (
      kind = 'keyring_holder_key'
      AND holder_jkt IS NOT NULL
      AND admin_credential_id IS NOT NULL
      AND credential_id IS NULL
      AND public_key IS NULL
    )
  )
);

CREATE UNIQUE INDEX idx_admin_second_factor_recoveries_pending
  ON admin_second_factor_recoveries(admin_user_id)
  WHERE status = 'pending';
CREATE INDEX idx_admin_second_factor_recoveries_tenant
  ON admin_second_factor_recoveries(tenant_id, status);

-- 4. Admin setup tokens (KEEP 1:1 addition)
CREATE TABLE admin_setup_tokens (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending',
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  used_ip TEXT,
  created_at BIGINT NOT NULL,
  created_by TEXT COLLATE "C"
);

CREATE INDEX idx_admin_setup_tokens_expires ON admin_setup_tokens(expires_at);
CREATE INDEX idx_admin_setup_tokens_status ON admin_setup_tokens(status);
CREATE INDEX idx_admin_setup_tokens_tenant ON admin_setup_tokens(tenant_id);
CREATE INDEX idx_admin_setup_tokens_user ON admin_setup_tokens(admin_user_id);

-- 5. Admin invitations (merges admin_invitations + groups + enrollments)
CREATE TABLE admin_invitations (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  admin_user_id TEXT COLLATE "C" NOT NULL UNIQUE,
  email TEXT COLLATE "C" NOT NULL,
  pending_email_key TEXT COLLATE "C",
  name TEXT,
  code_hash TEXT COLLATE "C" NOT NULL,
  code_delivery TEXT NOT NULL DEFAULT 'email' CHECK (code_delivery IN ('email', 'response')),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  admin_role_id TEXT COLLATE "C" NOT NULL,
  admin_role_name TEXT COLLATE "C" NOT NULL,
  admin_role_display_name TEXT,
  scope_type TEXT COLLATE "C" NOT NULL CHECK (scope_type IN ('global', 'tenant')),
  scope_id TEXT COLLATE "C",
  role_expires_at BIGINT,
  ip_restriction_enabled BIGINT NOT NULL DEFAULT 0 CHECK (ip_restriction_enabled IN (0, 1)),
  allowed_ip_ranges_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(allowed_ip_ranges_json::jsonb) = 'array'),
  groups_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(groups_json::jsonb) = 'array'),
  enrollment_token_hash TEXT COLLATE "C",
  enrollment_phase TEXT CHECK (
    enrollment_phase IS NULL OR enrollment_phase IN ('redeemed', 'registration', 'authentication')
  ),
  enrollment_expires_at BIGINT,
  enrollment_json TEXT CHECK (
    enrollment_json IS NULL OR jsonb_typeof(enrollment_json::jsonb) = 'object'
  ),
  expires_at BIGINT NOT NULL,
  last_sent_at BIGINT NOT NULL,
  last_delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (last_delivery_status IN ('pending', 'sent', 'failed')),
  last_delivery_error TEXT,
  accepted_at BIGINT,
  accepted_ip TEXT,
  created_by TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 6. Admin notice channels & user preferences
CREATE TABLE admin_notice_channels (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'channel'
    CHECK (record_kind IN ('channel', 'user_preference')),
  scope_type TEXT COLLATE "C" CHECK (scope_type IS NULL OR scope_type IN ('platform', 'tenant')),
  tenant_id TEXT COLLATE "C",
  admin_user_id TEXT COLLATE "C" REFERENCES admin_users(id) ON DELETE CASCADE,
  kind TEXT COLLATE "C" CHECK (kind IS NULL OR kind IN ('slack', 'email')),
  name TEXT,
  webhook_url_encrypted TEXT,
  webhook_url_hint TEXT,
  min_severity TEXT NOT NULL DEFAULT 'high'
    CHECK (min_severity IN ('critical', 'high', 'caution', 'info')),
  enabled BIGINT NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  preferences_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(preferences_json::jsonb) = 'object'),
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 7. Admin notice deliveries & dismissals
CREATE TABLE admin_notice_deliveries (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  notice_id TEXT COLLATE "C" NOT NULL REFERENCES admin_notices(id) ON DELETE CASCADE,
  channel TEXT COLLATE "C" NOT NULL CHECK (channel IN ('email', 'slack', 'in_app_dismissal')),
  target_id TEXT COLLATE "C" NOT NULL,
  admin_user_id TEXT COLLATE "C" REFERENCES admin_users(id) ON DELETE CASCADE,
  status TEXT COLLATE "C" NOT NULL CHECK (
    status IN ('queued', 'sent', 'failed', 'dead_letter', 'skipped', 'dismissed')
  ),
  attempts BIGINT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  lease_until BIGINT,
  lease_token TEXT COLLATE "C",
  last_error TEXT,
  dismissed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 8. Admin policies & ReBAC definitions
CREATE TABLE admin_policies (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  policy_kind TEXT COLLATE "C" NOT NULL DEFAULT 'access_policy'
    CHECK (policy_kind IN ('access_policy', 'rebac_definition')),
  name TEXT COLLATE "C" NOT NULL,
  display_name TEXT,
  description TEXT,
  effect TEXT NOT NULL DEFAULT 'allow',
  priority BIGINT NOT NULL DEFAULT 0,
  resource_pattern TEXT,
  actions_json TEXT NOT NULL DEFAULT '["*"]'
    CHECK (jsonb_typeof(actions_json::jsonb) = 'array'),
  conditions_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(conditions_json::jsonb) = 'object'),
  is_active BIGINT NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_system BIGINT NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, policy_kind, name),
  CHECK (policy_kind = 'rebac_definition' OR resource_pattern IS NOT NULL)
);

CREATE INDEX idx_admin_policies_tenant_kind
  ON admin_policies(tenant_id, policy_kind, is_active, priority);

-- 9. Admin relationships (KEEP 1:1 addition)
CREATE TABLE admin_relationships (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  relationship_type TEXT COLLATE "C" NOT NULL,
  from_type TEXT COLLATE "C" NOT NULL DEFAULT 'admin_user',
  from_id TEXT COLLATE "C" NOT NULL,
  to_type TEXT COLLATE "C" NOT NULL DEFAULT 'admin_user',
  to_id TEXT COLLATE "C" NOT NULL,
  permission_level TEXT NOT NULL DEFAULT 'full',
  is_transitive BIGINT DEFAULT 0,
  expires_at BIGINT,
  is_bidirectional BIGINT DEFAULT 0,
  metadata_json TEXT,
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_admin_rel_expires ON admin_relationships(expires_at);
CREATE INDEX idx_admin_rel_from ON admin_relationships(from_type, from_id);
CREATE INDEX idx_admin_rel_tenant ON admin_relationships(tenant_id, id);
CREATE INDEX idx_admin_rel_to ON admin_relationships(to_type, to_id);
CREATE INDEX idx_admin_rel_type ON admin_relationships(relationship_type);
CREATE UNIQUE INDEX idx_admin_rel_unique
  ON admin_relationships(tenant_id, relationship_type, from_type, from_id, to_type, to_id);

-- 10. Admin user attributes & values
CREATE TABLE admin_user_attributes (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  record_kind TEXT COLLATE "C" NOT NULL CHECK (record_kind IN ('definition', 'assignment')),
  name TEXT COLLATE "C",
  display_name TEXT,
  description TEXT,
  attribute_type TEXT DEFAULT 'string',
  allowed_values_json TEXT CHECK (
    allowed_values_json IS NULL OR jsonb_typeof(allowed_values_json::jsonb) = 'array'
  ),
  min_value BIGINT,
  max_value BIGINT,
  regex_pattern TEXT,
  is_required BIGINT NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  is_multi_valued BIGINT NOT NULL DEFAULT 0 CHECK (is_multi_valued IN (0, 1)),
  is_system BIGINT NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  admin_user_id TEXT COLLATE "C" REFERENCES admin_users(id) ON DELETE CASCADE,
  admin_attribute_id TEXT COLLATE "C" REFERENCES admin_user_attributes(id),
  attribute_value TEXT,
  value_index BIGINT DEFAULT 0,
  source TEXT DEFAULT 'manual',
  expires_at BIGINT,
  assigned_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 11. Admin audit log
CREATE TABLE admin_audit_log (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  event_kind TEXT COLLATE "C" NOT NULL DEFAULT 'audit'
    CHECK (event_kind IN ('audit', 'receipt', 'login_attempt', 'federation_validation')),
  admin_user_id TEXT COLLATE "C",
  admin_email TEXT COLLATE "C",
  action TEXT COLLATE "C" NOT NULL,
  resource_type TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  result TEXT COLLATE "C" NOT NULL,
  error_code TEXT COLLATE "C",
  error_message TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  ip_address TEXT COLLATE "C",
  user_agent TEXT,
  request_id TEXT COLLATE "C",
  session_id TEXT COLLATE "C",
  before_json TEXT,
  after_json TEXT,
  metadata_json TEXT,
  receipt_hmac TEXT COLLATE "C" CHECK (receipt_hmac IS NULL OR length(receipt_hmac) = 64),
  detail_object_catalog_id TEXT COLLATE "C",
  actor_type TEXT COLLATE "C",
  actor_sub TEXT COLLATE "C",
  actor_mode TEXT,
  actor_assurance TEXT,
  token_binding TEXT,
  act_client_id TEXT COLLATE "C",
  act_principal_id TEXT COLLATE "C",
  grant_id TEXT COLLATE "C",
  elevation_id TEXT COLLATE "C",
  mcp_tool TEXT,
  created_at BIGINT NOT NULL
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

-- 12. Admin config history
CREATE TABLE admin_config_history (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  resource_type TEXT COLLATE "C" NOT NULL
    CHECK (resource_type IN ('identity_mapping_level', 'logging_destination_override')),
  resource_id TEXT COLLATE "C" NOT NULL,
  tier_or_scope TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  log_type TEXT COLLATE "C",
  plane TEXT COLLATE "C",
  before_json TEXT,
  after_json TEXT,
  previous_version BIGINT,
  next_version BIGINT,
  source_version TEXT,
  actor_id TEXT COLLATE "C",
  actor_type TEXT COLLATE "C",
  via TEXT,
  bulk_id TEXT COLLATE "C",
  change_reason TEXT,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'committed'
    CHECK (status IN ('pending', 'committed', 'aborted')),
  metadata_json TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  committed_at BIGINT,
  last_reconciled_at BIGINT NOT NULL DEFAULT 0,
  receipt_acknowledged_at BIGINT
);

CREATE INDEX idx_admin_config_history_lookup
  ON admin_config_history(tenant_id, resource_type, tier_or_scope, client_id, status, created_at, id);
CREATE INDEX idx_admin_config_history_pending
  ON admin_config_history(status, resource_type, last_reconciled_at, created_at, id)
  WHERE status = 'pending';
CREATE INDEX idx_admin_config_history_resource
  ON admin_config_history(resource_type, resource_id, created_at);

-- 13. Admin coordination state
CREATE TABLE admin_coordination_state (
  scope_id TEXT COLLATE "C" NOT NULL,
  namespace TEXT COLLATE "C" NOT NULL CHECK (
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
  state_key TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C",
  epoch_or_version BIGINT NOT NULL DEFAULT 0,
  correlation_id TEXT COLLATE "C",
  value_json TEXT CHECK (
    value_json IS NULL OR jsonb_typeof(value_json::jsonb) = 'object'
  ),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);

CREATE INDEX idx_admin_coordination_state_ns_status
  ON admin_coordination_state(namespace, status, updated_at);
CREATE INDEX idx_admin_coordination_state_scope_ns
  ON admin_coordination_state(scope_id, namespace, updated_at, state_key);
CREATE INDEX idx_admin_coordination_state_correlation
  ON admin_coordination_state(correlation_id, status)
  WHERE correlation_id IS NOT NULL;

-- 14. Admin idempotency records
CREATE TABLE admin_idempotency_records (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  scope_key TEXT COLLATE "C" NOT NULL,
  idempotency_key TEXT COLLATE "C" NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'api'
    CHECK (record_kind IN ('api', 'logging_message')),
  request_hash TEXT COLLATE "C" NOT NULL,
  response_ref TEXT,
  message_job_id TEXT COLLATE "C",
  job_kind TEXT,
  lane TEXT,
  criticality TEXT,
  status TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, scope_key, idempotency_key)
);

CREATE INDEX idx_admin_idempotency_records_expires
  ON admin_idempotency_records(status, expires_at);
CREATE INDEX idx_admin_idempotency_records_job
  ON admin_idempotency_records(message_job_id)
  WHERE message_job_id IS NOT NULL;

-- 15. Admin search projections (KEEP 1:1 addition)
CREATE TABLE admin_search_projections (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  subject_id TEXT COLLATE "C",
  account_id TEXT COLLATE "C",
  projection_kind TEXT COLLATE "C" NOT NULL,
  projection_json TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'internal',
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'active',
  indexed_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

-- 16. Object catalog
CREATE TABLE object_catalog (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  public_artifact_id TEXT COLLATE "C" NOT NULL UNIQUE,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  object_class TEXT COLLATE "C" NOT NULL CHECK (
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
  primary_bucket_binding TEXT COLLATE "C",
  primary_object_key TEXT COLLATE "C",
  representations_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(representations_json::jsonb) = 'array'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT
);

CREATE INDEX idx_object_catalog_tenant_class
  ON object_catalog(tenant_id, object_class, created_at);
CREATE INDEX idx_object_catalog_primary_object
  ON object_catalog(primary_bucket_binding, primary_object_key)
  WHERE primary_object_key IS NOT NULL;

-- 17. Approval requests
CREATE TABLE approval_requests (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  public_request_id TEXT COLLATE "C" NOT NULL UNIQUE,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  investigation_id TEXT COLLATE "C" NOT NULL,
  requester_subject_type TEXT COLLATE "C" NOT NULL CHECK (
    requester_subject_type IN ('admin_user', 'end_user', 'customer_delegate', 'service_principal')
  ),
  requester_subject_id TEXT COLLATE "C" NOT NULL,
  target_subject_type TEXT COLLATE "C" NOT NULL CHECK (
    target_subject_type IN ('user', 'artifact', 'service_resource', 'tenant_resource')
  ),
  target_subject_id TEXT COLLATE "C" NOT NULL,
  request_surface TEXT NOT NULL,
  requested_action TEXT NOT NULL,
  redaction_level TEXT NOT NULL CHECK (redaction_level IN ('summary_only', 'masked', 'raw')),
  status TEXT COLLATE "C" NOT NULL CHECK (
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
  partial_access_allowed BIGINT NOT NULL DEFAULT 0 CHECK (partial_access_allowed IN (0, 1)),
  approvals_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(approvals_json::jsonb) = 'array'),
  requested_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  decided_at BIGINT,
  detail_object_catalog_id TEXT COLLATE "C" REFERENCES object_catalog(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_approval_requests_tenant_status
  ON approval_requests(tenant_id, status, requested_at);
CREATE INDEX idx_approval_requests_requester
  ON approval_requests(requester_subject_type, requester_subject_id, requested_at);
CREATE INDEX idx_approval_requests_expires
  ON approval_requests(status, expires_at);

-- 18. Elevation grants (KEEP 1:1 addition)
CREATE TABLE elevation_grants (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  public_grant_id TEXT COLLATE "C" NOT NULL UNIQUE,
  approval_request_id TEXT COLLATE "C" NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  status TEXT COLLATE "C" NOT NULL CHECK (status IN ('active', 'expired', 'revoked')),
  target_audience TEXT NOT NULL,
  resource_class TEXT NOT NULL,
  redaction_level TEXT NOT NULL CHECK (redaction_level IN ('summary_only', 'masked', 'raw')),
  scope_canonical TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  authorization_details_json TEXT,
  requester_subject_type TEXT COLLATE "C" NOT NULL CHECK (
    requester_subject_type IN ('admin_user', 'end_user', 'customer_delegate', 'service_principal')
  ),
  requester_subject_id TEXT COLLATE "C" NOT NULL,
  actor_subject_type TEXT COLLATE "C" NOT NULL CHECK (
    actor_subject_type IN ('admin_user', 'end_user', 'customer_delegate', 'service_principal')
  ),
  actor_subject_id TEXT COLLATE "C" NOT NULL,
  issued_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  revoke_reason TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_elevation_grants_actor
  ON elevation_grants(actor_subject_type, actor_subject_id, issued_at);
CREATE INDEX idx_elevation_grants_expires
  ON elevation_grants(expires_at);
CREATE INDEX idx_elevation_grants_request
  ON elevation_grants(approval_request_id, issued_at);
CREATE INDEX idx_elevation_grants_tenant_status_issued
  ON elevation_grants(tenant_id, status, issued_at);

-- 19. Admin machine principals
CREATE TABLE admin_machine_principals (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  client_id TEXT COLLATE "C" NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  principal_type TEXT COLLATE "C" NOT NULL CHECK (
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
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
  default_audience TEXT NOT NULL DEFAULT 'authrim:admin-api',
  token_ttl_seconds BIGINT NOT NULL DEFAULT 600
    CHECK (token_ttl_seconds > 0 AND token_ttl_seconds <= 900),
  permissions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(permissions_json::jsonb) = 'array'),
  tenant_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(tenant_scopes_json::jsonb) = 'array'),
  resource_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(resource_scopes_json::jsonb) = 'array'),
  created_by_actor_type TEXT COLLATE "C",
  created_by_actor_id TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  disabled_at BIGINT,
  disabled_by_actor_type TEXT COLLATE "C",
  disabled_by_actor_id TEXT COLLATE "C"
);

CREATE INDEX idx_admin_machine_principals_type_status
  ON admin_machine_principals(principal_type, status);

-- 20. Admin machine credentials
CREATE TABLE admin_machine_credentials (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  principal_id TEXT COLLATE "C" NOT NULL REFERENCES admin_machine_principals(id) ON DELETE CASCADE,
  kid TEXT COLLATE "C" NOT NULL,
  public_jwk_json TEXT NOT NULL,
  alg TEXT NOT NULL CHECK (alg IN ('ES256', 'PS256', 'RS256')),
  display_name TEXT NOT NULL,
  description TEXT,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'rotating', 'revoked', 'expired')),
  permissions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(permissions_json::jsonb) = 'array'),
  tenant_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(tenant_scopes_json::jsonb) = 'array'),
  resource_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(resource_scopes_json::jsonb) = 'array'),
  not_before BIGINT,
  expires_at BIGINT,
  last_used_at BIGINT,
  last_used_ip TEXT,
  last_used_user_agent TEXT,
  created_by_actor_type TEXT COLLATE "C",
  created_by_actor_id TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  revoked_at BIGINT,
  revoked_by_actor_type TEXT COLLATE "C",
  revoked_by_actor_id TEXT COLLATE "C",
  revoke_reason TEXT,
  UNIQUE (principal_id, kid)
);

CREATE INDEX idx_admin_machine_credentials_principal_status
  ON admin_machine_credentials(principal_id, status);

-- 21. Admin machine assertion JTI replay table (KEEP 1:1 addition)
CREATE TABLE admin_machine_assertion_jti (
  client_id TEXT COLLATE "C" NOT NULL,
  credential_id TEXT COLLATE "C" NOT NULL REFERENCES admin_machine_credentials(id) ON DELETE CASCADE,
  jti TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (client_id, credential_id, jti)
);

CREATE INDEX idx_admin_machine_assertion_jti_expires
  ON admin_machine_assertion_jti(expires_at);

-- 22. Admin agent grants (KEEP 1:1 trigger-free addition)
CREATE TABLE admin_agent_grants (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  client_id TEXT COLLATE "C" NOT NULL,
  machine_principal_id TEXT COLLATE "C" REFERENCES admin_machine_principals(id),
  grantor_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id),
  delegator_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id),
  permissions TEXT NOT NULL,
  task_sets TEXT,
  task_set_id TEXT COLLATE "C",
  task_set_version BIGINT,
  resolved_tools TEXT,
  scope_policy_id TEXT COLLATE "C",
  scope_policy_version BIGINT,
  scope_overrides TEXT,
  resolved_scope_constraints TEXT,
  access_snapshot_hash TEXT COLLATE "C",
  scopes TEXT NOT NULL,
  authorization_details TEXT,
  delegation_mode TEXT NOT NULL DEFAULT 'user_consent'
    CHECK (delegation_mode IN ('user_consent', 'admin_pre_authorized', 'task_approved')),
  management_mode TEXT COLLATE "C" NOT NULL DEFAULT 'managed'
    CHECK (management_mode IN ('managed', 'system_managed')),
  purpose TEXT,
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation > 0),
  consent_version BIGINT NOT NULL DEFAULT 1 CHECK (consent_version > 0),
  approval_id TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  active_uniqueness_key TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  last_used_at BIGINT,
  client_metadata_url TEXT,
  client_metadata_hash TEXT,
  client_metadata_fetched_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  revoked_at BIGINT,
  revoked_by TEXT COLLATE "C",
  last_mutation_id TEXT COLLATE "C",
  CHECK (
    (status = 'active' AND active_uniqueness_key = 'active')
    OR (status IN ('suspended', 'revoked') AND active_uniqueness_key = id)
  ),
  CHECK (
    task_set_id IS NOT NULL
    AND length(btrim(task_set_id)) > 0
    AND task_set_version IS NOT NULL
    AND task_set_version >= 1
    AND scope_policy_id IS NOT NULL
    AND length(btrim(scope_policy_id)) > 0
    AND scope_policy_version IS NOT NULL
    AND scope_policy_version >= 1
    AND resolved_tools IS NOT NULL
    AND jsonb_typeof(resolved_tools::jsonb) = 'array'
    AND resolved_scope_constraints IS NOT NULL
    AND jsonb_typeof(resolved_scope_constraints::jsonb) = 'object'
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

-- 23. Admin agent token families (KEEP 1:1 addition)
CREATE TABLE admin_agent_token_families (
  family_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  family_jti TEXT COLLATE "C" NOT NULL UNIQUE,
  tenant_id TEXT COLLATE "C" NOT NULL,
  grant_id TEXT COLLATE "C" NOT NULL REFERENCES admin_agent_grants(id),
  grant_generation BIGINT NOT NULL CHECK (grant_generation > 0),
  admin_user_id TEXT COLLATE "C" NOT NULL REFERENCES admin_users(id),
  client_id TEXT COLLATE "C" NOT NULL,
  consent_version BIGINT NOT NULL CHECK (consent_version > 0),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending_finalization' CHECK (
    status IN ('pending_finalization', 'active', 'revocation_pending', 'revoked', 'expired')
  ),
  finalization_nonce TEXT COLLATE "C" NOT NULL,
  finalized_at BIGINT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  revocation_outbox_id TEXT COLLATE "C",
  CHECK (expires_at > created_at)
);

CREATE INDEX idx_admin_agent_token_families_client
  ON admin_agent_token_families(tenant_id, client_id, status);
CREATE INDEX idx_admin_agent_token_families_finalization
  ON admin_agent_token_families(status, created_at);
CREATE INDEX idx_admin_agent_token_families_grant
  ON admin_agent_token_families(tenant_id, grant_id, grant_generation, status);
CREATE INDEX idx_admin_agent_token_families_revocation_outbox
  ON admin_agent_token_families(tenant_id, revocation_outbox_id, family_id);

-- 24. Admin event outbox
CREATE TABLE admin_event_outbox (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  topic TEXT COLLATE "C" NOT NULL
    CHECK (topic IN ('agent.token_revocation', 'identity.projection')),
  event_type TEXT NOT NULL,
  partition_key TEXT COLLATE "C" NOT NULL,
  grant_id TEXT COLLATE "C" REFERENCES admin_agent_grants(id),
  grant_generation BIGINT,
  subject_id TEXT COLLATE "C",
  payload_json TEXT NOT NULL CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'delivered', 'completed', 'dead_lettered', 'dead_letter')),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  next_attempt_at BIGINT NOT NULL,
  lock_owner TEXT COLLATE "C",
  lock_expires_at BIGINT,
  last_error TEXT,
  completion_transition_id TEXT COLLATE "C",
  failure_transition_id TEXT COLLATE "C",
  completed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

-- 25. Agent policy definitions
CREATE TABLE agent_policy_definitions (
  id TEXT COLLATE "C" NOT NULL,
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  policy_kind TEXT COLLATE "C" NOT NULL CHECK (
    policy_kind IN ('scope_policy', 'task_set', 'baseline', 'template', 'template_copy')
  ),
  tenant_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  description TEXT,
  origin_kind TEXT,
  management_mode TEXT COLLATE "C" NOT NULL DEFAULT 'managed'
    CHECK (management_mode IN ('managed', 'system_managed')),
  status TEXT COLLATE "C" NOT NULL,
  current_version BIGINT NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  source_template_id TEXT COLLATE "C",
  source_template_version BIGINT,
  definition_digest TEXT COLLATE "C",
  definition_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata_json::jsonb) = 'object'),
  last_transition_id TEXT COLLATE "C",
  created_by TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 26. Agent policy versions
CREATE TABLE agent_policy_versions (
  policy_kind TEXT COLLATE "C" NOT NULL CHECK (policy_kind IN ('scope_policy', 'task_set')),
  policy_id TEXT COLLATE "C" NOT NULL,
  version BIGINT NOT NULL CHECK (version >= 1),
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  definition_json TEXT NOT NULL,
  resolved_permissions_json TEXT,
  definition_digest TEXT COLLATE "C" NOT NULL,
  catalog_version TEXT NOT NULL,
  status TEXT COLLATE "C" NOT NULL CHECK (status IN ('active', 'suspended', 'archived')),
  last_transition_id TEXT COLLATE "C",
  created_by TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (policy_kind, policy_id, version)
);

CREATE UNIQUE INDEX ux_agent_policy_versions_transition
  ON agent_policy_versions(last_transition_id)
  WHERE last_transition_id IS NOT NULL;
CREATE INDEX idx_agent_policy_versions_tenant
  ON agent_policy_versions(tenant_id, policy_kind, policy_id, status);

-- 27. Agent auth sessions
CREATE TABLE agent_auth_sessions (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  session_kind TEXT COLLATE "C" NOT NULL CHECK (
    session_kind IN ('mcp_session', 'login_handoff', 'elevation_challenge', 'delegation_jti')
  ),
  tenant_id TEXT COLLATE "C" NOT NULL,
  grant_id TEXT COLLATE "C" REFERENCES admin_agent_grants(id),
  user_id TEXT COLLATE "C" REFERENCES admin_users(id),
  machine_principal_id TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  actor_sub TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active',
  active_uniqueness_key TEXT COLLATE "C",
  code_hash TEXT COLLATE "C",
  tool_name TEXT COLLATE "C",
  args_hash TEXT COLLATE "C",
  approval_request_id TEXT COLLATE "C",
  approval_artifact_id TEXT COLLATE "C",
  elevation_grant_id TEXT COLLATE "C",
  successor_id TEXT COLLATE "C" REFERENCES agent_auth_sessions(id),
  execution_owner_id TEXT COLLATE "C",
  execution_lease_expires_at BIGINT,
  execution_attempt BIGINT NOT NULL DEFAULT 0,
  execution_fence BIGINT NOT NULL DEFAULT 0,
  retry_count BIGINT NOT NULL DEFAULT 0,
  last_transition_id TEXT COLLATE "C",
  payload_purge_at BIGINT,
  payload_purged_at BIGINT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  last_active_at BIGINT,
  issued_at BIGINT,
  executing_at BIGINT,
  consumed_at BIGINT,
  terminal_at BIGINT,
  expires_at BIGINT NOT NULL,
  absolute_expires_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

-- 28. Agent baseline assignments & consents
CREATE TABLE agent_baseline_assignments (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'baseline_assignment'
    CHECK (record_kind IN ('baseline_assignment', 'agent_consent')),
  tenant_id TEXT COLLATE "C" NOT NULL,
  baseline_id TEXT COLLATE "C",
  baseline_version BIGINT,
  source_bulk_plan_id TEXT COLLATE "C",
  source_bulk_plan_version BIGINT,
  assigned_by TEXT COLLATE "C",
  assigned_at BIGINT,
  last_evaluated_at BIGINT,
  drift_status TEXT CHECK (drift_status IS NULL OR drift_status IN ('in_sync', 'drifted', 'unknown')),
  drift_digest TEXT COLLATE "C",
  remediation_bulk_plan_id TEXT COLLATE "C",
  remediation_bulk_plan_version BIGINT,
  remediation_drift_digest TEXT COLLATE "C",
  remediation_requested_at BIGINT,
  exceptions_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(exceptions_json::jsonb) = 'array'),
  consent_type TEXT COLLATE "C"
    CHECK (consent_type IS NULL OR consent_type IN ('delegation', 'oauth_client')),
  grant_id TEXT COLLATE "C" REFERENCES admin_agent_grants(id) ON DELETE CASCADE,
  user_id TEXT COLLATE "C" REFERENCES admin_users(id),
  client_id TEXT COLLATE "C",
  consent_version BIGINT,
  scopes_json TEXT,
  granted_at BIGINT,
  revoked_at BIGINT,
  revoked_reason TEXT,
  last_transition_id TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

-- 29. Agent execution plans
CREATE TABLE agent_execution_plans (
  id TEXT COLLATE "C" NOT NULL,
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  plan_kind TEXT COLLATE "C" NOT NULL
    CHECK (plan_kind IN ('configuration', 'bulk', 'management_execution')),
  tenant_id TEXT COLLATE "C" NOT NULL,
  grant_id TEXT COLLATE "C" REFERENCES admin_agent_grants(id),
  grant_generation BIGINT,
  consent_version BIGINT,
  actor_sub TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  idempotency_key TEXT COLLATE "C",
  execution_attempt BIGINT,
  execution_fence BIGINT,
  operation TEXT,
  status TEXT COLLATE "C" NOT NULL,
  stage TEXT,
  definition_digest TEXT COLLATE "C",
  definition_json TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(steps_json::jsonb) = 'array'),
  confirmation_json TEXT,
  execution_result_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata_json::jsonb) = 'object'),
  applied_step_count BIGINT NOT NULL DEFAULT 0,
  current_wave BIGINT NOT NULL DEFAULT 0,
  succeeded_count BIGINT NOT NULL DEFAULT 0,
  failed_count BIGINT NOT NULL DEFAULT 0,
  indeterminate_count BIGINT NOT NULL DEFAULT 0,
  revocation_outbox_id TEXT COLLATE "C",
  last_transition_id TEXT COLLATE "C",
  lease_expires_at BIGINT,
  expires_at BIGINT,
  payload_purge_at BIGINT,
  payload_purged_at BIGINT,
  cancelled_at BIGINT,
  cancelled_by TEXT COLLATE "C",
  cancel_reason TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 30. Agent bulk tenant executions
CREATE TABLE agent_bulk_tenant_executions (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  bulk_plan_id TEXT COLLATE "C" NOT NULL,
  bulk_plan_version BIGINT NOT NULL,
  target_tenant_id TEXT COLLATE "C" NOT NULL,
  target_sequence BIGINT NOT NULL CHECK (target_sequence >= 0),
  is_canary BIGINT NOT NULL CHECK (is_canary IN (0, 1)),
  wave_number BIGINT CHECK (wave_number IS NULL OR wave_number >= 1),
  stage TEXT COLLATE "C" NOT NULL CHECK (stage IN ('validate', 'apply', 'verify')),
  status TEXT COLLATE "C" NOT NULL
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'indeterminate')),
  plan_digest TEXT COLLATE "C" NOT NULL,
  child_capability_digest TEXT COLLATE "C",
  child_capability_expires_at BIGINT,
  precondition_snapshot_digest TEXT COLLATE "C",
  execution_attempt BIGINT NOT NULL DEFAULT 0 CHECK (execution_attempt >= 0),
  execution_fence BIGINT NOT NULL DEFAULT 0 CHECK (execution_fence >= 0),
  execution_owner_id TEXT COLLATE "C",
  execution_lease_expires_at BIGINT,
  idempotency_key TEXT COLLATE "C" NOT NULL,
  result_json TEXT,
  result_digest TEXT COLLATE "C",
  failure_kind TEXT,
  last_transition_id TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  completed_at BIGINT,
  updated_at BIGINT NOT NULL,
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

-- 31. Admin destinations
CREATE TABLE admin_destinations (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  scope_type TEXT COLLATE "C" NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'shared')),
  scope_id TEXT COLLATE "C" NOT NULL,
  destination_kind TEXT COLLATE "C" NOT NULL CHECK (
    destination_kind IN ('object_storage', 'http_sink', 'external_collector', 'database', 'custom')
  ),
  provider TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  lifecycle_status TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (lifecycle_status IN ('active', 'disabled', 'deleted')),
  health_status TEXT COLLATE "C" NOT NULL DEFAULT 'unknown'
    CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'failing', 'unreachable')),
  rotation_status TEXT COLLATE "C" NOT NULL DEFAULT 'none'
    CHECK (rotation_status IN ('none', 'testing', 'ready', 'active', 'retiring', 'failed')),
  provider_config TEXT NOT NULL DEFAULT '{}',
  capabilities_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(capabilities_json::jsonb) = 'object'),
  latest_health_json TEXT CHECK (
    latest_health_json IS NULL OR jsonb_typeof(latest_health_json::jsonb) = 'object'
  ),
  health_events_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(health_events_json::jsonb) = 'array'),
  overrides_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(overrides_json::jsonb) = 'array'),
  credential_ref TEXT COLLATE "C",
  credential_version BIGINT NOT NULL DEFAULT 0,
  next_credential_ref TEXT COLLATE "C",
  next_credential_version BIGINT,
  previous_credential_ref TEXT COLLATE "C",
  previous_credential_retire_after BIGINT,
  allowed_tenant_ids TEXT,
  allowed_log_types TEXT,
  allowed_planes TEXT,
  region TEXT,
  critical_allowed BIGINT NOT NULL DEFAULT 0 CHECK (critical_allowed IN (0, 1)),
  default_fallback_eligible BIGINT NOT NULL DEFAULT 0 CHECK (default_fallback_eligible IN (0, 1)),
  retention_days BIGINT,
  encryption_mode TEXT NOT NULL DEFAULT 'platform_managed'
    CHECK (encryption_mode IN ('platform_managed', 'external_managed', 'none')),
  last_health_check_at BIGINT,
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT,
  version BIGINT NOT NULL DEFAULT 1
);

CREATE INDEX idx_admin_destinations_scope_status
  ON admin_destinations(scope_type, scope_id, lifecycle_status);
CREATE INDEX idx_admin_destinations_scope_name
  ON admin_destinations(scope_type, scope_id, name, deleted_at);
CREATE INDEX idx_admin_destinations_kind_provider
  ON admin_destinations(destination_kind, provider);
CREATE INDEX idx_admin_destinations_health
  ON admin_destinations(health_status, last_health_check_at);

-- 32. Storage destinations
CREATE TABLE storage_destinations (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  scope_type TEXT COLLATE "C" NOT NULL CHECK (scope_type IN ('tenant', 'platform')),
  scope_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  provider TEXT COLLATE "C" NOT NULL
    CHECK (provider IN ('r2', 's3', 'aws_s3', 'azure_blob', 'local', 'sftp', 'custom')),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config_json::jsonb) = 'object'),
  credential_encrypted TEXT,
  credential_key_version BIGINT,
  credential_updated_at BIGINT,
  credential_updated_by TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  is_active BIGINT NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  usages_json TEXT NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(usages_json::jsonb) = 'array'),
  assignments_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(assignments_json::jsonb) = 'array'),
  version BIGINT NOT NULL DEFAULT 1,
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (scope_type, scope_id, name)
);

CREATE INDEX idx_storage_destinations_scope_active
  ON storage_destinations(scope_type, scope_id, is_active, status);

-- 33. External database connections
CREATE TABLE external_database_connections (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  name TEXT COLLATE "C" NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  provider TEXT COLLATE "C" NOT NULL
    CHECK (provider IN ('d1', 'hyperdrive', 'postgres', 'postgresql', 'dsql', 'mysql', 'custom')),
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config_json::jsonb) = 'object'),
  credential_encrypted TEXT,
  credential_key_version BIGINT,
  credential_updated_at BIGINT,
  credential_updated_by TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  is_active BIGINT NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  usages_json TEXT NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(usages_json::jsonb) = 'array'),
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_external_db_connections_provider_status
  ON external_database_connections(provider, status, is_active);

-- 34. Tenant database registry
CREATE TABLE tenant_database_registry (
  tenant_id TEXT COLLATE "C" NOT NULL,
  role TEXT COLLATE "C" NOT NULL
    CHECK (role IN ('tenant_core', 'tenant_pii', 'tenant_audit', 'tenant_custom')),
  generation BIGINT NOT NULL DEFAULT 1,
  shard_group TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  shard_index BIGINT NOT NULL DEFAULT 0,
  is_active_pointer BIGINT NOT NULL DEFAULT 0 CHECK (is_active_pointer IN (0, 1)),
  pointer_status TEXT COLLATE "C" CHECK (
    pointer_status IS NULL OR pointer_status IN ('active', 'degraded_pending_snapshot', 'disabled')
  ),
  runtime_generation BIGINT NOT NULL DEFAULT 1,
  provider TEXT COLLATE "C" NOT NULL
    CHECK (provider IN ('d1', 'hyperdrive', 'postgres', 'postgresql', 'dsql', 'mysql', 'custom')),
  database_id TEXT COLLATE "C",
  database_name TEXT COLLATE "C",
  binding_ref TEXT COLLATE "C",
  connection_ref TEXT COLLATE "C",
  schema_version BIGINT NOT NULL DEFAULT 1,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'requested' CHECK (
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
  shard_count BIGINT NOT NULL DEFAULT 1,
  shard_key_strategy TEXT NOT NULL DEFAULT 'none',
  compute_shard TEXT COLLATE "C",
  deployment_target TEXT COLLATE "C",
  region_hint TEXT,
  jurisdiction TEXT,
  signature TEXT,
  signature_key_id TEXT COLLATE "C",
  warning_state TEXT NOT NULL DEFAULT 'ok'
    CHECK (warning_state IN ('ok', 'warning', 'strong_warning')),
  latest_stats_json TEXT,
  latest_probe_json TEXT,
  metadata_json TEXT,
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL,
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

-- 35. Tenant discovery indexes (KEEP 1:1 addition)
CREATE TABLE tenant_discovery_indexes (
  tenant_id TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  index_kind TEXT COLLATE "C" NOT NULL CHECK (
    index_kind IN ('email_domain', 'email_exact', 'external_subject', 'global_subject')
  ),
  index_value TEXT COLLATE "C" NOT NULL,
  index_version BIGINT NOT NULL DEFAULT 1,
  key_version BIGINT NOT NULL DEFAULT 1,
  source_updated_at TEXT COLLATE "C",
  indexed_at TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'stale', 'rotating', 'disabled', 'deleted')),
  metadata_json TEXT,
  mapping_snapshot_id TEXT COLLATE "C",
  source_projection_version TEXT,
  PRIMARY KEY (index_kind, index_value, tenant_id, subject_id, index_version, key_version)
);

CREATE INDEX idx_tenant_discovery_indexes_freshness
  ON tenant_discovery_indexes(status, indexed_at, source_updated_at);
CREATE INDEX idx_tenant_discovery_indexes_subject
  ON tenant_discovery_indexes(tenant_id, subject_id, index_kind);

-- 36. Tenant runtime registry snapshots
CREATE TABLE tenant_runtime_registry_snapshots (
  tenant_id TEXT COLLATE "C" NOT NULL,
  snapshot_scope TEXT COLLATE "C" NOT NULL DEFAULT 'tenant'
    CHECK (snapshot_scope IN ('tenant', 'deployment_target')),
  deployment_target TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  runtime_generation BIGINT NOT NULL CHECK (runtime_generation >= 1),
  backend_provider TEXT COLLATE "C" NOT NULL
    CHECK (backend_provider IN ('d1', 'postgresql', 'postgres', 'dsql', 'external')),
  placement_policy TEXT COLLATE "C" NOT NULL
    CHECK (placement_policy IN ('shared_pool', 'tenant_exclusive')),
  placement_policy_generation BIGINT NOT NULL CHECK (placement_policy_generation >= 1),
  snapshot_version BIGINT NOT NULL DEFAULT 3 CHECK (snapshot_version >= 3),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded', 'expired', 'invalid')),
  object_ref TEXT,
  published_at TEXT COLLATE "C" NOT NULL,
  expires_at TEXT COLLATE "C" NOT NULL,
  signature TEXT,
  signature_key_id TEXT COLLATE "C",
  metadata_json TEXT,
  PRIMARY KEY (tenant_id, snapshot_scope, deployment_target, runtime_generation)
);

CREATE INDEX idx_tenant_runtime_registry_snapshots_active
  ON tenant_runtime_registry_snapshots(status, expires_at, backend_provider, placement_policy);

-- 37. Internal notification routes
CREATE TABLE internal_notification_routes (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  scope_type TEXT COLLATE "C" NOT NULL DEFAULT 'platform'
    CHECK (scope_type IN ('platform', 'tenant')),
  scope_id TEXT COLLATE "C" NOT NULL DEFAULT 'global',
  provider TEXT COLLATE "C" NOT NULL CHECK (provider IN ('webhook', 'email', 'slack', 'custom')),
  destination_id TEXT COLLATE "C",
  categories_json TEXT,
  severities_json TEXT,
  min_severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (min_severity IN ('critical', 'high', 'medium', 'low', 'info')),
  enabled BIGINT NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  failure_policy TEXT NOT NULL DEFAULT 'retry_until_dead_letter'
    CHECK (failure_policy IN ('best_effort', 'retry_until_dead_letter', 'fail_closed')),
  max_attempts BIGINT NOT NULL DEFAULT 5,
  retry_after_seconds BIGINT NOT NULL DEFAULT 300,
  suppression_key TEXT COLLATE "C",
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  version BIGINT NOT NULL DEFAULT 1
);

CREATE INDEX idx_internal_notification_routes_lookup
  ON internal_notification_routes(scope_type, scope_id, enabled, provider);

-- 38. Internal notification events
CREATE TABLE internal_notification_events (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  category TEXT COLLATE "C" NOT NULL CHECK (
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
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'delivered', 'failed', 'dead_letter', 'suppressed')),
  deduplication_key TEXT COLLATE "C",
  payload_json TEXT NOT NULL,
  attempts BIGINT NOT NULL DEFAULT 0,
  attempts_json TEXT NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attempts_json::jsonb) = 'array'),
  last_error TEXT,
  next_attempt_at TEXT COLLATE "C",
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL,
  delivered_at TEXT COLLATE "C"
);

CREATE UNIQUE INDEX ux_internal_notification_events_dedup
  ON internal_notification_events(deduplication_key)
  WHERE deduplication_key IS NOT NULL;
CREATE INDEX idx_internal_notification_events_due
  ON internal_notification_events(status, next_attempt_at, created_at);
CREATE INDEX idx_internal_notification_events_tenant_cat
  ON internal_notification_events(tenant_id, category, created_at);

-- 39. Platform launchers
CREATE TABLE platform_launchers (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  config_json TEXT NOT NULL CHECK (jsonb_typeof(config_json::jsonb) IS NOT NULL),
  share_mode TEXT NOT NULL DEFAULT 'none' CHECK (share_mode IN ('none', 'all', 'selected')),
  tenant_ids_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(tenant_ids_json::jsonb) = 'array'),
  tenant_change_allowed BIGINT NOT NULL DEFAULT 1 CHECK (tenant_change_allowed IN (0, 1)),
  sort_order BIGINT NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 1000000),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  write_token TEXT COLLATE "C" NOT NULL,
  created_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_platform_launchers_sort
  ON platform_launchers(sort_order, id);

-- 40. Settings documents
CREATE TABLE settings_documents (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  doc_kind TEXT COLLATE "C" NOT NULL CHECK (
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
  scope_kind TEXT COLLATE "C" NOT NULL CHECK (scope_kind IN ('platform', 'tenant', 'client')),
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  scope_id TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  category_or_key TEXT COLLATE "C" NOT NULL,
  name TEXT,
  name_key TEXT COLLATE "C",
  base_profile_id TEXT COLLATE "C",
  base_version BIGINT,
  locked BIGINT NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active',
  state_token TEXT COLLATE "C",
  document_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(document_json::jsonb) IS NOT NULL AND length(document_json) <= 1048576),
  version_hash TEXT COLLATE "C",
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  projection_state TEXT COLLATE "C"
    CHECK (projection_state IS NULL OR projection_state IN ('pending', 'applied')),
  projected_at BIGINT,
  reconciled_at BIGINT NOT NULL DEFAULT 0,
  published_at BIGINT,
  deleted_at BIGINT,
  created_by TEXT COLLATE "C",
  updated_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

-- 41. Admin jobs
CREATE TABLE admin_jobs (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  tenant_key TEXT COLLATE "C",
  environment_id TEXT COLLATE "C",
  job_type TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending',
  current_step TEXT COLLATE "C",
  active_job_key TEXT COLLATE "C" CHECK (active_job_key IS NULL OR active_job_key = 'active'),
  scope_key TEXT COLLATE "C",
  control_operation_id TEXT COLLATE "C",
  idempotency_key TEXT COLLATE "C",
  request_hash TEXT COLLATE "C",
  progress TEXT,
  config TEXT,
  cursor_json TEXT,
  steps_json TEXT,
  result TEXT,
  input_object_key TEXT,
  result_object_key TEXT,
  object_catalog_id TEXT COLLATE "C",
  error_code TEXT COLLATE "C",
  error_message TEXT,
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts BIGINT NOT NULL DEFAULT 3,
  next_run_at BIGINT,
  estimated_completion BIGINT,
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  purge_state TEXT NOT NULL DEFAULT 'none'
    CHECK (purge_state IN ('none', 'requested', 'completed')),
  created_by TEXT COLLATE "C" NOT NULL DEFAULT 'system',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  completed_at BIGINT,
  expires_at BIGINT,
  dead_lettered_at BIGINT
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

-- 42. Log object catalog
CREATE TABLE log_object_catalog (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  object_kind TEXT COLLATE "C" NOT NULL CHECK (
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
  tenant_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  log_type TEXT COLLATE "C",
  plane TEXT COLLATE "C",
  surface TEXT,
  storage_generation TEXT COLLATE "C",
  cold_table_uuid TEXT COLLATE "C",
  source_dataset TEXT COLLATE "C",
  source_table TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  record_id TEXT COLLATE "C",
  object_key TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL,
  bucket_start_at BIGINT,
  bucket_end_at BIGINT,
  shard TEXT COLLATE "C",
  bucket BIGINT,
  chunk_id TEXT COLLATE "C",
  chunk_count BIGINT,
  record_count BIGINT NOT NULL DEFAULT 0,
  byte_count BIGINT NOT NULL DEFAULT 0,
  page_ordinal BIGINT,
  checksum_sha256 TEXT COLLATE "C",
  payload_hmac TEXT COLLATE "C",
  compression TEXT,
  encryption_scope TEXT,
  key_version BIGINT,
  first_event_at BIGINT,
  last_event_at BIGINT,
  max_expires_at BIGINT,
  never_expires BIGINT CHECK (never_expires IS NULL OR never_expires IN (0, 1)),
  finalized BIGINT NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  attempt_count BIGINT NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  last_error_code TEXT COLLATE "C",
  backup_seen_at BIGINT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  committed_at BIGINT,
  deleted_at BIGINT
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

-- 43. Log chunk record index
CREATE TABLE log_chunk_record_index (
  index_kind TEXT COLLATE "C" NOT NULL DEFAULT 'log_record'
    CHECK (index_kind IN ('log_record', 'sensitive_detail')),
  tenant_key TEXT COLLATE "C" NOT NULL,
  log_type TEXT COLLATE "C" NOT NULL,
  plane TEXT COLLATE "C" NOT NULL,
  record_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C",
  object_class TEXT COLLATE "C",
  surface TEXT,
  object_catalog_id TEXT COLLATE "C" NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'object_storage',
  bucket_binding TEXT COLLATE "C",
  object_key TEXT COLLATE "C",
  content_encoding TEXT,
  chunk_id TEXT COLLATE "C",
  line_number BIGINT,
  block_offset BIGINT,
  block_length BIGINT,
  record_offset BIGINT,
  record_length BIGINT,
  key_version BIGINT,
  checksum_sha256 TEXT COLLATE "C",
  event_at BIGINT NOT NULL,
  index_profile TEXT,
  indexed_fields TEXT,
  status TEXT COLLATE "C" NOT NULL CHECK (status IN ('pending', 'committed', 'deleted')),
  created_at BIGINT NOT NULL,
  deleted_at BIGINT,
  PRIMARY KEY (index_kind, tenant_key, log_type, plane, record_id)
);

CREATE UNIQUE INDEX ux_log_chunk_record_index_sensitive_catalog
  ON log_chunk_record_index(record_id)
  WHERE index_kind = 'sensitive_detail';
CREATE INDEX idx_log_chunk_record_index_event
  ON log_chunk_record_index(index_kind, tenant_key, log_type, plane, status, event_at);
CREATE INDEX idx_log_chunk_record_index_catalog
  ON log_chunk_record_index(object_catalog_id);

-- 44. Log Iceberg outbox
CREATE TABLE log_iceberg_outbox (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  publication_id TEXT COLLATE "C" REFERENCES log_object_catalog(id),
  tenant_id TEXT COLLATE "C" NOT NULL,
  storage_generation TEXT COLLATE "C" NOT NULL,
  source_dataset TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C",
  payload_hmac TEXT COLLATE "C" NOT NULL CHECK (length(payload_hmac) = 64),
  payload_key TEXT COLLATE "C" NOT NULL,
  payload_digest TEXT COLLATE "C" CHECK (payload_digest IS NULL OR length(payload_digest) = 64),
  payload_bytes BIGINT CHECK (payload_bytes IS NULL OR payload_bytes BETWEEN 1 AND 4194304),
  expires_at BIGINT CHECK (expires_at IS NULL OR expires_at >= 0),
  state TEXT COLLATE "C" NOT NULL
    CHECK (state IN ('preparing', 'pending', 'queued', 'ingested', 'erased')),
  payload_erased_at BIGINT CHECK (payload_erased_at IS NULL OR payload_erased_at >= 0),
  stream_obligation_at BIGINT CHECK (stream_obligation_at IS NULL OR stream_obligation_at >= 0),
  stream_attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (stream_attempt_count >= 0),
  stream_observed_count BIGINT NOT NULL DEFAULT 0 CHECK (stream_observed_count >= 0),
  stream_acknowledged_at BIGINT CHECK (stream_acknowledged_at IS NULL OR stream_acknowledged_at >= 0),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  last_error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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

-- 45. Log Iceberg records
CREATE TABLE log_iceberg_records (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'record'
    CHECK (record_kind IN ('record', 'event_receipt', 'sign_in_attempt_receipt')),
  publication_id TEXT COLLATE "C" REFERENCES log_object_catalog(id),
  tenant_id TEXT COLLATE "C" NOT NULL,
  tenant_key TEXT COLLATE "C",
  source_dataset TEXT COLLATE "C" NOT NULL DEFAULT 'sign_in_attempt',
  event_id TEXT COLLATE "C",
  storage_generation TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL DEFAULT 'published',
  event_at BIGINT NOT NULL CHECK (event_at >= 0),
  ingested_at BIGINT CHECK (ingested_at IS NULL OR ingested_at >= 0),
  expires_at BIGINT CHECK (expires_at IS NULL OR expires_at >= 0),
  logical_hmac TEXT COLLATE "C" CHECK (logical_hmac IS NULL OR length(logical_hmac) = 64),
  payload_hmac TEXT COLLATE "C" CHECK (payload_hmac IS NULL OR length(payload_hmac) = 64),
  envelope_digest TEXT COLLATE "C" CHECK (envelope_digest IS NULL OR length(envelope_digest) = 64),
  header_json TEXT,
  parts_json TEXT CHECK (parts_json IS NULL OR jsonb_typeof(parts_json::jsonb) = 'array'),
  body_bytes BIGINT,
  part_count BIGINT,
  batch_id TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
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

-- 46. Log Iceberg governance
CREATE TABLE log_iceberg_governance (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  governance_kind TEXT COLLATE "C" NOT NULL CHECK (
    governance_kind IN (
      'subject_erasure',
      'restore_hold',
      'restore_activation',
      'erasure_artifact',
      'retention_artifact'
    )
  ),
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'platform',
  tenant_key TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  parent_id TEXT COLLATE "C",
  table_uuid TEXT COLLATE "C",
  storage_generation TEXT COLLATE "C",
  source_dataset TEXT COLLATE "C",
  subject_id TEXT COLLATE "C",
  payload_hmac TEXT COLLATE "C",
  plan_digest TEXT COLLATE "C",
  path_digest TEXT COLLATE "C",
  object_path TEXT COLLATE "C",
  origin TEXT COLLATE "C",
  owner_identity TEXT COLLATE "C",
  witness_snapshot_id TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL,
  snapshot_id TEXT COLLATE "C",
  scan_cursor_json TEXT,
  mutation_receipt_json TEXT,
  mutation_history_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(mutation_history_json::jsonb) = 'array'),
  removed_count BIGINT NOT NULL DEFAULT 0,
  expires_at BIGINT,
  activated_at BIGINT,
  cleanup_completed_at BIGINT,
  removed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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

-- 47. Logging delivery events & DLQ items
CREATE TABLE logging_delivery_events (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'delivery_event'
    CHECK (record_kind IN ('delivery_event', 'dlq_item')),
  tenant_key TEXT COLLATE "C" NOT NULL,
  destination_id TEXT COLLATE "C",
  log_type TEXT COLLATE "C",
  plane TEXT COLLATE "C",
  payload_type TEXT,
  schema_version BIGINT,
  lane TEXT COLLATE "C" NOT NULL CHECK (lane IN ('critical', 'default', 'bulk')),
  status TEXT COLLATE "C" NOT NULL CHECK (
    status IN ('queued', 'delivered', 'retrying', 'failed', 'dlq', 'open', 'replayed', 'deleted', 'purged')
  ),
  attempt_count BIGINT NOT NULL DEFAULT 0,
  error_class TEXT,
  object_catalog_id TEXT COLLATE "C",
  payload_object_ref TEXT,
  next_retry_at BIGINT,
  metadata TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_logging_delivery_events_tenant_kind
  ON logging_delivery_events(tenant_key, record_kind, status, created_at);
CREATE INDEX idx_logging_delivery_events_retry
  ON logging_delivery_events(record_kind, status, next_retry_at);
CREATE INDEX idx_logging_delivery_events_dest
  ON logging_delivery_events(destination_id, status, created_at)
  WHERE destination_id IS NOT NULL;

-- 48. Logging message jobs
CREATE TABLE logging_message_jobs (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('retry_delivery', 'export_build', 'catalog_repair')),
  status TEXT COLLATE "C" NOT NULL CHECK (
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
  lane TEXT COLLATE "C" NOT NULL CHECK (lane IN ('critical', 'default', 'bulk')),
  criticality TEXT NOT NULL CHECK (criticality IN ('standard', 'critical')),
  priority BIGINT NOT NULL DEFAULT 0,
  tenant_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C",
  topology_type TEXT NOT NULL CHECK (
    topology_type IN ('platform', 'control_plane_d1', 'managed_relational', 'external_db', 'unknown')
  ),
  database_binding_ref TEXT COLLATE "C",
  connection_ref TEXT COLLATE "C",
  topology_snapshot_version BIGINT,
  topology_resolved_at BIGINT,
  scope_type TEXT COLLATE "C" NOT NULL CHECK (scope_type IN ('platform', 'tenant', 'shared')),
  scope_id TEXT COLLATE "C",
  scope_key TEXT COLLATE "C" NOT NULL,
  source_type TEXT CHECK (
    source_type IS NULL OR source_type IN ('dlq_item', 'delivery_event', 'payload_object')
  ),
  source_id TEXT COLLATE "C",
  root_job_id TEXT COLLATE "C",
  parent_job_id TEXT COLLATE "C",
  export_job_id TEXT COLLATE "C",
  depth BIGINT NOT NULL DEFAULT 0,
  payload_object_ref TEXT NOT NULL,
  payload_sha256 TEXT COLLATE "C" NOT NULL,
  payload_type TEXT NOT NULL,
  payload_schema_version BIGINT NOT NULL,
  redacted_summary_json TEXT,
  validation_summary_json TEXT,
  export_builds_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(export_builds_json::jsonb) = 'array'),
  repair_findings_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(repair_findings_json::jsonb) = 'array'),
  idempotency_key TEXT COLLATE "C",
  dedupe_until BIGINT NOT NULL,
  not_before BIGINT,
  attempt_count BIGINT NOT NULL DEFAULT 0,
  max_attempts BIGINT NOT NULL DEFAULT 10,
  attempt_policy_json TEXT,
  claim_token TEXT COLLATE "C",
  claimed_at BIGINT,
  claimed_until BIGINT,
  requested_by TEXT COLLATE "C",
  reason TEXT,
  error_class TEXT,
  last_error TEXT,
  blocked_reason TEXT,
  cancel_requested_at BIGINT,
  cancelled_by TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  completed_at BIGINT,
  expires_at BIGINT
);

CREATE INDEX idx_logging_message_jobs_claim
  ON logging_message_jobs(status, lane, priority, not_before, claimed_until, created_at);
CREATE INDEX idx_logging_message_jobs_tenant
  ON logging_message_jobs(tenant_key, kind, status, created_at);
CREATE INDEX idx_logging_message_jobs_export
  ON logging_message_jobs(export_job_id)
  WHERE export_job_id IS NOT NULL;

-- 49. Logging usage aggregates
CREATE TABLE logging_usage_aggregates (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  aggregate_kind TEXT COLLATE "C" NOT NULL DEFAULT 'usage'
    CHECK (aggregate_kind IN ('usage', 'delivery_bucket', 'quota_evaluation')),
  scope_uniqueness_key TEXT COLLATE "C",
  tenant_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C",
  destination_id TEXT COLLATE "C",
  quota_policy_id TEXT COLLATE "C",
  log_type TEXT COLLATE "C",
  plane TEXT COLLATE "C",
  lane TEXT COLLATE "C" CHECK (lane IS NULL OR lane IN ('critical', 'default', 'bulk')),
  status TEXT COLLATE "C",
  metric_name TEXT COLLATE "C",
  window_kind TEXT COLLATE "C",
  bucket_shard TEXT COLLATE "C",
  window_start_at BIGINT NOT NULL,
  window_end_at BIGINT NOT NULL,
  value BIGINT NOT NULL DEFAULT 0,
  batch_count BIGINT NOT NULL DEFAULT 0,
  record_count BIGINT NOT NULL DEFAULT 0,
  byte_count BIGINT NOT NULL DEFAULT 0,
  attempt_count_sum BIGINT NOT NULL DEFAULT 0,
  soft_limit BIGINT,
  hard_limit BIGINT,
  quota_state TEXT,
  enforcement_action TEXT,
  notification_event_id TEXT COLLATE "C",
  source_table TEXT,
  quota_evaluation_json TEXT,
  metadata_json TEXT,
  first_seen_at BIGINT,
  last_seen_at BIGINT,
  refreshed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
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
-- 50. Canonical built-in seed parity with admin-d1
-- =============================================================================

INSERT INTO admin_roles (
  id, tenant_id, name, display_name, description, permissions_json,
  hierarchy_level, role_type, is_system, created_at, updated_at, inherits_from
) VALUES
  (
    'role_storage_destination_viewer', 'default', 'storage_destination_viewer',
    'Storage Destination Viewer',
    'View tenant storage destinations and usage without credential management privileges.',
    '["admin:storage_destinations:list","admin:storage_destinations:read","admin:storage_destinations:usage:read"]',
    32, 'builtin', 0, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_storage_destination_admin', 'default', 'storage_destination_admin',
    'Storage Destination Admin',
    'Manage tenant storage destinations and allow feature owners to select approved destinations.',
    '["admin:storage_destinations:list","admin:storage_destinations:read","admin:storage_destinations:create","admin:storage_destinations:update","admin:storage_destinations:delete","admin:storage_destinations:credentials:write","admin:storage_destinations:test","admin:storage_destinations:usage:read","admin:diagnostic_logging:destination:select","admin:jobs:destination:select","admin:dr_backup:destination:select"]',
    55, 'builtin', 0, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_platform_database_viewer', 'default', 'platform_database_viewer',
    'Platform Database Viewer',
    'View platform database connections and routing state without changing runtime storage.',
    '["admin:database_connections:list","admin:database_connections:read","admin:database_connections:test","admin:database_routing:read"]',
    60, 'builtin', 0, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_platform_database_admin', 'default', 'platform_database_admin',
    'Platform Database Admin',
    'Manage platform database connections and perform controlled database routing changes.',
    '["admin:database_connections:list","admin:database_connections:read","admin:database_connections:create","admin:database_connections:update","admin:database_connections:delete","admin:database_connections:credentials:write","admin:database_connections:test","admin:database_routing:read","admin:database_routing:write","admin:database_routing:switch","admin:database_routing:rollback"]',
    85, 'builtin', 0, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_ar_super_admin', 'default', 'ar_super_admin',
    'Super Administrator', 'Every tenant and the platform: all permissions',
    '["*"]', 100, 'system', 1, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_ar_tenant_admin', 'default', 'ar_tenant_admin',
    'Tenant Administrator',
    'One tenant: settings, apps, users, support operations, and its admins and roles',
    '["admin:users:*", "admin:sessions:*", "admin:account_support_context:*", "admin:account_legal_holds:*", "admin:account_assurance:*", "admin:clients:*", "admin:scopes:*", "admin:roles:*", "admin:groups:*", "admin:settings:read", "admin:settings:write", "admin:policy:simulate", "admin:policy:rebac:write", "admin:flows:validate", "admin:flows:compile", "admin:flows:publish", "admin:security:*", "admin:ip_allowlist:*", "admin:external_providers:*", "admin:external_token_refresh:*", "admin:directory_auth:*", "admin:saml_attribute_presets:*", "admin:saml_providers:list", "admin:saml_providers:read", "admin:saml_providers:create", "admin:saml_providers:update", "admin:saml_providers:delete", "admin:saml_providers:metadata:import", "admin:saml_providers:metadata:refresh", "admin:saml_providers:signing:publish_next", "admin:saml_providers:signing:promote", "admin:saml_providers:signing:retire_backup", "admin:saml_providers:signing:dr_bundle:export", "admin:saml_providers:signing:dr_bundle:import", "admin:webhooks:*", "admin:vc:*", "admin:auth_config_plans:*", "admin:bulk_plans:*", "admin:machine_access:*", "admin:agent_grants:*", "admin:agent_settings:*", "admin:agent_elevation:reconcile", "admin:agent_task_sets:*", "admin:agent_scope_policies:*", "admin:agent_templates:publish", "admin:agent_baselines:*", "admin:jobs:read", "admin:jobs:write", "admin:jobs:artifact:read", "admin:audit:*", "admin:admin_audit:*", "admin:operational_logs:*", "admin:system_logs:*", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:logging:exports:create", "admin:logging:tenant_overrides:read", "admin:logging:tenant_overrides:update", "admin:admin_logging:overview:read", "admin:admin_logging:coverage:read", "admin:admin_logging:repair:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:email_deliveries:recipient:full:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:support_ops:actions:approve", "admin:support_ops:actions:execute", "admin:approvals:read", "admin:approvals:detail:read", "admin:approvals:write", "admin:approvals:approve", "admin:approvals:grant:issue", "admin:admin_users:read", "admin:admin_users:write", "admin:admin_users:delete", "admin:admin_roles:read", "admin:admin_roles:write", "admin:admin_roles:delete"]',
    80, 'system', 1, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_ar_support', 'default', 'ar_support',
    'Support',
    'Looks up users, unlocks accounts, ends sessions and asks for support operations',
    '["admin:users:read", "admin:users:status:read", "admin:sessions:read", "admin:account_support_context:read", "admin:account_legal_holds:read", "admin:account_assurance:read", "admin:users:unlock", "admin:sessions:revoke", "admin:account_support_context:write", "admin:clients:read", "admin:audit:read", "admin:operational_logs:read", "admin:system_logs:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:cohorts:preview", "admin:support_ops:cohorts:create", "admin:support_ops:actions:request", "admin:support_ops:actions:read", "admin:approvals:read"]',
    40, 'system', 1, 1797021302000, 1797021302000, NULL
  ),
  (
    'role_ar_viewer', 'default', 'ar_viewer',
    'Viewer', 'Read-only access to the Admin console, without secrets',
    '["admin:users:read", "admin:users:status:read", "admin:sessions:read", "admin:account_support_context:read", "admin:account_legal_holds:read", "admin:account_assurance:read", "admin:clients:read", "admin:scopes:read", "admin:roles:read", "admin:groups:read", "admin:settings:read", "admin:security:read", "admin:ip_allowlist:read", "admin:external_providers:read", "admin:external_token_refresh:read", "admin:directory_auth:read", "admin:saml_attribute_presets:read", "admin:saml_providers:list", "admin:saml_providers:read", "admin:webhooks:read", "admin:vc:credential_profiles:read", "admin:auth_config_plans:read", "admin:bulk_plans:read", "admin:agent_grants:read", "admin:agent_settings:read", "admin:agent_task_sets:read", "admin:agent_scope_policies:read", "admin:agent_baselines:read", "admin:jobs:read", "admin:audit:read", "admin:admin_audit:read", "admin:operational_logs:read", "admin:system_logs:read", "admin:logging:overview:read", "admin:logging:delivery_events:read", "admin:admin_logging:overview:read", "admin:email_deliveries:read", "admin:email_deliveries:recipient:masked:read", "admin:support_ops:registry:read", "admin:support_ops:aggregate:read", "admin:support_ops:actions:read", "admin:approvals:read"]',
    20, 'system', 1, 1797021302000, 1797021302000, NULL
  )
ON CONFLICT (id) DO NOTHING;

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
