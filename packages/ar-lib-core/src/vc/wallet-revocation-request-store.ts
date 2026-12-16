import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

/** The audit event type of an accepted bulk revoke by wallet type. */
export const WALLET_REVOKE_REQUESTED_EVENT =
  'credential_issuance.end_user.revoke_by_wallet.requested';
/** The outbox event type the end-user credential revocation worker handles. */
export const WALLET_REVOKE_OUTBOX_EVENT = 'wallet.revoke';
export const WALLET_CLIENT_ID_MAX_LENGTH = 256;

/** A wallet client id as the admin API accepts it: 1..256 characters, no control characters. */
export function isValidWalletClientId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= WALLET_CLIENT_ID_MAX_LENGTH &&
    ![...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  );
}

export interface WalletRevocationRequestInput {
  tenantId: string;
  /** The wallet client whose end-user credentials are revoked. */
  clientId: string;
  actorId: string;
  /** Unique per request: the audit row's id; the outbox row and dedupe key derive from it. */
  operationId: string;
  /** Acceptance time, epoch milliseconds: credentials created after it survive. */
  baseTimeMs: number;
}

const int = (placeholder = '?') => `CAST(${placeholder} AS INTEGER)`;
const bigint = (placeholder = '?') => `CAST(${placeholder} AS BIGINT)`;
const text = (placeholder = '?') => `CAST(${placeholder} AS TEXT)`;

/**
 * Accepts a bulk revoke by wallet type as one atomic unit: the audit row and the `wallet.revoke`
 * outbox event. The outbox row is written only when the audit row exists. Audit times are epoch
 * milliseconds, outbox times epoch seconds. D1: one `adapter.batch`; PostgreSQL: one transaction.
 * Nothing is written when any statement fails.
 */
export async function requestWalletRevocation(
  adapter: DatabaseAdapter,
  input: WalletRevocationRequestInput
): Promise<void> {
  const { tenantId, clientId, actorId, operationId, baseTimeMs } = input;
  const idOk = (value: string) =>
    typeof value === 'string' && value.length > 0 && value.length <= 256;
  if (
    !idOk(tenantId) ||
    !idOk(actorId) ||
    !idOk(operationId) ||
    !isValidWalletClientId(clientId) ||
    !Number.isSafeInteger(baseTimeMs) ||
    baseTimeMs < 1
  ) {
    throw new Error('wallet_revocation_request_input_invalid');
  }
  const nowSeconds = Math.floor(baseTimeMs / 1000);
  const audit: PreparedStatement = {
    sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, severity, actor_type, actor_id,
              resource_type, resource_id, payload_json, event_at, created_at
            ) VALUES (${text()}, ${text()}, 'credential_issuance', ${text()}, 'success', 'info',
                      'admin', ${text()}, 'wallet_client', ${text()}, ${text()},
                      ${bigint()}, ${bigint()})
            ON CONFLICT DO NOTHING`,
    params: [
      operationId,
      tenantId,
      WALLET_REVOKE_REQUESTED_EVENT,
      actorId,
      clientId,
      JSON.stringify({ client_id: clientId, base_time_ms: baseTimeMs }),
      baseTimeMs,
      baseTimeMs,
    ],
    expectedRowsAffected: 1,
  };
  const outbox: PreparedStatement = {
    sql: `INSERT INTO core_event_outbox (
              id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type,
              subject_id, operation_id, dedupe_key, sequence_number, status, attempt_count,
              next_attempt_at, payload_json, created_at, updated_at
            )
            SELECT ${text()}, ${text()}, 'credential_revocation', 'credential.revocation',
                   ${text()}, 1, 'wallet_client', ${text()}, ${text()}, ${text()}, 1,
                   'pending', 0, ${int()}, ${text()}, ${int()}, ${int()}
             WHERE EXISTS (SELECT 1 FROM core_audit_events e
                            WHERE e.id = ? AND e.tenant_id = ? AND e.event_type = ?)
            ON CONFLICT DO NOTHING`,
    params: [
      `${operationId}:outbox`,
      tenantId,
      WALLET_REVOKE_OUTBOX_EVENT,
      clientId,
      operationId,
      `wallet:${operationId}`,
      nowSeconds,
      JSON.stringify({
        tenant_id: tenantId,
        client_id: clientId,
        base_time_ms: baseTimeMs,
        requested_by: actorId,
      }),
      nowSeconds,
      nowSeconds,
      operationId,
      tenantId,
      WALLET_REVOKE_REQUESTED_EVENT,
    ],
    expectedRowsAffected: 1,
  };
  const statements = [audit, outbox];
  const type = adapter.getType();
  if (type === 'd1') {
    const results = await adapter.batch(statements, { retry: false });
    if (!results.every((result) => result.rowsAffected === 1)) {
      throw new Error('wallet_revocation_request_write_failed');
    }
    return;
  }
  if (type === 'postgres') {
    await adapter.transaction(async (tx) => {
      for (const statement of statements) {
        const result = await tx.execute(statement.sql, statement.params);
        if (!result.success || result.rowsAffected !== 1) {
          throw new Error('wallet_revocation_request_write_failed');
        }
      }
    });
    return;
  }
  throw new Error('wallet_revocation_request_capability_required');
}
