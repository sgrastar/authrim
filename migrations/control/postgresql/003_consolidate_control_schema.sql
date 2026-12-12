-- =============================================================================
-- v0.6.0 Step 4.3: Consolidate Control Schema for PostgreSQL (26 Tables, 0 Triggers, 0 Views)
-- =============================================================================
-- Exact 1:1 table, column, constraint, and index parity with
-- migrations/control/d1/005_consolidate_control_schema.sql (+ control_backup_boundaries from 002).
-- =============================================================================

DROP TABLE IF EXISTS control_release_migration_targets;
DROP TABLE IF EXISTS control_release_migration_rollouts;
DROP TABLE IF EXISTS control_operation_steps;
DROP TABLE IF EXISTS control_operations;

CREATE TABLE IF NOT EXISTS migration_metadata (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  version TEXT COLLATE "C" NOT NULL,
  name TEXT NOT NULL,
  applied_at BIGINT NOT NULL,
  execution_time_ms BIGINT,
  checksum TEXT COLLATE "C" NOT NULL
);

-- 1. Environment definition, provisioning authority, resource/replication policy, and bootstrap state
CREATE TABLE control_environments (
  environment_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_name TEXT COLLATE "C" NOT NULL UNIQUE,
  issuer TEXT COLLATE "C" NOT NULL UNIQUE,
  lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'creating'
    CHECK (lifecycle_state IN ('creating', 'active', 'quarantining', 'quarantined', 'disabled')),
  lifecycle_generation BIGINT NOT NULL DEFAULT 1 CHECK (lifecycle_generation >= 1),
  quarantine_deny_generation BIGINT NOT NULL DEFAULT 0 CHECK (quarantine_deny_generation >= 0),
  runtime_registry_generation BIGINT NOT NULL DEFAULT 0 CHECK (runtime_registry_generation >= 0),
  automatic_provisioning_enabled BIGINT NOT NULL DEFAULT 0
    CHECK (automatic_provisioning_enabled IN (0, 1)),
  provisioning_token_ownership TEXT COLLATE "C" NOT NULL DEFAULT 'none'
    CHECK (provisioning_token_ownership IN ('none', 'user', 'account')),
  provisioning_capability_state TEXT COLLATE "C" NOT NULL DEFAULT 'disabled'
    CHECK (provisioning_capability_state IN ('disabled', 'pending', 'ready', 'blocked')),
  provisioning_capability_checked_at BIGINT,
  provisioning_token_management TEXT COLLATE "C" NOT NULL DEFAULT 'none'
    CHECK (provisioning_token_management IN ('none', 'setup', 'operator')),
  provisioning_authority_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(provisioning_authority_json::jsonb) = 'object'),
  resource_policy_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(resource_policy_json::jsonb) = 'object'),
  read_replication_policies_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(read_replication_policies_json::jsonb) = 'object'),
  bootstrap_handoff_state TEXT COLLATE "C" NOT NULL DEFAULT 'none'
    CHECK (bootstrap_handoff_state IN ('none', 'creating', 'pending_verification', 'accepted', 'blocked')),
  bootstrap_handoff_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(bootstrap_handoff_json::jsonb) = 'object'),
  bootstrap_service_evidence_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(bootstrap_service_evidence_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CHECK (issuer = 'urn:authrim:control:' || environment_id),
  CHECK (
    NOT (automatic_provisioning_enabled = 1 AND provisioning_capability_state = 'ready') OR
    provisioning_token_ownership = 'account'
  )
);

-- 2. Data residency partitions
CREATE TABLE control_residency_partitions (
  environment_id TEXT COLLATE "C" NOT NULL,
  residency_policy_id TEXT COLLATE "C" NOT NULL,
  residency_partition TEXT COLLATE "C" NOT NULL,
  jurisdiction TEXT COLLATE "C" CHECK (jurisdiction IS NULL OR jurisdiction IN ('eu', 'fedramp')),
  location_hint TEXT COLLATE "C" CHECK (location_hint IS NULL OR location_hint IN ('wnam', 'enam', 'weur', 'eeur', 'apac', 'oc')),
  lookup_capacity_domain_id TEXT COLLATE "C" CHECK (
    lookup_capacity_domain_id IS NULL OR length(lookup_capacity_domain_id) BETWEEN 1 AND 128
  ),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, residency_policy_id, residency_partition),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (jurisdiction IS NULL OR location_hint IS NULL)
);

-- 3. Control asynchronous operations state machine (embeds single- and multi-stream release pins)
CREATE TABLE control_operations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  operation_kind TEXT COLLATE "C" NOT NULL,
  idempotency_key TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled')),
  requested_by_type TEXT COLLATE "C" NOT NULL
    CHECK (requested_by_type IN ('setup', 'admin', 'scheduler', 'reconciler')),
  requested_by_id TEXT COLLATE "C",
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_budget_started_at BIGINT,
  next_attempt_at BIGINT,
  last_error_code TEXT COLLATE "C",
  last_error_redacted TEXT,
  lock_owner TEXT COLLATE "C",
  lock_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  release_id TEXT COLLATE "C",
  release_stream_id TEXT COLLATE "C",
  release_manifest_digest TEXT COLLATE "C",
  release_pinned_at BIGINT,
  release_pins_json TEXT CHECK (
    release_pins_json IS NULL OR jsonb_typeof(release_pins_json::jsonb) = 'array'
  ),
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  completed_at BIGINT,
  updated_at BIGINT NOT NULL,
  UNIQUE (environment_id, idempotency_key),
  UNIQUE (operation_id, environment_id),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (
    (status IN ('succeeded', 'canceled') AND completed_at IS NOT NULL) OR
    status NOT IN ('succeeded', 'canceled')
  ),
  CHECK (
    (release_id IS NULL AND release_stream_id IS NULL AND release_manifest_digest IS NULL) OR
    (release_id IS NOT NULL AND release_stream_id IS NOT NULL AND release_manifest_digest IS NOT NULL)
  )
);

CREATE INDEX idx_control_operations_env_created
  ON control_operations(environment_id, created_at);

CREATE INDEX idx_control_operations_env_status_due
  ON control_operations(environment_id, status, next_attempt_at);

CREATE INDEX idx_control_operations_env_kind_status
  ON control_operations(environment_id, operation_kind, status);

