/**
 * A statement put first in a Core batch whose conditional write is committed together with other
 * writes (its audit row, say). It inserts nothing while `precondition` (an SQL boolean expression)
 * holds. When it does not, it inserts a `core_audit_events` row whose `event_category` is NULL,
 * which the column's NOT NULL constraint refuses on SQLite, D1 and PostgreSQL alike: the batch
 * fails before any of its statements has written, so nothing of it commits. Row counts alone
 * cannot do this, because D1 compares them only after the batch has committed.
 */
import type { PreparedStatement } from '@authrim/ar-lib-core/db/adapter';

const GUARD_RELATION = 'core_audit_events';
const GUARD_COLUMN = 'event_category';

export function coreBatchGuardStatement(
  tenantId: string,
  precondition: { sql: string; params: unknown[] }
): PreparedStatement {
  return {
    sql: `INSERT INTO ${GUARD_RELATION} (id, tenant_id, ${GUARD_COLUMN}, event_type, created_at)
          SELECT '', ?, NULL, '', 0 WHERE NOT (${precondition.sql})`,
    params: [tenantId, ...precondition.params],
    expectedRowsAffected: 0,
  };
}

/**
 * Whether a batch failure is the guard's NULL `event_category` refused by the NOT NULL constraint.
 * On PostgreSQL the driver error carries `code`, `column` and `table`; all three must name the
 * guard, so another statement's NOT NULL failure keeps its own error. SQLite and D1 name the
 * table and column in the message.
 */
export function refusedByCoreBatchGuard(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const record = current as {
      code?: unknown;
      column?: unknown;
      table?: unknown;
      table_name?: unknown;
      message?: unknown;
    };
    if (
      record.code === '23502' &&
      record.column === GUARD_COLUMN &&
      (record.table ?? record.table_name) === GUARD_RELATION
    )
      return true;
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      /NOT NULL constraint failed: core_audit_events\.event_category/u.test(message) ||
      /null value in column "event_category" of relation "core_audit_events"/u.test(message)
    )
      return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
