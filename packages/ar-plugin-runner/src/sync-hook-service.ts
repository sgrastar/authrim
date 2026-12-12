import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  type DecisionHookResult,
  type FlowHookInput,
  type FlowHookResult,
  type HumanVerificationHookInput,
  type PolicyDecisionHookInput,
  type SyncHookBackend,
  type SyncHookGroup,
  type SyncHookTarget,
} from './sync-hooks';
import { EXTERNAL_GATE_OPEN } from './external-gate';
import { findHookPolicy } from './schema-json';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_CAPABILITY = /^[a-z][a-z0-9_.:-]{0,127}$/u;
const SAFE_SCRIPT = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
// The probe fence must outlive the maximum backend timeout and its D1 state update.
const PROBE_LEASE_SECONDS = 60;

interface PolicyRow {
  plugin_id: string;
  backend_kind: string;
  script_name: string | null;
  release_version_digest: string | null;
  manifest_active: number | string;
  release_hook_policies_json: string | null;
  plugin_hook_policies_json: string | null;
  installation_hook_policies_json: string | null;
  breaker_state: string | null;
  retry_after: number | string | null;
  probe_until: number | string | null;
}

interface SyncPolicy {
  pluginId: string;
  target: SyncHookTarget;
  threshold: number;
  cooldownSeconds: number;
  probeToken: string | null;
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_sync_d1_session_required');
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

export class SyncHookService {
  constructor(
    private readonly db: D1Database,
    private readonly backend: SyncHookBackend,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  async runHumanVerification(input: HumanVerificationHookInput): Promise<DecisionHookResult> {
    try {
      return await this.execute('human-verification', 'human_verification.verify', input);
    } catch {
      return { decision: 'deny', reasonCode: 'plugin_unavailable' };
    }
  }

  async runPolicyDecision(input: PolicyDecisionHookInput): Promise<DecisionHookResult> {
    try {
      return await this.execute('policy-decision', 'policy.decision', input);
    } catch {
      return { decision: 'deny', reasonCode: 'plugin_unavailable' };
    }
  }

  async runFlowHook(input: FlowHookInput): Promise<FlowHookResult> {
    try {
      return await this.execute('flow-hook', `flow.${input.hookName}`, input);
    } catch {
      return { decision: 'deny', reasonCode: 'plugin_unavailable' };
    }
  }

  private async execute<T extends DecisionHookResult | FlowHookResult>(
    group: SyncHookGroup,
    capability: string,
    input: HumanVerificationHookInput | PolicyDecisionHookInput | FlowHookInput
  ): Promise<T> {
    if (
      !SAFE_ID.test(input.tenantId) ||
      !SAFE_ID.test(input.pluginInstallationId) ||
      !SAFE_CAPABILITY.test(capability)
    ) {
      throw new Error('plugin_sync_input_invalid');
    }
    const now = this.now();
    const policy = await this.acquirePolicy(input, capability, now);
    let result: T;
    try {
      result = await this.backend.invoke<T>({ group, target: policy.target, payload: input });
    } catch {
      await this.recordFailure(input, capability, policy, now);
      throw new Error('plugin_sync_execution_failed');
    }
    try {
      await this.recordSuccess(input, capability, policy, now);
    } catch {
      throw new Error('plugin_sync_bookkeeping_failed');
    }
    return result;
  }

  private async acquirePolicy(
    input: { tenantId: string; pluginInstallationId: string },
    capability: string,
    now: number
  ): Promise<SyncPolicy> {
    const session = primary(this.db);
    const row = await session
      .prepare(
        `SELECT installation.plugin_id, installation.backend_kind, installation.script_name,
                release.version_digest AS release_version_digest,
                CASE WHEN EXISTS (
                  SELECT 1 FROM plugin_releases manifest
                   WHERE manifest.plugin_id = installation.plugin_id
                     AND manifest.manifest_state = 'active'
                ) THEN 1 ELSE 0 END AS manifest_active,
                release.hook_policies_json AS release_hook_policies_json,
                plugin_policy.hook_policies_json AS plugin_hook_policies_json,
                installation.hook_policies_json AS installation_hook_policies_json,
                breaker.breaker_state AS breaker_state,
                breaker.retry_after,
                breaker.probe_until
           FROM plugin_installations installation
           LEFT JOIN plugin_releases release
             ON release.plugin_id = installation.plugin_id
            AND release.version_digest = installation.pinned_version_digest
            AND release.state = 'published'
           LEFT JOIN plugin_installations plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
           LEFT JOIN plugin_runtime_limits breaker
             ON breaker.limit_kind = 'circuit_breaker'
            AND breaker.scope_id = installation.plugin_id
            AND breaker.tenant_id = installation.tenant_id
            AND breaker.capability = ?
            AND breaker.destination_host = ''
            AND breaker.limit_id = ''
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state = 'enabled'
            AND ${EXTERNAL_GATE_OPEN}`
      )
      .bind(capability, input.pluginInstallationId, input.tenantId)
      .first<PolicyRow>();
    const matchedPolicy = row
      ? row.backend_kind === 'dynamic_worker'
        ? row.release_version_digest !== null && Number(row.manifest_active) === 1
          ? findHookPolicy(
              row.release_hook_policies_json,
              capability,
              'plugin_sync_policy_unavailable'
            )
          : null
        : row.backend_kind === 'in_process'
          ? (findHookPolicy(
              row.plugin_hook_policies_json,
              capability,
              'plugin_sync_policy_unavailable'
            ) ??
            findHookPolicy(
              row.installation_hook_policies_json,
              capability,
              'plugin_sync_policy_unavailable'
            ))
          : null
      : null;
    if (
      !row ||
      !matchedPolicy ||
      !SAFE_ID.test(row.plugin_id) ||
      (row.backend_kind !== 'dynamic_worker' && row.backend_kind !== 'in_process') ||
      matchedPolicy.failure_policy !== 'fail_closed'
    ) {
      throw new Error('plugin_sync_policy_unavailable');
    }
    const timeoutMs = boundedInteger(
      matchedPolicy.timeout_ms,
      1,
      30_000,
      'plugin_sync_timeout_invalid'
    );
    let target: SyncHookTarget;
    if (row.backend_kind === 'dynamic_worker') {
      if (typeof row.script_name !== 'string' || !SAFE_SCRIPT.test(row.script_name)) {
        throw new Error('plugin_sync_policy_unavailable');
      }
      target = { backendKind: 'dynamic_worker', scriptName: row.script_name, timeoutMs };
    } else {
      if (row.script_name !== null) throw new Error('plugin_sync_policy_unavailable');
      target = { backendKind: 'in_process', pluginId: row.plugin_id, timeoutMs };
    }
    const policy: SyncPolicy = {
      pluginId: row.plugin_id,
      target,
      threshold: boundedInteger(
        matchedPolicy.circuit_breaker_threshold,
        1,
        1_000,
        'plugin_sync_breaker_threshold_invalid'
      ),
      cooldownSeconds: boundedInteger(
        matchedPolicy.circuit_breaker_cooldown_seconds,
        1,
        86_400,
        'plugin_sync_breaker_cooldown_invalid'
      ),
      probeToken: null,
    };
    if (row.breaker_state === null || row.breaker_state === 'closed') return policy;
    if (row.breaker_state !== 'open' && row.breaker_state !== 'half_open') {
      throw new Error('plugin_sync_breaker_state_invalid');
    }
    const retryAfter =
      row.retry_after === null
        ? 0
        : boundedInteger(row.retry_after, 0, Number.MAX_SAFE_INTEGER, 'plugin_sync_retry_invalid');
    const probeUntil =
      row.probe_until === null
        ? 0
        : boundedInteger(row.probe_until, 0, Number.MAX_SAFE_INTEGER, 'plugin_sync_probe_invalid');
    if (
      (row.breaker_state === 'open' && retryAfter > now) ||
      (row.breaker_state === 'half_open' && probeUntil > now)
    ) {
      throw new Error('plugin_sync_circuit_open');
    }
    const probeToken = `probe-${crypto.randomUUID()}`;
    const update = await session
      .prepare(
        `UPDATE plugin_runtime_limits
            SET breaker_state = 'half_open', probe_token = ?, probe_until = ?, updated_at = ?
          WHERE limit_kind = 'circuit_breaker'
            AND scope_id = ? AND tenant_id = ? AND capability = ?
            AND destination_host = '' AND limit_id = ''
            AND ((breaker_state = 'open' AND retry_after <= ?)
              OR (breaker_state = 'half_open' AND probe_until <= ?))`
      )
      .bind(
        probeToken,
        now + PROBE_LEASE_SECONDS,
        now,
        policy.pluginId,
        input.tenantId,
        capability,
        now,
        now
      )
      .run();
    if ((update.meta.changes ?? 0) !== 1) throw new Error('plugin_sync_circuit_open');
    return { ...policy, probeToken };
  }

  private async recordSuccess(
    input: { tenantId: string },
    capability: string,
    policy: SyncPolicy,
    now: number
  ): Promise<void> {
    const result = await primary(this.db)
      .prepare(
        `INSERT INTO plugin_runtime_limits (
           limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
           breaker_state, failure_count, opened_at, retry_after, probe_token, probe_until,
           created_at, updated_at
         ) VALUES ('circuit_breaker', ?, ?, ?, '', '', 'closed', 0, NULL, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(limit_kind, scope_id, tenant_id, capability, destination_host, limit_id)
         DO UPDATE SET
           breaker_state = 'closed', failure_count = 0, opened_at = NULL, retry_after = NULL,
           updated_at = excluded.updated_at, probe_token = NULL, probe_until = NULL
         WHERE plugin_runtime_limits.breaker_state = 'closed'
            OR plugin_runtime_limits.probe_token = ?`
      )
      .bind(policy.pluginId, input.tenantId, capability, now, now, policy.probeToken)
      .run();
    if ((result.meta.changes ?? 0) !== 1) throw new Error('plugin_sync_breaker_success_stale');
  }

  private async recordFailure(
    input: { tenantId: string },
    capability: string,
    policy: SyncPolicy,
    now: number
  ): Promise<void> {
    const result = await primary(this.db)
      .prepare(
        `INSERT INTO plugin_runtime_limits (
           limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
           breaker_state, failure_count, opened_at, retry_after, probe_token, probe_until,
           created_at, updated_at
         ) VALUES (
           'circuit_breaker', ?, ?, ?, '', '',
           CASE WHEN 1 >= ? THEN 'open' ELSE 'closed' END, 1,
           CASE WHEN 1 >= ? THEN ? ELSE NULL END,
           CASE WHEN 1 >= ? THEN ? ELSE NULL END, NULL, NULL, ?, ?
         )
         ON CONFLICT(limit_kind, scope_id, tenant_id, capability, destination_host, limit_id)
         DO UPDATE SET
           failure_count = plugin_runtime_limits.failure_count + 1,
           breaker_state = CASE
             WHEN plugin_runtime_limits.breaker_state = 'half_open'
               OR plugin_runtime_limits.failure_count + 1 >= ? THEN 'open'
             ELSE 'closed'
           END,
           opened_at = CASE
             WHEN plugin_runtime_limits.breaker_state = 'half_open'
               OR plugin_runtime_limits.failure_count + 1 >= ? THEN ?
             ELSE plugin_runtime_limits.opened_at
           END,
           retry_after = CASE
             WHEN plugin_runtime_limits.breaker_state = 'half_open'
               OR plugin_runtime_limits.failure_count + 1 >= ? THEN ?
             ELSE plugin_runtime_limits.retry_after
           END,
           updated_at = ?, probe_token = NULL, probe_until = NULL
         WHERE plugin_runtime_limits.breaker_state = 'closed'
            OR plugin_runtime_limits.probe_token = ?`
      )
      .bind(
        policy.pluginId,
        input.tenantId,
        capability,
        policy.threshold,
        policy.threshold,
        now,
        policy.threshold,
        now + policy.cooldownSeconds,
        now,
        now,
        policy.threshold,
        policy.threshold,
        now,
        policy.threshold,
        now + policy.cooldownSeconds,
        now,
        policy.probeToken
      )
      .run();
    if ((result.meta.changes ?? 0) !== 1) throw new Error('plugin_sync_breaker_failure_stale');
  }
}
