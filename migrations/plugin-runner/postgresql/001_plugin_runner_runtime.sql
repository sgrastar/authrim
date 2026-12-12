-- Migration: 001_plugin_runner_runtime.sql
-- Logical stream: plugin-runner-postgresql
-- Description: Complete 1:1 PostgreSQL schema for the Plugin Runner family (translated from
--              migrations/plugin-runner/d1/001_0_5_0_plugin_runner_baseline.sql with zero triggers).
--              Parent tables precede referencing foreign keys; identifier columns use COLLATE "C";
--              integer/epoch columns use BIGINT; GLOB/instr checks are translated to portable
--              PostgreSQL regular expressions and position().

CREATE TABLE plugin_runner_installations (
  installation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  plugin_id TEXT COLLATE "C" NOT NULL,
  backend_kind TEXT COLLATE "C" NOT NULL CHECK (backend_kind IN ('dynamic_worker', 'in_process')),
  script_name TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'enabled', 'blocked')),
  config_version BIGINT NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  platform_concurrency_cap BIGINT NOT NULL DEFAULT 4
    CHECK (platform_concurrency_cap BETWEEN 1 AND 32),
  platform_rate_per_minute BIGINT NOT NULL DEFAULT 60
    CHECK (platform_rate_per_minute BETWEEN 1 AND 10000),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  pending_activation_request_id TEXT COLLATE "C"
    CHECK (
      pending_activation_request_id IS NULL OR (
        length(pending_activation_request_id) BETWEEN 1 AND 256 AND
        pending_activation_request_id ~ '^[A-Za-z0-9._:-]+$'
      )
    ),
  UNIQUE (tenant_id, plugin_id),
  UNIQUE (tenant_id, installation_id),
  CHECK ((backend_kind = 'dynamic_worker' AND script_name IS NOT NULL) OR
         (backend_kind = 'in_process' AND script_name IS NULL))
);

CREATE TABLE plugin_runner_dynamic_worker_releases (
  plugin_id TEXT COLLATE "C" NOT NULL,
  version_digest TEXT COLLATE "C" NOT NULL
    CHECK (version_digest ~ '^[0-9a-f]{64}$'),
  code_sha256 TEXT COLLATE "C" NOT NULL
    CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  code_object_key TEXT COLLATE "C" NOT NULL
    CHECK (code_object_key ~ '^plugins/.*\.json$' AND length(code_object_key) BETWEEN 14 AND 512),
  source_manifest_hash TEXT COLLATE "C" NOT NULL
    CHECK (source_manifest_hash ~ '^[0-9a-f]{64}$'),
  capability_manifest_digest TEXT COLLATE "C" NOT NULL
    CHECK (capability_manifest_digest ~ '^[0-9a-f]{64}$'),
  policy_json TEXT NOT NULL CHECK (jsonb_typeof(policy_json::jsonb) IS NOT NULL),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'published'
    CHECK (state IN ('published', 'revoked')),
  published_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_digest),
  UNIQUE (plugin_id, version_digest, code_sha256, code_object_key)
);

CREATE TABLE plugin_runner_dynamic_worker_rollouts (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
  plugin_id TEXT COLLATE "C" NOT NULL,
  target_version_digest TEXT COLLATE "C" NOT NULL
    CHECK (target_version_digest ~ '^[0-9a-f]{64}$'),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'running'
    CHECK (state IN ('running', 'completed', 'completed_with_errors', 'blocked')),
  cursor_installation_id TEXT COLLATE "C",
  succeeded_count BIGINT NOT NULL DEFAULT 0 CHECK (succeeded_count >= 0),
  blocked_count BIGINT NOT NULL DEFAULT 0 CHECK (blocked_count >= 0),
  failed_count BIGINT NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  lease_owner TEXT COLLATE "C",
  lease_fence BIGINT NOT NULL DEFAULT 0 CHECK (lease_fence >= 0),
  lease_until BIGINT,
  last_error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (plugin_id, target_version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest),
  CHECK ((lease_owner IS NULL AND lease_until IS NULL) OR
         (lease_owner IS NOT NULL AND lease_until IS NOT NULL))
);

