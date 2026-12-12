-- =============================================================================
-- v0.6.0 Step 2-A: Drop Legacy users_pii and audit_log_pii Tables
-- =============================================================================

DROP TABLE IF EXISTS users_pii;
DROP TABLE IF EXISTS audit_log_pii;

-- Rebuild guest_pii_erasure_markers without retired 'users_pii' permit_table entry.
-- PRAGMA legacy_alter_table = ON prevents SQLite from rejecting the intermediate
-- DROP+RENAME while triggers on sibling PII tables reference guest_pii_erasure_markers.
PRAGMA legacy_alter_table = ON;

DROP TRIGGER IF EXISTS trg_guest_pii_marker_no_delete;
DROP TRIGGER IF EXISTS trg_guest_pii_marker_insert;
DROP TRIGGER IF EXISTS trg_guest_pii_marker_update;

CREATE TABLE guest_pii_erasure_markers_new (
  schema_version INTEGER NOT NULL CHECK(schema_version=1),
  tenant_id TEXT NOT NULL CHECK(length(tenant_id) BETWEEN 1 AND 256),
  user_id TEXT NOT NULL CHECK(length(user_id) BETWEEN 1 AND 256),
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 512),
  account_route_generation INTEGER NOT NULL CHECK(account_route_generation BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK(state IN ('erasing','deleted')),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  operation_id TEXT,
  boundary_id TEXT,
  source_started_at_ms INTEGER,
  permit_table TEXT,
  permit_keys_json TEXT,
  PRIMARY KEY(tenant_id,user_id),
  UNIQUE(tenant_id,account_id),
  CHECK((state='deleted' AND operation_id IS NULL AND boundary_id IS NULL AND source_started_at_ms IS NULL
      AND permit_table IS NULL AND permit_keys_json IS NULL)
    OR (state='erasing' AND operation_id IS NOT NULL AND boundary_id IS NOT NULL AND source_started_at_ms IS NOT NULL
      AND length(operation_id) BETWEEN 1 AND 256 AND length(boundary_id)=78
      AND source_started_at_ms BETWEEN 1 AND 9007199254740991
      AND ((permit_table IS NULL AND permit_keys_json IS NULL)
        OR (permit_table IS NOT NULL AND permit_keys_json IS NOT NULL AND permit_table IN ('identity_sensitive_values','linked_identities','subject_identifiers','pairwise_subject_identifiers','guest_upgrade_operations','identity_identifier_replacement_challenges','identity_identifier_replacement_operations','identity_identifier_replacement_history','identity_identifier_replacement_outbox','external_identifier_unlink_operations','user_anonymization_map') AND length(permit_keys_json)<=8192 AND json_valid(permit_keys_json) AND json_type(permit_keys_json)='array' AND json_array_length(permit_keys_json) BETWEEN 1 AND 16))))
);
INSERT INTO guest_pii_erasure_markers_new SELECT * FROM guest_pii_erasure_markers;
DROP TABLE guest_pii_erasure_markers;
ALTER TABLE guest_pii_erasure_markers_new RENAME TO guest_pii_erasure_markers;

PRAGMA legacy_alter_table = OFF;

CREATE TRIGGER trg_guest_pii_marker_no_delete BEFORE DELETE ON guest_pii_erasure_markers BEGIN
  SELECT RAISE(ABORT,'guest_pii_marker_immutable');
END;

CREATE TRIGGER trg_guest_pii_marker_insert BEFORE INSERT ON guest_pii_erasure_markers BEGIN
  SELECT RAISE(ABORT,'guest_pii_marker_initial_invalid') WHERE (NEW.permit_table IS NOT NULL OR NEW.permit_keys_json IS NOT NULL OR (NEW.state='erasing' AND NEW.revision<>1));
  SELECT RAISE(ABORT,'guest_pii_marker_identity_conflict') WHERE (EXISTS(SELECT 1 FROM guest_pii_erasure_markers WHERE tenant_id=NEW.tenant_id AND (user_id=NEW.user_id OR account_id=NEW.account_id)));
  SELECT RAISE(ABORT,'guest_pii_admission_unavailable') WHERE (NOT EXISTS(SELECT 1 FROM guest_pii_mutation_epoch WHERE id=1));
  UPDATE guest_pii_mutation_epoch SET revision=revision+1 WHERE id=1;
END;

CREATE TRIGGER trg_guest_pii_marker_update BEFORE UPDATE ON guest_pii_erasure_markers BEGIN
  SELECT RAISE(ABORT,'guest_pii_marker_immutable') WHERE (NEW.schema_version IS NOT OLD.schema_version OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.user_id IS NOT OLD.user_id OR NEW.account_id IS NOT OLD.account_id OR NEW.account_route_generation IS NOT OLD.account_route_generation OR NOT (OLD.state='erasing' AND (
    (NEW.state='deleted' AND OLD.permit_table IS NULL AND OLD.permit_keys_json IS NULL AND NEW.revision=OLD.revision+1)
    OR (NEW.state='erasing' AND NEW.operation_id IS OLD.operation_id AND NEW.boundary_id IS OLD.boundary_id
      AND NEW.source_started_at_ms IS OLD.source_started_at_ms AND (
        (OLD.permit_table IS NULL AND OLD.permit_keys_json IS NULL AND NEW.permit_table IS NOT NULL AND NEW.permit_keys_json IS NOT NULL AND NEW.revision=OLD.revision)
        OR (OLD.permit_table IS NOT NULL AND OLD.permit_keys_json IS NOT NULL AND NEW.permit_table IS NULL AND NEW.permit_keys_json IS NULL AND NEW.revision=OLD.revision+1)
      )))
  ));
  SELECT RAISE(ABORT,'guest_pii_admission_unavailable') WHERE (NOT EXISTS(SELECT 1 FROM guest_pii_mutation_epoch WHERE id=1));
  UPDATE guest_pii_mutation_epoch SET revision=revision+1 WHERE id=1;
END;
