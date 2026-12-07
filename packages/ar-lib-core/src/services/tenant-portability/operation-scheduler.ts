import type { DatabaseAdapter } from '../../db/adapter';
import {
  canCleanUpTenantBackupFailure,
  isTenantBackupPermanentFailure,
  TenantBackupOperationStore,
} from './operation-store';
import { executeTenantBackupBatch, type TenantBackupOperationHandlers } from './operation-executor';
import { TenantBackupBoundaryFailure, type TenantBackupBoundaryTimings } from './snapshot-boundary';
import { TENANT_BACKUP_EXPORT_NOTICE_PENDING } from './export-notice-contract';

/** At most one tick's worth of failed boundary attempts (the tick claims at most 5 operations). */
const TENANT_BACKUP_BOUNDARY_TIMINGS_LIMIT = 5;

const TENANT_BACKUP_BOUNDARY_WRITERS_PENDING_FAILURE =
  'backup_snapshot_boundary_failed:backup_boundary_writers_pending';

/**
 * One bounded scheduling tick. The database lease arbitrates overlapping invocations. All
 * operations of a tick share one Worker invocation, so `budgetMs` caps the whole tick: once it has
 * passed, no operation is claimed and no transition starts (the running one finishes).
 * `tickTransitions` likewise caps the transitions of all operations together, which bounds the
 * invocation's subrequests; a failed batch counts as having used its whole per-operation cap.
 */
export async function runTenantBackupScheduler(
  database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>,
  handlers: TenantBackupOperationHandlers,
  signal: AbortSignal,
  now: () => number = Date.now,
  kinds: readonly ('export' | 'import')[] = ['export', 'import'],
  maxTransitionsPerOperation = 1,
  budgetMs?: number,
  tickTransitions?: number
): Promise<{
  inspected: number;
  advanced: number;
  failures: number;
  failureCodes: string[];
  /** Step timings of failed snapshot boundaries, for the log; present only when one failed. */
  boundaryTimings?: (TenantBackupBoundaryTimings & { code: string })[];
}> {
  signal.throwIfAborted();
  const timestamp = now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0)
    throw new Error('invalid_backup_scheduler_clock');
  if (!kinds.length || kinds.length > 2 || new Set(kinds).size !== kinds.length)
    throw new Error('invalid_backup_scheduler_kinds');
  if (
    !Number.isSafeInteger(maxTransitionsPerOperation) ||
    maxTransitionsPerOperation < 1 ||
    maxTransitionsPerOperation > 32
  )
    throw new Error('invalid_backup_scheduler_transition_limit');
  if (budgetMs !== undefined && (!Number.isSafeInteger(budgetMs) || budgetMs < 1))
    throw new Error('invalid_backup_scheduler_budget');
  if (
    tickTransitions !== undefined &&
    (!Number.isSafeInteger(tickTransitions) || tickTransitions < 1)
  )
    throw new Error('invalid_backup_scheduler_transition_limit');
  const deadline = budgetMs === undefined ? undefined : timestamp + budgetMs;
  const kindPredicate =
    kinds.length === 2 ? '' : kinds[0] === 'export' ? "AND kind='export'" : "AND kind='import'";
  // Oldest updated first prevents a repeatedly yielding operation from monopolizing every tick.
  const due = await database.query<{ id: string; tenant_id: string }>(
    `SELECT id,tenant_id FROM tenant_backup_operations
    WHERE next_attempt_at<=? AND updated_at<=? AND
    (state='queued' OR (state='running' AND lease_expires_at<=?) OR
    (state='cancelling' AND (lease_expires_at IS NULL OR lease_expires_at<=?)))
    ${kindPredicate}
    ORDER BY updated_at,id LIMIT 5`,
    [timestamp, timestamp, timestamp, timestamp]
  );
  const store = new TenantBackupOperationStore(database);
  let advanced = 0,
    failures = 0;
  const failureCodes = new Set<string>();
  const boundaryTimings: (TenantBackupBoundaryTimings & { code: string })[] = [];
  let spent = 0;
  for (const item of due) {
    if (deadline !== undefined && now() >= deadline) break;
    const maxTransitions = Math.min(
      maxTransitionsPerOperation,
      (tickTransitions ?? Number.MAX_SAFE_INTEGER) - spent
    );
    if (maxTransitions < 1) break;
    const workerId = crypto.randomUUID();
    signal.throwIfAborted();
    try {
      const result = await executeTenantBackupBatch(
        store,
        { tenantId: item.tenant_id, operationId: item.id, workerId, signal },
        handlers,
        now,
        maxTransitions,
        deadline
      );
      advanced += result.transitions;
      spent += result.transitions;
    } catch (error) {
      spent += maxTransitions;
      signal.throwIfAborted();
      const current = await store.get(item.tenant_id, item.id);
      const cause = error instanceof Error ? error.cause : undefined;
      const errorCode =
        cause instanceof Error && /^[a-z0-9_:-]{1,128}$/.test(cause.message)
          ? cause.message
          : 'backup_operation_slice_failed';
      failureCodes.add(errorCode);
      if (
        cause instanceof TenantBackupBoundaryFailure &&
        boundaryTimings.length < TENANT_BACKUP_BOUNDARY_TIMINGS_LIMIT
      )
        boundaryTimings.push({ code: errorCode, ...cause.timings });
      // Do not reschedule a new owner after cancellation, lease takeover, or a stale response.
      if (current?.lease_owner === workerId) {
        const lease = {
          tenantId: item.tenant_id,
          operationId: item.id,
          owner: workerId,
          fencingToken: current.fencing_token,
        };
        const permanent = isTenantBackupPermanentFailure(errorCode) ? errorCode : null;
        // Retrying cannot fix these; clean the operation up and keep the reason instead. An import
        // past its last cleanable phase cannot be cleaned up, so it keeps the usual retries
        // (ending in 'waiting') and only records the reason.
        if (
          permanent &&
          current.state === 'running' &&
          canCleanUpTenantBackupFailure(current) &&
          (await store.failPermanently(lease, current.revision, permanent, now()))
        ) {
          failures++;
          continue;
        }
        // Writers still draining when the boundary is admitted is contention, not a fault: keep
        // retrying with back-off instead of parking the operation in 'waiting'. So is an export
        // whose notice is still waiting for background writers to finish.
        await store.retryFailure(lease, current.revision, now(), permanent, {
          transient:
            errorCode === TENANT_BACKUP_BOUNDARY_WRITERS_PENDING_FAILURE ||
            errorCode === TENANT_BACKUP_EXPORT_NOTICE_PENDING,
        });
      }
      failures++;
    }
  }
  return {
    inspected: due.length,
    advanced,
    failures,
    failureCodes: [...failureCodes].sort(),
    ...(boundaryTimings.length ? { boundaryTimings } : {}),
  };
}
