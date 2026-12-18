-- AWS state schema for refresh token families: one row per family, at most one per user and
-- client. Rotation, revocation and replacement are conditional single-statement writes in the
-- store (compare-and-swap on `revision`); no database code keeps an invariant here.

CREATE TABLE IF NOT EXISTS authrim_aws_refresh_families (
  tenant_id TEXT NOT NULL,
  -- The JWT ID the family was issued with (its first token): every later token names it (`fid`).
  family_id TEXT NOT NULL CHECK (length(family_id) BETWEEN 1 AND 256),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 256),
  user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 512),
  -- The rotation counter and the JWT ID of the family's latest token.
  version BIGINT NOT NULL CHECK (version >= 1),
  last_jti TEXT NOT NULL CHECK (length(last_jti) BETWEEN 1 AND 256),
  last_used_at_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  -- When the family ends; a sliding rotation moves it on.
  expires_at_ms BIGINT NOT NULL,
  allowed_scope TEXT NOT NULL,
  resource_aud JSONB,
  auth_context JSONB CHECK (auth_context IS NULL OR jsonb_typeof(auth_context) = 'object'),
  consent_generation BIGINT CHECK (consent_generation IS NULL OR consent_generation >= 0),
  release_approval JSONB CHECK (release_approval IS NULL OR jsonb_typeof(release_approval) = 'array'),
  issued_subject TEXT,
  -- The grant bound and its provenance; a non-account family has neither.
  revocation_bound_at_ms BIGINT CHECK (revocation_bound_at_ms IS NULL OR revocation_bound_at_ms > 0),
  bound_source TEXT CHECK (
    bound_source IS NULL
    OR bound_source IN ('supplied', 'store_assigned', 'store_unbounded', 'legacy_clamped')
  ),
  -- The browser session the grant came from and the sid its ID token carried.
  session_id TEXT,
  sid TEXT,
  -- Set once when the family is revoked; the row is kept briefly so a late writer reads why.
  revoked_at_ms BIGINT,
  revoked_reason TEXT,
  -- When the row may be removed: the family's end while live, shortly after its revocation.
  delete_after_ms BIGINT NOT NULL,
  -- Advanced by every write: the compare-and-swap token.
  revision BIGINT NOT NULL CHECK (revision >= 1),
  -- Chosen by the writer before each write, so a writer whose connection failed around the
  -- statement can tell on its next read whether the write committed.
  last_write_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, family_id),
  UNIQUE (tenant_id, client_id, user_id),
  CHECK (expires_at_ms > created_at_ms),
  CHECK ((revoked_at_ms IS NULL) = (revoked_reason IS NULL)),
  CHECK (CASE WHEN bound_source IN ('supplied', 'store_assigned', 'legacy_clamped')
              THEN revocation_bound_at_ms IS NOT NULL
              ELSE revocation_bound_at_ms IS NULL END)
);

CREATE INDEX IF NOT EXISTS authrim_aws_refresh_families_user
  ON authrim_aws_refresh_families (tenant_id, user_id);

CREATE INDEX IF NOT EXISTS authrim_aws_refresh_families_delete_after
  ON authrim_aws_refresh_families (delete_after_ms);
