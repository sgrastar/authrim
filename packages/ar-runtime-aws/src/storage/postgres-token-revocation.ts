/**
 * Revoked token JWT IDs on PostgreSQL: the revocation store of the token endpoint, the resource
 * endpoints that accept access tokens, and the revocations an authorization code replay owes.
 *
 * Every write is one upsert that keeps the later of the stored and the requested expiry, so two
 * writers racing (a short revocation and a long one) always leave the long one, whatever order
 * they commit in. PostgreSQL's clock decides expiry. A read that fails is an error, never "not
 * revoked".
 */
import {
  TOKEN_REVOCATION_MAX_TTL_SECONDS,
  type RefreshTokenFamiliesPort,
  type TokenRevocationPort,
} from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { PostgresQueryClient } from './postgres-transient-state';
import type {
  AuthorizationCodeObligationSettler,
  FamilySettlementAnswer,
} from './postgres-authorization-code-settlement';

const TABLE = 'authrim_aws_revoked_tokens';
const DB_NOW_MS = 'floor(extract(epoch from clock_timestamp()) * 1000)::bigint';
const TENANT_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/u;
const MAX_JTI_LENGTH = 256;
const MAX_REASON_LENGTH = 256;
const MAX_PRUNE_LIMIT = 10_000;

export const TOKEN_REVOCATION_LIFETIME_OUT_OF_RANGE = 'token_revocation_lifetime_out_of_range';

function assertTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error('Invalid token revocation tenant');
  }
}

function assertJti(jti: string): void {
  if (typeof jti !== 'string' || jti.length === 0 || jti.length > MAX_JTI_LENGTH) {
    throw new Error('Invalid token revocation jti');
  }
  for (let i = 0; i < jti.length; i++) {
    const code = jti.charCodeAt(i);
    if (code < 32 || code === 127) throw new Error('Invalid token revocation jti');
  }
}

/** A reason is kept for operators only: shortened rather than refused. */
function normalizeReason(reason: string): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  return (trimmed || 'Token revoked').slice(0, MAX_REASON_LENGTH);
}

function asMs(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('Invalid token revocation expiry');
  }
  return parsed;
}

export class PostgresTokenRevocationStore implements TokenRevocationPort {
  constructor(private readonly db: PostgresQueryClient) {}

  /**
   * Revokes `jti` until at least now + `ttlSeconds`. A live entry with a later expiry keeps it (and
   * its reason); a live entry with an earlier one is extended and keeps when it was first revoked;
   * an expired entry is replaced. Answers the expiry the store now holds.
   */
  async revoke(input: {
    tenantId: string;
    jti: string;
    ttlSeconds: number;
    reason: string;
  }): Promise<{ expiresAtMs: number }> {
    assertTenantId(input.tenantId);
    assertJti(input.jti);
    if (
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > TOKEN_REVOCATION_MAX_TTL_SECONDS
    ) {
      // Clamping would let a revocation end before the token it revokes.
      throw new Error(TOKEN_REVOCATION_LIFETIME_OUT_OF_RANGE);
    }
    // Every SET expression reads the row as it was before this statement, and EXCLUDED holds this
    // statement's single clock reading (its revoked_at_ms) and requested expiry.
    const result = await this.db.query<{ expires_at_ms: string | number }>(
      `/* aws-token-revocation:revoke */
       INSERT INTO ${TABLE} AS current (tenant_id, jti, reason, revoked_at_ms, expires_at_ms)
       SELECT $1, $2, $3, now_ms, now_ms + $4::bigint
         FROM (SELECT ${DB_NOW_MS} AS now_ms) AS clock
       ON CONFLICT (tenant_id, jti) DO UPDATE SET
         reason = CASE
           WHEN current.expires_at_ms <= EXCLUDED.revoked_at_ms
             OR EXCLUDED.expires_at_ms > current.expires_at_ms
           THEN EXCLUDED.reason ELSE current.reason END,
         revoked_at_ms = CASE
           WHEN current.expires_at_ms <= EXCLUDED.revoked_at_ms
           THEN EXCLUDED.revoked_at_ms ELSE current.revoked_at_ms END,
         expires_at_ms = CASE
           WHEN current.expires_at_ms <= EXCLUDED.revoked_at_ms
             OR EXCLUDED.expires_at_ms > current.expires_at_ms
           THEN EXCLUDED.expires_at_ms ELSE current.expires_at_ms END
       RETURNING expires_at_ms`,
      [input.tenantId, input.jti, normalizeReason(input.reason), input.ttlSeconds * 1000]
    );
    const row = result.rows[0];
    if (!row) throw new Error('token_revocation_write_unconfirmed');
    return { expiresAtMs: asMs(row.expires_at_ms) };
  }

