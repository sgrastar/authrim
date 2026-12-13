-- =============================================================================
-- Allow namespace 'key_manager_state' in core_coordination_state
-- =============================================================================
-- One row per tenant holds the sealed (KMS-wrapped) signing-key state on runtimes
-- that do not use the KeyManager Durable Object. epoch_or_version carries the
-- snapshot revision and is the compare-and-swap column.
-- The column CHECK was declared inline, so PostgreSQL named it
-- core_coordination_state_namespace_check. Replace it under the same name.
-- =============================================================================

ALTER TABLE core_coordination_state
  DROP CONSTRAINT IF EXISTS core_coordination_state_namespace_check;

ALTER TABLE core_coordination_state
  ADD CONSTRAINT core_coordination_state_namespace_check CHECK (namespace IN ('shard_metadata', 'schema_metadata', 'runtime_probe', 'guest_mutation_epoch', 'dynamic_group_epoch', 'policy_rules_version', 'refresh_token_shard_config', 'profile_registry', 'did_document_cache', 'consent_retention_permit', 'directory_release_advisory', 'tenant_placement_capture', 'migration_state', 'key_manager_state'));
