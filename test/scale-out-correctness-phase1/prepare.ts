#!/usr/bin/env node

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CloudflareControlApiClient,
  type CloudflareD1QueryResult,
} from '../../packages/ar-lib-core/src/services/control-plane/index.js';
import {
  PHASE1_SCHEMA_VERSION,
  assertPhase1EvidenceIsSecretFree,
  parsePhase1HarnessConfig,
  resolvePhase1Secret,
  stableJson,
  type Phase1HarnessConfig,
} from './schemas.js';

export const PHASE1_PREPARE_CONFIRMATION = 'AUTHRIM_PHASE1_PREPARE_SCALE_OUT_POLICY';

interface PreparationClient {
  queryD1Batch(
    databaseId: string,
    batch: ReadonlyArray<{ sql: string; params?: unknown[] }>
  ): Promise<CloudflareD1QueryResult[]>;
}

interface PolicyRow extends Record<string, unknown> {
  environment_id: string;
  lifecycle_state: string;
  target_account_count: number;
  max_concurrent_provisioning: number;
  max_ready_spares: number;
  max_d1_resources: number;
  daily_d1_create_budget: number;
  lookup_target_active_route_count: number;
  lookup_forecast_horizon_seconds: number;
  lookup_registration_ewma_alpha_bps: number;
  lookup_scale_out_headroom_bps: number;
  lookup_scale_out_policy_generation: number;
  account_forecast_horizon_seconds: number;
  account_registration_ewma_alpha_bps: number;
  account_scale_out_headroom_bps: number;
  account_scale_out_policy_generation: number;
}

interface CapacityRow extends Record<string, unknown> {
  shard_id: string;
  data_role: string;
  target_account_count: number;
}

export interface Phase1PolicyPreparation {
  schemaVersion: 1;
  environmentId: string;
  preparedAt: string;
  executed: boolean;
  previous: { policy: PolicyRow; shardCapacities: CapacityRow[] };
  requested: {
    targetAccountCount: number;
    maxConcurrentProvisioning: number;
    maxReadySpares: number;
    maxD1Resources: number;
    dailyD1CreateBudget: number;
    lookupTargetActiveRouteCount: number;
    lookupForecastHorizonSeconds: number;
    lookupEwmaAlphaBps: number;
    lookupHeadroomBps: number;
    lookupPolicyGeneration: number;
    accountForecastHorizonSeconds: number;
    accountEwmaAlphaBps: number;
    accountHeadroomBps: number;
    accountPolicyGeneration: number;
  };
  readback: { policy: PolicyRow; shardCapacities: CapacityRow[] } | null;
}

const READ_POLICY_SQL = `SELECT e.environment_id, e.lifecycle_state, e.resource_policy_json
  FROM control_environments e
 WHERE e.environment_id = ?`;

const READ_CAPACITIES_SQL = `SELECT s.shard_id, s.data_role, s.target_account_count
  FROM control_tenant_shards s
 WHERE s.environment_id = ?
   AND s.isolation_mode = ?
   AND ((? = 'shared_pool' AND s.owner_tenant_id IS NULL) OR
        (? = 'dedicated_tenant' AND s.owner_tenant_id = ?))
   AND s.status <> 'retired'
   AND s.data_role IN ('tenant_core/users', 'tenant_pii')
 ORDER BY s.data_role, s.shard_id`;

function successfulRows(
  results: CloudflareD1QueryResult[],
  index: number,
  error: string
): Record<string, unknown>[] {
  const result = results[index];
  if (!result || result.success === false || !Array.isArray(result.results)) {
    throw new Error(error);
  }
  return result.results.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(error);
    return row as Record<string, unknown>;
  });
}

function integer(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (!Number.isSafeInteger(value)) throw new Error(`phase1_prepare_${key}_invalid`);
  return Number(value);
}

function string(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== 'string' || !value) throw new Error(`phase1_prepare_${key}_invalid`);
  return value;
}

