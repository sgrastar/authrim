/**
 * Credential Status Slot Reservation
 *
 * Reserves an unpredictable slot on a Token Status List and records the credential as `pending`
 * in one D1 `batch()`:
 * 1. `UPDATE status_lists SET used_count = used_count + 1, last_operation_id = ? ... WHERE
 *    state = 'active' AND used_count < capacity / 2` (the half-capacity limit keeps index
 *    collisions rare and is enforced by the SQL, not by a prior read);
 * 2. `INSERT INTO issued_credentials ... SELECT ... WHERE EXISTS (list carries this operation id)`
 *    under the unique `(status_list_internal_id, status_list_index)` index.
 * An index collision is a constraint error that rolls the whole batch back (counter included) and
 * is retried with a new index; zero rows means the list reached half capacity, so it is sealed and
 * a new list is used.
 */

import type { DatabaseAdapter } from '../db/adapter';
import {
  ISSUANCE_RECORD_COLUMNS,
  credentialIssuanceRecordValues,
  type CredentialIssuanceRecord,
} from '../repositories/vc/issued-credential';
import { D1StatusListRepository } from '../repositories/vc/status-list';
import {
  IETF_TSL_FORMAT,
  TSL_STATUS_VALID,
  bitOrderForFormat,
  decodeStatusListBytes,
  isStatusListFormat,
  readStatusEntry,
} from './status-list-codec';
import { StatusListManager, type StatusListPurpose } from './status-list-manager';

export interface ReserveCredentialStatusSlotInput {
  tenantId: string;
  userId: string;
  credentialType: string;
  /** Credential format, e.g. 'dc+sd-jwt' */
  format: string;
  holderBinding?: object | null;
  /** Signed credential expiry (`exp`, epoch seconds) */
  expiresAt?: number | null;
  purpose?: StatusListPurpose;
  /** How and for whom the credential is issued (core migration 010); legacy callers omit it */
  issuance?: CredentialIssuanceRecord;
  /**
   * The credential is a HAIP credential: it is reserved only on a list marked
   * `status_lists.haip_signing_required = 1` (its status list tokens keep x5c); every other
   * credential is reserved only on an unmarked list. A list's kind is fixed when it is created.
   */
  haipSigning?: boolean;
  now?: number;
}

export interface ReservedCredentialStatusSlot {
  /** issued_credentials.public_id */
  credentialId: string;
  credentialInternalId: string;
  /** status_lists.public_id (the list URI path segment) */
  listId: string;
  listInternalId: string;
  index: number;
}

/** Index collisions are rare (list under half full): this many draws fail with negligible odds */
const MAX_COLLISION_RETRIES = 32;
const MAX_LIST_ROLLOVERS = 4;

interface ActiveList {
  internal_id: string;
  id: string;
  capacity: number;
}

/** Uniform draw in [0, capacity) for a power-of-two capacity */
function randomIndex(capacity: number): number {
  const mask = capacity - 1;
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return bytes[0] & mask;
}

/**
 * Only a unique violation is retried: a slot collision, or the row of a batch that committed but
 * whose response was lost (the caller checks for its own row first). A CHECK or foreign key
 * violation is a real error and goes back to the caller unchanged.
 */
function isUniqueConstraintError(error: unknown): boolean {
  const { message, code } = (error ?? {}) as { message?: unknown; code?: unknown };
  if (code === '23505') return true;
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(
    typeof message === 'string' ? message : String(error)
  );
}

async function findUsableList(
  adapter: DatabaseAdapter,
  tenantId: string,
  purpose: StatusListPurpose,
  haipSigning: 0 | 1
): Promise<ActiveList | null> {
  // Two separate kinds of list: a HAIP reservation only ever uses a list marked HAIP, any other
  // reservation only an unmarked one.
  return adapter.queryOne<ActiveList>(
    `SELECT internal_id, public_id AS id, capacity FROM status_lists
      WHERE tenant_id = ? AND purpose = ? AND state = 'active' AND format = ?
        AND haip_signing_required = ? AND used_count < capacity / 2
      ORDER BY created_at DESC LIMIT 1`,
    [tenantId, purpose, IETF_TSL_FORMAT, haipSigning]
  );
}