-- 4. Unified operation steps, binding reconciliations, replication/cleanup/quarantine targets & key verifications
CREATE TABLE control_operation_targets (
  operation_id TEXT COLLATE "C" NOT NULL,
  target_kind TEXT COLLATE "C" NOT NULL CHECK (
    target_kind IN (
      'step',
      'service_binding_reconciliation',
      'plugin_binding_reconciliation',
      'read_replication_rollout',
      'read_replication_target',
      'shard_quarantine',
      'shard_quarantine_tenant',
      'shard_cleanup',
      'shard_cleanup_binding',
      'plugin_cleanup',
      'plugin_cleanup_item',
      'hmac_candidate_verification',
      'signing_key_verification'
    )
  ),
  target_key TEXT COLLATE "C" NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  parent_target_key TEXT COLLATE "C",
  display_order BIGINT NOT NULL DEFAULT 0,
  service_name TEXT COLLATE "C",
  binding_ref TEXT COLLATE "C",
  subject_id TEXT COLLATE "C",
  secondary_key TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL,
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  smoke_attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (smoke_attempt_count >= 0),
  consecutive_smoke_successes BIGINT NOT NULL DEFAULT 0 CHECK (consecutive_smoke_successes >= 0),
  progress_current BIGINT CHECK (progress_current IS NULL OR progress_current >= 0),
  progress_total BIGINT CHECK (progress_total IS NULL OR progress_total >= 0),
  observed_resource_id TEXT COLLATE "C",
  expected_source_version_id TEXT COLLATE "C",
  previous_deployment_id TEXT COLLATE "C",
  patch_result_version_id TEXT COLLATE "C",
  patch_result_deployment_id TEXT COLLATE "C",
  previous_restore_settings_json TEXT CHECK (
    previous_restore_settings_json IS NULL OR jsonb_typeof(previous_restore_settings_json::jsonb) IS NOT NULL
  ),
  not_before_at BIGINT,
  next_attempt_at BIGINT,
  last_error_code TEXT COLLATE "C",
  last_error_redacted TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL DEFAULT 0,
  started_at BIGINT,
  completed_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (operation_id, target_kind, target_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (progress_current IS NULL OR progress_total IS NULL OR progress_current <= progress_total)
);

CREATE UNIQUE INDEX idx_control_op_targets_active_read_rep_rollout
  ON control_operation_targets(environment_id)
  WHERE target_kind = 'read_replication_rollout' AND status IN ('queued', 'applying');

CREATE UNIQUE INDEX idx_control_op_targets_active_shard_quarantine
  ON control_operation_targets(environment_id, subject_id)
  WHERE target_kind = 'shard_quarantine' AND status NOT IN ('released', 'cleaned', 'aborted');

CREATE UNIQUE INDEX idx_control_op_targets_active_shard_cleanup
  ON control_operation_targets(environment_id, subject_id)
  WHERE target_kind = 'shard_cleanup' AND status NOT IN ('completed', 'aborted');

CREATE UNIQUE INDEX idx_control_op_targets_active_plugin_cleanup
  ON control_operation_targets(environment_id, subject_id)
  WHERE target_kind = 'plugin_cleanup' AND status NOT IN ('completed', 'failed');

CREATE INDEX idx_control_op_targets_due
  ON control_operation_targets(environment_id, target_kind, status, next_attempt_at, not_before_at);

CREATE INDEX idx_control_op_targets_service
  ON control_operation_targets(environment_id, target_kind, service_name, status);

CREATE INDEX idx_control_op_targets_subject
  ON control_operation_targets(environment_id, target_kind, subject_id, status);

-- 5. Published migration release catalog
CREATE TABLE control_migration_release_catalog (
  environment_id TEXT COLLATE "C" NOT NULL,
  stream_id TEXT COLLATE "C" NOT NULL,
  release_id TEXT COLLATE "C" NOT NULL,
  manifest_digest TEXT COLLATE "C" NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  manifest_object_key TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL DEFAULT 'registered'
    CHECK (state IN ('registered', 'active', 'retired', 'blocked')),
  registered_by_operation_id TEXT COLLATE "C" NOT NULL,
  registered_by_actor_id TEXT COLLATE "C",
  registered_at BIGINT NOT NULL,
  activated_at BIGINT,
  PRIMARY KEY (environment_id, stream_id, release_id),
  UNIQUE (environment_id, stream_id, release_id, manifest_digest),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (registered_by_operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id),
  CHECK (
    manifest_object_key = 'releases/' || release_id || '/' || manifest_digest || '/manifest.json'
  ),
  CHECK ((state = 'active' AND activated_at IS NOT NULL) OR state <> 'active')
);

CREATE UNIQUE INDEX idx_control_release_catalog_active_stream
  ON control_migration_release_catalog(environment_id, stream_id)
  WHERE state = 'active';

-- 6. Setup <-> Control durable release migration rollouts
CREATE TABLE control_release_migration_rollouts (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  source_version TEXT COLLATE "C",
  target_version TEXT COLLATE "C" NOT NULL,
  release_id TEXT COLLATE "C" NOT NULL,
  manifest_digest TEXT COLLATE "C" NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  manifest_object_key TEXT COLLATE "C" NOT NULL,
  database_execution TEXT COLLATE "C" NOT NULL CHECK (database_execution = 'setup_then_control'),
  service_activation TEXT COLLATE "C" NOT NULL CHECK (service_activation = 'after_required_databases'),
  admin_mutation_mode TEXT COLLATE "C" NOT NULL CHECK (admin_mutation_mode IN ('available', 'read_only')),
  handoff_state TEXT COLLATE "C" NOT NULL DEFAULT 'requested'
    CHECK (handoff_state IN (
      'requested', 'database_rollout', 'awaiting_setup', 'verifying', 'completed', 'blocked'
    )),
  active_environment_key TEXT COLLATE "C" NOT NULL,
  target_snapshot_at BIGINT,
  setup_resumed_at BIGINT,
  completed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expected_targets_json TEXT CHECK (
    expected_targets_json IS NULL OR (
      jsonb_typeof(expected_targets_json::jsonb) = 'array' AND
      length(expected_targets_json) <= 1048576
    )
  ),
  UNIQUE (environment_id, active_environment_key),
  UNIQUE (operation_id, environment_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id) ON DELETE CASCADE,
  CHECK (
    manifest_object_key = 'releases/' || release_id || '/' || manifest_digest || '/manifest.json'
  ),
  CHECK (
    (handoff_state = 'completed' AND completed_at IS NOT NULL AND
      active_environment_key = 'completed:' || operation_id) OR
    (handoff_state <> 'completed' AND completed_at IS NULL AND
      active_environment_key = environment_id)
  )
);

-- 7. Per-target progress for release migration rollouts
CREATE TABLE control_release_migration_targets (
  operation_id TEXT COLLATE "C" NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  target_id TEXT COLLATE "C" NOT NULL,
  target_kind TEXT COLLATE "C" NOT NULL CHECK (target_kind IN ('tenant_shard', 'lookup_shard')),
  shard_id TEXT COLLATE "C" NOT NULL,
  desired_resource_id TEXT COLLATE "C" NOT NULL,
  provider_database_id TEXT COLLATE "C",
  binding_ref TEXT COLLATE "C" NOT NULL,
  stream_id TEXT COLLATE "C" NOT NULL CHECK (
    stream_id IN (
      'core-d1', 'pii-d1', 'lookup-d1',
      'core-postgresql', 'pii-postgresql', 'lookup-postgresql'
    )
  ),
  release_id TEXT COLLATE "C" NOT NULL,
  manifest_digest TEXT COLLATE "C" NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'waiting_retry', 'succeeded', 'blocked')),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_budget_started_at BIGINT NOT NULL,
  next_attempt_at BIGINT,
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  expected_file_count BIGINT CHECK (expected_file_count IS NULL OR expected_file_count >= 0),
  applied_file_count BIGINT NOT NULL DEFAULT 0 CHECK (applied_file_count >= 0),
  skipped_file_count BIGINT NOT NULL DEFAULT 0 CHECK (skipped_file_count >= 0),
  response_loss_recoveries BIGINT NOT NULL DEFAULT 0 CHECK (response_loss_recoveries >= 0),
  last_filename TEXT COLLATE "C",
  last_error_code TEXT COLLATE "C",
  started_at BIGINT,
  completed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (operation_id, target_id),
  UNIQUE (operation_id, desired_resource_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_release_migration_rollouts(operation_id, environment_id) ON DELETE CASCADE,
  CHECK (applied_file_count <= COALESCE(expected_file_count, applied_file_count)),
  CHECK (
    (state = 'succeeded' AND provider_database_id IS NOT NULL AND completed_at IS NOT NULL AND
      expected_file_count IS NOT NULL AND
      applied_file_count + skipped_file_count = expected_file_count) OR
    state <> 'succeeded'
  ),
  CHECK (
    (state = 'running' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR
    state <> 'running'
  )
);

CREATE INDEX idx_control_release_migration_targets_operation
  ON control_release_migration_targets(operation_id, state, target_id);

CREATE INDEX idx_control_release_migration_targets_blocked
  ON control_release_migration_targets(operation_id, updated_at, target_id)
  WHERE state = 'blocked';

-- 8. Unified multi-cloud desired/observed/plugin/storage-metric resources & DB migration state
CREATE TABLE control_resources (
  resource_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  resource_class TEXT COLLATE "C" NOT NULL DEFAULT 'managed'
    CHECK (resource_class IN ('managed', 'plugin', 'platform_storage')),
  resource_kind TEXT COLLATE "C" NOT NULL CHECK (
    resource_kind IN (
      'relational_db', 'key_value', 'object_storage', 'service_runtime',
      'dispatch_namespace', 'service_binding', 'connection_pool', 'dynamic_module',
      'd1', 'kv_namespace', 'r2_bucket', 'worker_script', 'worker_binding',
      'hyperdrive', 'worker_loader', 'pipelines'
    )
  ),
  resource_scope TEXT COLLATE "C" NOT NULL DEFAULT 'platform'
    CHECK (resource_scope IN ('platform', 'tenant', 'plugin_install_instance')),
  logical_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C",
  plugin_installation_id TEXT COLLATE "C",
  binding_name TEXT COLLATE "C",
  deterministic_name TEXT COLLATE "C" NOT NULL,
  ownership_fingerprint TEXT COLLATE "C",
  lifecycle_mode TEXT COLLATE "C" NOT NULL DEFAULT 'managed' CHECK (lifecycle_mode IN ('managed', 'existing')),
  lifecycle_generation BIGINT NOT NULL DEFAULT 1 CHECK (lifecycle_generation >= 1),
  desired_state TEXT COLLATE "C" NOT NULL DEFAULT 'present' CHECK (desired_state IN ('present', 'absent')),
  provisioning_state TEXT COLLATE "C" NOT NULL DEFAULT 'requested' CHECK (
    provisioning_state IN (
      'requested', 'pending', 'creating', 'provisioning', 'ready',
      'active', 'degraded', 'failed', 'deleting', 'deleted'
    )
  ),
  origin_operation_id TEXT COLLATE "C",
  create_started_at BIGINT,
  desired_spec_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(desired_spec_json::jsonb) = 'object'),
  plugin_metadata_json TEXT CHECK (
    plugin_metadata_json IS NULL OR jsonb_typeof(plugin_metadata_json::jsonb) = 'object'
  ),
  observed_resource_id TEXT COLLATE "C",
  provider_create_state TEXT COLLATE "C" NOT NULL DEFAULT 'not_started'
    CHECK (provider_create_state IN ('not_started', 'issued', 'identified', 'legacy_unverified')),
  provider_resource_id TEXT COLLATE "C",
  provider_name TEXT COLLATE "C",
  provider_creation_date TEXT COLLATE "C",
  provider_ownership_marker_key TEXT COLLATE "C",
  provider_ownership_id TEXT COLLATE "C",
  provider_identity_checkpointed_at BIGINT,
  observed_state TEXT COLLATE "C" CHECK (
    observed_state IS NULL OR observed_state IN ('present', 'missing', 'drifted', 'unknown')
  ),
  observed_spec_json TEXT CHECK (
    observed_spec_json IS NULL OR jsonb_typeof(observed_spec_json::jsonb) = 'object'
  ),
  observed_at BIGINT,
  migration_stream_id TEXT COLLATE "C",
  migration_release_id TEXT COLLATE "C",
  migration_manifest_digest TEXT COLLATE "C",
  migration_operation_id TEXT COLLATE "C",
  migration_state TEXT COLLATE "C" CHECK (
    migration_state IS NULL OR
    migration_state IN ('pending', 'requested', 'applying', 'waiting_retry', 'ready', 'blocked')
  ),
  migration_attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (migration_attempt_count >= 0),
  migration_next_attempt_at BIGINT,
  migration_expected_file_count BIGINT CHECK (
    migration_expected_file_count IS NULL OR migration_expected_file_count >= 0
  ),
  migration_applied_file_count BIGINT NOT NULL DEFAULT 0 CHECK (migration_applied_file_count >= 0),
  migration_skipped_file_count BIGINT NOT NULL DEFAULT 0 CHECK (migration_skipped_file_count >= 0),
  migration_response_loss_recoveries BIGINT NOT NULL DEFAULT 0
    CHECK (migration_response_loss_recoveries >= 0),
  migration_last_filename TEXT COLLATE "C",
  migration_last_error_code TEXT COLLATE "C",
  migration_last_error_redacted TEXT,
  migration_completed_at BIGINT,
  latest_metrics_json TEXT CHECK (
    latest_metrics_json IS NULL OR jsonb_typeof(latest_metrics_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (resource_id, environment_id),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (origin_operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id),
  CHECK (
    (provider_create_state = 'identified' AND provider_resource_id IS NOT NULL AND
      provider_identity_checkpointed_at IS NOT NULL) OR
    provider_create_state <> 'identified'
  )
);

CREATE UNIQUE INDEX idx_control_resources_managed_logical
  ON control_resources(environment_id, resource_kind, logical_id)
  WHERE resource_class = 'managed';

CREATE UNIQUE INDEX idx_control_resources_managed_name
  ON control_resources(environment_id, deterministic_name)
  WHERE resource_class = 'managed';

CREATE UNIQUE INDEX idx_control_resources_plugin_binding
  ON control_resources(environment_id, plugin_installation_id, binding_name)
  WHERE resource_class = 'plugin' AND provisioning_state <> 'deleted';

CREATE UNIQUE INDEX idx_control_resources_plugin_logical
  ON control_resources(environment_id, plugin_installation_id, logical_id)
  WHERE resource_class = 'plugin' AND provisioning_state <> 'deleted';

CREATE UNIQUE INDEX idx_control_resources_provider_id
  ON control_resources(environment_id, resource_class, resource_kind, provider_resource_id)
  WHERE provider_resource_id IS NOT NULL AND provisioning_state <> 'deleted';

CREATE INDEX idx_control_resources_env_state
  ON control_resources(environment_id, resource_class, provisioning_state, migration_state);

-- 9. Cloud-neutral compute service inventory, data-role requirements, drift findings & external sources
CREATE TABLE control_service_inventory (
  environment_id TEXT COLLATE "C" NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL
    CHECK (record_kind IN ('service', 'drift_finding', 'change_event', 'external_source')),
  inventory_key TEXT COLLATE "C" NOT NULL,
  service_name TEXT COLLATE "C",
  package_name TEXT COLLATE "C",
  deployment_target TEXT COLLATE "C",
  source_kind TEXT COLLATE "C",
  source_reference TEXT,
  source_manifest_path TEXT,
  source_manifest_hash TEXT COLLATE "C",
  capability_manifest_digest TEXT COLLATE "C",
  generated_artifact_hash TEXT COLLATE "C",
  requires_tenant_core_default BIGINT NOT NULL DEFAULT 0
    CHECK (requires_tenant_core_default IN (0, 1)),
  requires_tenant_core_users BIGINT NOT NULL DEFAULT 0
    CHECK (requires_tenant_core_users IN (0, 1)),
  requires_tenant_pii BIGINT NOT NULL DEFAULT 0
    CHECK (requires_tenant_pii IN (0, 1)),
  requires_lookup BIGINT NOT NULL DEFAULT 0
    CHECK (requires_lookup IN (0, 1)),
  status TEXT COLLATE "C" NOT NULL DEFAULT 'active',
  review_state TEXT COLLATE "C",
  reviewed_by TEXT COLLATE "C",
  reviewed_at BIGINT,
  review_note TEXT,
  finding_id TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  actor_id TEXT COLLATE "C",
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, record_kind, inventory_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (
    record_kind <> 'external_source' OR (
      (review_state = 'auto_registered' AND reviewed_by IS NULL AND reviewed_at IS NULL) OR
      (review_state IN ('approved', 'flagged', 'rejected') AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
  ),
  CHECK (
    record_kind <> 'drift_finding' OR status IN ('open', 'acknowledged', 'resolved')
  )
);

CREATE UNIQUE INDEX idx_control_service_inventory_finding_id
  ON control_service_inventory(environment_id, finding_id)
  WHERE finding_id IS NOT NULL;

CREATE INDEX idx_control_service_inventory_service
  ON control_service_inventory(environment_id, record_kind, service_name, status);

-- 10. Cloud-neutral service bindings (desired/observed, external capability, router site, dynamic plugin)
CREATE TABLE control_service_bindings (
  environment_id TEXT COLLATE "C" NOT NULL,
  binding_scope TEXT COLLATE "C" NOT NULL
    CHECK (binding_scope IN ('service', 'external_capability', 'service_site', 'plugin_dynamic')),
  service_key TEXT COLLATE "C" NOT NULL,
  binding_name TEXT COLLATE "C" NOT NULL,
  service_name TEXT COLLATE "C",
  binding_kind TEXT COLLATE "C" NOT NULL CHECK (
    binding_kind IN (
      'd1', 'kv_namespace', 'r2_bucket', 'service', 'durable_object_namespace',
      'queue_producer', 'queue_consumer', 'hyperdrive', 'analytics_engine',
      'dispatch_namespace', 'worker_loader', 'pipelines', 'plain_text', 'secret_text',
      'binding', 'secret', 'plugin_interface', 'service_site', 'plugin_compute',
      'relational_db', 'key_value', 'object_storage', 'connection_pool', 'dynamic_module'
    )
  ),
  desired_state TEXT COLLATE "C" NOT NULL DEFAULT 'present' CHECK (
    desired_state IN (
      'present', 'absent', 'unmanaged', 'attached', 'detached',
      'pending', 'active', 'disabled'
    )
  ),
  target_identifier TEXT COLLATE "C",
  data_role TEXT COLLATE "C",
  shard_id TEXT COLLATE "C",
  residency_partition TEXT COLLATE "C",
  tenant_id TEXT COLLATE "C",
  desired_spec_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(desired_spec_json::jsonb) = 'object'),
  observed_provider_resource_id TEXT COLLATE "C",
  observed_spec_json TEXT CHECK (
    observed_spec_json IS NULL OR jsonb_typeof(observed_spec_json::jsonb) = 'object'
  ),
  observed_version_id TEXT COLLATE "C",
  observed_deployment_id TEXT COLLATE "C",
  observed_at BIGINT,
  operation_id TEXT COLLATE "C",
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation >= 1),
  reconciliation_state TEXT COLLATE "C" CHECK (
    reconciliation_state IS NULL OR
    reconciliation_state IN (
      'pending', 'settings_patched', 'rollback_required',
      'succeeded', 'rolled_back', 'blocked'
    )
  ),
  expected_source_version_id TEXT COLLATE "C",
  previous_deployment_id TEXT COLLATE "C",
  patch_result_version_id TEXT COLLATE "C",
  patch_result_deployment_id TEXT COLLATE "C",
  previous_restore_settings_json TEXT CHECK (
    previous_restore_settings_json IS NULL OR jsonb_typeof(previous_restore_settings_json::jsonb) IS NOT NULL
  ),
  stabilization_not_before BIGINT,
  next_attempt_at BIGINT,
  last_error_code TEXT COLLATE "C",
  completed_at BIGINT,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, binding_scope, service_key, binding_name),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_control_service_bindings_site_singleton
  ON control_service_bindings(environment_id)
  WHERE binding_scope = 'service_site';

CREATE UNIQUE INDEX idx_control_service_bindings_plugin_dynamic
  ON control_service_bindings(environment_id, service_key)
  WHERE binding_scope = 'plugin_dynamic';

CREATE INDEX idx_control_service_bindings_service
  ON control_service_bindings(environment_id, binding_scope, service_name);

CREATE INDEX idx_control_service_bindings_site_due
  ON control_service_bindings(reconciliation_state, next_attempt_at, updated_at)
  WHERE binding_scope = 'service_site';

-- 11. Tenant database shards & embedded shard capacity
CREATE TABLE control_tenant_shards (
  shard_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  data_role TEXT COLLATE "C" NOT NULL CHECK (data_role IN ('tenant_core/default', 'tenant_core/users', 'tenant_pii')),
  isolation_mode TEXT COLLATE "C" NOT NULL DEFAULT 'shared_pool'
    CHECK (isolation_mode IN ('shared_pool', 'dedicated_tenant')),
  owner_tenant_id TEXT COLLATE "C",
  residency_policy_id TEXT COLLATE "C" NOT NULL,
  residency_partition TEXT COLLATE "C" NOT NULL,
  jurisdiction TEXT COLLATE "C",
  location_hint TEXT COLLATE "C",
  generation BIGINT NOT NULL CHECK (generation >= 1),
  logical_shard_id TEXT COLLATE "C" NOT NULL,
  binding_ref TEXT COLLATE "C" NOT NULL,
  desired_resource_id TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'requested' CHECK (
    status IN (
      'requested', 'provisioning', 'ready', 'active',
      'draining', 'quarantined', 'retired', 'failed'
    )
  ),
  read_replication_mode TEXT COLLATE "C" NOT NULL DEFAULT 'disabled'
    CHECK (read_replication_mode IN ('disabled', 'auto')),
  consistency_policy_version BIGINT NOT NULL DEFAULT 1 CHECK (consistency_policy_version >= 1),
  observed_replication_state TEXT COLLATE "C" NOT NULL DEFAULT 'unknown'
    CHECK (observed_replication_state IN ('unknown', 'disabled', 'enabled', 'applying', 'failed')),
  replication_checked_at BIGINT,
  replication_error_code TEXT COLLATE "C",
  capacity_initialized BIGINT NOT NULL DEFAULT 0 CHECK (capacity_initialized IN (0, 1)),
  target_account_count BIGINT NOT NULL DEFAULT 100000 CHECK (target_account_count >= 1),
  allocated_account_count BIGINT NOT NULL DEFAULT 0 CHECK (allocated_account_count >= 0),
  health_status TEXT COLLATE "C" NOT NULL DEFAULT 'healthy'
    CHECK (health_status IN ('healthy', 'degraded', 'unhealthy')),
  allocation_status TEXT COLLATE "C" NOT NULL DEFAULT 'closed'
    CHECK (allocation_status IN ('open', 'soft_closed', 'closed', 'draining')),
  capacity_metrics_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(capacity_metrics_json::jsonb) = 'object'),
  capacity_checked_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (shard_id, environment_id),
  UNIQUE (environment_id, data_role, residency_partition, generation),
  UNIQUE (environment_id, binding_ref),
  FOREIGN KEY (environment_id, residency_policy_id, residency_partition)
    REFERENCES control_residency_partitions(environment_id, residency_policy_id, residency_partition),
  FOREIGN KEY (desired_resource_id, environment_id)
    REFERENCES control_resources(resource_id, environment_id),
  CHECK (
    (isolation_mode = 'dedicated_tenant' AND owner_tenant_id IS NOT NULL) OR
    (isolation_mode = 'shared_pool' AND owner_tenant_id IS NULL)
  )
);

CREATE INDEX idx_control_tenant_shards_pool
  ON control_tenant_shards(environment_id, data_role, residency_partition, isolation_mode, status);

-- 12. Tenant placement policies & shard assignments
CREATE TABLE control_tenant_shard_assignments (
  environment_id TEXT COLLATE "C" NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL CHECK (record_kind IN ('placement_policy', 'shard_assignment')),
  tenant_id TEXT COLLATE "C" NOT NULL,
  data_role TEXT COLLATE "C" NOT NULL,
  residency_partition TEXT COLLATE "C" NOT NULL,
  shard_id TEXT COLLATE "C" NOT NULL,
  assignment_generation BIGINT NOT NULL DEFAULT 1 CHECK (assignment_generation >= 1),
  state TEXT COLLATE "C" NOT NULL,
  isolation_policy TEXT COLLATE "C" CHECK (
    isolation_policy IS NULL OR isolation_policy IN ('shared_pool', 'tenant_exclusive')
  ),
  residency_policy_id TEXT COLLATE "C",
  source_operation_id TEXT COLLATE "C",
  idempotency_key TEXT COLLATE "C",
  last_error_code TEXT COLLATE "C",
  is_write_primary BIGINT NOT NULL DEFAULT 0 CHECK (is_write_primary IN (0, 1)),
  activated_at BIGINT,
  retired_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (
    environment_id, record_kind, tenant_id, data_role,
    residency_partition, shard_id, assignment_generation
  ),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (
    (record_kind = 'placement_policy' AND
      data_role = '__policy__' AND
      shard_id = '__policy__' AND
      isolation_policy IS NOT NULL AND
      residency_policy_id IS NOT NULL AND
      state IN ('provisioning', 'active', 'migrating', 'blocked')) OR
    (record_kind = 'shard_assignment' AND
      data_role IN ('tenant_core/default', 'tenant_core/users', 'tenant_pii') AND
      shard_id <> '__policy__' AND
      state IN ('pending', 'active', 'draining', 'retired'))
  )
);

CREATE UNIQUE INDEX idx_control_tsa_policy_tenant
  ON control_tenant_shard_assignments(environment_id, tenant_id)
  WHERE record_kind = 'placement_policy';

CREATE UNIQUE INDEX idx_control_tsa_policy_idempotency
  ON control_tenant_shard_assignments(environment_id, idempotency_key)
  WHERE record_kind = 'placement_policy' AND idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX idx_control_tsa_active_role_primary
  ON control_tenant_shard_assignments(environment_id, tenant_id, data_role, residency_partition)
  WHERE record_kind = 'shard_assignment' AND state = 'active' AND is_write_primary = 1;

CREATE INDEX idx_control_tsa_shard
  ON control_tenant_shard_assignments(environment_id, shard_id, state)
  WHERE record_kind = 'shard_assignment';

-- 13. Unified tenant default & account shard allocations
CREATE TABLE control_tenant_allocations (
  allocation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  allocation_kind TEXT COLLATE "C" NOT NULL CHECK (allocation_kind IN ('tenant_default', 'account_route')),
  tenant_id TEXT COLLATE "C" NOT NULL,
  account_key TEXT COLLATE "C",
  data_role TEXT COLLATE "C" NOT NULL
    CHECK (data_role IN ('tenant_core/default', 'tenant_core/users', 'tenant_pii')),
  residency_partition TEXT COLLATE "C" NOT NULL,
  shard_id TEXT COLLATE "C" NOT NULL,
  route_generation BIGINT NOT NULL DEFAULT 1 CHECK (route_generation >= 1),
  reservation_state TEXT COLLATE "C" NOT NULL DEFAULT 'reserved'
    CHECK (reservation_state IN ('reserved', 'committed', 'released', 'expired')),
  idempotency_key TEXT COLLATE "C" NOT NULL,
  reserved_until BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  committed_at BIGINT,
  released_at BIGINT,
  updated_at BIGINT NOT NULL,
  UNIQUE (environment_id, allocation_kind, idempotency_key),
  FOREIGN KEY (shard_id, environment_id)
    REFERENCES control_tenant_shards(shard_id, environment_id),
  CHECK (
    (allocation_kind = 'tenant_default' AND account_key IS NULL AND data_role = 'tenant_core/default') OR
    (allocation_kind = 'account_route' AND account_key IS NOT NULL AND data_role IN ('tenant_core/users', 'tenant_pii'))
  )
);

CREATE UNIQUE INDEX idx_control_tenant_alloc_active_default
  ON control_tenant_allocations(environment_id, tenant_id)
  WHERE allocation_kind = 'tenant_default' AND reservation_state IN ('reserved', 'committed');

CREATE UNIQUE INDEX idx_control_tenant_alloc_active_account
  ON control_tenant_allocations(environment_id, tenant_id, account_key, data_role)
  WHERE allocation_kind = 'account_route' AND reservation_state IN ('reserved', 'committed');

CREATE INDEX idx_control_tenant_alloc_shard_state
  ON control_tenant_allocations(environment_id, shard_id, reservation_state, reserved_until);

-- 14. Online tenant placement migration coordinator
CREATE TABLE control_tenant_placement_migrations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  source_isolation_policy TEXT COLLATE "C" NOT NULL CHECK (source_isolation_policy = 'shared_pool'),
  target_isolation_policy TEXT COLLATE "C" NOT NULL CHECK (target_isolation_policy = 'tenant_exclusive'),
  residency_policy_id TEXT COLLATE "C" NOT NULL,
  residency_partition TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (
    state IN (
      'planned', 'provisioning_targets', 'backfilling', 'verifying',
      'cutover_ready', 'cutover_committed', 'source_retiring',
      'completed', 'rolled_back', 'blocked'
    )
  ),
  source_route_generation BIGINT NOT NULL CHECK (source_route_generation >= 1),
  target_route_generation BIGINT NOT NULL CHECK (target_route_generation >= 1),
  authoritative_checkpoint_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(authoritative_checkpoint_json::jsonb) = 'object'),
  verification_summary_json TEXT CHECK (
    verification_summary_json IS NULL OR jsonb_typeof(verification_summary_json::jsonb) = 'object'
  ),
  cutover_started_at BIGINT,
  cutover_committed_at BIGINT,
  source_drain_not_before BIGINT,
  rollback_verified_at BIGINT,
  last_error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT,
  UNIQUE (operation_id, environment_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id) ON DELETE CASCADE,
  CHECK (target_route_generation > source_route_generation)
);

