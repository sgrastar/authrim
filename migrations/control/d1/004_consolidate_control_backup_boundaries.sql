-- Migration: 004_consolidate_control_backup_boundaries.sql
-- Stream: control-d1
-- Description: Consolidate all 8 control tenant-backup boundary tables (snapshots, preimages,
--              restore_targets, mutation_boundaries, boundary_plans, boundary_receipts,
--              mutation_permits, export_notices) into trigger-free control_backup_boundaries.

PRAGMA foreign_keys = OFF;

DROP TRIGGER IF EXISTS tenant_backup_snapshot_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_snapshot_state_monotonic;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_identity;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_monotonic;
DROP TRIGGER IF EXISTS tenant_backup_mutation_permit_identity;
DROP TRIGGER IF EXISTS tenant_backup_mutation_permit_completion;
DROP TRIGGER IF EXISTS tenant_backup_mutation_permit_scope_identity;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_identity;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_state;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_environment_identity;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_held_at_insert;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_held_at_update;
DROP TRIGGER IF EXISTS tenant_backup_boundary_plan_insert;
DROP TRIGGER IF EXISTS tenant_backup_boundary_plan_immutable;
DROP TRIGGER IF EXISTS tenant_backup_boundary_plan_delete;
DROP TRIGGER IF EXISTS tenant_backup_boundary_receipt_insert;
DROP TRIGGER IF EXISTS tenant_backup_boundary_receipt_immutable;
DROP TRIGGER IF EXISTS tenant_backup_boundary_receipt_delete;
DROP TRIGGER IF EXISTS tenant_backup_boundary_release_receipts;
DROP TRIGGER IF EXISTS tenant_backup_boundary_release_immutable;
DROP TRIGGER IF EXISTS tenant_backup_boundary_no_precompleted_insert;
DROP TRIGGER IF EXISTS tenant_backup_export_notice_identity;

DROP TABLE IF EXISTS tenant_backup_boundary_receipts;
DROP TABLE IF EXISTS tenant_backup_boundary_plans;
DROP TABLE IF EXISTS tenant_backup_mutation_boundaries;
DROP TABLE IF EXISTS tenant_backup_mutation_permits;
DROP TABLE IF EXISTS tenant_backup_export_notices;
DROP TABLE IF EXISTS tenant_backup_preimages;
DROP TABLE IF EXISTS tenant_backup_restore_targets;
DROP TABLE IF EXISTS tenant_backup_snapshots;

CREATE TABLE control_backup_boundaries (
  boundary_id TEXT PRIMARY KEY NOT NULL,
  environment_id TEXT NOT NULL DEFAULT 'legacy',
  tenant_id TEXT NOT NULL,
  boundary_kind TEXT NOT NULL CHECK (
    boundary_kind IN (
      'backup_snapshot',
      'restore_target',
      'mutation_boundary',
      'mutation_permit',
      'export_notice'
    )
  ),
  scope TEXT NOT NULL DEFAULT 'tenant' CHECK (scope IN ('tenant', 'environment')),
  state TEXT NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held', 'released', 'aborted'))
    OR (boundary_kind = 'mutation_permit' AND state IN ('active', 'completed'))
    OR (boundary_kind = 'export_notice' AND state IN ('active'))
  ),
  boundary_clock INTEGER NOT NULL DEFAULT 0,
  operation_id TEXT,
  inventory_digest TEXT,
  resource_id TEXT,
  tenant_key TEXT,
  exclusive_lock_key TEXT CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  participants_json TEXT CHECK (
    participants_json IS NULL OR (json_valid(participants_json) AND json_type(participants_json) = 'array')
  ),
  participant_count INTEGER CHECK (participant_count IS NULL OR participant_count BETWEEN 1 AND 64),
  receipts_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(receipts_json) AND json_type(receipts_json) = 'array'
  ),
  receipt_count INTEGER NOT NULL DEFAULT 0 CHECK (receipt_count >= 0),
  last_acknowledged_at INTEGER,
  deadline_at INTEGER,
  held_at INTEGER,
  released_at INTEGER,
  completed_at INTEGER,
  armed_at INTEGER,
  expires_at INTEGER,
  renewed_at INTEGER,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    boundary_kind <> 'mutation_boundary'
    OR (
      operation_id IS NOT NULL
      AND inventory_digest IS NOT NULL
      AND length(inventory_digest) = 64
      AND deadline_at IN (created_at + 2000, created_at + 5000, created_at + 15000, created_at + 60000)
      AND (held_at IS NULL OR (held_at >= created_at AND held_at < deadline_at))
      AND (
        (state = 'draining' AND held_at IS NULL AND released_at IS NULL)
        OR (state = 'aborted' AND released_at IS NULL)
        OR (state = 'held' AND held_at IS NOT NULL AND released_at IS NULL)
        OR (
          state = 'released'
          AND held_at IS NOT NULL
          AND released_at IS NOT NULL
          AND released_at >= held_at
          AND released_at < deadline_at
          AND participants_json IS NOT NULL
          AND participant_count IS NOT NULL
          AND receipt_count = participant_count
          AND (last_acknowledged_at IS NULL OR last_acknowledged_at <= released_at)
        )
      )
    )
  ),
  CHECK (
    boundary_kind <> 'mutation_permit'
    OR (
      resource_id IS NOT NULL
      AND (
        (state = 'active' AND completed_at IS NULL)
        OR (state = 'completed' AND completed_at IS NOT NULL AND completed_at >= created_at)
      )
    )
  ),
  CHECK (
    boundary_kind <> 'export_notice'
    OR (
      operation_id IS NOT NULL
      AND armed_at IS NOT NULL
      AND expires_at IS NOT NULL
      AND renewed_at IS NOT NULL
      AND armed_at >= created_at
      AND expires_at > armed_at
      AND renewed_at >= created_at
    )
  )
);

CREATE UNIQUE INDEX idx_control_backup_boundaries_exclusive_restore
  ON control_backup_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_control_backup_boundaries_active_mutation
  ON control_backup_boundaries(environment_id, tenant_id)
  WHERE boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held');
CREATE UNIQUE INDEX idx_control_backup_boundaries_export_notice
  ON control_backup_boundaries(environment_id, tenant_id, operation_id)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_mutation_env_deadline
  ON control_backup_boundaries(environment_id, deadline_at)
  WHERE boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held');
CREATE INDEX idx_control_backup_boundaries_permits_active
  ON control_backup_boundaries(environment_id, scope, tenant_id, created_at)
  WHERE boundary_kind = 'mutation_permit' AND completed_at IS NULL;
CREATE INDEX idx_control_backup_boundaries_notice_expiry
  ON control_backup_boundaries(environment_id, expires_at)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_notice_renewed
  ON control_backup_boundaries(environment_id, renewed_at, boundary_id)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_tenant
  ON control_backup_boundaries(tenant_id, boundary_kind, state, boundary_id);

PRAGMA foreign_keys = ON;
