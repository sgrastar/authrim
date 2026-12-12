-- =============================================================================
-- v0.6.0 Step 2-B/2-C: Consolidate PII Schema (34 -> 11 Tables, 0 Triggers)
-- =============================================================================
-- Target tables (11):
--   1. account_pii_records
--   2. linked_identities
--   3. migration_metadata
--   4. pii_audit_events
--   5. pii_coordination_state
--   6. pii_erasure_tombstones
--   7. pii_event_outbox
--   8. pii_identity_operations
--   9. pii_snapshot_boundaries
--  10. screen_responses
--  11. subject_identifiers
-- =============================================================================

PRAGMA foreign_keys = OFF;

-- Drop retired PII tables (cascading removal of their SQLite triggers & indexes).
DROP TABLE IF EXISTS account_pii_erasure_markers;
DROP TABLE IF EXISTS account_webhook_delivery_fields;
DROP TABLE IF EXISTS account_webhook_outbox;
DROP TABLE IF EXISTS account_webhook_snapshots;
DROP TABLE IF EXISTS authrim_control_plane_shard_metadata;
DROP TABLE IF EXISTS authrim_runtime_probes;
DROP TABLE IF EXISTS external_identifier_unlink_operations;
DROP TABLE IF EXISTS guest_pii_erasure_markers;
DROP TABLE IF EXISTS guest_pii_mutation_epoch;
DROP TABLE IF EXISTS guest_upgrade_operations;
DROP TABLE IF EXISTS identity_identifier_replacement_outbox;
DROP TABLE IF EXISTS identity_identifier_replacement_projections;
DROP TABLE IF EXISTS identity_identifier_replacement_history;
DROP TABLE IF EXISTS identity_identifier_replacement_operations;
DROP TABLE IF EXISTS identity_identifier_replacement_challenges;
DROP TABLE IF EXISTS identity_sensitive_values;
DROP TABLE IF EXISTS pairwise_subject_identifiers;
DROP TABLE IF EXISTS pii_log;
DROP TABLE IF EXISTS pii_log_purge_operations;
DROP TABLE IF EXISTS service_group_write_boundaries;
DROP TABLE IF EXISTS service_group_inputs;
DROP TABLE IF EXISTS tenant_backup_preimages;
DROP TABLE IF EXISTS tenant_backup_restore_targets;
DROP TABLE IF EXISTS tenant_backup_snapshots;
DROP TABLE IF EXISTS tenant_placement_migration_outbox;
DROP TABLE IF EXISTS tenant_placement_migration_captures;
DROP TABLE IF EXISTS user_anonymization_map;
DROP TABLE IF EXISTS users_pii_tombstone;

-- Drop rebuilt PII child tables so they are recreated trigger-free with account_pii_records FKs.
DROP TABLE IF EXISTS linked_identities;
DROP TABLE IF EXISTS screen_responses;
DROP TABLE IF EXISTS subject_identifiers;

-- 1. Account-level PII record & deletion serialization anchor (replaces identity_sensitive_values + account_webhook_snapshots)
CREATE TABLE account_pii_records (
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (
    lifecycle_state IN ('active', 'erasing', 'deleted')
  ),
  email TEXT,
  phone_number TEXT,
  preferred_username TEXT,
  display_name TEXT,
  claims_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(claims_json) AND json_type(claims_json) = 'object'
  ),
  custom_attributes_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(custom_attributes_json) AND json_type(custom_attributes_json) = 'object'
  ),
  webhook_snapshot_json TEXT CHECK (
    webhook_snapshot_json IS NULL OR (
      json_valid(webhook_snapshot_json) AND json_type(webhook_snapshot_json) = 'object'
    )
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, account_id),
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX idx_account_pii_records_subject
  ON account_pii_records(tenant_id, subject_id);
CREATE INDEX idx_account_pii_records_email
  ON account_pii_records(tenant_id, email)
  WHERE email IS NOT NULL;
