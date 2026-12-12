import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { TenantPlacementLookupCutoverCursor } from './tenant-placement-lookup-cutover';

export const TENANT_PLACEMENT_MIGRATION_STEPS = [
  'wait_control',
  'begin_route_cutover',
  'prepare_lookup',
  'prepare_alias',
  'commit_control',
  'publish_registry',
  'activate_alias',
  'activate_lookup',
  'verify_routes',
  'finalize_source',
  'complete',
] as const;

export type TenantPlacementMigrationStep = (typeof TENANT_PLACEMENT_MIGRATION_STEPS)[number];
export type TenantPlacementMigrationJobStatus =
  | 'queued'
  | 'running'
  | 'waiting_retry'
  | 'blocked'
  | 'succeeded'
  | 'canceled';

const JOB_TYPE = 'tenant_placement_migration';
const LEASE_SECONDS = 60;

const VALID_STATUS_TRANSITIONS: Record<
  TenantPlacementMigrationJobStatus,
  readonly TenantPlacementMigrationJobStatus[]
> = {
  queued: ['running', 'blocked', 'canceled'],
  running: ['waiting_retry', 'blocked', 'succeeded', 'canceled'],
  waiting_retry: ['running', 'blocked', 'canceled'],
  blocked: ['running', 'canceled'],
  succeeded: [],
  canceled: [],
};

