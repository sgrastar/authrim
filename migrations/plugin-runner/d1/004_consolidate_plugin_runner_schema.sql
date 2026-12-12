-- =============================================================================
-- v0.6.0 Step 4.2: Consolidate Plugin Runner Schema (36 -> 11 Tables, 8 -> 0 Triggers)
-- =============================================================================
-- Target tables (11):
--   1. migration_metadata
--   2. plugin_coordination_state
--   3. plugin_egress_audit
--   4. plugin_encrypted_configs
--   5. plugin_installations
--   6. plugin_notification_routes
--   7. plugin_releases
--   8. plugin_resources
--   9. plugin_rollouts
--  10. plugin_runtime_limits
--  11. plugin_snapshot_boundaries
-- =============================================================================

PRAGMA foreign_keys = OFF;

-- Drop remaining SQLite triggers on legacy Plugin Runner tables.
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_resource_identity_immutable;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_resource_operation_fenced;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_artifact_activate;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_artifact_installation;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_artifact_update;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_rollout_running_insert;
DROP TRIGGER IF EXISTS trg_plugin_runner_dynamic_rollout_running_update;
DROP TRIGGER IF EXISTS trg_plugin_runner_notification_route_entry_enabled;

-- Drop legacy Plugin Runner tables in child-before-parent order.
DROP TABLE IF EXISTS authrim_runtime_probes;
DROP TABLE IF EXISTS plugin_runner_notification_route_entries;
DROP TABLE IF EXISTS plugin_runner_notification_route_sets;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_rollout_results;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_rollouts;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_artifacts;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_credential_slots;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_egress_allowed_hosts;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_hook_policies;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_manifests;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_resources;
DROP TABLE IF EXISTS plugin_runner_dynamic_worker_releases;
DROP TABLE IF EXISTS plugin_runner_config_mutations;
DROP TABLE IF EXISTS plugin_runner_config_key_rotations;
DROP TABLE IF EXISTS plugin_runner_encrypted_configs;
DROP TABLE IF EXISTS plugin_runner_human_verification_configs;
DROP TABLE IF EXISTS plugin_runner_installation_mutation_scopes;
DROP TABLE IF EXISTS plugin_runner_approved_mutation_scopes;
DROP TABLE IF EXISTS plugin_runner_dispatch_leases;
DROP TABLE IF EXISTS plugin_runner_rate_limit_buckets;
DROP TABLE IF EXISTS plugin_runner_circuit_breakers;
DROP TABLE IF EXISTS plugin_runner_egress_audit;
DROP TABLE IF EXISTS plugin_runner_egress_allowed_hosts;
DROP TABLE IF EXISTS plugin_runner_hook_policies;
DROP TABLE IF EXISTS plugin_runner_tenant_external_gates;
DROP TABLE IF EXISTS plugin_runner_installations;
DROP TABLE IF EXISTS plugin_runner_shard_cursors;
DROP TABLE IF EXISTS plugin_runner_registry_shards;
DROP TABLE IF EXISTS plugin_runner_registry_state;
DROP TABLE IF EXISTS plugin_runner_full_sweep_state;
DROP TABLE IF EXISTS plugin_runner_r2_metric_scan_state;
DROP TABLE IF EXISTS plugin_runner_migration_state;