CREATE INDEX idx_account_pii_records_username
  ON account_pii_records(tenant_id, preferred_username)
  WHERE preferred_username IS NOT NULL;
CREATE INDEX idx_account_pii_records_webhook_snapshots
  ON account_pii_records(tenant_id, user_id)
  WHERE webhook_snapshot_json IS NOT NULL;
CREATE INDEX idx_account_pii_records_reindex
  ON account_pii_records(created_at, account_id)
  WHERE email IS NOT NULL AND lifecycle_state = 'active';
CREATE INDEX idx_account_pii_records_tenant_reindex
  ON account_pii_records(tenant_id, created_at, account_id)
  WHERE email IS NOT NULL AND lifecycle_state = 'active';

-- 2. External IdP linked identities (trigger-free, 1:1 parity with PostgreSQL)
CREATE TABLE linked_identities (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  provisioning_state TEXT NOT NULL DEFAULT 'active' CHECK (
    provisioning_state IN ('pending', 'active')
  ),
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  token_expires_at INTEGER,
  raw_attributes TEXT CHECK (
    raw_attributes IS NULL OR (json_valid(raw_attributes) AND json_type(raw_attributes) = 'object')
  ),
  raw_claims TEXT CHECK (
    raw_claims IS NULL OR (json_valid(raw_claims) AND json_type(raw_claims) = 'object')
  ),
  profile_data TEXT,
  linked_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_login_at INTEGER,
  updated_at INTEGER,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  FOREIGN KEY (tenant_id, account_id) REFERENCES account_pii_records(tenant_id, account_id),
  UNIQUE (tenant_id, provider_id, provider_user_id)
);

CREATE INDEX idx_linked_identities_user
  ON linked_identities(tenant_id, user_id, provisioning_state, linked_at);
CREATE INDEX idx_linked_identities_account
  ON linked_identities(tenant_id, account_id);
CREATE INDEX idx_linked_identities_email
  ON linked_identities(tenant_id, provider_email)
  WHERE provider_email IS NOT NULL;
CREATE INDEX idx_linked_identities_token_expiry
  ON linked_identities(tenant_id, token_expires_at)
  WHERE provisioning_state = 'active' AND token_expires_at IS NOT NULL AND refresh_token_encrypted IS NOT NULL;
CREATE INDEX idx_linked_identities_tenant_reindex
  ON linked_identities(tenant_id, linked_at, id);
CREATE INDEX idx_linked_identities_shard_reindex
  ON linked_identities(linked_at, id);