CREATE TABLE plugin_runner_hook_policies (
  plugin_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  timeout_ms BIGINT NOT NULL CHECK (timeout_ms BETWEEN 1 AND 30000),
  failure_policy TEXT COLLATE "C" NOT NULL CHECK (failure_policy IN ('fail_open', 'fail_closed', 'retry_async')),
  max_attempts BIGINT NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
  async_retry_budget_seconds BIGINT NOT NULL DEFAULT 86400
    CHECK (async_retry_budget_seconds BETWEEN 60 AND 604800),
  circuit_breaker_threshold BIGINT NOT NULL CHECK (circuit_breaker_threshold BETWEEN 1 AND 1000),
  circuit_breaker_cooldown_seconds BIGINT NOT NULL
    CHECK (circuit_breaker_cooldown_seconds BETWEEN 1 AND 86400),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, capability)
);

CREATE TABLE plugin_runner_egress_allowed_hosts (
  plugin_id TEXT COLLATE "C" NOT NULL,
  rule_id TEXT COLLATE "C" NOT NULL,
  match_kind TEXT COLLATE "C" NOT NULL CHECK (match_kind IN ('exact', 'suffix_wildcard')),
  host_pattern TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, rule_id),
  CHECK (host_pattern = lower(host_pattern)),
  CHECK (position('/' in host_pattern) = 0),
  CHECK (position(':' in host_pattern) = 0),
  CHECK ((match_kind = 'exact' AND position('*' in host_pattern) = 0) OR
         (match_kind = 'suffix_wildcard' AND
          substr(host_pattern, 1, 2) = '*.' AND
          position('.' in substr(host_pattern, 3)) > 0))
);

CREATE TABLE plugin_runner_circuit_breakers (
  plugin_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL DEFAULT 'closed' CHECK (state IN ('closed', 'open', 'half_open')),
  failure_count BIGINT NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  opened_at BIGINT,
  retry_after BIGINT,
  updated_at BIGINT NOT NULL,
  probe_token TEXT COLLATE "C",
  probe_until BIGINT,
  PRIMARY KEY (plugin_id, tenant_id, capability)
);

CREATE TABLE plugin_runner_migration_state (
  stream_id TEXT COLLATE "C" NOT NULL,
  migration_id TEXT COLLATE "C" NOT NULL,
  release_id TEXT COLLATE "C" NOT NULL,
  manifest_digest TEXT COLLATE "C" NOT NULL CHECK (length(manifest_digest) = 64),
  sql_digest TEXT COLLATE "C" NOT NULL CHECK (length(sql_digest) = 64),
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('pending', 'applying', 'applied', 'failed')),
  operation_id TEXT COLLATE "C" NOT NULL,
  applied_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (stream_id, migration_id)
);

CREATE TABLE plugin_runner_approved_mutation_scopes (
  plugin_id TEXT COLLATE "C" NOT NULL,
  mutation_scope TEXT COLLATE "C" NOT NULL CHECK (mutation_scope = 'account.metadata.write'),
  approved_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, mutation_scope)
);

CREATE TABLE plugin_runner_notification_route_sets (
  tenant_id TEXT COLLATE "C" NOT NULL,
  channel TEXT COLLATE "C" NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('enabled', 'disabled')),
  last_operation_id TEXT COLLATE "C" NOT NULL UNIQUE,
  order_fingerprint TEXT COLLATE "C" NOT NULL
    CHECK (order_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, channel),
  UNIQUE (tenant_id, channel, config_version),
  CHECK (length(tenant_id) BETWEEN 1 AND 256),
  CHECK (length(last_operation_id) BETWEEN 1 AND 256)
);

CREATE TABLE plugin_runner_dynamic_worker_hook_policies (
  plugin_id TEXT COLLATE "C" NOT NULL,
  version_digest TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  timeout_ms BIGINT NOT NULL CHECK (timeout_ms BETWEEN 1 AND 30000),
  failure_policy TEXT COLLATE "C" NOT NULL CHECK (failure_policy IN ('fail_open', 'fail_closed', 'retry_async')),
  max_attempts BIGINT NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
  async_retry_budget_seconds BIGINT NOT NULL
    CHECK (async_retry_budget_seconds BETWEEN 60 AND 604800),
  circuit_breaker_threshold BIGINT NOT NULL CHECK (circuit_breaker_threshold BETWEEN 1 AND 1000),
  circuit_breaker_cooldown_seconds BIGINT NOT NULL
    CHECK (circuit_breaker_cooldown_seconds BETWEEN 1 AND 86400),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_digest, capability),
  FOREIGN KEY (plugin_id, version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest)
    ON DELETE CASCADE
);

