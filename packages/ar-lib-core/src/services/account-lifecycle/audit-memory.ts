/**
 * An in-memory AccountLifecycleAuditStore: for tests and local tools, never a deployment (it
 * keeps nothing). It behaves as the Admin database does: one record per ID, a second commit
 * under the same ID refused.
 */
import type { AdminAuditLogCreateInput } from '../../types/admin-user';
import {
  ACCOUNT_LIFECYCLE_INTENT_PREFIX,
  ACCOUNT_LIFECYCLE_OUTCOME_PREFIX,
  type AccountLifecycleAuditStore,
} from './audit';

export interface MemoryAccountLifecycleAuditStore extends AccountLifecycleAuditStore {
  readonly records: Map<string, AdminAuditLogCreateInput & { created_at: number }>;
  /** Makes the next commits fail (the Admin database unavailable). */
  failCommits(fail: boolean): void;
}

export function createMemoryAccountLifecycleAuditStore(
  now: () => number = Date.now
): MemoryAccountLifecycleAuditStore {
  const records = new Map<string, AdminAuditLogCreateInput & { created_at: number }>();
  let failing = false;
  return {
    records,
    failCommits(fail) {
      failing = fail;
    },
    async commit(row) {
      if (failing) throw new Error('admin_audit_unavailable');
      if (!row.id || records.has(row.id)) throw new Error('admin_audit_receipt_conflict');
      records.set(row.id, { ...row, created_at: row.created_at ?? now() });
      return { stored: 'written' as const };
    },
    async exists(id) {
      return records.has(id);
    },
    async pendingIntents(input) {
      return [...records.values()]
        .filter(
          (row) =>
            row.id! >= input.from &&
            (input.after === undefined || row.id! > input.after) &&
            row.id! < input.to &&
            row.created_at < input.before &&
            !records.has(
              ACCOUNT_LIFECYCLE_OUTCOME_PREFIX +
                row.id!.slice(ACCOUNT_LIFECYCLE_INTENT_PREFIX.length)
            )
        )
        .sort((a, b) => (a.id! < b.id! ? -1 : 1))
        .slice(0, input.limit)
        .map((row) => ({ id: row.id!, tenant_id: row.tenant_id ?? '', action: row.action }));
    },
  };
}
