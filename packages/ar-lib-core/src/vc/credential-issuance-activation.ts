/**
 * Activation of an end-user credential that replaces the user's earlier one for the same wallet
 * (Phase 1C, C4; design §2: one credential per tenant, user, configuration, wallet client and
 * wallet instance key).
 *
 * One unit does three things together: the new `pending` row becomes `active`, the earlier
 * `active` row of the same wallet instance is revoked as `replaced` (its status list entry set
 * invalid), and the two audit rows are written. It follows the pattern of
 * `transitionCredentialStatus`: every statement is guarded, a batch commits all or nothing, and
 * the row counts are checked:
 *
 * 1. the earlier credential's list update is guarded by its `version`, by the credential still
 *    being active at its slot, and by the NEW row still being `pending` (so a revocation of the new
 *    row while it was being signed leaves the earlier credential untouched);
 * 2. the earlier row is revoked, then the new row activated, both only while the list carries this
 *    unit's operation id. The earlier row must be revoked first: the unique partial index of
 *    migration 010 (one active credential per wallet instance) is evaluated per statement;
 * 3. both audit rows land only while the list carries the operation id.
 *
 * With no earlier credential the unit is the new row's activation and its audit row. A concurrent
 * activation for the same wallet makes one of the two violate the unique index; that unit rolls
 * back, is read again, and then replaces the winner (so exactly one credential stays active).
 */

import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type { CredentialStatus } from '../repositories/vc/issued-credential';
import { auditStatement, runAtomically } from './credential-status-unit';
import {
  TSL_STATUS_INVALID,
  bitOrderForFormat,
  decodeStatusListBytes,
  encodeStatusListBytes,
  isStatusListFormat,
  isValidStatusBits,
  statusListByteLength,
  writeStatusEntry,
} from './status-list-codec';

export const END_USER_ISSUED_AUDIT_EVENT = 'credential.issued.end_user';
export const END_USER_REPLACED_AUDIT_EVENT = 'credential.revoked.replaced';
export const END_USER_REPLACED_REASON = 'replaced';

export interface ActivateEndUserCredentialReplacingInput {
  tenantId: string;
  /** The new credential's public id; its row is `pending`. */
  credentialId: string;
  /** Epoch milliseconds (row times and audit times). */
  now?: number;
}

export type ActivateEndUserCredentialReplacingResult =
  /** The new credential is active (also when a re-run finds it already so: no second audit row). */
  | { outcome: 'activated'; replacedCredentialId?: string }
  /** The new row is not `pending` (revoked meanwhile, or missing): nothing changed. */
  | { outcome: 'new_not_pending'; current: CredentialStatus | null }
  /** Bounded retries exhausted. */
  | { outcome: 'conflict' };

const MAX_ATTEMPTS = 5;

interface NewCredentialRow {
  status: CredentialStatus;
  user_id: string;
  credential_configuration_id: string;
  wallet_client_id: string;
  wallet_instance_key_thumbprint: string;
  included_claims: string;
  claims_digest_key_generation: number | string;
  policy_revision: number | string;
  consent_id: string;
}

interface PreviousCredentialRow {
  public_id: string;
  status_list_internal_id: string | null;
  status_list_index: number | null;
}

interface ListRow {
  encoded_list: string;
  version: number;
  format: string;
  bits: number;
  capacity: number;
}

function jitter(attempt: number): Promise<void> {
  const delay = 5 * (attempt + 1) + Math.floor(Math.random() * 20);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * A unique violation on `issued_credentials` (the one-active-credential-per-wallet index). A
 * collision on the audit row's id is a different thing (a reused audit id): it is thrown, not
 * retried, so the credential is never changed under a wrong audit trail.
 */
export function isActiveWalletConflict(error: unknown): boolean {
  const { message, code, constraint } = (error ?? {}) as {
    message?: unknown;
    code?: unknown;
    constraint?: unknown;
  };
  // PostgreSQL: by SQLSTATE and constraint name, because the message text is localised.
  if (code === '23505' && typeof constraint === 'string') {
    return /issued_credentials/i.test(constraint);
  }
  const text = typeof message === 'string' ? message : String(error);
  return (
    /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(text) &&
    /issued_credentials/i.test(text)
  );
}

function includedClaimNames(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string')
      : [];
  } catch {
    return [];
  }
}

