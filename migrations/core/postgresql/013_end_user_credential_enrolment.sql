-- =============================================================================
-- Allow namespace 'end_user_credential_enrolment' in core_coordination_state
-- =============================================================================
-- One row per end user holds the single-use passkey enrolment link an administrator
-- issued for that user: scope_id = tenant id, state_key = 'user:' || user id.
-- epoch_or_version is the link version and the compare-and-swap column; status is
-- 'issued', 'consumed' or 'revoked' (enforced by the CHECK below).
-- The column CHECK was declared inline, so PostgreSQL named it
-- core_coordination_state_namespace_check. Replace it under the same name.
-- =============================================================================

ALTER TABLE core_coordination_state
  DROP CONSTRAINT IF EXISTS core_coordination_state_namespace_check;

ALTER TABLE core_coordination_state
  ADD CONSTRAINT core_coordination_state_namespace_check CHECK (namespace IN ('shard_metadata', 'schema_metadata', 'runtime_probe', 'guest_mutation_epoch', 'dynamic_group_epoch', 'policy_rules_version', 'refresh_token_shard_config', 'profile_registry', 'did_document_cache', 'consent_retention_permit', 'directory_release_advisory', 'tenant_placement_capture', 'migration_state', 'key_manager_state', 'end_user_credential_enrolment'));

ALTER TABLE core_coordination_state
  ADD CONSTRAINT core_coordination_state_enrolment_status_check CHECK (
    namespace <> 'end_user_credential_enrolment'
    OR (status IS NOT NULL AND status IN ('issued', 'consumed', 'revoked'))
  );
