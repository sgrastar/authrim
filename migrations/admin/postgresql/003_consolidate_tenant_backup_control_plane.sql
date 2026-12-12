-- Migration: 003_consolidate_tenant_backup_control_plane.sql
-- Stream: admin-postgresql
-- Description: Add trigger-free, cloud-neutral 1:1 tenant backup control-plane tables:
--                1. public.tenant_backup_operations
--                2. public.tenant_backup_artifacts
--                3. public.tenant_backup_operation_datasets
--                4. public.tenant_backup_replication_grants

CREATE TABLE public.tenant_backup_operations (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  kind TEXT COLLATE "C" NOT NULL CHECK (kind IN ('export', 'import')),
  idempotency_key TEXT COLLATE "C" NOT NULL,
  request_digest TEXT COLLATE "C" NOT NULL CHECK (length(request_digest) = 64),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'queued' CHECK (
    state IN ('queued', 'running', 'waiting', 'ready', 'completed', 'failed', 'cancelling', 'cancelled')
  ),
  phase TEXT COLLATE "C" NOT NULL DEFAULT 'prepare',
  cursor_json TEXT CHECK (
    cursor_json IS NULL OR (length(cursor_json) <= 16384 AND jsonb_typeof(cursor_json::jsonb) IS NOT NULL)
  ),
  request_json TEXT CHECK (
    request_json IS NULL OR (length(request_json) <= 32768 AND jsonb_typeof(request_json::jsonb) IS NOT NULL)
  ),
  active_key_challenge_id TEXT COLLATE "C",
  active_input_key_challenges_json TEXT CHECK (
    active_input_key_challenges_json IS NULL
    OR (
      jsonb_typeof(active_input_key_challenges_json::jsonb) = 'array'
      AND length(active_input_key_challenges_json) <= 16384
    )
  ),
  inputs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    jsonb_typeof(inputs_json::jsonb) = 'array'
  ),
  container_inputs_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(container_inputs_json::jsonb) = 'object'
  ),
  key_handoffs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    jsonb_typeof(key_handoffs_json::jsonb) = 'array'
  ),
  published_attempt_id TEXT COLLATE "C" UNIQUE,
  publication_expires_at BIGINT,
  publication_json TEXT CHECK (
    publication_json IS NULL OR jsonb_typeof(publication_json::jsonb) = 'object'
  ),
  admin_mapping_json TEXT CHECK (
    admin_mapping_json IS NULL OR jsonb_typeof(admin_mapping_json::jsonb) = 'object'
  ),
  validation_summary_json TEXT CHECK (
    validation_summary_json IS NULL OR jsonb_typeof(validation_summary_json::jsonb) = 'object'
  ),
  discard_state_json TEXT CHECK (
    discard_state_json IS NULL OR jsonb_typeof(discard_state_json::jsonb) = 'object'
  ),
  cleanup_receipts_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(cleanup_receipts_json::jsonb) = 'object'
  ),
  next_attempt_at BIGINT NOT NULL DEFAULT 0 CHECK (next_attempt_at >= 0),
  failure_count BIGINT NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_error_code TEXT COLLATE "C" CHECK (
    last_error_code IS NULL OR last_error_code = 'backup_operation_slice_failed'
  ),
  failure_reason TEXT COLLATE "C" CHECK (
    failure_reason IS NULL OR failure_reason IN (
      'backup_export_too_large',
      'backup_artifact_too_large',
      'backup_sqlite_row_too_large',
      'backup_iceberg_log_source_expired',
      'backup_iceberg_log_partial_capture',
      'backup_iceberg_log_boundary_changed'
    )
  ),
  created_by TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL CHECK (created_at >= 0),
  updated_at BIGINT NOT NULL CHECK (updated_at >= created_at),
  revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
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
  ON public.tenant_backup_operations(tenant_id, created_at, id);
CREATE INDEX idx_tenant_backup_operations_scheduler
  ON public.tenant_backup_operations(state, next_attempt_at, lease_expires_at);
