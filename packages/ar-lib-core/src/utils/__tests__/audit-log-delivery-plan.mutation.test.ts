/**
 * Audit delivery-plan resolution — exact-output pinning tests (mutation-testing driven).
 *
 * The unified audit service is created with resolvers built by getUnifiedAuditService; the
 * service is mocked so those resolvers can be driven directly: routing rules from KV, and
 * published logging-policy snapshots.
 */

/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any -- captured service dependencies are untyped */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ deps: null as any }));
const profileResolver = vi.hoisted(() => ({ resolveTenantAuditProfileFromEnv: vi.fn() }));

vi.mock('../../services/audit', async (original) => {
  const actual = await original<typeof import('../../services/audit')>();
  return {
    ...actual,
    createAuditService: (deps: unknown) => {
      captured.deps = deps;
      return {};
    },
  };
});
vi.mock('../../services/runtime-profile-resolver', () => ({
  resolveTenantAuditProfileFromEnv: profileResolver.resolveTenantAuditProfileFromEnv,
}));

import {
  createRuntimeLoggingPolicySnapshot,
  publishRuntimeLoggingPolicySnapshot,
} from '@authrim/ar-lib-logging/policies';
import { getUnifiedAuditService, resolveTenantAuditRetentionFromEnv } from '../audit-log';
import type { Env } from '../../types/env';

const NOW = 1_800_000_000_000;

const profile = (extra: Record<string, unknown> = {}) => ({
  id: 'profile-1',
  kind: 'audit',
  primary: { type: 'd1', bindingRef: 'DB', dataset: 'event_log' },
  archive: { type: 'r2', bucketRef: 'AUDIT_ARCHIVE', prefix: 'logs/v1' },
  sinks: [{ type: 'logpush', destinationRef: 'x' }],
  archiveFailureMode: 'fail_closed',
  sinkFailureMode: 'best_effort',
  ...extra,
});

const rule = (extra: Record<string, unknown> = {}) => ({
  name: 'r1',
  priority: 1,
  enabled: true,
  conditions: { tenantId: 't1' },
  ...extra,
});

const kvOf = (values: Record<string, string | null>) => ({
  get: vi.fn(async (key: string) => values[key] ?? null),
});