CREATE UNIQUE INDEX idx_control_tpm_active_tenant
  ON control_tenant_placement_migrations(environment_id, tenant_id)
  WHERE state NOT IN ('completed', 'rolled_back');

-- 15. Tenant placement migration shard progress & embedded table inventory
CREATE TABLE control_tenant_placement_migration_shards (
  operation_id TEXT COLLATE "C" NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  data_role TEXT COLLATE "C" NOT NULL CHECK (data_role IN ('tenant_core/default', 'tenant_core/users', 'tenant_pii')),
  source_shard_id TEXT COLLATE "C" NOT NULL,
  source_assignment_generation BIGINT NOT NULL CHECK (source_assignment_generation >= 1),
  target_shard_id TEXT COLLATE "C",
  target_assignment_generation BIGINT CHECK (
    target_assignment_generation IS NULL OR target_assignment_generation >= 1
  ),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'planned' CHECK (
    state IN (
      'planned', 'target_ready', 'copying', 'verified',
      'cutover_committed', 'source_retired', 'rolled_back', 'blocked'
    )
  ),
  cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(cursor_json::jsonb) = 'object'),
  source_row_count BIGINT NOT NULL DEFAULT 0 CHECK (source_row_count >= 0),
  copied_row_count BIGINT NOT NULL DEFAULT 0 CHECK (copied_row_count >= 0),
  inventory_verified_at BIGINT,
  inventory_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(inventory_json::jsonb) = 'array'),
  verification_digest TEXT COLLATE "C",
  verified_at BIGINT,
  source_retired_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (operation_id, source_shard_id),
  UNIQUE (operation_id, data_role, source_shard_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_tenant_placement_migrations(operation_id, environment_id) ON DELETE CASCADE,
  FOREIGN KEY (source_shard_id, environment_id)
    REFERENCES control_tenant_shards(shard_id, environment_id),
  FOREIGN KEY (target_shard_id, environment_id)
    REFERENCES control_tenant_shards(shard_id, environment_id)
);

