-- =============================================================================
-- End-user identity credential issuance (phase 1A data contract)
-- =============================================================================
-- 1. issued_credentials gains the columns that describe how and for whom a credential was
--    issued (configuration, issuance mode, wallet, included claims and their keyed digest,
--    policy revision, consent, account lifecycle version, next re-evaluation time). Legacy
--    rows keep NULL; issuance_mode NULL means legacy. An end-user HAIP row must carry every
--    field the revocation worker relies on, and at most one such row per user, configuration
--    and wallet instance may be active.
-- 2. status_lists gains haip_signing_required: set once a list holds a HAIP credential and
--    never cleared, so its tokens keep x5c whatever the wallet allowlist says later. Lists
--    that hold an administrator credential are marked now (conservative).
-- 3. credential_issuance_settings: per-tenant issuance settings with a compare-and-swap
--    revision, written in the same batch as their audit row and outbox event.
-- 4. core_event_outbox accepts outbox_kind 'credential_revocation'. SQLite cannot alter a
--    CHECK in place: the table is rebuilt under its own name (rows parked in a holding table),
--    never renamed, because temporary tenant placement capture triggers on other tables name it.
-- =============================================================================

ALTER TABLE issued_credentials ADD COLUMN credential_configuration_id TEXT;
ALTER TABLE issued_credentials ADD COLUMN wallet_client_id TEXT;
ALTER TABLE issued_credentials ADD COLUMN wallet_instance_key_thumbprint TEXT;
ALTER TABLE issued_credentials ADD COLUMN wallet_label TEXT;
ALTER TABLE issued_credentials ADD COLUMN included_claims TEXT
  CHECK (included_claims IS NULL OR (json_valid(included_claims) AND json_type(included_claims) = 'array'));
ALTER TABLE issued_credentials ADD COLUMN claims_digest TEXT;
ALTER TABLE issued_credentials ADD COLUMN claims_digest_key_generation INTEGER;
ALTER TABLE issued_credentials ADD COLUMN policy_revision INTEGER;
ALTER TABLE issued_credentials ADD COLUMN consent_id TEXT;
ALTER TABLE issued_credentials ADD COLUMN account_lifecycle_version INTEGER;
ALTER TABLE issued_credentials ADD COLUMN reevaluate_at INTEGER;
ALTER TABLE issued_credentials ADD COLUMN issuance_mode TEXT
  CHECK (
    issuance_mode IS NULL
    OR issuance_mode IN ('pre_authorized', 'admin_haip')
    OR (
      issuance_mode = 'end_user_haip'
      AND credential_configuration_id IS NOT NULL
      AND wallet_client_id IS NOT NULL
      AND wallet_instance_key_thumbprint IS NOT NULL
      AND included_claims IS NOT NULL
      AND claims_digest IS NOT NULL
      AND claims_digest_key_generation IS NOT NULL
      AND policy_revision IS NOT NULL
      AND consent_id IS NOT NULL
    )
  );
CREATE UNIQUE INDEX idx_issued_credentials_end_user_active_wallet
  ON issued_credentials(tenant_id, user_id, credential_configuration_id, wallet_client_id, wallet_instance_key_thumbprint)
  WHERE issuance_mode = 'end_user_haip' AND status = 'active';
CREATE INDEX idx_issued_credentials_mode_status
  ON issued_credentials(tenant_id, issuance_mode, status)
  WHERE issuance_mode IS NOT NULL;
CREATE INDEX idx_issued_credentials_reevaluate
  ON issued_credentials(reevaluate_at)
  WHERE reevaluate_at IS NOT NULL;

ALTER TABLE status_lists ADD COLUMN haip_signing_required INTEGER NOT NULL DEFAULT 0
  CHECK (haip_signing_required IN (0, 1));
UPDATE status_lists SET haip_signing_required = 1
 WHERE internal_id IN (
   SELECT status_list_internal_id FROM issued_credentials
    WHERE credential_type = 'https://authrim.com/credentials/admin/v1'
      AND status_list_internal_id IS NOT NULL);

