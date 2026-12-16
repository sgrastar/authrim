-- =============================================================================
-- Tenant DR: re-assert restored account deletions before the Lookup reprojection
-- =============================================================================
-- A restored tenant re-runs the deletion of every restored deleting/deleted account
-- (state 'reasserting_deletions', between verifying_migrations and reprojecting_lookup),
-- and the Lookup reprojection retires their indexes first (stage 'retiring_deleted').
-- New columns hold the reassert page cursor, the count and the completion time.
-- SQLite cannot alter a CHECK in place: rebuild the table, preserving every column,
-- constraint, index and row, with the rows parked in a holding table (as in core/009).
-- =============================================================================

CREATE TABLE "__authrim_hold_control_disaster_recovery_operations" AS
SELECT operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
   restore_reference, pinned_release_id, pinned_core_manifest_digest, pinned_pii_manifest_digest,
   previous_route_generation, recovery_route_generation, deny_published_generation, state,
   lookup_reprojection_stage, lookup_reprojection_cursor_json, lookup_purged_row_count,
   lookup_projected_row_count, lookup_expected_row_count, targets_json,
   restore_confirm_idempotency_key, reopen_idempotency_key, cancel_idempotency_key, fenced_at,
   restored_at, migration_verified_at, lookup_reprojected_at, binding_smoke_verified_at,
   reopened_at, canceled_at, last_error_code, created_at, updated_at
  FROM control_disaster_recovery_operations;
DROP TABLE control_disaster_recovery_operations;
CREATE TABLE control_disaster_recovery_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  environment_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  isolation_policy TEXT NOT NULL CHECK (isolation_policy = 'tenant_exclusive'),
  disaster_reason TEXT NOT NULL,
  restore_reference TEXT NOT NULL,
  pinned_release_id TEXT NOT NULL,
  pinned_core_manifest_digest TEXT NOT NULL
    CHECK (length(pinned_core_manifest_digest) = 64 AND pinned_core_manifest_digest NOT GLOB '*[^0-9a-f]*'),
  pinned_pii_manifest_digest TEXT NOT NULL
    CHECK (length(pinned_pii_manifest_digest) = 64 AND pinned_pii_manifest_digest NOT GLOB '*[^0-9a-f]*'),
  previous_route_generation INTEGER NOT NULL CHECK (previous_route_generation >= 1),
  recovery_route_generation INTEGER NOT NULL CHECK (recovery_route_generation >= 1),
  deny_published_generation INTEGER,
  state TEXT NOT NULL CHECK (
    state IN (
      'fencing', 'awaiting_restore', 'verifying_migrations', 'reasserting_deletions',
      'reprojecting_lookup',
      'verifying_bindings', 'ready_for_reopen', 'completed', 'canceled',
      'rolled_back', 'blocked'
    )
  ),
  lookup_reprojection_stage TEXT NOT NULL DEFAULT 'pending' CHECK (
    lookup_reprojection_stage IN (
      'pending', 'purging_existing', 'retiring_deleted', 'projecting_identifiers',
      'projecting_aliases', 'verifying_counts', 'complete'
    )
  ),
  lookup_reprojection_cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(lookup_reprojection_cursor_json) AND json_type(lookup_reprojection_cursor_json) = 'object'),
  lookup_purged_row_count INTEGER NOT NULL DEFAULT 0 CHECK (lookup_purged_row_count >= 0),
  lookup_projected_row_count INTEGER NOT NULL DEFAULT 0 CHECK (lookup_projected_row_count >= 0),
  lookup_expected_row_count INTEGER CHECK (lookup_expected_row_count IS NULL OR lookup_expected_row_count >= 0),
  targets_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(targets_json) AND json_type(targets_json) = 'array'),
  restore_confirm_idempotency_key TEXT,
  reopen_idempotency_key TEXT,
  cancel_idempotency_key TEXT,
  fenced_at INTEGER,
  restored_at INTEGER,
  migration_verified_at INTEGER,
  lookup_reprojected_at INTEGER,
  binding_smoke_verified_at INTEGER,
  reopened_at INTEGER,
  canceled_at INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deletion_reassert_cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(deletion_reassert_cursor_json) AND json_type(deletion_reassert_cursor_json) = 'object'),
  deletion_reasserted_count INTEGER NOT NULL DEFAULT 0 CHECK (deletion_reasserted_count >= 0),
  deletions_reasserted_at INTEGER,
  UNIQUE (operation_id, environment_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id) ON DELETE CASCADE,
  CHECK (recovery_route_generation > previous_route_generation)
);
INSERT INTO control_disaster_recovery_operations
  (operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
   restore_reference, pinned_release_id, pinned_core_manifest_digest, pinned_pii_manifest_digest,
   previous_route_generation, recovery_route_generation, deny_published_generation, state,
   lookup_reprojection_stage, lookup_reprojection_cursor_json, lookup_purged_row_count,
   lookup_projected_row_count, lookup_expected_row_count, targets_json,
   restore_confirm_idempotency_key, reopen_idempotency_key, cancel_idempotency_key, fenced_at,
   restored_at, migration_verified_at, lookup_reprojected_at, binding_smoke_verified_at,
   reopened_at, canceled_at, last_error_code, created_at, updated_at)
SELECT operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
   restore_reference, pinned_release_id, pinned_core_manifest_digest, pinned_pii_manifest_digest,
   previous_route_generation, recovery_route_generation, deny_published_generation, state,
   lookup_reprojection_stage, lookup_reprojection_cursor_json, lookup_purged_row_count,
   lookup_projected_row_count, lookup_expected_row_count, targets_json,
   restore_confirm_idempotency_key, reopen_idempotency_key, cancel_idempotency_key, fenced_at,
   restored_at, migration_verified_at, lookup_reprojected_at, binding_smoke_verified_at,
   reopened_at, canceled_at, last_error_code, created_at, updated_at
  FROM "__authrim_hold_control_disaster_recovery_operations";
DROP TABLE "__authrim_hold_control_disaster_recovery_operations";

CREATE UNIQUE INDEX idx_control_dr_active_tenant
  ON control_disaster_recovery_operations(environment_id, tenant_id)
  WHERE state NOT IN ('completed', 'canceled', 'rolled_back');
