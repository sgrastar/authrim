import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { ControlTenantIsolationPolicy } from '@authrim/ar-lib-core/control-plane';

export const TENANT_PROVISIONING_STEPS = [
  'request_accepted',
  'capacity_check',
  'reserve_default_route',
  'tenant_seed',
  'registry_publish',
  'tenant_smoke',
  'tenant_prepare',
  'lookup_activate',
  'tenant_active',
] as const;

export type TenantProvisioningStep = (typeof TENANT_PROVISIONING_STEPS)[number];
export type TenantProvisioningStatus =
  | 'queued'
  | 'running'
  | 'waiting_retry'
  | 'blocked'
  | 'succeeded'
  | 'canceled';
export type TenantProvisioningKind = 'create' | 'clone';

const JOB_TYPE = 'tenant_provisioning';
const TENANT_PROVISIONING_LEASE_SECONDS = 60;

interface AdminProvisioningJobRow {
  id: string;
  environment_id: string | null;
  tenant_id: string;
  status: TenantProvisioningStatus;
  current_step: TenantProvisioningStep | null;
  request_hash: string | null;
  idempotency_key: string | null;
  config: string | null;
  result: string | null;
  steps_json: string | null;
  attempt_count: number;
  next_run_at: number | null;
  error_code: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  fencing_token: number;
  created_by: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

interface StoredStepJson {
  step_key: TenantProvisioningStep;
  display_order: number;
  status: 'queued' | 'running' | 'waiting_retry' | 'blocked' | 'succeeded' | 'skipped';
  attempt_count: number;
  next_attempt_at: number | null;
  last_error_code: string | null;
  observed_resource_id: string | null;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

interface StoredConfigJson {
  tenantCode: string;
  tenantName: string;
  tenantDescription: string | null;
  operationKind?: TenantProvisioningKind;
  sourceTenantId?: string | null;
  preparationPayload?: Record<string, unknown> | null;
  serviceFlows?: Record<string, unknown> | null;
  residencyPolicyId: string;
  residencyPartition: string;
  isolationPolicy?: ControlTenantIsolationPolicy;
  retryBudgetStartedAt?: number;
}

interface StoredResultJson {
  retryBudgetStartedAt?: number;
  capacityOperationIds?: Record<string, unknown>;
  defaultRouteAllocation?: Record<string, unknown> | null;
  preparationResult?: Record<string, unknown> | null;
  seedSubstep?: number | null;
}

export interface TenantProvisioningOperationView {
  operationId: string;
  environmentId: string;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantDescription: string | null;
  operationKind: TenantProvisioningKind;
  sourceTenantId: string | null;
  preparationPayload: Record<string, unknown> | null;
  serviceFlows?: Record<string, unknown> | null;
  preparationResult: Record<string, unknown> | null;
  seedSubstep?: number;
  residencyPolicyId: string;
  residencyPartition: string;
  isolationPolicy: ControlTenantIsolationPolicy;
  requestHash: string;
  idempotencyKey: string;
  status: TenantProvisioningStatus;
  currentStep: TenantProvisioningStep;
  capacityOperationIds: Record<string, string>;
  defaultRouteAllocation: Record<string, unknown> | null;
  attemptCount: number;
  retryBudgetStartedAt: number;
  nextAttemptAt: number | null;
  lastErrorCode: string | null;
  fencingToken: number;
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
  steps: Array<{
    stepKey: TenantProvisioningStep;
    displayOrder: number;
    status: StoredStepJson['status'];
    attemptCount: number;
    nextAttemptAt: number | null;
    lastErrorCode: string | null;
    observedResourceId: string | null;
    startedAt: number | null;
    completedAt: number | null;
    updatedAt: number;
  }>;
}

export interface TenantProvisioningLease {
  operation: TenantProvisioningOperationView;
  ownerId: string;
  fencingToken: number;
}

function assertOptionalObject(value: unknown, code: string): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  return value as Record<string, unknown>;
}

function parseConfigJson(raw: string | null): StoredConfigJson {
  if (!raw) throw new Error('tenant_provisioning_config_invalid');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('tenant_provisioning_config_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tenant_provisioning_config_invalid');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.tenantCode !== 'string' ||
    typeof obj.tenantName !== 'string' ||
    typeof obj.residencyPolicyId !== 'string' ||
    typeof obj.residencyPartition !== 'string'
  ) {
    throw new Error('tenant_provisioning_config_invalid');
  }
  if (
    obj.isolationPolicy !== undefined &&
    obj.isolationPolicy !== 'tenant_exclusive' &&
    obj.isolationPolicy !== 'shared_pool'
  ) {
    throw new Error('tenant_provisioning_config_invalid');
  }
  return obj as unknown as StoredConfigJson;
}

