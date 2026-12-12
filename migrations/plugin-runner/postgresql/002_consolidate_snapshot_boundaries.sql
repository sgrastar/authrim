-- Migration: 002_consolidate_snapshot_boundaries.sql
-- Stream: plugin-runner-postgresql
-- Description: Consolidate legacy tenant_backup_snapshots, tenant_backup_preimages, and
--              tenant_backup_restore_targets into trigger-free 1:1 public.plugin_snapshot_boundaries.

DROP TABLE IF EXISTS public.tenant_backup_preimages;
DROP TABLE IF EXISTS public.tenant_backup_restore_targets;
DROP TABLE IF EXISTS public.tenant_backup_snapshots;

CREATE TABLE public.plugin_snapshot_boundaries (
  boundary_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  boundary_kind TEXT COLLATE "C" NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT COLLATE "C" NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock BIGINT NOT NULL,
  operation_id TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C",
  exclusive_lock_key TEXT COLLATE "C" CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(metadata_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE UNIQUE INDEX idx_plugin_snapshot_boundaries_exclusive_restore
  ON public.plugin_snapshot_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_plugin_snapshot_boundaries_active_placement
  ON public.plugin_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_plugin_snapshot_boundaries_tenant
  ON public.plugin_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);
