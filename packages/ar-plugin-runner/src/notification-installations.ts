import type { D1Database, D1DatabaseSession, D1Result } from '@cloudflare/workers-types';
import { pluginPolicyInstallationId } from './external-gate';
import {
  findHookPolicy,
  parseEgressRules,
  upsertEgressRuleJson,
  upsertHookPolicyJson,
} from './schema-json';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_SCRIPT = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const BUILTIN_PLUGINS = new Set(['notifier-resend', 'notifier-cloudflare']);

export interface ConfigureNotificationInstallationInput {
  installationId: string;
  tenantId: string;
  pluginId: string;
  backendKind: 'in_process' | 'dynamic_worker';
  scriptName?: string;
  enabled: boolean;
}

export interface ConfigureNotificationInstallationResult {
  installationId: string;
  tenantId: string;
  pluginId: string;
  state: 'enabled' | 'disabled';
  configVersion: number;
}

interface InstallationRow {
  installation_id: string;
  tenant_id: string;
  plugin_id: string;
  backend_kind: string;
  script_name: string | null;
  state: string;
  config_version: number | string;
}

interface PolicyRecordRow {
  hook_policies_json: string;
  egress_allowed_hosts_json: string;
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_notification_installation_d1_session_required');
  }
  return db.withSession('first-primary');
}

function validate(input: unknown): asserts input is ConfigureNotificationInstallationInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('plugin_notification_installation_input_invalid');
  }
  const value = input as Partial<ConfigureNotificationInstallationInput>;
  const expectedKeys = [
    'backendKind',
    'enabled',
    'installationId',
    'pluginId',
    ...(value.scriptName === undefined ? [] : ['scriptName']),
    'tenantId',
  ].sort();
  if (
    Object.keys(input).sort().join(',') !== expectedKeys.join(',') ||
    typeof value.installationId !== 'string' ||
    !SAFE_ID.test(value.installationId) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    typeof value.pluginId !== 'string' ||
    !SAFE_ID.test(value.pluginId) ||
    typeof value.enabled !== 'boolean' ||
    (value.backendKind !== 'in_process' && value.backendKind !== 'dynamic_worker') ||
    (BUILTIN_PLUGINS.has(value.pluginId) && value.backendKind !== 'in_process') ||
    (!BUILTIN_PLUGINS.has(value.pluginId) && value.backendKind !== 'dynamic_worker') ||
    (value.backendKind === 'in_process' && value.scriptName !== undefined) ||
    (value.backendKind === 'dynamic_worker' &&
      (typeof value.scriptName !== 'string' || !SAFE_SCRIPT.test(value.scriptName)))
  ) {
    throw new Error('plugin_notification_installation_input_invalid');
  }
}

function integer(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('plugin_notification_installation_reflection_invalid');
  }
  return parsed;
}

function assertBatch(results: D1Result<unknown>[], expected: number): void {
  if (
    results.length !== expected ||
    results.some(
      (result) =>
        result.success !== true || result.error !== undefined || (result.meta.changes ?? 0) !== 1
    )
  ) {
    throw new Error('plugin_notification_installation_batch_failed');
  }
}

