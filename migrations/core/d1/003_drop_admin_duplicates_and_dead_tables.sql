-- =============================================================================
-- v0.6.0 Step 1-B: Drop Admin/Logging Duplicate Tables and Dead Core Tables
-- =============================================================================
-- Removes 11 admin/logging-control tables duplicated in core (exclusively
-- served by DB_ADMIN) and 4 dead zero-FK tables with no runtime callers.
-- =============================================================================

-- 1. Admin / Logging-control tables duplicated in core (children before parents)
DROP TABLE IF EXISTS internal_notification_delivery_attempts;
DROP TABLE IF EXISTS internal_notification_delivery_routes;
DROP TABLE IF EXISTS internal_notification_events;

DROP TABLE IF EXISTS log_chunk_record_index;
DROP TABLE IF EXISTS log_chunk_manifests;
DROP TABLE IF EXISTS log_object_catalog;

DROP TABLE IF EXISTS logging_catalog_repair_jobs;
DROP TABLE IF EXISTS logging_quota_evaluations;
DROP TABLE IF EXISTS logging_quota_policies;
DROP TABLE IF EXISTS logging_usage_aggregates;

DROP TABLE IF EXISTS tenant_database_probe_results;

-- 2. Dead zero-FK core tables with no runtime readers or writers
DROP TABLE IF EXISTS scope_mappings;
DROP TABLE IF EXISTS branding_settings;
DROP TABLE IF EXISTS delegations;
DROP TABLE IF EXISTS webhook_delivery_logs;
