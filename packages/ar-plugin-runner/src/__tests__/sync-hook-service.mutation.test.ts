import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncHookService } from '../sync-hook-service';
import type {
  FlowHookInput,
  HumanVerificationHookInput,
  PolicyDecisionHookInput,
} from '../sync-hooks';
import { rows, seedArtifact, seedInstallation, seedPlugin } from './helpers/dynamic-plugin-seed';
import { createD1, openRunnerDatabase, type D1Options } from './helpers/sqlite-d1';

const NOW = 1_000;
const DENY = { decision: 'deny', reasonCode: 'plugin_unavailable' };
const HV: HumanVerificationHookInput = {
  tenantId: 'tenant-a',
  pluginInstallationId: 'builtin-installation',
  requestId: 'request-a',
  action: 'login',
  responseToken: 'token',
};
const POLICY: PolicyDecisionHookInput = {
  tenantId: 'tenant-a',
  pluginInstallationId: 'builtin-installation',
  requestId: 'request-a',
  subjectId: 'subject-a',
  action: 'read',
  resourceType: 'doc',
  resourceId: 'doc-a',
  attributes: {},
};
const FLOW: FlowHookInput = {
  tenantId: 'tenant-a',
  pluginInstallationId: 'builtin-installation',
  requestId: 'request-a',
  flowId: 'flow-a',
  hookName: 'before-login',
  stateVersion: 1,
};

let database: DatabaseSync;
function service(
  backend: { invoke: ReturnType<typeof vi.fn> },
  options: D1Options = {},
  now = NOW
) {
  const d1 = createD1(database, options);
  return { service: new SyncHookService(d1.db, backend as never, () => now), calls: d1.calls };
}
const backendReturning = (value: unknown = { decision: 'allow', reasonCode: 'ok' }) => ({
  invoke: vi.fn(async () => value),
});
const backendFailing = () => ({
  invoke: vi.fn(() => Promise.reject(new Error('plugin_sync_transient_failure'))),
});
const breaker = () =>
  database
    .prepare("SELECT * FROM plugin_runtime_limits WHERE limit_kind = 'circuit_breaker'")
    .get() as Record<string, unknown> | undefined;

function setBuiltinPolicies(
  updater: (entries: Array<Record<string, unknown>>) => Array<Record<string, unknown>>
) {
  const existing = database
    .prepare(
      `SELECT hook_policies_json FROM plugin_installations WHERE installation_id = 'plugin-policy:builtin-plugin'`
    )
    .get() as { hook_policies_json: string } | undefined;
  const current = existing
    ? (JSON.parse(existing.hook_policies_json) as Array<Record<string, unknown>>)
    : [];
  const next = JSON.stringify(updater(current));
  database
    .prepare(
      `INSERT INTO plugin_installations (
         installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
         state, config_version, hook_policies_json, created_at, updated_at
       ) VALUES (
         'plugin-policy:builtin-plugin', 'plugin_policy', '__platform__', 'builtin-plugin',
         'in_process', NULL, 'enabled', 1, ?, 1, 1
       )
       ON CONFLICT(installation_id) DO UPDATE SET hook_policies_json = excluded.hook_policies_json`
    )
    .run(next);
}

function policy(
  capability: string,
  over: { threshold?: number; cooldown?: number; timeout?: number; failure?: string } = {}
) {
  setBuiltinPolicies((entries) => [
    ...entries.filter((entry) => entry.capability !== capability),
    {
      capability,
      timeout_ms: over.timeout ?? 750,
      failure_policy: over.failure ?? 'fail_closed',
      max_attempts: 1,
      async_retry_budget_seconds: 60,
      circuit_breaker_threshold: over.threshold ?? 3,
      circuit_breaker_cooldown_seconds: over.cooldown ?? 30,
      updated_at: 1,
    },
  ]);
}

beforeEach(async () => {
  database = openRunnerDatabase();
  await seedInstallation(database, {
    installationId: 'builtin-installation',
    pluginId: 'builtin-plugin',
    backendKind: 'in_process',
    state: 'enabled',
  });
  for (const capability of ['human_verification.verify', 'policy.decision', 'flow.before-login']) {
    policy(capability);
  }
});