function parseRawPolicy(row: Record<string, unknown>): {
  policy: PolicyRow;
  rawPolicyJson: string;
  rawPolicyObject: Record<string, unknown>;
} {
  let rawPolicyJson = '{}';
  let rawPolicyObject: Record<string, unknown> = {};
  if (typeof row.resource_policy_json === 'string') {
    rawPolicyJson = row.resource_policy_json;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPolicyJson);
    } catch {
      throw new Error('phase1_prepare_resource_policy_json_invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('phase1_prepare_resource_policy_json_invalid');
    }
    rawPolicyObject = parsed as Record<string, unknown>;
  }
  const pick = (camel: string, snake: string, alternate?: string) =>
    row[snake] ??
    rawPolicyObject[camel] ??
    rawPolicyObject[snake] ??
    (alternate ? rawPolicyObject[alternate] : undefined);
  const normalized: Record<string, unknown> = {
    environment_id: row.environment_id,
    lifecycle_state: row.lifecycle_state,
    target_account_count: pick('targetAccountCount', 'target_account_count'),
    max_concurrent_provisioning: pick(
      'maxConcurrentProvisioning',
      'max_concurrent_provisioning'
    ),
    max_ready_spares: pick('maxReadySpares', 'max_ready_spares'),
    max_d1_resources: pick('maxDbResources', 'max_d1_resources', 'maxD1Resources'),
    daily_d1_create_budget: pick(
      'dailyDbCreateBudget',
      'daily_d1_create_budget',
      'dailyD1CreateBudget'
    ),
    lookup_target_active_route_count: pick(
      'lookupTargetActiveRouteCount',
      'lookup_target_active_route_count'
    ),
    lookup_forecast_horizon_seconds: pick(
      'lookupForecastHorizonSeconds',
      'lookup_forecast_horizon_seconds'
    ),
    lookup_registration_ewma_alpha_bps: pick(
      'lookupRegistrationEwmaAlphaBps',
      'lookup_registration_ewma_alpha_bps'
    ),
    lookup_scale_out_headroom_bps: pick(
      'lookupScaleOutHeadroomBps',
      'lookup_scale_out_headroom_bps'
    ),
    lookup_scale_out_policy_generation: pick(
      'lookupScaleOutPolicyGeneration',
      'lookup_scale_out_policy_generation'
    ),
    account_forecast_horizon_seconds: pick(
      'accountForecastHorizonSeconds',
      'account_forecast_horizon_seconds'
    ),
    account_registration_ewma_alpha_bps: pick(
      'accountRegistrationEwmaAlphaBps',
      'account_registration_ewma_alpha_bps'
    ),
    account_scale_out_headroom_bps: pick(
      'accountScaleOutHeadroomBps',
      'account_scale_out_headroom_bps'
    ),
    account_scale_out_policy_generation: pick(
      'accountScaleOutPolicyGeneration',
      'account_scale_out_policy_generation'
    ),
  };
  return {
    policy: {
      environment_id: string(normalized, 'environment_id'),
      lifecycle_state: string(normalized, 'lifecycle_state'),
      target_account_count: integer(normalized, 'target_account_count'),
      max_concurrent_provisioning: integer(normalized, 'max_concurrent_provisioning'),
      max_ready_spares: integer(normalized, 'max_ready_spares'),
      max_d1_resources: integer(normalized, 'max_d1_resources'),
      daily_d1_create_budget: integer(normalized, 'daily_d1_create_budget'),
      lookup_target_active_route_count: integer(normalized, 'lookup_target_active_route_count'),
      lookup_forecast_horizon_seconds: integer(normalized, 'lookup_forecast_horizon_seconds'),
      lookup_registration_ewma_alpha_bps: integer(normalized, 'lookup_registration_ewma_alpha_bps'),
      lookup_scale_out_headroom_bps: integer(normalized, 'lookup_scale_out_headroom_bps'),
      lookup_scale_out_policy_generation: integer(normalized, 'lookup_scale_out_policy_generation'),
      account_forecast_horizon_seconds: integer(normalized, 'account_forecast_horizon_seconds'),
      account_registration_ewma_alpha_bps: integer(
        normalized,
        'account_registration_ewma_alpha_bps'
      ),
      account_scale_out_headroom_bps: integer(normalized, 'account_scale_out_headroom_bps'),
      account_scale_out_policy_generation: integer(
        normalized,
        'account_scale_out_policy_generation'
      ),
    },
    rawPolicyJson,
    rawPolicyObject,
  };
}