function parseResultJson(raw: string | null): StoredResultJson {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('tenant_provisioning_result_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tenant_provisioning_result_invalid');
  }
  return parsed;
}

function parseStepsJson(raw: string | null): StoredStepJson[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('tenant_provisioning_steps_invalid');
  }
  if (!Array.isArray(parsed)) throw new Error('tenant_provisioning_steps_invalid');
  return [...(parsed as StoredStepJson[])].sort((a, b) => a.display_order - b.display_order);
}

function buildInitialSteps(now: number): StoredStepJson[] {
  return TENANT_PROVISIONING_STEPS.map((stepKey, idx) => ({
    step_key: stepKey,
    display_order: idx * 10,
    status: stepKey === 'request_accepted' ? 'succeeded' : 'queued',
    attempt_count: 0,
    next_attempt_at: null,
    last_error_code: null,
    observed_resource_id: null,
    started_at: null,
    completed_at: stepKey === 'request_accepted' ? now : null,
    updated_at: now,
  }));
}

function operation(row: AdminProvisioningJobRow): TenantProvisioningOperationView {
  if (!row.environment_id || !row.current_step || !row.request_hash || !row.idempotency_key) {
    throw new Error('tenant_provisioning_operation_row_invalid');
  }
  const cfg = parseConfigJson(row.config);
  const res = parseResultJson(row.result);
  const steps = parseStepsJson(row.steps_json);
  const rawCapacity = res.capacityOperationIds ?? {};
  if (typeof rawCapacity !== 'object' || Array.isArray(rawCapacity)) {
    throw new Error('tenant_provisioning_capacity_state_invalid');
  }
  const capacityOperationIds = Object.fromEntries(
    Object.entries(rawCapacity).map(([key, value]) => {
      if (typeof value !== 'string') {
        throw new Error('tenant_provisioning_capacity_state_invalid');
      }
      return [key, value];
    })
  );
  const retryBudgetStartedAt = Number(
    res.retryBudgetStartedAt ?? cfg.retryBudgetStartedAt ?? row.created_at
  );
  return {
    operationId: row.id,
    environmentId: row.environment_id,
    tenantId: row.tenant_id,
    tenantCode: cfg.tenantCode,
    tenantName: cfg.tenantName,
    tenantDescription: cfg.tenantDescription ?? null,
    operationKind: cfg.operationKind ?? 'create',
    sourceTenantId: cfg.sourceTenantId ?? null,
    serviceFlows: assertOptionalObject(
      cfg.serviceFlows,
      'tenant_provisioning_service_flows_invalid'
    ),
    preparationPayload: assertOptionalObject(
      cfg.preparationPayload,
      'tenant_provisioning_preparation_payload_invalid'
    ),
    preparationResult: assertOptionalObject(
      res.preparationResult,
      'tenant_provisioning_preparation_result_invalid'
    ),
    ...(typeof res.seedSubstep === 'number' &&
    Number.isSafeInteger(res.seedSubstep) &&
    res.seedSubstep >= 0
      ? { seedSubstep: res.seedSubstep }
      : {}),
    residencyPolicyId: cfg.residencyPolicyId,
    residencyPartition: cfg.residencyPartition,
    isolationPolicy: cfg.isolationPolicy ?? 'tenant_exclusive',
    requestHash: row.request_hash,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    currentStep: row.current_step,
    capacityOperationIds,
    defaultRouteAllocation: assertOptionalObject(
      res.defaultRouteAllocation,
      'tenant_provisioning_default_route_invalid'
    ),
    attemptCount: Number(row.attempt_count),
    retryBudgetStartedAt,
    nextAttemptAt: row.next_run_at,
    lastErrorCode: row.error_code,
    fencingToken: Number(row.fencing_token),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: Number(row.updated_at),
    steps: steps.map((step) => ({
      stepKey: step.step_key,
      displayOrder: step.display_order,
      status: step.status,
      attemptCount: Number(step.attempt_count),
      nextAttemptAt: step.next_attempt_at,
      lastErrorCode: step.last_error_code,
      observedResourceId: step.observed_resource_id,
      startedAt: step.started_at,
      completedAt: step.completed_at,
      updatedAt: Number(step.updated_at),
    })),
  };
}

