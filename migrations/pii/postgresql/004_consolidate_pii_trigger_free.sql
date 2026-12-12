-- =============================================================================
-- v0.6.0 Step 2-B/2-C: Consolidate PII Schema (PostgreSQL 1:1 Parity, 11 Tables, 0 Triggers)
-- =============================================================================

-- Drop all legacy PII triggers and PL/pgSQL trigger functions.
DROP TRIGGER IF EXISTS sg_identity_sensitive_values_delete ON public.identity_sensitive_values;
DROP TRIGGER IF EXISTS sg_identity_sensitive_values_insert ON public.identity_sensitive_values;
DROP TRIGGER IF EXISTS sg_identity_sensitive_values_update ON public.identity_sensitive_values;
DROP TRIGGER IF EXISTS sg_write_boundary_delete ON public.service_group_write_boundaries;
DROP TRIGGER IF EXISTS sg_write_boundary_insert ON public.service_group_write_boundaries;
DROP TRIGGER IF EXISTS trg_guest_pii_epoch_immutable ON public.guest_pii_mutation_epoch;
DROP TRIGGER IF EXISTS trg_guest_pii_epoch_no_replace ON public.guest_pii_mutation_epoch;
DROP TRIGGER IF EXISTS trg_guest_pii_guest_upgrade_operations ON public.guest_upgrade_operations;
DROP TRIGGER IF EXISTS trg_guest_pii_identity_sensitive_values ON public.identity_sensitive_values;
DROP TRIGGER IF EXISTS trg_guest_pii_linked_identities ON public.linked_identities;
DROP TRIGGER IF EXISTS trg_guest_pii_marker_guard ON public.guest_pii_erasure_markers;
DROP TRIGGER IF EXISTS trg_guest_pii_pairwise_subject_identifiers ON public.pairwise_subject_identifiers;
DROP TRIGGER IF EXISTS trg_guest_pii_subject_identifiers ON public.subject_identifiers;
DROP TRIGGER IF EXISTS trg_account_pii_erasure_guard ON public.screen_responses;
DROP TRIGGER IF EXISTS trg_account_pii_erasure_guard ON public.pairwise_subject_identifiers;
DROP TRIGGER IF EXISTS trg_account_pii_erasure_guard ON public.subject_identifiers;
DROP TRIGGER IF EXISTS trg_account_pii_erasure_guard ON public.linked_identities;
DROP TRIGGER IF EXISTS trg_account_pii_erasure_guard ON public.identity_sensitive_values;

DROP FUNCTION IF EXISTS public.authrim_account_pii_erasure_guard();
DROP FUNCTION IF EXISTS public.authrim_guest_pii_epoch_guard();
DROP FUNCTION IF EXISTS public.authrim_guest_pii_epoch_insert_guard();
DROP FUNCTION IF EXISTS public.authrim_guest_pii_marker_guard();
DROP FUNCTION IF EXISTS public.authrim_guest_pii_source_guard();
DROP FUNCTION IF EXISTS public.sg_identity_sensitive_values_delete_fn();
DROP FUNCTION IF EXISTS public.sg_identity_sensitive_values_insert_fn();
DROP FUNCTION IF EXISTS public.sg_identity_sensitive_values_update_fn();
DROP FUNCTION IF EXISTS public.sg_write_boundary_delete_fn();
DROP FUNCTION IF EXISTS public.sg_write_boundary_insert_fn();

-- Drop retired PII tables and rebuild kept tables for 1:1 parity.
DROP TABLE IF EXISTS public.account_pii_erasure_markers;
DROP TABLE IF EXISTS public.account_webhook_delivery_fields;
DROP TABLE IF EXISTS public.account_webhook_outbox;
DROP TABLE IF EXISTS public.account_webhook_snapshots;
DROP TABLE IF EXISTS public.guest_pii_erasure_markers;
DROP TABLE IF EXISTS public.guest_pii_mutation_epoch;
DROP TABLE IF EXISTS public.guest_upgrade_operations;
DROP TABLE IF EXISTS public.identity_sensitive_values;
DROP TABLE IF EXISTS public.pairwise_subject_identifiers;
DROP TABLE IF EXISTS public.pii_log_purge_operations;
DROP TABLE IF EXISTS public.schema_migrations;
DROP TABLE IF EXISTS public.service_group_inputs;
DROP TABLE IF EXISTS public.service_group_write_boundaries;
DROP TABLE IF EXISTS public.users_pii_tombstone;

