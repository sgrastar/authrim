-- AWS state schema for the relying parties a browser session has issued tokens to, read when the
-- session ends to send their logout notices. One row per (session, client). Each registration
-- moves the whole session's expiry later, never earlier; an expired row counts as absent. The alias
-- from an ID token's `sid` to its session is a transient-state row of kind 'oidc_sid_alias'.
CREATE TABLE IF NOT EXISTS authrim_aws_session_clients (
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 512),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 512),
  record_id TEXT NOT NULL,
  oidc_sid TEXT CHECK (oidc_sid IS NULL OR length(oidc_sid) BETWEEN 1 AND 512),
  oidc_sub TEXT CHECK (oidc_sub IS NULL OR length(oidc_sub) BETWEEN 1 AND 512),
  -- Epoch seconds, as the records carry them.
  first_token_at BIGINT NOT NULL,
  last_token_at BIGINT NOT NULL,
  last_seen_at BIGINT,
  expires_at_ms BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, session_id, client_id),
  CHECK (last_token_at >= first_token_at)
);

CREATE INDEX IF NOT EXISTS authrim_aws_session_clients_expiry
  ON authrim_aws_session_clients (expires_at_ms);
