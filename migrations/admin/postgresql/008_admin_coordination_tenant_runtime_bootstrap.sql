-- =============================================================================
-- Allow namespace 'tenant_runtime_bootstrap' in admin_coordination_state
-- =============================================================================
-- Rows of this namespace record how far a new environment's tenant runtime has been
-- prepared (scope_id = tenant id): one 'phase' row, plus 'config_kv:<key>' rows holding
-- configuration documents the tenant runtime serves as its configuration store. Only
-- environment maintenance writes them; they belong to the environment and are never
-- exported or restored with a tenant.
-- The namespace CHECK is named admin_coordination_state_namespace_check (see 007).
-- Replace it under the same name; every other constraint and index stays as it is.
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
      'account_identifier_write',
      'tenant_runtime_bootstrap'
    )
  );
