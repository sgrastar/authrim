/**
 * Credential Status Transition
 *
 * The one write path for credential status changes (revoke, suspend, activate and the issuance
 * path's "abandon"). `issued_credentials` and `status_lists` live in the same tenant core DB, so a
 * change is one D1 `batch()`: the list bit and the credential row move together or not at all.
 *
 * A batch rolls back only on an error, not on a zero-row update, so both statements are guarded and
 * both row counts are checked:
 * 1. the list update is guarded by its `version` and by the credential still being in an allowed
 *    status at the expected list slot, and stamps a fresh `last_operation_id`;
 * 2. the credential update applies only while the list carries that operation id, i.e. only when
 *    statement 1 of the same batch won.
 * (1, 1) is success; (0, 0) means a concurrent change, so everything is re-read and recomputed.
 *
 * With `audit`, a `core_audit_events` insert joins the same unit and lands exactly when the
 * transition does (see `CredentialStatusTransitionAudit`). Without it nothing changes.
 */

import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type {
  CredentialIssuanceMode,
  CredentialStatus,
} from '../repositories/vc/issued-credential';
import {
  IETF_TSL_FORMAT,
  TSL_STATUS_SUSPENDED,
  TSL_STATUS_INVALID,
  TSL_STATUS_VALID,
  bitOrderForFormat,
  decodeStatusListBytes,
  encodeStatusListBytes,
  isStatusListFormat,
  isValidStatusBits,
  statusListByteLength,
  writeStatusEntry,
  type StatusListFormat,
} from './status-list-codec';

export type CredentialStatusTransitionTarget = 'revoked' | 'suspended' | 'active';

export interface CredentialStatusTransitionInput {
  tenantId: string;
  /** issued_credentials.public_id (what admin APIs use today) */
  credentialId: string;
  /** Allowed current statuses */
  from: CredentialStatus[];
  to: CredentialStatusTransitionTarget;
  /** Stored in revoked_reason when `to` is 'revoked' */
  reason?: string;
  /**
   * Owner constraints: the credential must belong to this user (and, when given, have this
   * configuration and issuance mode), in the read and in every write. A credential that does not
   * match is reported as `not_found`, like one that does not exist.
   */
  owner?: CredentialOwnerConstraint;
  /**
   * Written to `core_audit_events` in the same atomic unit as the transition: it exists exactly
   * when the credential moved. A transition that loses a race, is not allowed or is already done
   * writes nothing, and a re-run after a committed transition is `unchanged` (no second row).
   */
  audit?: CredentialStatusTransitionAudit;
  now?: number;
}

export interface CredentialStatusTransitionAudit {
  /**
   * Supplied by the caller (e.g. event id + credential id), unique per transition. It is the
   * primary key: reusing the id of a *different* transition makes the insert fail, which rolls
   * the whole unit back, so the credential is NOT changed and the error is thrown (fail closed).
   */
  id: string;
  eventType: string;
  actorType: string;
  actorId: string | null;
  reasonCode?: string;
  /** Must be a JSON object (the column has a CHECK); anything else rolls the unit back */
  payload?: Record<string, unknown>;
}

/**
 * Configuration and issuance mode are required so a user's end-user credential and an
 * administrator credential of the same user id never match each other's owner.
 */
export interface CredentialOwnerConstraint {
  userId: string;
  credentialConfigurationId: string;
  issuanceMode: CredentialIssuanceMode;
}

export type CredentialStatusTransitionResult =
  | { outcome: 'changed'; previous: CredentialStatus }
  /** Already in `to` */
  | { outcome: 'unchanged' }
  | { outcome: 'not_found' }
  /** The current status is not in `from` (and is not `to`) */
  | { outcome: 'not_allowed'; current: CredentialStatus }
  /** Bounded retries exhausted */
  | { outcome: 'conflict' };

const MAX_ATTEMPTS = 5;

