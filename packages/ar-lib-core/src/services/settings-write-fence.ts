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
 * A decision may also cover a write of another database, which no batch can hold together with the
 * fence. Such a writer moves the fence in the batch that records its intent, before the write is
 * made, and names the intent in the fence (`statementsNaming`). The write is then still open: it
 * may commit later, or never. So a writer that reads a fence naming a write (`namedWrite`) must
 * know that write to be decided before it reads anything its own decision rests on. At most one
 * write is ever open: nobody moves the fence under a decision without having looked at the one it
 * names, and a move that names none leaves the name in place.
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

/** A write of another database, made after the batch that moved the fence. */
export interface FencedOutsideWrite {
  /** The ID of the audit record of the write's intent, committed with the fence. */
  readonly intentId: string;
  readonly tenantId: string;
  /** When the intent was made (epoch milliseconds). */
  readonly requestedAt: number;
}

/** A fence that can also be moved for a write of another database. */
export interface OutsideWriteFence extends SettingsWriteFence {
  /** The last write of another database the fence was moved for: perhaps still open. */
  readonly namedWrite: FencedOutsideWrite | null;
  /** `statements`, also naming the write that follows the batch they are in. */
  statementsNaming(this: void, write: FencedOutsideWrite): readonly PreparedStatement[];
}

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'>;

function namedWriteOf(json: string | null): FencedOutsideWrite | null {
  if (json === null) return null;
  const named = (JSON.parse(json) as { outside_write?: Partial<FencedOutsideWrite> }).outside_write;
  if (
    typeof named?.intentId !== 'string' ||
    typeof named.tenantId !== 'string' ||
    !Number.isSafeInteger(named.requestedAt)
  )
    throw new Error('settings_write_fence_invalid');
  return named as FencedOutsideWrite;
}

/** Reads the fence, making its row the first time. */
export async function readSettingsWriteFence(
  database: Database,
  { scopeId, name }: SettingsWriteFenceKey,
  now: number = Date.now()
): Promise<OutsideWriteFence> {
  const key = [scopeId, FENCE_NAMESPACE, `settings_fence:${name}`];
  const read = async (): Promise<{ epoch: number; named: string | null } | null> => {
    const row = await database.queryOne<{ epoch: number | string; named: string | null }>(
      `SELECT epoch_or_version AS epoch, value_json AS named FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
      key,
      { consistencyClass: 'primary_required' }
    );
    if (!row) return null;
    const epoch = Number(row.epoch);
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('settings_write_fence_invalid');
    return { epoch, named: row.named ?? null };
  };
  let found = await read();
  if (found === null) {
    await database.execute(
      `INSERT INTO admin_coordination_state
         (scope_id, namespace, state_key, epoch_or_version, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
      [...key, now]
    );
    found = await read();
    if (found === null) throw new Error('settings_write_fence_missing');
  }
  const { epoch } = found;
  return {
    namedWrite: namedWriteOf(found.named),
    statements: [
      {
        sql: `UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version + 1
               WHERE scope_id = ? AND namespace = ? AND state_key = ? AND epoch_or_version = ?`,
        params: [...key, epoch],
        expectedRowsAffected: 1,
      },
    ],
    statementsNaming: (write) => [
      {
        sql: `UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version + 1, value_json = ?
               WHERE scope_id = ? AND namespace = ? AND state_key = ? AND epoch_or_version = ?`,
        params: [JSON.stringify({ outside_write: write }), ...key, epoch],
        expectedRowsAffected: 1,
      },
    ],
    moved: async () => (await read())?.epoch !== epoch,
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
