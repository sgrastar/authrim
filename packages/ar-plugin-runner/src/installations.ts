import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type {
  PluginInstallationResolver,
  PluginInstallationTarget,
} from './dynamic-worker-backend';
import type { PluginHookPolicyResolver } from './outbox';
import type { PluginDispatchPolicy } from './dispatch-limiter';
import { parsePluginHostInterfaceBindings } from '@authrim/ar-lib-core/services/plugin-host-interface-contract';
import {
  parsePluginManifestResources,
  type PluginResourceAccess,
  type PluginResourceBindingDescriptor,
  type PluginResourceKind,
} from './resource-bindings';
import { D1TenantExternalGateStore, EXTERNAL_GATE_OPEN } from './external-gate';
import { findHookPolicy } from './schema-json';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_CAPABILITY = /^[a-z][a-z0-9_.:-]{0,127}$/u;
const SAFE_SCRIPT = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SAFE_BINDING = /^[A-Z][A-Z0-9_]{0,127}$/u;
const SAFE_HOST_BINDING = /^PRES_(?:D1|KV|R2)_[A-F0-9]{24}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_RESOURCES = 16;

interface TargetRow {
  plugin_id: string;
  script_name: string;
  code_object_key: string;
  code_sha256: string;
  policy_json: string;
  hook_policies_json: string;
}

interface ResourceRow {
  plugin_id: string;
  logical_resource_id: string;
  logical_binding_name: string;
  host_binding_ref: string;
  resource_kind: PluginResourceKind;
  access_mode: PluginResourceAccess;
  ownership_fingerprint: string;
}

interface PolicyLookupRow {
  plugin_id: string;
  backend_kind: string;
  pinned_version_digest: string | null;
  platform_concurrency_cap: number | string;
  platform_rate_per_minute: number | string;
  installation_hook_policies_json: string | null;
  plugin_hook_policies_json: string | null;
  release_hook_policies_json: string | null;
}

function capabilityDefaults(capability: string): {
  concurrencyCap: number;
  ratePerMinute: number;
  maxAttempts: number;
  retryBudgetSeconds: number;
} {
  if (capability.startsWith('notifier.')) {
    return { concurrencyCap: 8, ratePerMinute: 120, maxAttempts: 12, retryBudgetSeconds: 604800 };
  }
  if (capability.startsWith('webhook.')) {
    return { concurrencyCap: 4, ratePerMinute: 60, maxAttempts: 10, retryBudgetSeconds: 259200 };
  }
  return { concurrencyCap: 2, ratePerMinute: 30, maxAttempts: 8, retryBudgetSeconds: 86400 };
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_runner_installation_d1_session_required');
  }
  return db.withSession('first-primary');
}

function boundedInteger(value: number | string, minimum: number, maximum: number, code: string) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(code);
  }
  return parsed;
}

