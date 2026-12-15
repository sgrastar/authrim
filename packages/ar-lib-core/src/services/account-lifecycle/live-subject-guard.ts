import type { DatabaseAdapter, ExecuteResult, PreparedStatement } from '../../db/adapter';
import { CanonicalAccountRemovedError } from '../../repositories/identity/account-removed-error';

/**
 * A K3 write found its subject absent, deleting or deleted (the guard's lock or its gated insert
 * changed no row). Nothing was written for the subject: the lock changes no column. Its message
 * is the parent's (`canonical_account_removed`), so a caller fails as the account-removed path does.
 */
export class SubjectRemovedError extends CanonicalAccountRemovedError {
  constructor() {
    super();
    this.name = 'SubjectRemovedError';
  }
}

export function isSubjectRemovedError(error: unknown): error is SubjectRemovedError {
  return error instanceof SubjectRemovedError;
}

/**
 * K3: serialises a row-creating write for a subject with the account deletion, on the database
 * that holds the subject's `identity_accounts` row (the account DB).
 *
 * - `lockStatement` (S0) goes first in the writer's batch. It changes no column, so it needs no
 *   expected count, but on PostgreSQL it takes the account row lock: an acceptance that
 *   committed first makes it match 0 rows, and one that comes later waits for the writer.
 * - `existsSql` gates each row-creating statement (`INSERT … SELECT … WHERE <existsSql>`). It is
 *   false for an absent subject and for a deleting or deleted one, so both are refused.
 *
 * A batch that touches several subjects puts one S0 per subject first, sorted by user id (see
 * `liveSubjectGuards`), so two writers never lock the same rows in a different order.
 */
export interface LiveSubjectGuard {
  lockStatement: PreparedStatement;
  existsSql: string;
  existsParams: [tenantId: string, userId: string];
}

export const LIVE_SUBJECT_EXISTS_SQL = `EXISTS (SELECT 1 FROM identity_accounts WHERE tenant_id = ? AND user_id = ? AND lifecycle_state NOT IN ('deleting', 'deleted'))`;

export function liveSubjectGuard(tenantId: string, userId: string): LiveSubjectGuard {
  return {
    lockStatement: {
      sql: `UPDATE identity_accounts SET updated_at = updated_at WHERE tenant_id = ? AND user_id = ? AND lifecycle_state NOT IN ('deleting', 'deleted')`,
      params: [tenantId, userId],
    },
    existsSql: LIVE_SUBJECT_EXISTS_SQL,
    existsParams: [tenantId, userId],
  };
}

/** One guard per distinct subject, sorted by user id: the lock order of a multi-subject batch. */
export function liveSubjectGuards(
  tenantId: string,
  userIds: readonly string[]
): LiveSubjectGuard[] {
  return [...new Set(userIds)]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((userId) => liveSubjectGuard(tenantId, userId));
}

/**
 * Runs `statements` after one S0 per subject (sorted), in one batch, and returns the results of
 * `statements` only. With `requireLive`, a subject whose S0 matched no row (absent, deleting or
 * deleted) makes it throw `SubjectRemovedError`; its gated inserts wrote nothing.
 */
export async function batchForLiveSubjects(
  db: Pick<DatabaseAdapter, 'batch'>,
  tenantId: string,
  userIds: readonly string[],
  statements: readonly PreparedStatement[],
  options: { requireLive?: boolean } = {}
): Promise<ExecuteResult[]> {
  const guards = liveSubjectGuards(tenantId, userIds);
  const results = await db.batch([...guards.map((guard) => guard.lockStatement), ...statements]);
  if (options.requireLive && results.slice(0, guards.length).some((r) => r.rowsAffected < 1)) {
    throw new SubjectRemovedError();
  }
  return results.slice(guards.length);
}
