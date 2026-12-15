-- =============================================================================
-- lookup_identifiers.retired_at: an identifier index retired by an account deletion
-- =============================================================================
-- A retired row is final: it stays disabled for good. The CHECK refuses a pending or active
-- lifecycle on a row that carries retired_at, so no revival, cutover or bucket copy can
-- bring a deleted account's index back. Nothing ever clears the column.
-- =============================================================================

ALTER TABLE lookup_identifiers ADD COLUMN retired_at BIGINT;

ALTER TABLE lookup_identifiers
  ADD CONSTRAINT lookup_identifiers_retired_at_check CHECK (
    retired_at IS NULL OR lifecycle_state = 'disabled'
  );
