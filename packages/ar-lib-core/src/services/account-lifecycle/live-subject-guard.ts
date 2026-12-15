import type { PreparedStatement } from '../../db/adapter';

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
