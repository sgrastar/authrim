-- =============================================================================
-- v0.6.0 Step 4.1: Consolidate Lookup Schema (11 -> 7 Tables, 0 Triggers)
-- Logical stream: lookup-postgresql
-- =============================================================================

-- Drop consolidated legacy Lookup tables.
DROP TABLE IF EXISTS public.authrim_runtime_probes;
DROP TABLE IF EXISTS public.lookup_directory_job_cursors;
DROP TABLE IF EXISTS public.lookup_migration_state;
DROP TABLE IF EXISTS public.lookup_schema_metadata;
DROP TABLE IF EXISTS public.lookup_identifier_reservations;
DROP TABLE IF EXISTS public.lookup_identifier_replacements;

-- Replace DESC index key on lookup_discovery_otp_challenges for Aurora DSQL compatibility.
DROP INDEX IF EXISTS public.idx_lookup_discovery_challenge_digest;
CREATE INDEX idx_lookup_discovery_challenge_digest
  ON public.lookup_discovery_otp_challenges(email_blind_digest, created_at);

-- 1. Consolidated Lookup shard coordination state (probes, shard/schema metadata, job cursors, migration state)
CREATE TABLE public.lookup_coordination_state (
  scope_id TEXT COLLATE "C" NOT NULL,
  namespace TEXT COLLATE "C" NOT NULL CHECK (namespace IN (
    'shard_metadata',
    'schema_metadata',
    'runtime_probe',
    'directory_job_cursor',
    'migration_state'
  )),
  state_key TEXT COLLATE "C" NOT NULL,
  epoch_or_version BIGINT NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  correlation_id TEXT COLLATE "C",
  value_json TEXT CHECK (
    value_json IS NULL OR (jsonb_typeof(value_json::jsonb) IS NOT NULL AND length(value_json) <= 16384)
  ),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  budget_remaining BIGINT NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at BIGINT,
  last_completed_at BIGINT,
  last_error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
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

INSERT INTO public.lookup_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json,
  lease_owner, lease_expires_at, budget_remaining, last_started_at, last_completed_at,
  last_error_code, updated_at
) VALUES
  ('__shard__', 'directory_job_cursor', 'routing_outbox', 0, NULL, '{}', NULL, NULL, 0, NULL, NULL, NULL, 0),
  ('__shard__', 'directory_job_cursor', 'hmac_reindex', 0, NULL, '{}', NULL, NULL, 0, NULL, NULL, NULL, 0),
  ('__shard__', 'directory_job_cursor', 'bucket_counter_reconciliation', 0, NULL, '{"next_bucket":0}', NULL, NULL, 0, NULL, NULL, NULL, 0);

-- 2. Consolidated Lookup identifier reservations & replacement gates
CREATE TABLE public.lookup_identifier_claims (
  claim_kind TEXT COLLATE "C" NOT NULL CHECK (claim_kind IN ('reservation', 'replacement')),
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  tenant_id TEXT COLLATE "C" NOT NULL,
  index_kind TEXT COLLATE "C" NOT NULL CHECK (index_kind IN ('email_exact', 'external_subject')),
  normalization_version BIGINT NOT NULL CHECK (normalization_version >= 1),
  hmac_key_generation BIGINT NOT NULL CHECK (hmac_key_generation >= 1),
  identifier_blind_digest TEXT COLLATE "C" NOT NULL,
  claim_id TEXT COLLATE "C" NOT NULL DEFAULT '',
  account_id TEXT COLLATE "C" NOT NULL,
  claim_state TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C" NOT NULL,
  lease_expires_at BIGINT,
  committed_at BIGINT,
  released_at BIGINT,
  old_virtual_bucket BIGINT CHECK (old_virtual_bucket IS NULL OR old_virtual_bucket BETWEEN 0 AND 4095),
  old_blind_digest TEXT COLLATE "C",
  authoritative_checked_at BIGINT,
  completed_at BIGINT,
  error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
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
  ON public.lookup_identifier_claims(claim_id, hmac_key_generation)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_account
  ON public.lookup_identifier_claims(tenant_id, account_id, claim_kind, claim_state);

CREATE INDEX idx_lookup_identifier_claims_repair
  ON public.lookup_identifier_claims(claim_kind, claim_state, updated_at);

CREATE INDEX idx_lookup_identifier_claims_old_bucket
  ON public.lookup_identifier_claims(old_virtual_bucket, claim_state)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_new_bucket
  ON public.lookup_identifier_claims(virtual_bucket, claim_state)
  WHERE claim_kind = 'replacement';

CREATE INDEX idx_lookup_identifier_claims_reservation_retention
  ON public.lookup_identifier_claims(
    claim_state,
    released_at,
    tenant_id,
    virtual_bucket,
    operation_id
  )
  WHERE claim_kind = 'reservation' AND claim_state = 'released';

CREATE INDEX idx_lookup_identifier_claims_replacement_retention
  ON public.lookup_identifier_claims(
    claim_state,
    completed_at,
    tenant_id,
    virtual_bucket,
    claim_id,
    hmac_key_generation
  )
  WHERE claim_kind = 'replacement' AND claim_state = 'completed';
