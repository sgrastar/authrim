-- Migration: 002_consolidate_control_backup_boundaries.sql
-- Stream: control-postgresql
-- Description: Add trigger-free 1:1 public.control_backup_boundaries for multi-cloud parity.

CREATE TABLE public.control_backup_boundaries (
  boundary_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL DEFAULT 'legacy',
  tenant_id TEXT COLLATE "C" NOT NULL,
  boundary_kind TEXT COLLATE "C" NOT NULL CHECK (
    boundary_kind IN (
      'backup_snapshot',
      'restore_target',
      'mutation_boundary',
      'mutation_permit',
      'export_notice'
    )
  ),
  scope TEXT COLLATE "C" NOT NULL DEFAULT 'tenant' CHECK (scope IN ('tenant', 'environment')),
  state TEXT COLLATE "C" NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held', 'released', 'aborted'))
    OR (boundary_kind = 'mutation_permit' AND state IN ('active', 'completed'))
    OR (boundary_kind = 'export_notice' AND state IN ('active'))
  ),
  boundary_clock BIGINT NOT NULL DEFAULT 0,
  operation_id TEXT COLLATE "C",
  inventory_digest TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  tenant_key TEXT COLLATE "C",
  exclusive_lock_key TEXT COLLATE "C" CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  participants_json TEXT CHECK (
    participants_json IS NULL OR jsonb_typeof(participants_json::jsonb) = 'array'
  ),
  participant_count BIGINT CHECK (participant_count IS NULL OR participant_count BETWEEN 1 AND 64),
  receipts_json TEXT NOT NULL DEFAULT '[]' CHECK (
    jsonb_typeof(receipts_json::jsonb) = 'array'
  ),
  receipt_count BIGINT NOT NULL DEFAULT 0 CHECK (receipt_count >= 0),
  last_acknowledged_at BIGINT,
  deadline_at BIGINT,
  held_at BIGINT,
  released_at BIGINT,
  completed_at BIGINT,
  armed_at BIGINT,
  expires_at BIGINT,
  renewed_at BIGINT,
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(metadata_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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
  ON public.control_backup_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_control_backup_boundaries_active_mutation
  ON public.control_backup_boundaries(environment_id, tenant_id)
  WHERE boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held');
CREATE UNIQUE INDEX idx_control_backup_boundaries_export_notice
  ON public.control_backup_boundaries(environment_id, tenant_id, operation_id)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_mutation_env_deadline
  ON public.control_backup_boundaries(environment_id, deadline_at)
  WHERE boundary_kind = 'mutation_boundary' AND state IN ('draining', 'held');
CREATE INDEX idx_control_backup_boundaries_permits_active
  ON public.control_backup_boundaries(environment_id, scope, tenant_id, created_at)
  WHERE boundary_kind = 'mutation_permit' AND completed_at IS NULL;
CREATE INDEX idx_control_backup_boundaries_notice_expiry
  ON public.control_backup_boundaries(environment_id, expires_at)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_notice_renewed
  ON public.control_backup_boundaries(environment_id, renewed_at, boundary_id)
  WHERE boundary_kind = 'export_notice';
CREATE INDEX idx_control_backup_boundaries_tenant
  ON public.control_backup_boundaries(tenant_id, boundary_kind, state, boundary_id);
