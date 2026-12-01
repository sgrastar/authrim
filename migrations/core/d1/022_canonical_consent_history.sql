-- Migration: 022_canonical_consent_history.sql
-- Preserve consent history for canonical identity accounts as well as legacy user IDs.
-- Like oauth_client_consents, the routed account store owns user_id. It cannot reference
-- users_core: new registrations only create identity_accounts, and legacy_user_id can differ.
-- The existing rows and all four history indexes are retained. No identity rows are fabricated.
-- Author: @authrim
-- Date: 2026-11-30

-- Up Migration (Forward)

CREATE TABLE consent_history_canonical (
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
  created_at INTEGER NOT NULL,
  metadata_json TEXT
);
INSERT INTO consent_history_canonical (id, tenant_id, user_id, client_id, action, scopes_before, scopes_after, privacy_policy_version, tos_version, ip_address_hash, user_agent, created_at, metadata_json) SELECT id, tenant_id, user_id, client_id, action, scopes_before, scopes_after, privacy_policy_version, tos_version, ip_address_hash, user_agent, created_at, metadata_json FROM consent_history;
DROP TABLE consent_history;
ALTER TABLE consent_history_canonical RENAME TO consent_history;
CREATE INDEX idx_consent_history_action ON consent_history(action, created_at);
CREATE INDEX idx_consent_history_client ON consent_history(client_id, created_at);
CREATE INDEX idx_consent_history_tenant ON consent_history(tenant_id, created_at);
CREATE INDEX idx_consent_history_user ON consent_history(user_id, created_at);