-- 3. PII audit & identifier replacement history (merges pii_log + identity_identifier_replacement_history)
CREATE TABLE pii_audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('pii_change', 'identifier_replacement')),
  account_id TEXT,
  user_id TEXT,
  anonymized_user_id TEXT,
  operation_id TEXT,
  change_type TEXT,
  affected_fields_json TEXT CHECK (
    affected_fields_json IS NULL OR (
      json_valid(affected_fields_json) AND json_type(affected_fields_json) = 'array'
    )
  ),
  values_catalog_ref TEXT,
  values_encrypted TEXT,
  encryption_key_id TEXT,
  encryption_iv TEXT,
  actor_user_id TEXT,
  actor_type TEXT,
  request_id TEXT,
  legal_basis TEXT,
  consent_reference TEXT,
  retention_until INTEGER,
  old_value_json TEXT CHECK (old_value_json IS NULL OR json_valid(old_value_json)),
  new_value_json TEXT CHECK (new_value_json IS NULL OR json_valid(new_value_json)),
  old_value_sha256 TEXT CHECK (old_value_sha256 IS NULL OR length(old_value_sha256) = 64),
  new_value_sha256 TEXT CHECK (new_value_sha256 IS NULL OR length(new_value_sha256) = 64),
  normalization_version INTEGER CHECK (normalization_version IS NULL OR normalization_version >= 1),
  authority_evidence_json TEXT CHECK (
    authority_evidence_json IS NULL OR (
      json_valid(authority_evidence_json) AND json_type(authority_evidence_json) = 'object'
    )
  ),
  verification_evidence_json TEXT CHECK (
    verification_evidence_json IS NULL OR (
      json_valid(verification_evidence_json) AND json_type(verification_evidence_json) = 'object'
    )
  ),
  raw_values_erased_at INTEGER,
  created_at INTEGER NOT NULL,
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
  ON pii_audit_events(operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_tenant_created
  ON pii_audit_events(tenant_id, event_kind, created_at, id);
CREATE INDEX idx_pii_audit_events_tenant_user
  ON pii_audit_events(tenant_id, user_id, created_at)
  WHERE user_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_tenant_account
  ON pii_audit_events(tenant_id, account_id, event_kind)
  WHERE account_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_anon_user
  ON pii_audit_events(tenant_id, anonymized_user_id, created_at)
  WHERE anonymized_user_id IS NOT NULL;
CREATE INDEX idx_pii_audit_events_retention
  ON pii_audit_events(retention_until, created_at, id)
  WHERE retention_until IS NOT NULL;
CREATE INDEX idx_pii_audit_events_request_id
  ON pii_audit_events(tenant_id, request_id)
  WHERE request_id IS NOT NULL;

-- 4. PII coordination state (merges shard_metadata + runtime_probes + guest_pii_mutation_epoch + pii_log_purge_operations)
CREATE TABLE pii_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  state_key TEXT NOT NULL,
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

CREATE INDEX idx_pii_coordination_state_cursor
  ON pii_coordination_state(scope_id, namespace, updated_at, state_key);

INSERT INTO pii_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, updated_at
) VALUES ('__shard__', 'guest_mutation_epoch', 'singleton', 0, 0)
ON CONFLICT (scope_id, namespace, state_key) DO NOTHING;

-- 5. PII erasure tombstones & anonymization mappings (merges users_pii_tombstone + user_anonymization_map + account/guest erasure markers)
CREATE TABLE pii_erasure_tombstones (
  tenant_id TEXT NOT NULL,
  erasure_kind TEXT NOT NULL CHECK (
    erasure_kind IN ('anonymization_map', 'tombstone', 'account_marker', 'guest_marker')
  ),
  record_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  account_id TEXT,
  anonymized_user_id TEXT,
  email_blind_index TEXT,
  deleted_at INTEGER,
  deleted_by TEXT,
  deletion_reason TEXT,
  retention_until INTEGER,
  deletion_metadata_json TEXT CHECK (
    deletion_metadata_json IS NULL OR (
      json_valid(deletion_metadata_json) AND json_type(deletion_metadata_json) = 'object'
    )
  ),
  erasure_state TEXT CHECK (erasure_state IS NULL OR erasure_state IN ('erasing', 'deleted')),
  account_route_generation INTEGER CHECK (
    account_route_generation IS NULL OR account_route_generation >= 1
  ),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  operation_id TEXT,
  boundary_id TEXT,
  source_started_at_ms INTEGER,
  permit_table TEXT,
  permit_keys_json TEXT CHECK (
    permit_keys_json IS NULL OR (
      json_valid(permit_keys_json) AND json_type(permit_keys_json) = 'array'
    )
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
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
  ON pii_erasure_tombstones(tenant_id, anonymized_user_id)
  WHERE erasure_kind = 'anonymization_map' AND anonymized_user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_erasure_tombstones_guest_account
  ON pii_erasure_tombstones(tenant_id, account_id)
  WHERE erasure_kind = 'guest_marker' AND account_id IS NOT NULL;
CREATE INDEX idx_pii_erasure_tombstones_email
  ON pii_erasure_tombstones(tenant_id, email_blind_index, retention_until, deleted_at)
  WHERE erasure_kind = 'tombstone' AND email_blind_index IS NOT NULL;
CREATE INDEX idx_pii_erasure_tombstones_retention
  ON pii_erasure_tombstones(tenant_id, retention_until)
  WHERE erasure_kind = 'tombstone';
CREATE INDEX idx_pii_erasure_tombstones_recent
  ON pii_erasure_tombstones(tenant_id, deleted_at)
  WHERE erasure_kind = 'tombstone';
CREATE INDEX idx_pii_erasure_tombstones_user_fences
  ON pii_erasure_tombstones(tenant_id, user_id, erasure_kind);

-- 6. PII transactional event outbox (merges account_webhook_outbox + delivery_fields + identifier_replacement_outbox + tenant_placement_migration_outbox)
CREATE TABLE pii_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  topic TEXT NOT NULL CHECK (
    topic IN (
      'account.webhook',
      'account.webhook.delivery_pin',
      'identifier.replacement',
      'tenant.placement_migration'
    )
  ),
  partition_key TEXT NOT NULL,
  sequence_no INTEGER,
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND json_type(payload_json) = 'object'
  ),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'retry', 'delivered', 'blocked', 'dead_lettered')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lock_owner TEXT,
  lock_expires_at INTEGER,
  last_error TEXT,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_pii_event_outbox_dispatch
  ON pii_event_outbox(topic, status, next_attempt_at, lock_expires_at, created_at, id);