-- 16. Multi-cloud tenant disaster recovery operations (embeds target shard verification state)
CREATE TABLE control_disaster_recovery_operations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  isolation_policy TEXT COLLATE "C" NOT NULL CHECK (isolation_policy = 'tenant_exclusive'),
  disaster_reason TEXT NOT NULL,
  restore_reference TEXT NOT NULL,
  pinned_release_id TEXT COLLATE "C" NOT NULL,
  pinned_core_manifest_digest TEXT COLLATE "C" NOT NULL CHECK (pinned_core_manifest_digest ~ '^[0-9a-f]{64}$'),
  pinned_pii_manifest_digest TEXT COLLATE "C" NOT NULL CHECK (pinned_pii_manifest_digest ~ '^[0-9a-f]{64}$'),
  previous_route_generation BIGINT NOT NULL CHECK (previous_route_generation >= 1),
  recovery_route_generation BIGINT NOT NULL CHECK (recovery_route_generation >= 1),
  deny_published_generation BIGINT,
  state TEXT COLLATE "C" NOT NULL CHECK (
    state IN (
      'fencing', 'awaiting_restore', 'verifying_migrations', 'reprojecting_lookup',
      'verifying_bindings', 'ready_for_reopen', 'completed', 'canceled',
      'rolled_back', 'blocked'
    )
  ),
  lookup_reprojection_stage TEXT COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (
    lookup_reprojection_stage IN (
      'pending', 'purging_existing', 'projecting_identifiers',
      'projecting_aliases', 'verifying_counts', 'complete'
    )
  ),
  lookup_reprojection_cursor_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(lookup_reprojection_cursor_json::jsonb) = 'object'),
  lookup_purged_row_count BIGINT NOT NULL DEFAULT 0 CHECK (lookup_purged_row_count >= 0),
  lookup_projected_row_count BIGINT NOT NULL DEFAULT 0 CHECK (lookup_projected_row_count >= 0),
  lookup_expected_row_count BIGINT CHECK (lookup_expected_row_count IS NULL OR lookup_expected_row_count >= 0),
  targets_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(targets_json::jsonb) = 'array'),
  restore_confirm_idempotency_key TEXT COLLATE "C",
  reopen_idempotency_key TEXT COLLATE "C",
  cancel_idempotency_key TEXT COLLATE "C",
  fenced_at BIGINT,
  restored_at BIGINT,
  migration_verified_at BIGINT,
  lookup_reprojected_at BIGINT,
  binding_smoke_verified_at BIGINT,
  reopened_at BIGINT,
  canceled_at BIGINT,
  last_error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (operation_id, environment_id),
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id) ON DELETE CASCADE,
  CHECK (recovery_route_generation > previous_route_generation)
);