const planFor = async (
  env: Env,
  input: Record<string, unknown> = {},
  auditProfile: unknown = profile()
) => {
  getUnifiedAuditService(env);
  return captured.deps.resolveDeliveryPlan({
    tenantId: 't1',
    logType: 'event',
    auditProfile,
    ...input,
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  vi.resetAllMocks();
  captured.deps = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getUnifiedAuditService', () => {
  it('wires the environment and delegates profile resolution', async () => {
    const env = { AUTHRIM_CONFIG: kvOf({}) } as unknown as Env;
    profileResolver.resolveTenantAuditProfileFromEnv.mockResolvedValue({ id: 'resolved' });
    getUnifiedAuditService(env);
    expect(captured.deps.env).toBe(env);
    expect(captured.deps.configKv).toBe(env.AUTHRIM_CONFIG);
    expect(await captured.deps.resolveAuditProfile('tenant-x')).toEqual({ id: 'resolved' });
    expect(profileResolver.resolveTenantAuditProfileFromEnv).toHaveBeenCalledWith(env, 'tenant-x');
    expect(typeof captured.deps.logger.info).toBe('function');
  });
});

describe('delivery plan from routing rules', () => {
  it('has no plan without a config KV', async () => {
    expect(await planFor({} as Env)).toBeNull();
  });

  it('describes the profile when no rules are stored', async () => {
    const env = { AUTHRIM_CONFIG: kvOf({}) } as unknown as Env;
    expect(await planFor(env)).toEqual({
      auditProfileId: 'profile-1',
      primary: { type: 'd1', bindingRef: 'DB', dataset: 'event_log' },
      archives: [{ type: 'r2', bucketRef: 'AUDIT_ARCHIVE', prefix: 'logs/v1' }],
      sinks: [{ type: 'logpush', destinationRef: 'x' }],
      retentionDays: undefined,
      archiveFailureMode: 'fail_closed',
      sinkFailureMode: 'best_effort',
      matchedRuleNames: [],
    });
  });

  it('uses the PII store for PII logs and the matching rule retention per log type', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({
            retention: { eventLogRetentionDays: 9, piiLogRetentionDays: 33 },
          }),
        ]),
      }),
    } as unknown as Env;
    const event = await planFor(env, { logType: 'event' });
    expect(event.retentionDays).toBe(9);
    expect(event.matchedRuleNames).toEqual(['r1']);
    const pii = await planFor(env, { logType: 'pii' });
    expect(pii.retentionDays).toBe(33);
    expect(pii.primary).toEqual({ type: 'd1', bindingRef: 'DB_PII', dataset: 'pii_log' });
  });

  it('adds archive and forwarding targets named by a rule (deduplicated)', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({
            targets: {
              archiveStores: ['r2:AUDIT_ARCHIVE', 'r2:EXTRA', 'd1-core', 'missing'],
              forwardingSinks: ['logpush:x', 'firehose:s', 'r2:AUDIT_ARCHIVE', 'missing'],
            },
          }),
        ]),
      }),
    } as unknown as Env;
    const auditProfile = profile({
      sinks: [
        { type: 'logpush', destinationRef: 'x' },
        { type: 'firehose', streamRef: 's' },
      ],
    });
    // Only backends built from the profile exist: r2:EXTRA is unknown, d1-core is not an archive.
    const plan = await planFor(env, {}, auditProfile);
    expect(plan.archives).toEqual([{ type: 'r2', bucketRef: 'AUDIT_ARCHIVE', prefix: 'logs/v1' }]);
    expect(plan.sinks).toEqual([
      { type: 'logpush', destinationRef: 'x' },
      { type: 'firehose', streamRef: 's' },
    ]);
    expect(plan.matchedRuleNames).toEqual(['r1']);
  });

  it('does not duplicate a rule sink that the profile already lists', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({ targets: { forwardingSinks: ['firehose:s'] } }),
        ]),
      }),
    } as unknown as Env;
    const plan = await planFor(env, {}, profile({ sinks: [{ type: 'firehose', streamRef: 's' }] }));
    expect(plan.sinks).toEqual([{ type: 'firehose', streamRef: 's' }]);
  });

  it('lets a rule override the primary store', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([rule({ targets: { primaryStore: 'd1-pii' } })]),
      }),
    } as unknown as Env;
    const plan = await planFor(env);
    expect(plan.primary).toEqual({ type: 'd1', bindingRef: 'DB_PII', dataset: 'pii_log' });
  });

  it('falls back to the profile primary when the routed store is unknown', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([rule({ targets: { primaryStore: 'nowhere' } })]),
      }),
    } as unknown as Env;
    const plan = await planFor(env);
    expect(plan.primary).toEqual({ type: 'd1', bindingRef: 'DB', dataset: 'event_log' });
  });

  it('keeps a null primary when neither the route nor the profile has one', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([rule({ targets: { primaryStore: 'nowhere' } })]),
      }),
    } as unknown as Env;
    const plan = await planFor(env, {}, profile({ primary: undefined }));
    expect(plan.primary).toBeNull();
  });

  it('normalizes rules: defaults conditions, maps the legacy backend field', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          { name: 'legacy', priority: 1, enabled: true, backend: 'd1-pii' },
        ]),
      }),
    } as unknown as Env;
    const plan = await planFor(env);
    expect(plan.matchedRuleNames).toEqual(['legacy']);
    expect(plan.primary).toEqual({ type: 'd1', bindingRef: 'DB_PII', dataset: 'pii_log' });
  });

  it('has no plan when the stored rules are unreadable', async () => {
    expect(
      await planFor({
        AUTHRIM_CONFIG: kvOf({ audit_routing_rules: '{not json' }),
      } as unknown as Env)
    ).toBeNull();
    expect(
      await planFor({
        AUTHRIM_CONFIG: kvOf({ audit_routing_rules: '"a string"' }),
      } as unknown as Env)
    ).toBeNull();
  });

  it('reads the settings document before the legacy value', async () => {
    const settingsKey = 'settings:platform:audit-routing';
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({ name: 'legacy-rule', retention: { eventLogRetentionDays: 1 } }),
        ]),
      }),
      SETTINGS: kvOf({
        [settingsKey]: JSON.stringify({
          'audit-routing.rules': [
            rule({ name: 'doc-rule', retention: { eventLogRetentionDays: 2 } }),
          ],
        }),
      }),
    } as unknown as Env;
    const plan = await planFor(env);
    expect(plan.matchedRuleNames).toEqual(['doc-rule']);
    expect(plan.retentionDays).toBe(2);
    expect(env.SETTINGS!.get).toHaveBeenCalledWith(settingsKey);
  });

  it('treats a settings document without rules as no rules (legacy value ignored)', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([rule({ retention: { eventLogRetentionDays: 1 } })]),
      }),
      SETTINGS: kvOf({ 'settings:platform:audit-routing': JSON.stringify({ other: 1 }) }),
    } as unknown as Env;
    expect((await planFor(env)).matchedRuleNames).toEqual([]);
  });

  it('has no plan when the settings document rules are not an array', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({}),
      SETTINGS: kvOf({
        'settings:platform:audit-routing': JSON.stringify({ 'audit-routing.rules': 'bad' }),
      }),
    } as unknown as Env;
    expect(await planFor(env)).toBeNull();
  });

  it('falls back to the legacy value when SETTINGS has no document', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({ name: 'legacy-rule', retention: { eventLogRetentionDays: 4 } }),
        ]),
      }),
      SETTINGS: kvOf({}),
    } as unknown as Env;
    expect((await planFor(env)).matchedRuleNames).toEqual(['legacy-rule']);
  });

  it('caches the rules per KV for 60 seconds', async () => {
    const kv = kvOf({
      audit_routing_rules: JSON.stringify([rule({ retention: { eventLogRetentionDays: 4 } })]),
    });
    const ruleReads = () => kv.get.mock.calls.filter((c) => c[0] === 'audit_routing_rules').length;
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await planFor(env);
    await planFor(env);
    expect(ruleReads()).toBe(1);
    vi.setSystemTime(new Date(NOW + 59_999));
    await planFor(env);
    expect(ruleReads()).toBe(1);
    vi.setSystemTime(new Date(NOW + 60_000));
    await planFor(env);
    expect(ruleReads()).toBe(2);
    // another KV namespace has its own cache entry
    const other = kvOf({});
    await planFor({ AUTHRIM_CONFIG: other } as unknown as Env);
    expect(other.get.mock.calls.some((c) => c[0] === 'audit_routing_rules')).toBe(true);
  });
});

