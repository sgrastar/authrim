-- Migration: 007_consolidate_snapshot_boundaries.sql
-- Stream: core-d1
-- Description: Consolidate legacy tenant_backup_snapshots, tenant_backup_preimages, and
--              tenant_backup_restore_targets into trigger-free core_snapshot_boundaries,
--              and update statement_consent_operation_insert_guard to read core_snapshot_boundaries.

PRAGMA foreign_keys = OFF;

DROP TRIGGER IF EXISTS tenant_backup_snapshot_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_snapshot_state_monotonic;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_identity;
DROP TRIGGER IF EXISTS tenant_backup_restore_target_monotonic;

DROP TABLE IF EXISTS tenant_backup_preimages;
DROP TABLE IF EXISTS tenant_backup_restore_targets;
DROP TABLE IF EXISTS tenant_backup_snapshots;

CREATE TABLE core_snapshot_boundaries (
  boundary_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  boundary_kind TEXT NOT NULL CHECK (
    boundary_kind IN ('backup_snapshot', 'restore_target', 'placement_capture')
  ),
  state TEXT NOT NULL CHECK (
    (boundary_kind = 'backup_snapshot' AND state IN ('capturing', 'sealed', 'invalid'))
    OR (boundary_kind = 'restore_target' AND state IN ('loading', 'sealed', 'invalid'))
    OR (boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed', 'canceled'))
  ),
  boundary_clock INTEGER NOT NULL,
  operation_id TEXT,
  resource_id TEXT,
  tenant_key TEXT,
  exclusive_lock_key TEXT CHECK (
    (boundary_kind = 'restore_target' AND exclusive_lock_key = 'restore_target')
    OR (boundary_kind <> 'restore_target' AND exclusive_lock_key IS NULL)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_core_snapshot_boundaries_exclusive_restore
  ON core_snapshot_boundaries(exclusive_lock_key)
  WHERE exclusive_lock_key IS NOT NULL;
CREATE UNIQUE INDEX idx_core_snapshot_boundaries_active_placement
  ON core_snapshot_boundaries(tenant_id, boundary_kind)
  WHERE boundary_kind = 'placement_capture' AND state IN ('capturing', 'write_fenced', 'cutover_committed');
CREATE INDEX idx_core_snapshot_boundaries_tenant
  ON core_snapshot_boundaries(tenant_id, boundary_kind, state, boundary_id);

DROP TRIGGER IF EXISTS statement_consent_operation_insert_guard;
CREATE TRIGGER statement_consent_operation_insert_guard BEFORE INSERT ON statement_consent_operations
WHEN NOT (NEW.is_terminal=1 AND NEW.status IN ('applied','rejected')
    AND EXISTS (SELECT 1 FROM core_snapshot_boundaries t WHERE t.tenant_id=NEW.tenant_id
      AND t.boundary_kind='restore_target' AND t.state='loading'
      AND t.lease_expires_at>CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
      AND NEW.physical_id=t.resource_id AND NEW.restore_epoch=t.operation_id AND NEW.account_id='restore:' || t.resource_id)
    AND NOT EXISTS (SELECT 1 FROM statement_consent_operations o WHERE o.tenant_id=NEW.tenant_id AND o.operation_id=NEW.operation_id)) AND (NEW.status <> 'executing' OR NEW.is_terminal <> 0 OR EXISTS (SELECT 1 FROM statement_consent_operations o WHERE o.tenant_id = NEW.tenant_id AND (o.operation_id = NEW.operation_id OR (o.user_id = NEW.user_id AND o.statement_id = NEW.statement_id AND o.is_terminal = 0))) OR (NOT (json_extract(NEW.after_json, '$.tenant_id') IS NEW.tenant_id) OR NOT (json_extract(NEW.after_json, '$.user_id') IS NEW.user_id) OR NOT (json_extract(NEW.after_json, '$.statement_id') IS NEW.statement_id)
      OR (NEW.is_noop = 1 AND (NEW.action <> 'grant' OR json(NEW.after_json) <> json(NEW.before_json) OR json_extract(NEW.after_json, '$.status') <> 'granted'))
      OR (NEW.is_noop = 0 AND (json_extract(NEW.history_json, '$.id') <> ('sc_' || NEW.operation_id || ':' || NEW.tenant_id)
        OR NOT (json_extract(NEW.history_json, '$.tenant_id') IS NEW.tenant_id)
        OR NOT (json_extract(NEW.history_json, '$.user_id') IS NEW.user_id)
        OR NOT (json_extract(NEW.history_json, '$.statement_id') IS NEW.statement_id)
        OR NOT (json_extract(NEW.history_json, '$.status_before') IS json_extract(NEW.before_json, '$.status'))
        OR NOT (json_extract(NEW.history_json, '$.status_after') IS json_extract(NEW.after_json, '$.status'))
        OR NOT (json_extract(NEW.history_json, '$.version_id_after') IS json_extract(NEW.after_json, '$.version_id'))
        OR NOT (json_extract(NEW.history_json, '$.version_after') IS json_extract(NEW.after_json, '$.version'))
        OR (NEW.action = 'grant' AND (json_extract(NEW.after_json, '$.status') <> 'granted' OR json_extract(NEW.history_json, '$.action') NOT IN ('granted','version_upgraded')))
        OR (NEW.action = 'withdraw' AND (json_extract(NEW.after_json, '$.status') <> 'withdrawn' OR json_extract(NEW.history_json, '$.action') <> 'withdrawn'))
        OR (NEW.action = 'deny' AND (json_extract(NEW.after_json, '$.status') NOT IN ('denied','withdrawn') OR json_extract(NEW.history_json, '$.action') NOT IN ('denied','withdrawn')))))
      OR (NEW.before_json IS NOT NULL AND (json_extract(NEW.after_json, '$.id') <> json_extract(NEW.before_json, '$.id')
        OR json_extract(NEW.after_json, '$.created_at') <> json_extract(NEW.before_json, '$.created_at')
        OR json_extract(NEW.after_json, '$.updated_at') < json_extract(NEW.before_json, '$.updated_at'))) OR (NEW.is_noop = 0 AND NOT ((json_extract(NEW.history_json, '$.content_hash_after') IS json_extract(NEW.after_json, '$.content_hash')) AND (json_extract(NEW.history_json, '$.version_id_after') IS json_extract(NEW.after_json, '$.version_id')) AND (json_extract(NEW.history_json, '$.version_after') IS json_extract(NEW.after_json, '$.version')) AND (json_extract(NEW.history_json, '$.status_after') IS json_extract(NEW.after_json, '$.status')) AND (json_extract(NEW.history_json, '$.granted_at') IS json_extract(NEW.after_json, '$.granted_at')) AND (json_extract(NEW.history_json, '$.withdrawn_at') IS json_extract(NEW.after_json, '$.withdrawn_at')) AND (json_extract(NEW.history_json, '$.expires_at') IS json_extract(NEW.after_json, '$.expires_at')) AND (json_extract(NEW.history_json, '$.retain_until') IS json_extract(NEW.after_json, '$.retain_until')) AND (json_extract(NEW.history_json, '$.consent_settings_snapshot_at') IS json_extract(NEW.after_json, '$.consent_settings_snapshot_at')) AND (json_extract(NEW.history_json, '$.record_retention_days_snapshot') IS json_extract(NEW.after_json, '$.record_retention_days_snapshot')) AND (json_extract(NEW.history_json, '$.reconsent_interval_days_snapshot') IS json_extract(NEW.after_json, '$.reconsent_interval_days_snapshot')))) OR CASE WHEN (json_type(NEW.after_json, '$.created_at') = 'integer' AND json_extract(NEW.after_json, '$.created_at') BETWEEN 0 AND 9007199254740991) AND (json_type(NEW.after_json, '$.updated_at') = 'integer' AND json_extract(NEW.after_json, '$.updated_at') BETWEEN 0 AND 9007199254740991) AND (json_type(NEW.after_json, '$.granted_at') = 'null' OR (json_type(NEW.after_json, '$.granted_at') = 'integer' AND json_extract(NEW.after_json, '$.granted_at') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.withdrawn_at') = 'null' OR (json_type(NEW.after_json, '$.withdrawn_at') = 'integer' AND json_extract(NEW.after_json, '$.withdrawn_at') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.expires_at') = 'null' OR (json_type(NEW.after_json, '$.expires_at') = 'integer' AND json_extract(NEW.after_json, '$.expires_at') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.retain_until') = 'null' OR (json_type(NEW.after_json, '$.retain_until') = 'integer' AND json_extract(NEW.after_json, '$.retain_until') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.consent_settings_snapshot_at') = 'null' OR (json_type(NEW.after_json, '$.consent_settings_snapshot_at') = 'integer' AND json_extract(NEW.after_json, '$.consent_settings_snapshot_at') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.record_retention_days_snapshot') = 'null' OR (json_type(NEW.after_json, '$.record_retention_days_snapshot') = 'integer' AND json_extract(NEW.after_json, '$.record_retention_days_snapshot') BETWEEN 0 AND 9007199254740991)) AND (json_type(NEW.after_json, '$.reconsent_interval_days_snapshot') = 'null' OR (json_type(NEW.after_json, '$.reconsent_interval_days_snapshot') = 'integer' AND json_extract(NEW.after_json, '$.reconsent_interval_days_snapshot') BETWEEN 0 AND 9007199254740991)) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.granted_at') = 'null' OR (json_type(NEW.history_json, '$.granted_at') = 'integer' AND json_extract(NEW.history_json, '$.granted_at') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.withdrawn_at') = 'null' OR (json_type(NEW.history_json, '$.withdrawn_at') = 'integer' AND json_extract(NEW.history_json, '$.withdrawn_at') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.expires_at') = 'null' OR (json_type(NEW.history_json, '$.expires_at') = 'integer' AND json_extract(NEW.history_json, '$.expires_at') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.retain_until') = 'null' OR (json_type(NEW.history_json, '$.retain_until') = 'integer' AND json_extract(NEW.history_json, '$.retain_until') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.consent_settings_snapshot_at') = 'null' OR (json_type(NEW.history_json, '$.consent_settings_snapshot_at') = 'integer' AND json_extract(NEW.history_json, '$.consent_settings_snapshot_at') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.record_retention_days_snapshot') = 'null' OR (json_type(NEW.history_json, '$.record_retention_days_snapshot') = 'integer' AND json_extract(NEW.history_json, '$.record_retention_days_snapshot') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.reconsent_interval_days_snapshot') = 'null' OR (json_type(NEW.history_json, '$.reconsent_interval_days_snapshot') = 'integer' AND json_extract(NEW.history_json, '$.reconsent_interval_days_snapshot') BETWEEN 0 AND 9007199254740991))) AND (NEW.is_noop=1 OR (json_type(NEW.history_json, '$.created_at') = 'integer' AND json_extract(NEW.history_json, '$.created_at') BETWEEN 0 AND 9007199254740991)) THEN 0 ELSE 1 END = 1) OR NEW.admitted <> CASE WHEN EXISTS (SELECT 1 FROM statement_consent_guards t JOIN statement_consent_guards s ON s.tenant_id = t.tenant_id
      WHERE t.tenant_id = NEW.tenant_id AND t.scope_kind = 'tenant' AND t.scope_key = '' AND t.mode = 'enforced'
        AND s.scope_kind = 'statement' AND s.scope_key = NEW.statement_id AND (s.mode = 'enforced' OR (NEW.action <> 'grant' AND s.mode = 'closed'))
        AND t.account_id = NEW.account_id AND s.account_id = NEW.account_id
        AND t.physical_id = NEW.physical_id AND s.physical_id = NEW.physical_id
        AND t.restore_epoch = NEW.restore_epoch AND s.restore_epoch = NEW.restore_epoch
        AND s.definition_generation = NEW.expected_definition_generation
        AND s.closed_generation = NEW.expected_closed_generation)
      AND EXISTS (SELECT 1 FROM statement_consent_key_states k WHERE k.tenant_id = NEW.tenant_id AND k.user_id = NEW.user_id
        AND k.statement_id = NEW.statement_id AND k.account_id = NEW.account_id
        AND k.physical_id = NEW.physical_id AND k.restore_epoch = NEW.restore_epoch
        AND k.revision = NEW.expected_revision AND k.withdrawal_generation = NEW.expected_withdrawal_generation)
      AND CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) BETWEEN NEW.issued_at AND NEW.expires_at
      AND ((NEW.before_json IS NULL AND NOT EXISTS (SELECT 1 FROM user_consent_records r
        WHERE r.tenant_id = NEW.tenant_id AND r.user_id = NEW.user_id AND r.statement_id = NEW.statement_id))
        OR EXISTS (SELECT 1 FROM user_consent_records r WHERE r.tenant_id = NEW.tenant_id
          AND r.user_id = NEW.user_id AND r.statement_id = NEW.statement_id
          AND json_object('id', r.id, 'tenant_id', r.tenant_id, 'user_id', r.user_id, 'statement_id', r.statement_id, 'version_id', r.version_id, 'version', r.version, 'status', r.status, 'granted_at', r.granted_at, 'withdrawn_at', r.withdrawn_at, 'expires_at', r.expires_at, 'client_id', r.client_id, 'receipt_id', r.receipt_id, 'created_at', r.created_at, 'updated_at', r.updated_at, 'retain_until', r.retain_until, 'consent_settings_snapshot_at', r.consent_settings_snapshot_at, 'record_retention_days_snapshot', r.record_retention_days_snapshot, 'reconsent_interval_days_snapshot', r.reconsent_interval_days_snapshot, 'content_hash', r.content_hash) = json(NEW.before_json))) AND (json_extract(NEW.definition_json, '$.tenant_id')=NEW.tenant_id AND json_extract(NEW.definition_json, '$.statement_id')=NEW.statement_id AND CAST(json_extract(NEW.definition_json, '$.definition_generation') AS INTEGER)=NEW.expected_definition_generation AND json_extract(NEW.definition_json, '$.version_id')=json_extract(NEW.after_json, '$.version_id') AND json_extract(NEW.definition_json, '$.version')=json_extract(NEW.after_json, '$.version') AND (json_extract(NEW.definition_json, '$.content_hash') IS json_extract(NEW.after_json, '$.content_hash')) AND (NEW.action<>'grant' OR (CAST(json_extract(NEW.definition_json, '$.is_active') AS INTEGER)=1 AND json_extract(NEW.definition_json, '$.version_status')='active')))
      AND (NEW.is_noop = 1 OR NOT EXISTS (SELECT 1 FROM consent_item_history h WHERE h.id = json_extract(NEW.history_json, '$.id'))) THEN 1 ELSE 0 END)
BEGIN SELECT RAISE(ABORT, 'statement_consent_operation_insert_guard'); END;

PRAGMA foreign_keys = ON;