CREATE INDEX idx_pii_event_outbox_tenant_dispatch
  ON pii_event_outbox(tenant_id, topic, status, next_attempt_at, created_at, id);
CREATE UNIQUE INDEX idx_pii_event_outbox_replacement_op
  ON pii_event_outbox(partition_key)
  WHERE topic = 'identifier.replacement';
CREATE INDEX idx_pii_event_outbox_placement_seq
  ON pii_event_outbox(partition_key, status, sequence_no)
  WHERE topic = 'tenant.placement_migration';
CREATE INDEX idx_pii_event_outbox_cleanup
  ON pii_event_outbox(tenant_id, topic, delivered_at)
  WHERE delivered_at IS NOT NULL;

-- 7. PII identity operations (merges identifier_replacement_operations + challenges + projections + external_identifier_unlink + guest_upgrade)
CREATE TABLE pii_identity_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK (
    operation_kind IN (
      'identifier_challenge',
      'identifier_replacement',
      'external_unlink',
      'guest_upgrade'
    )
  ),
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  identifier_kind TEXT,
  authority TEXT,
  operation_mode TEXT,
  idempotency_key_sha256 TEXT,
  request_fingerprint_sha256 TEXT,
  challenge_id TEXT,
  outbox_id TEXT,
  client_id TEXT,
  initiating_session_ref TEXT,
  value_sha256 TEXT,
  issuer_sha256 TEXT,
  subject_sha256 TEXT,
  challenge_verifier TEXT,
  raw_payload_json TEXT CHECK (raw_payload_json IS NULL OR json_valid(raw_payload_json)),
  projections_json TEXT CHECK (projections_json IS NULL OR json_valid(projections_json)),
  raw_values_erased_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  attempt_limit INTEGER,
  next_attempt_at INTEGER,
  expires_at INTEGER,
  consumed_at INTEGER,
  recent_reauth_verified_at INTEGER,
  authoritative_switched_at INTEGER,
  completed_at INTEGER,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0)
);

CREATE UNIQUE INDEX idx_pii_identity_ops_idempotency
  ON pii_identity_operations(tenant_id, operation_kind, authority, idempotency_key_sha256)
  WHERE idempotency_key_sha256 IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_identity_ops_active_replacement
  ON pii_identity_operations(tenant_id, account_id, identifier_kind)
  WHERE operation_kind = 'identifier_replacement' AND state NOT IN ('completed', 'canceled');
CREATE UNIQUE INDEX idx_pii_identity_ops_outbox
  ON pii_identity_operations(outbox_id)
  WHERE outbox_id IS NOT NULL;
CREATE INDEX idx_pii_identity_ops_challenge_lookup
  ON pii_identity_operations(tenant_id, account_id, challenge_id)
  WHERE challenge_id IS NOT NULL;
