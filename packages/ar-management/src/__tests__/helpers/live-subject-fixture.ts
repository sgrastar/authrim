import type { SQLiteDatabase } from '../test-sqlite';

/** The K3 lock statement (S0) of `liveSubjectGuard`. */
export const LIVE_SUBJECT_LOCK_SQL =
  "UPDATE identity_accounts SET updated_at = updated_at WHERE tenant_id = ? AND user_id = ? AND lifecycle_state NOT IN ('deleting', 'deleted')";

/** The gate of K3 row-creating statements; its two parameters come last. */
const LIVE_SUBJECT_EXISTS_FRAGMENT =
  "EXISTS (SELECT 1 FROM identity_accounts WHERE tenant_id = ? AND user_id = ? AND lifecycle_state NOT IN ('deleting', 'deleted'))";

export const isLiveSubjectLock = (sql: string) => sql.trim() === LIVE_SUBJECT_LOCK_SQL;

/**
 * For route-test fakes whose users live in a mock: before a K3 statement runs against the
 * fixture's SQLite, the subject it names gets a Core row (`active`) unless the test already
 * wrote one (in another state, to test a refusal). The lock names the subject in its parameters;
 * a gated insert names it in its last two.
 */
export function ensureFixtureSubjectRow(
  db: SQLiteDatabase,
  sql: string,
  values: unknown[],
  insertSql: string
): void {
  let subject: unknown[] | null = null;
  if (isLiveSubjectLock(sql)) subject = values.slice(0, 2);
  else if (sql.includes(LIVE_SUBJECT_EXISTS_FRAGMENT)) subject = values.slice(-2);
  if (!subject || typeof subject[0] !== 'string' || typeof subject[1] !== 'string') return;
  db.prepare(insertSql).run(subject[0], subject[1]);
}