  async isRevoked(input: { tenantId: string; jti: string }): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertJti(input.jti);
    const result = await this.db.query<{ jti: string }>(
      `/* aws-token-revocation:is-revoked */
       SELECT jti FROM ${TABLE}
        WHERE tenant_id = $1 AND jti = $2 AND expires_at_ms > ${DB_NOW_MS}`,
      [input.tenantId, input.jti]
    );
    return result.rows.length > 0;
  }

  /**
   * Removes up to `limit` expired entries (the maintenance task's bounded clean-up). The outer
   * expiry test is evaluated again on a row a concurrent revoke has just renewed (READ COMMITTED
   * re-checks updated rows), so a live entry is never removed.
   */
  async pruneExpired(limit = 1000): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) {
      throw new Error('Invalid token revocation prune limit');
    }
    const result = await this.db.query<{ jti: string }>(
      `/* aws-token-revocation:prune */
       DELETE FROM ${TABLE}
        WHERE (tenant_id, jti) IN (
          SELECT tenant_id, jti FROM ${TABLE}
           WHERE expires_at_ms <= ${DB_NOW_MS}
           ORDER BY expires_at_ms LIMIT $1
        ) AND expires_at_ms <= ${DB_NOW_MS}
       RETURNING jti`,
      [limit]
    );
    return result.rowCount ?? result.rows.length;
  }
}

/**
 * The settler of the revocations an authorization code replay owes: access tokens over the
 * revocation store (every write keeps the later expiry by construction, so each answer is the
 * acknowledgement the settlement needs, with the expiry the store holds), and refresh families
 * over the family store when one is given (without it they stay pending).
 */
export function createTokenRevocationObligationSettler(
  revocation: Pick<TokenRevocationPort, 'revoke'>,
  families?: Pick<RefreshTokenFamiliesPort, 'forFamily'>
): AuthorizationCodeObligationSettler {
  return {
    async revokeAccessToken(input) {
      try {
        const { expiresAtMs } = await revocation.revoke({
          tenantId: input.tenantId,
          jti: input.jti,
          ttlSeconds: input.ttlSeconds,
          reason: input.reason,
        });
        return { kind: 'acknowledged', expiresAt: expiresAtMs };
      } catch {
        return { kind: 'failure' };
      }
    },
    ...(families
      ? {
          async settleFamily(input: {
            tenantId: string;
            clientId: string;
            firstJti: string;
            ownerHint?: string;
          }): Promise<FamilySettlementAnswer> {
            try {
              const answer = await families
                .forFamily({
                  tenantId: input.tenantId,
                  clientId: input.clientId,
                  jti: input.firstJti,
                })
                .settleFamilyObligationRpc({
                  firstJti: input.firstJti,
                  ...(input.ownerHint !== undefined ? { ownerHint: input.ownerHint } : {}),
                });
              if (answer?.v !== 1) return { kind: 'pending', reason: 'failure' };
              if (
                answer.outcome === 'revoked' ||
                answer.outcome === 'absent' ||
                answer.outcome === 'replaced'
              ) {
                return {
                  kind: 'proven',
                  outcome: answer.outcome,
                  ...(answer.owner !== undefined ? { owner: answer.owner } : {}),
                };
              }
              return {
                kind: 'pending',
                reason: answer.outcome === 'unresolved' ? 'unresolved' : 'failure',
              };
            } catch {
              return { kind: 'pending', reason: 'failure' };
            }
          },
        }
      : {}),
  };
}