DROP TABLE IF EXISTS public.linked_identities;
DROP TABLE IF EXISTS public.screen_responses;
DROP TABLE IF EXISTS public.subject_identifiers;

-- 0. Migration metadata (1:1 parity with pii-d1)
CREATE TABLE IF NOT EXISTS public.migration_metadata (
  id TEXT COLLATE "C" PRIMARY KEY DEFAULT 'global' NOT NULL,
  current_version BIGINT NOT NULL DEFAULT 0,
  last_migration_at BIGINT,
  environment TEXT DEFAULT 'development',
  metadata_json TEXT
);

-- 1. Account-level PII record & deletion serialization anchor
CREATE TABLE public.account_pii_records (
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (
    lifecycle_state IN ('active', 'erasing', 'deleted')
  ),
  email TEXT,
  phone_number TEXT,
  preferred_username TEXT,
  display_name TEXT,
  claims_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(claims_json::jsonb) = 'object'
  ),
  custom_attributes_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(custom_attributes_json::jsonb) = 'object'
  ),
  webhook_snapshot_json TEXT CHECK (
    webhook_snapshot_json IS NULL OR jsonb_typeof(webhook_snapshot_json::jsonb) = 'object'
  ),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, account_id),
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX idx_account_pii_records_subject
  ON public.account_pii_records(tenant_id, subject_id);
CREATE INDEX idx_account_pii_records_email
  ON public.account_pii_records(tenant_id, email)
  WHERE email IS NOT NULL;
CREATE INDEX idx_account_pii_records_username
  ON public.account_pii_records(tenant_id, preferred_username)
  WHERE preferred_username IS NOT NULL;
CREATE INDEX idx_account_pii_records_webhook_snapshots
  ON public.account_pii_records(tenant_id, user_id)
  WHERE webhook_snapshot_json IS NOT NULL;
CREATE INDEX idx_account_pii_records_reindex
  ON public.account_pii_records(created_at, account_id)
  WHERE email IS NOT NULL AND lifecycle_state = 'active';
CREATE INDEX idx_account_pii_records_tenant_reindex
  ON public.account_pii_records(tenant_id, created_at, account_id)
  WHERE email IS NOT NULL AND lifecycle_state = 'active';

-- 2. External IdP linked identities (trigger-free, BIGINT 0/1 booleans, TEXT JSON/ciphertext)
CREATE TABLE public.linked_identities (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  account_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  provider_id TEXT COLLATE "C" NOT NULL,
  provider_user_id TEXT COLLATE "C" NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  email_verified BIGINT NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  provisioning_state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (
    provisioning_state IN ('pending', 'active')
  ),
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  token_expires_at BIGINT,
  raw_attributes TEXT CHECK (
    raw_attributes IS NULL OR jsonb_typeof(raw_attributes::jsonb) = 'object'
  ),
  raw_claims TEXT CHECK (
    raw_claims IS NULL OR jsonb_typeof(raw_claims::jsonb) = 'object'
  ),
  profile_data TEXT,
  linked_at BIGINT NOT NULL,
  last_used_at BIGINT,
  last_login_at BIGINT,
  updated_at BIGINT,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  FOREIGN KEY (tenant_id, account_id) REFERENCES public.account_pii_records(tenant_id, account_id),
  UNIQUE (tenant_id, provider_id, provider_user_id)
);

CREATE INDEX idx_linked_identities_user
  ON public.linked_identities(tenant_id, user_id, provisioning_state, linked_at);
CREATE INDEX idx_linked_identities_account
  ON public.linked_identities(tenant_id, account_id);
CREATE INDEX idx_linked_identities_email
  ON public.linked_identities(tenant_id, provider_email)
  WHERE provider_email IS NOT NULL;
CREATE INDEX idx_linked_identities_token_expiry
  ON public.linked_identities(tenant_id, token_expires_at)
  WHERE provisioning_state = 'active' AND token_expires_at IS NOT NULL AND refresh_token_encrypted IS NOT NULL;
