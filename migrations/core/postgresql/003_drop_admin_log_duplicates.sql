-- =============================================================================
-- v0.6.0 Step 1-B: Drop Admin Log Catalog Duplicate Tables from Core PostgreSQL
-- =============================================================================
-- Aligns core-postgresql with core-d1 by removing log archive catalog tables
-- owned exclusively by the admin schema family.
-- =============================================================================

DROP TABLE IF EXISTS log_chunk_record_index;
DROP TABLE IF EXISTS log_chunk_manifests;
DROP TABLE IF EXISTS log_object_catalog;
