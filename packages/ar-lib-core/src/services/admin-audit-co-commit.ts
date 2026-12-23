import type { Env } from '../types/env';

/**
 * Whether an admin audit record is committed with its receipt in one database batch
 * (`AdminAuditLogRepository.commitAuditLogWithReceipt`) instead of being written to the log store
 * (`createAuditLog`). A deployment whose admin audit log store lives in the Admin database sets
 * `ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled`: it has no Control admission permit to take for a log
 * store write. Unset: off. Any other value is refused, so a typo never quietly falls back.
 */
export function adminAuditCommitsWithReceipt(
  env: Pick<Env, 'ADMIN_SETTINGS_AUDIT_CO_COMMIT'>
): boolean {
  const value = env.ADMIN_SETTINGS_AUDIT_CO_COMMIT;
  if (value !== undefined && value !== 'enabled')
    throw new Error('settings_audit_co_commit_invalid');
  return value === 'enabled';
}
