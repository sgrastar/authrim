-- Migration: 022_canonical_consent_history.sql
-- Preserve consent history for canonical identity accounts as well as legacy user IDs.
-- Like oauth_client_consents, the routed account store owns user_id. It cannot reference
-- users_core: new registrations only create identity_accounts, and legacy_user_id can differ.
-- The existing rows and all four history indexes are retained. No identity rows are fabricated.
-- Author: @authrim
-- Date: 2026-11-30

-- Up Migration (Forward)

CREATE TABLE IF NOT EXISTS consent_history (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  action TEXT NOT NULL,
  scopes_before TEXT,
  scopes_after TEXT,
  privacy_policy_version TEXT,
  tos_version TEXT,
  ip_address_hash TEXT,
  user_agent TEXT,
  created_at BIGINT NOT NULL,
  metadata_json TEXT
);
ALTER TABLE consent_history DROP CONSTRAINT IF EXISTS consent_history_user_id_fkey;
CREATE INDEX IF NOT EXISTS idx_consent_history_action ON consent_history(action, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_client ON consent_history(client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_tenant ON consent_history(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_consent_history_user ON consent_history(user_id, created_at);
