-- =============================================================================
-- Allow namespace 'account_identifier_write' in admin_coordination_state
-- =============================================================================
-- One row per deleted account bans further writes of its mapped identifiers:
-- scope_id = tenant id, state_key = the account's runtime user id. An identifier import
-- writes an 'open' row first in its batch and deletes it last; the account deletion writes
-- 'banned'. A banned row turns the import's first statement into 'refused', which the
-- status CHECK below rejects, so the whole import batch rolls back.
-- SQLite cannot alter a CHECK in place: rebuild the table, preserving every column,
-- constraint, index and row. The table is re-created under its own name (rows parked in a
-- holding table) instead of renamed into place, as in core/d1/009.
-- =============================================================================

CREATE TABLE "__authrim_hold_admin_coordination_state" AS
SELECT scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json,
   lease_owner, lease_expires_at, updated_at
  FROM admin_coordination_state;
DROP TABLE admin_coordination_state;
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
      'settings_legacy_import',
      'account_identifier_write'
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
  PRIMARY KEY (scope_id, namespace, state_key),
  CONSTRAINT admin_coordination_state_identifier_write_status_check CHECK (
    namespace <> 'account_identifier_write' OR status IN ('open', 'banned')
  )
);
INSERT INTO admin_coordination_state
  (scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json,
   lease_owner, lease_expires_at, updated_at)
SELECT scope_id, namespace, state_key, status, epoch_or_version, correlation_id, value_json,
   lease_owner, lease_expires_at, updated_at
  FROM "__authrim_hold_admin_coordination_state";
DROP TABLE "__authrim_hold_admin_coordination_state";
CREATE INDEX idx_admin_coordination_state_ns_status
  ON admin_coordination_state(namespace, status, updated_at);
CREATE INDEX idx_admin_coordination_state_scope_ns
  ON admin_coordination_state(scope_id, namespace, updated_at, state_key);
CREATE INDEX idx_admin_coordination_state_correlation
  ON admin_coordination_state(correlation_id, status)
  WHERE correlation_id IS NOT NULL;