CREATE INDEX idx_linked_identities_tenant_reindex
  ON public.linked_identities(tenant_id, linked_at, id);
CREATE INDEX idx_linked_identities_shard_reindex
  ON public.linked_identities(linked_at, id);

-- 3. PII audit & identifier replacement history
CREATE TABLE public.pii_audit_events (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  event_kind TEXT COLLATE "C" NOT NULL CHECK (event_kind IN ('pii_change', 'identifier_replacement')),
  account_id TEXT COLLATE "C",
  user_id TEXT COLLATE "C",
  anonymized_user_id TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  change_type TEXT COLLATE "C",
  affected_fields_json TEXT CHECK (
    affected_fields_json IS NULL OR jsonb_typeof(affected_fields_json::jsonb) = 'array'
  ),
  values_catalog_ref TEXT COLLATE "C",
  values_encrypted TEXT,
  encryption_key_id TEXT COLLATE "C",
  encryption_iv TEXT COLLATE "C",
  actor_user_id TEXT COLLATE "C",
  actor_type TEXT COLLATE "C",
  request_id TEXT COLLATE "C",
  legal_basis TEXT COLLATE "C",
  consent_reference TEXT COLLATE "C",
  retention_until BIGINT,
  old_value_json TEXT CHECK (old_value_json IS NULL OR jsonb_typeof(old_value_json::jsonb) IS NOT NULL),
  new_value_json TEXT CHECK (new_value_json IS NULL OR jsonb_typeof(new_value_json::jsonb) IS NOT NULL),
  old_value_sha256 TEXT COLLATE "C" CHECK (old_value_sha256 IS NULL OR length(old_value_sha256) = 64),
  new_value_sha256 TEXT COLLATE "C" CHECK (new_value_sha256 IS NULL OR length(new_value_sha256) = 64),
  normalization_version BIGINT CHECK (normalization_version IS NULL OR normalization_version >= 1),
  authority_evidence_json TEXT CHECK (
    authority_evidence_json IS NULL OR jsonb_typeof(authority_evidence_json::jsonb) = 'object'
  ),
  verification_evidence_json TEXT CHECK (
    verification_evidence_json IS NULL OR jsonb_typeof(verification_evidence_json::jsonb) = 'object'
  ),
  raw_values_erased_at BIGINT,
  created_at BIGINT NOT NULL,
  CHECK (
    (
      event_kind = 'pii_change'
      AND user_id IS NOT NULL
      AND anonymized_user_id IS NOT NULL
      AND change_type IS NOT NULL
      AND affected_fields_json IS NOT NULL
      AND encryption_key_id IS NOT NULL
      AND encryption_iv IS NOT NULL
      AND actor_type IS NOT NULL
      AND retention_until IS NOT NULL
    ) OR (
      event_kind = 'identifier_replacement'
      AND operation_id IS NOT NULL
      AND account_id IS NOT NULL
      AND old_value_sha256 IS NOT NULL
      AND new_value_sha256 IS NOT NULL
      AND old_value_sha256 <> new_value_sha256
      AND normalization_version IS NOT NULL
      AND actor_user_id IS NOT NULL
      AND authority_evidence_json IS NOT NULL
      AND verification_evidence_json IS NOT NULL
      AND (
        (raw_values_erased_at IS NULL AND old_value_json IS NOT NULL AND new_value_json IS NOT NULL)
        OR (raw_values_erased_at IS NOT NULL AND old_value_json IS NULL AND new_value_json IS NULL)
      )
    )
  )
);