const destinationRow = (
  id: string,
  provider: string,
  config: Record<string, unknown>,
  extra = {}
) => ({
  id,
  scope_type: 'shared',
  scope_id: null,
  destination_kind: 'sink',
  provider,
  name: id,
  display_name: id,
  lifecycle_status: 'active',
  health_status: 'healthy',
  provider_config: JSON.stringify(config),
  allowed_tenant_ids: JSON.stringify([]),
  allowed_log_types: JSON.stringify(['audit', 'pii']),
  allowed_planes: JSON.stringify(['archive', 'external_sink']),
  region: null,
  critical_allowed: 1,
  default_fallback_eligible: 1,
  retention_days: 30,
  encryption_mode: 'platform_managed',
  ...extra,
});

const assignmentRow = (
  id: string,
  destinationId: string,
  plane: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  tenant_id: null,
  log_type: 'audit',
  plane,
  destination_id: destinationId,
  enabled: 1,
  managed_by: 'platform',
  lane: 'critical',
  version: 1,
  ...extra,
});

function snapshotStores() {
  const values = new Map<string, string>();
  const kv = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  };
  const objects = new Map<string, string>();
  const bucket = {
    put: vi.fn(async (key: string, value: string) => {
      objects.set(key, value);
    }),
    get: vi.fn(async (key: string) =>
      objects.has(key) ? { text: async () => objects.get(key) ?? '' } : null
    ),
  };
  return { kv, bucket };
}