interface AdminPlacementJobRow {
  id: string;
  environment_id: string | null;
  tenant_id: string;
  control_operation_id: string | null;
  status: TenantPlacementMigrationJobStatus;
  current_step: TenantPlacementMigrationStep | null;
  cursor_json: string | null;
  config: string | null;
  progress: string | null;
  request_hash: string | null;
  idempotency_key: string | null;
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

interface PlacementConfigJson {
  targetIsolationPolicy?: unknown;
  retryBudgetStartedAt?: unknown;
}

interface PlacementProgressJson {
  lookupPreparedRowCount?: unknown;
  lookupActivatedRowCount?: unknown;
  lookupVerifiedRowCount?: unknown;
}

export interface TenantPlacementMigrationJobView {
  operationId: string;
  environmentId: string;
  tenantId: string;
  controlOperationId: string;
  targetIsolationPolicy: 'tenant_exclusive';
  status: TenantPlacementMigrationJobStatus;
  currentStep: TenantPlacementMigrationStep;
  lookupCursor: TenantPlacementLookupCutoverCursor | null;
  lookupPreparedRowCount: number;
  lookupActivatedRowCount: number;
  lookupVerifiedRowCount: number;
  requestHash: string;
  idempotencyKey: string;
  attemptCount: number;
  retryBudgetStartedAt: number;
  nextAttemptAt: number | null;
  lastErrorCode: string | null;
  fencingToken: number;
  requestedBy: string;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export interface TenantPlacementMigrationJobLease {
  job: TenantPlacementMigrationJobView;
  ownerId: string;
  fencingToken: number;
}

function cursor(value: string | null): TenantPlacementLookupCutoverCursor | null {
  if (value === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('tenant_placement_migration_job_cursor_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tenant_placement_migration_job_cursor_invalid');
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== 3 ||
    typeof candidate.rangesDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(candidate.rangesDigest) ||
    !Number.isSafeInteger(candidate.rangeIndex) ||
    Number(candidate.rangeIndex) < 0 ||
    !Number.isSafeInteger(candidate.rowId) ||
    Number(candidate.rowId) < 0
  ) {
    throw new Error('tenant_placement_migration_job_cursor_invalid');
  }
  return candidate as unknown as TenantPlacementLookupCutoverCursor;
}

function parseConfig(
  raw: string | null,
  fallbackNow: number
): {
  targetIsolationPolicy: 'tenant_exclusive';
  retryBudgetStartedAt: number;
} {
  if (!raw) {
    return { targetIsolationPolicy: 'tenant_exclusive', retryBudgetStartedAt: fallbackNow };
  }
  let parsed: PlacementConfigJson;
  try {
    parsed = JSON.parse(raw) as PlacementConfigJson;
  } catch {
    throw new Error('tenant_placement_migration_job_config_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tenant_placement_migration_job_config_invalid');
  }
  if (
    parsed.targetIsolationPolicy !== undefined &&
    parsed.targetIsolationPolicy !== 'tenant_exclusive'
  ) {
    throw new Error('tenant_placement_migration_job_config_invalid');
  }
  const retryBudgetStartedAt =
    parsed.retryBudgetStartedAt === undefined ? fallbackNow : Number(parsed.retryBudgetStartedAt);
  if (!Number.isSafeInteger(retryBudgetStartedAt) || retryBudgetStartedAt < 0) {
    throw new Error('tenant_placement_migration_job_config_invalid');
  }
  return { targetIsolationPolicy: 'tenant_exclusive', retryBudgetStartedAt };
}

function parseProgress(raw: string | null): {
  lookupPreparedRowCount: number;
  lookupActivatedRowCount: number;
  lookupVerifiedRowCount: number;
} {
  if (!raw) {
    return {
      lookupPreparedRowCount: 0,
      lookupActivatedRowCount: 0,
      lookupVerifiedRowCount: 0,
    };
  }
  let parsed: PlacementProgressJson;
  try {
    parsed = JSON.parse(raw) as PlacementProgressJson;
  } catch {
    throw new Error('tenant_placement_migration_job_progress_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('tenant_placement_migration_job_progress_invalid');
  }
  const readCount = (val: unknown): number => {
    if (val === undefined) return 0;
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error('tenant_placement_migration_job_progress_invalid');
    }
    return n;
  };
  return {
    lookupPreparedRowCount: readCount(parsed.lookupPreparedRowCount),
    lookupActivatedRowCount: readCount(parsed.lookupActivatedRowCount),
    lookupVerifiedRowCount: readCount(parsed.lookupVerifiedRowCount),
  };
}

export function assertValidTenantPlacementStepTransition(
  currentStep: TenantPlacementMigrationStep,
  nextStep: TenantPlacementMigrationStep
): void {
  if (currentStep === nextStep) return;
  const currentIdx = TENANT_PLACEMENT_MIGRATION_STEPS.indexOf(currentStep);
  const nextIdx = TENANT_PLACEMENT_MIGRATION_STEPS.indexOf(nextStep);
  if (currentIdx < 0 || nextIdx !== currentIdx + 1) {
    throw new Error('tenant_placement_migration_job_step_transition_invalid');
  }
}

export function assertValidTenantPlacementStatusTransition(
  currentStatus: TenantPlacementMigrationJobStatus,
  nextStatus: TenantPlacementMigrationJobStatus
): void {
  if (currentStatus === nextStatus) return;
  if (!VALID_STATUS_TRANSITIONS[currentStatus]?.includes(nextStatus)) {
    throw new Error('tenant_placement_migration_job_status_transition_invalid');
  }
}

function view(row: AdminPlacementJobRow): TenantPlacementMigrationJobView {
  if (
    !row.environment_id ||
    !row.control_operation_id ||
    !row.current_step ||
    !row.request_hash ||
    !row.idempotency_key
  ) {
    throw new Error('tenant_placement_migration_job_row_invalid');
  }
  const cfg = parseConfig(row.config, Number(row.created_at));
  const prog = parseProgress(row.progress);
  return {
    operationId: row.id,
    environmentId: row.environment_id,
    tenantId: row.tenant_id,
    controlOperationId: row.control_operation_id,
    targetIsolationPolicy: cfg.targetIsolationPolicy,
    status: row.status,
    currentStep: row.current_step,
    lookupCursor: cursor(row.cursor_json),
    lookupPreparedRowCount: prog.lookupPreparedRowCount,
    lookupActivatedRowCount: prog.lookupActivatedRowCount,
    lookupVerifiedRowCount: prog.lookupVerifiedRowCount,
    requestHash: row.request_hash,
    idempotencyKey: row.idempotency_key,
    attemptCount: Number(row.attempt_count),
    retryBudgetStartedAt: cfg.retryBudgetStartedAt,
    nextAttemptAt: row.next_run_at,
    lastErrorCode: row.error_code,
    fencingToken: Number(row.fencing_token),
    requestedBy: row.created_by,
    createdAt: Number(row.created_at),
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: Number(row.updated_at),
  };
}

export class TenantPlacementMigrationJobRepository {
  constructor(private readonly db: DatabaseAdapter) {}