-- 1. Consolidated Plugin Runner coordination state
--    (probes, shard metadata, migration state, full sweep, storage metric scan,
--     config key rotation, registry state, registry shards, shard cursors)
CREATE TABLE plugin_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN (
    'shard_metadata',
    'runtime_probe',
    'migration_state',
    'full_sweep',
    'storage_metric_scan',
    'config_key_rotation',
    'registry_state',
    'registry_shard',
    'shard_cursor'
  )),
  state_key TEXT NOT NULL,
  epoch_or_version INTEGER NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  correlation_id TEXT,
  value_json TEXT CHECK (
    value_json IS NULL OR (json_valid(value_json) AND length(value_json) <= 65536)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  next_due_at INTEGER,
  budget_remaining INTEGER NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at INTEGER,
  last_completed_at INTEGER,
  last_error_code TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key),
  CHECK (
    (lease_owner IS NULL AND lease_expires_at IS NULL) OR
    (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_coordination_active_key_rotation
  ON plugin_coordination_state(correlation_id)
  WHERE namespace = 'config_key_rotation' AND correlation_id = 'active';

CREATE UNIQUE INDEX ux_plugin_coordination_registry_binding
  ON plugin_coordination_state(correlation_id)
  WHERE namespace = 'registry_shard' AND correlation_id IS NOT NULL;

CREATE UNIQUE INDEX ux_plugin_coordination_active_sweep
  ON plugin_coordination_state(correlation_id)
  WHERE namespace = 'full_sweep' AND correlation_id = 'active';

CREATE INDEX idx_plugin_coordination_registry_active
  ON plugin_coordination_state(namespace, epoch_or_version, state_key)
  WHERE namespace = 'registry_shard';

CREATE INDEX idx_plugin_coordination_shards_due
  ON plugin_coordination_state(namespace, next_due_at, lease_expires_at, state_key)
  WHERE namespace = 'shard_cursor';

INSERT INTO plugin_coordination_state (
  scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json,
  lease_owner, lease_expires_at, next_due_at, budget_remaining,
  last_started_at, last_completed_at, last_error_code, updated_at
) VALUES (
  '__runner__',
  'registry_state',
  'active',
  0,
  NULL,
  '{"active_generation":0,"pending_generation":null,"pending_cursor":0,"pending_shard_count":0,"sweep_started_at":null,"sweep_completed_at":null,"sweep_overdue":0}',
  NULL,
  NULL,
  NULL,
  0,
  NULL,
  NULL,
  NULL,
  0
);

-- 2. Cloud-neutral dynamic plugin releases
--    (embeds manifest head state, hook policies, egress allowed hosts, credential slots, artifact metadata)
CREATE TABLE plugin_releases (
  plugin_id TEXT NOT NULL,
  version_digest TEXT NOT NULL
    CHECK (length(version_digest) = 64 AND version_digest NOT GLOB '*[^0-9a-f]*'),
  code_sha256 TEXT NOT NULL
    CHECK (length(code_sha256) = 64 AND code_sha256 NOT GLOB '*[^0-9a-f]*'),
  code_object_key TEXT NOT NULL
    CHECK (code_object_key GLOB 'plugins/*.json' AND length(code_object_key) BETWEEN 14 AND 512),
  source_manifest_hash TEXT NOT NULL
    CHECK (length(source_manifest_hash) = 64 AND source_manifest_hash NOT GLOB '*[^0-9a-f]*'),
  capability_manifest_digest TEXT NOT NULL
    CHECK (length(capability_manifest_digest) = 64 AND capability_manifest_digest NOT GLOB '*[^0-9a-f]*'),
  policy_json TEXT NOT NULL CHECK (json_valid(policy_json) AND json_type(policy_json) = 'object'),
  hook_policies_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(hook_policies_json) AND json_type(hook_policies_json) = 'array'),
  egress_allowed_hosts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(egress_allowed_hosts_json) AND json_type(egress_allowed_hosts_json) = 'array'),
  credential_slots_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(credential_slots_json) AND json_type(credential_slots_json) = 'array'),
  manifest_state TEXT CHECK (manifest_state IS NULL OR manifest_state IN ('staging', 'active', 'revoked')),
  manifest_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(manifest_json) AND json_type(manifest_json) = 'object'),
  manifest_updated_at INTEGER,
  artifact_ref_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(artifact_ref_json) AND json_type(artifact_ref_json) = 'object'),
  state TEXT NOT NULL DEFAULT 'published' CHECK (state IN ('published', 'revoked')),
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version_digest),
  UNIQUE (plugin_id, version_digest, code_sha256, code_object_key),
  CHECK (
    (manifest_state IS NULL AND manifest_updated_at IS NULL) OR
    (manifest_state IS NOT NULL AND manifest_updated_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_releases_manifest_head
  ON plugin_releases(plugin_id)
  WHERE manifest_state IS NOT NULL;

CREATE INDEX idx_plugin_releases_active_manifest
  ON plugin_releases(manifest_state, state, plugin_id)
  WHERE manifest_state = 'active';

-- 3. Consolidated plugin installations, platform built-in policies, and tenant external gates
CREATE TABLE plugin_installations (
  installation_id TEXT PRIMARY KEY NOT NULL,
  record_kind TEXT NOT NULL DEFAULT 'installation'
    CHECK (record_kind IN ('installation', 'tenant_gate', 'plugin_policy')),
  tenant_id TEXT NOT NULL
    CHECK (length(tenant_id) BETWEEN 1 AND 256 AND tenant_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
  plugin_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL DEFAULT 'in_process'
    CHECK (backend_kind IN ('dynamic_worker', 'in_process')),
  script_name TEXT,
  state TEXT NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'enabled', 'blocked')),
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  platform_concurrency_cap INTEGER NOT NULL DEFAULT 4
    CHECK (platform_concurrency_cap BETWEEN 1 AND 32),
  platform_rate_per_minute INTEGER NOT NULL DEFAULT 60
    CHECK (platform_rate_per_minute BETWEEN 1 AND 10000),
  pending_activation_request_id TEXT CHECK (
    pending_activation_request_id IS NULL OR (
      length(pending_activation_request_id) BETWEEN 1 AND 256 AND
      pending_activation_request_id NOT GLOB '*[^A-Za-z0-9._:-]*'
    )
  ),
  pinned_version_digest TEXT CHECK (
    pinned_version_digest IS NULL OR (
      length(pinned_version_digest) = 64 AND pinned_version_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  pinned_activated_at INTEGER,
  hook_policies_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(hook_policies_json) AND json_type(hook_policies_json) = 'array'),
  egress_allowed_hosts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(egress_allowed_hosts_json) AND json_type(egress_allowed_hosts_json) = 'array'),
  human_verification_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(human_verification_json) AND json_type(human_verification_json) = 'object'),
  mutation_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(mutation_scopes_json) AND json_type(mutation_scopes_json) = 'array'),
  approved_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(approved_scopes_json) AND json_type(approved_scopes_json) = 'array'),
  external_gate_json TEXT CHECK (
    external_gate_json IS NULL OR (json_valid(external_gate_json) AND json_type(external_gate_json) = 'object')
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, plugin_id),
  UNIQUE (tenant_id, installation_id),
  FOREIGN KEY (plugin_id, pinned_version_digest)
    REFERENCES plugin_releases(plugin_id, version_digest),
  CHECK (
    record_kind <> 'installation' OR (
      (backend_kind = 'dynamic_worker' AND script_name IS NOT NULL) OR
      (backend_kind = 'in_process' AND script_name IS NULL)
    )
  ),
  CHECK (
    record_kind <> 'tenant_gate' OR (
      installation_id = 'tenant-gate:' || tenant_id AND
      plugin_id = '__tenant_gate__' AND
      backend_kind = 'in_process' AND
      script_name IS NULL AND
      state IN ('disabled', 'enabled') AND
      pending_activation_request_id IS NULL
    )
  ),
  CHECK (
    record_kind <> 'plugin_policy' OR (
      installation_id = 'plugin-policy:' || plugin_id AND
      tenant_id = '__platform__' AND
      backend_kind = 'in_process' AND
      script_name IS NULL AND
      pending_activation_request_id IS NULL
    )
  ),
  CHECK (
    (pinned_version_digest IS NULL AND pinned_activated_at IS NULL) OR
    (pinned_version_digest IS NOT NULL AND pinned_activated_at IS NOT NULL AND
     record_kind = 'installation' AND backend_kind = 'dynamic_worker')
  )
);