/**
 * The slot an earlier attempt of this very reservation committed (its response was lost), read
 * back in full from the stored row: list, internal list id and index all come from that row.
 */
async function findOwnReservation(
  adapter: DatabaseAdapter,
  tenantId: string,
  credentialId: string,
  credentialInternalId: string
): Promise<ReservedCredentialStatusSlot | null> {
  const row = await adapter.queryOne<{
    status_list_id: string;
    status_list_internal_id: string;
    status_list_index: number;
  }>(
    `SELECT status_list_id, status_list_internal_id, status_list_index FROM issued_credentials
      WHERE tenant_id = ? AND public_id = ?`,
    [tenantId, credentialId]
  );
  if (!row) return null;
  return {
    credentialId,
    credentialInternalId,
    listId: row.status_list_id,
    listInternalId: row.status_list_internal_id,
    index: row.status_list_index,
  };
}

interface DecodedList {
  bytes: Uint8Array;
  bits: number;
  format: 'ietf_tsl_v1' | 'w3c_bitstring_v1';
}

/** Whether the list entry at `index` holds the valid status (decoded lists cached per call). */
async function entryIsValid(
  adapter: DatabaseAdapter,
  tenantId: string,
  listInternalId: string,
  index: number,
  cache: Map<string, DecodedList>
): Promise<boolean> {
  let decoded = cache.get(listInternalId);
  if (!decoded) {
    const row = await adapter.queryOne<{ encoded_list: string; bits: number; format: string }>(
      'SELECT encoded_list, bits, format FROM status_lists WHERE internal_id = ? AND tenant_id = ?',
      [listInternalId, tenantId]
    );
    if (!row || !isStatusListFormat(row.format)) return false;
    decoded = {
      bytes: await decodeStatusListBytes(row.encoded_list, row.format),
      bits: Number(row.bits),
      format: row.format,
    };
    cache.set(listInternalId, decoded);
  }
  return (
    readStatusEntry(decoded.bytes, index, decoded.bits, bitOrderForFormat(decoded.format)) ===
    TSL_STATUS_VALID
  );
}