CREATE INDEX idx_tenant_backup_operations_pub_expiry
  ON public.tenant_backup_operations(publication_expires_at, id)
  WHERE publication_expires_at IS NOT NULL;

CREATE TABLE public.tenant_backup_artifacts (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  tenant_key TEXT COLLATE "C",
  artifact_kind TEXT COLLATE "C" NOT NULL CHECK (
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
  operation_id TEXT COLLATE "C",
  parent_artifact_id TEXT COLLATE "C",
  bundle_id TEXT COLLATE "C",
  dataset_id TEXT COLLATE "C",
  record_key TEXT COLLATE "C",
  sub_key TEXT COLLATE "C",
  ordinal BIGINT,
  secondary_ordinal BIGINT,
  state TEXT COLLATE "C",
  storage_provider TEXT COLLATE "C" NOT NULL DEFAULT 'object_storage',
  bucket_binding TEXT COLLATE "C",
  object_key TEXT COLLATE "C",
  target_bucket_binding TEXT COLLATE "C",
  target_object_key TEXT COLLATE "C",
  multipart_id TEXT COLLATE "C",
  object_version TEXT COLLATE "C",
  object_etag TEXT COLLATE "C",
  byte_count BIGINT,
  part_count BIGINT,
  checksum_sha256 TEXT COLLATE "C",
  verified_sha256 TEXT COLLATE "C",
  fencing_token BIGINT,
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  created_by TEXT COLLATE "C",
  payload_text TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    jsonb_typeof(metadata_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL DEFAULT 0 CHECK (created_at >= 0),
  updated_at BIGINT NOT NULL DEFAULT 0 CHECK (updated_at >= 0),
  completed_at BIGINT,
  expires_at BIGINT,
  FOREIGN KEY (operation_id, tenant_id) REFERENCES public.tenant_backup_operations(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tb_artifacts_upload_idem
  ON public.tenant_backup_artifacts(tenant_id, record_key)
  WHERE artifact_kind = 'upload';
CREATE UNIQUE INDEX idx_tb_artifacts_upload_object_key
  ON public.tenant_backup_artifacts(object_key)
  WHERE artifact_kind IN ('upload', 'export_part');
CREATE UNIQUE INDEX idx_tb_artifacts_parent_ordinal
  ON public.tenant_backup_artifacts(artifact_kind, parent_artifact_id, ordinal)
  WHERE parent_artifact_id IS NOT NULL AND bundle_id IS NULL;
CREATE UNIQUE INDEX idx_tb_artifacts_spill_chunk
  ON public.tenant_backup_artifacts(parent_artifact_id, bundle_id, ordinal)
  WHERE artifact_kind = 'export_spill';
CREATE UNIQUE INDEX idx_tb_artifacts_input_seq
  ON public.tenant_backup_artifacts(artifact_kind, operation_id, bundle_id, ordinal)
  WHERE artifact_kind IN ('input_frame', 'input_receipt');
CREATE UNIQUE INDEX idx_tb_artifacts_object_restore_id
  ON public.tenant_backup_artifacts(operation_id, dataset_id, record_key)
  WHERE artifact_kind = 'object_restore';
CREATE UNIQUE INDEX idx_tb_artifacts_object_restore_target
  ON public.tenant_backup_artifacts(target_bucket_binding, target_object_key)
  WHERE artifact_kind = 'object_restore';
CREATE UNIQUE INDEX idx_tb_artifacts_retired_gen
  ON public.tenant_backup_artifacts(bucket_binding, object_key, record_key)
  WHERE artifact_kind = 'retired_generation';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold
  ON public.tenant_backup_artifacts(operation_id, dataset_id, record_key)
  WHERE artifact_kind = 'restored_hold';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold_obj
  ON public.tenant_backup_artifacts(operation_id, dataset_id, record_key, sub_key)
  WHERE artifact_kind = 'restored_hold_object';
CREATE UNIQUE INDEX idx_tb_artifacts_restored_hold_target
  ON public.tenant_backup_artifacts(operation_id, target_bucket_binding, target_object_key)
  WHERE artifact_kind = 'restored_hold_object';
CREATE INDEX idx_tb_artifacts_op_kind
  ON public.tenant_backup_artifacts(operation_id, artifact_kind, ordinal);
CREATE INDEX idx_tb_artifacts_state_expiry
  ON public.tenant_backup_artifacts(artifact_kind, state, expires_at, created_at, id);

CREATE TABLE public.tenant_backup_operation_datasets (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C" NOT NULL,
  entry_kind TEXT COLLATE "C" NOT NULL CHECK (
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
  session_or_attempt_id TEXT COLLATE "C",
  bundle_id TEXT COLLATE "C",
  module_name TEXT COLLATE "C",
  dataset_id TEXT COLLATE "C",
  record_key TEXT COLLATE "C",
  source_id TEXT COLLATE "C",
  ordinal BIGINT,
  byte_count BIGINT,
  byte_offset BIGINT,
  state TEXT COLLATE "C",
  digest_sha256 TEXT COLLATE "C",
  secondary_digest_sha256 TEXT COLLATE "C",
  payload_json TEXT CHECK (
    payload_json IS NULL OR jsonb_typeof(payload_json::jsonb) IS NOT NULL
  ),
  created_at BIGINT NOT NULL DEFAULT 0 CHECK (created_at >= 0),
  FOREIGN KEY (operation_id, tenant_id) REFERENCES public.tenant_backup_operations(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_tb_op_datasets_item_unique
  ON public.tenant_backup_operation_datasets(operation_id, entry_kind, dataset_id)
  WHERE entry_kind IN ('execution_inventory_item', 'restore_plan_item');
CREATE UNIQUE INDEX idx_tb_op_datasets_snap_unique
  ON public.tenant_backup_operation_datasets(record_key)
  WHERE entry_kind = 'snapshot_resource';
CREATE UNIQUE INDEX idx_tb_op_datasets_val_rec_lookup
  ON public.tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, module_name, dataset_id, record_key)
  WHERE entry_kind = 'validation_record';
CREATE UNIQUE INDEX idx_tb_op_datasets_val_ref_order
  ON public.tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, record_key)
  WHERE entry_kind = 'validation_reference';
CREATE INDEX idx_tb_op_datasets_val_rec_source
  ON public.tenant_backup_operation_datasets(session_or_attempt_id, tenant_id, bundle_id, source_id)
  WHERE entry_kind = 'validation_record';
CREATE INDEX idx_tb_op_datasets_op_kind_ord
  ON public.tenant_backup_operation_datasets(operation_id, entry_kind, ordinal);
CREATE INDEX idx_tb_op_datasets_op_kind_ds
  ON public.tenant_backup_operation_datasets(operation_id, entry_kind, dataset_id);

CREATE TABLE public.tenant_backup_replication_grants (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  created_by TEXT COLLATE "C" NOT NULL,
  credential_sha256 TEXT COLLATE "C" NOT NULL UNIQUE CHECK (length(credential_sha256) = 64),
  scope_json TEXT NOT NULL CHECK (
    jsonb_typeof(scope_json::jsonb) = 'object' AND length(scope_json) <= 8192
  ),
  scope_sha256 TEXT COLLATE "C" NOT NULL CHECK (length(scope_sha256) = 64),
  created_at BIGINT NOT NULL CHECK (created_at >= 0),
  expires_at BIGINT NOT NULL CHECK (expires_at > created_at AND expires_at - created_at <= 2592000000),
  creation_audit_id TEXT COLLATE "C" NOT NULL,
  revoked_at BIGINT CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  revoked_by TEXT COLLATE "C",
  revocation_audit_id TEXT COLLATE "C",
  UNIQUE (id, tenant_id),
  CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revocation_audit_id IS NULL)
    OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revocation_audit_id IS NOT NULL)
  )
);