CREATE UNIQUE INDEX idx_control_dr_active_tenant
  ON control_disaster_recovery_operations(environment_id, tenant_id)
  WHERE state NOT IN ('completed', 'canceled', 'rolled_back');

-- 17. Cloud-neutral Lookup physical shards
CREATE TABLE control_lookup_shards (
  lookup_shard_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  residency_policy_id TEXT COLLATE "C" NOT NULL DEFAULT 'builtin:residency:default',
  residency_partition TEXT COLLATE "C" NOT NULL,
  lookup_capacity_domain_id TEXT COLLATE "C" NOT NULL DEFAULT 'lookup:builtin:residency:default:default',
  binding_ref TEXT COLLATE "C" NOT NULL,
  desired_resource_id TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'provisioning', 'ready', 'active', 'draining', 'retired', 'failed')),
  read_replication_mode TEXT COLLATE "C" NOT NULL DEFAULT 'disabled'
    CHECK (read_replication_mode IN ('disabled', 'auto')),
  consistency_policy_version BIGINT NOT NULL DEFAULT 1 CHECK (consistency_policy_version >= 1),
  observed_replication_state TEXT COLLATE "C" NOT NULL DEFAULT 'unknown'
    CHECK (observed_replication_state IN ('unknown', 'disabled', 'enabled', 'applying', 'failed')),
  replication_checked_at BIGINT,
  replication_error_code TEXT COLLATE "C",
  capacity_weight DOUBLE PRECISION NOT NULL DEFAULT 1 CHECK (capacity_weight > 0),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (lookup_shard_id, environment_id),
  UNIQUE (environment_id, residency_partition, binding_ref),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (desired_resource_id, environment_id)
    REFERENCES control_resources(resource_id, environment_id)
);