export class D1NotificationInstallationStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => number = () => Math.floor(Date.now() / 1_000)
  ) {}

  async configure(input: unknown): Promise<ConfigureNotificationInstallationResult> {
    validate(input);
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 1) {
      throw new Error('plugin_notification_installation_now_invalid');
    }
    const session = primary(this.db);
    const state = input.enabled ? 'enabled' : 'disabled';
    const policyId = pluginPolicyInstallationId(input.pluginId);
    const existingPolicy = await session
      .prepare(
        `SELECT hook_policies_json, egress_allowed_hosts_json
           FROM plugin_installations
          WHERE installation_id = ? AND record_kind = 'plugin_policy'`
      )
      .bind(policyId)
      .first<PolicyRecordRow>();
    const hookPoliciesJson = upsertHookPolicyJson(
      existingPolicy?.hook_policies_json,
      {
        capability: 'notifier.send',
        timeout_ms: 30_000,
        failure_policy: 'retry_async',
        max_attempts: 12,
        async_retry_budget_seconds: 604_800,
        circuit_breaker_threshold: 5,
        circuit_breaker_cooldown_seconds: 60,
        updated_at: now,
      },
      'plugin_notification_installation_reflection_invalid'
    );
    const egressJson =
      input.pluginId === 'notifier-resend'
        ? upsertEgressRuleJson(
            existingPolicy?.egress_allowed_hosts_json,
            {
              rule_id: 'resend-api',
              match_kind: 'exact',
              host_pattern: 'api.resend.com',
              created_at: now,
            },
            'plugin_notification_installation_reflection_invalid'
          )
        : (existingPolicy?.egress_allowed_hosts_json ?? '[]');

    const statements = [
      session
        .prepare(
          `INSERT INTO plugin_installations (
             installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
             state, config_version, platform_concurrency_cap,
             platform_rate_per_minute, hook_policies_json, egress_allowed_hosts_json,
             created_at, updated_at
           ) VALUES (?, 'installation', ?, ?, ?, ?, ?, 1, 8, 120, ?, ?, ?, ?)
           ON CONFLICT(installation_id) DO UPDATE SET
             backend_kind = excluded.backend_kind,
             script_name = excluded.script_name,
             state = excluded.state,
             platform_concurrency_cap = excluded.platform_concurrency_cap,
             platform_rate_per_minute = excluded.platform_rate_per_minute,
             hook_policies_json = excluded.hook_policies_json,
             egress_allowed_hosts_json = excluded.egress_allowed_hosts_json,
             updated_at = excluded.updated_at
           WHERE plugin_installations.record_kind = 'installation'
             AND plugin_installations.tenant_id = excluded.tenant_id
             AND plugin_installations.plugin_id = excluded.plugin_id`
        )
        .bind(
          input.installationId,
          input.tenantId,
          input.pluginId,
          input.backendKind,
          input.scriptName ?? null,
          state,
          hookPoliciesJson,
          egressJson,
          now,
          now
        ),
      session
        .prepare(
          `INSERT INTO plugin_installations (
             installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
             state, config_version, hook_policies_json, egress_allowed_hosts_json,
             created_at, updated_at
           )
           SELECT ?, 'plugin_policy', '__platform__', ?, 'in_process', NULL,
                  'enabled', 1, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM plugin_installations
               WHERE installation_id = ? AND record_kind = 'installation'
                 AND tenant_id = ? AND plugin_id = ?
            )
           ON CONFLICT(installation_id) DO UPDATE SET
             hook_policies_json = excluded.hook_policies_json,
             egress_allowed_hosts_json = excluded.egress_allowed_hosts_json,
             updated_at = excluded.updated_at
           WHERE plugin_installations.record_kind = 'plugin_policy'
             AND plugin_installations.plugin_id = excluded.plugin_id`
        )
        .bind(
          policyId,
          input.pluginId,
          hookPoliciesJson,
          egressJson,
          now,
          now,
          input.installationId,
          input.tenantId,
          input.pluginId
        ),
    ];
    let batchError: unknown;
    try {
      assertBatch(await session.batch(statements), statements.length);
    } catch (error) {
      batchError = error;
    }
    const [reflected, policyRecord] = await Promise.all([
      session
        .prepare(
          `SELECT installation_id, tenant_id, plugin_id, backend_kind, script_name,
                  state, config_version
             FROM plugin_installations
            WHERE installation_id = ? AND record_kind = 'installation'
              AND tenant_id = ? AND plugin_id = ?`
        )
        .bind(input.installationId, input.tenantId, input.pluginId)
        .first<InstallationRow>(),
      session
        .prepare(
          `SELECT hook_policies_json, egress_allowed_hosts_json
             FROM plugin_installations
            WHERE installation_id = ? AND record_kind = 'plugin_policy' AND plugin_id = ?`
        )
        .bind(policyId, input.pluginId)
        .first<PolicyRecordRow>(),
    ]);
    let policyValid = false;
    try {
      const policy = policyRecord
        ? findHookPolicy(
            policyRecord.hook_policies_json,
            'notifier.send',
            'plugin_notification_installation_reflection_invalid'
          )
        : null;
      const egressRules =
        input.pluginId === 'notifier-resend' && policyRecord
          ? parseEgressRules(
              policyRecord.egress_allowed_hosts_json,
              'plugin_notification_installation_reflection_invalid'
            )
          : [];
      const resendRule = egressRules.find((rule) => rule.rule_id === 'resend-api');
      policyValid =
        Boolean(policy) &&
        integer(policy!.timeout_ms) === 30_000 &&
        policy!.failure_policy === 'retry_async' &&
        integer(policy!.max_attempts) === 12 &&
        integer(policy!.async_retry_budget_seconds) === 604_800 &&
        integer(policy!.circuit_breaker_threshold) === 5 &&
        integer(policy!.circuit_breaker_cooldown_seconds) === 60 &&
        (input.pluginId !== 'notifier-resend' ||
          (resendRule !== undefined &&
            resendRule.match_kind === 'exact' &&
            resendRule.host_pattern === 'api.resend.com'));
    } catch {
      policyValid = false;
    }
    if (
      !reflected ||
      reflected.backend_kind !== input.backendKind ||
      reflected.script_name !== (input.scriptName ?? null) ||
      reflected.state !== state ||
      !policyValid
    ) {
      if (batchError instanceof Error) throw batchError;
      if (batchError !== undefined) {
        throw new Error('plugin_notification_installation_batch_failed');
      }
      throw new Error('plugin_notification_installation_reflection_invalid');
    }
    return {
      installationId: reflected.installation_id,
      tenantId: reflected.tenant_id,
      pluginId: reflected.plugin_id,
      state,
      configVersion: integer(reflected.config_version),
    };
  }
}
