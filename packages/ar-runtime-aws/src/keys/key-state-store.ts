/**
 * A tenant's sealed signing-key state on AWS: one row of that tenant's core database.
 *
 *   core_coordination_state (scope_id = tenantId, namespace = 'key_manager_state',
 *                            state_key = 'current')
 *
 * `value_json` holds the envelope (key-manager-state-envelope.ts) and `epoch_or_version` its
 * revision, which is also the compare-and-swap column: the row's `epoch_or_version` always equals
 * the envelope's `revision`, and a reader that sees them differ fails closed.
 *
 * Built over the shared `DatabaseAdapter` (`?` placeholders), so the serving reader and the
 * maintenance writer use the same store. Writes are returned as prepared statements for a batch
 * the caller composes (the key-state write together with its audit record); a lost race rolls the
 * whole batch back and surfaces as `KeyStateConflictError`.
 */
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { parseKeyManagerStateEnvelope } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';

export const KEY_STATE_NAMESPACE = 'key_manager_state';
export const KEY_STATE_KEY = 'current';
/** As the envelope's tenant limit (key-manager-state-envelope.ts MAX_TENANT_ID_BYTES). */
const MAX_TENANT_ID_BYTES = 256;
/** The adapter's message when an `expectedRowsAffected` assertion fails (and the batch rolled back). */
const ROWS_AFFECTED_MISMATCH = 'database_batch_rows_affected_mismatch';

export type KeyStateStoreErrorCode = 'invalid_input' | 'row_invalid';

/** A refused write input, or a stored row that cannot be trusted. */
export class KeyStateStoreError extends Error {
  readonly code: KeyStateStoreErrorCode;

  constructor(code: KeyStateStoreErrorCode) {
    super(`key_state_store_${code}`);
    this.name = 'KeyStateStoreError';
    this.code = code;
  }
}

/**
 * Another writer changed (or created) the row first: the compare-and-swap matched no row, or the
 * insert found one. Nothing of the batch was committed.
 */
export class KeyStateConflictError extends Error {
  constructor() {
    super('key_state_conflict');
    this.name = 'KeyStateConflictError';
  }
}

/** The stored row and its envelope disagree, or the envelope belongs to another tenant. */
export class KeyStateRowMismatchError extends Error {
  constructor() {
    super('key_state_row_mismatch');
    this.name = 'KeyStateRowMismatchError';
  }
}

export interface StoredKeyState {
  /** The stored envelope, unparsed (`parseKeyManagerStateEnvelope` / `openKeyManagerState`). */
  envelope: unknown;
  /** The row's `epoch_or_version`. */
  revision: number;
}

export interface KeyStateWriteInput {
  tenantId: string;
  /** A sealed envelope for `tenantId`. */
  envelope: unknown;
  /** The revision read before the change; `null` when there was no row. */
  expectedRevision: number | null;
  now: number;
}

export interface KeyStateStore {
  read(tenantId: string): Promise<StoredKeyState | null>;
  /**
   * The statements that write the envelope, for a caller-composed atomic batch. The key-state
   * statement carries `expectedRowsAffected: 1`; the caller's other statements of the batch must
   * not use `expectedRowsAffected`, so that a mismatch can only mean a lost race
   * (`keyStateWriteError`).
   */
  statementsForWrite(input: KeyStateWriteInput): PreparedStatement[];
}

function assertTenantId(tenantId: unknown): asserts tenantId is string {
  if (
    typeof tenantId !== 'string' ||
    !tenantId ||
    new TextEncoder().encode(tenantId).length > MAX_TENANT_ID_BYTES
  )
    throw new KeyStateStoreError('invalid_input');
}

/** node-pg returns BIGINT as a string unless a type parser converts it. */
function revisionOf(value: unknown): number {
  const revision =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^(?:0|[1-9][0-9]{0,15})$/u.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new KeyStateStoreError('row_invalid');
  return revision;
}

export function createKeyStateStore(adapter: Pick<DatabaseAdapter, 'queryOne'>): KeyStateStore {
  return {
    async read(tenantId) {
      assertTenantId(tenantId);
      const row = await adapter.queryOne<{ epoch_or_version: unknown; value_json: unknown }>(
        `SELECT epoch_or_version, value_json FROM core_coordination_state
          WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
        [tenantId, KEY_STATE_NAMESPACE, KEY_STATE_KEY],
        { consistencyClass: 'primary_required' }
      );
      if (!row) return null;
      const revision = revisionOf(row.epoch_or_version);
      if (typeof row.value_json !== 'string') throw new KeyStateStoreError('row_invalid');
      let envelope: unknown;
      try {
        envelope = JSON.parse(row.value_json) as unknown;
      } catch {
        throw new KeyStateStoreError('row_invalid');
      }
      return { envelope, revision };
    },

    statementsForWrite({ tenantId, envelope, expectedRevision, now }) {
      assertTenantId(tenantId);
      if (!Number.isSafeInteger(now) || now < 0) throw new KeyStateStoreError('invalid_input');
      let parsed;
      try {
        parsed = parseKeyManagerStateEnvelope(envelope);
      } catch {
        throw new KeyStateStoreError('invalid_input');
      }
      if (parsed.tenantId !== tenantId) throw new KeyStateStoreError('invalid_input');
      const valueJson = JSON.stringify(parsed);
      if (expectedRevision === null) {
        if (parsed.revision < 1) throw new KeyStateStoreError('invalid_input');
        // ON CONFLICT DO NOTHING plus the row-count assertion: a second writer's insert affects
        // no row and rolls its batch back as a conflict, on both engines.
        return [
          {
            sql: `INSERT INTO core_coordination_state (
                    scope_id, namespace, state_key, epoch_or_version, value_json,
                    created_at, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
            params: [
              tenantId,
              KEY_STATE_NAMESPACE,
              KEY_STATE_KEY,
              parsed.revision,
              valueJson,
              now,
              now,
            ],
            expectedRowsAffected: 1,
          },
        ];
      }
      if (
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0 ||
        parsed.revision !== expectedRevision + 1
      )
        throw new KeyStateStoreError('invalid_input');
      return [
        {
          sql: `UPDATE core_coordination_state
                   SET value_json = ?, epoch_or_version = ?, updated_at = ?
                 WHERE scope_id = ? AND namespace = ? AND state_key = ?
                   AND epoch_or_version = ?`,
          params: [
            valueJson,
            parsed.revision,
            now,
            tenantId,
            KEY_STATE_NAMESPACE,
            KEY_STATE_KEY,
            expectedRevision,
          ],
          expectedRowsAffected: 1,
        },
      ];
    },
  };
}

/** The error to surface for a failed key-state batch: a lost race becomes `KeyStateConflictError`. */
export function keyStateWriteError(error: unknown): unknown {
  return error instanceof Error && error.message === ROWS_AFFECTED_MISMATCH
    ? new KeyStateConflictError()
    : error;
}