CREATE UNIQUE INDEX idx_pii_audit_events_operation
  ON public.pii_audit_events(operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_tenant_created
  ON public.pii_audit_events(tenant_id, event_kind, created_at, id);
CREATE INDEX idx_pii_audit_events_tenant_user
  ON public.pii_audit_events(tenant_id, user_id, created_at)
  WHERE user_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_tenant_account
  ON public.pii_audit_events(tenant_id, account_id, event_kind)
  WHERE account_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_anon_user
  ON public.pii_audit_events(tenant_id, anonymized_user_id, created_at)
  WHERE anonymized_user_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_retention
  ON public.pii_audit_events(retention_until, created_at, id)
  WHERE retention_until IS NOT NULL;
CREATE INDEX idx_pii_audit_events_request_id
  ON public.pii_audit_events(tenant_id, request_id)
  WHERE request_id IS NOT NULL;

-- 4. PII coordination state
CREATE TABLE public.pii_coordination_state (
  scope_id TEXT COLLATE "C" NOT NULL,
  namespace TEXT COLLATE "C" NOT NULL,
  state_key TEXT COLLATE "C" NOT NULL,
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

CREATE INDEX idx_pii_coordination_state_cursor
  ON public.pii_coordination_state(scope_id, namespace, updated_at, state_key);

INSERT INTO public.pii_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, updated_at
) VALUES ('__shard__', 'guest_mutation_epoch', 'singleton', 0, 0)
ON CONFLICT (scope_id, namespace, state_key) DO NOTHING;

-- 5. PII erasure tombstones & anonymization mappings
CREATE TABLE public.pii_erasure_tombstones (
  tenant_id TEXT COLLATE "C" NOT NULL,
  erasure_kind TEXT COLLATE "C" NOT NULL CHECK (
    erasure_kind IN ('anonymization_map', 'tombstone', 'account_marker', 'guest_marker')
  ),
  record_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C",
  anonymized_user_id TEXT COLLATE "C",
  email_blind_index TEXT COLLATE "C",
  deleted_at BIGINT,
  deleted_by TEXT COLLATE "C",
  deletion_reason TEXT COLLATE "C",
  retention_until BIGINT,
  deletion_metadata_json TEXT CHECK (
    deletion_metadata_json IS NULL OR jsonb_typeof(deletion_metadata_json::jsonb) = 'object'
  ),
  erasure_state TEXT COLLATE "C" CHECK (
    erasure_state IS NULL OR erasure_state IN ('erasing', 'deleted')
  ),
  account_route_generation BIGINT CHECK (
    account_route_generation IS NULL OR account_route_generation >= 1
  ),
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
  operation_id TEXT COLLATE "C",
  boundary_id TEXT COLLATE "C",
  source_started_at_ms BIGINT,
  permit_table TEXT COLLATE "C",
  permit_keys_json TEXT CHECK (
    permit_keys_json IS NULL OR jsonb_typeof(permit_keys_json::jsonb) = 'array'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, erasure_kind, record_id),
  CHECK (
    (
      erasure_kind = 'anonymization_map'
      AND record_id = user_id
      AND anonymized_user_id IS NOT NULL
      AND retention_until IS NULL
    ) OR (
      erasure_kind = 'tombstone'
      AND deleted_at IS NOT NULL
      AND retention_until IS NOT NULL
      AND anonymized_user_id IS NULL
    ) OR (
      erasure_kind = 'account_marker'
      AND record_id = user_id
      AND erasure_state = 'deleted'
      AND retention_until IS NULL
      AND anonymized_user_id IS NULL
    ) OR (
      erasure_kind = 'guest_marker'
      AND record_id = user_id
      AND account_id IS NOT NULL
      AND account_route_generation IS NOT NULL
      AND erasure_state IN ('erasing', 'deleted')
      AND retention_until IS NULL
      AND anonymized_user_id IS NULL
    )
  )
);

CREATE UNIQUE INDEX idx_pii_erasure_tombstones_anon_id
  ON public.pii_erasure_tombstones(tenant_id, anonymized_user_id)
  WHERE erasure_kind = 'anonymization_map' AND anonymized_user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_erasure_tombstones_guest_account
  ON public.pii_erasure_tombstones(tenant_id, account_id)
  WHERE erasure_kind = 'guest_marker' AND account_id IS NOT NULL;
CREATE INDEX idx_pii_erasure_tombstones_email
  ON public.pii_erasure_tombstones(tenant_id, email_blind_index, retention_until, deleted_at)
  WHERE erasure_kind = 'tombstone' AND email_blind_index IS NOT NULL;
CREATE INDEX idx_pii_erasure_tombstones_retention
  ON public.pii_erasure_tombstones(tenant_id, retention_until)
  WHERE erasure_kind = 'tombstone';
CREATE INDEX idx_pii_erasure_tombstones_recent
  ON public.pii_erasure_tombstones(tenant_id, deleted_at)
  WHERE erasure_kind = 'tombstone';
CREATE INDEX idx_pii_erasure_tombstones_user_fences
  ON public.pii_erasure_tombstones(tenant_id, user_id, erasure_kind);

-- 6. PII transactional event outbox
CREATE TABLE public.pii_event_outbox (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  topic TEXT COLLATE "C" NOT NULL CHECK (
    topic IN (
      'account.webhook',
      'account.webhook.delivery_pin',
      'identifier.replacement',
      'tenant.placement_migration'
    )
  ),
  partition_key TEXT COLLATE "C" NOT NULL,
  sequence_no BIGINT,
  payload_json TEXT NOT NULL CHECK (
    jsonb_typeof(payload_json::jsonb) = 'object'
  ),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'retry', 'delivered', 'blocked', 'dead_lettered')
  ),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  lock_owner TEXT COLLATE "C",
  lock_expires_at BIGINT,
  last_error TEXT,
  delivered_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX idx_pii_event_outbox_dispatch
  ON public.pii_event_outbox(topic, status, next_attempt_at, lock_expires_at, created_at, id);
