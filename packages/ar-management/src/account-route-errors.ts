/**
 * Errors of resolving an account's route through Lookup.
 */

/**
 * Whether resolving an account's route failed because the account there is no longer active
 * (suspended, locked, being deleted): account routes resolve active accounts only.
 */
export function isInactiveAccountRouteError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === 'lookup_destination_revalidation_failed' &&
    error.cause === 'account_inactive'
  );
}

/** The ordinary route's refusal of an account that is not active, on either runtime. */
export function isNonActiveAccountRefusal(error: unknown): boolean {
  return (
    isInactiveAccountRouteError(error) ||
    // A runtime's data ports (AWS) resolve active accounts only and refuse any other at Core.
    (error instanceof Error && error.message === 'account_data_destination_account_inactive')
  );
}
