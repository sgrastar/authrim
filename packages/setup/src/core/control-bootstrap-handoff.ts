import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CloudflareControlApiClient,
  calculateControlBootstrapOwnershipFingerprint,
  digestCloudflareWorkerSettings,
  signBootstrapAcceleratorProof,
  type CloudflareWorkerDeployment,
  type ControlBootstrapOwnershipResource,
} from '@authrim/ar-lib-core/control-plane';
import {
  LOOKUP_MAX_VIRTUAL_BUCKET,
  LOOKUP_VIRTUAL_BUCKET_COUNT,
} from '@authrim/ar-lib-core/services/lookup-directory/contract';
import {
  BootstrapHandoffVerifier,
  D1BootstrapHandoffRepository,
} from '@authrim/ar-control/bootstrap-handoff';
import { D1WorkerBindingRepository } from '@authrim/ar-control/worker-binding-repository';
import type { AuthrimLock } from './lock.js';
import {
  executeSetupControlOperatorWorkerBindings,
  type SetupOperatorExecutionResult,
} from './control-operator-executor.js';
import { listPendingControlOperatorOperations } from './control-operator-operations.js';
import {
  buildInitialControlPlaneResourcePlans,
  type InitialControlPlaneResourcePlan,
} from './control-plane-bootstrap.js';
import {
  executeD1Command,
  getAccountId,
  getCloudflareApiToken,
  queryD1Rows,
} from './cloudflare.js';
import {
  createSetupOperatorD1Client,
  type SetupOperatorControlClient,
  type SetupOperatorD1Client,
} from './control-operator-executor.js';
import type { ReleaseMigrationManifest } from './release-migrations.js';
import type { DeployResult } from './deploy.js';
import { isValidTenantId } from './tenant-id.js';
import { fetchWithTimeout } from './http-limits.js';

