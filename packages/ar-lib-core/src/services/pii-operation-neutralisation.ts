import type { PreparedStatement } from '../db/adapter';

/**
 * The PII identity operations of an erased account, made terminal and value-free: one table, per
 * `operation_kind`, of what the account erasure writes (`PII_OPERATION_ERASURE_SET_SQL`) and when a
 * row counts as neutralised (`PII_OPERATION_NEUTRALISED_SQL`). The erasure and the deletion's
 * verification both read it, so they cannot drift apart.
 *
 * | kind                     | erasure                                     | neutralised ⇔                         |
 * |--------------------------|---------------------------------------------|---------------------------------------|
 * | `identifier_challenge`   | consumed, no verifier, no raw value         | consumed (with a time), no verifier, no raw value |
 * | `identifier_replacement` | canceled unless completed, no lease, no raw | completed/canceled, no raw, no lease  |
 * | `external_unlink`        | blocked unless completed, no lease, no raw  | completed/blocked, no raw             |
 * | `guest_upgrade`          | canceled unless completed, no raw/verifier  | completed/canceled, no raw, no verifier |
 *
 * Why terminal is enough: consuming a challenge needs `state = 'sent' AND consumed_at IS NULL`
 * and a verifier match, its delivery `state = 'pending'`; the replacement coordinator, the unlink
 * worker and the guest upgrade claim only non-terminal states. A PII-only erasure (the account
 * stays) keeps its own statements and is not covered here.
 */

/** Every value of `pii_identity_operations.operation_kind` (the table's CHECK). */
export const PII_OPERATION_KINDS = [
  'identifier_challenge',
  'identifier_replacement',
  'external_unlink',
  'guest_upgrade',
] as const;

/**
 * The SET clause of the erasure, one assignment per column, each a CASE on `operation_kind`.
 * Every expression reads the row as it was (SQL evaluates a SET on the old row). Three
 * parameters: the consume time, the erasure time and `updated_at` (`piiOperationErasureSetParams`).
 */
export const PII_OPERATION_ERASURE_SET_SQL = `state = CASE
      WHEN operation_kind = 'identifier_challenge' THEN 'consumed'
      WHEN state = 'completed' THEN state
      WHEN operation_kind = 'external_unlink' THEN 'blocked'
      ELSE 'canceled'
    END,
    consumed_at = CASE
      WHEN operation_kind = 'identifier_challenge' THEN COALESCE(consumed_at, ?)
      ELSE consumed_at
    END,
    challenge_verifier = CASE
      WHEN operation_kind IN ('identifier_challenge', 'guest_upgrade') THEN NULL
      ELSE challenge_verifier
    END,
    raw_payload_json = NULL,
    projections_json = CASE
      WHEN operation_kind = 'guest_upgrade' THEN NULL
      ELSE projections_json
    END,
    raw_values_erased_at = COALESCE(raw_values_erased_at, ?),
    error_code = CASE
      WHEN operation_kind = 'identifier_replacement' AND state NOT IN ('completed', 'canceled')
        THEN 'account_deleted'
      WHEN operation_kind = 'external_unlink' AND state <> 'completed' THEN 'account_deleted'
      ELSE error_code
    END,
    lease_owner = NULL,
    lease_expires_at = NULL,
    next_attempt_at = NULL,
    updated_at = ?`;

export function piiOperationErasureSetParams(now: number): unknown[] {
  return [now, now, now];
}

/** A row the erasure has made terminal and value-free (the same per-kind table). */
export const PII_OPERATION_NEUTRALISED_SQL = `(
    (operation_kind = 'identifier_challenge' AND state = 'consumed' AND consumed_at IS NOT NULL
      AND challenge_verifier IS NULL AND raw_payload_json IS NULL)
    OR (operation_kind = 'identifier_replacement' AND state IN ('completed', 'canceled')
      AND raw_payload_json IS NULL AND lease_owner IS NULL)
    OR (operation_kind = 'external_unlink' AND state IN ('completed', 'blocked')
      AND raw_payload_json IS NULL)
    OR (operation_kind = 'guest_upgrade' AND state IN ('completed', 'canceled')
      AND raw_payload_json IS NULL AND challenge_verifier IS NULL)
  )`;

/**
 * The operations that belong to an account, per kind: the identifier operations name it by its
 * user id (self-service, SCIM) or its account id; a guest upgrade by its user id. No state: the
 * verification must select by ownership only, never by what the write changes.
 */
export const PII_OPERATION_OWNERSHIP_SQL = `tenant_id = ? AND (
    (operation_kind <> 'guest_upgrade' AND account_id IN (?, ?))
    OR (operation_kind = 'guest_upgrade' AND user_id = ?)
  )`;

export function piiOperationOwnershipParams(tenantId: string, userId: string): unknown[] {
  return [tenantId, userId, `account:${userId}`, userId];
}

/** The account erasure's single UPDATE over every operation the account owns. */
export function accountPiiOperationErasureStatement(input: {
  tenantId: string;
  userId: string;
  now: number;
}): PreparedStatement {
  return {
    sql: `UPDATE pii_identity_operations SET ${PII_OPERATION_ERASURE_SET_SQL}
           WHERE ${PII_OPERATION_OWNERSHIP_SQL}`,
    params: [
      ...piiOperationErasureSetParams(input.now),
      ...piiOperationOwnershipParams(input.tenantId, input.userId),
    ],
  };
}

/** How many of the account's operations are not neutralised (the verification wants 0). */
export const ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL = `SELECT COUNT(*) AS count
    FROM pii_identity_operations
   WHERE ${PII_OPERATION_OWNERSHIP_SQL} AND NOT ${PII_OPERATION_NEUTRALISED_SQL}`;
