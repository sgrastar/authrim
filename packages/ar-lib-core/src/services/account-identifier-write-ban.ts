import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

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

/** The accounts among `accountIds` whose identifier writes are banned. */
export async function readBannedAccountIds(
  db: DatabaseAdapter,
  tenantId: string,
  accountIds: readonly string[]
): Promise<Set<string>> {
  const banned = new Set<string>();
  const ids = [...new Set(accountIds)].filter((accountId) => accountId !== UNBOUND_ACCOUNT_ID);
  for (let start = 0; start < ids.length; start += 90) {
    const chunk = ids.slice(start, start + 90);
    const rows = await db.query<{ state_key: string }>(
      `SELECT state_key FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = '${ACCOUNT_IDENTIFIER_WRITE_NAMESPACE}'
          AND status = 'banned' AND state_key IN (${chunk.map(() => '?').join(', ')})`,
      [tenantId, ...chunk]
    );
    for (const row of rows) banned.add(row.state_key);
  }
  return banned;
}

/** How many times an import batch is retried without the rows of accounts found banned. */
const BANNED_RETRIES = 3;

/**
 * K6 for an identifier import batch: `B_w` for every account the rows write, the rows' statements,
 * then `B_x`, in one batch. When the batch fails and some of its accounts are banned (deleted or
 * being deleted), their rows are dropped and the batch is retried without them, at most three
 * times. Any other failure (or one that persists) is thrown as before.
 */
export async function writeIdentifierImportBatch<Row>(input: {
  db: DatabaseAdapter;
  tenantId: string;
  rows: readonly Row[];
  accountIdOf(row: Row): string;
  /** The statements that write `rows` (a subset of the input on a retry). */
  statementsFor(rows: readonly Row[]): PreparedStatement[];
  /** Statements that run regardless of the rows (for example, a list's clearing DELETE). */
  leading?: PreparedStatement[];
  now: () => number;
}): Promise<{ written: Row[]; refused: Row[] }> {
  let remaining = [...input.rows];
  const refused: Row[] = [];
  for (let attempt = 0; ; attempt += 1) {
    const guard = accountIdentifierWriteGuard({
      tenantId: input.tenantId,
      accountIds: remaining.map((row) => input.accountIdOf(row)),
      now: input.now(),
    });
    const writes = [...(input.leading ?? []), ...input.statementsFor(remaining)];
    if (writes.length === 0) return { written: remaining, refused };
    try {
      await input.db.batch([...guard.openStatements, ...writes, ...guard.closeStatements]);
      return { written: remaining, refused };
    } catch (error) {
      if (attempt >= BANNED_RETRIES) throw error;
      const banned = await readBannedAccountIds(input.db, input.tenantId, guard.accountIds);
      if (banned.size === 0) throw error;
      refused.push(...remaining.filter((row) => banned.has(input.accountIdOf(row))));
      remaining = remaining.filter((row) => !banned.has(input.accountIdOf(row)));
    }
  }
}
