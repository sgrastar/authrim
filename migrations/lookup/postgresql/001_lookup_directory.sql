-- Migration: 001_lookup_directory.sql
-- Logical stream: lookup-postgresql
-- Description: Complete 1:1 PostgreSQL schema for the Lookup family (translated from
--              migrations/lookup/d1/001_0_5_0_lookup_baseline.sql with zero triggers).
--              Follows the v0.6.0 multi-cloud portability contract:
--              - Identifier/code/digest TEXT columns use COLLATE "C" to match SQLite BINARY order.
--              - All INTEGER columns are BIGINT (normalized to safe JS numbers by PostgresAdapter).
--              - JSON text columns use jsonb cast validation while remaining TEXT on the wire.
--              - Zero triggers: counter and disabled_at updates are performed explicitly in batches.

CREATE TABLE lookup_identifiers (
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  index_kind TEXT COLLATE "C" NOT NULL CHECK (index_kind IN ('email_exact', 'external_subject', 'account_id')),
  normalization_version BIGINT NOT NULL CHECK (normalization_version >= 1),
  hmac_key_generation BIGINT NOT NULL CHECK (hmac_key_generation >= 1),
  identifier_blind_digest TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  route_schema_version BIGINT NOT NULL CHECK (route_schema_version >= 1),
  account_route_generation BIGINT NOT NULL CHECK (account_route_generation >= 1),
  required_binding_route_generation BIGINT NOT NULL CHECK (required_binding_route_generation >= 1),
  residency_policy_id TEXT COLLATE "C" NOT NULL,
  route_projection_json TEXT NOT NULL CHECK (jsonb_typeof(route_projection_json::jsonb) IS NOT NULL),
  tenant_lifecycle_state TEXT COLLATE "C" NOT NULL
    CHECK (tenant_lifecycle_state IN ('creating', 'active', 'quarantining', 'quarantined', 'disabled')),
  runtime_route_status TEXT COLLATE "C" NOT NULL
    CHECK (runtime_route_status IN ('pending', 'active', 'quarantining', 'disabled')),
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (lifecycle_state IN ('pending', 'active', 'disabled')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  disabled_at BIGINT,
  PRIMARY KEY (
    virtual_bucket,
    index_kind,
    normalization_version,
    hmac_key_generation,
    identifier_blind_digest,
    tenant_id,
    account_id
  ),
  CHECK (lifecycle_state <> 'active' OR
         (tenant_lifecycle_state = 'active' AND runtime_route_status = 'active'))
);

CREATE TABLE lookup_tenant_aliases (
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  alias_kind TEXT COLLATE "C" NOT NULL CHECK (alias_kind IN (
    'tenant_code',
    'tenant_slug',
    'environment_tenant',
    'client_id',
    'invitation_token',
    'custom_domain'
  )),
  alias_sha256_digest TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  route_schema_version BIGINT NOT NULL CHECK (route_schema_version >= 1),
  route_projection_json TEXT NOT NULL CHECK (jsonb_typeof(route_projection_json::jsonb) IS NOT NULL),
  tenant_lifecycle_state TEXT COLLATE "C" NOT NULL
    CHECK (tenant_lifecycle_state IN ('creating', 'active', 'quarantining', 'quarantined', 'disabled')),
  runtime_route_status TEXT COLLATE "C" NOT NULL
    CHECK (runtime_route_status IN ('pending', 'active', 'quarantining', 'disabled')),
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (lifecycle_state IN ('pending', 'active', 'disabled')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  disabled_at BIGINT,
  PRIMARY KEY (virtual_bucket, alias_kind, alias_sha256_digest, tenant_id),
  CHECK (lifecycle_state <> 'active' OR
         (tenant_lifecycle_state = 'active' AND runtime_route_status = 'active'))
);

CREATE TABLE lookup_identifier_reservations (
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  tenant_id TEXT COLLATE "C" NOT NULL,
  index_kind TEXT COLLATE "C" NOT NULL CHECK (index_kind IN ('email_exact', 'external_subject')),
  normalization_version BIGINT NOT NULL CHECK (normalization_version >= 1),
  hmac_key_generation BIGINT NOT NULL CHECK (hmac_key_generation >= 1),
  identifier_blind_digest TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  reservation_state TEXT COLLATE "C" NOT NULL DEFAULT 'reserved'
    CHECK (reservation_state IN ('reserved', 'committed', 'releasing', 'released', 'repair_required')),
  operation_id TEXT COLLATE "C" NOT NULL,
  lease_expires_at BIGINT,
  created_at BIGINT NOT NULL,
  committed_at BIGINT,
  released_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (
    virtual_bucket,
    tenant_id,
    index_kind,
    normalization_version,
    hmac_key_generation,
    identifier_blind_digest
  ),
  CHECK ((reservation_state = 'released' AND released_at IS NOT NULL) OR reservation_state <> 'released')
);

CREATE TABLE lookup_bucket_counters (
  virtual_bucket BIGINT PRIMARY KEY CHECK (virtual_bucket BETWEEN 0 AND 4095),
  estimated_active_identifier_count BIGINT NOT NULL DEFAULT 0
    CHECK (estimated_active_identifier_count >= 0),
  estimated_active_alias_count BIGINT NOT NULL DEFAULT 0
    CHECK (estimated_active_alias_count >= 0),
  exact_count_checked_at BIGINT,
  reconciliation_cursor TEXT COLLATE "C",
  reconciliation_error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
  successful_route_publication_count BIGINT NOT NULL DEFAULT 0
    CHECK (successful_route_publication_count >= 0),
  publication_counter_updated_at BIGINT NOT NULL DEFAULT 0
    CHECK (publication_counter_updated_at >= 0)
);

INSERT INTO lookup_bucket_counters (
  virtual_bucket,
  estimated_active_identifier_count,
  estimated_active_alias_count,
  exact_count_checked_at,
  reconciliation_cursor,
  reconciliation_error_code,
  updated_at,
  successful_route_publication_count,
  publication_counter_updated_at
)
SELECT
  bucket,
  0,
  0,
  __AUTHRIM_NOW_EPOCH_SECONDS__,
  'bootstrap',
  NULL,
  __AUTHRIM_NOW_EPOCH_SECONDS__,
  0,
  __AUTHRIM_NOW_EPOCH_SECONDS__
FROM generate_series(0, 4095) AS bucket;

CREATE TABLE lookup_migration_state (
  stream_id TEXT COLLATE "C" NOT NULL,
  migration_id TEXT COLLATE "C" NOT NULL,
  release_id TEXT COLLATE "C" NOT NULL,
  manifest_digest TEXT COLLATE "C" NOT NULL CHECK (length(manifest_digest) = 64),
  sql_digest TEXT COLLATE "C" NOT NULL CHECK (length(sql_digest) = 64),
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('pending', 'applying', 'applied', 'failed')),
  operation_id TEXT COLLATE "C" NOT NULL,
  applied_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (stream_id, migration_id)
);

CREATE TABLE lookup_identifier_replacements (
  replacement_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  index_kind TEXT COLLATE "C" NOT NULL CHECK (index_kind IN ('email_exact', 'external_subject')),
  normalization_version BIGINT NOT NULL CHECK (normalization_version >= 1),
  hmac_key_generation BIGINT NOT NULL CHECK (hmac_key_generation >= 1),
  old_virtual_bucket BIGINT NOT NULL CHECK (old_virtual_bucket BETWEEN 0 AND 4095),
  old_blind_digest TEXT COLLATE "C" NOT NULL CHECK (length(old_blind_digest) = 64),
  new_virtual_bucket BIGINT NOT NULL CHECK (new_virtual_bucket BETWEEN 0 AND 4095),
  new_blind_digest TEXT COLLATE "C" NOT NULL CHECK (length(new_blind_digest) = 64),
  gate_state TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (gate_state IN ('pending', 'authoritative_verified', 'completed', 'blocked')),
  authoritative_checked_at BIGINT,
  completed_at BIGINT,
  error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (replacement_id, hmac_key_generation),
  CHECK (old_blind_digest <> new_blind_digest),
  CHECK ((gate_state IN ('authoritative_verified', 'completed') AND
          authoritative_checked_at IS NOT NULL) OR
         gate_state IN ('pending', 'blocked')),
  CHECK ((gate_state = 'completed' AND completed_at IS NOT NULL) OR gate_state <> 'completed')
);

CREATE TABLE authrim_runtime_probes (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  role TEXT COLLATE "C" NOT NULL,
  probe_kind TEXT COLLATE "C" NOT NULL,
  nonce TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE lookup_directory_job_cursors (
  job_class TEXT COLLATE "C" PRIMARY KEY NOT NULL
    CHECK (job_class IN ('routing_outbox', 'hmac_reindex', 'bucket_counter_reconciliation')),
  owner_id TEXT COLLATE "C",
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  lease_expires_at BIGINT,
  cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(cursor_json::jsonb) IS NOT NULL AND length(cursor_json) <= 4096),
  budget_remaining BIGINT NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at BIGINT,
  last_completed_at BIGINT,
  last_error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
  CHECK (
    (owner_id IS NULL AND lease_expires_at IS NULL) OR
    (owner_id IS NOT NULL AND lease_expires_at IS NOT NULL)
  )
);

INSERT INTO lookup_directory_job_cursors VALUES ('routing_outbox', NULL, 0, NULL, '{}', 0, NULL, NULL, NULL, 0);
INSERT INTO lookup_directory_job_cursors VALUES ('hmac_reindex', NULL, 0, NULL, '{}', 0, NULL, NULL, NULL, 0);
INSERT INTO lookup_directory_job_cursors VALUES ('bucket_counter_reconciliation', NULL, 0, NULL, '{"next_bucket":0}', 0, NULL, NULL, NULL, 0);

CREATE TABLE lookup_discovery_otp_challenges (
  challenge_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  normalization_version BIGINT NOT NULL CHECK (normalization_version >= 1),
  email_blind_digest TEXT COLLATE "C" NOT NULL,
  hmac_key_generation BIGINT NOT NULL CHECK (hmac_key_generation >= 1),
  previous_email_blind_digest TEXT COLLATE "C",
  previous_hmac_key_generation BIGINT
    CHECK (previous_hmac_key_generation IS NULL OR previous_hmac_key_generation >= 1),
  previous_virtual_bucket BIGINT
    CHECK (previous_virtual_bucket IS NULL OR previous_virtual_bucket BETWEEN 0 AND 4095),
  otp_verifier TEXT COLLATE "C" NOT NULL,
  delivery_state TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'sent', 'failed', 'unavailable')),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  attempt_limit BIGINT NOT NULL CHECK (attempt_limit BETWEEN 1 AND 20),
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT,
  rate_limit_ip_digest TEXT COLLATE "C",
  rate_limit_device_digest TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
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