  async get(
    operationId: string,
    environmentId: string
  ): Promise<TenantPlacementMigrationJobView | null> {
    const row = await this.db.queryOne<AdminPlacementJobRow>(
      `SELECT * FROM admin_jobs
        WHERE id = ? AND job_type = ? AND environment_id = ?`,
      [operationId, JOB_TYPE, environmentId]
    );
    return row ? view(row) : null;
  }

  async getActiveByTenant(
    tenantId: string,
    environmentId: string
  ): Promise<TenantPlacementMigrationJobView | null> {
    const row = await this.db.queryOne<AdminPlacementJobRow>(
      `SELECT * FROM admin_jobs
        WHERE job_type = ? AND tenant_id = ? AND environment_id = ? AND active_job_key = 'active'`,
      [JOB_TYPE, tenantId, environmentId]
    );
    return row ? view(row) : null;
  }

  async getByIdempotencyKey(
    idempotencyKey: string,
    environmentId: string
  ): Promise<TenantPlacementMigrationJobView | null> {
    const row = await this.db.queryOne<AdminPlacementJobRow>(
      `SELECT * FROM admin_jobs
        WHERE job_type = ? AND idempotency_key = ? AND environment_id = ?`,
      [JOB_TYPE, idempotencyKey, environmentId]
    );
    return row ? view(row) : null;
  }

  async getLatestByTenant(
    tenantId: string,
    environmentId: string
  ): Promise<TenantPlacementMigrationJobView | null> {
    const row = await this.db.queryOne<AdminPlacementJobRow>(
      `SELECT * FROM admin_jobs
        WHERE job_type = ? AND tenant_id = ? AND environment_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [JOB_TYPE, tenantId, environmentId]
    );
    return row ? view(row) : null;
  }

  async create(input: {
    operationId: string;
    environmentId: string;
    tenantId: string;
    controlOperationId: string;
    requestHash: string;
    idempotencyKey: string;
    requestedBy: string;
    now: number;
  }): Promise<TenantPlacementMigrationJobView> {
    await this.db.execute(
      `INSERT INTO admin_jobs (
         id, tenant_id, tenant_key, environment_id, job_type, status, current_step,
         active_job_key, control_operation_id, idempotency_key, request_hash,
         config, progress, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'queued', 'wait_control', 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.operationId,
        input.tenantId,
        input.tenantId,
        input.environmentId,
        JOB_TYPE,
        input.controlOperationId,
        input.idempotencyKey,
        input.requestHash,
        JSON.stringify({
          targetIsolationPolicy: 'tenant_exclusive',
          retryBudgetStartedAt: input.now,
        }),
        JSON.stringify({
          lookupPreparedRowCount: 0,
          lookupActivatedRowCount: 0,
          lookupVerifiedRowCount: 0,
        }),
        input.requestedBy,
        input.now,
        input.now,
      ]
    );
    const created = await this.get(input.operationId, input.environmentId);
    if (!created) throw new Error('tenant_placement_migration_job_create_failed');
    return created;
  }

