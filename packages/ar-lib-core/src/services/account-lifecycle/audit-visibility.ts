/**
 * Which admin audit records an activity view shows by default. The account lifecycle audit
 * (audit.ts) writes, for one change, an intent, an outcome and, for a deletion or an
 * anonymization, the intent and outcome of its finalize as well. Those are the protocol's own
 * records: an operator reading the activity of a tenant sees one entry per change, its acceptance
 * outcome (who asked, and whether it was applied). The protocol records stay stored, reconciled
 * and readable by ID; a view asks for them explicitly (`include_internal`).
 *
 * Both rules test stored columns only (`id`, `action`), in portable SQL, so a count and a page
 * through the same conditions always agree. A leaf module: the repository reads it, and so does
 * audit.ts, which reads the repository.
 */

/** Every lifecycle intent's ID starts with this (`account-lifecycle-intent:<userId>:<uuid>`). */
export const ACCOUNT_LIFECYCLE_INTENT_PREFIX = 'account-lifecycle-intent:';

/**
 * The audit actions of a deletion's finalize (the move to `deleted`, by the system after the
 * acceptance): kept apart from the acceptance's `user.deleted` / `user.anonymized`, so the
 * acceptance is the deletion's one visible record. Records written before this split carry the
 * acceptance's action; they settle and read as before.
 */
export const ACCOUNT_DELETION_FINALIZE_AUDIT_ACTIONS = [
  'user.deleted.finalized',
  'user.anonymized.finalized',
] as const;

export type AccountDeletionFinalizeAuditAction =
  (typeof ACCOUNT_DELETION_FINALIZE_AUDIT_ACTIONS)[number];

/**
 * The conditions, ANDed, that leave the lifecycle protocol's own records out of an admin audit
 * view, with their bound values in order. `qualifier` names the table alias (`aal`), if any.
 */
export function adminAuditDefaultViewConditions(qualifier?: string): {
  conditions: string[];
  params: string[];
} {
  const column = (name: string) => (qualifier ? `${qualifier}.${name}` : name);
  return {
    conditions: [
      `${column('id')} NOT LIKE ?`,
      `${column('action')} NOT IN (${ACCOUNT_DELETION_FINALIZE_AUDIT_ACTIONS.map(() => '?').join(', ')})`,
    ],
    params: [`${ACCOUNT_LIFECYCLE_INTENT_PREFIX}%`, ...ACCOUNT_DELETION_FINALIZE_AUDIT_ACTIONS],
  };
}
