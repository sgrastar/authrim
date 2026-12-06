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
