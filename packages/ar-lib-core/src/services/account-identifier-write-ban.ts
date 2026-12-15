import type { PreparedStatement } from '../db/adapter';

/**
 * K6: the account deletion's ban on further `mapped_identifiers` writes for an account, held in
 * the Admin DB as one `admin_coordination_state` row per account:
 * `(scope_id = tenantId, namespace = 'account_identifier_write', state_key = userId)`.
 *
 * This module is the only place that names the namespace. The row's status is 'open' only
 * inside an import transaction, or 'banned' once the deletion wrote it; a CHECK refuses any
 * other value, and nothing ever clears a ban.
 */
export const ACCOUNT_IDENTIFIER_WRITE_NAMESPACE = 'account_identifier_write';

/** `mapped_identifiers.account_id` of rows that belong to no account. */
const UNBOUND_ACCOUNT_ID = '*';

export interface AccountIdentifierWriteGuard {
  /** `B_w` per account, sorted: the first statements of the import batch. */
  openStatements: PreparedStatement[];
  /** `B_x` per account, in the same order: the last statements of the import batch. */
  closeStatements: PreparedStatement[];
  /** The distinct, sorted account ids the guard covers. */
  accountIds: string[];
}

/**
 * The writer side (`B_w` / `B_x`) for an import batch that writes identifiers of `accountIds`.
 *
 * `B_w` inserts an 'open' row, or turns a 'banned' row into 'refused', which the status CHECK
 * rejects: the whole batch then rolls back on D1 and PostgreSQL. On PostgreSQL its key lock
 * also makes a concurrent `B_d` wait until the import has committed. `B_x` removes the import's
 * own open row, so an import leaves no row behind.
 */
export function accountIdentifierWriteGuard(input: {
  tenantId: string;
  accountIds: readonly string[];
  now: number;
}): AccountIdentifierWriteGuard {
  const accountIds = [...new Set(input.accountIds)]
    .filter((accountId) => accountId !== UNBOUND_ACCOUNT_ID)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    accountIds,
    openStatements: accountIds.map((accountId) => ({
      sql: `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, status, epoch_or_version, updated_at)
            VALUES (?, '${ACCOUNT_IDENTIFIER_WRITE_NAMESPACE}', ?, 'open', 1, ?)
            ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
              status = CASE WHEN admin_coordination_state.status = 'banned' THEN 'refused'
                            ELSE admin_coordination_state.status END,
              updated_at = excluded.updated_at`,
      params: [input.tenantId, accountId, input.now],
    })),
    closeStatements: accountIds.map((accountId) => ({
      sql: `DELETE FROM admin_coordination_state
             WHERE scope_id = ? AND namespace = '${ACCOUNT_IDENTIFIER_WRITE_NAMESPACE}'
               AND state_key = ? AND status = 'open'`,
      params: [input.tenantId, accountId],
    })),
  };
}

/**
 * The deletion side (`B_d`): ban the account's identifier writes for good. On PostgreSQL it waits
 * for an import that holds the key, so an erasure that runs after this statement committed sees
 * every identifier row any import wrote.
 */
export function accountIdentifierWriteBanStatement(input: {
  tenantId: string;
  userId: string;
  now: number;
}): PreparedStatement {
  return {
    sql: `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, status, epoch_or_version, updated_at)
          VALUES (?, '${ACCOUNT_IDENTIFIER_WRITE_NAMESPACE}', ?, 'banned', 1, ?)
          ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
            status = 'banned',
            epoch_or_version = admin_coordination_state.epoch_or_version + 1,
            updated_at = excluded.updated_at`,
    params: [input.tenantId, input.userId, input.now],
  };
}
