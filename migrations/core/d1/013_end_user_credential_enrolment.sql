-- =============================================================================
-- Allow namespace 'end_user_credential_enrolment' in core_coordination_state
-- =============================================================================
-- One row per end user holds the single-use passkey enrolment link an administrator
-- issued for that user: scope_id = tenant id, state_key = 'user:' || user id.
-- epoch_or_version is the link version and the compare-and-swap column; status is
-- 'issued', 'consumed' or 'revoked' (enforced by the CHECK below).
-- SQLite cannot alter a CHECK in place: rebuild the table, preserving every column,
-- constraint, index and row. The table is re-created under its own name (rows parked
-- in a holding table) instead of renamed into place: a rename makes SQLite re-check
-- every trigger that names the table, and the temporary tenant placement capture
-- triggers on other tables do name it.
-- =============================================================================

CREATE TABLE "__authrim_hold_core_coordination_state" AS
SELECT scope_id, namespace, state_key, status, epoch_or_version, fencing_token, correlation_id,
   value_json, lease_owner, lease_expires_at, expires_at, created_at, updated_at
  FROM core_coordination_state;
DROP TABLE core_coordination_state;
CREATE TABLE core_coordination_state (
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
  PRIMARY KEY (scope_id, namespace, state_key),
  CONSTRAINT core_coordination_state_enrolment_status_check CHECK (
    namespace <> 'end_user_credential_enrolment'
    OR (status IS NOT NULL AND status IN ('issued', 'consumed', 'revoked'))
  )
);
INSERT INTO core_coordination_state
  (scope_id, namespace, state_key, status, epoch_or_version, fencing_token, correlation_id,
   value_json, lease_owner, lease_expires_at, expires_at, created_at, updated_at)
SELECT scope_id, namespace, state_key, status, epoch_or_version, fencing_token, correlation_id,
   value_json, lease_owner, lease_expires_at, expires_at, created_at, updated_at
  FROM "__authrim_hold_core_coordination_state";
DROP TABLE "__authrim_hold_core_coordination_state";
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
