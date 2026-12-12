-- Step 2-B.2a: Consolidate Canonical Identity in Core.
-- Absorbs profiles, profile_attribute_values, structured_attribute_values, value_provenance,
-- user_custom_fields, and account_registration_pending into identity_subjects and identity_accounts.

ALTER TABLE identity_subjects ADD COLUMN locale TEXT;
ALTER TABLE identity_subjects ADD COLUMN zoneinfo TEXT;
ALTER TABLE identity_subjects ADD COLUMN profile_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(profile_json) AND json_type(profile_json) = 'object');
ALTER TABLE identity_subjects ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(provenance_json) AND json_type(provenance_json) = 'object');
ALTER TABLE identity_subjects ADD COLUMN version INTEGER NOT NULL DEFAULT 1
  CHECK (version >= 1);

ALTER TABLE identity_accounts ADD COLUMN password_hash TEXT;
ALTER TABLE identity_accounts ADD COLUMN external_id TEXT;
ALTER TABLE identity_accounts ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0
  CHECK (email_verified IN (0, 1));
ALTER TABLE identity_accounts ADD COLUMN phone_number_verified INTEGER NOT NULL DEFAULT 0
  CHECK (phone_number_verified IN (0, 1));
ALTER TABLE identity_accounts ADD COLUMN legal_hold_active INTEGER NOT NULL DEFAULT 0
  CHECK (legal_hold_active IN (0, 1));
ALTER TABLE identity_accounts ADD COLUMN pii_field_keys_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(pii_field_keys_json) AND json_type(pii_field_keys_json) = 'array');
ALTER TABLE identity_accounts ADD COLUMN custom_fields_json TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(custom_fields_json) AND json_type(custom_fields_json) = 'object');
ALTER TABLE identity_accounts ADD COLUMN registration_pending_flow TEXT
  CHECK (registration_pending_flow IS NULL OR registration_pending_flow IN ('email_code', 'passkey'));
ALTER TABLE identity_accounts ADD COLUMN registration_pending_created_at INTEGER;
ALTER TABLE identity_accounts ADD COLUMN registration_pending_expires_at INTEGER;
ALTER TABLE identity_accounts ADD COLUMN agent_config_json TEXT;
ALTER TABLE identity_accounts ADD COLUMN support_context_json TEXT;
ALTER TABLE identity_accounts ADD COLUMN suspended_at INTEGER;
ALTER TABLE identity_accounts ADD COLUMN suspended_until INTEGER;
ALTER TABLE identity_accounts ADD COLUMN locked_at INTEGER;
ALTER TABLE identity_accounts ADD COLUMN locked_until INTEGER;
ALTER TABLE identity_accounts ADD COLUMN version INTEGER NOT NULL DEFAULT 1
  CHECK (version >= 1);

CREATE INDEX idx_identity_accounts_external
  ON identity_accounts(tenant_id, external_id)
  WHERE (external_id IS NOT NULL);

CREATE INDEX idx_identity_accounts_registration_pending
  ON identity_accounts(tenant_id, registration_pending_created_at, registration_pending_expires_at, user_id)
  WHERE (registration_pending_expires_at IS NOT NULL);

DROP TABLE IF EXISTS profile_attribute_values;
DROP TABLE IF EXISTS profiles;
DROP TABLE IF EXISTS structured_attribute_values;
DROP TABLE IF EXISTS value_provenance;
DROP TABLE IF EXISTS user_custom_fields;
DROP TABLE IF EXISTS account_registration_pending;
