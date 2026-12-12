/**
 * The mark of an unfinished sign-up's account, as written with the account (see
 * account-registration-pending.ts). Plain values and statements only: the repository layer
 * writes it in the account's own batch.
 */

/** The sign-ups that make the account before it is proven. */
export type AccountRegistrationPendingFlow = 'email_code' | 'passkey';

export function isAccountRegistrationPendingFlow(
  value: unknown
): value is AccountRegistrationPendingFlow {
  return value === 'email_code' || value === 'passkey';
}

/** A mark as written with its account: when it was made and when it may be cleaned up. */
export interface AccountRegistrationPendingMark {
  flow: AccountRegistrationPendingFlow;
  /** Epoch seconds. */
  createdAt: number;
  /** Epoch seconds, not before createdAt. */
  expiresAt: number;
}

export function isValidAccountRegistrationPendingMark(
  value: unknown
): value is AccountRegistrationPendingMark {
  if (typeof value !== 'object' || value === null) return false;
  const mark = value as Record<string, unknown>;
  return (
    Object.keys(mark).every(
      (key) => key === 'flow' || key === 'createdAt' || key === 'expiresAt'
    ) &&
    isAccountRegistrationPendingFlow(mark.flow) &&
    Number.isSafeInteger(mark.createdAt) &&
    Number.isSafeInteger(mark.expiresAt) &&
    (mark.createdAt as number) >= 0 &&
    (mark.expiresAt as number) >= (mark.createdAt as number)
  );
}

/**
 * The statement that writes the mark onto `identity_accounts` when an account already exists
 * (resumed provisioning keeps any mark it already had). `createIdentityGraph` also writes the
 * three columns directly in `INSERT INTO identity_accounts`.
 */
export function accountRegistrationPendingInsertStatement(
  tenantId: string,
  userId: string,
  mark: AccountRegistrationPendingMark
): { sql: string; params: unknown[] } {
  return {
    sql: `UPDATE identity_accounts
             SET registration_pending_flow = COALESCE(registration_pending_flow, ?),
                 registration_pending_created_at = COALESCE(registration_pending_created_at, ?),
                 registration_pending_expires_at = COALESCE(registration_pending_expires_at, ?)
           WHERE tenant_id = ? AND user_id = ?`,
    params: [mark.flow, mark.createdAt, mark.expiresAt, tenantId, userId],
  };
}