CREATE INDEX idx_pii_event_outbox_tenant_dispatch
  ON public.pii_event_outbox(tenant_id, topic, status, next_attempt_at, created_at, id);
CREATE UNIQUE INDEX idx_pii_event_outbox_replacement_op
  ON public.pii_event_outbox(partition_key)
  WHERE topic = 'identifier.replacement';
CREATE INDEX idx_pii_event_outbox_placement_seq
  ON public.pii_event_outbox(partition_key, status, sequence_no)
  WHERE topic = 'tenant.placement_migration';
CREATE INDEX idx_pii_event_outbox_cleanup
  ON public.pii_event_outbox(tenant_id, topic, delivered_at)
  WHERE delivered_at IS NOT NULL;

-- 7. PII identity operations
CREATE TABLE public.pii_identity_operations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  operation_kind TEXT COLLATE "C" NOT NULL CHECK (
    operation_kind IN (
      'identifier_challenge',
      'identifier_replacement',
      'external_unlink',
      'guest_upgrade'
    )
  ),
  account_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL,
  identifier_kind TEXT COLLATE "C",
  authority TEXT COLLATE "C",
  operation_mode TEXT COLLATE "C",
  idempotency_key_sha256 TEXT COLLATE "C",
  request_fingerprint_sha256 TEXT COLLATE "C",
  challenge_id TEXT COLLATE "C",
  outbox_id TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  initiating_session_ref TEXT COLLATE "C",
  value_sha256 TEXT COLLATE "C",
  issuer_sha256 TEXT COLLATE "C",
  subject_sha256 TEXT COLLATE "C",
  challenge_verifier TEXT COLLATE "C",
  raw_payload_json TEXT CHECK (
    raw_payload_json IS NULL OR jsonb_typeof(raw_payload_json::jsonb) IS NOT NULL
  ),
  projections_json TEXT CHECK (
    projections_json IS NULL OR jsonb_typeof(projections_json::jsonb) IS NOT NULL
  ),
  raw_values_erased_at BIGINT,
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  attempt_limit BIGINT,
  next_attempt_at BIGINT,
  expires_at BIGINT,
  consumed_at BIGINT,
  recent_reauth_verified_at BIGINT,
  authoritative_switched_at BIGINT,
  completed_at BIGINT,
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0)
);

CREATE UNIQUE INDEX idx_pii_identity_ops_idempotency
  ON public.pii_identity_operations(tenant_id, operation_kind, authority, idempotency_key_sha256)
  WHERE idempotency_key_sha256 IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_identity_ops_active_replacement
  ON public.pii_identity_operations(tenant_id, account_id, identifier_kind)
  WHERE operation_kind = 'identifier_replacement' AND state NOT IN ('completed', 'canceled');
CREATE UNIQUE INDEX idx_pii_identity_ops_outbox
  ON public.pii_identity_operations(outbox_id)
  WHERE outbox_id IS NOT NULL;
CREATE INDEX idx_pii_identity_ops_challenge_lookup
  ON public.pii_identity_operations(tenant_id, account_id, challenge_id)
  WHERE challenge_id IS NOT NULL;
CREATE INDEX idx_pii_identity_ops_unlink_subject
  ON public.pii_identity_operations(tenant_id, account_id, issuer_sha256, subject_sha256, created_at, operation_id)
  WHERE operation_kind = 'external_unlink';