function capacityRows(rows: Record<string, unknown>[]): CapacityRow[] {
  return rows.map((row) => ({
    shard_id: string(row, 'shard_id'),
    data_role: string(row, 'data_role'),
    target_account_count: integer(row, 'target_account_count'),
  }));
}

async function readCurrent(input: {
  config: Phase1HarnessConfig;
  client: PreparationClient;
}): Promise<{
  policy: PolicyRow;
  shardCapacities: CapacityRow[];
  rawPolicyJson: string;
  rawPolicyObject: Record<string, unknown>;
}> {
  const isolationMode =
    input.config.environment.placementPolicy === 'tenant_exclusive'
      ? 'dedicated_tenant'
      : 'shared_pool';
  const results = await input.client.queryD1Batch(input.config.environment.controlDatabaseId, [
    { sql: READ_POLICY_SQL, params: [input.config.environment.environmentId] },
    {
      sql: READ_CAPACITIES_SQL,
      params: [
        input.config.environment.environmentId,
        isolationMode,
        isolationMode,
        isolationMode,
        input.config.environment.tenantId,
      ],
    },
  ]);
  const policies = successfulRows(results, 0, 'phase1_prepare_policy_read_failed');
  if (policies.length !== 1) throw new Error('phase1_prepare_policy_count_mismatch');
  const { policy, rawPolicyJson, rawPolicyObject } = parseRawPolicy(policies[0]);
  const shardCapacities = capacityRows(
    successfulRows(results, 1, 'phase1_prepare_capacity_read_failed')
  );
  const roles = new Set(shardCapacities.map((row) => row.data_role));
  if (
    shardCapacities.length < 2 ||
    roles.size !== 2 ||
    !roles.has('tenant_core/users') ||
    !roles.has('tenant_pii')
  ) {
    throw new Error('phase1_prepare_baseline_shards_mismatch');
  }
  return { policy, shardCapacities, rawPolicyJson, rawPolicyObject };
}

function requested(config: Phase1HarnessConfig): Phase1PolicyPreparation['requested'] {
  return {
    targetAccountCount: config.expectedPolicy.targetAccountCount,
    maxConcurrentProvisioning: config.expectedPolicy.maxConcurrentProvisioning,
    maxReadySpares: config.expectedPolicy.maxReadySpares,
    maxD1Resources: config.expectedPolicy.maxD1Resources,
    dailyD1CreateBudget: config.expectedPolicy.dailyD1CreateBudget,
    lookupTargetActiveRouteCount: config.expectedPolicy.lookupTargetActiveRouteCount,
    lookupForecastHorizonSeconds: config.expectedPolicy.lookupForecastHorizonSeconds,
    lookupEwmaAlphaBps: config.expectedPolicy.lookupEwmaAlphaBps,
    lookupHeadroomBps: config.expectedPolicy.lookupHeadroomBps,
    lookupPolicyGeneration: config.expectedPolicy.lookupPolicyGeneration,
    accountForecastHorizonSeconds: config.expectedPolicy.accountForecastHorizonSeconds,
    accountEwmaAlphaBps: config.expectedPolicy.accountEwmaAlphaBps,
    accountHeadroomBps: config.expectedPolicy.accountHeadroomBps,
    accountPolicyGeneration: config.expectedPolicy.accountPolicyGeneration,
  };
}

