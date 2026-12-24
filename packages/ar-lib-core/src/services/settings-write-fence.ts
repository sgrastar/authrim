/**
 * A fence for writes of `settings_documents` whose decision reads more rows than the write itself
 * checks (a judgement over several documents, a limit on a number of rows). Each such writer:
 *
 * 1. reads the fence (`readSettingsWriteFence`) before anything its decision reads;
 * 2. decides;
 * 3. commits the fence's statement in the same atomic batch as the write. The statement moves the
 *    fence on, and only from the value read, so of two writers whose reads and commits overlap at
 *    most one commits; the other's batch is rolled back.
 *
 * The fence is the `epoch_or_version` of one `admin_coordination_state` row, made when it is first
 * needed. It is in the `scheduled_task_lease` namespace, the table's namespace of locks: never
 * exported or restored with a tenant, and losing a row loses nothing. No lease column is used: a
 * fence is held by nobody and never expires.
 *
 * It relies on the adapter rolling the whole batch back when `expectedRowsAffected` does not hold,
 * as the PostgreSQL adapter does (the D1 adapter reports the mismatch after its batch committed).
 */
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

const FENCE_NAMESPACE = 'scheduled_task_lease';
/** The scope of a fence of the whole deployment, as the namespace's other rows use it. */
export const DEPLOYMENT_FENCE_SCOPE = '__platform__';

export interface SettingsWriteFenceKey {
  /** `DEPLOYMENT_FENCE_SCOPE`, or the tenant whose rows the fence is for. */
  scopeId: string;
  /** What is fenced; the row's `state_key` is `settings_fence:<name>`. */
  name: string;
}

export interface SettingsWriteFence {
  /** Moves the fence on from the value read; the batch it is in fails when it has moved. */
  readonly statements: readonly PreparedStatement[];
  /**
   * Whether the fence is no longer where it was read. After a batch with `statements` that is
   * known to be rolled back (`batchWasRolledBack`), it tells that another writer came first; after
   * any other failure it tells nothing, since the batch itself may have moved it.
   */
  moved(this: void): Promise<boolean>;
}

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'>;

/** Reads the fence, making its row the first time. */
export async function readSettingsWriteFence(
  database: Database,
  { scopeId, name }: SettingsWriteFenceKey,
  now: number = Date.now()
): Promise<SettingsWriteFence> {
  const key = [scopeId, FENCE_NAMESPACE, `settings_fence:${name}`];
  const read = async (): Promise<number | null> => {
    const row = await database.queryOne<{ epoch: number | string }>(
      `SELECT epoch_or_version AS epoch FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
      key,
      { consistencyClass: 'primary_required' }
    );
    if (!row) return null;
    const epoch = Number(row.epoch);
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('settings_write_fence_invalid');
    return epoch;
  };
  let epoch = await read();
  if (epoch === null) {
    await database.execute(
      `INSERT INTO admin_coordination_state
         (scope_id, namespace, state_key, epoch_or_version, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
      [...key, now]
    );
    epoch = await read();
    if (epoch === null) throw new Error('settings_write_fence_missing');
  }
  return {
    statements: [
      {
        sql: `UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version + 1
               WHERE scope_id = ? AND namespace = ? AND state_key = ? AND epoch_or_version = ?`,
        params: [...key, epoch],
        expectedRowsAffected: 1,
      },
    ],
    moved: async () => (await read()) !== epoch,
  };
}

/**
 * Moves the fence on from wherever it is, making its row the first time: for a change of what the
 * fence's writers decide over that is not itself decided under the fence. Every writer that read
 * the fence before this then loses. Repeating it is harmless.
 */
export async function moveSettingsWriteFence(
  database: Pick<DatabaseAdapter, 'execute'>,
  { scopeId, name }: SettingsWriteFenceKey,
  now: number = Date.now()
): Promise<void> {
  await database.execute(
    `INSERT INTO admin_coordination_state
       (scope_id, namespace, state_key, epoch_or_version, updated_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
       epoch_or_version = admin_coordination_state.epoch_or_version + 1`,
    [scopeId, FENCE_NAMESPACE, `settings_fence:${name}`, now]
  );
}

/**
 * Whether a failed batch is known to have changed nothing because of what it found: a row count
 * that did not hold, a constraint, or the database choosing another transaction over it. False for
 * an answer that was lost, and for a batch that was tried again: an earlier try may have committed.
 */
export function batchWasRolledBack(error: unknown): boolean {
  const chain: unknown[] = [];
  for (let current: unknown = error; current && chain.length < 5; ) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === 'object' && key in value
      ? (value as Record<string, unknown>)[key]
      : undefined;
  if (chain.some((item) => Number(field(item, 'attempts')) > 1)) return false;
  return chain.some((item) => {
    const code = field(item, 'code');
    // Constraint violations; serialization failure; deadlock.
    if (typeof code === 'string' && /^(?:23\d{3}|40001|40P01)$/.test(code)) return true;
    const message = item instanceof Error ? item.message : '';
    return (
      message === 'database_batch_rows_affected_mismatch' ||
      /constraint failed|SQLITE_CONSTRAINT/.test(message)
    );
  });
}
