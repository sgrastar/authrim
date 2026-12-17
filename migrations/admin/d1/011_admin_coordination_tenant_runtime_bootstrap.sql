-- =============================================================================
-- Allow namespace 'tenant_runtime_bootstrap' in admin_coordination_state
-- =============================================================================
-- Rows of this namespace record how far a new environment's tenant runtime has been
-- prepared (scope_id = tenant id): one 'phase' row, plus 'config_kv:<key>' rows holding
-- configuration documents the tenant runtime serves as its configuration store. Only
-- environment maintenance writes them; they belong to the environment and are never
-- exported or restored with a tenant.
-- SQLite cannot alter a CHECK in place: rebuild the table, preserving every column,
-- constraint, index and row (same holding-table pattern as 010).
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
      'account_identifier_write',
      'tenant_runtime_bootstrap'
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
