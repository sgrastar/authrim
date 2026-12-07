-- Authrim 0.5.1 release migration bundle.
-- Generated from unpublished migrations; do not edit after release.

-- =============================================================================
-- Consolidated from 003_service_site_binding.sql
-- =============================================================================
-- Service site attachment: one desired service binding on the router Worker per environment.
-- Control owns the Worker settings patch; the router only reads the binding at request time.
CREATE TABLE IF NOT EXISTS control_service_site_bindings (
  environment_id TEXT PRIMARY KEY NOT NULL,
  router_worker_script_name TEXT NOT NULL,
  binding_name TEXT NOT NULL,
  desired_state TEXT NOT NULL CHECK (desired_state IN ('attached', 'detached')),
  desired_worker_name TEXT,
  -- The Worker the router binding points at, as last verified in the provider settings.
  attached_worker_name TEXT,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  operation_id TEXT NOT NULL,
  requested_by_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'settings_patched', 'rollback_required', 'succeeded',
                     'rolled_back', 'blocked')),
  expected_source_version_id TEXT,
  previous_deployment_id TEXT,
  patch_result_version_id TEXT,
  patch_result_deployment_id TEXT,
  -- Settings that restore the router to its pre-change bindings (inherit entries only).
  previous_restore_settings_json TEXT
    CHECK (previous_restore_settings_json IS NULL OR json_valid(previous_restore_settings_json)),
  -- The binding the router had under binding_name before the change, if any.
  previous_binding_json TEXT
    CHECK (previous_binding_json IS NULL OR json_valid(previous_binding_json)),
  stabilization_not_before INTEGER,
  next_attempt_at INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id),
  CHECK ((desired_state = 'attached' AND desired_worker_name IS NOT NULL) OR desired_state = 'detached'),
  CHECK ((state = 'succeeded' AND completed_at IS NOT NULL) OR state <> 'succeeded')
);

CREATE INDEX IF NOT EXISTS idx_control_service_site_bindings_due
  ON control_service_site_bindings(state, next_attempt_at, updated_at);

-- =============================================================================
-- Consolidated from 004_backup_boundary_rearm.sql
-- =============================================================================
-- Backup snapshot boundary re-arm.
-- A boundary id is deterministic per operation and inventory, so a retry after a failed admission
-- (writers still draining) meets its own aborted row. An attempt that was never held cannot have
-- started any participant snapshot, so it may go back to 'draining' with a fresh admission window.
-- That is the only new transition: identity columns stay immutable, created_at/deadline_at change
-- only in it, released stays terminal, held never returns to draining, and an attempt that was
-- ever held is never re-armed.
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_identity;
DROP TRIGGER IF EXISTS tenant_backup_mutation_boundary_state;

CREATE TRIGGER tenant_backup_mutation_boundary_identity
BEFORE UPDATE OF id,tenant_id,operation_id,inventory_digest,created_at,deadline_at ON tenant_backup_mutation_boundaries
WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.operation_id IS NOT OLD.operation_id OR NEW.inventory_digest IS NOT OLD.inventory_digest
  OR NOT (OLD.state='aborted' AND OLD.held_at IS NULL AND NEW.state='draining' AND NEW.held_at IS NULL)
BEGIN SELECT RAISE(ABORT,'backup_mutation_boundary_identity'); END;
CREATE TRIGGER tenant_backup_mutation_boundary_state
BEFORE UPDATE ON tenant_backup_mutation_boundaries
WHEN (OLD.state='released' AND NEW.state!=OLD.state)
  OR (OLD.state='aborted' AND NEW.state!=OLD.state
    AND NOT (OLD.held_at IS NULL AND NEW.state='draining' AND NEW.held_at IS NULL))
  OR (OLD.state='held' AND NEW.state='draining')
BEGIN SELECT RAISE(ABORT,'backup_mutation_boundary_regression'); END;

-- =============================================================================
-- Consolidated from 005_backup_export_notice.sql
-- =============================================================================
-- Backup export notice.
-- Before a tenant backup export admits its snapshot boundary it writes a notice for the tenant.
-- While a notice has not expired, Control refuses permits that background work (cron) asks for:
-- for the tenant, and for the environment scope when any tenant has a notice. Permits of user
-- requests never look at notices. The export waits until the background permits opened before
-- the notice have finished, then admits the boundary, and removes its notice when it is done;
-- expires_at bounds the pause if the export stops without removing it.
-- tenant_id is Control's tenant identity (the same value as tenant_backup_mutation_permits).
-- created_at is the first notice of the operation; armed_at is the start of the current
-- unbroken notice: permits opened up to it may be background permits still running, and the
-- export's drain is measured from it, while its longest wait and the notice's whole life are
-- measured from created_at. renewed_at is the operation's last arm, also after that life is over;
-- rows nobody armed for a day are purged. The primary key serves the per-tenant lookup; the
-- indexes serve the environment-scope lookup and the purge.
CREATE TABLE IF NOT EXISTS tenant_backup_export_notices (
  environment_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  armed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  renewed_at INTEGER NOT NULL,
  PRIMARY KEY(environment_id,tenant_id,operation_id),
  CHECK(armed_at>=created_at),
  CHECK(expires_at>armed_at),
  CHECK(renewed_at>=created_at)
);
CREATE INDEX IF NOT EXISTS tenant_backup_export_notices_environment_expiry
  ON tenant_backup_export_notices(environment_id,expires_at);
CREATE INDEX IF NOT EXISTS tenant_backup_export_notices_environment_renewed
  ON tenant_backup_export_notices(environment_id,renewed_at);
DROP TRIGGER IF EXISTS tenant_backup_export_notice_identity;
CREATE TRIGGER tenant_backup_export_notice_identity
BEFORE UPDATE OF environment_id,tenant_id,operation_id,created_at ON tenant_backup_export_notices
WHEN NEW.environment_id IS NOT OLD.environment_id OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.operation_id IS NOT OLD.operation_id OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'backup_export_notice_identity'); END;
