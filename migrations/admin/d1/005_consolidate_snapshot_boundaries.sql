-- Migration: 005_consolidate_snapshot_boundaries.sql
-- Stream: admin-d1
-- Description: Consolidate legacy tenant_backup_snapshots, tenant_backup_preimages, and
--              tenant_backup_restore_targets into trigger-free admin_snapshot_boundaries.
--              Admin is a shared platform DB, so exclusive restore_target locks are scoped per tenant.

PRAGMA foreign_keys = OFF;

DROP TRIGGER IF EXISTS tenant_backup_snapshot_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_snapshot_state_monotonic;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_identity;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_monotonic;

DROP TABLE IF EXISTS tenant_backup_preimages;
DROP TABLE IF EXISTS tenant_backup_restore_targets;
DROP TABLE IF EXISTS tenant_backup_snapshots;

CREATE TABLE admin_snapshot_boundaries (
  boundary_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  boundary_kind TEXT NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock INTEGER NOT NULL,
  operation_id TEXT,
  resource_id TEXT,
  tenant_key TEXT,
  exclusive_lock_key TEXT CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_admin_snapshot_boundaries_exclusive_restore
  ON admin_snapshot_boundaries(tenant_id, exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_admin_snapshot_boundaries_active_placement
  ON admin_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_admin_snapshot_boundaries_tenant
  ON admin_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);

PRAGMA foreign_keys = ON;