export async function activateEndUserCredentialReplacing(
  adapter: DatabaseAdapter,
  input: ActivateEndUserCredentialReplacingInput
): Promise<ActivateEndUserCredentialReplacingResult> {
  const { tenantId, credentialId } = input;
  const now = input.now ?? Date.now();
  const revokedAt = new Date(now).toISOString();

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await jitter(attempt);

    const created = await adapter.queryOne<NewCredentialRow>(
      `SELECT status, user_id, credential_configuration_id, wallet_client_id,
              wallet_instance_key_thumbprint, included_claims, claims_digest_key_generation,
              policy_revision, consent_id
         FROM issued_credentials
        WHERE tenant_id = ? AND public_id = ? AND issuance_mode = 'end_user_haip'`,
      [tenantId, credentialId]
    );
    if (!created) return { outcome: 'new_not_pending', current: null };
    // A re-run after a committed unit: done, and no second audit row.
    if (created.status === 'active') return { outcome: 'activated' };
    if (created.status !== 'pending') {
      return { outcome: 'new_not_pending', current: created.status };
    }

    const issuedAudit = (previousId?: string) => ({
      id: `${credentialId}:issued`,
      eventType: END_USER_ISSUED_AUDIT_EVENT,
      actorType: 'end_user',
      actorId: created.user_id,
      reasonCode: 'credential_issued',
      // Names and revisions only; never a claim value.
      payload: {
        consent_id: created.consent_id,
        wallet_client_id: created.wallet_client_id,
        included_claims: includedClaimNames(created.included_claims),
        policy_revision: Number(created.policy_revision),
        claims_digest_key_generation: Number(created.claims_digest_key_generation),
        ...(previousId ? { replaced_credential_id: previousId } : {}),
      },
    });

    // The earlier active credential of this wallet instance (the unique index allows one).
    const previous = await adapter.queryOne<PreviousCredentialRow>(
      `SELECT public_id, status_list_internal_id, status_list_index
         FROM issued_credentials
        WHERE tenant_id = ? AND user_id = ? AND credential_configuration_id = ?
          AND wallet_client_id = ? AND wallet_instance_key_thumbprint = ?
          AND issuance_mode = 'end_user_haip' AND status = 'active' AND public_id <> ?`,
      [
        tenantId,
        created.user_id,
        created.credential_configuration_id,
        created.wallet_client_id,
        created.wallet_instance_key_thumbprint,
        credentialId,
      ]
    );

    const newIsPending = `EXISTS (SELECT 1 FROM issued_credentials
                                  WHERE tenant_id = ? AND public_id = ? AND status = 'pending'
                                    AND issuance_mode = 'end_user_haip')`;
    const newIsPendingParams = [tenantId, credentialId];

    let statements: PreparedStatement[];
    if (!previous) {
      statements = [
        auditStatement(
          issuedAudit(),
          tenantId,
          credentialId,
          'active',
          now,
          newIsPending,
          newIsPendingParams
        ),
        {
          sql: `UPDATE issued_credentials SET status = 'active', updated_at = ?
                 WHERE tenant_id = ? AND public_id = ? AND status = 'pending'
                   AND issuance_mode = 'end_user_haip'`,
          params: [now, tenantId, credentialId],
        },
      ];
    } else {
      if (previous.status_list_internal_id === null || previous.status_list_index === null) {
        // A reserved row always has its slot; without one the entry cannot be revoked.
        throw new Error('credential_status_list_missing');
      }
      const list = await adapter.queryOne<ListRow>(
        `SELECT encoded_list, version, format, bits, capacity
           FROM status_lists WHERE internal_id = ? AND tenant_id = ?`,
        [previous.status_list_internal_id, tenantId]
      );
      if (!list) throw new Error('credential_status_list_missing');
      if (!isStatusListFormat(list.format) || !isValidStatusBits(list.bits)) {
        throw new Error('credential_status_list_unsupported');
      }
      const bytes = await decodeStatusListBytes(
        list.encoded_list,
        list.format,
        statusListByteLength(list.capacity, list.bits)
      );
      writeStatusEntry(
        bytes,
        previous.status_list_index,
        list.bits,
        bitOrderForFormat(list.format),
        // The same value a revocation writes (`statusEntryValueFor(format, 'revoked')`).
        TSL_STATUS_INVALID
      );
      const encoded = await encodeStatusListBytes(bytes, list.format);
      const operationId = crypto.randomUUID();
      const listWon = `EXISTS (SELECT 1 FROM status_lists WHERE internal_id = ? AND last_operation_id = ?)`;
      const listWonParams = [previous.status_list_internal_id, operationId];
      statements = [
        {
          sql: `UPDATE status_lists
                   SET encoded_list = ?, version = version + 1, last_operation_id = ?, updated_at = ?
                 WHERE internal_id = ? AND tenant_id = ? AND version = ?
                   AND EXISTS (
                     SELECT 1 FROM issued_credentials
                      WHERE tenant_id = ? AND public_id = ? AND status = 'active'
                        AND status_list_internal_id = ? AND status_list_index = ?
                        AND user_id = ? AND credential_configuration_id = ?
                        AND issuance_mode = 'end_user_haip'
                        AND wallet_client_id = ? AND wallet_instance_key_thumbprint = ?)
                   AND ${newIsPending}`,
          params: [
            encoded,
            operationId,
            revokedAt,
            previous.status_list_internal_id,
            tenantId,
            list.version,
            tenantId,
            previous.public_id,
            previous.status_list_internal_id,
            previous.status_list_index,
            created.user_id,
            created.credential_configuration_id,
            created.wallet_client_id,
            created.wallet_instance_key_thumbprint,
            ...newIsPendingParams,
          ],
        },
        {
          // The earlier credential first: the unique index allows one active row per wallet.
          sql: `UPDATE issued_credentials
                   SET status = 'revoked', revoked_at = COALESCE(?, revoked_at),
                       revoked_reason = COALESCE(?, revoked_reason), updated_at = ?
                 WHERE tenant_id = ? AND public_id = ? AND status = 'active'
                   AND issuance_mode = 'end_user_haip' AND ${listWon}`,
          params: [
            revokedAt,
            END_USER_REPLACED_REASON,
            now,
            tenantId,
            previous.public_id,
            ...listWonParams,
          ],
        },
        {
          sql: `UPDATE issued_credentials SET status = 'active', updated_at = ?
                 WHERE tenant_id = ? AND public_id = ? AND status = 'pending'
                   AND issuance_mode = 'end_user_haip' AND ${listWon}`,
          params: [now, tenantId, credentialId, ...listWonParams],
        },
        auditStatement(
          {
            id: `${credentialId}:replaced:${previous.public_id}`,
            eventType: END_USER_REPLACED_AUDIT_EVENT,
            actorType: 'end_user',
            actorId: created.user_id,
            reasonCode: END_USER_REPLACED_REASON,
            payload: {
              previous_credential_id: previous.public_id,
              replaced_by_credential_id: credentialId,
            },
          },
          tenantId,
          previous.public_id,
          'revoked',
          now,
          listWon,
          listWonParams
        ),
        auditStatement(
          issuedAudit(previous.public_id),
          tenantId,
          credentialId,
          'active',
          now,
          listWon,
          listWonParams
        ),
      ];
    }

    try {
      const outcome = await runAtomically(adapter, statements);
      if (outcome.applied) {
        return previous
          ? { outcome: 'activated', replacedCredentialId: previous.public_id }
          : { outcome: 'activated' };
      }
    } catch (error) {
      // A concurrent activation for the same wallet won the unique index: the unit rolled back as
      // a whole, so read again and replace the winner.
      if (!isActiveWalletConflict(error)) throw error;
    }
  }

  return { outcome: 'conflict' };
}