CREATE TABLE lookup_schema_metadata (
  metadata_key TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  metadata_value TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE migration_metadata (
  id TEXT COLLATE "C" PRIMARY KEY DEFAULT 'global' NOT NULL,
  current_version BIGINT NOT NULL DEFAULT 0,
  last_migration_at BIGINT,
  environment TEXT COLLATE "C" DEFAULT 'development',
  metadata_json TEXT
);

CREATE INDEX idx_lookup_identifiers_exact_active
  ON lookup_identifiers(
    virtual_bucket,
    index_kind,
    hmac_key_generation,
    identifier_blind_digest,
    lifecycle_state
  );

CREATE INDEX idx_lookup_identifiers_account
  ON lookup_identifiers(tenant_id, account_id, lifecycle_state);

CREATE INDEX idx_lookup_identifiers_route_generation
  ON lookup_identifiers(account_route_generation, required_binding_route_generation);

CREATE INDEX idx_lookup_tenant_aliases_exact_active
  ON lookup_tenant_aliases(virtual_bucket, alias_kind, alias_sha256_digest, lifecycle_state);

CREATE UNIQUE INDEX idx_lookup_tenant_aliases_unique_live
  ON lookup_tenant_aliases(virtual_bucket, alias_kind, alias_sha256_digest)
  WHERE lifecycle_state <> 'disabled'
    AND alias_kind IN ('tenant_code', 'tenant_slug', 'invitation_token', 'custom_domain');

CREATE INDEX idx_lookup_identifier_reservations_account
  ON lookup_identifier_reservations(tenant_id, account_id, reservation_state);

CREATE INDEX idx_lookup_identifier_reservations_repair
  ON lookup_identifier_reservations(reservation_state, updated_at);

CREATE INDEX idx_lookup_identifier_replacements_repair
  ON lookup_identifier_replacements(gate_state, updated_at);

CREATE INDEX idx_lookup_identifier_replacements_old_bucket
  ON lookup_identifier_replacements(old_virtual_bucket, gate_state);

CREATE INDEX idx_lookup_identifier_replacements_new_bucket
  ON lookup_identifier_replacements(new_virtual_bucket, gate_state);

CREATE INDEX idx_lookup_identifiers_retention
  ON lookup_identifiers(
    lifecycle_state,
    disabled_at,
    tenant_id,
    virtual_bucket,
    index_kind,
    normalization_version,
    hmac_key_generation,
    identifier_blind_digest,
    account_id
  )
  WHERE lifecycle_state = 'disabled';

CREATE INDEX idx_lookup_tenant_aliases_retention
  ON lookup_tenant_aliases(
    lifecycle_state,
    disabled_at,
    tenant_id,
    virtual_bucket,
    alias_kind,
    alias_sha256_digest
  )
  WHERE lifecycle_state = 'disabled';

CREATE INDEX idx_lookup_identifier_reservations_retention
  ON lookup_identifier_reservations(
    reservation_state,
    released_at,
    tenant_id,
    virtual_bucket,
    operation_id
  )
  WHERE reservation_state = 'released';

CREATE INDEX idx_lookup_identifier_replacements_retention
  ON lookup_identifier_replacements(
    gate_state,
    completed_at,
    tenant_id,
    new_virtual_bucket,
    replacement_id,
    hmac_key_generation
  )
  WHERE gate_state = 'completed';

CREATE INDEX idx_lookup_discovery_challenge_digest
  ON lookup_discovery_otp_challenges(email_blind_digest, created_at DESC);

CREATE INDEX idx_lookup_discovery_challenge_expiry
  ON lookup_discovery_otp_challenges(expires_at, consumed_at);

CREATE INDEX idx_lookup_discovery_otp_cleanup
  ON lookup_discovery_otp_challenges(consumed_at, expires_at, virtual_bucket, challenge_id);