CREATE TABLE plugin_runner_dynamic_worker_egress_allowed_hosts (
  plugin_id TEXT COLLATE "C" NOT NULL,
  version_digest TEXT COLLATE "C" NOT NULL,
  rule_id TEXT COLLATE "C" NOT NULL,
  match_kind TEXT COLLATE "C" NOT NULL CHECK (match_kind IN ('exact', 'suffix_wildcard')),
  host_pattern TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_digest, rule_id),
  FOREIGN KEY (plugin_id, version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest)
    ON DELETE CASCADE,
  CHECK (host_pattern = lower(host_pattern)),
  CHECK (position('/' in host_pattern) = 0),
  CHECK (position(':' in host_pattern) = 0),
  CHECK ((match_kind = 'exact' AND position('*' in host_pattern) = 0) OR
         (match_kind = 'suffix_wildcard' AND
          substr(host_pattern, 1, 2) = '*.' AND
          position('.' in substr(host_pattern, 3)) > 0))
);

CREATE TABLE plugin_runner_dynamic_worker_credential_slots (
  plugin_id TEXT COLLATE "C" NOT NULL,
  version_digest TEXT COLLATE "C" NOT NULL,
  config_key TEXT COLLATE "C" NOT NULL,
  required BIGINT NOT NULL CHECK (required IN (0, 1)),
  destination_host TEXT COLLATE "C" NOT NULL,
  injection_kind TEXT COLLATE "C" NOT NULL CHECK (injection_kind IN ('header', 'bearer')),
  injection_name TEXT COLLATE "C" NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_digest, config_key),
  FOREIGN KEY (plugin_id, version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest)
    ON DELETE CASCADE,
  CHECK (destination_host = lower(destination_host) AND position('/' in destination_host) = 0
    AND position(':' in destination_host) = 0),
  CHECK (injection_name ~ '^[A-Za-z0-9-]{1,64}$'),
  CHECK ((injection_kind = 'bearer' AND lower(injection_name) = 'authorization') OR
         (injection_kind = 'header' AND lower(injection_name) <> 'authorization'))
);

CREATE TABLE plugin_runner_dynamic_worker_resources (
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  plugin_id TEXT COLLATE "C" NOT NULL,
  logical_resource_id TEXT COLLATE "C" NOT NULL,
  logical_binding_name TEXT COLLATE "C" NOT NULL,
  host_binding_ref TEXT COLLATE "C" NOT NULL,
  resource_kind TEXT COLLATE "C" NOT NULL CHECK (resource_kind IN ('d1', 'kv_namespace', 'r2_bucket')),
  access_mode TEXT COLLATE "C" NOT NULL CHECK (access_mode IN ('read_only', 'read_write')),
  ownership_fingerprint TEXT COLLATE "C" NOT NULL
    CHECK (ownership_fingerprint ~ '^[0-9a-f]{64}$'),
  control_operation_id TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, logical_resource_id),
  UNIQUE (host_binding_ref),
  UNIQUE (installation_id, logical_binding_name),
  CHECK (length(installation_id) BETWEEN 1 AND 256),
  CHECK (length(tenant_id) BETWEEN 1 AND 256),
  CHECK (length(plugin_id) BETWEEN 1 AND 128 AND plugin_id ~ '^[a-z0-9][a-z0-9._-]*$'),
  CHECK (length(logical_resource_id) BETWEEN 1 AND 128 AND logical_resource_id ~ '^[a-z0-9][a-z0-9._-]*$'),
  CHECK (length(logical_binding_name) BETWEEN 1 AND 128 AND logical_binding_name ~ '^[A-Z][A-Z0-9_]*$'),
  CHECK (length(host_binding_ref) = 32
    AND substr(host_binding_ref, 9) ~ '^[A-F0-9]+$'
    AND ((resource_kind = 'd1' AND host_binding_ref LIKE 'PRES_D1_%')
      OR (resource_kind = 'kv_namespace' AND host_binding_ref LIKE 'PRES_KV_%')
      OR (resource_kind = 'r2_bucket' AND host_binding_ref LIKE 'PRES_R2_%'))),
  CHECK (length(control_operation_id) BETWEEN 1 AND 256)
);