CREATE INDEX idx_control_lookup_shards_domain
  ON control_lookup_shards(environment_id, lookup_capacity_domain_id, status);

-- 18. Lookup virtual bucket assignments & embedded bucket migration lifecycle
CREATE TABLE control_lookup_bucket_assignments (
  environment_id TEXT COLLATE "C" NOT NULL,
  virtual_bucket BIGINT NOT NULL CHECK (virtual_bucket BETWEEN 0 AND 4095),
  lookup_shard_id TEXT COLLATE "C" NOT NULL,
  assignment_generation BIGINT NOT NULL CHECK (assignment_generation >= 1),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'copying', 'verifying', 'cutover_pending', 'blocked')),
  target_lookup_shard_id TEXT COLLATE "C",
  backfill_cursor TEXT COLLATE "C",
  source_row_count BIGINT CHECK (source_row_count IS NULL OR source_row_count >= 0),
  target_row_count BIGINT CHECK (target_row_count IS NULL OR target_row_count >= 0),
  verification_result_json TEXT CHECK (
    verification_result_json IS NULL OR jsonb_typeof(verification_result_json::jsonb) = 'object'
  ),
  migration_operation_id TEXT COLLATE "C",
  migration_state TEXT COLLATE "C" CHECK (
    migration_state IS NULL OR
    migration_state IN (
      'planned', 'copying', 'verifying', 'cutover_pending',
      'cutover_grace', 'complete', 'rolled_back', 'blocked'
    )
  ),
  migration_source_lookup_shard_id TEXT COLLATE "C",
  migration_target_lookup_shard_id TEXT COLLATE "C",
  source_assignment_generation BIGINT,
  target_assignment_generation BIGINT,
  cutover_started_at BIGINT,
  cutover_registry_generation BIGINT,
  grace_expires_at BIGINT,
  migration_last_error_code TEXT COLLATE "C",
  migration_created_at BIGINT,
  migration_completed_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, virtual_bucket),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (lookup_shard_id, environment_id)
    REFERENCES control_lookup_shards(lookup_shard_id, environment_id),
  FOREIGN KEY (target_lookup_shard_id, environment_id)
    REFERENCES control_lookup_shards(lookup_shard_id, environment_id)
);