CREATE INDEX idx_pii_identity_ops_unlink_subject
  ON pii_identity_operations(tenant_id, account_id, issuer_sha256, subject_sha256, created_at, operation_id)
  WHERE operation_kind = 'external_unlink';
CREATE INDEX idx_pii_identity_ops_due
  ON pii_identity_operations(operation_kind, state, next_attempt_at, lease_expires_at, created_at);
CREATE INDEX idx_pii_identity_ops_account
  ON pii_identity_operations(tenant_id, user_id, operation_kind, created_at, operation_id);
CREATE INDEX idx_pii_identity_ops_expiry
  ON pii_identity_operations(tenant_id, operation_kind, expires_at)
  WHERE expires_at IS NOT NULL;

-- 8. PII snapshot & placement boundaries (merges tenant_backup_snapshots + preimages + restore_targets + tenant_placement_migration_captures)
CREATE TABLE pii_snapshot_boundaries (
  boundary_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  boundary_kind TEXT NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock INTEGER NOT NULL,
  operation_id TEXT,
  resource_id TEXT,
  tenant_key TEXT,
  exclusive_lock_key TEXT CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_pii_snapshot_boundaries_exclusive_restore
  ON pii_snapshot_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_pii_snapshot_boundaries_active_placement
  ON pii_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_pii_snapshot_boundaries_tenant
  ON pii_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);

-- 9. Screen responses (trigger-free, FK to account_pii_records)
CREATE TABLE screen_responses (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  screen_id TEXT NOT NULL,
  screen_key TEXT NOT NULL,
  flow_id TEXT,
  flow_version_id TEXT,
  interaction_id TEXT,
  step_id TEXT,
  answers_json TEXT NOT NULL CHECK (
    json_valid(answers_json) AND json_type(answers_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  FOREIGN KEY (tenant_id, account_id) REFERENCES account_pii_records(tenant_id, account_id)
);

CREATE INDEX idx_screen_responses_screen
  ON screen_responses(tenant_id, screen_id, created_at, id);
CREATE INDEX idx_screen_responses_user
  ON screen_responses(tenant_id, user_id, created_at, id);
CREATE INDEX idx_screen_responses_account
  ON screen_responses(tenant_id, account_id);

-- 10. Subject identifiers (absorbs pairwise_subject_identifiers, FK to account_pii_records)
CREATE TABLE subject_identifiers (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  identifier_kind TEXT NOT NULL DEFAULT 'outbound' CHECK (
    identifier_kind IN ('public', 'email', 'phone', 'outbound', 'pairwise')
  ),
  identifier_type TEXT NOT NULL,
  identifier_value TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  verified_at INTEGER,
  verification_method TEXT,
  destination_type TEXT NOT NULL DEFAULT 'global',
  destination_id TEXT NOT NULL DEFAULT 'default',
  client_id TEXT,
  sector_identifier TEXT,
  identifier_value_hash TEXT,
  identifier_storage_ref TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (
    lifecycle_state IN ('active', 'inactive', 'deleted')
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
  CHECK (identifier_kind <> 'pairwise' OR sector_identifier IS NOT NULL),
  FOREIGN KEY (tenant_id, account_id) REFERENCES account_pii_records(tenant_id, account_id),
  UNIQUE (tenant_id, identifier_type, identifier_value)
);

CREATE UNIQUE INDEX idx_subject_identifiers_pairwise_sector
  ON subject_identifiers(tenant_id, user_id, sector_identifier)
  WHERE identifier_kind = 'pairwise';
CREATE INDEX idx_subject_identifiers_account
  ON subject_identifiers(tenant_id, account_id);
CREATE INDEX idx_subject_identifiers_subject_dest
  ON subject_identifiers(tenant_id, subject_id, destination_type, destination_id, lifecycle_state, is_primary, created_at);
CREATE INDEX idx_subject_identifiers_hash
  ON subject_identifiers(tenant_id, identifier_type, identifier_value_hash, lifecycle_state)
  WHERE identifier_value_hash IS NOT NULL;

PRAGMA foreign_keys = ON;