CREATE INDEX idx_pii_identity_ops_due
  ON public.pii_identity_operations(operation_kind, state, next_attempt_at, lease_expires_at, created_at);
CREATE INDEX idx_pii_identity_ops_account
  ON public.pii_identity_operations(tenant_id, user_id, operation_kind, created_at, operation_id);
CREATE INDEX idx_pii_identity_ops_expiry
  ON public.pii_identity_operations(tenant_id, operation_kind, expires_at)
  WHERE expires_at IS NOT NULL;

-- 8. PII snapshot & placement boundaries
CREATE TABLE public.pii_snapshot_boundaries (
  boundary_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  boundary_kind TEXT COLLATE "C" NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT COLLATE "C" NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock BIGINT NOT NULL,
  operation_id TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C",
  exclusive_lock_key TEXT COLLATE "C" CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(metadata_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE UNIQUE INDEX idx_pii_snapshot_boundaries_exclusive_restore
  ON public.pii_snapshot_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_snapshot_boundaries_active_placement
  ON public.pii_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_pii_snapshot_boundaries_tenant
  ON public.pii_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);

-- 9. Screen responses
CREATE TABLE public.screen_responses (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  screen_id TEXT COLLATE "C" NOT NULL,
  screen_key TEXT COLLATE "C" NOT NULL,
  flow_id TEXT COLLATE "C",
  flow_version_id TEXT COLLATE "C",
  interaction_id TEXT COLLATE "C",
  step_id TEXT COLLATE "C",
  answers_json TEXT NOT NULL CHECK (
    jsonb_typeof(answers_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  FOREIGN KEY (tenant_id, account_id) REFERENCES public.account_pii_records(tenant_id, account_id)
);

CREATE INDEX idx_screen_responses_screen
  ON public.screen_responses(tenant_id, screen_id, created_at, id);
CREATE INDEX idx_screen_responses_user
  ON public.screen_responses(tenant_id, user_id, created_at, id);
CREATE INDEX idx_screen_responses_account
  ON public.screen_responses(tenant_id, account_id);

-- 10. Subject identifiers (absorbs pairwise_subject_identifiers)
CREATE TABLE public.subject_identifiers (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  user_id TEXT COLLATE "C" NOT NULL,
  subject_id TEXT COLLATE "C" NOT NULL,
  identifier_kind TEXT COLLATE "C" NOT NULL DEFAULT 'outbound' CHECK (
    identifier_kind IN ('public', 'email', 'phone', 'outbound', 'pairwise')
  ),
  identifier_type TEXT COLLATE "C" NOT NULL,
  identifier_value TEXT COLLATE "C" NOT NULL,
  is_primary BIGINT NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  verified_at BIGINT,
  verification_method TEXT COLLATE "C",
  destination_type TEXT COLLATE "C" NOT NULL DEFAULT 'global',
  destination_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  client_id TEXT COLLATE "C",
  sector_identifier TEXT COLLATE "C",
  identifier_value_hash TEXT COLLATE "C",
  identifier_storage_ref TEXT COLLATE "C",
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (
    lifecycle_state IN ('active', 'inactive', 'deleted')
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  CHECK (identifier_kind <> 'pairwise' OR sector_identifier IS NOT NULL),
  FOREIGN KEY (tenant_id, account_id) REFERENCES public.account_pii_records(tenant_id, account_id),
  UNIQUE (tenant_id, identifier_type, identifier_value)
);

CREATE UNIQUE INDEX idx_subject_identifiers_pairwise_sector
  ON public.subject_identifiers(tenant_id, user_id, sector_identifier)
  WHERE identifier_kind = 'pairwise';
CREATE INDEX idx_subject_identifiers_account
  ON public.subject_identifiers(tenant_id, account_id);
CREATE INDEX idx_subject_identifiers_subject_dest
  ON public.subject_identifiers(tenant_id, subject_id, destination_type, destination_id, lifecycle_state, is_primary, created_at);
CREATE INDEX idx_subject_identifiers_hash
  ON public.subject_identifiers(tenant_id, identifier_type, identifier_value_hash, lifecycle_state)
  WHERE identifier_value_hash IS NOT NULL;
