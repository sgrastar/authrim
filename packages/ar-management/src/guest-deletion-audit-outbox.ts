import {
  createAuditLog,
  GuestLifecycleRepository,
  parseGuestDeletionAuditPayload,
  parseGuestDeletionProgress,
  serializeGuestDeletionAuditPayload,
  type GuestDeletionReceiptV2,
  getAdminProxyMetadataFromContext,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import type { Context } from 'hono';

const ORPHAN_TASK_GRACE_SECONDS = 300;
const RECONCILIATION_PAGE_SIZE = 20;
const MAX_RECONCILIATION_PAGES_PER_ADAPTER = 50;
const DEFAULT_RECONCILIATION_BUDGET_MS = 5_000;
const RECONCILIATION_ADAPTER_CURSOR_KEY = 'jobs:guest-deletion-audit:adapter-cursor';

export interface GuestDeletionAuditOutboxRow {
  audit_id: string;
  tenant_id: string;
  user_id: string;
  operation_id: string;
  actor_user_id: string;
  ip_address: string;
  user_agent: string;
  metadata_json: string;
  status: 'pending' | 'retry' | 'succeeded';
  attempt_count: number | string;
  next_attempt_at: number | string;
  last_error_code: string | null;
  created_at: number | string;
  updated_at: number | string;
  succeeded_at: number | string | null;
  execution_progress_json?: string | null;
}

interface CoreEventGuestDeletionAuditRow {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  operation_id: string | null;
  status: string;
  attempt_count: number | string;
  next_attempt_at: number | string | null;
  last_error_code: string | null;
  payload_json: string;
  metadata_json: string | null;
  completed_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

function mapCoreEventToGuestAuditRow(
  row: CoreEventGuestDeletionAuditRow
): GuestDeletionAuditOutboxRow | null {
  const payload = parseGuestDeletionAuditPayload(row.payload_json);
  if (
    !payload ||
    !row.subject_id ||
    !row.operation_id ||
    (row.status !== 'pending' && row.status !== 'retry' && row.status !== 'succeeded')
  ) {
    return null;
  }
  return {
    audit_id: row.id,
    tenant_id: row.tenant_id,
    user_id: row.subject_id,
    operation_id: row.operation_id,
    actor_user_id: payload.actor_user_id,
    ip_address: payload.ip_address,
    user_agent: payload.user_agent,
    metadata_json: payload.metadata_json,
    status: row.status,
    attempt_count: row.attempt_count,
    next_attempt_at: row.next_attempt_at ?? 0,
    last_error_code: row.last_error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
    succeeded_at: row.completed_at,
    execution_progress_json: row.metadata_json,
  };
}

export interface GuestDeletionAuditTaskInput {
  auditId: string;
  userId: string;
  operationId: string;
  actorUserId: string;
  ipAddress: string;
  userAgent: string;
  metadataJson: string;
  createdAt: number;
}

export function createGuestDeletionAuditTaskFromContext(
  c: Context<{ Bindings: Env }>,
  input: {
    auditId: string;
    userId: string;
    operationId: string;
    metadata: Record<string, unknown>;
  }
): GuestDeletionAuditTaskInput {
  const adminAuth = (c as unknown as { get(name: string): unknown }).get('adminAuth') as
    | { userId?: unknown }
    | undefined;
  if (typeof adminAuth?.userId !== 'string' || !adminAuth.userId) {
    throw new Error('guest_deletion_audit_actor_missing');
  }
  return {
    auditId: input.auditId,
    userId: input.userId,
    operationId: input.operationId,
    actorUserId: adminAuth.userId,
    ipAddress:
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown',
    userAgent: c.req.header('User-Agent') || 'unknown',
    metadataJson: JSON.stringify({
      ...input.metadata,
      ...getAdminProxyMetadataFromContext(c),
    }),
    createdAt: Math.floor(Date.now() / 1000),
  };
}

export interface GuestDeletionAuditTarget {
  tenantId: string;
  adapters: Array<{ adapter: DatabaseAdapter; bindingRef: string }>;
}

interface GuestDeletionAuditLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

function asNonNegativeInteger(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function retryDelaySeconds(attemptCount: number): number {
  return Math.min(3600, 30 * 2 ** Math.min(attemptCount, 7));
}

function errorCode(error: unknown): string {
  const value = error instanceof Error ? error.message : '';
  return /^[a-z0-9][a-z0-9_.:-]{0,127}$/u.test(value)
    ? value
    : 'guest_deletion_audit_delivery_failed';
}

function sameTask(row: GuestDeletionAuditOutboxRow, input: GuestDeletionAuditTaskInput): boolean {
  return (
    row.audit_id === input.auditId &&
    row.user_id === input.userId &&
    row.operation_id === input.operationId &&
    row.actor_user_id === input.actorUserId &&
    row.ip_address === input.ipAddress &&
    row.user_agent === input.userAgent &&
    row.metadata_json === input.metadataJson &&
    asNonNegativeInteger(row.created_at) === input.createdAt
  );
}

/** Durable task storage is intentionally independent of the account row it outlives. */
export class GuestDeletionAuditOutboxRepository {
  constructor(
    private readonly db: DatabaseAdapter,
    private readonly tenantId: string
  ) {}

  async enqueue(input: GuestDeletionAuditTaskInput): Promise<GuestDeletionAuditOutboxRow> {
    const payloadJson = serializeGuestDeletionAuditPayload({
      actor_user_id: input.actorUserId,
      ip_address: input.ipAddress,
      user_agent: input.userAgent,
      metadata_json: input.metadataJson,
    });
    await this.db.execute(
      `INSERT INTO core_event_outbox (
         id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
         operation_id, status, attempt_count, next_attempt_at, payload_json, metadata_json,
         created_at, updated_at
       ) VALUES (?, ?, 'guest_deletion_audit', 'guest.deletion_audit', 'user.deleted', 'user', ?, ?, 'pending', 0, ?, ?, NULL, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        input.auditId,
        this.tenantId,
        input.userId,
        input.operationId,
        input.createdAt,
        payloadJson,
        input.createdAt,
        input.createdAt,
      ]
    );
    const stored = await this.get(input.auditId);
    if (!stored || !sameTask(stored, input)) {
      throw new Error('guest_deletion_audit_outbox_conflict');
    }
    return stored;
  }

  async get(auditId: string): Promise<GuestDeletionAuditOutboxRow | null> {
    const row = await this.db.queryOne<CoreEventGuestDeletionAuditRow>(
      `SELECT id, tenant_id, subject_id, operation_id, status, attempt_count,
              next_attempt_at, last_error_code, payload_json, metadata_json,
              completed_at, created_at, updated_at
         FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'`,
      [this.tenantId, auditId],
      { consistencyClass: 'primary_required' }
    );
    return row ? mapCoreEventToGuestAuditRow(row) : null;
  }

  async listDue(now: number, limit: number): Promise<GuestDeletionAuditOutboxRow[]> {
    const rows = await this.db.query<CoreEventGuestDeletionAuditRow>(
      `SELECT id, tenant_id, subject_id, operation_id, status, attempt_count,
              next_attempt_at, last_error_code, payload_json, metadata_json,
              completed_at, created_at, updated_at
         FROM core_event_outbox
        WHERE tenant_id = ?
          AND outbox_kind = 'guest_deletion_audit'
          AND status IN ('pending', 'retry')
          AND next_attempt_at <= ?
        ORDER BY next_attempt_at, created_at, id LIMIT ?`,
      [this.tenantId, now, limit],
      { consistencyClass: 'primary_required' }
    );
    return rows
      .map(mapCoreEventToGuestAuditRow)
      .filter((row): row is GuestDeletionAuditOutboxRow => row !== null);
  }

  async markSucceeded(auditId: string): Promise<void> {
    const task = await this.get(auditId);
    if (task) {
      const lifecycle = await new GuestLifecycleRepository(this.db, this.tenantId).get(
        task.user_id
      );
      if (isVersionedGuestTask(task) || isVersionedGuestRoute(lifecycle?.deletion_route_json))
        return this.acknowledgeV2(task);
    }
    await this.db.execute(
      `DELETE FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'`,
      [this.tenantId, auditId]
    );
  }

  /** Preserve the existing delivery-then-DELETE contract; no actor/IP terminal history is added. */
  async acknowledgeV2(task: GuestDeletionAuditOutboxRow): Promise<void> {
    if (task.tenant_id !== this.tenantId) throw new Error('guest_deletion_audit_ack_unknown');
    const terminal = await requireVersionedGuestTerminal(this.db, task);
    const stored = await this.get(task.audit_id);
    if (!stored) return;
    if (
      !sameTask(stored, {
        auditId: task.audit_id,
        userId: task.user_id,
        operationId: task.operation_id,
        actorUserId: task.actor_user_id,
        ipAddress: task.ip_address,
        userAgent: task.user_agent,
        metadataJson: task.metadata_json,
        createdAt: Number(task.created_at),
      }) ||
      !stored.execution_progress_json ||
      parseGuestDeletionProgress(stored.execution_progress_json).stage !== 'terminal'
    )
      throw new Error('guest_deletion_audit_ack_unknown');
    const expectedPayloadJson = serializeGuestDeletionAuditPayload({
      actor_user_id: task.actor_user_id,
      ip_address: task.ip_address,
      user_agent: task.user_agent,
      metadata_json: task.metadata_json,
    });
    let failure: unknown;
    try {
      await this.db.execute(
        `DELETE FROM core_event_outbox
          WHERE tenant_id = ?
            AND id = ?
            AND outbox_kind = 'guest_deletion_audit'
            AND subject_id = ?
            AND operation_id = ?
            AND payload_json = ?
            AND created_at = ?
            AND status IN ('pending', 'retry')
            AND metadata_json = ?
            AND EXISTS (
              SELECT 1 FROM guest_accounts guest
               WHERE guest.tenant_id = core_event_outbox.tenant_id
                 AND guest.user_id = core_event_outbox.subject_id
                 AND guest.phase = 'deleted'
                 AND guest.deletion_operation_id = core_event_outbox.operation_id
                 AND guest.deletion_route_json = ?
                 AND guest.deleted_at = ?
            )`,
        [
          task.tenant_id,
          task.audit_id,
          task.user_id,
          task.operation_id,
          expectedPayloadJson,
          task.created_at,
          stored.execution_progress_json,
          terminal.routeJson,
          terminal.completedAt,
        ]
      );
    } catch (error) {
      failure = error;
    }
    if (await this.get(task.audit_id))
      throw new Error('guest_deletion_audit_ack_unknown', { cause: failure });
    await requireVersionedGuestTerminal(this.db, task);
  }

  async markRetry(task: GuestDeletionAuditOutboxRow, now: number, code: string): Promise<void> {
    const attemptCount = asNonNegativeInteger(task.attempt_count) + 1;
    await this.db.execute(
      `UPDATE core_event_outbox
          SET status = 'retry', attempt_count = ?, next_attempt_at = ?, last_error_code = ?,
              updated_at = ?
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'
          AND status <> 'succeeded'`,
      [attemptCount, now + retryDelaySeconds(attemptCount), code, now, this.tenantId, task.audit_id]
    );
  }

  async remove(auditId: string): Promise<void> {
    await this.db.execute(
      `DELETE FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'`,
      [this.tenantId, auditId]
    );
  }
}

function isVersionedGuestTask(task: GuestDeletionAuditOutboxRow): boolean {
  const metadata: unknown = JSON.parse(task.metadata_json);
  return (
    !!metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    'guestDeletionVersion' in metadata
  );
}
function isVersionedGuestRoute(routeJson: string | null | undefined): boolean {
  if (!routeJson) return false;
  const route: unknown = JSON.parse(routeJson);
  return (
    !!route &&
    typeof route === 'object' &&
    !Array.isArray(route) &&
    'schemaVersion' in route &&
    route.schemaVersion === 2
  );
}
async function requireVersionedGuestTerminal(
  core: DatabaseAdapter,
  task: GuestDeletionAuditOutboxRow
): Promise<{ routeJson: string; completedAt: number }> {
  const row = await new GuestLifecycleRepository(core, task.tenant_id).get(task.user_id);
  if (
    !row ||
    row.phase !== 'deleted' ||
    row.deletion_operation_id !== task.operation_id ||
    !row.deleted_at ||
    !row.deletion_route_json
  )
    throw new Error('guest_deletion_audit_ack_unknown');
  const route = GuestLifecycleRepository.parseDeletionRouteV2(row.deletion_route_json, {
    tenantId: task.tenant_id,
    userId: task.user_id,
    operationId: task.operation_id,
  });
  if (route.execution.phase !== 'erasure_started' || route.completionAuditId !== task.audit_id)
    throw new Error('guest_deletion_audit_ack_unknown');
  const metadata: unknown = JSON.parse(task.metadata_json);
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('guestDeletionVersion' in metadata) ||
    metadata.guestDeletionVersion !== 2 ||
    !('operationId' in metadata) ||
    metadata.operationId !== route.operationId
  )
    throw new Error('guest_deletion_audit_ack_unknown');
  const account = await core.queryOne<{ id: string }>(
    `SELECT id FROM identity_accounts WHERE tenant_id = ? AND id = ? AND user_id = ? AND account_route_generation = ? AND lifecycle_state = 'deleted'`,
    [task.tenant_id, route.accountId, task.user_id, route.accountRouteGeneration],
    { consistencyClass: 'primary_required' }
  );
  if (!account) throw new Error('guest_deletion_audit_ack_unknown');
  return { routeJson: row.deletion_route_json, completedAt: row.deleted_at };
}

/** Execution uses only the immutable same-Core task, never a retry request's actor. */
export async function requireGuestDeletionAuditTask(
  core: DatabaseAdapter,
  route: GuestDeletionReceiptV2
): Promise<GuestDeletionAuditOutboxRow> {
  const task = await new GuestDeletionAuditOutboxRepository(core, route.tenantId).get(
    route.completionAuditId
  );
  if (
    !task ||
    task.tenant_id !== route.tenantId ||
    task.user_id !== route.userId ||
    task.operation_id !== route.operationId ||
    task.audit_id !== route.completionAuditId ||
    !['pending', 'retry'].includes(task.status) ||
    !task.actor_user_id ||
    !Number.isSafeInteger(Number(task.created_at)) ||
    Number(task.created_at) < 1 ||
    typeof task.metadata_json !== 'string' ||
    new TextEncoder().encode(task.metadata_json).length > 4096
  )
    throw new Error('guest_deletion_source_unverified');
  let metadata: unknown;
  try {
    metadata = JSON.parse(task.metadata_json);
  } catch {
    throw new Error('guest_deletion_source_unverified');
  }
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('guestDeletionVersion' in metadata) ||
    metadata.guestDeletionVersion !== 2 ||
    !('operationId' in metadata) ||
    metadata.operationId !== route.operationId
  )
    throw new Error('guest_deletion_source_unverified');
  return task;
}

export async function writeGuestDeletionAudit(
  env: Env,
  task: GuestDeletionAuditOutboxRow,
  completedAt: number
): Promise<void> {
  await createAuditLog(env, {
    id: task.audit_id,
    createdAt: completedAt,
    tenantId: task.tenant_id,
    userId: task.actor_user_id,
    action: 'user.deleted',
    resource: 'user',
    resourceId: task.user_id,
    ipAddress: task.ip_address,
    userAgent: task.user_agent,
    metadata: task.metadata_json,
    severity: 'info',
    requireDurableFanout: true,
  });
}

export async function processGuestDeletionAuditOutbox(
  env: Env,
  targets: GuestDeletionAuditTarget[],
  log: GuestDeletionAuditLogger,
  options: {
    now?: () => number;
    nowMs?: () => number;
    deadlineMs?: number;
    writeAudit?: (
      task: GuestDeletionAuditOutboxRow,
      adapter: DatabaseAdapter,
      completedAt: number
    ) => Promise<void>;
  } = {}
): Promise<{ processed: number; succeeded: number; retrying: number }> {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const nowMs = options.nowMs ?? Date.now;
  const writeAudit =
    options.writeAudit ??
    ((task, _adapter, completedAt) => writeGuestDeletionAudit(env, task, completedAt));
  const deadlineMs = options.deadlineMs ?? nowMs() + DEFAULT_RECONCILIATION_BUDGET_MS;
  let processed = 0;
  let succeeded = 0;
  let retrying = 0;

  const adapters = targets.flatMap((target) =>
    target.adapters.map(({ adapter, bindingRef }) => ({
      adapter,
      bindingRef,
      tenantId: target.tenantId,
    }))
  );
  let startIndex = 0;
  if (adapters.length > 1 && env.AUTHRIM_CONFIG) {
    try {
      const storedCursor = Number.parseInt(
        (await env.AUTHRIM_CONFIG.get(RECONCILIATION_ADAPTER_CURSOR_KEY)) ?? '',
        10
      );
      if (Number.isSafeInteger(storedCursor) && storedCursor >= 0) {
        startIndex = storedCursor % adapters.length;
      }
      await env.AUTHRIM_CONFIG.put(
        RECONCILIATION_ADAPTER_CURSOR_KEY,
        String((startIndex + 1) % adapters.length)
      );
    } catch {
      log.warn('Guest deletion audit adapter cursor update failed');
    }
  }
  const orderedAdapters =
    startIndex === 0 ? adapters : [...adapters.slice(startIndex), ...adapters.slice(0, startIndex)];

  for (const { adapter, bindingRef, tenantId } of orderedAdapters) {
    const repository = new GuestDeletionAuditOutboxRepository(adapter, tenantId);
    pageLoop: for (
      let page = 0;
      page < MAX_RECONCILIATION_PAGES_PER_ADAPTER && nowMs() < deadlineMs;
      page += 1
    ) {
      const tasks = await repository.listDue(now(), RECONCILIATION_PAGE_SIZE);
      if (tasks.length === 0) break;
      for (const task of tasks) {
        if (nowMs() >= deadlineMs) break pageLoop;
        processed += 1;
        const attemptAt = now();
        try {
          const lifecycle = await adapter.queryOne<{
            phase: string;
            deletion_operation_id: string | null;
            deleted_at: number | string | null;
            deletion_route_json: string | null;
          }>(
            `SELECT phase, deletion_operation_id, deleted_at, deletion_route_json FROM guest_accounts
               WHERE tenant_id = ? AND user_id = ?`,
            [tenantId, task.user_id],
            { consistencyClass: 'primary_required' }
          );
          if (!lifecycle || lifecycle.deletion_operation_id !== task.operation_id) {
            const taskCreatedAt = asNonNegativeInteger(task.created_at);
            if (
              isVersionedGuestTask(task) ||
              isVersionedGuestRoute(lifecycle?.deletion_route_json) ||
              (taskCreatedAt > 0 && attemptAt - taskCreatedAt < ORPHAN_TASK_GRACE_SECONDS)
            ) {
              await repository.markRetry(task, attemptAt, 'guest_deletion_claim_pending');
              retrying += 1;
            } else {
              await repository.remove(task.audit_id);
            }
            continue;
          }
          if (lifecycle.phase !== 'deleted') {
            await repository.markRetry(task, attemptAt, 'guest_deletion_not_committed');
            retrying += 1;
            continue;
          }
          const completedAt = asNonNegativeInteger(lifecycle.deleted_at ?? -1);
          if (completedAt === 0) {
            await repository.markRetry(task, attemptAt, 'guest_deletion_completion_time_missing');
            retrying += 1;
            continue;
          }
          if (isVersionedGuestTask(task) || isVersionedGuestRoute(lifecycle.deletion_route_json)) {
            await requireVersionedGuestTerminal(adapter, task);
            if (
              !task.execution_progress_json ||
              parseGuestDeletionProgress(task.execution_progress_json).stage !== 'terminal'
            ) {
              await repository.markRetry(task, attemptAt, 'guest_deletion_finalization_pending');
              retrying += 1;
              continue;
            }
          }
          await writeAudit(task, adapter, completedAt * 1000);
          await repository.markSucceeded(task.audit_id);
          succeeded += 1;
        } catch (error) {
          await repository.markRetry(task, attemptAt, errorCode(error));
          retrying += 1;
          log.warn('Guest deletion audit reconciliation deferred', {
            tenantId,
            bindingRef,
            operationId: task.operation_id,
            errorCode: errorCode(error),
          });
        }
      }
      if (tasks.length < RECONCILIATION_PAGE_SIZE) break;
    }
  }

  if (processed > 0) {
    log.info('Guest deletion audit reconciliation completed', { processed, succeeded, retrying });
  }
  return { processed, succeeded, retrying };
}
