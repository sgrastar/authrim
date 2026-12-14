-- Migration: 006_log_iceberg_outbox_neighbours_index.sql
-- Description: Find the waiting retry rows of one tenant and dataset by creation time
-- Date: 2026-12-13

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

-- The retry clean-up proves several rows with one read when they belong to one tenant and
-- dataset and were created close together. It looks for the rows created near the row whose
-- turn it is. Only rows whose retry object still exists are waiting, so the index holds those.
CREATE INDEX IF NOT EXISTS idx_log_iceberg_outbox_neighbours
  ON log_iceberg_outbox(storage_generation, tenant_id, source_dataset, state, created_at)
  WHERE payload_erased_at IS NULL;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP INDEX IF EXISTS idx_log_iceberg_outbox_neighbours;