interface CredentialRow {
  status: CredentialStatus;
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

/** Entry value a target status is stored as in a list of the given format */
export function statusEntryValueFor(
  format: StatusListFormat,
  to: CredentialStatusTransitionTarget
): number {
  if (to === 'active') return TSL_STATUS_VALID;
  if (to === 'revoked') return TSL_STATUS_INVALID;
  // The W3C Bitstring format has one bit: suspended is "set", as before.
  return format === IETF_TSL_FORMAT ? TSL_STATUS_SUSPENDED : TSL_STATUS_INVALID;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/** The owner conditions as an `AND ...` SQL fragment over the given table alias or name. */
function ownerClause(owner: CredentialOwnerConstraint | undefined): {
  sql: string;
  params: string[];
} {
  if (!owner) return { sql: '', params: [] };
  const sql = ' AND user_id = ? AND credential_configuration_id = ? AND issuance_mode = ?';
  const params = [owner.userId, owner.credentialConfigurationId, owner.issuanceMode];
  return { sql, params };
}

function jitter(attempt: number): Promise<void> {
  const delay = 5 * (attempt + 1) + Math.floor(Math.random() * 20);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

const bigint = (placeholder = '?') => `CAST(${placeholder} AS BIGINT)`;
const text = (placeholder = '?') => `CAST(${placeholder} AS TEXT)`;

/**
 * `core_audit_events` insert guarded by `guardSql`. No `ON CONFLICT`: a primary key collision is an
 * error, so the unit rolls back instead of committing a transition without its audit row.
 * Audit times are epoch milliseconds.
 */
function auditStatement(
  audit: CredentialStatusTransitionAudit,
  tenantId: string,
  credentialId: string,
  to: CredentialStatusTransitionTarget,
  now: number,
  guardSql: string,
  guardParams: unknown[]
): PreparedStatement {
  return {
    sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, severity, actor_type, actor_id,
              resource_type, resource_id, reason_code, payload_json, event_at, created_at
            )
            SELECT ${text()}, ${text()}, 'credential_status', ${text()}, 'success', 'info',
                   ${text()}, ${text()}, 'issued_credential', ${text()}, ${text()}, ${text()},
                   ${bigint()}, ${bigint()}
             WHERE ${guardSql}`,
    params: [
      audit.id,
      tenantId,
      audit.eventType,
      audit.actorType,
      audit.actorId,
      credentialId,
      audit.reasonCode ?? (to === 'revoked' ? 'credential_revoked' : `credential_${to}`),
      JSON.stringify(audit.payload ?? {}),
      now,
      now,
      ...guardParams,
    ],
  };
}

class UnitMismatch extends Error {
  constructor(readonly counts: number[]) {
    super('database_batch_rows_affected_mismatch');
  }
}

/**
 * Runs the unit atomically on either engine. D1: one `batch` (retry off: the unit is CAS-guarded
 * and not idempotent), row counts checked after the commit. PostgreSQL: one transaction whose
 * statements are checked as they run, so a count other than 1 rolls everything back.
 * `applied` is true only when every statement affected exactly one row. `false` means nothing was
 * written (a rolled-back mismatch, or all-zero guards) and the caller re-reads; any other D1
 * combination is a broken invariant.
 */
async function runAtomically(
  adapter: DatabaseAdapter,
  statements: PreparedStatement[]
): Promise<{ applied: boolean }> {
  const type = adapter.getType();
  if (type !== 'd1' && type !== 'postgres') {
    throw new Error('credential_status_transition_audit_capability_required');
  }
  let counts: number[];
  if (type === 'd1') {
    const results = await adapter.batch(statements, { retry: false });
    counts = results.map((result) => result.rowsAffected);
  } else {
    try {
      counts = await adapter.transaction(async (tx) => {
        const out: number[] = [];
        for (const statement of statements) {
          const result = await tx.execute(statement.sql, statement.params);
          if (!result.success) throw new Error('credential_status_transition_write_failed');
          out.push(result.rowsAffected);
          if (result.rowsAffected !== 1) throw new UnitMismatch(out);
        }
        return out;
      });
    } catch (error) {
      // Rolled back: nothing was written, so the caller re-reads and retries.
      if (error instanceof UnitMismatch) return { applied: false };
      throw error;
    }
  }
  if (counts.every((n) => n === 1)) return { applied: true };
  if (counts.every((n) => n === 0)) return { applied: false };
  // The guards tie the statements together, so any other combination is a broken invariant.
  throw new Error('credential_status_transition_inconsistent');
}

export async function transitionCredentialStatus(
  adapter: DatabaseAdapter,
  input: CredentialStatusTransitionInput
): Promise<CredentialStatusTransitionResult> {
  const { tenantId, credentialId, to } = input;
  // Nothing ever leaves `revoked`: it can be a source only of a (no-op) revoke.
  const from = to === 'revoked' ? input.from : input.from.filter((status) => status !== 'revoked');
  const now = input.now ?? Date.now();
  const revokedAt = to === 'revoked' ? new Date(now).toISOString() : null;
  const revokedReason = to === 'revoked' ? (input.reason ?? null) : null;
  const owner = ownerClause(input.owner);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await jitter(attempt);

    const credential = await adapter.queryOne<CredentialRow>(
      `SELECT status, status_list_internal_id, status_list_index
         FROM issued_credentials WHERE tenant_id = ? AND public_id = ?${owner.sql}`,
      [tenantId, credentialId, ...owner.params]
    );
    if (!credential) return { outcome: 'not_found' };
    if (credential.status === to) return { outcome: 'unchanged' };
    if (credential.status === 'revoked' || !from.includes(credential.status)) {
      return { outcome: 'not_allowed', current: credential.status };
    }

    // Without a status entry only the row changes (guarded by the status that was read).
    if (credential.status_list_internal_id === null || credential.status_list_index === null) {
      if (input.audit) {
        // The audit insert runs FIRST, guarded on the row still having the status that was read;
        // the row update (guarded on the same status) follows. Both see the same row state in one
        // atomic unit, so (1, 1) = changed and (0, 0) = lost the race. The reverse order has no
        // sound guard: after the update nothing on the row says whose transition it was.
        const outcome = await runAtomically(adapter, [
          auditStatement(
            input.audit,
            tenantId,
            credentialId,
            to,
            now,
            `EXISTS (SELECT 1 FROM issued_credentials
                      WHERE tenant_id = ? AND public_id = ? AND status = ?${owner.sql})`,
            [tenantId, credentialId, credential.status, ...owner.params]
          ),
          {
            sql: `UPDATE issued_credentials
                     SET status = ?, revoked_at = COALESCE(?, revoked_at),
                         revoked_reason = COALESCE(?, revoked_reason), updated_at = ?
                   WHERE tenant_id = ? AND public_id = ? AND status = ?${owner.sql}`,
            params: [
              to,
              revokedAt,
              revokedReason,
              now,
              tenantId,
              credentialId,
              credential.status,
              ...owner.params,
            ],
          },
        ]);
        if (outcome.applied) return { outcome: 'changed', previous: credential.status };
        continue;
      }
      const result = await adapter.execute(
        `UPDATE issued_credentials
            SET status = ?, revoked_at = COALESCE(?, revoked_at), revoked_reason = COALESCE(?, revoked_reason),
                updated_at = ?
          WHERE tenant_id = ? AND public_id = ? AND status = ?${owner.sql}`,
        [
          to,
          revokedAt,
          revokedReason,
          now,
          tenantId,
          credentialId,
          credential.status,
          ...owner.params,
        ]
      );
      if (result.rowsAffected === 1) return { outcome: 'changed', previous: credential.status };
      continue;
    }

    const list = await adapter.queryOne<ListRow>(
      `SELECT encoded_list, version, format, bits, capacity
         FROM status_lists WHERE internal_id = ? AND tenant_id = ?`,
      [credential.status_list_internal_id, tenantId]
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
      credential.status_list_index,
      list.bits,
      bitOrderForFormat(list.format),
      statusEntryValueFor(list.format, to)
    );
    const encoded = await encodeStatusListBytes(bytes, list.format);
    const operationId = crypto.randomUUID();
    const fromSql = placeholders(from.length);

    const statements: PreparedStatement[] = [
      {
        sql: `UPDATE status_lists
                 SET encoded_list = ?, version = version + 1, last_operation_id = ?, updated_at = ?
               WHERE internal_id = ? AND tenant_id = ? AND version = ?
                 AND EXISTS (
                   SELECT 1 FROM issued_credentials
                    WHERE tenant_id = ? AND public_id = ?
                      AND status_list_internal_id = ? AND status_list_index = ?
                      AND status IN (${fromSql})${owner.sql})`,
        params: [
          encoded,
          operationId,
          new Date(now).toISOString(),
          credential.status_list_internal_id,
          tenantId,
          list.version,
          tenantId,
          credentialId,
          credential.status_list_internal_id,
          credential.status_list_index,
          ...from,
          ...owner.params,
        ],
      },
      {
        sql: `UPDATE issued_credentials
                 SET status = ?, revoked_at = COALESCE(?, revoked_at),
                     revoked_reason = COALESCE(?, revoked_reason), updated_at = ?
               WHERE tenant_id = ? AND public_id = ? AND status IN (${fromSql})${owner.sql}
                 AND EXISTS (SELECT 1 FROM status_lists WHERE internal_id = ? AND last_operation_id = ?)`,
        params: [
          to,
          revokedAt,
          revokedReason,
          now,
          tenantId,
          credentialId,
          ...from,
          ...owner.params,
          credential.status_list_internal_id,
          operationId,
        ],
      },
    ];

    if (input.audit) {
      // Lands exactly when the list update of this unit won (same guard as the row update).
      statements.push(
        auditStatement(
          input.audit,
          tenantId,
          credentialId,
          to,
          now,
          'EXISTS (SELECT 1 FROM status_lists WHERE internal_id = ? AND last_operation_id = ?)',
          [credential.status_list_internal_id, operationId]
        )
      );
      const outcome = await runAtomically(adapter, statements);
      if (outcome.applied) return { outcome: 'changed', previous: credential.status };
      continue;
    }

    const [listResult, rowResult] = await adapter.batch(statements);

    if (listResult.rowsAffected === 1 && rowResult.rowsAffected === 1) {
      return { outcome: 'changed', previous: credential.status };
    }
    if (listResult.rowsAffected === 0 && rowResult.rowsAffected === 0) continue;
    // The guards tie the two statements together, so any other combination is a broken invariant.
    throw new Error('credential_status_transition_inconsistent');
  }

  return { outcome: 'conflict' };
}
