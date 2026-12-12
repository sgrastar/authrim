-- =============================================================================
-- v0.6.0 Step 4.1: Consolidate Lookup Schema (11 -> 7 Tables, 12 -> 0 Triggers)
-- =============================================================================
-- Target tables (7):
--   1. lookup_bucket_counters
--   2. lookup_coordination_state
--   3. lookup_discovery_otp_challenges
--   4. lookup_identifier_claims
--   5. lookup_identifiers
--   6. lookup_tenant_aliases
--   7. migration_metadata
-- =============================================================================

PRAGMA foreign_keys = OFF;

-- Drop all SQLite triggers on retained Lookup tables.
DROP TRIGGER IF EXISTS trg_lookup_identifier_counter_insert;
DROP TRIGGER IF EXISTS trg_lookup_identifier_counter_activate;
DROP TRIGGER IF EXISTS trg_lookup_identifier_counter_deactivate;
DROP TRIGGER IF EXISTS trg_lookup_identifier_counter_delete;
DROP TRIGGER IF EXISTS trg_lookup_alias_counter_insert;
DROP TRIGGER IF EXISTS trg_lookup_alias_counter_activate;
DROP TRIGGER IF EXISTS trg_lookup_alias_counter_deactivate;
DROP TRIGGER IF EXISTS trg_lookup_alias_counter_delete;
DROP TRIGGER IF EXISTS trg_lookup_tenant_alias_disabled_at_insert;
DROP TRIGGER IF EXISTS trg_lookup_tenant_alias_disabled_at_update;
DROP TRIGGER IF EXISTS trg_lookup_discovery_otp_bucket_immutable;
DROP TRIGGER IF EXISTS trg_lookup_discovery_otp_bucket_required_insert;

-- Drop consolidated legacy Lookup tables.
DROP TABLE IF EXISTS authrim_runtime_probes;
DROP TABLE IF EXISTS lookup_directory_job_cursors;
DROP TABLE IF EXISTS lookup_migration_state;
DROP TABLE IF EXISTS lookup_schema_metadata;
DROP TABLE IF EXISTS lookup_identifier_reservations;
DROP TABLE IF EXISTS lookup_identifier_replacements;

-- Rebuild lookup_discovery_otp_challenges with virtual_bucket NOT NULL and without DESC index keys.
DROP TABLE IF EXISTS lookup_discovery_otp_challenges;

CREATE TABLE lookup_discovery_otp_challenges (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  normalization_version INTEGER NOT NULL CHECK (normalization_version >= 1),
  email_blind_digest TEXT NOT NULL,
  hmac_key_generation INTEGER NOT NULL CHECK (hmac_key_generation >= 1),
  previous_email_blind_digest TEXT,
  previous_hmac_key_generation INTEGER
    CHECK (previous_hmac_key_generation IS NULL OR previous_hmac_key_generation >= 1),
  previous_virtual_bucket INTEGER
    CHECK (previous_virtual_bucket IS NULL OR previous_virtual_bucket BETWEEN 0 AND 4095),
  otp_verifier TEXT NOT NULL,
  delivery_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'sent', 'failed', 'unavailable')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  attempt_limit INTEGER NOT NULL CHECK (attempt_limit BETWEEN 1 AND 20),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  rate_limit_ip_digest TEXT,
  rate_limit_device_digest TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  virtual_bucket INTEGER NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at),
  CHECK (
    (previous_email_blind_digest IS NULL AND previous_hmac_key_generation IS NULL AND
     previous_virtual_bucket IS NULL) OR
    (previous_email_blind_digest IS NOT NULL AND previous_hmac_key_generation IS NOT NULL AND
     previous_virtual_bucket IS NOT NULL)
  ),
  CHECK (previous_email_blind_digest IS NULL OR
         (previous_email_blind_digest <> email_blind_digest AND
          previous_hmac_key_generation <> hmac_key_generation))
);

CREATE INDEX idx_lookup_discovery_challenge_digest
  ON lookup_discovery_otp_challenges(email_blind_digest, created_at);

CREATE INDEX idx_lookup_discovery_challenge_expiry
  ON lookup_discovery_otp_challenges(expires_at, consumed_at);

CREATE INDEX idx_lookup_discovery_otp_cleanup
  ON lookup_discovery_otp_challenges(consumed_at, expires_at, virtual_bucket, challenge_id);

