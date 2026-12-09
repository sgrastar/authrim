-- Migration: 003_log_iceberg_retention_purge.sql
-- Description: One-time purge of a deleted tenant's rows from the hot log archive
-- Date: 2026-12-09

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- A retention job removes the expired rows of one tenant/dataset. purge_state asks it to remove
-- every row of that scope once, whatever its expiry (a deleted tenant's logs):
--   none      = normal retention only.
--   requested = the next clean start of the job (state 'completed') runs with an unbounded cutoff.
--   completed = that run finished; later rows leave through normal retention again.
ALTER TABLE log_iceberg_retention_jobs ADD COLUMN purge_state TEXT NOT NULL DEFAULT 'none'
  CHECK(purge_state IN ('none','requested','completed'));

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- ALTER TABLE log_iceberg_retention_jobs DROP COLUMN purge_state;