async function publish(
  stores: ReturnType<typeof snapshotStores>,
  scopeType: 'tenant' | 'platform',
  scopeId: string,
  policies: { assignments: unknown[]; fallbacks?: unknown[]; destinations: unknown[] },
  version = 1
) {
  const snapshot = await createRuntimeLoggingPolicySnapshot({
    scopeType,
    scopeId,
    version,
    snapshotId: `snap_${scopeType}_${version}`,
    synchronizedAt: NOW,
    sourceUpdatedAt: NOW,
    policies: { fallbacks: [], ...policies },
  });
  await publishRuntimeLoggingPolicySnapshot({
    prefix: '__authrim_log_archive_private__/policy-snapshots/v1',
    snapshot,
    kv: stores.kv,
    objectStore: stores.bucket,
    now: NOW,
  });
}

const snapshotEnv = (stores: ReturnType<typeof snapshotStores>) =>
  ({ AUTHRIM_CONFIG: stores.kv, LOG_ARCHIVE: stores.bucket }) as unknown as Env;

describe('delivery plan from published logging policies', () => {
  it('builds archive and sink targets with policy metadata', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'dest_r2', 'archive'),
        assignmentRow('a2', 'dest_http', 'external_sink', { lane: 'bulk' }),
      ],
      destinations: [
        destinationRow('dest_r2', 'r2', { bindingRef: 'MY_BUCKET', prefix: 'p/' }),
        destinationRow('dest_http', 'http', {
          url: 'https://collector.example/logs',
          headers: { Authorization: 'Bearer x', n: 5 },
        }),
      ],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan).toEqual({
      auditProfileId: 'profile-1',
      primary: { type: 'd1', bindingRef: 'DB', dataset: 'event_log' },
      archives: [
        {
          type: 'r2',
          destinationId: 'dest_r2',
          bucketRef: 'MY_BUCKET',
          prefix: 'p/',
          loggingPolicy: {
            selectedDestinationId: 'dest_r2',
            effectiveDestinationId: 'dest_r2',
            fallbackDestinationId: null,
            fallbackUsed: false,
            fallbackReason: null,
            failureMode: expect.anything(),
            policySource: expect.anything(),
            policyWarnings: [],
          },
        },
      ],
      sinks: [
        {
          type: 'http',
          destinationId: 'dest_http',
          url: 'https://collector.example/logs',
          urlRef: undefined,
          method: 'POST',
          headers: { Authorization: 'Bearer x' },
          format: 'json',
          loggingPolicy: expect.objectContaining({
            selectedDestinationId: 'dest_http',
            effectiveDestinationId: 'dest_http',
            fallbackUsed: false,
          }),
        },
      ],
      retentionDays: undefined,
      archiveFailureMode: 'fail_closed',
      sinkFailureMode: 'best_effort',
      matchedRuleNames: ['logging_policy_snapshot'],
    });
  });

  it('maps the r2 bucket reference with its fallbacks', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'r2_bucketref', 'archive'),
        assignmentRow('a2', 'r2_default', 'external_sink'),
      ],
      destinations: [
        destinationRow('r2_bucketref', 'r2', { bucketRef: 'BR' }),
        destinationRow('r2_default', 'r2', {}),
      ],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan.archives[0]).toMatchObject({ bucketRef: 'BR', prefix: undefined });
    expect(plan.sinks[0]).toMatchObject({ bucketRef: 'SENSITIVE_DETAILS' });

    const archiveDefault = snapshotStores();
    await publish(archiveDefault, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'r2_default', 'archive')],
      destinations: [destinationRow('r2_default', 'r2', { bindingRef: '  ' })],
    });
    expect(
      (await planFor(snapshotEnv(archiveDefault), { tenantId: 't9' })).archives[0]
    ).toMatchObject({
      bucketRef: 'LOG_ARCHIVE',
    });
  });

  it('maps http (url or urlRef), logpush and firehose destinations; skips unusable ones', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'http_ref', 'archive'),
        assignmentRow('a2', 'logpush_conf', 'external_sink'),
      ],
      destinations: [
        destinationRow('http_ref', 'http', { urlRef: 'COLLECTOR_URL' }),
        destinationRow('logpush_conf', 'logpush', { destinationConf: 'conf://x', dataset: 'ds' }),
      ],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan.archives[0]).toMatchObject({
      type: 'http',
      url: undefined,
      urlRef: 'COLLECTOR_URL',
      headers: undefined,
    });
    expect(plan.sinks[0]).toMatchObject({
      type: 'logpush',
      destinationRef: 'conf://x',
      dataset: 'ds',
    });

    const other = snapshotStores();
    await publish(other, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'firehose_arn', 'archive'),
        assignmentRow('a2', 'http_none', 'external_sink'),
      ],
      destinations: [
        destinationRow('firehose_arn', 'firehose', { streamArn: 'arn:aws:firehose:x' }),
        destinationRow('http_none', 'http', {}),
      ],
    });
    const plan2 = await planFor(snapshotEnv(other));
    expect(plan2.archives[0]).toMatchObject({ type: 'firehose', streamRef: 'arn:aws:firehose:x' });
    expect(plan2.sinks).toEqual([]);

    const unusable = snapshotStores();
    await publish(unusable, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'lp_none', 'archive'),
        assignmentRow('a2', 'fh_none', 'external_sink'),
      ],
      destinations: [
        destinationRow('lp_none', 'logpush', {}),
        destinationRow('fh_none', 'firehose', {}),
      ],
    });
    // Neither destination yields a target, so the snapshot gives no plan and routing rules apply.
    const fallbackPlan = await planFor(snapshotEnv(unusable));
    expect(fallbackPlan.matchedRuleNames).toEqual([]);
    expect(fallbackPlan.archives).toEqual([
      { type: 'r2', bucketRef: 'AUDIT_ARCHIVE', prefix: 'logs/v1' },
    ]);
  });

  it('an unknown provider yields no target', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'weird', 'archive')],
      destinations: [destinationRow('weird', 'carrier_pigeon', {})],
    });
    expect((await planFor(snapshotEnv(stores))).matchedRuleNames).toEqual([]);
  });

  it('prefers the tenant snapshot and a tenant assignment over the platform one', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('p1', 'dest_platform', 'archive')],
      destinations: [destinationRow('dest_platform', 'r2', { bindingRef: 'PLATFORM' })],
    });
    await publish(stores, 'tenant', 't1', {
      assignments: [
        assignmentRow('t1a', 'dest_tenant', 'archive', { tenant_id: 't1', managed_by: 'tenant' }),
      ],
      destinations: [destinationRow('dest_tenant', 'r2', { bindingRef: 'TENANT' })],
    });
    const env = snapshotEnv(stores);
    expect((await planFor(env, { tenantId: 't1' })).archives[0]).toMatchObject({
      bucketRef: 'TENANT',
    });
    expect((await planFor(env, { tenantId: 't2' })).archives[0]).toMatchObject({
      bucketRef: 'PLATFORM',
    });
  });

  it('selects by log type: audit for events and pii for PII logs', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'dest_audit', 'archive'),
        assignmentRow('a2', 'dest_pii', 'archive', { log_type: 'pii' }),
      ],
      destinations: [
        destinationRow('dest_audit', 'r2', { bindingRef: 'AUDIT_B' }),
        destinationRow('dest_pii', 'r2', { bindingRef: 'PII_B' }),
      ],
    });
    const env = snapshotEnv(stores);
    expect((await planFor(env, { logType: 'event' })).archives[0]).toMatchObject({
      bucketRef: 'AUDIT_B',
    });
    expect((await planFor(env, { logType: 'pii' })).archives[0]).toMatchObject({
      bucketRef: 'PII_B',
    });
  });

  it('ignores disabled assignments and malformed rows', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a_disabled', 'dest_one', 'archive', { enabled: 0 }),
        assignmentRow('a_bad_type', 'dest_one', 'archive', { log_type: 'nope' }),
        assignmentRow('a_bad_plane', 'dest_one', 'nope'),
        assignmentRow('a_no_dest', '', 'archive'),
        'not an object',
        null,
      ],
      fallbacks: [{ id: 'f_bad', log_type: 'nope', plane: 'archive' }, 5],
      destinations: [
        destinationRow('dest_one', 'r2', { bindingRef: 'ONE' }),
        { id: 'no_provider', destination_kind: 'sink' },
        { provider: 'r2', destination_kind: 'sink' },
        { id: 'no_kind', provider: 'r2' },
        [],
      ],
    });
    expect((await planFor(snapshotEnv(stores))).matchedRuleNames).toEqual([]);
  });

  it('reads booleans, numbers and lanes defensively', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'dest_one', 'archive', {
          enabled: 'true',
          version: '3',
          lane: 'weird',
        }),
        assignmentRow('a2', 'dest_one', 'external_sink', { enabled: '1' }),
      ],
      destinations: [destinationRow('dest_one', 'r2', { bindingRef: 'ONE' })],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan.matchedRuleNames).toEqual(['logging_policy_snapshot']);
    expect(plan.archives).toHaveLength(1);
    expect(plan.sinks).toHaveLength(1);
    const falsy = snapshotStores();
    await publish(falsy, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'dest_one', 'archive', { enabled: 'false' }),
        assignmentRow('a2', 'dest_one', 'external_sink', { enabled: '0' }),
      ],
      destinations: [destinationRow('dest_one', 'r2', {})],
    });
    expect((await planFor(snapshotEnv(falsy))).matchedRuleNames).toEqual([]);
    const numbers = snapshotStores();
    await publish(numbers, 'platform', 'global', {
      assignments: [
        assignmentRow('a1', 'dest_one', 'archive', { enabled: 1 }),
        assignmentRow('a2', 'dest_one', 'external_sink', { enabled: 2 }),
      ],
      destinations: [destinationRow('dest_one', 'r2', {})],
    });
    const numberPlan = await planFor(snapshotEnv(numbers));
    expect(numberPlan.archives).toHaveLength(1);
    expect(numberPlan.sinks).toHaveLength(0);
  });

  it('parses destination provider config and policy fields defensively', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_one', 'archive')],
      destinations: [
        destinationRow(
          'dest_one',
          'r2',
          {},
          {
            provider_config: '{"bindingRef":"FROM_STRING"}',
            allowed_tenant_ids: 'not json',
            allowed_log_types: '[]',
            lifecycle_status: 'disabled',
            health_status: 'bogus',
            encryption_mode: 'bogus',
            retention_days: null,
          }
        ),
      ],
    });
    // A disabled destination resolves to nothing usable.
    expect((await planFor(snapshotEnv(stores))).matchedRuleNames).toEqual([]);

    const usable = snapshotStores();
    await publish(usable, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_one', 'archive')],
      destinations: [
        destinationRow(
          'dest_one',
          'r2',
          {},
          {
            provider_config: '{"bindingRef":"FROM_STRING"}',
            health_status: 'bogus',
          }
        ),
      ],
    });
    expect((await planFor(snapshotEnv(usable))).archives[0]).toMatchObject({
      bucketRef: 'FROM_STRING',
    });
    const broken = snapshotStores();
    await publish(broken, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_one', 'archive')],
      destinations: [destinationRow('dest_one', 'r2', {}, { provider_config: '{broken' })],
    });
    expect((await planFor(snapshotEnv(broken))).archives[0]).toMatchObject({
      bucketRef: 'LOG_ARCHIVE',
    });
  });

  it('uses the fallback destination when the assigned one is unusable', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_bad', 'archive')],
      fallbacks: [
        {
          id: 'fb1',
          scope_type: 'platform',
          scope_id: 'global',
          log_type: 'audit',
          plane: 'archive',
          fallback_destination_id: 'dest_fallback',
          failure_mode: 'retry_then_dlq',
          version: 2,
        },
      ],
      destinations: [
        destinationRow('dest_bad', 'r2', { bindingRef: 'BAD' }, { lifecycle_status: 'disabled' }),
        destinationRow('dest_fallback', 'r2', { bindingRef: 'FALLBACK' }),
      ],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan.archives[0]).toMatchObject({
      bucketRef: 'FALLBACK',
      destinationId: 'dest_fallback',
      loggingPolicy: {
        selectedDestinationId: 'dest_bad',
        effectiveDestinationId: 'dest_fallback',
        fallbackDestinationId: 'dest_fallback',
        fallbackUsed: true,
        fallbackReason: 'destination_unusable',
        failureMode: 'retry_then_dlq',
      },
    });
  });

  it('keeps unknown failure modes at the platform default', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_bad', 'archive')],
      fallbacks: [
        {
          log_type: 'audit',
          plane: 'archive',
          fallback_destination_id: 'dest_fallback',
          failure_mode: 'something_else',
        },
      ],
      destinations: [
        destinationRow('dest_bad', 'r2', {}, { lifecycle_status: 'disabled' }),
        destinationRow('dest_fallback', 'r2', { bindingRef: 'FALLBACK' }),
      ],
    });
    const plan = await planFor(snapshotEnv(stores));
    expect(plan.archives[0].loggingPolicy.failureMode).toBe('platform_default');
  });

  it('reuses a published snapshot from cache and caches a missing one for 60 seconds', async () => {
    const stores = snapshotStores();
    await publish(stores, 'platform', 'global', {
      assignments: [assignmentRow('a1', 'dest_one', 'archive')],
      destinations: [destinationRow('dest_one', 'r2', { bindingRef: 'ONE' })],
    });
    const env = snapshotEnv(stores);
    await planFor(env);
    const readsAfterFirst = stores.kv.get.mock.calls.length;
    await planFor(env);
    expect(stores.kv.get.mock.calls.length).toBe(readsAfterFirst);

    // a KV with nothing published: the lookups are remembered as misses for 60 seconds
    const empty = snapshotStores();
    const emptyEnv = {
      AUTHRIM_CONFIG: empty.kv,
      LOG_ARCHIVE: empty.bucket,
    } as unknown as Env;
    await planFor(emptyEnv, { tenantId: 'tm' });
    const missReads = empty.kv.get.mock.calls.length;
    expect(missReads).toBeGreaterThan(0);
    await planFor(emptyEnv, { tenantId: 'tm' });
    // only the routing-rule lookup (cached too) may add reads; no snapshot lookups repeat
    const afterSecond = empty.kv.get.mock.calls.filter(
      (c) => !String(c[0]).includes('audit_routing_rules')
    ).length;
    const afterFirst = empty.kv.get.mock.calls
      .slice(0, missReads)
      .filter((c) => !String(c[0]).includes('audit_routing_rules')).length;
    expect(afterSecond).toBe(afterFirst);
    vi.setSystemTime(new Date(NOW + 60_001));
    await planFor(emptyEnv, { tenantId: 'tm' });
    const afterExpiry = empty.kv.get.mock.calls.filter(
      (c) => !String(c[0]).includes('audit_routing_rules')
    ).length;
    expect(afterExpiry).toBeGreaterThan(afterSecond);
  });
});

