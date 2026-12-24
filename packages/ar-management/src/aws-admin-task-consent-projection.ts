/**
 * The scheduled task's projection of consent statement changes on AWS: a change of a statement
 * leaves a job beside it in the Core database (enqueueStatementConsentProjection), and this brings
 * the statement's guard in the tenant's account stores to the changed generations, as the
 * Cloudflare schedule does (processStatementConsentProjectionJobs).
 *
 * It runs over the Admin API's own Core connection (the writer role at the `tenants` level, which
 * may not delete from `core_coordination_state`: a finished job's row is cleared instead). Only
 * active tenants are visited, past a cursor in the task's state store. Every step is guarded by the
 * job's generations and may run again, so a tick cut short loses nothing; a tenant that fails is
 * counted, logged and tried again by the next tick.
 */
import {
  ensureDatabaseAdapter,
  isTenantBackupMutationDeferred,
  runTenantBackupCoveredEffect,
  withTenantBackupBackgroundMutation,
  type Env,
} from '@authrim/ar-lib-core';
import { tenantAccountCoreStores } from './rbac-account-stores';
import {
  runStatementConsentProjectionPass,
  type ProjectionTenant,
} from './statement-consent-projection-jobs';

/** The last tenant visited (empty: from the first). */
export const AWS_ADMIN_TASK_CONSENT_PROJECTION_CURSOR_KEY =
  'statement-consent-projection:tenant-cursor';
/** Tenants per page and jobs per tenant and pass. */
const PAGE_SIZE = 32;

/** Active tenants with a job, in the order of their IDs. */
async function tenantsWithJobs(
  env: Env,
  after: string,
  limit: number
): Promise<ProjectionTenant[]> {
  const metadata = ensureDatabaseAdapter(env.DB, 'admin-task-consent-projection');
  const rows = await metadata.query<{ id: string }>(
    `SELECT t.id
       FROM tenants t
      WHERE t.lifecycle_state = 'active'
        AND t.id > ?
        AND EXISTS (
          SELECT 1 FROM core_coordination_state s
           WHERE s.scope_id = t.id
             AND s.namespace = 'schema_metadata'
             AND s.lease_owner IS NOT NULL
        )
      ORDER BY t.id
      LIMIT ?`,
    [after, limit]
  );
  return rows.map(({ id }) => ({
    tenantId: id,
    metadata,
    stores: () => tenantAccountCoreStores(env, id),
  }));
}

/**
 * Projects jobs until none is left that can be, or the deadline: checked before each job, which is
 * never stopped part way.
 */
export async function projectConsentStatementsUntil(input: {
  env: Env;
  state: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  log: { warn(message: string, context?: Record<string, unknown>): void };
  deadlineMs: number;
  /** The deadline until a job was tried (`deadlineMs` when not given). */
  firstJobDeadlineMs?: number;
  clock: () => number;
}): Promise<{ units: number; failed: number; more: boolean }> {
  const { state, log, deadlineMs, clock } = input;
  const env = withTenantBackupBackgroundMutation(input.env);
  const cursorKey = AWS_ADMIN_TASK_CONSENT_PROJECTION_CURSOR_KEY;
  const firstJobDeadlineMs = input.firstJobDeadlineMs ?? deadlineMs;
  let tried = false;
  const stop = () => clock() >= (tried ? deadlineMs : firstJobDeadlineMs);
  let units = 0;
  let failed = 0;
  // A round is every tenant once. The last one is a round from the first tenant that finished no
  // job: what is left then only fails.
  let wholeRound = !(await state.get(cursorKey));
  let finishedInRound = 0;
  try {
    for (;;) {
      if (stop()) return { units, failed, more: true };
      const pass = await runTenantBackupCoveredEffect(env, { environment: true }, () =>
        runStatementConsentProjectionPass({
          pageSize: PAGE_SIZE,
          tenantPageSize: PAGE_SIZE,
          cursor: {
            get: () => state.get(cursorKey),
            put: (value) => state.put(cursorKey, value),
          },
          tenants: (after, limit) => tenantsWithJobs(env, after, limit),
          stop,
          onJob: () => {
            tried = true;
          },
          completion: 'clear',
          log,
        })
      );
      units += pass.completed;
      failed += pass.failed;
      finishedInRound += pass.completed;
      if (pass.stopped) return { units, failed, more: true };
      if (!pass.lastPage) continue;
      if (wholeRound && finishedInRound === 0) return { units, failed, more: false };
      wholeRound = true;
      finishedInRound = 0;
    }
  } catch (error) {
    // A backup export holds background writes back: the next tick picks the jobs up.
    if (isTenantBackupMutationDeferred(error)) return { units, failed, more: true };
    throw error;
  }
}
