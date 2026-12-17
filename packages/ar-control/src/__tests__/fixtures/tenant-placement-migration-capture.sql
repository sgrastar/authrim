-- Test fixture for tenant-placement capture behavior.
-- This is intentionally outside migrations/: pre-1.0 release history is semantically consolidated.

CREATE TABLE IF NOT EXISTS core_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN ('shard_metadata', 'schema_metadata', 'runtime_probe', 'guest_mutation_epoch', 'dynamic_group_epoch', 'policy_rules_version', 'refresh_token_shard_config', 'profile_registry', 'did_document_cache', 'consent_retention_permit', 'directory_release_advisory', 'tenant_placement_capture', 'migration_state', 'key_manager_state', 'end_user_credential_enrolment')),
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_core_coordination_one_active_capture
  ON core_coordination_state(scope_id, namespace)
  WHERE namespace = 'tenant_placement_capture' AND status IN ('capturing', 'write_fenced', 'cutover_committed');

CREATE TABLE IF NOT EXISTS core_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  outbox_kind TEXT NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration', 'credential_revocation')),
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
