-- =============================================================================
-- v0.6.0 Step 2-A: Drop Legacy users_pii, audit_log_pii, and Stray Core TOTP Tables
-- =============================================================================

ALTER TABLE guest_pii_erasure_markers
  DROP CONSTRAINT IF EXISTS guest_pii_erasure_markers_check;

ALTER TABLE guest_pii_erasure_markers
  ADD CONSTRAINT guest_pii_erasure_markers_check CHECK (
    (
      state = 'deleted'
      AND operation_id IS NULL
      AND boundary_id IS NULL
      AND source_started_at_ms IS NULL
      AND permit_table IS NULL
      AND permit_keys_json IS NULL
    ) OR (
      state = 'erasing'
      AND operation_id IS NOT NULL
      AND boundary_id IS NOT NULL
      AND source_started_at_ms IS NOT NULL
      AND length(operation_id) >= 1
      AND length(operation_id) <= 256
      AND length(boundary_id) = 78
      AND source_started_at_ms >= 1
      AND source_started_at_ms <= 9007199254740991
      AND (
        (permit_table IS NULL AND permit_keys_json IS NULL) OR (
          permit_table IS NOT NULL
          AND permit_keys_json IS NOT NULL
          AND permit_table = ANY (ARRAY[
            'identity_sensitive_values',
            'linked_identities',
            'subject_identifiers',
            'pairwise_subject_identifiers',
            'guest_upgrade_operations',
            'identity_identifier_replacement_challenges',
            'identity_identifier_replacement_operations',
            'identity_identifier_replacement_history',
            'identity_identifier_replacement_outbox',
            'external_identifier_unlink_operations',
            'user_anonymization_map'
          ])
          AND length(permit_keys_json) <= 8192
          AND jsonb_typeof(permit_keys_json::jsonb) = 'array'
          AND jsonb_array_length(permit_keys_json::jsonb) >= 1
          AND jsonb_array_length(permit_keys_json::jsonb) <= 16
        )
      )
    )
  );

DROP TRIGGER IF EXISTS trg_guest_pii_users_pii ON users_pii;
DROP TABLE IF EXISTS users_pii;
DROP TABLE IF EXISTS audit_log_pii;
DROP TABLE IF EXISTS totp_backup_codes;
DROP TABLE IF EXISTS totp_credentials;