CREATE TABLE authrim_runtime_probes (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  role TEXT COLLATE "C" NOT NULL,
  probe_kind TEXT COLLATE "C" NOT NULL,
  nonce TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE migration_metadata (
  id TEXT COLLATE "C" PRIMARY KEY DEFAULT 'global' NOT NULL,
  current_version BIGINT NOT NULL DEFAULT 0,
  last_migration_at BIGINT,
  environment TEXT COLLATE "C" DEFAULT 'development',
  metadata_json TEXT
);

CREATE TABLE plugin_runner_config_key_rotations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  active_operation_key TEXT COLLATE "C" NOT NULL,
  from_key_id TEXT COLLATE "C" NOT NULL,
  to_key_id TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('reencrypting', 'grace', 'complete', 'blocked')),
  cursor_installation_id TEXT COLLATE "C",
  cursor_config_key TEXT COLLATE "C",
  cursor_config_version BIGINT,
  source_count BIGINT NOT NULL CHECK (source_count >= 0),
  reencrypted_count BIGINT NOT NULL DEFAULT 0 CHECK (reencrypted_count >= 0),
  grace_until BIGINT,
  last_error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT,
  UNIQUE (active_operation_key),
  CHECK (from_key_id <> to_key_id),
  CHECK ((state IN ('reencrypting', 'grace', 'blocked') AND active_operation_key = 'active') OR
         (state = 'complete' AND active_operation_key = 'operation:' || operation_id)),
  CHECK ((cursor_installation_id IS NULL AND cursor_config_key IS NULL AND
          cursor_config_version IS NULL) OR
         (cursor_installation_id IS NOT NULL AND cursor_config_key IS NOT NULL AND
          cursor_config_version IS NOT NULL)),
  CHECK ((state = 'grace' AND grace_until IS NOT NULL) OR state <> 'grace'),
  CHECK ((state = 'complete' AND completed_at IS NOT NULL) OR state <> 'complete')
);

CREATE TABLE plugin_runner_config_mutations (
  operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  request_fingerprint TEXT COLLATE "C" NOT NULL
    CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  fingerprint_key_id TEXT COLLATE "C" NOT NULL
    CHECK (fingerprint_key_id ~ '^[a-z0-9._-]{1,64}$'),
  target_config_version BIGINT NOT NULL CHECK (target_config_version >= 1),
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('applying', 'applied')),
  created_at BIGINT NOT NULL,
  applied_at BIGINT,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE,
  UNIQUE (installation_id, target_config_version),
  CHECK ((state = 'applying' AND applied_at IS NULL) OR
         (state = 'applied' AND applied_at IS NOT NULL))
);

CREATE TABLE plugin_runner_dispatch_leases (
  lease_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  destination_host TEXT COLLATE "C" NOT NULL DEFAULT '',
  lease_expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE
);

CREATE TABLE plugin_runner_dynamic_worker_artifacts (
  artifact_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  installation_id TEXT COLLATE "C" NOT NULL,
  plugin_id TEXT COLLATE "C" NOT NULL,
  version_digest TEXT COLLATE "C" NOT NULL
    CHECK (version_digest ~ '^[0-9a-f]{64}$'),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'active', 'blocked', 'retired')),
  activated_at BIGINT,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE,
  FOREIGN KEY (plugin_id, version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest),
  CHECK ((state = 'active' AND activated_at IS NOT NULL) OR
         (state <> 'active' AND activated_at IS NULL))
);

CREATE TABLE plugin_runner_dynamic_worker_manifests (
  plugin_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  active_version_digest TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL DEFAULT 'staging' CHECK (state IN ('staging', 'active', 'revoked')),
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (plugin_id, active_version_digest)
    REFERENCES plugin_runner_dynamic_worker_releases(plugin_id, version_digest)
);