function assertReadback(
  value: { policy: PolicyRow; shardCapacities: CapacityRow[] },
  expected: Phase1PolicyPreparation['requested']
): void {
  const policy = value.policy;
  if (
    policy.target_account_count !== expected.targetAccountCount ||
    policy.max_concurrent_provisioning !== expected.maxConcurrentProvisioning ||
    policy.max_ready_spares !== expected.maxReadySpares ||
    policy.max_d1_resources !== expected.maxD1Resources ||
    policy.daily_d1_create_budget !== expected.dailyD1CreateBudget ||
    policy.lookup_target_active_route_count !== expected.lookupTargetActiveRouteCount ||
    policy.lookup_forecast_horizon_seconds !== expected.lookupForecastHorizonSeconds ||
    policy.lookup_registration_ewma_alpha_bps !== expected.lookupEwmaAlphaBps ||
    policy.lookup_scale_out_headroom_bps !== expected.lookupHeadroomBps ||
    policy.lookup_scale_out_policy_generation !== expected.lookupPolicyGeneration ||
    policy.account_forecast_horizon_seconds !== expected.accountForecastHorizonSeconds ||
    policy.account_registration_ewma_alpha_bps !== expected.accountEwmaAlphaBps ||
    policy.account_scale_out_headroom_bps !== expected.accountHeadroomBps ||
    policy.account_scale_out_policy_generation !== expected.accountPolicyGeneration ||
    value.shardCapacities.some(
      (capacity) => capacity.target_account_count !== expected.targetAccountCount
    )
  ) {
    throw new Error('phase1_prepare_readback_mismatch');
  }
}

