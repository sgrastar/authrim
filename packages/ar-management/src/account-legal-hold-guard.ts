import type { DatabaseAdapter } from '@authrim/ar-lib-core';

export interface ActiveAccountLegalHold {
  holdId: string;
  reasonCode: string;
}

/**
 * Resolve the authoritative account-scoped hold by legacy/runtime user ID.
 *
 * An elapsed expires_at is deliberately still active until the expiry worker records the audited
 * state transition. Destructive callers must therefore gate only on the authoritative state.
 */
export async function findActiveAccountLegalHold(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<ActiveAccountLegalHold | null> {
  const row = await adapter.queryOne<{
    hold_id: string | null;
    reason_code: string | null;
    legal_hold_active: number | string | null;
    legal_hold_state: string | null;
    active_legal_hold_id: string | null;
  }>(
    `SELECT hold.id AS hold_id,
            hold.reason_code AS reason_code,
            account.legal_hold_active AS legal_hold_active,
            account.legal_hold_state AS legal_hold_state,
            account.active_legal_hold_id AS active_legal_hold_id
       FROM identity_accounts account
       LEFT JOIN legal_holds hold
         ON hold.subject_id = account.id
        AND hold.tenant_id = account.tenant_id
        AND hold.subject_type = 'account'
        AND hold.state = 'active'
      WHERE account.tenant_id = ? AND account.user_id = ?
      LIMIT 1`,
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  if (!row) {
    return null;
  }
  if (typeof row.hold_id === 'string' && typeof row.reason_code === 'string') {
    return { holdId: row.hold_id, reasonCode: row.reason_code };
  }
  if (
    row.legal_hold_state === 'active' ||
    Number(row.legal_hold_active ?? 0) === 1 ||
    (typeof row.active_legal_hold_id === 'string' && row.active_legal_hold_id.length > 0)
  ) {
    return {
      holdId:
        typeof row.active_legal_hold_id === 'string' && row.active_legal_hold_id.length > 0
          ? row.active_legal_hold_id
          : 'active-legal-hold',
      reasonCode: 'legal_hold_active',
    };
  }
  return null;
}
