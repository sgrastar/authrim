-- Migration: 006_consolidate_tenant_backup_control_plane.sql
-- Stream: admin-d1
-- Description: Consolidate all 36 remaining admin tenant_backup_* tables and drop all 56
--              tenant_backup_* triggers into 4 trigger-free, cloud-neutral 1:1 tables:
--                1. tenant_backup_operations
--                2. tenant_backup_artifacts
--                3. tenant_backup_operation_datasets
--                4. tenant_backup_replication_grants

-- =============================================================================
-- 1. Drop all remaining tenant_backup_* triggers in admin-d1
-- =============================================================================
DROP TRIGGER IF EXISTS tenant_backup_request_immutable;
DROP TRIGGER IF EXISTS tenant_backup_inventory_item_immutable;
DROP TRIGGER IF EXISTS tenant_backup_inventory_sealed_immutable;
DROP TRIGGER IF EXISTS tenant_backup_inventory_append_guard;
DROP TRIGGER IF EXISTS tenant_backup_inventory_append_progress;
DROP TRIGGER IF EXISTS tenant_backup_inventory_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_snapshot_resource_identity;
DROP TRIGGER IF EXISTS tenant_backup_snapshot_resource_monotonic;
DROP TRIGGER IF EXISTS tenant_backup_cipher_header_immutable;
DROP TRIGGER IF EXISTS tenant_backup_cipher_reservation_immutable;
DROP TRIGGER IF EXISTS tenant_backup_input_receipt_immutable;
DROP TRIGGER IF EXISTS tenant_backup_dataset_inspection_immutable;
DROP TRIGGER IF EXISTS tenant_backup_input_validation_immutable;
DROP TRIGGER IF EXISTS tenant_backup_publication_immutable;
DROP TRIGGER IF EXISTS tenant_backup_export_manifest_immutable;
DROP TRIGGER IF EXISTS tenant_backup_upload_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_upload_state_transition;
DROP TRIGGER IF EXISTS tenant_backup_upload_part_immutable;
DROP TRIGGER IF EXISTS tenant_backup_operation_input_authorized;
DROP TRIGGER IF EXISTS tenant_backup_operation_input_immutable;
DROP TRIGGER IF EXISTS tenant_backup_active_input_keys_immutable;
DROP TRIGGER IF EXISTS tenant_backup_key_handoff_input_authorized;
DROP TRIGGER IF EXISTS tenant_backup_restore_plan_item_immutable;
DROP TRIGGER IF EXISTS tenant_backup_restore_plan_sealed_immutable;
DROP TRIGGER IF EXISTS tenant_backup_restore_plan_append_guard;
DROP TRIGGER IF EXISTS tenant_backup_restore_plan_append_progress;
DROP TRIGGER IF EXISTS tenant_backup_restore_plan_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_restore_cleanup_receipt_immutable;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_head_authorized;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_insert_authorized;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_update_authorized;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_delete_authorized;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_insert_revision;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_update_revision;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_delete_revision;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_freeze_resume;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_head_immutable;
DROP TRIGGER IF EXISTS tenant_backup_admin_mapping_freeze_complete;
DROP TRIGGER IF EXISTS tenant_backup_restored_holds_immutable_update;
DROP TRIGGER IF EXISTS tenant_backup_restored_holds_immutable_delete;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_state_transition;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_part_immutable;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_log_records_immutable;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_log_records_encoding_insert;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_log_records_encoding_update;
DROP TRIGGER IF EXISTS tenant_backup_r2_restore_log_records_completed;
DROP TRIGGER IF EXISTS tenant_backup_r2_retired_generations_identity_immutable;
DROP TRIGGER IF EXISTS tenant_backup_r2_retired_generations_accounting_monotonic;
DROP TRIGGER IF EXISTS trg_tenant_backup_restored_hold_objects_immutable;
DROP TRIGGER IF EXISTS tenant_backup_container_inputs_immutable;
DROP TRIGGER IF EXISTS tenant_backup_export_dataset_immutable;
DROP TRIGGER IF EXISTS tenant_backup_export_spill_immutable;
DROP TRIGGER IF EXISTS tenant_backup_input_frames_immutable;
DROP TRIGGER IF EXISTS tenant_backup_import_discard_decision_final;
DROP TRIGGER IF EXISTS tenant_backup_replication_grant_immutable;

