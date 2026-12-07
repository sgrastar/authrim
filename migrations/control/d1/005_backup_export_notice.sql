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
