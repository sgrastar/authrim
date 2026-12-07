-- Authrim 0.5.1 release migration bundle.
-- Generated from unpublished migrations; do not edit after release.

-- =============================================================================
-- Consolidated from 003_screen_responses.sql
-- =============================================================================
-- Migration: 003_screen_responses.sql
-- Description: Response records of login screens: a signed-in person's answers to the parts kept
--              off the profile whose answers go to the record (`answer_targets` includes
--              `record`). One row per visit of a Flow screen step, in the person's PII database;
--              deleted with the account and with the tenant.
-- Author: @authrim
-- Date: 2026-11-07
-- Issue: Admin console screens (answer storage)

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE screen_responses (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  screen_id TEXT NOT NULL,
  screen_key TEXT NOT NULL,
  flow_id TEXT,
  flow_version_id TEXT,
  interaction_id TEXT,
  step_id TEXT,
  -- The answers by part field: { [field]: string | boolean }.
  answers_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- A screen's responses, newest first (the Admin API pages through them).
CREATE INDEX idx_screen_responses_screen
  ON screen_responses (tenant_id, screen_id, created_at, id);
-- A person's responses (account deletion and export).
CREATE INDEX idx_screen_responses_user
  ON screen_responses (tenant_id, user_id, created_at);

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP INDEX idx_screen_responses_user;
-- DROP INDEX idx_screen_responses_screen;
-- DROP TABLE screen_responses;
-- DELETE FROM schema_migrations WHERE version = 3;

-- =============================================================================
-- Consolidated from 004_account_pii_erasure_markers.sql
-- =============================================================================
-- Migration: 004_account_pii_erasure_markers.sql
-- Description: The fence of a fully deleted account's PII. A full account deletion writes the
--              account's marker in the same batch that erases its PII; from then on no write puts a
--              value back for it (a concurrent update that read the user before the deletion, an
--              IdP sign-in refreshing its attributes): inserting or updating a PII row of a marked
--              account with a value is refused. Erasing (a NULL value, a deleted row) is not. A
--              PII-only deletion, which keeps the account usable, writes no marker.
-- Author: @authrim
-- Date: 2026-11-07
-- Issue: Account deletion vs concurrent updates

-- =============================================================================
-- Up Migration (Forward)
-- =============================================================================

CREATE TABLE account_pii_erasure_markers (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TRIGGER trg_account_pii_erasure_sensitive_insert BEFORE INSERT ON identity_sensitive_values
WHEN NEW.owner_type = 'runtime_user' AND NEW.value_json IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.owner_id);
END;

CREATE TRIGGER trg_account_pii_erasure_sensitive_update BEFORE UPDATE ON identity_sensitive_values
WHEN NEW.owner_type = 'runtime_user' AND NEW.value_json IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.owner_id);
END;

CREATE TRIGGER trg_account_pii_erasure_linked_insert BEFORE INSERT ON linked_identities BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

CREATE TRIGGER trg_account_pii_erasure_linked_update BEFORE UPDATE ON linked_identities BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

CREATE TRIGGER trg_account_pii_erasure_subject_insert BEFORE INSERT ON subject_identifiers BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.subject_id);
END;

CREATE TRIGGER trg_account_pii_erasure_subject_update BEFORE UPDATE ON subject_identifiers BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.subject_id);
END;

CREATE TRIGGER trg_account_pii_erasure_pairwise_insert BEFORE INSERT ON pairwise_subject_identifiers BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

CREATE TRIGGER trg_account_pii_erasure_pairwise_update BEFORE UPDATE ON pairwise_subject_identifiers BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

CREATE TRIGGER trg_account_pii_erasure_screen_insert BEFORE INSERT ON screen_responses BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

CREATE TRIGGER trg_account_pii_erasure_screen_update BEFORE UPDATE ON screen_responses BEGIN
  SELECT RAISE(ABORT, 'account_pii_erasure_mutation_blocked') WHERE EXISTS (
    SELECT 1 FROM account_pii_erasure_markers m
     WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.user_id);
END;

-- =============================================================================
-- Down Migration (Rollback) - COMMENTED OUT
-- =============================================================================
-- DROP TRIGGER trg_account_pii_erasure_screen_update;
-- DROP TRIGGER trg_account_pii_erasure_screen_insert;
-- DROP TRIGGER trg_account_pii_erasure_pairwise_update;
-- DROP TRIGGER trg_account_pii_erasure_pairwise_insert;
-- DROP TRIGGER trg_account_pii_erasure_subject_update;
-- DROP TRIGGER trg_account_pii_erasure_subject_insert;
-- DROP TRIGGER trg_account_pii_erasure_linked_update;
-- DROP TRIGGER trg_account_pii_erasure_linked_insert;
-- DROP TRIGGER trg_account_pii_erasure_sensitive_update;
-- DROP TRIGGER trg_account_pii_erasure_sensitive_insert;
-- DROP TABLE account_pii_erasure_markers;
-- DELETE FROM schema_migrations WHERE version = 4;
