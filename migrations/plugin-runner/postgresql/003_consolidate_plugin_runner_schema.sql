-- =============================================================================
-- v0.6.0 Step 4.2: Consolidate Plugin Runner Schema (36 -> 11 Tables, 0 Triggers)
-- Logical stream: plugin-runner-postgresql
-- =============================================================================

-- Drop legacy Plugin Runner tables in child-before-parent order.
DROP TABLE IF EXISTS public.authrim_runtime_probes;
DROP TABLE IF EXISTS public.plugin_runner_notification_route_entries;
DROP TABLE IF EXISTS public.plugin_runner_notification_route_sets;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_rollout_results;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_rollouts;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_artifacts;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_credential_slots;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_egress_allowed_hosts;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_hook_policies;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_manifests;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_resources;
DROP TABLE IF EXISTS public.plugin_runner_dynamic_worker_releases;
DROP TABLE IF EXISTS public.plugin_runner_config_mutations;
DROP TABLE IF EXISTS public.plugin_runner_config_key_rotations;
DROP TABLE IF EXISTS public.plugin_runner_encrypted_configs;
DROP TABLE IF EXISTS public.plugin_runner_human_verification_configs;
DROP TABLE IF EXISTS public.plugin_runner_installation_mutation_scopes;
DROP TABLE IF EXISTS public.plugin_runner_approved_mutation_scopes;
DROP TABLE IF EXISTS public.plugin_runner_dispatch_leases;
DROP TABLE IF EXISTS public.plugin_runner_rate_limit_buckets;
DROP TABLE IF EXISTS public.plugin_runner_circuit_breakers;
DROP TABLE IF EXISTS public.plugin_runner_egress_audit;
DROP TABLE IF EXISTS public.plugin_runner_egress_allowed_hosts;
DROP TABLE IF EXISTS public.plugin_runner_hook_policies;
DROP TABLE IF EXISTS public.plugin_runner_tenant_external_gates;
DROP TABLE IF EXISTS public.plugin_runner_installations;
DROP TABLE IF EXISTS public.plugin_runner_shard_cursors;
DROP TABLE IF EXISTS public.plugin_runner_registry_shards;
DROP TABLE IF EXISTS public.plugin_runner_registry_state;
DROP TABLE IF EXISTS public.plugin_runner_full_sweep_state;
DROP TABLE IF EXISTS public.plugin_runner_r2_metric_scan_state;
DROP TABLE IF EXISTS public.plugin_runner_migration_state;

