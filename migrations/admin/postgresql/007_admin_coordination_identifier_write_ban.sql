-- =============================================================================
-- Allow namespace 'account_identifier_write' in admin_coordination_state
-- =============================================================================
-- One row per deleted account bans further writes of its mapped identifiers:
-- scope_id = tenant id, state_key = the account's runtime user id. An identifier import
-- writes an 'open' row first in its batch and deletes it last; the account deletion writes
-- 'banned'. A banned row turns the import's first statement into 'refused', which the
-- status CHECK below rejects, so the whole import transaction rolls back.
-- The column CHECK was declared inline, so PostgreSQL named it
-- admin_coordination_state_namespace_check. Replace it under the same name.
-- =============================================================================

ALTER TABLE admin_coordination_state
  DROP CONSTRAINT IF EXISTS admin_coordination_state_namespace_check;

ALTER TABLE admin_coordination_state
  ADD CONSTRAINT admin_coordination_state_namespace_check CHECK (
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
  );

ALTER TABLE admin_coordination_state
  ADD CONSTRAINT admin_coordination_state_identifier_write_status_check CHECK (
    namespace <> 'account_identifier_write' OR status IN ('open', 'banned')
  );