CREATE TABLE plugin_runner_dynamic_worker_rollout_results (
  operation_id TEXT COLLATE "C" NOT NULL,
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('succeeded', 'blocked', 'failed')),
  error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (operation_id, installation_id),
  FOREIGN KEY (operation_id)
    REFERENCES plugin_runner_dynamic_worker_rollouts(operation_id) ON DELETE CASCADE,
  FOREIGN KEY (installation_id)
    REFERENCES plugin_runner_installations(installation_id) ON DELETE CASCADE,
  CHECK ((state = 'succeeded' AND error_code IS NULL) OR
         (state <> 'succeeded' AND error_code IS NOT NULL))
);

CREATE TABLE plugin_runner_egress_audit (
  audit_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  request_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  destination_host TEXT COLLATE "C" NOT NULL,
  credential_injected BIGINT NOT NULL CHECK (credential_injected IN (0, 1)),
  result_code TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE
);

CREATE TABLE plugin_runner_encrypted_configs (
  installation_id TEXT COLLATE "C" NOT NULL,
  config_key TEXT COLLATE "C" NOT NULL,
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  injection_kind TEXT COLLATE "C" NOT NULL
    CHECK (injection_kind IN ('header', 'bearer', 'json_field', 'form_field')),
  injection_name TEXT COLLATE "C" NOT NULL,
  destination_host TEXT COLLATE "C" NOT NULL,
  encryption_key_id TEXT COLLATE "C" NOT NULL
    CHECK (encryption_key_id ~ '^[a-z0-9._-]{1,64}$'),
  encrypted_value TEXT NOT NULL CHECK (substr(encrypted_value, 1, 7) = 'enc:v1:'),
  nonce_fingerprint TEXT COLLATE "C" NOT NULL UNIQUE
    CHECK (nonce_fingerprint ~ '^[0-9a-f]{64}$'),
  reencrypt_state TEXT COLLATE "C" NOT NULL DEFAULT 'current'
    CHECK (reencrypt_state IN ('current', 'pending', 'verified')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, config_key, config_version),
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE,
  CHECK (injection_name ~ '^[A-Za-z0-9_.-]{1,64}$'),
  CHECK (destination_host = lower(destination_host) AND position('/' in destination_host) = 0
    AND position(':' in destination_host) = 0),
  CHECK ((injection_kind = 'bearer' AND lower(injection_name) = 'authorization') OR
         injection_kind <> 'bearer')
);

CREATE TABLE plugin_runner_full_sweep_state (
  sweep_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'failed')),
  active_sweep_key TEXT COLLATE "C" NOT NULL,
  started_at BIGINT,
  target_completed_at BIGINT,
  completed_at BIGINT,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  scanned_shard_count BIGINT NOT NULL DEFAULT 0 CHECK (scanned_shard_count >= 0),
  error_code TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CHECK ((state IN ('pending', 'running') AND active_sweep_key = 'active') OR
         (state IN ('completed', 'failed') AND active_sweep_key = 'sweep:' || sweep_id))
);

CREATE TABLE plugin_runner_human_verification_configs (
  installation_id TEXT COLLATE "C" NOT NULL,
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  provider TEXT COLLATE "C" NOT NULL CHECK (provider IN ('turnstile', 'hcaptcha', 'recaptcha')),
  site_key TEXT NOT NULL CHECK (length(site_key) BETWEEN 1 AND 2048),
  expected_hostname TEXT COLLATE "C",
  widget_mode TEXT COLLATE "C" NOT NULL CHECK (widget_mode IN ('managed', 'checkbox', 'invisible', 'score')),
  score_threshold DOUBLE PRECISION NOT NULL CHECK (score_threshold >= 0 AND score_threshold <= 1),
  config_fingerprint TEXT COLLATE "C" NOT NULL
    CHECK (config_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, config_version),
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE,
  CHECK (expected_hostname IS NULL OR (
    expected_hostname = lower(expected_hostname) AND
    length(expected_hostname) BETWEEN 1 AND 253 AND
    position('/' in expected_hostname) = 0 AND position(':' in expected_hostname) = 0
  ))
);