export class D1PluginInstallationResolver
  implements PluginInstallationResolver, PluginHookPolicyResolver
{
  constructor(private readonly db: D1Database) {}

  async isExternalGateOpen(tenantId: string): Promise<boolean> {
    return (await new D1TenantExternalGateStore(this.db).get(tenantId)).allowed;
  }

  private async gateUninitialized(
    tenantId: string,
    pluginInstallationId: string
  ): Promise<boolean> {
    const found = await primary(this.db)
      .prepare(
        `SELECT 1 AS found FROM plugin_installations installation
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled' AND installation.backend_kind = 'dynamic_worker'
            AND NOT EXISTS (
              SELECT 1 FROM plugin_installations gate
               WHERE gate.installation_id = 'tenant-gate:' || installation.tenant_id
                 AND gate.record_kind = 'tenant_gate'
                 AND gate.tenant_id = installation.tenant_id)`
      )
      .bind(pluginInstallationId, tenantId)
      .first<{ found: number }>();
    return found !== null;
  }

  async resolveBackend(input: {
    tenantId: string;
    pluginInstallationId: string;
    capability: string;
  }): Promise<{
    pluginId: string;
    backendKind: 'dynamic_worker' | 'in_process';
    timeoutMs: number;
  } | null> {
    if (
      !SAFE_ID.test(input.tenantId) ||
      !SAFE_ID.test(input.pluginInstallationId) ||
      !SAFE_CAPABILITY.test(input.capability)
    ) {
      throw new Error('plugin_installation_lookup_invalid');
    }
    const session = primary(this.db);
    const row = await session
      .prepare(
        `SELECT installation.plugin_id, installation.backend_kind,
                installation.pinned_version_digest,
                installation.platform_concurrency_cap, installation.platform_rate_per_minute,
                installation.hook_policies_json AS installation_hook_policies_json,
                plugin_policy.hook_policies_json AS plugin_hook_policies_json,
                release.hook_policies_json AS release_hook_policies_json
           FROM plugin_installations installation
           LEFT JOIN plugin_installations plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
           LEFT JOIN plugin_releases release
             ON release.plugin_id = installation.plugin_id
            AND release.version_digest = installation.pinned_version_digest
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}`
      )
      .bind(input.pluginInstallationId, input.tenantId)
      .first<PolicyLookupRow>();
    if (
      !row ||
      !SAFE_PLUGIN_ID.test(row.plugin_id) ||
      (row.backend_kind !== 'dynamic_worker' && row.backend_kind !== 'in_process')
    ) {
      return null;
    }
    const matchedPolicy =
      row.backend_kind === 'dynamic_worker'
        ? row.pinned_version_digest && row.release_hook_policies_json !== null
          ? findHookPolicy(
              row.release_hook_policies_json,
              input.capability,
              'plugin_installation_timeout_invalid'
            )
          : null
        : (findHookPolicy(
            row.plugin_hook_policies_json,
            input.capability,
            'plugin_installation_timeout_invalid'
          ) ??
          findHookPolicy(
            row.installation_hook_policies_json,
            input.capability,
            'plugin_installation_timeout_invalid'
          ));
    if (!matchedPolicy) return null;
    return {
      pluginId: row.plugin_id,
      backendKind: row.backend_kind,
      timeoutMs: boundedInteger(
        matchedPolicy.timeout_ms,
        1,
        30_000,
        'plugin_installation_timeout_invalid'
      ),
    };
  }

  async resolve(input: {
    tenantId: string;
    pluginInstallationId: string;
    capability: string;
  }): Promise<PluginInstallationTarget | null> {
    if (
      !SAFE_ID.test(input.tenantId) ||
      !SAFE_ID.test(input.pluginInstallationId) ||
      !SAFE_CAPABILITY.test(input.capability)
    ) {
      throw new Error('plugin_installation_lookup_invalid');
    }
    const session = primary(this.db);
    const row = await session
      .prepare(
        `SELECT installation.plugin_id, installation.script_name,
                release.code_object_key, release.code_sha256, release.policy_json,
                release.hook_policies_json
           FROM plugin_installations installation
           JOIN plugin_releases release
             ON release.plugin_id = installation.plugin_id
            AND release.version_digest = installation.pinned_version_digest
            AND release.state = 'published'
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}
            AND installation.backend_kind = 'dynamic_worker'
            AND EXISTS (
              SELECT 1 FROM plugin_releases manifest
               WHERE manifest.plugin_id = installation.plugin_id
                 AND manifest.manifest_state = 'active'
            )`
      )
      .bind(input.pluginInstallationId, input.tenantId)
      .first<TargetRow>();
    if (!row) return null;
    const matchedPolicy = findHookPolicy(
      row.hook_policies_json,
      input.capability,
      'plugin_installation_timeout_invalid'
    );
    if (!matchedPolicy) return null;
    if (
      !SAFE_PLUGIN_ID.test(row.plugin_id) ||
      !SAFE_SCRIPT.test(row.script_name) ||
      typeof row.code_object_key !== 'string' ||
      typeof row.code_sha256 !== 'string'
    ) {
      throw new Error('plugin_installation_script_invalid');
    }
    let policy: unknown;
    try {
      policy = JSON.parse(row.policy_json);
    } catch {
      throw new Error('plugin_installation_host_interface_invalid');
    }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      throw new Error('plugin_installation_host_interface_invalid');
    }
    const hostInterfaces = parsePluginHostInterfaceBindings(
      (policy as Record<string, unknown>).hostInterfaces,
      'plugin_installation_host_interface_invalid'
    );
    const expectedResources = parsePluginManifestResources(row.policy_json);
    const resourceRows = await session
      .prepare(
        `SELECT plugin_id, logical_resource_id, logical_binding_name, host_binding_ref,
                resource_kind, access_mode, ownership_fingerprint
           FROM plugin_resources
          WHERE installation_id = ? AND tenant_id = ? AND state = 'active'
          ORDER BY logical_resource_id
          LIMIT 17`
      )
      .bind(input.pluginInstallationId, input.tenantId)
      .all<ResourceRow>();
    if (
      resourceRows.results.length !== expectedResources.size ||
      resourceRows.results.length > MAX_RESOURCES
    ) {
      throw new Error('plugin_installation_resource_invalid');
    }
    const seenBindings = new Set<string>();
    const seenHostBindings = new Set<string>();
    const resources: PluginResourceBindingDescriptor[] = resourceRows.results.map((resource) => {
      const expected = expectedResources.get(resource.logical_resource_id);
      const prefix =
        resource.resource_kind === 'd1'
          ? 'PRES_D1_'
          : resource.resource_kind === 'kv_namespace'
            ? 'PRES_KV_'
            : resource.resource_kind === 'r2_bucket'
              ? 'PRES_R2_'
              : null;
      if (
        resource.plugin_id !== row.plugin_id ||
        !expected ||
        expected.binding !== resource.logical_binding_name ||
        expected.kind !== resource.resource_kind ||
        expected.access !== resource.access_mode ||
        !SAFE_BINDING.test(resource.logical_binding_name) ||
        !SAFE_HOST_BINDING.test(resource.host_binding_ref) ||
        !prefix ||
        !resource.host_binding_ref.startsWith(prefix) ||
        !SHA256.test(resource.ownership_fingerprint) ||
        seenBindings.has(resource.logical_binding_name) ||
        seenHostBindings.has(resource.host_binding_ref)
      ) {
        throw new Error('plugin_installation_resource_invalid');
      }
      seenBindings.add(resource.logical_binding_name);
      seenHostBindings.add(resource.host_binding_ref);
      return {
        logicalResourceId: resource.logical_resource_id,
        binding: resource.logical_binding_name,
        hostBindingRef: resource.host_binding_ref,
        kind: resource.resource_kind,
        access: resource.access_mode,
        ownershipFingerprint: resource.ownership_fingerprint,
      };
    });
    return {
      pluginId: row.plugin_id,
      scriptName: row.script_name,
      codeObjectKey: row.code_object_key,
      codeSha256: row.code_sha256,
      timeoutMs: boundedInteger(
        matchedPolicy.timeout_ms,
        1,
        30_000,
        'plugin_installation_timeout_invalid'
      ),
      hostInterfaces,
      resources,
    };
  }

  async resolveDispatchPolicy(input: {
    tenantId: string;
    pluginInstallationId: string;
    capability: string;
  }): Promise<PluginDispatchPolicy> {
    if (
      !SAFE_ID.test(input.tenantId) ||
      !SAFE_ID.test(input.pluginInstallationId) ||
      !SAFE_CAPABILITY.test(input.capability)
    ) {
      throw new Error('plugin_policy_lookup_invalid');
    }
    const row = await primary(this.db)
      .prepare(
        `SELECT installation.plugin_id, installation.backend_kind,
                installation.pinned_version_digest,
                installation.platform_concurrency_cap, installation.platform_rate_per_minute,
                installation.hook_policies_json AS installation_hook_policies_json,
                plugin_policy.hook_policies_json AS plugin_hook_policies_json,
                release.hook_policies_json AS release_hook_policies_json
           FROM plugin_installations installation
           LEFT JOIN plugin_installations plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
           LEFT JOIN plugin_releases release
             ON release.plugin_id = installation.plugin_id
            AND release.version_digest = installation.pinned_version_digest
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}`
      )
      .bind(input.pluginInstallationId, input.tenantId)
      .first<PolicyLookupRow>();
    const matchedPolicy = row
      ? row.backend_kind === 'dynamic_worker'
        ? row.pinned_version_digest && row.release_hook_policies_json !== null
          ? findHookPolicy(
              row.release_hook_policies_json,
              input.capability,
              'plugin_policy_unavailable'
            )
          : null
        : row.backend_kind === 'in_process'
          ? (findHookPolicy(
              row.plugin_hook_policies_json,
              input.capability,
              'plugin_policy_unavailable'
            ) ??
            findHookPolicy(
              row.installation_hook_policies_json,
              input.capability,
              'plugin_policy_unavailable'
            ))
          : null
      : null;
    if (!row && (await this.gateUninitialized(input.tenantId, input.pluginInstallationId))) {
      throw new Error('plugin_gate_uninitialized');
    }
    if (
      !row ||
      !matchedPolicy ||
      !SAFE_ID.test(row.plugin_id) ||
      matchedPolicy.failure_policy !== 'retry_async'
    ) {
      throw new Error('plugin_policy_unavailable');
    }
    const defaults = capabilityDefaults(input.capability);
    return {
      pluginId: row.plugin_id,
      maxAttempts: Math.min(
        defaults.maxAttempts,
        boundedInteger(matchedPolicy.max_attempts, 1, 100, 'plugin_policy_max_attempts_invalid')
      ),
      retryBudgetSeconds: Math.min(
        defaults.retryBudgetSeconds,
        boundedInteger(
          matchedPolicy.async_retry_budget_seconds,
          60,
          604_800,
          'plugin_policy_retry_budget_invalid'
        )
      ),
      concurrencyCap: Math.min(
        defaults.concurrencyCap,
        boundedInteger(row.platform_concurrency_cap, 1, 32, 'plugin_policy_concurrency_invalid')
      ),
      ratePerMinute: Math.min(
        defaults.ratePerMinute,
        boundedInteger(row.platform_rate_per_minute, 1, 10_000, 'plugin_policy_rate_invalid')
      ),
    };
  }
}
