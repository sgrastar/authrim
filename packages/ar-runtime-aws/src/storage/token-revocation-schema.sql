-- AWS state schema for revoked token JWT IDs. A row says the token is revoked until
-- `expires_at_ms`; an expired row counts as absent, so correctness never depends on pruning.
-- Writes keep the later of two expiries in one conditional upsert, so no write can shorten an entry.
CREATE TABLE IF NOT EXISTS authrim_aws_revoked_tokens (
  tenant_id TEXT NOT NULL,
  jti TEXT NOT NULL CHECK (length(jti) BETWEEN 1 AND 256),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 256),
  -- When the entry that is live now was first written; kept while it is extended.
  revoked_at_ms BIGINT NOT NULL CHECK (revoked_at_ms > 0),
  expires_at_ms BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, jti),
  CHECK (expires_at_ms > revoked_at_ms)
);

CREATE INDEX IF NOT EXISTS authrim_aws_revoked_tokens_expiry
  ON authrim_aws_revoked_tokens (expires_at_ms);
