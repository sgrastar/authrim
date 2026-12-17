-- AWS state schema for authorization codes: the authority that stores a code, redeems it once,
-- records the tokens issued from it, detects replay and holds the revocations a replay owes.
-- Plain tables and constraints only: every invariant that spans rows is kept by conditional
-- single-statement writes in the store (compare-and-swap on a revision), never by database code.

-- An earlier schema admitted codes through a database function under an advisory lock. It is
-- removed here; readiness refuses a database where it is still present.
DROP FUNCTION IF EXISTS authrim_aws_store_authorization_code(
  TEXT, TEXT, CHAR(64), TEXT, JSONB, INTEGER, INTEGER
);

CREATE TABLE IF NOT EXISTS authrim_aws_authorization_codes (
  tenant_id TEXT NOT NULL,
  -- Only the SHA-256 of the code is stored: the code itself is a bearer secret.
  code_sha256 CHAR(64) NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  -- The immutable grant the code was issued for (redirect URI, scope, PKCE, nonce, claims, ...).
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL CHECK (expires_at_ms > created_at_ms),
  -- The grant bound and its provenance; an admin or agent code has neither.
  revocation_bound_at_ms BIGINT CHECK (revocation_bound_at_ms IS NULL OR revocation_bound_at_ms > 0),
  bound_source TEXT CHECK (
    bound_source IS NULL
    OR bound_source IN ('supplied', 'tier2_unbounded', 'store_assigned', 'store_unbounded')
  ),
  grant_state TEXT NOT NULL DEFAULT 'issued'
    CHECK (grant_state IN ('issued', 'consumed', 'registered', 'replayed')),
  -- The redeeming request's identifier, written by the one consume that wins.
  redemption_id TEXT CHECK (redemption_id IS NULL OR length(redemption_id) BETWEEN 1 AND 128),
  access_token_jti TEXT,
  refresh_token_jti TEXT,
  access_token_expires_at_ms BIGINT,
  finalized_at_ms BIGINT,
  -- The refresh family a registration named ({owner, clientId}), for a later replay's owner.
  issued_refresh_family JSONB CHECK (
    issued_refresh_family IS NULL OR jsonb_typeof(issued_refresh_family) = 'object'
  ),
  -- Revocations a replay or an abandoned issuance owes, with their settlement state.
  obligations JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(obligations) = 'array'),
  -- The earliest due attempt of a live pending obligation; NULL when none is pending.
  next_attempt_at_ms BIGINT,
  -- When the row may be deleted; NULL while an obligation without an end is pending.
  delete_after_ms BIGINT,
  -- Advanced by every change after the insert: the compare-and-swap token of every write.
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  -- Chosen by the writer before each write, so a writer whose connection failed around the
  -- statement can tell on its next read whether the write committed.
  last_write_id TEXT,
  PRIMARY KEY (tenant_id, code_sha256),
  CHECK ((grant_state = 'issued') = (redemption_id IS NULL)),
  CHECK (grant_state <> 'registered' OR finalized_at_ms IS NOT NULL),
  CHECK (grant_state <> 'consumed' OR finalized_at_ms IS NULL),
  CHECK (grant_state <> 'issued' OR (
    access_token_jti IS NULL AND refresh_token_jti IS NULL AND finalized_at_ms IS NULL
    AND jsonb_array_length(obligations) = 0
  )),
  CHECK (CASE WHEN bound_source IN ('supplied', 'store_assigned')
              THEN revocation_bound_at_ms IS NOT NULL
              ELSE revocation_bound_at_ms IS NULL END)
);

CREATE INDEX IF NOT EXISTS authrim_aws_authorization_codes_user_expiry
  ON authrim_aws_authorization_codes (tenant_id, user_id, expires_at_ms);

CREATE INDEX IF NOT EXISTS authrim_aws_authorization_codes_next_attempt
  ON authrim_aws_authorization_codes (next_attempt_at_ms);

CREATE INDEX IF NOT EXISTS authrim_aws_authorization_codes_delete_after
  ON authrim_aws_authorization_codes (delete_after_ms);

-- One row per user: the live codes the user holds ({v:1, live:[{h, exp}]}), so the per-user
-- code limit is admitted by a compare-and-swap on `revision` in the same statement that inserts
-- the code.
CREATE TABLE IF NOT EXISTS authrim_aws_authorization_code_admissions (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  -- The latest expiry among the live entries; the row may be removed once it has passed.
  latest_expires_at_ms BIGINT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision >= 0),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS authrim_aws_authorization_code_admissions_expiry
  ON authrim_aws_authorization_code_admissions (latest_expires_at_ms);