function sqlString(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function initialDefaultRouteIdentity(
  environmentId: string,
  tenantId: string
): {
  allocationId: string;
  idempotencyKey: string;
} {
  const digest = sha256Hex(
    [environmentId, tenantId, 'builtin:residency:default', 'default'].join('\0')
  );
  return {
    allocationId: `tenant_default_${digest.slice(0, 32)}`,
    idempotencyKey: `bootstrap:default-route:${tenantId}:v1`,
  };
}

class OperatorD1PreparedStatement {
  constructor(
    readonly client: Pick<SetupOperatorD1Client, 'queryD1Batch'>,
    readonly databaseId: string,
    readonly sql: string,
    readonly params: readonly unknown[] = []
  ) {}

  bind(...params: unknown[]): OperatorD1PreparedStatement {
    return new OperatorD1PreparedStatement(this.client, this.databaseId, this.sql, params);
  }

  async all<T>(): Promise<{ success: true; results: T[]; meta: unknown }> {
    const [result] = await executeOperatorD1Batch(this.client, this.databaseId, [
      { sql: this.sql, params: this.params },
    ]);
    if (!result) throw new Error('control_bootstrap_operator_d1_result_missing');
    return {
      success: true,
      results: (result.results ?? []) as T[],
      meta: result.meta ?? {},
    };
  }

  async run(): Promise<{ success: true; results: unknown[]; meta: unknown }> {
    return this.all<unknown>();
  }
}

class OperatorD1Database {
  constructor(
    private readonly databaseId: string,
    private readonly client: Pick<SetupOperatorD1Client, 'queryD1Batch'>
  ) {}

  prepare(sql: string): OperatorD1PreparedStatement {
    return new OperatorD1PreparedStatement(this.client, this.databaseId, sql);
  }

  async batch(
    statements: readonly OperatorD1PreparedStatement[]
  ): Promise<Array<{ success: true; results?: unknown[]; meta?: unknown }>> {
    if (
      statements.some(
        (statement) =>
          !(statement instanceof OperatorD1PreparedStatement) ||
          statement.databaseId !== this.databaseId
      )
    ) {
      throw new Error('control_bootstrap_operator_d1_statement_invalid');
    }
    return executeOperatorD1Batch(
      this.client,
      this.databaseId,
      statements.map((statement) => ({ sql: statement.sql, params: statement.params }))
    );
  }
}

async function executeOperatorD1Batch(
  client: Pick<SetupOperatorD1Client, 'queryD1Batch'>,
  databaseId: string,
  statements: ReadonlyArray<{ sql: string; params?: readonly unknown[] }>
): Promise<Array<{ success: true; results?: unknown[]; meta?: unknown }>> {
  const results = await client.queryD1Batch(
    databaseId,
    statements.map((statement) => ({
      sql: statement.sql,
      ...(statement.params ? { params: [...statement.params] } : {}),
    }))
  );
  if (results.length !== statements.length || results.some((result) => result.success !== true)) {
    throw new Error('control_bootstrap_operator_d1_batch_unsuccessful');
  }
  return results as Array<{ success: true; results?: unknown[]; meta?: unknown }>;
}

export function createOperatorBootstrapHandoffRepository(
  controlDatabaseId: string,
  client: Pick<SetupOperatorD1Client, 'queryD1Batch'>
): D1BootstrapHandoffRepository {
  const database = new OperatorD1Database(controlDatabaseId, client);
  return new D1BootstrapHandoffRepository(
    database as unknown as ConstructorParameters<typeof D1BootstrapHandoffRepository>[0]
  );
}

async function executeInitialBootstrapWorkerBindingsAsOperator(input: {
  controlDatabaseId: string;
  controlDatabaseName: string;
  environmentId: string;
  accountId: string;
  client: SetupOperatorControlClient;
  onProgress?: (message: string) => void;
}): Promise<void> {
  const operations = (
    await listPendingControlOperatorOperations({
      controlDatabaseName: input.controlDatabaseName,
    })
  ).filter(
    (operation) =>
      operation.environmentId === input.environmentId &&
      operation.operationId.startsWith('op_bootstrap_') &&
      operation.requestedByType === 'setup' &&
      operation.currentStep === 'reconcile_worker_bindings'
  );
  for (const operation of operations) {
    const result = await executeSetupControlOperatorWorkerBindings({
      controlDatabaseId: input.controlDatabaseId,
      operation,
      client: input.client,
      expectedAccountId: input.accountId,
      onProgress: input.onProgress,
    });
    assertInitialBootstrapBindingExecutionCanContinue(result);
  }
}

async function createInitialBootstrapOperatorClient(input: {
  accountId?: string;
  token?: string;
  createClient?: (input: { expectedAccountId?: string }) => Promise<SetupOperatorControlClient>;
}): Promise<{ accountId: string; client: SetupOperatorControlClient }> {
  const accountId = input.accountId?.trim() || (await getAccountId());
  if (!accountId) throw new Error('control_bootstrap_operator_account_missing');
  const explicitToken = input.token?.trim();
  const client = explicitToken
    ? new CloudflareControlApiClient({
        accountId,
        tokens: { d1: explicitToken, workers: explicitToken },
      })
    : await (input.createClient ?? createSetupOperatorD1Client)({ expectedAccountId: accountId });
  return { accountId, client };
}

export async function advanceInitialBootstrapWorkerBindingsAsOperator(input: {
  controlDatabaseId: string;
  controlDatabaseName: string;
  environmentId: string;
  accountId?: string;
  token?: string;
  createClient?: (input: { expectedAccountId?: string }) => Promise<SetupOperatorControlClient>;
  onProgress?: (message: string) => void;
}): Promise<void> {
  const { accountId, client } = await createInitialBootstrapOperatorClient(input);
  await executeInitialBootstrapWorkerBindingsAsOperator({
    controlDatabaseId: input.controlDatabaseId,
    controlDatabaseName: input.controlDatabaseName,
    environmentId: input.environmentId,
    accountId,
    client,
    onProgress: input.onProgress,
  });
}

export async function reconcileInitialBootstrapHandoffAsOperator(input: {
  controlDatabaseId: string;
  controlDatabaseName?: string;
  environmentId?: string;
  executeWorkerBindings?: boolean;
  accountId?: string;
  token?: string;
  createClient?: (input: { expectedAccountId?: string }) => Promise<SetupOperatorControlClient>;
  now?: () => number;
  onProgress?: (message: string) => void;
}): Promise<{ attempted: number; accepted: number; blocked: number; retrying: number }> {
  const { accountId, client } = await createInitialBootstrapOperatorClient(input);
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  if (input.executeWorkerBindings) {
    if (!input.controlDatabaseName || !input.environmentId) {
      throw new Error('control_bootstrap_operator_binding_context_missing');
    }
    await executeInitialBootstrapWorkerBindingsAsOperator({
      controlDatabaseId: input.controlDatabaseId,
      controlDatabaseName: input.controlDatabaseName,
      environmentId: input.environmentId,
      accountId,
      client,
      onProgress: input.onProgress,
    });
  }
  const repository = createOperatorBootstrapHandoffRepository(input.controlDatabaseId, client);
  const bindingRepository = new D1WorkerBindingRepository(
    new OperatorD1Database(input.controlDatabaseId, client) as unknown as ConstructorParameters<
      typeof D1WorkerBindingRepository
    >[0]
  );
  await bindingRepository.recoverCompletedOperations(input.environmentId ?? null, now());
  return new BootstrapHandoffVerifier(
    repository,
    {
      getD1Database: (databaseId) => client.getD1Database(databaseId),
      queryD1Batch: (databaseId, queries) => client.queryD1Batch(databaseId, queries),
      getWorkerSettings: (scriptName) => client.getWorkerSettings(scriptName),
      listWorkerDeployments: (scriptName) => client.listWorkerDeployments(scriptName),
    },
    now
  ).reconcile(1);
}

export function assertInitialBootstrapBindingExecutionCanContinue(
  result: SetupOperatorExecutionResult
): void {
  if (result.state === 'awaiting_smoke' || result.state === 'retry_required') return;
  if (
    result.state === 'lease_unavailable' &&
    result.errorCode === 'control_worker_deployment_lease_busy'
  ) {
    return;
  }
  throw new Error(result.errorCode ?? `control_bootstrap_operator_${result.state}`);
}

function operationSql(
  plan: InitialControlPlaneResourcePlan,
  environmentId: string,
  now: number,
  automaticProvisioning: boolean
) {
  const tenantShard = plan.role !== 'lookup';
  const operatorActionRequired = tenantShard && !automaticProvisioning;
  const operationStatus = tenantShard
    ? operatorActionRequired
      ? 'blocked'
      : 'waiting_retry'
    : 'succeeded';
  const completedAt = tenantShard ? 'NULL' : String(now);
  const releasePinsJson = JSON.stringify([
    {
      streamId: plan.migrationStreamId,
      releaseId: plan.releaseId,
      manifestDigest: plan.manifestDigest,
      pinnedAt: now,
    },
  ]);
  const statements = [
    `INSERT INTO control_operations (
       operation_id, environment_id, operation_kind, idempotency_key, status,
       requested_by_type, requested_by_id, attempt_count, last_error_code,
       last_error_redacted, release_id, release_stream_id, release_manifest_digest,
       release_pinned_at, release_pins_json, created_at, completed_at, updated_at
     ) VALUES (
       ${sqlString(plan.operationId)}, ${sqlString(environmentId)},
       ${sqlString(tenantShard ? 'provision_shard' : 'bootstrap_lookup')},
       ${sqlString(`bootstrap:${plan.role}:v1`)}, ${sqlString(operationStatus)},
       'setup', 'setup:init', 1,
       ${operatorActionRequired ? "'operator_action_required'" : 'NULL'},
       ${operatorActionRequired ? "'Continue this operation with setup.'" : 'NULL'},
       ${sqlString(plan.releaseId)},
       ${sqlString(plan.migrationStreamId)}, ${sqlString(plan.manifestDigest)},
       ${now}, ${sqlString(releasePinsJson)},
       ${now}, ${completedAt}, ${now}
     )
     ON CONFLICT(operation_id) DO NOTHING;`,
  ];
  if (tenantShard) {
    statements.push(
      ...[
        ['create_d1', 10, 'succeeded', now],
        ['apply_migrations', 20, 'succeeded', now],
        ['reconcile_worker_bindings', 30, operatorActionRequired ? 'blocked' : 'queued', null],
        ['smoke_bindings', 40, 'queued', null],
        ['stabilize_bindings', 50, 'queued', null],
      ].map(
        ([stepKey, order, status, completed]) =>
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, display_order,
             status, attempt_count, progress_current, progress_total,
             started_at, completed_at, created_at, updated_at
           ) VALUES (
             ${sqlString(plan.operationId)}, 'step', ${sqlString(String(stepKey))},
             ${sqlString(environmentId)}, ${Number(order)},
             ${sqlString(String(status))}, ${status === 'succeeded' ? 1 : 0},
             ${status === 'succeeded' ? 1 : 'NULL'},
             ${status === 'succeeded' ? 1 : 'NULL'},
             ${status === 'succeeded' ? now : 'NULL'},
             ${completed === null ? 'NULL' : completed}, ${now}, ${now}
           )
           ON CONFLICT(operation_id, target_kind, target_key) DO NOTHING;`
      )
    );
  }
  return statements.join('\n');
}

function resourceSql(
  plan: InitialControlPlaneResourcePlan,
  environmentId: string,
  tenantId: string,
  placementPolicy: 'shared_pool' | 'tenant_exclusive',
  now: number
) {
  const tenantExclusive = placementPolicy === 'tenant_exclusive';
  const isolationMode = tenantExclusive ? 'dedicated_tenant' : 'shared_pool';
  const spec = JSON.stringify({
    bootstrap: true,
    bootstrap_role: plan.role,
    data_role: plan.role,
    residency_policy_id: 'builtin:residency:default',
    residency_partition: 'default',
    lookup_capacity_domain_id:
      plan.role === 'lookup' ? 'lookup:builtin:residency:default:default' : undefined,
    read_replication_mode: 'disabled',
    allocation_scope: plan.role === 'lookup' ? undefined : placementPolicy,
    owner_tenant_id: plan.role === 'lookup' || !tenantExclusive ? undefined : tenantId,
    migration_stream_id: plan.migrationStreamId,
    release_id: plan.releaseId,
    manifest_digest: plan.manifestDigest,
    migration_files: plan.migrationFiles,
  });
  const observedSpec = JSON.stringify({
    binding_ref: plan.binding,
    bootstrap: true,
    sentinel: {
      stream_id: plan.migrationStreamId,
      release_id: plan.releaseId,
      manifest_digest: plan.manifestDigest,
      applied_file_count: plan.migrationFiles.length,
      last_filename: plan.migrationFiles.at(-1)?.path,
      state: 'ready',
    },
  });
  const statements = [
    `INSERT INTO control_resources (
       resource_id, environment_id, resource_class, resource_kind, resource_scope,
       logical_id, tenant_id, deterministic_name, ownership_fingerprint,
       desired_state, provisioning_state, origin_operation_id, desired_spec_json,
       observed_resource_id, provider_create_state, provider_resource_id, provider_name,
       provider_identity_checkpointed_at, observed_state, observed_spec_json, observed_at,
       migration_stream_id, migration_release_id, migration_manifest_digest,
       migration_operation_id, migration_state, migration_expected_file_count,
       migration_applied_file_count, migration_last_filename, migration_completed_at,
       created_at, updated_at
     ) VALUES (
       ${sqlString(plan.desiredResourceId)}, ${sqlString(environmentId)}, 'managed', 'd1',
       ${plan.role === 'lookup' || !tenantExclusive ? "'platform'" : "'tenant'"},
       ${sqlString(plan.logicalShardId)},
       ${plan.role === 'lookup' || !tenantExclusive ? 'NULL' : sqlString(tenantId)},
       ${sqlString(plan.databaseName)}, ${sqlString(plan.ownershipFingerprint)},
       'present', 'ready', ${sqlString(plan.operationId)}, ${sqlString(spec)},
       ${sqlString(plan.observedResourceId)}, 'identified', ${sqlString(plan.databaseId)},
       ${sqlString(plan.databaseName)}, ${now}, 'present', ${sqlString(observedSpec)}, ${now},
       ${sqlString(plan.migrationStreamId)}, ${sqlString(plan.releaseId)},
       ${sqlString(plan.manifestDigest)}, ${sqlString(plan.operationId)}, 'ready',
       ${plan.migrationFiles.length}, ${plan.migrationFiles.length},
       ${sqlString(plan.migrationFiles.at(-1)!.path)}, ${now},
       ${now}, ${now}
     )
     ON CONFLICT(resource_id) DO NOTHING;`,
  ];
  if (plan.role === 'lookup') {
    statements.push(
      `INSERT INTO control_lookup_shards (
         lookup_shard_id, environment_id, residency_policy_id, residency_partition,
         lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
         created_at, updated_at
       ) VALUES (
         ${sqlString(plan.lookupShardId!)}, ${sqlString(environmentId)},
         'builtin:residency:default', 'default',
         'lookup:builtin:residency:default:default',
         ${sqlString(plan.binding)}, ${sqlString(plan.desiredResourceId)}, 'ready',
         ${now}, ${now}
       )
       ON CONFLICT(lookup_shard_id) DO NOTHING;`,
      `WITH RECURSIVE buckets(virtual_bucket) AS (
         SELECT 0 UNION ALL SELECT virtual_bucket + 1 FROM buckets
          WHERE virtual_bucket < ${LOOKUP_MAX_VIRTUAL_BUCKET}
       )
       INSERT INTO control_lookup_bucket_assignments (
         environment_id, virtual_bucket, lookup_shard_id, assignment_generation,
         state, updated_at
       ) SELECT ${sqlString(environmentId)}, virtual_bucket, ${sqlString(plan.lookupShardId!)},
                1, 'active', ${now}
           FROM buckets
          WHERE 1 = 1
       ON CONFLICT(environment_id, virtual_bucket) DO NOTHING;`
    );
  } else {
    // Capacity stays uninitialised and closed here: Control initialises it when the binding
    // reconciliation turns the shard active. The bootstrap handoff verifier waits for a ready
    // shard only while its capacity is uninitialised, and blocks the handoff otherwise.
    statements.push(
      `INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, isolation_mode, owner_tenant_id,
         residency_policy_id, residency_partition, generation, logical_shard_id,
         binding_ref, desired_resource_id, status, read_replication_mode,
         observed_replication_state, capacity_initialized, target_account_count,
         allocated_account_count, health_status, allocation_status, capacity_checked_at,
         created_at, updated_at
       ) VALUES (
         ${sqlString(plan.shardId!)}, ${sqlString(environmentId)}, ${sqlString(plan.role)},
         ${sqlString(isolationMode)}, ${tenantExclusive ? sqlString(tenantId) : 'NULL'},
         'builtin:residency:default', 'default', 1, ${sqlString(plan.logicalShardId)},
         ${sqlString(plan.binding)}, ${sqlString(plan.desiredResourceId)}, 'ready',
         'disabled', 'disabled', 0, 100000, 0, 'healthy', 'closed', NULL,
         ${now}, ${now}
       )
       ON CONFLICT(shard_id) DO NOTHING;`,
      `INSERT INTO control_tenant_shard_assignments (
         environment_id, record_kind, tenant_id, data_role, residency_partition,
         shard_id, assignment_generation, state, residency_policy_id,
         source_operation_id, is_write_primary, activated_at, created_at, updated_at
       ) SELECT
         ${sqlString(environmentId)}, 'shard_assignment', ${sqlString(tenantId)},
         ${sqlString(plan.role)}, 'default', ${sqlString(plan.shardId!)}, 1, 'active',
         'builtin:residency:default', ${sqlString(plan.operationId)}, 1,
         ${now}, ${now}, ${now}
       WHERE NOT EXISTS (
         SELECT 1 FROM control_tenant_shard_assignments existing
          WHERE existing.environment_id = ${sqlString(environmentId)}
            AND existing.record_kind = 'shard_assignment'
            AND existing.tenant_id = ${sqlString(tenantId)}
            AND existing.data_role = ${sqlString(plan.role)}
            AND existing.residency_partition = 'default'
            AND existing.state = 'active'
            AND existing.is_write_primary = 1
       )
       AND EXISTS (
         SELECT 1 FROM control_tenant_shards shard
          WHERE shard.environment_id = ${sqlString(environmentId)}
            AND shard.shard_id = ${sqlString(plan.shardId!)}
            AND shard.isolation_mode = ${sqlString(isolationMode)}
            AND ${tenantExclusive ? `shard.owner_tenant_id = ${sqlString(tenantId)}` : 'shard.owner_tenant_id IS NULL'}
       )
       AND EXISTS (
         SELECT 1 FROM control_tenant_shard_assignments policy
          WHERE policy.environment_id = ${sqlString(environmentId)}
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = ${sqlString(tenantId)}
            AND policy.isolation_policy = ${sqlString(placementPolicy)}
       );`
    );
  }
  return statements.join('\n');
}

function initialDefaultRouteSql(
  plans: readonly InitialControlPlaneResourcePlan[],
  environmentId: string,
  tenantId: string,
  now: number
): string {
  const defaultPlan = plans.find((plan) => plan.role === 'tenant_core/default');
  if (!defaultPlan?.shardId) {
    throw new Error('control_bootstrap_default_shard_missing');
  }
  const identity = initialDefaultRouteIdentity(environmentId, tenantId);
  return [
    `INSERT INTO control_tenant_allocations (
       allocation_id, environment_id, allocation_kind, tenant_id, account_key,
       data_role, residency_partition, shard_id, route_generation,
       reservation_state, idempotency_key, reserved_until,
       created_at, committed_at, updated_at
     ) SELECT
       ${sqlString(identity.allocationId)}, ${sqlString(environmentId)},
       'tenant_default', ${sqlString(tenantId)}, NULL,
       'tenant_core/default', 'default', ${sqlString(defaultPlan.shardId)}, 1,
       'committed', ${sqlString(identity.idempotencyKey)}, ${now},
       ${now}, ${now}, ${now}
     WHERE NOT EXISTS (
       SELECT 1 FROM control_tenant_allocations existing
        WHERE existing.environment_id = ${sqlString(environmentId)}
          AND existing.allocation_kind = 'tenant_default'
          AND existing.tenant_id = ${sqlString(tenantId)}
          AND existing.reservation_state IN ('reserved', 'committed')
     )
     AND EXISTS (
       SELECT 1 FROM control_tenant_shard_assignments assignment
        WHERE assignment.environment_id = ${sqlString(environmentId)}
          AND assignment.record_kind = 'shard_assignment'
          AND assignment.tenant_id = ${sqlString(tenantId)}
          AND assignment.data_role = 'tenant_core/default'
          AND assignment.residency_partition = 'default'
          AND assignment.shard_id = ${sqlString(defaultPlan.shardId)}
          AND assignment.state = 'active'
     );`,
    `UPDATE control_tenant_shards
        SET allocated_account_count = (
              SELECT COUNT(*)
                FROM control_tenant_allocations allocation
               WHERE allocation.environment_id = control_tenant_shards.environment_id
                 AND allocation.shard_id = control_tenant_shards.shard_id
                 AND allocation.reservation_state IN ('reserved', 'committed')
            ),
            updated_at = ${now}
      WHERE shard_id = ${sqlString(defaultPlan.shardId)}
        AND environment_id = ${sqlString(environmentId)};`,
  ].join('\n');
}

export async function buildInitialControlTopologyRegistration(input: {
  environmentId: string;
  tenantId: string;
  lock: AuthrimLock;
  release: ReleaseMigrationManifest;
  releaseDraft?: boolean;
  automaticProvisioning?: boolean;
  placementPolicy: 'shared_pool' | 'tenant_exclusive';
  now?: number;
}): Promise<{
  plans: InitialControlPlaneResourcePlan[];
  ownershipFingerprint: string;
  manifestDigest: string;
  sql: string;
}> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('control_bootstrap_time_invalid');
  const tenantId = input.tenantId.trim();
  if (!isValidTenantId(tenantId)) throw new Error('control_bootstrap_tenant_id_invalid');
  const plans = buildInitialControlPlaneResourcePlans({
    env: input.environmentId,
    lock: input.lock,
    release: input.release,
    releaseDraft: input.releaseDraft,
  });
  const ownershipFingerprint = await calculateControlBootstrapOwnershipFingerprint(
    plans.map(
      (plan): ControlBootstrapOwnershipResource => ({
        role: plan.role,
        desiredResourceId: plan.desiredResourceId,
        providerDatabaseId: plan.databaseId,
        providerName: plan.databaseName,
        ownershipFingerprint: plan.ownershipFingerprint,
        bindingRef: plan.binding,
        manifestDigest: plan.manifestDigest,
      })
    )
  );
  const manifestDigest = plans[0]!.manifestDigest;
  const handoffJson = JSON.stringify({
    ownershipFingerprint,
    releaseManifestDigest: manifestDigest,
    observedDeploymentId: null,
    observedVersionId: null,
    verificationErrorCode: null,
    verifiedAt: null,
    acceptedAt: null,
    updatedAt: now,
  });
  const sql = [
    `INSERT INTO control_tenant_shard_assignments (
       environment_id, record_kind, tenant_id, data_role, residency_partition,
       shard_id, assignment_generation, state, isolation_policy, residency_policy_id,
       source_operation_id, idempotency_key, activated_at, created_at, updated_at
     ) SELECT
       ${sqlString(input.environmentId)}, 'placement_policy', ${sqlString(tenantId)},
       '__policy__', 'default', '__policy__', 1, 'active',
       ${sqlString(input.placementPolicy)}, 'builtin:residency:default',
       ${sqlString(plans.find((plan) => plan.role === 'tenant_core/default')!.operationId)},
       ${sqlString(`bootstrap:placement:${tenantId}:v1`)}, ${now}, ${now}, ${now}
     WHERE NOT EXISTS (
       SELECT 1 FROM control_tenant_shard_assignments existing
        WHERE existing.environment_id = ${sqlString(input.environmentId)}
          AND existing.record_kind = 'placement_policy'
          AND existing.tenant_id = ${sqlString(tenantId)}
     );`,
    ...plans.flatMap((plan) => [
      operationSql(plan, input.environmentId, now, input.automaticProvisioning === true),
      resourceSql(plan, input.environmentId, tenantId, input.placementPolicy, now),
    ]),
    initialDefaultRouteSql(plans, input.environmentId, tenantId, now),
    `UPDATE control_environments
        SET bootstrap_handoff_state = 'creating',
            bootstrap_handoff_json = ${sqlString(handoffJson)},
            updated_at = ${now}
      WHERE environment_id = ${sqlString(input.environmentId)}
        AND (
          bootstrap_handoff_state IN ('none', 'creating')
          OR (
            bootstrap_handoff_state = 'blocked'
            AND (
              bootstrap_handoff_json LIKE '%"verificationErrorCode":"control\\_bootstrap\\_worker\\_%' ESCAPE '\\'
              OR bootstrap_handoff_json LIKE '%"verificationErrorCode":"control_bootstrap_provider_capability_rejected"%'
            )
          )
        );`,
  ].join('\n\n');
  return { plans, ownershipFingerprint, manifestDigest, sql };
}

interface BootstrapHandoffPayload {
  ownershipFingerprint?: unknown;
  releaseManifestDigest?: unknown;
  observedDeploymentId?: unknown;
  observedVersionId?: unknown;
  verificationErrorCode?: unknown;
  verifiedAt?: unknown;
  acceptedAt?: unknown;
  updatedAt?: unknown;
}

interface BootstrapServiceEvidenceEntry {
  expectedDeploymentId?: unknown;
  expectedVersionId?: unknown;
  expectedSettingsDigest?: unknown;
  observedDeploymentId?: unknown;
  observedVersionId?: unknown;
  observedSettingsDigest?: unknown;
  state?: unknown;
  verificationErrorCode?: unknown;
  observedAt?: unknown;
  updatedAt?: unknown;
}

function parseBootstrapHandoffPayload(raw: string | null | undefined): BootstrapHandoffPayload {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as BootstrapHandoffPayload)
      : {};
  } catch {
    return {};
  }
}

function parseBootstrapServiceEvidenceMap(
  raw: string | null | undefined
): Record<string, BootstrapServiceEvidenceEntry> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const output: Record<string, BootstrapServiceEvidenceEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        output[key] = value as BootstrapServiceEvidenceEntry;
      }
    }
    return output;
  } catch {
    return {};
  }
}

function isRecoverableBootstrapHandoffError(code: unknown): boolean {
  return (
    code === 'control_bootstrap_provider_capability_rejected' ||
    (typeof code === 'string' && code.startsWith('control_bootstrap_worker_'))
  );
}

export async function registerInitialControlTopology(input: {
  environmentId: string;
  tenantId: string;
  controlDatabaseName: string;
  lock: AuthrimLock;
  release: ReleaseMigrationManifest;
  releaseDraft?: boolean;
  automaticProvisioning?: boolean;
  placementPolicy: 'shared_pool' | 'tenant_exclusive';
  now?: number;
  execute?: typeof executeD1Command;
  query?: typeof queryD1Rows;
}): Promise<{ ownershipFingerprint: string; manifestDigest: string }> {
  const plan = await buildInitialControlTopologyRegistration(input);
  const tenantId = input.tenantId.trim();
  const defaultPlan = plan.plans.find((entry) => entry.role === 'tenant_core/default');
  if (!defaultPlan?.shardId) throw new Error('control_bootstrap_default_shard_missing');
  const defaultRouteIdentity = initialDefaultRouteIdentity(input.environmentId, tenantId);
  const tenantExclusive = input.placementPolicy === 'tenant_exclusive';
  const isolationMode = tenantExclusive ? 'dedicated_tenant' : 'shared_pool';
  const isolationModeSql = sqlString(isolationMode);
  const placementSql = sqlString(input.placementPolicy);
  const expectedResourceIdsSql = plan.plans
    .map((entry) => sqlString(entry.desiredResourceId))
    .join(', ');
  const expectedTenantShardIdsSql = plan.plans
    .filter((entry) => entry.shardId !== null)
    .map((entry) => sqlString(entry.shardId!))
    .join(', ');
  const shardOwnershipSql = tenantExclusive
    ? `shard.owner_tenant_id = ${sqlString(tenantId)}
               AND desired.resource_scope = 'tenant'
               AND desired.tenant_id = ${sqlString(tenantId)}`
    : `shard.owner_tenant_id IS NULL
               AND desired.resource_scope = 'platform'
               AND desired.tenant_id IS NULL`;
  const assignmentOwnershipSql = tenantExclusive
    ? 'shard.owner_tenant_id = assignment.tenant_id'
    : 'shard.owner_tenant_id IS NULL';
  const defaultRouteOwnershipSql = tenantExclusive
    ? 'shard.owner_tenant_id = allocation.tenant_id'
    : 'shard.owner_tenant_id IS NULL';
  await (input.execute ?? executeD1Command)(input.controlDatabaseName, plan.sql);
  const rows = await (input.query ?? queryD1Rows)<{
    bootstrap_handoff_state?: string;
    bootstrap_handoff_json?: string | null;
    state?: string;
    ownership_fingerprint?: string;
    release_manifest_digest?: string;
    owner_policy_conflict?: number | string;
    resource_count: number | string;
    migration_count: number | string;
    shard_count: number | string;
    placement_shard_count: number | string;
    placement_policy_count: number | string;
    active_assignment_count: number | string;
    default_route_count?: number | string;
    lookup_count: number | string;
    bucket_count: number | string;
  }>(
    input.controlDatabaseName,
    `SELECT env.bootstrap_handoff_state,
            env.bootstrap_handoff_json,
            CASE WHEN EXISTS (
              SELECT 1 FROM control_tenant_shards shard
               WHERE shard.environment_id = env.environment_id
                 AND shard.shard_id IN (${expectedTenantShardIdsSql})
                 AND (
                   shard.isolation_mode <> ${isolationModeSql}
                   OR ${
                     tenantExclusive
                       ? `COALESCE(shard.owner_tenant_id, '') <> ${sqlString(tenantId)}`
                       : 'shard.owner_tenant_id IS NOT NULL'
                   }
                 )
            ) OR EXISTS (
              SELECT 1 FROM control_tenant_shard_assignments policy
               WHERE policy.environment_id = env.environment_id
                 AND policy.record_kind = 'placement_policy'
                 AND policy.tenant_id = ${sqlString(tenantId)}
                 AND policy.isolation_policy <> ${placementSql}
            ) THEN 1 ELSE 0 END AS owner_policy_conflict,
            (SELECT COUNT(*) FROM control_resources desired
              WHERE desired.environment_id = env.environment_id
                AND desired.resource_class = 'managed'
                AND desired.resource_kind = 'd1'
                AND desired.resource_id IN (${expectedResourceIdsSql})
                AND desired.migration_manifest_digest = ${sqlString(plan.manifestDigest)})
              AS resource_count,
            (SELECT COUNT(*) FROM control_resources desired
              WHERE desired.environment_id = env.environment_id
                AND desired.resource_class = 'managed'
                AND desired.resource_kind = 'd1'
                AND desired.resource_id IN (${expectedResourceIdsSql})
                AND desired.migration_state = 'ready'
                AND desired.migration_manifest_digest = ${sqlString(plan.manifestDigest)})
              AS migration_count,
            (SELECT COUNT(*) FROM control_tenant_shards shard
              JOIN control_resources desired
                ON desired.resource_id = shard.desired_resource_id
             WHERE shard.environment_id = env.environment_id
               AND desired.resource_id IN (${expectedResourceIdsSql})) AS shard_count,
            (SELECT COUNT(*) FROM control_tenant_shards shard
              JOIN control_resources desired
                ON desired.resource_id = shard.desired_resource_id
               AND desired.environment_id = shard.environment_id
             WHERE shard.environment_id = env.environment_id
               AND desired.resource_id IN (${expectedResourceIdsSql})
               AND shard.isolation_mode = ${isolationModeSql}
               AND ${shardOwnershipSql}) AS placement_shard_count,
            (SELECT COUNT(*) FROM control_tenant_shard_assignments policy
             WHERE policy.environment_id = env.environment_id
               AND policy.record_kind = 'placement_policy'
               AND policy.tenant_id = ${sqlString(tenantId)}
               AND policy.isolation_policy = ${placementSql}
               AND policy.state = 'active') AS placement_policy_count,
            (SELECT COUNT(*) FROM control_tenant_shard_assignments assignment
              JOIN control_tenant_shards shard
                ON shard.environment_id = assignment.environment_id
               AND shard.shard_id = assignment.shard_id
             WHERE assignment.environment_id = env.environment_id
               AND assignment.record_kind = 'shard_assignment'
               AND assignment.tenant_id = ${sqlString(tenantId)}
               AND assignment.state = 'active'
               AND assignment.is_write_primary = 1
               AND shard.isolation_mode = ${isolationModeSql}
               AND ${assignmentOwnershipSql}
               AND shard.data_role = assignment.data_role
               AND shard.residency_policy_id = assignment.residency_policy_id
               AND shard.residency_partition = assignment.residency_partition)
                AS active_assignment_count,
            (SELECT COUNT(*) FROM control_tenant_allocations allocation
              JOIN control_tenant_shard_assignments assignment
                ON assignment.environment_id = allocation.environment_id
               AND assignment.record_kind = 'shard_assignment'
               AND assignment.tenant_id = allocation.tenant_id
               AND assignment.data_role = 'tenant_core/default'
               AND assignment.residency_partition = allocation.residency_partition
               AND assignment.shard_id = allocation.shard_id
               AND assignment.state = 'active'
               AND assignment.assignment_generation = allocation.route_generation
               AND assignment.source_operation_id = ${sqlString(defaultPlan.operationId)}
              JOIN control_tenant_shards shard
                ON shard.environment_id = allocation.environment_id
               AND shard.shard_id = allocation.shard_id
             WHERE allocation.environment_id = env.environment_id
               AND allocation.allocation_kind = 'tenant_default'
               AND allocation.tenant_id = ${sqlString(tenantId)}
               AND allocation.allocation_id = ${sqlString(defaultRouteIdentity.allocationId)}
               AND allocation.idempotency_key = ${sqlString(defaultRouteIdentity.idempotencyKey)}
               AND allocation.reservation_state = 'committed'
               AND allocation.shard_id = ${sqlString(defaultPlan.shardId)}
               AND allocation.route_generation = 1
               AND shard.generation = allocation.route_generation
               AND shard.data_role = 'tenant_core/default'
               AND shard.residency_policy_id = assignment.residency_policy_id
               AND shard.residency_partition = allocation.residency_partition
               AND shard.isolation_mode = ${isolationModeSql}
               AND ${defaultRouteOwnershipSql}
               AND shard.desired_resource_id = ${sqlString(defaultPlan.desiredResourceId)})
                AS default_route_count,
            (SELECT COUNT(*) FROM control_lookup_shards lookup
              JOIN control_resources desired
                ON desired.resource_id = lookup.desired_resource_id
             WHERE lookup.environment_id = env.environment_id
               AND desired.resource_id IN (${expectedResourceIdsSql})) AS lookup_count,
            (SELECT COUNT(*) FROM control_lookup_bucket_assignments assignment
             WHERE assignment.environment_id = env.environment_id) AS bucket_count
       FROM control_environments env
      WHERE env.environment_id = ${sqlString(input.environmentId)}`
  );
  const row = rows[0];
  const count = (value: number | string | undefined) => Number(value ?? 0);
  if (count(row?.owner_policy_conflict) === 1) {
    throw new Error('control_tenant_shard_owner_policy_invalid');
  }
  const handoffPayload = parseBootstrapHandoffPayload(row?.bootstrap_handoff_json);
  const handoffState = row?.bootstrap_handoff_state ?? row?.state;
  const reflectedOwnershipFingerprint =
    handoffPayload.ownershipFingerprint ?? row?.ownership_fingerprint;
  const reflectedManifestDigest =
    handoffPayload.releaseManifestDigest ?? row?.release_manifest_digest;
  if (
    !row ||
    !handoffState ||
    !['creating', 'pending_verification'].includes(handoffState) ||
    reflectedOwnershipFingerprint !== plan.ownershipFingerprint ||
    reflectedManifestDigest !== plan.manifestDigest ||
    count(row.resource_count) !== 4 ||
    count(row.migration_count) !== 4 ||
    count(row.shard_count) !== 3 ||
    count(row.placement_shard_count) !== 3 ||
    count(row.placement_policy_count) !== 1 ||
    count(row.active_assignment_count) !== 3 ||
    count(row.default_route_count) !== 1 ||
    count(row.lookup_count) !== 1 ||
    count(row.bucket_count) !== LOOKUP_VIRTUAL_BUCKET_COUNT
  ) {
    throw new Error('control_bootstrap_topology_registration_mismatch');
  }
  return {
    ownershipFingerprint: plan.ownershipFingerprint,
    manifestDigest: plan.manifestDigest,
  };
}

function activeWorkerDeployment(deployments: readonly CloudflareWorkerDeployment[]): {
  deploymentId: string;
  versionId: string;
} {
  const candidates = deployments
    .map((deployment) => {
      const version =
        deployment.versions.length === 1 && deployment.versions[0]?.percentage === 100
          ? deployment.versions[0]
          : null;
      const createdAt = Date.parse(deployment.created_on);
      if (!deployment.id || !version?.version_id || !Number.isFinite(createdAt)) return null;
      return { deploymentId: deployment.id, versionId: version.version_id, createdAt };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
    .sort(
      (left, right) =>
        right.createdAt - left.createdAt || right.deploymentId.localeCompare(left.deploymentId)
    );
  if (!candidates[0]) throw new Error('control_bootstrap_worker_deployment_missing');
  if (candidates[1]?.createdAt === candidates[0].createdAt) {
    throw new Error('control_bootstrap_worker_deployment_ambiguous');
  }
  return candidates[0];
}

function isSecretOnlyWorkerVersionAdvance(input: {
  deployments: readonly CloudflareWorkerDeployment[];
  expectedVersionId: string;
  activeVersionId: string;
}): boolean {
  const versions = input.deployments
    .flatMap((deployment) => {
      const version =
        deployment.versions.length === 1 && deployment.versions[0]?.percentage === 100
          ? deployment.versions[0]
          : null;
      const createdAt = Date.parse(deployment.created_on);
      if (!version?.version_id || !Number.isFinite(createdAt)) return [];
      return [
        {
          versionId: version.version_id,
          createdAt,
          triggeredBy: deployment.annotations?.['workers/triggered_by'],
        },
      ];
    })
    .sort((left, right) => left.createdAt - right.createdAt);
  const expectedIndex = versions.findIndex(
    (version) => version.versionId === input.expectedVersionId
  );
  const activeIndex = versions.findIndex((version) => version.versionId === input.activeVersionId);
  return (
    expectedIndex >= 0 &&
    activeIndex > expectedIndex &&
    versions
      .slice(expectedIndex + 1, activeIndex + 1)
      .every((version) => version.triggeredBy === 'secret')
  );
}

function workerDeploymentIdentity(
  workerScriptName: string,
  deploymentId: string,
  versionId: string
) {
  return `${workerScriptName}\0${deploymentId}\0${versionId}`;
}

export function workerVersionIdentity(workerScriptName: string, versionId: string): string {
  return `${workerScriptName}\0${versionId}`;
}

export async function listInitialBootstrapReconciledWorkerVersions(input: {
  environmentId: string;
  controlDatabaseName: string;
  query?: typeof queryD1Rows;
}): Promise<Set<string>> {
  const query = input.query ?? queryD1Rows;
  const rows = await query<{
    worker_script_name: string;
    patch_result_version_id: string;
  }>(
    input.controlDatabaseName,
    `SELECT DISTINCT service_name AS worker_script_name, patch_result_version_id
       FROM control_operation_targets
      WHERE environment_id = ${sqlString(input.environmentId)}
        AND target_kind = 'service_binding_reconciliation'
        AND operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
        AND status IN ('settings_patched', 'smoke_verifying', 'stabilizing', 'succeeded')
        AND service_name IS NOT NULL
        AND patch_result_version_id IS NOT NULL`
  );
  return new Set(
    rows.map((row) => workerVersionIdentity(row.worker_script_name, row.patch_result_version_id))
  );
}

export async function recordInitialBootstrapWorkerEvidence(input: {
  environmentId: string;
  controlDatabaseName: string;
  deployments: readonly DeployResult[];
  allowSecretTriggeredVersionAdvanceFor?: readonly string[];
  now?: number;
  accountId?: string;
  token?: string;
  createClient?: (
    accountId: string,
    token: string
  ) => Pick<CloudflareControlApiClient, 'getWorkerSettings' | 'listWorkerDeployments'>;
  createOperatorClient?: typeof createSetupOperatorD1Client;
  execute?: typeof executeD1Command;
  query?: typeof queryD1Rows;
}): Promise<{ workerCount: number; controlDeploymentId: string; controlVersionId: string }> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('control_bootstrap_time_invalid');
  const accountId = input.accountId?.trim() || (await getAccountId());
  if (!accountId) {
    throw new Error('control_bootstrap_worker_read_credentials_missing');
  }
  const explicitToken = input.token?.trim();
  let client: Pick<CloudflareControlApiClient, 'getWorkerSettings' | 'listWorkerDeployments'>;
  if (input.createClient || explicitToken) {
    const operatorToken = explicitToken || (await getCloudflareApiToken())?.token;
    if (!operatorToken) throw new Error('control_bootstrap_worker_read_credentials_missing');
    client = input.createClient
      ? input.createClient(accountId, operatorToken)
      : new CloudflareControlApiClient({ accountId, tokens: { workers: operatorToken } });
  } else {
    // Post-deploy evidence is a Setup/operator operation. Never borrow the Control Worker's
    // CLOUDFLARE_WORKERS_API_TOKEN child secret for it; Web Setup must stay on Wrangler OAuth and
    // receive the same account-pinned refresh behavior as the other Setup operator operations.
    client = await (input.createOperatorClient ?? createSetupOperatorD1Client)({
      expectedAccountId: accountId,
    });
  }
  const query = input.query ?? queryD1Rows;
  const inventory = await query<{ worker_script_name: string }>(
    input.controlDatabaseName,
    `SELECT service_name AS worker_script_name
       FROM control_service_inventory
      WHERE environment_id = ${sqlString(input.environmentId)}
        AND record_kind = 'service'
        AND status = 'active'
        AND service_name IS NOT NULL
      ORDER BY service_name`
  );
  if (inventory.length === 0) throw new Error('control_bootstrap_worker_inventory_missing');
  const reconciledDeployments = new Set(
    (
      await query<{
        worker_script_name: string;
        patch_result_deployment_id: string;
        patch_result_version_id: string;
      }>(
        input.controlDatabaseName,
        `SELECT service_name AS worker_script_name,
                patch_result_deployment_id,
                patch_result_version_id
           FROM control_operation_targets
          WHERE environment_id = ${sqlString(input.environmentId)}
            AND target_kind = 'service_binding_reconciliation'
            AND operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
            AND status = 'succeeded'
            AND service_name IS NOT NULL
            AND patch_result_deployment_id IS NOT NULL
            AND patch_result_version_id IS NOT NULL`
      )
    ).map((row) =>
      workerDeploymentIdentity(
        row.worker_script_name,
        row.patch_result_deployment_id,
        row.patch_result_version_id
      )
    )
  );
  const deploymentByName = new Map<string, DeployResult>();
  for (const deployment of input.deployments) {
    if (!deployment.success && !deployment.trafficCommitted) continue;
    if (deploymentByName.has(deployment.workerName)) {
      throw new Error(`control_bootstrap_worker_deploy_result_duplicate:${deployment.workerName}`);
    }
    deploymentByName.set(deployment.workerName, deployment);
  }
  const evidence = [] as Array<{
    workerScriptName: string;
    deploymentId: string;
    versionId: string;
    settingsDigest: string;
  }>;
  const allowSecretAdvance = new Set(input.allowSecretTriggeredVersionAdvanceFor ?? []);
  for (const row of inventory) {
    const deployed = deploymentByName.get(row.worker_script_name);
    if (!deployed?.cloudflareVersionId) {
      throw new Error(`control_bootstrap_worker_deploy_result_missing:${row.worker_script_name}`);
    }
    const [settings, deployments] = await Promise.all([
      client.getWorkerSettings(row.worker_script_name),
      client.listWorkerDeployments(row.worker_script_name),
    ]);
    const active = activeWorkerDeployment(deployments);
    const isReconciledBindingDeployment = reconciledDeployments.has(
      workerDeploymentIdentity(row.worker_script_name, active.deploymentId, active.versionId)
    );
    if (
      active.versionId !== deployed.cloudflareVersionId &&
      !isReconciledBindingDeployment &&
      (!allowSecretAdvance.has(row.worker_script_name) ||
        !isSecretOnlyWorkerVersionAdvance({
          deployments,
          expectedVersionId: deployed.cloudflareVersionId,
          activeVersionId: active.versionId,
        }))
    ) {
      throw new Error(`control_bootstrap_worker_version_mismatch:${row.worker_script_name}`);
    }
    evidence.push({
      workerScriptName: row.worker_script_name,
      deploymentId: active.deploymentId,
      versionId: active.versionId,
      settingsDigest: await digestCloudflareWorkerSettings(settings),
    });
  }
  const control = evidence.find(
    (entry) => entry.workerScriptName === `${input.environmentId}-ar-control`
  );
  if (!control) throw new Error('control_bootstrap_control_worker_evidence_missing');

  const [currentEnv] = await query<{
    bootstrap_handoff_state: string;
    bootstrap_handoff_json: string;
    bootstrap_service_evidence_json: string;
  }>(
    input.controlDatabaseName,
    `SELECT bootstrap_handoff_state, bootstrap_handoff_json, bootstrap_service_evidence_json
       FROM control_environments
      WHERE environment_id = ${sqlString(input.environmentId)}`
  );
  if (!currentEnv) {
    throw new Error('control_bootstrap_worker_evidence_reflection_mismatch');
  }
  const currentHandoff = parseBootstrapHandoffPayload(currentEnv.bootstrap_handoff_json);
  if (
    currentEnv.bootstrap_handoff_state === 'blocked' &&
    typeof currentHandoff.verificationErrorCode === 'string' &&
    /^control_bootstrap_[a-z0-9_]+$/u.test(currentHandoff.verificationErrorCode) &&
    !isRecoverableBootstrapHandoffError(currentHandoff.verificationErrorCode)
  ) {
    throw new Error(currentHandoff.verificationErrorCode);
  }
  const canUpdateHandoff =
    currentEnv.bootstrap_handoff_state === 'creating' ||
    currentEnv.bootstrap_handoff_state === 'pending_verification' ||
    (currentEnv.bootstrap_handoff_state === 'blocked' &&
      isRecoverableBootstrapHandoffError(currentHandoff.verificationErrorCode));

  const currentServiceEvidence = parseBootstrapServiceEvidenceMap(
    currentEnv.bootstrap_service_evidence_json
  );
  const nextServiceEvidence: Record<string, BootstrapServiceEvidenceEntry> = {
    ...currentServiceEvidence,
  };
  for (const entry of evidence) {
    const existing = currentServiceEvidence[entry.workerScriptName];
    if (
      existing &&
      existing.expectedDeploymentId === entry.deploymentId &&
      existing.expectedVersionId === entry.versionId &&
      existing.expectedSettingsDigest === entry.settingsDigest &&
      (existing.state === 'pending' || existing.state === 'verified')
    ) {
      nextServiceEvidence[entry.workerScriptName] = existing;
    } else {
      nextServiceEvidence[entry.workerScriptName] = {
        expectedDeploymentId: entry.deploymentId,
        expectedVersionId: entry.versionId,
        expectedSettingsDigest: entry.settingsDigest,
        observedDeploymentId: null,
        observedVersionId: null,
        observedSettingsDigest: null,
        state: 'pending',
        verificationErrorCode: null,
        observedAt: null,
        updatedAt: now,
      };
    }
  }
  const nextHandoffJson = JSON.stringify({
    ownershipFingerprint: currentHandoff.ownershipFingerprint ?? null,
    releaseManifestDigest: currentHandoff.releaseManifestDigest ?? null,
    observedDeploymentId: control.deploymentId,
    observedVersionId: control.versionId,
    verificationErrorCode: null,
    verifiedAt: null,
    acceptedAt: null,
    updatedAt: now,
  });
  const nextServiceEvidenceJson = JSON.stringify(nextServiceEvidence);
  const evidencedWorkerScriptsSql = evidence
    .map((entry) => sqlString(entry.workerScriptName))
    .join(', ');

  const recoverablePredeployOperation = `operation.environment_id = ${sqlString(input.environmentId)}
          AND operation.operation_kind = 'provision_shard'
          AND operation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
          AND operation.status = 'blocked'
          AND operation.last_error_code = 'control_worker_settings_request_rejected'
          AND EXISTS (
            SELECT 1 FROM control_operation_targets target
             WHERE target.operation_id = operation.operation_id
               AND target.target_kind = 'service_binding_reconciliation'
               AND target.last_error_code = 'control_worker_settings_request_rejected'
          )
          AND NOT EXISTS (
            SELECT 1 FROM control_operation_targets target
             WHERE target.operation_id = operation.operation_id
               AND target.target_kind = 'service_binding_reconciliation'
               AND (
                 target.status <> 'pending'
                 OR target.expected_source_version_id IS NOT NULL
                 OR target.previous_deployment_id IS NOT NULL
                 OR target.patch_result_version_id IS NOT NULL
                 OR target.patch_result_deployment_id IS NOT NULL
                 OR target.previous_restore_settings_json IS NOT NULL
                 OR target.last_error_code IS NULL
                 OR target.last_error_code <> 'control_worker_settings_request_rejected'
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM control_operation_targets target
             WHERE target.operation_id = operation.operation_id
               AND target.target_kind = 'service_binding_reconciliation'
               AND (
                 target.service_name IS NULL
                 OR target.service_name NOT IN (${evidencedWorkerScriptsSql})
               )
          )`;
  const selectedPredeployOperation = `operation.environment_id = ${sqlString(input.environmentId)}
          AND operation.operation_kind = 'provision_shard'
          AND operation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
          AND operation.status = 'blocked'
          AND operation.last_error_code = 'control_worker_settings_request_rejected'
          AND EXISTS (
            SELECT 1 FROM control_audit_events recovery
             WHERE recovery.event_id =
                   'audit:' || operation.operation_id || ':predeploy-worker-retry'
               AND recovery.environment_id = operation.environment_id
               AND recovery.operation_id = operation.operation_id
               AND recovery.event_type = 'control.bootstrap.predeploy_worker_retry'
               AND recovery.outcome = 'succeeded'
          )`;
  const predeployAuditPayload = JSON.stringify({
    reason_code: 'worker_became_available_after_initial_deploy',
  });
  const recoverPredeployBindings = canUpdateHandoff
    ? `
     INSERT INTO control_audit_events (
       event_id, environment_id, operation_id, event_type, actor_type, actor_id,
       resource_kind, resource_id, outcome, redacted_payload_json, created_at
     )
     SELECT 'audit:' || operation.operation_id || ':predeploy-worker-retry',
            operation.environment_id, operation.operation_id,
            'control.bootstrap.predeploy_worker_retry', 'setup', 'setup:deploy',
            'worker_binding', operation.operation_id, 'succeeded',
            ${sqlString(predeployAuditPayload)}, ${now}
       FROM control_operations operation
      WHERE ${recoverablePredeployOperation}
     ON CONFLICT(event_id) DO NOTHING;

     UPDATE control_tenant_shards
        SET status = 'ready', updated_at = ${now}
      WHERE status = 'failed'
        AND desired_resource_id IN (
          SELECT resource.resource_id
            FROM control_resources resource
            JOIN control_operations operation
              ON (operation.operation_id = resource.migration_operation_id
                  OR operation.operation_id = resource.origin_operation_id)
           WHERE ${selectedPredeployOperation}
             AND resource.migration_state = 'ready'
        );

     UPDATE control_operation_targets
        SET status = 'running', last_error_code = NULL, last_error_redacted = NULL,
            next_attempt_at = NULL, updated_at = ${now}
      WHERE target_kind = 'step' AND target_key = 'reconcile_worker_bindings'
        AND status = 'blocked'
        AND operation_id IN (
          SELECT operation.operation_id FROM control_operations operation
           WHERE ${selectedPredeployOperation}
        );

     UPDATE control_operation_targets
        SET last_error_code = NULL, updated_at = ${now}
      WHERE target_kind = 'service_binding_reconciliation'
        AND status = 'pending'
        AND operation_id IN (
          SELECT operation.operation_id FROM control_operations operation
           WHERE ${selectedPredeployOperation}
        );

     UPDATE control_operations
        SET status = 'running', last_error_code = NULL, last_error_redacted = NULL,
            next_attempt_at = NULL, lock_owner = NULL, lock_expires_at = NULL, updated_at = ${now}
      WHERE operation_id IN (
        SELECT operation.operation_id FROM control_operations operation
         WHERE ${selectedPredeployOperation}
      );`
    : '';
  const execute = input.execute ?? executeD1Command;
  if (canUpdateHandoff) {
    await execute(
      input.controlDatabaseName,
      `UPDATE control_environments
          SET bootstrap_handoff_state = 'pending_verification',
              bootstrap_handoff_json = ${sqlString(nextHandoffJson)},
              bootstrap_service_evidence_json = ${sqlString(nextServiceEvidenceJson)},
              updated_at = ${now}
        WHERE environment_id = ${sqlString(input.environmentId)}
          AND bootstrap_handoff_state = ${sqlString(currentEnv.bootstrap_handoff_state)}
          AND bootstrap_handoff_json = ${sqlString(currentEnv.bootstrap_handoff_json)};${recoverPredeployBindings}`
    );
  }
  const [reflected] = await query<{
    bootstrap_handoff_state: string;
    bootstrap_handoff_json: string;
    bootstrap_service_evidence_json: string;
    expected_count: number | string;
  }>(
    input.controlDatabaseName,
    `SELECT env.bootstrap_handoff_state,
            env.bootstrap_handoff_json,
            env.bootstrap_service_evidence_json,
            (SELECT COUNT(*) FROM control_service_inventory inventory
              WHERE inventory.environment_id = env.environment_id
                AND inventory.record_kind = 'service'
                AND inventory.status = 'active') AS expected_count
       FROM control_environments env
      WHERE env.environment_id = ${sqlString(input.environmentId)}`
  );
  const reflectedHandoff = parseBootstrapHandoffPayload(reflected?.bootstrap_handoff_json);
  if (
    reflected?.bootstrap_handoff_state === 'blocked' &&
    typeof reflectedHandoff.verificationErrorCode === 'string' &&
    /^control_bootstrap_[a-z0-9_]+$/u.test(reflectedHandoff.verificationErrorCode)
  ) {
    throw new Error(reflectedHandoff.verificationErrorCode);
  }
  const reflectedEvidenceMap = parseBootstrapServiceEvidenceMap(
    reflected?.bootstrap_service_evidence_json
  );
  const reflectedEvidenceKeys = Object.keys(reflectedEvidenceMap);
  const exactCount = evidence.filter((entry) => {
    const candidate = reflectedEvidenceMap[entry.workerScriptName];
    return (
      candidate !== undefined &&
      candidate.expectedDeploymentId === entry.deploymentId &&
      candidate.expectedVersionId === entry.versionId &&
      candidate.expectedSettingsDigest === entry.settingsDigest &&
      (candidate.state === 'pending' || candidate.state === 'verified')
    );
  }).length;
  if (
    !reflected ||
    !['pending_verification', 'accepted'].includes(reflected.bootstrap_handoff_state) ||
    reflectedHandoff.observedDeploymentId !== control.deploymentId ||
    reflectedHandoff.observedVersionId !== control.versionId ||
    Number(reflected.expected_count) !== evidence.length ||
    exactCount !== evidence.length ||
    reflectedEvidenceKeys.length !== evidence.length
  ) {
    throw new Error('control_bootstrap_worker_evidence_reflection_mismatch');
  }
  return {
    workerCount: evidence.length,
    controlDeploymentId: control.deploymentId,
    controlVersionId: control.versionId,
  };
}

export async function isInitialBootstrapHandoffAccepted(input: {
  environmentId: string;
  controlDatabaseName: string;
  query?: typeof queryD1Rows;
}): Promise<boolean> {
  const query = input.query ?? queryD1Rows;
  const [row] = await query<{ bootstrap_handoff_state?: string; state?: string }>(
    input.controlDatabaseName,
    `SELECT bootstrap_handoff_state
       FROM control_environments
      WHERE environment_id = ${sqlString(input.environmentId)}`
  );
  return (row?.bootstrap_handoff_state ?? row?.state) === 'accepted';
}

export async function requestInitialBootstrapAcceleration(input: {
  apiBaseUrl: string;
  environmentId: string;
  keysDir: string;
  activeSlot: 'A' | 'B';
  activeKeyId: string;
  fetch?: typeof fetch;
}): Promise<'accepted' | 'inactive'> {
  const privateJwk = JSON.parse(
    await readFile(
      join(
        input.keysDir,
        `smoke_rpc_signing_jwk_slot_${input.activeSlot.toLowerCase()}.private.jwk.json`
      ),
      'utf8'
    )
  ) as Record<string, unknown>;
  const proof = await signBootstrapAcceleratorProof({
    environmentId: input.environmentId,
    jti: `setup-${randomBytes(18).toString('base64url')}`,
    privateJwk,
    keyId: input.activeKeyId,
  });
  const response = await (input.fetch ?? fetchWithTimeout)(
    `${input.apiBaseUrl.replace(/\/+$/u, '')}/api/internal/control/bootstrap/advance`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${proof}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    }
  );
  if (response.status === 202) return 'accepted';
  if (response.status === 404) return 'inactive';
  const responseErrorCode = response.headers.get('X-Authrim-Error-Code');
  const safeResponseErrorCode =
    responseErrorCode &&
    /^(?:bootstrap|cloudflare|control|runtime)_[a-z0-9_:,-]{1,159}$/u.test(responseErrorCode)
      ? responseErrorCode
      : null;
  throw new Error(
    `control_bootstrap_accelerator_http_${response.status}${safeResponseErrorCode ? `:${safeResponseErrorCode}` : ''}`
  );
}

export async function waitForInitialBootstrapHandoff(input: {
  environmentId: string;
  controlDatabaseName: string;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  pollIntervalMs?: number;
  query?: typeof queryD1Rows;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  onProgress?: (message: string) => void;
  advanceBindings?: () => Promise<unknown>;
  refreshEvidence?: () => Promise<unknown>;
  reconcile?: () => Promise<unknown>;
}): Promise<{ state: 'accepted'; acceptedAt: number }> {
  const timeoutMs = Math.max(1_000, Math.min(input.timeoutMs ?? 5 * 60_000, 30 * 60_000));
  const stallTimeoutMs = Math.max(1_000, Math.min(input.stallTimeoutMs ?? timeoutMs, timeoutMs));
  const pollIntervalMs = Math.max(250, Math.min(input.pollIntervalMs ?? 5_000, 30_000));
  const query = input.query ?? queryD1Rows;
  const sleep =
    input.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const now = input.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let stallDeadline = startedAt + stallTimeoutMs;
  let lastProgressIdentity = '';
  let evidenceProgressIdentity = '';
  let completedBindingCountAwaitingConfirmation: number | null = null;
  while (now() <= deadline) {
    const [row] = await query<{
      bootstrap_handoff_state?: string;
      bootstrap_handoff_json?: string | null;
      bootstrap_service_evidence_json?: string | null;
      state?: string;
      verification_error_code?: string | null;
      accepted_at?: number | string | null;
      total_bindings: number | string;
      pending_bindings: number | string;
      failed_bindings?: number | string;
      failed_binding_error_code?: string | null;
      latest_binding_update?: number | string | null;
      patch_pending_bindings?: number | string;
      patched_bindings?: number | string;
      smoke_verifying_bindings?: number | string;
      stabilizing_bindings?: number | string;
      succeeded_bindings?: number | string;
      total_worker_evidence?: number | string;
      verified_worker_evidence?: number | string;
      latest_worker_evidence_update?: number | string | null;
    }>(
      input.controlDatabaseName,
      `SELECT env.bootstrap_handoff_state,
              env.bootstrap_handoff_json,
              env.bootstrap_service_evidence_json,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\')
                AS total_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status NOT IN ('succeeded', 'blocked', 'rolled_back'))
                AS pending_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status IN ('blocked', 'rolled_back')) AS failed_bindings,
              (SELECT reconciliation.last_error_code
                 FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status IN ('blocked', 'rolled_back')
                ORDER BY reconciliation.updated_at DESC LIMIT 1) AS failed_binding_error_code,
              (SELECT MAX(reconciliation.updated_at)
                 FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\')
                AS latest_binding_update,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status IN ('pending', 'rollback_required'))
                AS patch_pending_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status = 'settings_patched')
                AS patched_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status = 'smoke_verifying')
                AS smoke_verifying_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status = 'stabilizing')
                AS stabilizing_bindings,
              (SELECT COUNT(*) FROM control_operation_targets reconciliation
                WHERE reconciliation.environment_id = env.environment_id
                  AND reconciliation.target_kind = 'service_binding_reconciliation'
                  AND reconciliation.operation_id LIKE 'op\\_bootstrap\\_%' ESCAPE '\\'
                  AND reconciliation.status = 'succeeded')
                AS succeeded_bindings
         FROM control_environments env
        WHERE env.environment_id = ${sqlString(input.environmentId)}`
    );
    const handoffState = row?.bootstrap_handoff_state ?? row?.state;
    if (!row || !handoffState || handoffState === 'none') {
      throw new Error('control_bootstrap_handoff_missing');
    }
    const handoffPayload = parseBootstrapHandoffPayload(row.bootstrap_handoff_json);
    const acceptedAtRaw = handoffPayload.acceptedAt ?? row.accepted_at;
    const verificationErrorCode =
      typeof handoffPayload.verificationErrorCode === 'string'
        ? handoffPayload.verificationErrorCode
        : (row.verification_error_code ?? null);
    if (handoffState === 'accepted') {
      const acceptedAt = Number(acceptedAtRaw);
      if (!Number.isSafeInteger(acceptedAt) || acceptedAt <= 0) {
        throw new Error('control_bootstrap_handoff_acceptance_invalid');
      }
      return { state: 'accepted', acceptedAt };
    }
    if (handoffState === 'blocked') {
      throw new Error(`control_bootstrap_handoff_blocked:${verificationErrorCode ?? 'unknown'}`);
    }
    const evidenceMap = parseBootstrapServiceEvidenceMap(row.bootstrap_service_evidence_json);
    const evidenceEntries = Object.values(evidenceMap);
    const computedTotalEvidence = evidenceEntries.length;
    const computedVerifiedEvidence = evidenceEntries.filter(
      (entry) => entry.state === 'verified'
    ).length;
    const computedLatestEvidenceUpdate = evidenceEntries.reduce<number | null>((latest, entry) => {
      const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : null;
      if (updatedAt === null || !Number.isFinite(updatedAt)) return latest;
      return latest === null || updatedAt > latest ? updatedAt : latest;
    }, null);
    const failedBindings = Math.max(0, Number(row.failed_bindings) || 0);
    if (failedBindings > 0) {
      const safeError = /^control_[a-z0-9_]{1,128}$/u.test(row.failed_binding_error_code ?? '')
        ? row.failed_binding_error_code
        : 'control_worker_binding_reconciliation_failed';
      throw new Error(`control_bootstrap_binding_blocked:${safeError}`);
    }
    const pendingBindings = Math.max(0, Number(row.pending_bindings));
    const queriedTotalBindings = Number(row.total_bindings);
    const totalBindings =
      Number.isFinite(queriedTotalBindings) && queriedTotalBindings >= pendingBindings
        ? queriedTotalBindings
        : pendingBindings;
    const completedBindings = Math.max(0, totalBindings - pendingBindings);
    const patchPendingBindings = Math.max(0, Number(row.patch_pending_bindings) || 0);
    const patchedBindings = Math.max(0, Number(row.patched_bindings) || 0);
    const smokeVerifyingBindings = Math.max(0, Number(row.smoke_verifying_bindings) || 0);
    const stabilizingBindings = Math.max(0, Number(row.stabilizing_bindings) || 0);
    const succeededBindings = Math.max(0, Number(row.succeeded_bindings) || 0);
    const totalWorkerEvidence =
      row.total_worker_evidence !== undefined
        ? Math.max(0, Number(row.total_worker_evidence) || 0)
        : computedTotalEvidence;
    const verifiedWorkerEvidence =
      row.verified_worker_evidence !== undefined
        ? Math.max(0, Number(row.verified_worker_evidence) || 0)
        : computedVerifiedEvidence;
    const latestWorkerEvidenceUpdate =
      row.latest_worker_evidence_update !== undefined
        ? row.latest_worker_evidence_update
        : computedLatestEvidenceUpdate;
    const bindingProgressIdentity = `${totalBindings}:${completedBindings}:${patchPendingBindings}:${patchedBindings}:${smokeVerifyingBindings}:${stabilizingBindings}:${succeededBindings}:${String(
      row.latest_binding_update ?? ''
    )}`;
    const progressIdentity = `${bindingProgressIdentity}:${totalWorkerEvidence}:${verifiedWorkerEvidence}:${String(
      latestWorkerEvidenceUpdate ?? ''
    )}`;
    const progressChanged = progressIdentity !== lastProgressIdentity;
    if (progressChanged) {
      lastProgressIdentity = progressIdentity;
      stallDeadline = Math.min(deadline, now() + stallTimeoutMs);
      input.onProgress?.(
        pendingBindings === 0 && totalBindings > 0 && verifiedWorkerEvidence > 0
          ? `Worker evidence verification: ${verifiedWorkerEvidence}/${totalWorkerEvidence} verified after ${totalBindings}/${totalBindings} bindings`
          : pendingBindings === 0 && totalBindings > 0
            ? `Worker bindings complete: ${totalBindings}/${totalBindings}; confirming stable inventory...`
            : `Worker binding progress: ${patchPendingBindings} awaiting PATCH, ${patchedBindings} PATCHed, ${smokeVerifyingBindings} smoke checking, ${stabilizingBindings} stabilizing, ${succeededBindings} complete (${totalBindings} total)`
      );
    }
    if (!progressChanged && now() > stallDeadline) {
      throw new Error('control_bootstrap_handoff_stalled');
    }
    if (totalBindings === 0 || pendingBindings > 0) {
      // The signed accelerator is only for binding progress. Once bindings are quiescent, avoid
      // starting a second provider-wide handoff verifier in Control while Setup performs the same
      // bounded final verification with its operator credentials.
      await input.advanceBindings?.();
      await sleep(pollIntervalMs);
      continue;
    }
    const bindingsAreQuiescent =
      pendingBindings === 0 &&
      totalBindings > 0 &&
      completedBindingCountAwaitingConfirmation === totalBindings;
    completedBindingCountAwaitingConfirmation =
      pendingBindings === 0 && totalBindings > 0 ? totalBindings : null;
    if (bindingsAreQuiescent) {
      let evidenceRefreshed = false;
      if (evidenceProgressIdentity !== bindingProgressIdentity) {
        await input.refreshEvidence?.();
        evidenceProgressIdentity = bindingProgressIdentity;
        evidenceRefreshed = true;
        input.onProgress?.('Worker binding evidence refreshed; confirming Control acceptance...');
      }
      await input.reconcile?.();
      // Evidence collection reads every Worker deployment and settings document and can
      // legitimately take longer than the binding-progress stall window. A completed refresh is
      // forward progress; repeated reconciliation calls with unchanged durable state are not.
      if (evidenceRefreshed) {
        stallDeadline = Math.min(deadline, now() + stallTimeoutMs);
      }
      await sleep(pollIntervalMs);
      continue;
    }
    await sleep(pollIntervalMs);
  }
  throw new Error('control_bootstrap_handoff_timeout');
}