-- 1. Consolidated Plugin Runner coordination state
CREATE TABLE public.plugin_coordination_state (
  scope_id TEXT COLLATE "C" NOT NULL,
  namespace TEXT COLLATE "C" NOT NULL CHECK (namespace IN (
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
  state_key TEXT COLLATE "C" NOT NULL,
  epoch_or_version BIGINT NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  correlation_id TEXT COLLATE "C",
  value_json TEXT CHECK (
    value_json IS NULL OR (jsonb_typeof(value_json::jsonb) IS NOT NULL AND length(value_json) <= 65536)
  ),
  lease_owner TEXT COLLATE "C",
  lease_expires_at BIGINT,
  next_due_at BIGINT,
  budget_remaining BIGINT NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at BIGINT,
  last_completed_at BIGINT,
  last_error_code TEXT COLLATE "C",
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key),
  CHECK (
    (lease_owner IS NULL AND lease_expires_at IS NULL) OR
    (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_coordination_active_key_rotation
  ON public.plugin_coordination_state(correlation_id)
  WHERE namespace = 'config_key_rotation' AND correlation_id = 'active';

CREATE UNIQUE INDEX ux_plugin_coordination_registry_binding
  ON public.plugin_coordination_state(correlation_id)
  WHERE namespace = 'registry_shard' AND correlation_id IS NOT NULL;

CREATE UNIQUE INDEX ux_plugin_coordination_active_sweep
  ON public.plugin_coordination_state(correlation_id)
  WHERE namespace = 'full_sweep' AND correlation_id = 'active';

CREATE INDEX idx_plugin_coordination_registry_active
  ON public.plugin_coordination_state(namespace, epoch_or_version, state_key)
  WHERE namespace = 'registry_shard';

CREATE INDEX idx_plugin_coordination_shards_due
  ON public.plugin_coordination_state(namespace, next_due_at, lease_expires_at, state_key)
  WHERE namespace = 'shard_cursor';

INSERT INTO public.plugin_coordination_state (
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
CREATE TABLE public.plugin_releases (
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
  policy_json TEXT NOT NULL CHECK (jsonb_typeof(policy_json::jsonb) = 'object'),
  hook_policies_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(hook_policies_json::jsonb) = 'array'),
  egress_allowed_hosts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(egress_allowed_hosts_json::jsonb) = 'array'),
  credential_slots_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(credential_slots_json::jsonb) = 'array'),
  manifest_state TEXT COLLATE "C"
    CHECK (manifest_state IS NULL OR manifest_state IN ('staging', 'active', 'revoked')),
  manifest_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(manifest_json::jsonb) = 'object'),
  manifest_updated_at BIGINT,
  artifact_ref_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(artifact_ref_json::jsonb) = 'object'),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'published' CHECK (state IN ('published', 'revoked')),
  published_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (plugin_id, version_digest),
  UNIQUE (plugin_id, version_digest, code_sha256, code_object_key),
  CHECK (
    (manifest_state IS NULL AND manifest_updated_at IS NULL) OR
    (manifest_state IS NOT NULL AND manifest_updated_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_releases_manifest_head
  ON public.plugin_releases(plugin_id)
  WHERE manifest_state IS NOT NULL;

CREATE INDEX idx_plugin_releases_active_manifest
  ON public.plugin_releases(manifest_state, state, plugin_id)
  WHERE manifest_state = 'active';

-- 3. Consolidated plugin installations, platform built-in policies, and tenant external gates
CREATE TABLE public.plugin_installations (
  installation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'installation'
    CHECK (record_kind IN ('installation', 'tenant_gate', 'plugin_policy')),
  tenant_id TEXT COLLATE "C" NOT NULL
    CHECK (length(tenant_id) BETWEEN 1 AND 256 AND tenant_id ~ '^[A-Za-z0-9._:-]+$'),
  plugin_id TEXT COLLATE "C" NOT NULL,
  backend_kind TEXT COLLATE "C" NOT NULL DEFAULT 'in_process'
    CHECK (backend_kind IN ('dynamic_worker', 'in_process')),
  script_name TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'enabled', 'blocked')),
  config_version BIGINT NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  platform_concurrency_cap BIGINT NOT NULL DEFAULT 4
    CHECK (platform_concurrency_cap BETWEEN 1 AND 32),
  platform_rate_per_minute BIGINT NOT NULL DEFAULT 60
    CHECK (platform_rate_per_minute BETWEEN 1 AND 10000),
  pending_activation_request_id TEXT COLLATE "C" CHECK (
    pending_activation_request_id IS NULL OR (
      length(pending_activation_request_id) BETWEEN 1 AND 256 AND
      pending_activation_request_id ~ '^[A-Za-z0-9._:-]+$'
    )
  ),
  pinned_version_digest TEXT COLLATE "C" CHECK (
    pinned_version_digest IS NULL OR pinned_version_digest ~ '^[0-9a-f]{64}$'
  ),
  pinned_activated_at BIGINT,
  hook_policies_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(hook_policies_json::jsonb) = 'array'),
  egress_allowed_hosts_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(egress_allowed_hosts_json::jsonb) = 'array'),
  human_verification_json TEXT NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(human_verification_json::jsonb) = 'object'),
  mutation_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(mutation_scopes_json::jsonb) = 'array'),
  approved_scopes_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(approved_scopes_json::jsonb) = 'array'),
  external_gate_json TEXT CHECK (
    external_gate_json IS NULL OR jsonb_typeof(external_gate_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, plugin_id),
  UNIQUE (tenant_id, installation_id),
  FOREIGN KEY (plugin_id, pinned_version_digest)
    REFERENCES public.plugin_releases(plugin_id, version_digest),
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
  ON public.plugin_installations(pending_activation_request_id)
  WHERE pending_activation_request_id IS NOT NULL;

CREATE INDEX idx_plugin_installations_backend_state_tenant
  ON public.plugin_installations(record_kind, backend_kind, state, tenant_id);

CREATE INDEX idx_plugin_installations_rollout
  ON public.plugin_installations(plugin_id, record_kind, backend_kind, state, installation_id);

-- 4. Encrypted plugin credentials & idempotent config mutation receipts
CREATE TABLE public.plugin_encrypted_configs (
  installation_id TEXT COLLATE "C" NOT NULL,
  config_key TEXT COLLATE "C" NOT NULL,
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  record_kind TEXT COLLATE "C" NOT NULL DEFAULT 'credential'
    CHECK (record_kind IN ('credential', 'mutation')),
  tenant_id TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  injection_kind TEXT COLLATE "C"
    CHECK (injection_kind IS NULL OR injection_kind IN ('header', 'bearer', 'json_field', 'form_field')),
  injection_name TEXT COLLATE "C",
  destination_host TEXT COLLATE "C",
  encryption_key_id TEXT COLLATE "C",
  encrypted_value TEXT,
  nonce_fingerprint TEXT COLLATE "C",
  reencrypt_state TEXT COLLATE "C" NOT NULL DEFAULT 'current'
    CHECK (reencrypt_state IN ('current', 'pending', 'verified', 'not_applicable')),
  last_mutation_json TEXT CHECK (
    last_mutation_json IS NULL OR jsonb_typeof(last_mutation_json::jsonb) = 'object'
  ),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (installation_id, config_key, config_version),
  FOREIGN KEY (installation_id) REFERENCES public.plugin_installations(installation_id)
    ON DELETE CASCADE,
  CHECK (
    (record_kind = 'credential' AND
      config_key <> '__mutation__' AND
      operation_id IS NULL AND
      injection_kind IS NOT NULL AND
      injection_name IS NOT NULL AND
      injection_name ~ '^[A-Za-z0-9_.-]{1,64}$' AND
      destination_host IS NOT NULL AND
      destination_host = lower(destination_host) AND
      position('/' in destination_host) = 0 AND position(':' in destination_host) = 0 AND
      ((injection_kind = 'bearer' AND lower(injection_name) = 'authorization') OR injection_kind <> 'bearer') AND
      encryption_key_id IS NOT NULL AND
      encryption_key_id ~ '^[a-z0-9._-]{1,64}$' AND
      encrypted_value IS NOT NULL AND substr(encrypted_value, 1, 7) = 'enc:v1:' AND
      nonce_fingerprint IS NOT NULL AND
      nonce_fingerprint ~ '^[0-9a-f]{64}$' AND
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
  ON public.plugin_encrypted_configs(nonce_fingerprint)
  WHERE nonce_fingerprint IS NOT NULL;

CREATE UNIQUE INDEX ux_plugin_encrypted_configs_operation
  ON public.plugin_encrypted_configs(operation_id)
  WHERE operation_id IS NOT NULL;

CREATE INDEX idx_plugin_encrypted_configs_key_id
  ON public.plugin_encrypted_configs(encryption_key_id, installation_id, config_key, config_version)
  WHERE record_kind = 'credential';

-- 5. Notification channel provider route order
CREATE TABLE public.plugin_notification_routes (
  tenant_id TEXT COLLATE "C" NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  channel TEXT COLLATE "C" NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  config_version BIGINT NOT NULL CHECK (config_version >= 1),
  state TEXT COLLATE "C" NOT NULL CHECK (state IN ('enabled', 'disabled')),
  last_operation_id TEXT COLLATE "C" NOT NULL UNIQUE CHECK (length(last_operation_id) BETWEEN 1 AND 256),
  order_fingerprint TEXT COLLATE "C" NOT NULL
    CHECK (order_fingerprint ~ '^[0-9a-f]{64}$'),
  entries_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(entries_json::jsonb) = 'array'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, channel)
);

-- 6. Cloud-neutral dedicated plugin resource bindings
CREATE TABLE public.plugin_resources (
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
  CHECK (plugin_id ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
  CHECK (logical_resource_id ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
  CHECK (logical_binding_name ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  CHECK (
    (resource_kind = 'd1' AND host_binding_ref ~ '^PRES_D1_[A-F0-9]{24}$') OR
    (resource_kind = 'kv_namespace' AND host_binding_ref ~ '^PRES_KV_[A-F0-9]{24}$') OR
    (resource_kind = 'r2_bucket' AND host_binding_ref ~ '^PRES_R2_[A-F0-9]{24}$')
  ),
  CHECK (length(control_operation_id) BETWEEN 1 AND 256)
);

CREATE INDEX idx_plugin_resources_active
  ON public.plugin_resources(installation_id, tenant_id, state);

-- 7. Dynamic plugin rollout operations & target results
CREATE TABLE public.plugin_rollouts (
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
  results_json TEXT NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(results_json::jsonb) = 'array'),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (plugin_id, target_version_digest)
    REFERENCES public.plugin_releases(plugin_id, version_digest),
  CHECK (
    (lease_owner IS NULL AND lease_until IS NULL) OR
    (lease_owner IS NOT NULL AND lease_until IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_plugin_rollouts_running_plugin
  ON public.plugin_rollouts(plugin_id)
  WHERE state = 'running';

-- 8. Consolidated runtime circuit breakers, rate-limit buckets, and dispatch leases
CREATE TABLE public.plugin_runtime_limits (
  limit_kind TEXT COLLATE "C" NOT NULL CHECK (limit_kind IN ('circuit_breaker', 'rate_bucket', 'dispatch_lease')),
  scope_id TEXT COLLATE "C" NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL,
  capability TEXT COLLATE "C" NOT NULL,
  destination_host TEXT COLLATE "C" NOT NULL DEFAULT '',
  limit_id TEXT COLLATE "C" NOT NULL DEFAULT '',
  installation_id TEXT COLLATE "C",
  breaker_state TEXT COLLATE "C" CHECK (breaker_state IS NULL OR breaker_state IN ('closed', 'open', 'half_open')),
  failure_count BIGINT NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  opened_at BIGINT,
  retry_after BIGINT,
  probe_token TEXT COLLATE "C",
  probe_until BIGINT,
  window_started_at BIGINT,
  used_count BIGINT NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  lease_expires_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (limit_kind, scope_id, tenant_id, capability, destination_host, limit_id),
  FOREIGN KEY (installation_id) REFERENCES public.plugin_installations(installation_id)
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
  ON public.plugin_runtime_limits(limit_kind, scope_id, tenant_id, capability, destination_host, lease_expires_at);

CREATE INDEX idx_plugin_runtime_limits_breaker_retry
  ON public.plugin_runtime_limits(limit_kind, breaker_state, retry_after, probe_until);

CREATE UNIQUE INDEX ux_plugin_runtime_limits_lease_id
  ON public.plugin_runtime_limits(limit_id)
  WHERE limit_kind = 'dispatch_lease';

-- 9. Outbound egress audit log
CREATE TABLE public.plugin_egress_audit (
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
  FOREIGN KEY (installation_id) REFERENCES public.plugin_installations(installation_id)
    ON DELETE CASCADE
);

CREATE INDEX idx_plugin_egress_audit_created
  ON public.plugin_egress_audit(created_at, audit_id);

CREATE INDEX idx_plugin_egress_audit_tenant
  ON public.plugin_egress_audit(tenant_id, created_at, audit_id);