CREATE TABLE plugin_runner_installation_mutation_scopes (
  installation_id TEXT COLLATE "C" NOT NULL,
  mutation_scope TEXT COLLATE "C" NOT NULL CHECK (mutation_scope = 'account.metadata.write'),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'enabled')),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, mutation_scope),
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE
);

CREATE TABLE plugin_runner_notification_route_entries (
  tenant_id TEXT COLLATE "C" NOT NULL,
  channel TEXT COLLATE "C" NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  priority BIGINT NOT NULL CHECK (priority BETWEEN 0 AND 7),
  installation_id TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, channel, priority),
  UNIQUE (tenant_id, channel, installation_id),
  FOREIGN KEY (tenant_id, channel, config_version)
    REFERENCES plugin_runner_notification_route_sets(tenant_id, channel, config_version)
    ON UPDATE CASCADE ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, installation_id)
    REFERENCES plugin_runner_installations(tenant_id, installation_id)
    ON DELETE RESTRICT
);

CREATE TABLE plugin_runner_r2_metric_scan_state (
  binding TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (binding = 'PLUGIN_BUNDLES'),
  accumulator_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE plugin_runner_rate_limit_buckets (
  installation_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  destination_host TEXT COLLATE "C" NOT NULL DEFAULT '',
  window_started_at BIGINT NOT NULL,
  used_count BIGINT NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, tenant_id, capability, destination_host),
  FOREIGN KEY (installation_id) REFERENCES plugin_runner_installations(installation_id)
    ON DELETE CASCADE
);

CREATE TABLE plugin_runner_registry_shards (
  tenant_shard_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  binding_ref TEXT COLLATE "C" NOT NULL UNIQUE,
  data_role TEXT COLLATE "C" NOT NULL CHECK (data_role IN ('tenant_core/default', 'tenant_core/users')),
  residency_partition TEXT COLLATE "C" NOT NULL,
  route_generation BIGINT NOT NULL CHECK (route_generation >= 1),
  registry_generation BIGINT NOT NULL CHECK (registry_generation >= 1),
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  updated_at BIGINT NOT NULL
);

CREATE TABLE plugin_runner_registry_state (
  singleton_key TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (singleton_key = 'active'),
  active_generation BIGINT NOT NULL DEFAULT 0 CHECK (active_generation >= 0),
  pending_generation BIGINT CHECK (pending_generation IS NULL OR pending_generation >= 1),
  pending_cursor BIGINT NOT NULL DEFAULT 0 CHECK (pending_cursor >= 0),
  pending_shard_count BIGINT NOT NULL DEFAULT 0 CHECK (pending_shard_count >= 0),
  sweep_started_at BIGINT,
  sweep_completed_at BIGINT,
  sweep_overdue BIGINT NOT NULL DEFAULT 0 CHECK (sweep_overdue IN (0, 1)),
  last_error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
  CHECK (
    (pending_generation IS NULL AND pending_cursor = 0 AND pending_shard_count = 0) OR
    (pending_generation IS NOT NULL AND sweep_started_at IS NOT NULL)
  )
);

INSERT INTO plugin_runner_registry_state VALUES ('active', 0, NULL, 0, 0, NULL, NULL, 0, NULL, 0);

CREATE TABLE plugin_runner_shard_cursors (
  tenant_shard_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  next_due_at BIGINT,
  last_scan_at BIGINT,
  last_generation BIGINT NOT NULL DEFAULT 0 CHECK (last_generation >= 0),
  cursor_json TEXT NOT NULL DEFAULT '{}',
  scheduler_error_code TEXT COLLATE "C",
  consecutive_error_count BIGINT NOT NULL DEFAULT 0 CHECK (consecutive_error_count >= 0),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  updated_at BIGINT NOT NULL
);

CREATE TABLE tenant_backup_snapshots (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('capturing', 'sealed', 'invalid')),
  tenant_key TEXT COLLATE "C" CHECK (tenant_key IS NULL OR length(tenant_key) > 0)
);