export async function reserveCredentialStatusSlot(
  adapter: DatabaseAdapter,
  input: ReserveCredentialStatusSlotInput
): Promise<ReservedCredentialStatusSlot> {
  const { tenantId, userId, credentialType, format } = input;
  const purpose = input.purpose ?? 'revocation';
  const now = input.now ?? Date.now();
  const credentialId = crypto.randomUUID();
  const credentialInternalId = crypto.randomUUID();
  // Validated before any write: an incomplete end-user record never reaches the database.
  const issuanceValues = credentialIssuanceRecordValues(input.issuance);
  // A HAIP issuance uses only HAIP-marked lists (status list tokens then carry x5c), any other
  // issuance only unmarked ones. A list's flag is set at creation and never changes.
  const haipSigning =
    input.haipSigning === true ||
    input.issuance?.issuanceMode === 'admin_haip' ||
    input.issuance?.issuanceMode === 'end_user_haip'
      ? 1
      : (0 as 0 | 1);
  const manager = new StatusListManager(new D1StatusListRepository(adapter));

  let collisions = 0;
  let rollovers = 0;
  const decodedLists = new Map<string, DecodedList>();
  let list = await findUsableList(adapter, tenantId, purpose, haipSigning);

  while (true) {
    if (!list) {
      // Lists at half capacity are done: seal them, then start a new one.
      const sealedAt = new Date(now).toISOString();
      await adapter.execute(
        `UPDATE status_lists SET state = 'sealed', sealed_at = ?, updated_at = ?
          WHERE tenant_id = ? AND purpose = ? AND state = 'active' AND format = ?
            AND haip_signing_required = ? AND used_count >= capacity / 2`,
        [sealedAt, sealedAt, tenantId, purpose, IETF_TSL_FORMAT, haipSigning]
      );
      const created = await manager.createStatusList(
        tenantId,
        purpose,
        undefined,
        undefined,
        haipSigning === 1
      );
      list = { internal_id: created.internal_id, id: created.id, capacity: created.capacity };
    }

    const index = randomIndex(list.capacity);
    // An entry that is not valid already carries a status, e.g. from a credential whose row did
    // not come back with a partial restore: a new credential must never start out revoked.
    if (!(await entryIsValid(adapter, tenantId, list.internal_id, index, decodedLists))) {
      if (++collisions > MAX_COLLISION_RETRIES) {
        throw new Error('credential_status_slot_unavailable');
      }
      continue;
    }
    const operationId = crypto.randomUUID();
    const isoNow = new Date(now).toISOString();

    let results;
    try {
      results = await adapter.batch([
        {
          sql: `UPDATE status_lists
                   SET used_count = used_count + 1, last_operation_id = ?, updated_at = ?
                 WHERE internal_id = ? AND tenant_id = ? AND state = 'active' AND format = ?
                   AND haip_signing_required = ? AND used_count < capacity / 2`,
          params: [operationId, isoNow, list.internal_id, tenantId, IETF_TSL_FORMAT, haipSigning],
        },
        {
          sql: `INSERT INTO issued_credentials (
                  internal_id, public_id, tenant_id, user_id, credential_type, format, claims,
                  status, status_list_id, status_list_internal_id, status_list_index,
                  holder_binding, expires_at, created_at, updated_at,
                  ${ISSUANCE_RECORD_COLUMNS.join(', ')})
                SELECT ?, ?, ?, ?, ?, ?, '{}', 'pending', ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?,
                       ${ISSUANCE_RECORD_COLUMNS.map(() => '?').join(', ')}
                 WHERE EXISTS (
                   SELECT 1 FROM status_lists WHERE internal_id = ? AND last_operation_id = ?)`,
          params: [
            credentialInternalId,
            credentialId,
            tenantId,
            userId,
            credentialType,
            format,
            list.id,
            list.internal_id,
            index,
            input.holderBinding ? JSON.stringify(input.holderBinding) : null,
            input.expiresAt ?? null,
            now,
            now,
            ...issuanceValues,
            list.internal_id,
            operationId,
          ],
        },
      ]);
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      // The batch rolled back. If an earlier attempt of this very reservation committed (its
      // response was lost), the row exists at its slot; otherwise this index was taken.
      const existing = await findOwnReservation(
        adapter,
        tenantId,
        credentialId,
        credentialInternalId
      );
      if (existing) return existing;
      if (++collisions > MAX_COLLISION_RETRIES) {
        throw new Error('credential_status_slot_unavailable');
      }
      continue;
    }

    const [counter, inserted] = results;
    if (counter.rowsAffected === 1 && inserted.rowsAffected === 1) {
      return {
        credentialId,
        credentialInternalId,
        listId: list.id,
        listInternalId: list.internal_id,
        index,
      };
    }
    if (counter.rowsAffected !== 0 || inserted.rowsAffected !== 0) {
      throw new Error('credential_status_reservation_inconsistent');
    }

    // (0, 0) can also be the re-execution of a batch that already committed: never move on to
    // another list before checking for this reservation's own row.
    const committed = await findOwnReservation(
      adapter,
      tenantId,
      credentialId,
      credentialInternalId
    );
    if (committed) return committed;

    // The list reached half capacity (or was sealed): seal it and move on to another list.
    if (++rollovers > MAX_LIST_ROLLOVERS) throw new Error('credential_status_slot_unavailable');
    await adapter.execute(
      `UPDATE status_lists SET state = 'sealed', sealed_at = ?, updated_at = ?
        WHERE internal_id = ? AND tenant_id = ? AND state = 'active'
          AND haip_signing_required = ? AND used_count >= capacity / 2`,
      [isoNow, isoNow, list.internal_id, tenantId, haipSigning]
    );
    list = await findUsableList(adapter, tenantId, purpose, haipSigning);
  }
}