describe('resolveTenantAuditRetentionFromEnv with an explicit profile', () => {
  it('uses the supplied profile instead of resolving one', async () => {
    const env = { AUTHRIM_CONFIG: kvOf({}) } as unknown as Env;
    const retention = await resolveTenantAuditRetentionFromEnv(env, 't1', {
      auditProfile: profile({
        retention: { eventLogRetentionDays: 12, piiLogRetentionDays: 34 },
      }) as never,
    });
    expect(profileResolver.resolveTenantAuditProfileFromEnv).not.toHaveBeenCalled();
    expect(retention.event).toMatchObject({ days: 12, archived: true, variesByRoute: false });
    expect(retention.pii).toMatchObject({ days: 34, archived: true, variesByRoute: false });
  });

  it('resolves the profile strictly when none is supplied', async () => {
    profileResolver.resolveTenantAuditProfileFromEnv.mockResolvedValue(profile());
    const env = { AUTHRIM_CONFIG: kvOf({}) } as unknown as Env;
    await resolveTenantAuditRetentionFromEnv(env, 't1');
    expect(profileResolver.resolveTenantAuditProfileFromEnv).toHaveBeenCalledWith(env, 't1', {
      strict: true,
    });
  });

  it('reports variation when a route narrows retention for an app or event category', async () => {
    const rules = (conditions: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({
        AUTHRIM_CONFIG: kvOf({
          audit_routing_rules: JSON.stringify([
            rule({ conditions, retention: { eventLogRetentionDays: 5 }, ...extra }),
          ]),
        }),
      }) as unknown as Env;
    const varies = async (env: Env) =>
      (
        await resolveTenantAuditRetentionFromEnv(env, 't1', {
          auditProfile: profile() as never,
        })
      ).event.variesByRoute;
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', eventCategory: 'auth' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', eventCategory: ['auth', 'token'] }))).toBe(true);
    // not narrowing, or not this tenant / region / log type, or disabled
    expect(await varies(rules({ tenantId: 't1' }))).toBe(false);
    expect(await varies(rules({ tenantId: 't1', clientId: '*' }))).toBe(false);
    expect(await varies(rules({ tenantId: 't2', clientId: 'app-1' }))).toBe(false);
    expect(await varies(rules({ tenantId: ['t2', 't3'], clientId: 'app-1' }))).toBe(false);
    expect(await varies(rules({ tenantId: ['t1', 't3'], clientId: 'app-1' }))).toBe(true);
    expect(await varies(rules({ tenantId: '*', clientId: 'app-1' }))).toBe(true);
    expect(await varies(rules({ clientId: 'app-1' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1', region: 'eu' }))).toBe(false);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1', region: '*' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1', logType: 'pii' }))).toBe(false);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1', logType: 'event' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1', logType: '*' }))).toBe(true);
    expect(await varies(rules({ tenantId: 't1', clientId: 'app-1' }, { enabled: false }))).toBe(
      false
    );
    expect(
      await varies(rules({ tenantId: 't1', clientId: 'app-1' }, { retention: undefined }))
    ).toBe(false);
    expect(
      await varies(
        rules({ tenantId: 't1', clientId: 'app-1' }, { retention: { piiLogRetentionDays: 5 } })
      )
    ).toBe(false);
  });

  it('applies the PII retention variation check to the pii log type', async () => {
    const env = {
      AUTHRIM_CONFIG: kvOf({
        audit_routing_rules: JSON.stringify([
          rule({
            conditions: { tenantId: 't1', clientId: 'app-1' },
            retention: { piiLogRetentionDays: 5 },
          }),
        ]),
      }),
    } as unknown as Env;
    const retention = await resolveTenantAuditRetentionFromEnv(env, 't1', {
      auditProfile: profile() as never,
    });
    expect(retention.pii.variesByRoute).toBe(true);
    expect(retention.event.variesByRoute).toBe(false);
  });

  it('rejects unreadable stored routing rules instead of falling back', async () => {
    const withRules = (value: string) =>
      ({ AUTHRIM_CONFIG: kvOf({ audit_routing_rules: value }) }) as unknown as Env;
    await expect(
      resolveTenantAuditRetentionFromEnv(withRules('{bad'), 't1', {
        auditProfile: profile() as never,
      })
    ).rejects.toThrow();
    await expect(
      resolveTenantAuditRetentionFromEnv(withRules('{"a":1}'), 't1', {
        auditProfile: profile() as never,
      })
    ).rejects.toThrow('audit_routing_rules_invalid');
    await expect(
      resolveTenantAuditRetentionFromEnv(withRules(''), 't1', {
        auditProfile: profile() as never,
      })
    ).rejects.toThrow();
  });
});