-- 1. Consolidated Lookup shard coordination state (probes, shard/schema metadata, job cursors, migration state)
CREATE TABLE lookup_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN (
    'shard_metadata',
    'schema_metadata',
    'runtime_probe',
    'directory_job_cursor',
    'migration_state'
  )),
  state_key TEXT NOT NULL,
  epoch_or_version INTEGER NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  correlation_id TEXT,
  value_json TEXT CHECK (
    value_json IS NULL OR (json_valid(value_json) AND length(value_json) <= 16384)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  budget_remaining INTEGER NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at INTEGER,
  last_completed_at INTEGER,
  last_error_code TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key),
  CHECK (
    namespace <> 'directory_job_cursor' OR (
      scope_id = '__shard__' AND
      state_key IN ('routing_outbox', 'hmac_reindex', 'bucket_counter_reconciliation') AND
      value_json IS NOT NULL AND length(value_json) <= 4096 AND
      ((lease_owner IS NULL AND lease_expires_at IS NULL) OR
       (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))
    )
  )
);

INSERT INTO lookup_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json,
  lease_owner, lease_expires_at, budget_remaining, last_started_at, last_completed_at,
  last_error_code, updated_at
) VALUES
  ('__shard__', 'directory_job_cursor', 'routing_outbox', 0, NULL, '{}', NULL, NULL, 0, NULL, NULL, NULL, 0),
  ('__shard__', 'directory_job_cursor', 'hmac_reindex', 0, NULL, '{}', NULL, NULL, 0, NULL, NULL, NULL, 0),
  ('__shard__', 'directory_job_cursor', 'bucket_counter_reconciliation', 0, NULL, '{"next_bucket":0}', NULL, NULL, 0, NULL, NULL, NULL, 0);

-- 2. Consolidated Lookup identifier reservations & replacement gates
CREATE TABLE lookup_identifier_claims (
  claim_kind TEXT NOT NULL CHECK (claim_kind IN ('reservation', 'replacement')),
  virtual_bucket INTEGER NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  tenant_id TEXT NOT NULL,
  index_kind TEXT NOT NULL CHECK (index_kind IN ('email_exact', 'external_subject')),
  normalization_version INTEGER NOT NULL CHECK (normalization_version >= 1),
  hmac_key_generation INTEGER NOT NULL CHECK (hmac_key_generation >= 1),
  identifier_blind_digest TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL,
  claim_state TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  lease_expires_at INTEGER,
  committed_at INTEGER,
  released_at INTEGER,
  old_virtual_bucket INTEGER CHECK (old_virtual_bucket IS NULL OR old_virtual_bucket BETWEEN 0 AND 4095),
  old_blind_digest TEXT,
  authoritative_checked_at INTEGER,
  completed_at INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (
    claim_kind,
    virtual_bucket,
    tenant_id,
    index_kind,
    normalization_version,
    hmac_key_generation,
    identifier_blind_digest,
    claim_id
  ),
  CHECK (
    (claim_kind = 'reservation' AND
     claim_id = '' AND
     claim_state IN ('reserved', 'committed', 'releasing', 'released', 'repair_required') AND
     ((claim_state = 'released' AND released_at IS NOT NULL) OR claim_state <> 'released') AND
     old_virtual_bucket IS NULL AND
     old_blind_digest IS NULL AND
     authoritative_checked_at IS NULL AND
     completed_at IS NULL)
    OR
    (claim_kind = 'replacement' AND
     length(claim_id) > 0 AND
     claim_state IN ('pending', 'authoritative_verified', 'completed', 'blocked') AND
     old_virtual_bucket IS NOT NULL AND
     old_blind_digest IS NOT NULL AND
     length(old_blind_digest) = 64 AND
     length(identifier_blind_digest) = 64 AND
     old_blind_digest <> identifier_blind_digest AND
     ((claim_state IN ('authoritative_verified', 'completed') AND authoritative_checked_at IS NOT NULL) OR
      claim_state IN ('pending', 'blocked')) AND
     ((claim_state = 'completed' AND completed_at IS NOT NULL) OR claim_state <> 'completed'))
  )
);

CREATE UNIQUE INDEX ux_lookup_identifier_claims_replacement
  ON lookup_identifier_claims(claim_id, hmac_key_generation)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_account
  ON lookup_identifier_claims(tenant_id, account_id, claim_kind, claim_state);

CREATE INDEX idx_lookup_identifier_claims_repair
  ON lookup_identifier_claims(claim_kind, claim_state, updated_at);

CREATE INDEX idx_lookup_identifier_claims_old_bucket
  ON lookup_identifier_claims(old_virtual_bucket, claim_state)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_new_bucket
  ON lookup_identifier_claims(virtual_bucket, claim_state)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_reservation_retention
  ON lookup_identifier_claims(
    claim_state,
    released_at,
    tenant_id,
    virtual_bucket,
    operation_id
  )
  WHERE claim_kind = 'reservation' AND claim_state = 'released';

CREATE INDEX idx_lookup_identifier_claims_replacement_retention
  ON lookup_identifier_claims(
    claim_state,
    completed_at,
    tenant_id,
    virtual_bucket,
    claim_id,
    hmac_key_generation
  )
  WHERE claim_kind = 'replacement' AND claim_state = 'completed';

PRAGMA foreign_keys = ON;