-- =============================================================================
-- 2. Drop all 36 legacy tenant_backup_* tables in child-first FK order
-- =============================================================================
DROP TABLE IF EXISTS tenant_backup_admin_mappings;
DROP TABLE IF EXISTS tenant_backup_restore_cleanup_receipts;
DROP TABLE IF EXISTS tenant_backup_restore_plan_inventory_items;
DROP TABLE IF EXISTS tenant_backup_execution_inventory_items;
DROP TABLE IF EXISTS tenant_backup_cipher_frames;
DROP TABLE IF EXISTS tenant_backup_export_manifests;
DROP TABLE IF EXISTS tenant_backup_export_datasets;
DROP TABLE IF EXISTS tenant_backup_export_spills;
DROP TABLE IF EXISTS tenant_backup_artifact_parts;
DROP TABLE IF EXISTS tenant_backup_publications;
DROP TABLE IF EXISTS tenant_backup_upload_parts;
DROP TABLE IF EXISTS tenant_backup_operation_inputs;
DROP TABLE IF EXISTS tenant_backup_r2_restore_parts;
DROP TABLE IF EXISTS tenant_backup_restored_hold_objects;
DROP TABLE IF EXISTS tenant_backup_restored_holds;
DROP TABLE IF EXISTS tenant_backup_dataset_inspections;
DROP TABLE IF EXISTS tenant_backup_input_validations;
DROP TABLE IF EXISTS tenant_backup_validation_records;
DROP TABLE IF EXISTS tenant_backup_validation_references;
DROP TABLE IF EXISTS tenant_backup_key_handoffs;
DROP TABLE IF EXISTS tenant_backup_snapshot_resources;
DROP TABLE IF EXISTS tenant_backup_input_receipts;
DROP TABLE IF EXISTS tenant_backup_input_frames;
DROP TABLE IF EXISTS tenant_backup_container_inputs;
DROP TABLE IF EXISTS tenant_backup_import_discards;
DROP TABLE IF EXISTS tenant_backup_r2_retired_generations;

DROP TABLE IF EXISTS tenant_backup_admin_mapping_heads;
DROP TABLE IF EXISTS tenant_backup_restore_plan_inventories;
DROP TABLE IF EXISTS tenant_backup_execution_inventories;
DROP TABLE IF EXISTS tenant_backup_cipher_streams;
DROP TABLE IF EXISTS tenant_backup_artifact_attempts;
DROP TABLE IF EXISTS tenant_backup_r2_restore_objects;
DROP TABLE IF EXISTS tenant_backup_validation_sessions;

DROP TABLE IF EXISTS tenant_backup_uploads;
DROP TABLE IF EXISTS tenant_backup_operations;
DROP TABLE IF EXISTS tenant_backup_replication_grants;

-- =============================================================================
-- 3. Create consolidated trigger-free 1:1 tables
-- =============================================================================

CREATE TABLE tenant_backup_operations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('export', 'import')),
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (
    state IN ('queued', 'running', 'waiting', 'ready', 'completed', 'failed', 'cancelling', 'cancelled')
  ),
  phase TEXT NOT NULL DEFAULT 'prepare',
  cursor_json TEXT CHECK (cursor_json IS NULL OR (length(cursor_json) <= 16384 AND json_valid(cursor_json))),
  request_json TEXT CHECK (request_json IS NULL OR (length(request_json) <= 32768 AND json_valid(request_json))),
  active_key_challenge_id TEXT,
  active_input_key_challenges_json TEXT CHECK (
    active_input_key_challenges_json IS NULL
    OR (
      json_valid(active_input_key_challenges_json)
      AND json_type(active_input_key_challenges_json) = 'array'
      AND length(active_input_key_challenges_json) <= 16384
    )
  ),
  inputs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(inputs_json) AND json_type(inputs_json) = 'array'
  ),
  container_inputs_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(container_inputs_json) AND json_type(container_inputs_json) = 'object'
  ),
  key_handoffs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(key_handoffs_json) AND json_type(key_handoffs_json) = 'array'
  ),
  published_attempt_id TEXT UNIQUE,
  publication_expires_at INTEGER,
  publication_json TEXT CHECK (
    publication_json IS NULL OR (json_valid(publication_json) AND json_type(publication_json) = 'object')
  ),
  admin_mapping_json TEXT CHECK (
    admin_mapping_json IS NULL OR (json_valid(admin_mapping_json) AND json_type(admin_mapping_json) = 'object')
  ),
  validation_summary_json TEXT CHECK (
    validation_summary_json IS NULL OR (json_valid(validation_summary_json) AND json_type(validation_summary_json) = 'object')
  ),
  discard_state_json TEXT CHECK (
    discard_state_json IS NULL OR (json_valid(discard_state_json) AND json_type(discard_state_json) = 'object')
  ),
  cleanup_receipts_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(cleanup_receipts_json) AND json_type(cleanup_receipts_json) = 'object'
  ),
  next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK (next_attempt_at >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code = 'backup_operation_slice_failed'),
  failure_reason TEXT CHECK (
    failure_reason IS NULL OR failure_reason IN (
      'backup_export_too_large',
      'backup_artifact_too_large',
      'backup_sqlite_row_too_large',
      'backup_iceberg_log_source_expired',
      'backup_iceberg_log_partial_capture',
      'backup_iceberg_log_boundary_changed'
    )
  ),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (
    (lease_owner IS NULL AND lease_expires_at IS NULL)
    OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at > updated_at)
  ),
  CHECK (lease_owner IS NULL OR state IN ('running', 'cancelling')),
  CHECK (state <> 'running' OR lease_owner IS NOT NULL)
);