CREATE TABLE credential_issuance_settings (
  tenant_id TEXT NOT NULL,
  setting_kind TEXT NOT NULL CHECK (setting_kind IN ('end_user_haip', 'pre_authorized')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  document_json TEXT NOT NULL CHECK (json_valid(document_json) AND json_type(document_json) = 'object'),
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, setting_kind)
);

CREATE TABLE "__authrim_hold_core_event_outbox" AS
SELECT id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type, subject_id, operation_id, plugin_installation_id, dedupe_key, sequence_number, route_generation, route_schema_version, hmac_key_generation, fencing_token, status, attempt_count, max_attempts, next_attempt_at, lease_owner, claim_token, lease_expires_at, payload_json, metadata_json, last_error_code, last_error_detail, completed_at, dead_lettered_at, canceled_at, delete_after, created_at, updated_at
  FROM core_event_outbox;
DROP TABLE core_event_outbox;
CREATE TABLE core_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  outbox_kind TEXT NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration', 'credential_revocation')),
  topic TEXT NOT NULL DEFAULT 'core.event',
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  subject_type TEXT,
  subject_id TEXT,
  operation_id TEXT,
  plugin_installation_id TEXT,
  dedupe_key TEXT,
  sequence_number INTEGER,
  route_generation INTEGER,
  route_schema_version INTEGER,
  hmac_key_generation INTEGER,
  fencing_token INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('prepared', 'queued', 'pending', 'leased', 'locked', 'processing', 'retry', 'waiting_retry', 'succeeded', 'delivered', 'applied', 'blocked', 'failed', 'dead_letter', 'dead_lettered', 'canceled', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  next_attempt_at INTEGER,
  lease_owner TEXT,
  claim_token TEXT,
  lease_expires_at INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  metadata_json TEXT CHECK (metadata_json IS NULL OR (json_valid(metadata_json) AND json_type(metadata_json) = 'object')),
  last_error_code TEXT,
  last_error_detail TEXT,
  completed_at INTEGER,
  dead_lettered_at INTEGER,
  canceled_at INTEGER,
  delete_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO core_event_outbox
  (id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type, subject_id, operation_id, plugin_installation_id, dedupe_key, sequence_number, route_generation, route_schema_version, hmac_key_generation, fencing_token, status, attempt_count, max_attempts, next_attempt_at, lease_owner, claim_token, lease_expires_at, payload_json, metadata_json, last_error_code, last_error_detail, completed_at, dead_lettered_at, canceled_at, delete_after, created_at, updated_at)
SELECT id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type, subject_id, operation_id, plugin_installation_id, dedupe_key, sequence_number, route_generation, route_schema_version, hmac_key_generation, fencing_token, status, attempt_count, max_attempts, next_attempt_at, lease_owner, claim_token, lease_expires_at, payload_json, metadata_json, last_error_code, last_error_detail, completed_at, dead_lettered_at, canceled_at, delete_after, created_at, updated_at
  FROM "__authrim_hold_core_event_outbox";
DROP TABLE "__authrim_hold_core_event_outbox";
CREATE UNIQUE INDEX idx_core_event_outbox_dedupe
  ON core_event_outbox(tenant_id, outbox_kind, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE INDEX idx_core_event_outbox_dispatch
  ON core_event_outbox(outbox_kind, status, next_attempt_at, created_at);
CREATE INDEX idx_core_event_outbox_tenant_kind
  ON core_event_outbox(tenant_id, outbox_kind, status, created_at);
CREATE INDEX idx_core_event_outbox_subject
  ON core_event_outbox(tenant_id, outbox_kind, subject_id, sequence_number)
  WHERE subject_id IS NOT NULL;
CREATE INDEX idx_core_event_outbox_retention
  ON core_event_outbox(delete_after, status)
  WHERE delete_after IS NOT NULL;