CREATE INDEX idx_control_lookup_buckets_migration_op
  ON control_lookup_bucket_assignments(environment_id, migration_operation_id)
  WHERE migration_operation_id IS NOT NULL;

CREATE INDEX idx_control_lookup_buckets_shard
  ON control_lookup_bucket_assignments(environment_id, lookup_shard_id, state);

-- 19. Unified Lookup HMAC key state, HMAC rotations, rotation sources/shards & Ed25519 signing keys
CREATE TABLE control_key_states (
  environment_id TEXT COLLATE "C" NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL CHECK (
    record_kind IN (
      'lookup_hmac_state',
      'lookup_hmac_rotation',
      'lookup_hmac_rotation_source',
      'lookup_hmac_verification_shard',
      'signing_key'
    )
  ),
  state_key TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C",
  key_purpose TEXT COLLATE "C",
  slot TEXT COLLATE "C",
  key_id TEXT COLLATE "C",
  key_fingerprint TEXT COLLATE "C",
  key_generation BIGINT,
  normalization_version BIGINT,
  secondary_slot TEXT COLLATE "C",
  secondary_key_id TEXT COLLATE "C",
  secondary_key_fingerprint TEXT COLLATE "C",
  secondary_key_generation BIGINT,
  state TEXT COLLATE "C" NOT NULL,
  write_mode TEXT COLLATE "C" CHECK (write_mode IS NULL OR write_mode IN ('current_only', 'dual_write')),
  shard_id TEXT COLLATE "C",
  source_kind TEXT COLLATE "C",
  data_role TEXT COLLATE "C",
  binding_ref TEXT COLLATE "C",
  row_count BIGINT CHECK (row_count IS NULL OR row_count >= 0),
  secondary_row_count BIGINT CHECK (secondary_row_count IS NULL OR secondary_row_count >= 0),
  grace_expires_at BIGINT,
  activated_at BIGINT,
  completed_at BIGINT,
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, record_kind, state_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (
    record_kind <> 'signing_key' OR (
      key_purpose IN ('runtime_registry', 'smoke_rpc', 'lookup_registry', 'lookup_hmac_key_state', 'plugin_runner_registry') AND
      slot IN ('a', 'b') AND
      key_id IS NOT NULL AND
      key_fingerprint IS NOT NULL AND
      state IN ('staged', 'active', 'retiring', 'retired', 'revoked') AND
      (payload_json::jsonb ->> 'kty') = 'OKP' AND
      (payload_json::jsonb ->> 'crv') = 'Ed25519' AND
      jsonb_typeof(payload_json::jsonb -> 'x') = 'string' AND
      length(COALESCE(payload_json::jsonb ->> 'x', '')) = 43 AND
      NOT ((payload_json::jsonb) ? 'd') AND
      NOT ((payload_json::jsonb) ? 'k')
    )
  )
);

