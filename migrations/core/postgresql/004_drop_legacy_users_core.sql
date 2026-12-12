-- =============================================================================
-- v0.6.0 Step 2-A: Remove Legacy users_core Foreign Keys and Drop users_core
-- =============================================================================

ALTER TABLE IF EXISTS role_assignments DROP CONSTRAINT IF EXISTS role_assignments_subject_fk;
ALTER TABLE IF EXISTS sessions DROP CONSTRAINT IF EXISTS sessions_user_id_fkey;
ALTER TABLE IF EXISTS user_custom_fields DROP CONSTRAINT IF EXISTS user_custom_fields_user_fk;

DROP TABLE IF EXISTS users_core;