CREATE INDEX idx_tenant_backup_operations_tenant_created
  ON tenant_backup_operations(tenant_id, created_at, id);
CREATE INDEX idx_tenant_backup_operations_scheduler
  ON tenant_backup_operations(state, next_attempt_at, lease_expires_at);
CREATE INDEX idx_tenant_backup_operations_pub_expiry
  ON tenant_backup_operations(publication_expires_at, id)
  WHERE publication_expires_at IS NOT NULL;

CREATE TABLE tenant_backup_artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  tenant_key TEXT,
  artifact_kind TEXT NOT NULL CHECK (
    artifact_kind IN (
      'upload',
      'upload_part',
      'export_attempt',
      'export_part',
      'export_spill',
      'cipher_stream',
      'cipher_frame',
      'input_frame',
      'input_receipt',
      'object_restore',
      'object_restore_part',
      'retired_generation',
      'restored_hold',
      'restored_hold_object'
    )
  ),
  operation_id TEXT,
  parent_artifact_id TEXT,
  bundle_id TEXT,
  dataset_id TEXT,
  record_key TEXT,
  sub_key TEXT,
  ordinal INTEGER,
  secondary_ordinal INTEGER,
  state TEXT,
  storage_provider TEXT NOT NULL DEFAULT 'object_storage',
  bucket_binding TEXT,
  object_key TEXT,
  target_bucket_binding TEXT,
  target_object_key TEXT,
  multipart_id TEXT,
  object_version TEXT,
  object_etag TEXT,
  byte_count INTEGER,
  part_count INTEGER,
  checksum_sha256 TEXT,
  verified_sha256 TEXT,
  fencing_token INTEGER,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_by TEXT,
  payload_text TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json) AND json_type(metadata_json) = 'object'
  ),
  created_at INTEGER NOT NULL DEFAULT 0 CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL DEFAULT 0 CHECK (updated_at >= 0),
  completed_at INTEGER,
  expires_at INTEGER,
  FOREIGN KEY (operation_id, tenant_id) REFERENCES tenant_backup_operations(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tb_artifacts_upload_idem
  ON tenant_backup_artifacts(tenant_id, record_key)
  WHERE artifact_kind = 'upload';
CREATE UNIQUE INDEX idx_tb_artifacts_upload_object_key
  ON tenant_backup_artifacts(object_key)
  WHERE artifact_kind IN ('upload', 'export_part');
CREATE UNIQUE INDEX idx_tb_artifacts_parent_ordinal
  ON tenant_backup_artifacts(artifact_kind, parent_artifact_id, ordinal)
  WHERE parent_artifact_id IS NOT NULL AND bundle_id IS NULL;
CREATE UNIQUE INDEX idx_tb_artifacts_spill_chunk
  ON tenant_backup_artifacts(parent_artifact_id, bundle_id, ordinal)
  WHERE artifact_kind = 'export_spill';
CREATE UNIQUE INDEX idx_tb_artifacts_input_seq
  ON tenant_backup_artifacts(artifact_kind, operation_id, bundle_id, ordinal)
  WHERE artifact_kind IN ('input_frame', 'input_receipt');
CREATE UNIQUE INDEX idx_tb_artifacts_object_restore_id
  ON tenant_backup_artifacts(operation_id, dataset_id, record_key)
  WHERE artifact_kind = 'object_restore';
CREATE UNIQUE INDEX idx_tb_artifacts_object_restore_target
  ON tenant_backup_artifacts(target_bucket_binding, target_object_key)
  WHERE artifact_kind = 'object_restore';
CREATE UNIQUE INDEX idx_tb_artifacts_retired_gen
  ON tenant_backup_artifacts(bucket_binding, object_key, record_key)
  WHERE artifact_kind = 'retired_generation';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold
  ON tenant_backup_artifacts(operation_id, dataset_id, record_key)
  WHERE artifact_kind = 'restored_hold';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold_obj
  ON tenant_backup_artifacts(operation_id, dataset_id, record_key, sub_key)
  WHERE artifact_kind = 'restored_hold_object';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold_target
  ON tenant_backup_artifacts(operation_id, target_bucket_binding, target_object_key)
  WHERE artifact_kind = 'restored_hold_object';
CREATE INDEX idx_tb_artifacts_op_kind
  ON tenant_backup_artifacts(operation_id, artifact_kind, ordinal);
CREATE INDEX idx_tb_artifacts_state_expiry
  ON tenant_backup_artifacts(artifact_kind, state, expires_at, created_at, id);

CREATE TABLE tenant_backup_operation_datasets (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL CHECK (
    entry_kind IN (
      'execution_inventory_head',
      'execution_inventory_item',
      'restore_plan_head',
      'restore_plan_item',
      'export_dataset',
      'snapshot_resource',
      'dataset_inspection',
      'validation_record',
      'validation_reference'
    )
  ),
  session_or_attempt_id TEXT,
  bundle_id TEXT,
  module_name TEXT,
  dataset_id TEXT,
  record_key TEXT,
  source_id TEXT,
  ordinal INTEGER,
  byte_count INTEGER,
  byte_offset INTEGER,
  state TEXT,
  digest_sha256 TEXT,
  secondary_digest_sha256 TEXT,
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  created_at INTEGER NOT NULL DEFAULT 0 CHECK (created_at >= 0),
  FOREIGN KEY (operation_id, tenant_id) REFERENCES tenant_backup_operations(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tb_op_datasets_item_unique
  ON tenant_backup_operation_datasets(operation_id, entry_kind, dataset_id)
  WHERE entry_kind IN ('execution_inventory_item', 'restore_plan_item');
CREATE UNIQUE INDEX idx_tb_op_datasets_snap_unique
  ON tenant_backup_operation_datasets(record_key)
  WHERE entry_kind = 'snapshot_resource';
CREATE UNIQUE INDEX idx_tb_op_datasets_val_rec_lookup
  ON tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, module_name, dataset_id, record_key)
  WHERE entry_kind = 'validation_record';
CREATE UNIQUE INDEX idx_tb_op_datasets_val_ref_order
  ON tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, record_key)
  WHERE entry_kind = 'validation_reference';
CREATE INDEX idx_tb_op_datasets_val_rec_source
  ON tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, bundle_id, source_id)
  WHERE entry_kind = 'validation_record';
CREATE INDEX idx_tb_op_datasets_op_kind_ord
  ON tenant_backup_operation_datasets(operation_id, entry_kind, ordinal);
CREATE INDEX idx_tb_op_datasets_op_kind_ds
  ON tenant_backup_operation_datasets(operation_id, entry_kind, dataset_id);

CREATE TABLE tenant_backup_replication_grants (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  credential_sha256 TEXT NOT NULL UNIQUE CHECK (length(credential_sha256) = 64),
  scope_json TEXT NOT NULL CHECK (json_valid(scope_json) AND length(scope_json) <= 8192),
  scope_sha256 TEXT NOT NULL CHECK (length(scope_sha256) = 64),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at - created_at <= 2592000000),
  creation_audit_id TEXT NOT NULL,
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  revoked_by TEXT,
  revocation_audit_id TEXT,
  UNIQUE (id, tenant_id),
  CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revocation_audit_id IS NULL)
    OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revocation_audit_id IS NOT NULL)
  )
);