CREATE UNIQUE INDEX idx_control_key_states_active_hmac_rot
  ON control_key_states(environment_id)
  WHERE record_kind = 'lookup_hmac_rotation' AND state NOT IN ('complete', 'blocked');

CREATE UNIQUE INDEX idx_control_key_states_active_signing_key
  ON control_key_states(environment_id, key_purpose)
  WHERE record_kind = 'signing_key' AND state = 'active';

CREATE UNIQUE INDEX idx_control_key_states_signing_key_id
  ON control_key_states(environment_id, key_purpose, key_id)
  WHERE record_kind = 'signing_key';

CREATE INDEX idx_control_key_states_operation
  ON control_key_states(environment_id, record_kind, operation_id)
  WHERE operation_id IS NOT NULL;

-- 20. Unified signed runtime, lookup, HMAC-key & plugin-runner registry publications
CREATE TABLE control_registry_publications (
  environment_id TEXT COLLATE "C" NOT NULL,
  publication_kind TEXT COLLATE "C" NOT NULL CHECK (
    publication_kind IN (
      'tenant_route_state',
      'tenant_runtime_publication',
      'lookup_registry',
      'lookup_hmac_key_state',
      'plugin_runner_registry'
    )
  ),
  subject_key TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C",
  generation BIGINT NOT NULL CHECK (generation >= 1),
  secondary_generation BIGINT,
  status TEXT COLLATE "C" NOT NULL,
  registry_object_key TEXT COLLATE "C",
  content_digest TEXT COLLATE "C",
  snapshot_jws TEXT,
  signing_key_id TEXT COLLATE "C",
  referenced_shard_ids TEXT COLLATE "C" NOT NULL DEFAULT '|',
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  issued_at BIGINT,
  expires_at BIGINT,
  published_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, publication_kind, subject_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (
    publication_kind <> 'tenant_runtime_publication' OR
    status <> 'active' OR
    (snapshot_jws IS NOT NULL AND signing_key_id IS NOT NULL AND registry_object_key IS NOT NULL)
  )
);

CREATE INDEX idx_control_reg_pub_tenant
  ON control_registry_publications(environment_id, publication_kind, tenant_id, generation);

-- 21. Unified exclusive Control leases
CREATE TABLE control_leases (
  environment_id TEXT COLLATE "C" NOT NULL,
  lease_kind TEXT COLLATE "C" NOT NULL CHECK (
    lease_kind IN (
      'directory_rewrite',
      'service_binding_reconciler',
      'service_deployment',
      'bootstrap_accelerator'
    )
  ),
  lease_key TEXT COLLATE "C" NOT NULL,
  owner_id TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C",
  operation_kind TEXT COLLATE "C",
  fencing_token BIGINT NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
  lease_expires_at BIGINT NOT NULL,
  mutation_started BIGINT NOT NULL DEFAULT 0 CHECK (mutation_started IN (0, 1)),
  rollback_verified_at BIGINT,
  expected_source_version_id TEXT COLLATE "C",
  previous_deployment_id TEXT COLLATE "C",
  patch_result_version_id TEXT COLLATE "C",
  patch_result_deployment_id TEXT COLLATE "C",
  checkpoint_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(checkpoint_json::jsonb) = 'object'),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, lease_kind, lease_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  CHECK (rollback_verified_at IS NULL OR mutation_started = 0)
);

-- 22. Control coordination state (probes, shard metadata, accelerator JTI replay guard, budget, storage scan)
CREATE TABLE control_coordination_state (
  scope_id TEXT COLLATE "C" NOT NULL,
  namespace TEXT COLLATE "C" NOT NULL,
  state_key TEXT COLLATE "C" NOT NULL,
  epoch_or_version BIGINT NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  lease_owner TEXT COLLATE "C",
  lease_token TEXT COLLATE "C",
  lease_expires_at BIGINT,
  correlation_id TEXT COLLATE "C",
  value_json TEXT CHECK (value_json IS NULL OR jsonb_typeof(value_json::jsonb) IS NOT NULL),
  expires_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);

CREATE INDEX idx_control_coordination_state_expires
  ON control_coordination_state(expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX idx_control_coordination_state_scope_ns
  ON control_coordination_state(scope_id, namespace);

-- 23. Governance & scale-out projections (legal hold, lookup retention, lookup & account scale forecasts)
CREATE TABLE control_governance_projections (
  environment_id TEXT COLLATE "C" NOT NULL,
  projection_kind TEXT COLLATE "C" NOT NULL CHECK (
    projection_kind IN (
      'lookup_scale_out_forecast',
      'account_scale_out_forecast',
      'lookup_retention_policy',
      'account_legal_hold'
    )
  ),
  projection_key TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C",
  account_id TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL,
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation >= 0),
  source_operation_id TEXT COLLATE "C",
  source_updated_at BIGINT,
  payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (environment_id, projection_kind, projection_key),
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_control_gov_proj_source_op
  ON control_governance_projections(environment_id, projection_kind, source_operation_id)
  WHERE projection_kind IN ('lookup_retention_policy', 'account_legal_hold')
    AND source_operation_id IS NOT NULL;

CREATE INDEX idx_control_gov_proj_legal_hold
  ON control_governance_projections(environment_id, tenant_id, account_id, status)
  WHERE projection_kind = 'account_legal_hold';

-- 24. Control plane audit events
CREATE TABLE control_audit_events (
  event_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  environment_id TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C",
  event_type TEXT COLLATE "C" NOT NULL,
  actor_type TEXT COLLATE "C" NOT NULL,
  actor_id TEXT COLLATE "C",
  resource_kind TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  outcome TEXT COLLATE "C" NOT NULL CHECK (outcome IN ('attempted', 'succeeded', 'failed', 'blocked', 'denied')),
  redacted_payload_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(redacted_payload_json::jsonb) = 'object'),
  created_at BIGINT NOT NULL,
  FOREIGN KEY (environment_id) REFERENCES control_environments(environment_id) ON DELETE CASCADE,
  FOREIGN KEY (operation_id, environment_id)
    REFERENCES control_operations(operation_id, environment_id)
);

CREATE INDEX idx_control_audit_events_env_created
  ON control_audit_events(environment_id, created_at, event_id);

CREATE INDEX idx_control_audit_events_operation
  ON control_audit_events(operation_id)
  WHERE operation_id IS NOT NULL;