  async claimNext(
    environmentId: string,
    ownerId: string,
    now: number
  ): Promise<TenantPlacementMigrationJobLease | null> {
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
    const claimed = await this.db.execute(
      `UPDATE admin_jobs
          SET status = 'running', attempt_count = attempt_count + 1,
              next_run_at = NULL, error_code = NULL,
              lease_owner = ?, lease_expires_at = ?, fencing_token = fencing_token + 1,
              started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ? AND job_type = ? AND environment_id = ?
          AND status IN ('queued', 'waiting_retry', 'running')
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      [ownerId, now + LEASE_SECONDS, now, now, candidate.id, JOB_TYPE, environmentId, now]
    );
    if (claimed.rowsAffected !== 1) return null;
    const job = await this.get(candidate.id, environmentId);
    return job ? { job, ownerId, fencingToken: job.fencingToken } : null;
  }

  async cancel(
    operationId: string,
    environmentId: string,
    now: number
  ): Promise<TenantPlacementMigrationJobView> {
    const result = await this.db.execute(
      `UPDATE admin_jobs
          SET status = 'canceled', active_job_key = NULL, next_run_at = NULL,
              lease_owner = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ?
        WHERE id = ? AND job_type = ? AND environment_id = ?
          AND status IN ('queued', 'running', 'waiting_retry', 'blocked')`,
      [now, now, operationId, JOB_TYPE, environmentId]
    );
    const job = await this.get(operationId, environmentId);
    if (!job || (result.rowsAffected !== 1 && job.status !== 'canceled')) {
      throw new Error('tenant_placement_migration_job_cancel_conflict');
    }
    return job;
  }

  async checkpoint(
    lease: TenantPlacementMigrationJobLease,
    input: {
      currentStep: TenantPlacementMigrationStep;
      nextStep?: TenantPlacementMigrationStep;
      status: TenantPlacementMigrationJobStatus;
      now: number;
      nextAttemptAt?: number | null;
      errorCode?: string | null;
      lookupCursor?: TenantPlacementLookupCutoverCursor | null;
      processedLookupRows?: number;
      lookupCounter?: 'prepared' | 'activated' | 'verified';
    }
  ): Promise<void> {
    const targetStep = input.nextStep ?? input.currentStep;
    assertValidTenantPlacementStepTransition(input.currentStep, targetStep);
    assertValidTenantPlacementStatusTransition('running', input.status);

    const terminal = input.status === 'succeeded' || input.status === 'canceled';
    await this.db.transaction(async (tx) => {
      const current = await tx.queryOne<AdminPlacementJobRow>(
        `SELECT * FROM admin_jobs
          WHERE id = ? AND job_type = ? AND environment_id = ?
            AND status = 'running' AND current_step = ?
            AND lease_owner = ? AND fencing_token = ?`,
        [
          lease.job.operationId,
          JOB_TYPE,
          lease.job.environmentId,
          input.currentStep,
          lease.ownerId,
          lease.fencingToken,
        ]
      );
      if (!current) {
        throw new Error('tenant_placement_migration_job_stale_lease');
      }
      const prog = parseProgress(current.progress);
      const delta = input.processedLookupRows ?? 0;
      const nextProgress = JSON.stringify({
        lookupPreparedRowCount:
          prog.lookupPreparedRowCount + (input.lookupCounter === 'prepared' ? delta : 0),
        lookupActivatedRowCount:
          prog.lookupActivatedRowCount + (input.lookupCounter === 'activated' ? delta : 0),
        lookupVerifiedRowCount:
          prog.lookupVerifiedRowCount + (input.lookupCounter === 'verified' ? delta : 0),
      });
      const nextCursor =
        input.lookupCursor !== undefined
          ? input.lookupCursor
            ? JSON.stringify(input.lookupCursor)
            : null
          : current.cursor_json;
      const result = await tx.execute(
        `UPDATE admin_jobs
            SET status = ?, current_step = ?, next_run_at = ?, error_code = ?,
                cursor_json = ?, progress = ?,
                lease_owner = ?, lease_expires_at = ?,
                active_job_key = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND job_type = ? AND environment_id = ?
            AND status = 'running' AND current_step = ?
            AND lease_owner = ? AND fencing_token = ?`,
        [
          input.status,
          targetStep,
          input.nextAttemptAt ?? null,
          input.errorCode ?? null,
          nextCursor,
          nextProgress,
          input.status === 'running' ? lease.ownerId : null,
          input.status === 'running' ? input.now + LEASE_SECONDS : null,
          terminal ? null : 'active',
          terminal ? input.now : current.completed_at,
          input.now,
          lease.job.operationId,
          JOB_TYPE,
          lease.job.environmentId,
          input.currentStep,
          lease.ownerId,
          lease.fencingToken,
        ]
      );
      if (result.rowsAffected !== 1) {
        throw new Error('tenant_placement_migration_job_stale_lease');
      }
    });
  }
}
