/**
 * The atomic unit shared by the credential status writers (`credential-status-transition.ts`,
 * `credential-issuance-activation.ts`): a guarded batch with its audit row, run as one D1 `batch`
 * or one PostgreSQL transaction. Internal: not exported from the package index.
 */

import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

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

type AuditTarget = 'revoked' | 'suspended' | 'active';

const bigint = (placeholder = '?') => `CAST(${placeholder} AS BIGINT)`;
const text = (placeholder = '?') => `CAST(${placeholder} AS TEXT)`;

/**
 * `core_audit_events` insert guarded by `guardSql`. No `ON CONFLICT`: a primary key collision is an
 * error, so the unit rolls back instead of committing a transition without its audit row.
 * Audit times are epoch milliseconds.
 */
export function auditStatement(
  audit: CredentialStatusTransitionAudit,
  tenantId: string,
  credentialId: string,
  to: AuditTarget,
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
export async function runAtomically(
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