export async function preparePhase1Policy(input: {
  config: Phase1HarnessConfig;
  client: PreparationClient;
  execute: boolean;
  confirmation?: string;
  now?: () => Date;
}): Promise<Phase1PolicyPreparation> {
  const current = await readCurrent(input);
  const previous = {
    policy: current.policy,
    shardCapacities: current.shardCapacities,
  };
  if (
    previous.policy.environment_id !== input.config.environment.environmentId ||
    previous.policy.lifecycle_state !== 'active'
  ) {
    throw new Error('phase1_prepare_environment_not_active');
  }
  const desired = requested(input.config);
  if (
    desired.lookupPolicyGeneration !== previous.policy.lookup_scale_out_policy_generation + 1 ||
    desired.accountPolicyGeneration !== previous.policy.account_scale_out_policy_generation + 1
  ) {
    throw new Error('phase1_prepare_policy_generation_not_next');
  }
  const preparedAt = (input.now ?? (() => new Date()))().toISOString();
  if (!input.execute) {
    const plan: Phase1PolicyPreparation = {
      schemaVersion: PHASE1_SCHEMA_VERSION,
      environmentId: input.config.environment.environmentId,
      preparedAt,
      executed: false,
      previous,
      requested: desired,
      readback: null,
    };
    assertPhase1EvidenceIsSecretFree(plan);
    return plan;
  }
  if (input.confirmation !== PHASE1_PREPARE_CONFIRMATION) {
    throw new Error('phase1_prepare_confirmation_required');
  }

  const updatedAtSeconds = Math.floor(Date.parse(preparedAt) / 1000);
  const nextResourcePolicyJson = JSON.stringify({
    ...current.rawPolicyObject,
    maxConcurrentProvisioning: desired.maxConcurrentProvisioning,
    maxReadySpares: desired.maxReadySpares,
    maxDbResources: desired.maxD1Resources,
    dailyDbCreateBudget: desired.dailyD1CreateBudget,
    targetAccountCount: desired.targetAccountCount,
    lookupForecastHorizonSeconds: desired.lookupForecastHorizonSeconds,
    lookupTargetActiveRouteCount: desired.lookupTargetActiveRouteCount,
    lookupScaleOutHeadroomBps: desired.lookupHeadroomBps,
    lookupRegistrationEwmaAlphaBps: desired.lookupEwmaAlphaBps,
    lookupScaleOutPolicyGeneration: desired.lookupPolicyGeneration,
    accountForecastHorizonSeconds: desired.accountForecastHorizonSeconds,
    accountScaleOutHeadroomBps: desired.accountHeadroomBps,
    accountRegistrationEwmaAlphaBps: desired.accountEwmaAlphaBps,
    accountScaleOutPolicyGeneration: desired.accountPolicyGeneration,
    updatedAt: updatedAtSeconds,
  });
  const updateResults = await input.client.queryD1Batch(
    input.config.environment.controlDatabaseId,
    [
      {
        sql: `UPDATE control_environments
                 SET resource_policy_json = ?, updated_at = ?
               WHERE environment_id = ? AND resource_policy_json = ?`,
        params: [
          nextResourcePolicyJson,
          updatedAtSeconds,
          input.config.environment.environmentId,
          current.rawPolicyJson,
        ],
      },
      ...previous.shardCapacities.map((capacity) => ({
        sql: `UPDATE control_tenant_shards
                 SET target_account_count = ?, updated_at = ?
               WHERE shard_id = ? AND environment_id = ? AND target_account_count = ?`,
        params: [
          desired.targetAccountCount,
          updatedAtSeconds,
          capacity.shard_id,
          input.config.environment.environmentId,
          capacity.target_account_count,
        ],
      })),
    ]
  );
  if (
    updateResults.length !== previous.shardCapacities.length + 1 ||
    updateResults.some((result) => result.success === false)
  ) {
    throw new Error('phase1_prepare_update_failed');
  }
  const currentReadback = await readCurrent(input);
  const readback = {
    policy: currentReadback.policy,
    shardCapacities: currentReadback.shardCapacities,
  };
  assertReadback(readback, desired);
  const evidence: Phase1PolicyPreparation = {
    schemaVersion: PHASE1_SCHEMA_VERSION,
    environmentId: input.config.environment.environmentId,
    preparedAt,
    executed: true,
    previous,
    requested: desired,
    readback,
  };
  assertPhase1EvidenceIsSecretFree(evidence);
  return evidence;
}

function parseArgs(argv: string[]): { configPath: string; outputPath: string; execute: boolean } {
  let configPath = '';
  let outputPath = '';
  let execute = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') continue;
    if (argument === '--config') configPath = argv[++index] ?? '';
    else if (argument === '--output') outputPath = argv[++index] ?? '';
    else if (argument === '--execute') execute = true;
    else throw new Error(`phase1_prepare_unknown_argument:${argument}`);
  }
  if (!configPath) throw new Error('phase1_config_path_required');
  if (execute && !outputPath) throw new Error('phase1_prepare_output_path_required');
  return { configPath, outputPath, execute };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const config = parsePhase1HarnessConfig(JSON.parse(await readFile(options.configPath, 'utf8')));
  const accountId = resolvePhase1Secret(process.env, config.credentials.cloudflareAccountIdEnv);
  const d1 = resolvePhase1Secret(process.env, config.credentials.cloudflareD1WriteTokenEnv);
  const client = new CloudflareControlApiClient({ accountId, tokens: { d1 } });
  const evidence = await preparePhase1Policy({
    config,
    client,
    execute: options.execute,
    confirmation: process.env.AUTHRIM_PHASE1_PREPARE_CONFIRMATION,
  });
  const serialized = `${stableJson(evidence)}\n`;
  if (options.outputPath) {
    const outputPath = resolve(options.outputPath);
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
    await writeFile(outputPath, serialized, { mode: 0o600, flag: 'wx' });
  }
  process.stdout.write(serialized);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'phase1_prepare_failed'}\n`);
    process.exitCode = 1;
  });
}