CREATE UNIQUE INDEX ux_plugin_installations_pending_activation
  ON plugin_installations(pending_activation_request_id)
  WHERE pending_activation_request_id IS NOT NULL;

CREATE INDEX idx_plugin_installations_backend_state_tenant
  ON plugin_installations(record_kind, backend_kind, state, tenant_id);

CREATE INDEX idx_plugin_installations_rollout
  ON plugin_installations(plugin_id, record_kind, backend_kind, state, installation_id);

-- 4. Encrypted plugin credentials & idempotent config mutation receipts
CREATE TABLE plugin_encrypted_configs (
  installation_id TEXT NOT NULL,
  config_key TEXT NOT NULL,
  config_version INTEGER NOT NULL CHECK (config_version >= 1),
  record_kind TEXT NOT NULL DEFAULT 'credential'
    CHECK (record_kind IN ('credential', 'mutation')),
  tenant_id TEXT,
  operation_id TEXT,
  injection_kind TEXT
    CHECK (injection_kind IS NULL OR injection_kind IN ('header', 'bearer', 'json_field', 'form_field')),
  injection_name TEXT,
  destination_host TEXT,
  encryption_key_id TEXT,
  encrypted_value TEXT,
  nonce_fingerprint TEXT,
  reencrypt_state TEXT NOT NULL DEFAULT 'current'
    CHECK (reencrypt_state IN ('current', 'pending', 'verified', 'not_applicable')),
  last_mutation_json TEXT CHECK (
    last_mutation_json IS NULL OR (json_valid(last_mutation_json) AND json_type(last_mutation_json) = 'object')
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (installation_id, config_key, config_version),
  FOREIGN KEY (installation_id) REFERENCES plugin_installations(installation_id)
    ON DELETE CASCADE,
  CHECK (
    (record_kind = 'credential' AND
      config_key <> '__mutation__' AND
      operation_id IS NULL AND
      injection_kind IS NOT NULL AND
      injection_name IS NOT NULL AND
      injection_name NOT GLOB '*[^A-Za-z0-9_.-]*' AND length(injection_name) BETWEEN 1 AND 64 AND
      destination_host IS NOT NULL AND
      destination_host = lower(destination_host) AND
      instr(destination_host, '/') = 0 AND instr(destination_host, ':') = 0 AND
      ((injection_kind = 'bearer' AND lower(injection_name) = 'authorization') OR injection_kind <> 'bearer') AND
      encryption_key_id IS NOT NULL AND
      encryption_key_id NOT GLOB '*[^a-z0-9._-]*' AND length(encryption_key_id) BETWEEN 1 AND 64 AND
      encrypted_value IS NOT NULL AND substr(encrypted_value, 1, 7) = 'enc:v1:' AND
      nonce_fingerprint IS NOT NULL AND
      nonce_fingerprint NOT GLOB '*[^0-9a-f]*' AND length(nonce_fingerprint) = 64 AND
      reencrypt_state IN ('current', 'pending', 'verified'))
    OR
    (record_kind = 'mutation' AND
      config_key = '__mutation__' AND
      tenant_id IS NOT NULL AND
      operation_id IS NOT NULL AND length(operation_id) BETWEEN 1 AND 256 AND
      injection_kind IS NULL AND
      injection_name IS NULL AND
      destination_host IS NULL AND
      encryption_key_id IS NULL AND
      encrypted_value IS NULL AND
      nonce_fingerprint IS NULL AND
      reencrypt_state = 'not_applicable' AND
      last_mutation_json IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_encrypted_configs_nonce
  ON plugin_encrypted_configs(nonce_fingerprint)
  WHERE nonce_fingerprint IS NOT NULL;

CREATE UNIQUE INDEX ux_plugin_encrypted_configs_operation
  ON plugin_encrypted_configs(operation_id)
  WHERE operation_id IS NOT NULL;

CREATE INDEX idx_plugin_encrypted_configs_key_id
  ON plugin_encrypted_configs(encryption_key_id, installation_id, config_key, config_version)
  WHERE record_kind = 'credential';

-- 5. Notification channel provider route order (embeds priority entries_json)
CREATE TABLE plugin_notification_routes (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  config_version INTEGER NOT NULL CHECK (config_version >= 1),
  state TEXT NOT NULL CHECK (state IN ('enabled', 'disabled')),
  last_operation_id TEXT NOT NULL UNIQUE CHECK (length(last_operation_id) BETWEEN 1 AND 256),
  order_fingerprint TEXT NOT NULL
    CHECK (order_fingerprint NOT GLOB '*[^0-9a-f]*' AND length(order_fingerprint) = 64),
  entries_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(entries_json) AND json_type(entries_json) = 'array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, channel)
);

-- 6. Cloud-neutral dedicated plugin resource bindings
CREATE TABLE plugin_resources (
  installation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  logical_resource_id TEXT NOT NULL,
  logical_binding_name TEXT NOT NULL,
  host_binding_ref TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('d1', 'kv_namespace', 'r2_bucket')),
  access_mode TEXT NOT NULL CHECK (access_mode IN ('read_only', 'read_write')),
  ownership_fingerprint TEXT NOT NULL
    CHECK (length(ownership_fingerprint) = 64 AND ownership_fingerprint NOT GLOB '*[^0-9a-f]*'),
  control_operation_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (installation_id, logical_resource_id),
  UNIQUE (host_binding_ref),
  UNIQUE (installation_id, logical_binding_name),
  CHECK (length(installation_id) BETWEEN 1 AND 256),
  CHECK (length(tenant_id) BETWEEN 1 AND 256),
  CHECK (length(plugin_id) BETWEEN 1 AND 128
    AND plugin_id GLOB '[a-z0-9]*' AND plugin_id NOT GLOB '*[^a-z0-9._-]*'),
  CHECK (length(logical_resource_id) BETWEEN 1 AND 128
    AND logical_resource_id GLOB '[a-z0-9]*'
    AND logical_resource_id NOT GLOB '*[^a-z0-9._-]*'),
  CHECK (length(logical_binding_name) BETWEEN 1 AND 128
    AND logical_binding_name GLOB '[A-Z]*'
    AND logical_binding_name NOT GLOB '*[^A-Z0-9_]*'),
  CHECK (length(host_binding_ref) = 32
    AND substr(host_binding_ref, 9) NOT GLOB '*[^A-F0-9]*'
    AND ((resource_kind = 'd1' AND host_binding_ref GLOB 'PRES_D1_*')
      OR (resource_kind = 'kv_namespace' AND host_binding_ref GLOB 'PRES_KV_*')
      OR (resource_kind = 'r2_bucket' AND host_binding_ref GLOB 'PRES_R2_*'))),
  CHECK (length(control_operation_id) BETWEEN 1 AND 256)
);

CREATE INDEX idx_plugin_resources_active
  ON plugin_resources(installation_id, tenant_id, state);

-- 7. Dynamic plugin rollout operations & target results (embeds results_json; partial unique index replaces triggers)
CREATE TABLE plugin_rollouts (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
  plugin_id TEXT NOT NULL,
  target_version_digest TEXT NOT NULL
    CHECK (length(target_version_digest) = 64 AND target_version_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL DEFAULT 'running'
    CHECK (state IN ('running', 'completed', 'completed_with_errors', 'blocked')),
  cursor_installation_id TEXT,
  succeeded_count INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_count >= 0),
  blocked_count INTEGER NOT NULL DEFAULT 0 CHECK (blocked_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  lease_owner TEXT,
  lease_fence INTEGER NOT NULL DEFAULT 0 CHECK (lease_fence >= 0),
  lease_until INTEGER,
  last_error_code TEXT,
  results_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(results_json) AND json_type(results_json) = 'array'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (plugin_id, target_version_digest)
    REFERENCES plugin_releases(plugin_id, version_digest),
  CHECK (
    (lease_owner IS NULL AND lease_until IS NULL) OR
    (lease_owner IS NOT NULL AND lease_until IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_rollouts_running_plugin
  ON plugin_rollouts(plugin_id)
  WHERE state = 'running';

-- 8. Consolidated runtime circuit breakers, rate-limit buckets, and dispatch leases
CREATE TABLE plugin_runtime_limits (
  limit_kind TEXT NOT NULL CHECK (limit_kind IN ('circuit_breaker', 'rate_bucket', 'dispatch_lease')),
  scope_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  destination_host TEXT NOT NULL DEFAULT '',
  limit_id TEXT NOT NULL DEFAULT '',
  installation_id TEXT,
  breaker_state TEXT CHECK (breaker_state IS NULL OR breaker_state IN ('closed', 'open', 'half_open')),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  opened_at INTEGER,
  retry_after INTEGER,
  probe_token TEXT,
  probe_until INTEGER,
  window_started_at INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (limit_kind, scope_id, tenant_id, capability, destination_host, limit_id),
  FOREIGN KEY (installation_id) REFERENCES plugin_installations(installation_id)
    ON DELETE CASCADE,
  CHECK (
    (limit_kind = 'circuit_breaker' AND
      destination_host = '' AND
      limit_id = '' AND
      breaker_state IS NOT NULL AND
      window_started_at IS NULL AND
      lease_expires_at IS NULL)
    OR
    (limit_kind = 'rate_bucket' AND
      limit_id = '' AND
      installation_id IS NOT NULL AND
      installation_id = scope_id AND
      breaker_state IS NULL AND
      window_started_at IS NOT NULL AND
      lease_expires_at IS NULL)
    OR
    (limit_kind = 'dispatch_lease' AND
      limit_id <> '' AND
      installation_id IS NOT NULL AND
      installation_id = scope_id AND
      breaker_state IS NULL AND
      window_started_at IS NULL AND
      lease_expires_at IS NOT NULL)
  )
);

CREATE INDEX idx_plugin_runtime_limits_dispatch_scope
  ON plugin_runtime_limits(limit_kind, scope_id, tenant_id, capability, destination_host, lease_expires_at);

CREATE INDEX idx_plugin_runtime_limits_breaker_retry
  ON plugin_runtime_limits(limit_kind, breaker_state, retry_after, probe_until);

CREATE UNIQUE INDEX ux_plugin_runtime_limits_lease_id
  ON plugin_runtime_limits(limit_id)
  WHERE limit_kind = 'dispatch_lease';

-- 9. Outbound egress audit log
CREATE TABLE plugin_egress_audit (
  audit_id TEXT PRIMARY KEY NOT NULL,
  installation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  destination_host TEXT NOT NULL,
  credential_injected INTEGER NOT NULL CHECK (credential_injected IN (0, 1)),
  result_code TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (installation_id) REFERENCES plugin_installations(installation_id)
    ON DELETE CASCADE
);

CREATE INDEX idx_plugin_egress_audit_created
  ON plugin_egress_audit(created_at, audit_id);

CREATE INDEX idx_plugin_egress_audit_tenant
  ON plugin_egress_audit(tenant_id, created_at, audit_id);

PRAGMA foreign_keys = ON;