export class TenantProvisioningOperationRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async get(
    operationId: string,
    environmentId: string
  ): Promise<TenantProvisioningOperationView | null> {
    const row = await this.db.queryOne<AdminProvisioningJobRow>(
      `SELECT * FROM admin_jobs
        WHERE id = ? AND job_type = ? AND environment_id = ?`,
      [operationId, JOB_TYPE, environmentId]
    );
    return row ? operation(row) : null;
  }

  async getByTenant(
    tenantId: string,
    environmentId: string
  ): Promise<TenantProvisioningOperationView | null> {
    const row = await this.db.queryOne<AdminProvisioningJobRow>(
      `SELECT * FROM admin_jobs
        WHERE job_type = ? AND tenant_id = ? AND environment_id = ?`,
      [JOB_TYPE, tenantId, environmentId]
    );
    return row ? operation(row) : null;
  }

  async create(input: {
    operationId: string;
    environmentId: string;
    tenantId: string;
    tenantCode: string;
    tenantName: string;
    tenantDescription: string | null;
    operationKind?: TenantProvisioningKind;
    sourceTenantId?: string | null;
    preparationPayload?: Record<string, unknown> | null;
    serviceFlows?: Record<string, unknown> | null;
    residencyPolicyId: string;
    residencyPartition: string;
    isolationPolicy: ControlTenantIsolationPolicy;
    requestHash: string;
    idempotencyKey: string;
    createdBy: string;
    now: number;
  }): Promise<TenantProvisioningOperationView> {
    const configPayload: StoredConfigJson = {
      tenantCode: input.tenantCode,
      tenantName: input.tenantName,
      tenantDescription: input.tenantDescription,
      operationKind: input.operationKind ?? 'create',
      sourceTenantId: input.sourceTenantId ?? null,
      preparationPayload: input.preparationPayload ?? null,
      ...(input.serviceFlows ? { serviceFlows: input.serviceFlows } : {}),
      residencyPolicyId: input.residencyPolicyId,
      residencyPartition: input.residencyPartition,
      isolationPolicy: input.isolationPolicy ?? 'tenant_exclusive',
      retryBudgetStartedAt: input.now,
    };
    const resultPayload: StoredResultJson = {
      retryBudgetStartedAt: input.now,
      capacityOperationIds: {},
      defaultRouteAllocation: null,
      preparationResult: null,
    };
    const stepsPayload = buildInitialSteps(input.now);

    await this.db.execute(
      `INSERT INTO admin_jobs (
         id, tenant_id, tenant_key, environment_id, job_type, status, current_step,
         idempotency_key, request_hash, config, result, steps_json,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'queued', 'request_accepted', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.operationId,
        input.tenantId,
        input.tenantId,
        input.environmentId,
        JOB_TYPE,
        input.idempotencyKey,
        input.requestHash,
        JSON.stringify(configPayload),
        JSON.stringify(resultPayload),
        JSON.stringify(stepsPayload),
        input.createdBy,
        input.now,
        input.now,
      ]
    );
    const created = await this.get(input.operationId, input.environmentId);
    if (!created) throw new Error('tenant_provisioning_operation_create_failed');
    return created;
  }

  async claimNext(
    environmentId: string,
    ownerId: string,
    now: number
  ): Promise<TenantProvisioningLease | null> {
    const candidate = await this.db.queryOne<{ id: string }>(
      `SELECT id FROM admin_jobs
        WHERE job_type = ? AND environment_id = ?
          AND status IN ('queued', 'waiting_retry', 'running')
          AND (next_run_at IS NULL OR next_run_at <= ?)
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
        ORDER BY created_at, id LIMIT 1`,
      [JOB_TYPE, environmentId, now, now]
    );
    if (!candidate) return null;
    const updated = await this.db.execute(
      `UPDATE admin_jobs
          SET status = 'running', attempt_count = attempt_count + 1,
              next_run_at = NULL, error_code = NULL,
              lease_owner = ?, lease_expires_at = ?, fencing_token = fencing_token + 1,
              started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ? AND job_type = ? AND environment_id = ?
          AND status IN ('queued', 'waiting_retry', 'running')
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      [
        ownerId,
        now + TENANT_PROVISIONING_LEASE_SECONDS,
        now,
        now,
        candidate.id,
        JOB_TYPE,
        environmentId,
        now,
      ]
    );
    if (updated.rowsAffected !== 1) return null;
    const claimed = await this.get(candidate.id, environmentId);
    if (!claimed) return null;
    return { operation: claimed, ownerId, fencingToken: claimed.fencingToken };
  }

  async checkpoint(
    lease: TenantProvisioningLease,
    input: {
      step: TenantProvisioningStep;
      nextStep?: TenantProvisioningStep;
      stepStatus: StoredStepJson['status'];
      operationStatus: TenantProvisioningStatus;
      now: number;
      nextAttemptAt?: number | null;
      errorCode?: string | null;
      observedResourceId?: string | null;
      preparationResult?: Record<string, unknown>;
      capacityOperationIds?: Record<string, string>;
      defaultRouteAllocation?: Record<string, unknown>;
      seedSubstep?: number | null;
    }
  ): Promise<void> {
    const completed = input.stepStatus === 'succeeded' ? input.now : null;
    const terminal = input.operationStatus === 'succeeded' || input.operationStatus === 'canceled';

    // Notice `config` (including placement policy `isolationPolicy`, `residencyPolicyId`,
    // `residencyPartition`) is NEVER touched on UPDATE, preserving strict immutability.
    await this.db.transaction(async (tx) => {
      const current = await tx.queryOne<AdminProvisioningJobRow>(
        `SELECT * FROM admin_jobs
          WHERE id = ? AND job_type = ? AND lease_owner = ? AND fencing_token = ?`,
        [lease.operation.operationId, JOB_TYPE, lease.ownerId, lease.fencingToken]
      );
      if (!current) {
        throw new Error('tenant_provisioning_operation_stale_lease');
      }
      const steps = parseStepsJson(current.steps_json);
      let matchedStep = false;
      const nextSteps = steps.map((step) => {
        if (step.step_key !== input.step) return step;
        matchedStep = true;
        return {
          ...step,
          status: input.stepStatus,
          attempt_count: Number(step.attempt_count) + 1,
          next_attempt_at: input.nextAttemptAt ?? null,
          last_error_code: input.errorCode ?? null,
          observed_resource_id: input.observedResourceId ?? null,
          started_at: step.started_at ?? input.now,
          completed_at: completed ?? step.completed_at,
          updated_at: input.now,
        };
      });
      if (!matchedStep) {
        throw new Error('tenant_provisioning_operation_stale_lease');
      }

      const prevResult = parseResultJson(current.result);
      const nextResult: StoredResultJson = {
        ...prevResult,
        ...(input.capacityOperationIds !== undefined
          ? { capacityOperationIds: input.capacityOperationIds }
          : {}),
        ...(input.defaultRouteAllocation !== undefined
          ? { defaultRouteAllocation: input.defaultRouteAllocation }
          : {}),
        ...(input.preparationResult !== undefined
          ? { preparationResult: input.preparationResult }
          : {}),
        ...(input.seedSubstep !== undefined ? { seedSubstep: input.seedSubstep } : {}),
      };

      const updated = await tx.execute(
        `UPDATE admin_jobs
            SET status = ?, current_step = ?, next_run_at = ?, error_code = ?,
                result = ?, steps_json = ?,
                lease_owner = ?, lease_expires_at = ?,
                completed_at = ?, updated_at = ?
          WHERE id = ? AND job_type = ? AND lease_owner = ? AND fencing_token = ?`,
        [
          input.operationStatus,
          input.nextStep ?? input.step,
          input.nextAttemptAt ?? null,
          input.errorCode ?? null,
          JSON.stringify(nextResult),
          JSON.stringify(nextSteps),
          input.operationStatus === 'running' ? lease.ownerId : null,
          input.operationStatus === 'running'
            ? input.now + TENANT_PROVISIONING_LEASE_SECONDS
            : null,
          terminal ? input.now : current.completed_at,
          input.now,
          lease.operation.operationId,
          JOB_TYPE,
          lease.ownerId,
          lease.fencingToken,
        ]
      );
      if (updated.rowsAffected !== 1) {
        throw new Error('tenant_provisioning_operation_stale_lease');
      }
    });
  }

  async retryBlocked(
    operationId: string,
    environmentId: string,
    now: number
  ): Promise<TenantProvisioningOperationView | null> {
    const applied = await this.db.transaction(async (tx) => {
      const current = await tx.queryOne<AdminProvisioningJobRow>(
        `SELECT * FROM admin_jobs
          WHERE id = ? AND job_type = ? AND environment_id = ? AND status = 'blocked'`,
        [operationId, JOB_TYPE, environmentId]
      );
      if (!current || !current.current_step) return false;
      const steps = parseStepsJson(current.steps_json).map((step) =>
        step.step_key === current.current_step
          ? {
              ...step,
              status: 'waiting_retry' as const,
              next_attempt_at: now,
              last_error_code: null,
              updated_at: now,
            }
          : step
      );
      const nextResult: StoredResultJson = {
        ...parseResultJson(current.result),
        retryBudgetStartedAt: now,
      };
      const updated = await tx.execute(
        `UPDATE admin_jobs
            SET status = 'waiting_retry', next_run_at = ?, error_code = NULL,
                result = ?, steps_json = ?,
                lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND job_type = ? AND environment_id = ? AND status = 'blocked'`,
        [
          now,
          JSON.stringify(nextResult),
          JSON.stringify(steps),
          now,
          operationId,
          JOB_TYPE,
          environmentId,
        ]
      );
      return updated.rowsAffected === 1;
    });
    return applied ? this.get(operationId, environmentId) : null;
  }

  /**
   * Cancels a pre-activation operation in one conditional statement: it must still be queued,
   * waiting or blocked (no worker holds it), still at `expectedStep` (the step the caller read),
   * and not at or past Lookup activation, which may already be externally visible. Returns null
   * when nothing was cancelled; the caller must then change nothing.
   */
  async cancel(
    operationId: string,
    environmentId: string,
    now: number,
    expectedStep: TenantProvisioningStep
  ): Promise<TenantProvisioningOperationView | null> {
    const updated = await this.db.execute(
      `UPDATE admin_jobs
          SET status = 'canceled', next_run_at = NULL,
              lease_owner = NULL, lease_expires_at = NULL,
              completed_at = ?, updated_at = ?
        WHERE id = ? AND job_type = ? AND environment_id = ?
          AND status IN ('queued', 'waiting_retry', 'blocked')
          AND current_step = ?
          AND current_step NOT IN ('lookup_activate', 'tenant_active')`,
      [now, now, operationId, JOB_TYPE, environmentId, expectedStep]
    );
    return updated.rowsAffected === 1 ? this.get(operationId, environmentId) : null;
  }
}