CREATE TABLE tenant_backup_preimages (
  snapshot_id TEXT COLLATE "C" NOT NULL REFERENCES tenant_backup_snapshots(id) ON DELETE CASCADE,
  source_table TEXT COLLATE "C" NOT NULL,
  record_key TEXT COLLATE "C" NOT NULL,
  present BIGINT NOT NULL CHECK (present IN (0, 1)),
  row_json TEXT,
  row_partition TEXT COLLATE "C" CHECK (row_partition IS NULL OR length(row_partition) BETWEEN 1 AND 64),
  PRIMARY KEY (snapshot_id, source_table, record_key),
  CHECK ((present = 0 AND row_json IS NULL) OR (present = 1 AND row_json IS NOT NULL))
);

CREATE TABLE tenant_backup_restore_targets (
  id TEXT COLLATE "C" NOT NULL PRIMARY KEY,
  tenant_id TEXT COLLATE "C" NOT NULL,
  operation_id TEXT COLLATE "C" NOT NULL,
  resource_id TEXT COLLATE "C" NOT NULL,
  plan_digest TEXT COLLATE "C" NOT NULL CHECK (length(plan_digest) = 64),
  seed_fingerprint TEXT COLLATE "C" NOT NULL CHECK (length(seed_fingerprint) = 64),
  owner TEXT COLLATE "C" NOT NULL,
  fencing_token BIGINT NOT NULL CHECK (fencing_token > 0),
  lease_expires_at BIGINT NOT NULL,
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('loading', 'sealed', 'invalid'))
);

CREATE TABLE plugin_runner_tenant_external_gates (
  tenant_id TEXT COLLATE "C" PRIMARY KEY NOT NULL
    CHECK (length(tenant_id) BETWEEN 1 AND 256 AND tenant_id ~ '^[A-Za-z0-9._:-]+$'),
  allowed BIGINT NOT NULL CHECK (allowed IN (0, 1)),
  generation BIGINT NOT NULL CHECK (generation >= 1),
  updated_at BIGINT NOT NULL CHECK (updated_at >= 1)
);

CREATE INDEX idx_plugin_runner_circuit_breakers_retry
  ON plugin_runner_circuit_breakers(state, retry_after, probe_until);

CREATE UNIQUE INDEX idx_plugin_runner_dynamic_credential_target
  ON plugin_runner_dynamic_worker_credential_slots(
    plugin_id, version_digest, destination_host, injection_name
  );

CREATE INDEX idx_plugin_runner_dynamic_resource_active
  ON plugin_runner_dynamic_worker_resources(installation_id, tenant_id, state);

CREATE INDEX idx_plugin_runner_dispatch_leases_scope
  ON plugin_runner_dispatch_leases(
    installation_id, tenant_id, capability, destination_host, lease_expires_at
  );

CREATE INDEX idx_plugin_runner_egress_audit_created
  ON plugin_runner_egress_audit(created_at, audit_id);

CREATE INDEX idx_plugin_runner_notification_route_entries_installation
  ON plugin_runner_notification_route_entries(installation_id, tenant_id, channel);

CREATE UNIQUE INDEX idx_plugin_runner_one_active_sweep
  ON plugin_runner_full_sweep_state(active_sweep_key);

CREATE UNIQUE INDEX idx_plugin_runner_pending_activation_request
  ON plugin_runner_installations(pending_activation_request_id);

CREATE INDEX idx_plugin_runner_registry_shards_active
  ON plugin_runner_registry_shards(active, tenant_shard_id);

CREATE INDEX idx_plugin_runner_shards_due
  ON plugin_runner_shard_cursors(next_due_at, lease_expires_at);

CREATE INDEX idx_plugin_runner_worker_artifact_state
  ON plugin_runner_dynamic_worker_artifacts(installation_id, state);

CREATE UNIQUE INDEX idx_plugin_runner_worker_artifact_version
  ON plugin_runner_dynamic_worker_artifacts(installation_id, version_digest);

CREATE INDEX tenant_backup_snapshots_capture
  ON tenant_backup_snapshots(state, tenant_id, id);

CREATE UNIQUE INDEX tenant_backup_restore_target_exclusive
  ON tenant_backup_restore_targets((1));

CREATE INDEX idx_plugin_runner_installations_backend_state_tenant
  ON plugin_runner_installations(backend_kind, state, tenant_id);

CREATE INDEX tenant_backup_preimages_native_order
  ON tenant_backup_preimages(snapshot_id, source_table, present, record_key);
