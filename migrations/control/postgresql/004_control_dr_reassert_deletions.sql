-- =============================================================================
-- Tenant DR: re-assert restored account deletions before the Lookup reprojection
-- =============================================================================
-- New state 'reasserting_deletions' (between verifying_migrations and
-- reprojecting_lookup), new Lookup stage 'retiring_deleted', and the reassert cursor,
-- count and completion columns. The column CHECKs were declared inline, so PostgreSQL
-- named them <table>_<column>_check. Replace them under the same names.
-- =============================================================================

ALTER TABLE control_disaster_recovery_operations
  DROP CONSTRAINT IF EXISTS control_disaster_recovery_operations_state_check;

ALTER TABLE control_disaster_recovery_operations
  ADD CONSTRAINT control_disaster_recovery_operations_state_check CHECK (
    state IN (
      'fencing', 'awaiting_restore', 'verifying_migrations', 'reasserting_deletions',
      'reprojecting_lookup', 'verifying_bindings', 'ready_for_reopen', 'completed', 'canceled',
      'rolled_back', 'blocked'
    )
  );

ALTER TABLE control_disaster_recovery_operations
  DROP CONSTRAINT IF EXISTS control_disaster_recovery_operations_lookup_reprojection_stage_check;

ALTER TABLE control_disaster_recovery_operations
  ADD CONSTRAINT control_disaster_recovery_operations_lookup_reprojection_stage_check CHECK (
    lookup_reprojection_stage IN (
      'pending', 'purging_existing', 'retiring_deleted', 'projecting_identifiers',
      'projecting_aliases', 'verifying_counts', 'complete'
    )
  );

ALTER TABLE control_disaster_recovery_operations
  ADD COLUMN deletion_reassert_cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(deletion_reassert_cursor_json::jsonb) = 'object');

ALTER TABLE control_disaster_recovery_operations
  ADD COLUMN deletion_reasserted_count BIGINT NOT NULL DEFAULT 0
    CHECK (deletion_reasserted_count >= 0);

ALTER TABLE control_disaster_recovery_operations
  ADD COLUMN deletions_reasserted_at BIGINT;