describe('execution', () => {
  it.each([
    ['runHumanVerification', 'human-verification', HV],
    ['runPolicyDecision', 'policy-decision', POLICY],
    ['runFlowHook', 'flow-hook', FLOW],
  ] as const)(
    '%s asks the backend for its group with the resolved target',
    async (method, group, input) => {
      const backend = backendReturning();
      const { service: s } = service(backend);
      await expect((s[method] as (i: unknown) => Promise<unknown>).call(s, input)).resolves.toEqual(
        {
          decision: 'allow',
          reasonCode: 'ok',
        }
      );
      expect(backend.invoke).toHaveBeenCalledWith({
        group,
        target: { backendKind: 'in_process', pluginId: 'builtin-plugin', timeoutMs: 750 },
        payload: input,
      });
    }
  );
  it('resolves the policy of the hook named by a flow', async () => {
    policy('flow.after-login');
    const backend = backendReturning();
    await service(backend).service.runFlowHook({ ...FLOW, hookName: 'after-login' });
    expect(backend.invoke).toHaveBeenCalledOnce();
    await expect(
      service(backendReturning()).service.runFlowHook({ ...FLOW, hookName: 'unknown-hook' })
    ).resolves.toEqual(DENY);
  });
  it.each([
    ['unsafe tenant', { ...HV, tenantId: '-a' }],
    ['unsafe installation', { ...HV, pluginInstallationId: '' }],
  ])('denies an input with an %s without reading storage', async (_label, input) => {
    const backend = backendReturning();
    const { service: s, calls } = service(backend);
    await expect(s.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(calls).toEqual([]);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
  it('denies a hook name that cannot form a capability', async () => {
    const { service: s, calls } = service(backendReturning());
    await expect(s.runFlowHook({ ...FLOW, hookName: 'Bad Name' })).resolves.toEqual(DENY);
    expect(calls).toEqual([]);
  });
  it('binds the capability, installation and tenant', async () => {
    const { service: s, calls } = service(backendReturning());
    await s.runHumanVerification(HV);
    expect(calls.find((c) => c.kind === 'first')?.values).toEqual([
      'human_verification.verify',
      'builtin-installation',
      'tenant-a',
    ]);
  });
  it('needs the D1 sessions API', async () => {
    const backend = backendReturning();
    await expect(
      service(backend, { withoutSession: true }).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
});

describe('policy availability', () => {
  const denied = async (mutate: () => void) => {
    mutate();
    const backend = backendReturning();
    await expect(service(backend).service.runHumanVerification(HV)).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  };
  it('denies a disabled installation', () =>
    denied(() =>
      database.exec(
        "UPDATE plugin_installations SET state = 'disabled' WHERE installation_id = 'builtin-installation'"
      )
    ));
  it('denies an installation of another tenant', () =>
    denied(() =>
      database.exec(
        "UPDATE plugin_installations SET tenant_id = 'tenant-b' WHERE installation_id = 'builtin-installation'"
      )
    ));
  it('denies a capability without a policy', () => denied(() => setBuiltinPolicies(() => [])));
  it.each(['fail_open', 'retry_async'])('denies a policy that is not fail-closed (%s)', (failure) =>
    denied(() =>
      setBuiltinPolicies((entries) =>
        entries.map((entry) => ({ ...entry, failure_policy: failure }))
      )
    )
  );
  it('denies a built-in installation that carries a script name', async () => {
    const backend = backendReturning();
    await expect(
      service(backend, {
        rewrite: (call, value) =>
          call.kind === 'first' && value ? { ...value, script_name: 'x' } : value,
      }).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
});

describe('dynamic installations', () => {
  async function dynamic(
    options: { gate?: boolean; script?: string; policyCapability?: string } = {}
  ) {
    seedPlugin(database, { pluginId: 'dyn-plugin' });
    database
      .prepare(
        `UPDATE plugin_releases SET hook_policies_json = ? WHERE plugin_id = 'dyn-plugin' AND version_digest = ?`
      )
      .run(
        JSON.stringify([
          {
            capability: options.policyCapability ?? 'human_verification.verify',
            timeout_ms: 900,
            failure_policy: 'fail_closed',
            max_attempts: 1,
            async_retry_budget_seconds: 60,
            circuit_breaker_threshold: 2,
            circuit_breaker_cooldown_seconds: 20,
            updated_at: 1,
          },
        ]),
        '1'.repeat(64)
      );
    const id = await seedInstallation(database, {
      tenantId: 'tenant-a',
      pluginId: 'dyn-plugin',
      installationId: 'dyn-installation',
      state: 'enabled',
      scriptName: options.script,
    });
    seedArtifact(database, id, '1'.repeat(64), 'active', 'dyn-plugin');
    if (options.gate !== false) {
      database.exec(
        `INSERT INTO plugin_installations (
           installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
           state, config_version, external_gate_json, created_at, updated_at
         ) VALUES (
           'tenant-gate:tenant-a', 'tenant_gate', 'tenant-a', '__tenant_gate__', 'in_process', NULL,
           'enabled', 1, '{"allowed":1,"generation":1}', 1, 1
         )`
      );
    }
  }
  const input = { ...HV, pluginInstallationId: 'dyn-installation' };
  it('runs an enabled pinned installation with the dynamic policy and script', async () => {
    await dynamic();
    const backend = backendReturning();
    await expect(service(backend).service.runHumanVerification(input)).resolves.toMatchObject({
      decision: 'allow',
    });
    expect(backend.invoke).toHaveBeenCalledWith({
      group: 'human-verification',
      target: { backendKind: 'dynamic_worker', scriptName: 'dyn-plugin', timeoutMs: 900 },
      payload: input,
    });
  });
  it('denies while the tenant gate is closed or absent', async () => {
    await dynamic({ gate: false });
    const backend = backendReturning();
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    database.exec(
      `INSERT INTO plugin_installations (
         installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name,
         state, config_version, external_gate_json, created_at, updated_at
       ) VALUES (
         'tenant-gate:tenant-a', 'tenant_gate', 'tenant-a', '__tenant_gate__', 'in_process', NULL,
         'disabled', 1, '{"allowed":0,"generation":1}', 1, 1
       )`
    );
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
  it('denies a capability that the pinned release has no policy for', async () => {
    await dynamic({ policyCapability: 'policy.decision' });
    const backend = backendReturning();
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
  it('denies an installation without an active pin, a revoked release or a withdrawn manifest', async () => {
    await dynamic();
    const backend = backendReturning();
    database.exec("UPDATE plugin_releases SET manifest_state = 'revoked'");
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    database.exec("UPDATE plugin_releases SET manifest_state = 'active'");
    database.exec("UPDATE plugin_releases SET state = 'revoked'");
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    database.exec("UPDATE plugin_releases SET state = 'published'");
    database.exec(
      "UPDATE plugin_installations SET pinned_version_digest = NULL, pinned_activated_at = NULL WHERE installation_id = 'dyn-installation'"
    );
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
  it('denies a dynamic installation whose script name is not usable', async () => {
    await dynamic();
    database.exec(
      "UPDATE plugin_installations SET script_name = 'Bad Script' WHERE installation_id = 'dyn-installation'"
    );
    const backend = backendReturning();
    await expect(service(backend).service.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
});

describe('circuit breaker', () => {
  const run = (backend: { invoke: ReturnType<typeof vi.fn> }, now = NOW, options: D1Options = {}) =>
    service(backend, options, now).service.runHumanVerification(HV);
  it('records a success as a closed breaker', async () => {
    await run(backendReturning());
    expect(breaker()).toMatchObject({
      limit_kind: 'circuit_breaker',
      scope_id: 'builtin-plugin',
      tenant_id: 'tenant-a',
      capability: 'human_verification.verify',
      breaker_state: 'closed',
      failure_count: 0,
      opened_at: null,
      retry_after: null,
      updated_at: NOW,
      probe_token: null,
      probe_until: null,
    });
  });
  it('turns a backend failure into a denial and counts it', async () => {
    await expect(run(backendFailing())).resolves.toEqual(DENY);
    expect(breaker()).toMatchObject({
      breaker_state: 'closed',
      failure_count: 1,
      opened_at: null,
      retry_after: null,
    });
  });
  it('opens the breaker at the threshold and blocks calls until the cooldown ends', async () => {
    const backend = backendFailing();
    for (let attempt = 0; attempt < 3; attempt++) await run(backend, NOW + attempt);
    expect(breaker()).toMatchObject({
      breaker_state: 'open',
      failure_count: 3,
      opened_at: NOW + 2,
      retry_after: NOW + 2 + 30,
    });
    const blocked = backendReturning();
    await expect(run(blocked, NOW + 31)).resolves.toEqual(DENY);
    expect(blocked.invoke).not.toHaveBeenCalled();
    await expect(run(blocked, NOW + 31 + 0)).resolves.toEqual(DENY);
  });
  it('opens at once when the threshold is one', async () => {
    setBuiltinPolicies((entries) =>
      entries.map((entry) => ({ ...entry, circuit_breaker_threshold: 1 }))
    );
    await run(backendFailing());
    expect(breaker()).toMatchObject({
      breaker_state: 'open',
      failure_count: 1,
      opened_at: NOW,
      retry_after: NOW + 30,
    });
  });
  it('lets exactly one probe through once the cooldown has elapsed and closes on success', async () => {
    setBuiltinPolicies((entries) =>
      entries.map((entry) => ({ ...entry, circuit_breaker_threshold: 1 }))
    );
    await run(backendFailing());
    const probe = backendReturning();
    await expect(run(probe, NOW + 29)).resolves.toEqual(DENY);
    expect(probe.invoke).not.toHaveBeenCalled();
    await expect(run(probe, NOW + 30)).resolves.toMatchObject({ decision: 'allow' });
    expect(probe.invoke).toHaveBeenCalledOnce();
    expect(breaker()).toMatchObject({
      breaker_state: 'closed',
      failure_count: 0,
      retry_after: null,
      probe_token: null,
    });
  });
  it('fences a second caller while a probe is in flight and frees the fence when it expires', async () => {
    setBuiltinPolicies((entries) =>
      entries.map((entry) => ({ ...entry, circuit_breaker_threshold: 1 }))
    );
    await run(backendFailing());
    let resolveProbe: (value: unknown) => void = () => undefined;
    const slow = {
      invoke: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveProbe = resolve;
          })
      ),
    };
    const first = run(slow, NOW + 30);
    await vi.waitFor(() => expect(slow.invoke).toHaveBeenCalled());
    expect(breaker()).toMatchObject({ breaker_state: 'half_open', probe_until: NOW + 30 + 60 });
    const second = backendReturning();
    await expect(run(second, NOW + 31)).resolves.toEqual(DENY);
    await expect(run(second, NOW + 30 + 59)).resolves.toEqual(DENY);
    expect(second.invoke).not.toHaveBeenCalled();
    await expect(run(second, NOW + 30 + 60)).resolves.toMatchObject({ decision: 'allow' });
    resolveProbe({ decision: 'allow', reasonCode: 'ok' });
    await first;
  });
  it('re-opens the breaker when the probe fails even though the threshold was not reached', async () => {
    setBuiltinPolicies((entries) =>
      entries.map((entry) => ({ ...entry, circuit_breaker_threshold: 5 }))
    );
    database.exec(
      `INSERT INTO plugin_runtime_limits (
         limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
         breaker_state, failure_count, opened_at, retry_after, created_at, updated_at
       ) VALUES (
         'circuit_breaker', 'builtin-plugin', 'tenant-a', 'human_verification.verify', '', '',
         'open', 2, 1, 100, 1, 1
       )`
    );
    await run(backendFailing(), 200);
    expect(breaker()).toMatchObject({
      breaker_state: 'open',
      failure_count: 3,
      opened_at: 200,
      retry_after: 230,
      probe_token: null,
    });
  });
  it('keeps breakers apart per tenant and capability', async () => {
    await run(backendFailing());
    await service(backendFailing()).service.runPolicyDecision(POLICY);
    expect(
      rows<{ capability: string; failure_count: number }>(
        database,
        "SELECT capability, failure_count FROM plugin_runtime_limits WHERE limit_kind = 'circuit_breaker' ORDER BY capability"
      )
    ).toEqual([
      { capability: 'human_verification.verify', failure_count: 1 },
      { capability: 'policy.decision', failure_count: 1 },
    ]);
  });
  it('denies when the success cannot be recorded, discarding the backend answer', async () => {
    const backend = backendReturning();
    await expect(
      run(backend, NOW, {
        intercept: (call) =>
          call.kind === 'run' && call.sql.includes("'closed', 0")
            ? { value: { success: true, results: [], meta: { changes: 0 } } }
            : undefined,
      })
    ).resolves.toEqual(DENY);
    expect(backend.invoke).toHaveBeenCalledOnce();
  });
  it('treats a missing change count as not recorded', async () => {
    await expect(
      run(backendReturning(), NOW, {
        intercept: (call) =>
          call.kind === 'run' ? { value: { success: true, results: [], meta: {} } } : undefined,
      })
    ).resolves.toEqual(DENY);
  });
  it('still denies when the failure cannot be recorded', async () => {
    await expect(
      run(backendFailing(), NOW, {
        intercept: (call) =>
          call.kind === 'run'
            ? { value: { success: true, results: [], meta: { changes: 0 } } }
            : undefined,
      })
    ).resolves.toEqual(DENY);
  });
  it('binds the breaker update of a probe to the clock and a 60 second fence', async () => {
    setBuiltinPolicies((entries) =>
      entries.map((entry) => ({ ...entry, circuit_breaker_threshold: 1 }))
    );
    await run(backendFailing());
    const { service: s, calls } = service(backendReturning(), {}, NOW + 30);
    await s.runHumanVerification(HV);
    const update = calls.find(
      (c) => c.kind === 'run' && c.sql.includes("breaker_state = 'half_open'")
    );
    expect(update?.values).toEqual([
      expect.stringMatching(/^probe-[0-9a-f-]{36}$/u),
      NOW + 30 + 60,
      NOW + 30,
      'builtin-plugin',
      'tenant-a',
      'human_verification.verify',
      NOW + 30,
      NOW + 30,
    ]);
  });
});

describe('stored policy edges', () => {
  const POLICY_JSON_KEYS = new Set([
    'timeout_ms',
    'failure_policy',
    'circuit_breaker_threshold',
    'circuit_breaker_cooldown_seconds',
  ]);
  const rewriteRow = (patch: Record<string, unknown>) => ({
    rewrite: (call: { kind: string; sql: string }, value: unknown) => {
      if (
        call.kind !== 'first' ||
        !call.sql.includes('breaker.breaker_state AS breaker_state') ||
        !value
      ) {
        return value;
      }
      const row = { ...(value as Record<string, unknown>) };
      const policyPatch: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(patch)) {
        if (POLICY_JSON_KEYS.has(key)) {
          policyPatch[key] = val;
        } else {
          row[key] = val;
        }
      }
      if (
        Object.keys(policyPatch).length > 0 &&
        typeof row.plugin_hook_policies_json === 'string'
      ) {
        const parsed = JSON.parse(row.plugin_hook_policies_json) as Array<Record<string, unknown>>;
        row.plugin_hook_policies_json = JSON.stringify(
          parsed.map((entry) => ({ ...entry, ...policyPatch }))
        );
      }
      return row;
    },
  });
  const denied = async (patch: Record<string, unknown>) => {
    const backend = backendReturning();
    await expect(
      service(backend, rewriteRow(patch)).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  };
  const allowed = async (patch: Record<string, unknown>) => {
    const backend = backendReturning();
    await expect(
      service(backend, rewriteRow(patch)).service.runHumanVerification(HV)
    ).resolves.toMatchObject({ decision: 'allow' });
    expect(backend.invoke).toHaveBeenCalledOnce();
  };
  it.each([
    [
      'an installation id with trailing text',
      { ...HV, pluginInstallationId: 'builtin installation' },
    ],
    ['a tenant id with trailing text', { ...HV, tenantId: 'tenant a' }],
  ])('denies %s without reading storage', async (_label, input) => {
    const { service: s, calls } = service(backendReturning());
    await expect(s.runHumanVerification(input)).resolves.toEqual(DENY);
    expect(calls).toEqual([]);
  });
  it.each([0, 30_001, 'x', 1.5])('denies a stored timeout of %j', (timeout) =>
    denied({ timeout_ms: timeout })
  );
  it.each([1, 30_000])('runs with a stored timeout of %i ms', (timeout) =>
    allowed({ timeout_ms: timeout })
  );
  it.each([0, 1_001, 'x'])('denies a stored breaker threshold of %j', (value) =>
    denied({ circuit_breaker_threshold: value })
  );
  it.each([0, 86_401, 'x'])('denies a stored breaker cooldown of %j', (value) =>
    denied({ circuit_breaker_cooldown_seconds: value })
  );
  it.each([1, 1_000])('runs with a stored breaker threshold of %i', (value) =>
    allowed({ circuit_breaker_threshold: value })
  );
  it.each([1, 86_400])('runs with a stored breaker cooldown of %i seconds', (value) =>
    allowed({ circuit_breaker_cooldown_seconds: value })
  );
  it('denies an unknown backend kind and an unknown breaker state', async () => {
    await denied({ backend_kind: 'wasm' });
    await denied({ breaker_state: 'weird' });
  });
  it.each([
    ['retry_after', 'x'],
    ['retry_after', -1],
    ['probe_until', 'x'],
    ['probe_until', -1],
  ])('denies an open or half-open breaker with an unreadable %s of %j', async (column, value) => {
    await denied({
      breaker_state: column === 'retry_after' ? 'open' : 'half_open',
      retry_after: 0,
      probe_until: 0,
      [column]: value,
    });
  });
  it('never runs a hook behind an open breaker that has no retry time to fence a probe with', async () => {
    await denied({ breaker_state: 'open', retry_after: null, probe_until: null });
  });
  it('lets an open breaker probe when only a stale probe fence lies in the future', async () => {
    database.exec(
      `INSERT INTO plugin_runtime_limits (
         limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
         breaker_state, failure_count, opened_at, retry_after, probe_until, created_at, updated_at
       ) VALUES (
         'circuit_breaker', 'builtin-plugin', 'tenant-a', 'human_verification.verify', '', '',
         'open', 3, 1, 900, 5000, 1, 1
       )`
    );
    const backend = backendReturning();
    await expect(
      service(backend, {}, 1_000).service.runHumanVerification(HV)
    ).resolves.toMatchObject({ decision: 'allow' });
  });
  it('lets a half-open breaker probe when only a stale retry time lies in the future', async () => {
    database.exec(
      `INSERT INTO plugin_runtime_limits (
         limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
         breaker_state, failure_count, opened_at, retry_after, probe_token, probe_until, created_at, updated_at
       ) VALUES (
         'circuit_breaker', 'builtin-plugin', 'tenant-a', 'human_verification.verify', '', '',
         'half_open', 3, 1, 5000, 'old', 900, 1, 1
       )`
    );
    const backend = backendReturning();
    await expect(
      service(backend, {}, 1_000).service.runHumanVerification(HV)
    ).resolves.toMatchObject({ decision: 'allow' });
  });
  it('blocks an open breaker until its retry time and a half-open one until its probe fence ends', async () => {
    database.exec(
      `INSERT INTO plugin_runtime_limits (
         limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
         breaker_state, failure_count, opened_at, retry_after, created_at, updated_at
       ) VALUES (
         'circuit_breaker', 'builtin-plugin', 'tenant-a', 'human_verification.verify', '', '',
         'open', 3, 1, 1001, 1, 1
       )`
    );
    await expect(
      service(backendReturning(), {}, 1_000).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
    database.exec(
      "UPDATE plugin_runtime_limits SET breaker_state = 'half_open', retry_after = 1, probe_until = 1001, probe_token = 'x' WHERE limit_kind = 'circuit_breaker'"
    );
    await expect(
      service(backendReturning(), {}, 1_000).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
  });
  it('denies a probe that lost the race for the half-open fence', async () => {
    database.exec(
      `INSERT INTO plugin_runtime_limits (
         limit_kind, scope_id, tenant_id, capability, destination_host, limit_id,
         breaker_state, failure_count, opened_at, retry_after, created_at, updated_at
       ) VALUES (
         'circuit_breaker', 'builtin-plugin', 'tenant-a', 'human_verification.verify', '', '',
         'open', 3, 1, 900, 1, 1
       )`
    );
    const backend = backendReturning();
    await expect(
      service(
        backend,
        {
          intercept: (call) =>
            call.kind === 'run' && call.sql.includes("breaker_state = 'half_open'")
              ? { value: { success: true, results: [], meta: { changes: 0 } } }
              : undefined,
        },
        1_000
      ).service.runHumanVerification(HV)
    ).resolves.toEqual(DENY);
    expect(backend.invoke).not.toHaveBeenCalled();
  });
  it('reads from the primary and defaults the clock to seconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_222_900);
    try {
      const d1 = createD1(database);
      await new SyncHookService(d1.db, backendReturning() as never).runHumanVerification(HV);
      expect(d1.calls.find((c) => c.kind === 'session')?.sql).toBe('first-primary');
      expect(breaker()).toMatchObject({ updated_at: 1_700_000_222 });
    } finally {
      vi.useRealTimers();
    }
  });
});
