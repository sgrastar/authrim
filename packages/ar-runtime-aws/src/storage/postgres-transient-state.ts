/**
 * PostgreSQL-backed, tenant-scoped transient state for the AWS SAML IdP runtime.
 *
 * The methods expose protocol state, not a D1/DO emulator. Every one-use read is a
 * single conditional UPDATE ... RETURNING statement, so concurrent Lambda invocations
 * cannot both consume the same request or challenge. PostgreSQL's clock is the
 * authority for expiry decisions.
 */

import type { SAMLRequestData } from '@authrim/ar-lib-core';

export interface PostgresQueryClient {
  query<Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

import type {
  TransientSession,
  StoreSessionInput,
  UpdateSessionDataInput,
  StoreChallengeInput,
  ConsumeChallengeInput,
  TransientChallenge,
  CreateSamlRequestInput,
  SamlRequestKeyInput,
  UpdateSamlRequestInput,
  CompleteSamlRequestInput,
  PutTransientKeyInput,
} from './state-ports';
export type {
  TransientSession,
  StoreSessionInput,
  StoreChallengeInput,
  ConsumeChallengeInput,
  TransientChallenge,
  CreateSamlRequestInput,
  SamlRequestKeyInput,
  UpdateSamlRequestInput,
  CompleteSamlRequestInput,
  PutTransientKeyInput,
} from './state-ports';

type StoredRow = {
  payload: unknown;
  created_at_ms: string | number;
  expires_at_ms: string | number;
  consumed_at_ms?: string | number | null;
  revocation_bound_at_ms?: string | number | null;
};

const TABLE = 'authrim_aws_transient_state';
const DB_NOW_MS = 'floor(extract(epoch from clock_timestamp()) * 1000)::bigint';
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SAML_REQUEST_FUTURE_MS = 30 * 60 * 1000;
const MAX_SAML_RETAIN_FUTURE_MS = 60 * 60 * 1000;
const MAX_JSON_BYTES = 64 * 1024;
const TENANT_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

function assertTenantId(value: string): void {
  if (!TENANT_ID_PATTERN.test(value)) throw new Error('Invalid tenant ID');
}

function assertIdentifier(value: string, name: string, maxLength = 1024): void {
  if (!value || value.length > maxLength) {
    throw new Error(`Invalid ${name}`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) throw new Error(`Invalid ${name}`);
  }
}

function assertTtlMs(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TTL_MS) {
    throw new Error('Invalid transient state TTL');
  }
}

function assertTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`);
}

function assertSamlKey(input: SamlRequestKeyInput): void {
  assertTenantId(input.tenantId);
  assertIdentifier(input.spEntityId, 'SP entity ID', 4096);
  assertIdentifier(input.requestId, 'SAML request ID');
}

function jsonObject(value: Record<string, unknown>): string {
  const encoded = JSON.stringify(value);
  if (!encoded || new TextEncoder().encode(encoded).byteLength > MAX_JSON_BYTES) {
    throw new Error('Transient state payload is too large');
  }
  return encoded;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid transient state payload');
  }
  return value as Record<string, unknown>;
}

function asMs(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('Invalid transient state timestamp');
  }
  return parsed;
}

/**
 * Fields that identify the original signed AuthnRequest and its browser relay.
 * Context and store timestamps may change as the trusted IdP handler resumes.
 * JSONB equality in PostgreSQL ignores object property order.
 */
function samlImmutablePart(request: SAMLRequestData): Record<string, unknown> {
  return {
    requestId: request.requestId,
    issuer: request.issuer,
    destination: request.destination,
    acsUrl: request.acsUrl ?? null,
    binding: request.binding,
    type: request.type,
    relayState: request.relayState ?? null,
    data: request.data ?? null,
  };
}

function samlFromRow(
  row: StoredRow,
  expected: SamlRequestKeyInput,
  used: boolean
): SAMLRequestData {
  const payload = asObject(row.payload);
  const request = asObject(payload.request);
  if (
    payload.spEntityId !== expected.spEntityId ||
    request.requestId !== expected.requestId ||
    request.issuer !== expected.spEntityId ||
    request.type !== 'authn_request'
  ) {
    throw new Error('SAML request storage binding invalid');
  }
  // `expires_at_ms` is the retention deadline; the request's own expiry is in its payload.
  return {
    ...(request as unknown as SAMLRequestData),
    createdAt: asMs(row.created_at_ms),
    expiresAt: asMs(request.expiresAt as number),
    used,
  };
}

/** The bootstrap DDL for this table is in schema.sql; release migrations are separate. */
export class PostgresTransientStateStore {
  constructor(private readonly db: PostgresQueryClient) {}

  async createSession(input: StoreSessionInput): Promise<TransientSession> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.sessionId, 'session ID');
    assertIdentifier(input.userId, 'user ID');
    assertTtlMs(input.ttlMs);
    if (input.exactBoundAtMs !== undefined) assertTimestamp(input.exactBoundAtMs, 'session bound');
    const payload = jsonObject({
      userId: input.userId,
      ...(input.data ? { data: input.data } : {}),
    });
    if (input.exactBoundAtMs !== undefined) {
      return this.createSessionExact(input, payload, input.exactBoundAtMs);
    }
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:create-session */
       WITH at AS (SELECT ${DB_NOW_MS} AS now_ms),
       -- The account records the highest bound it issued, in the same statement (the row lock
       -- orders it against a denial): a denial's epoch then covers every session issued before it.
       account AS (
         UPDATE authrim_aws_account_auth_state AS state
            SET last_login_at_ms = GREATEST(
                  COALESCE(state.last_login_at_ms, 0),
                  (SELECT now_ms FROM at), COALESCE(state.revoked_after_ms, 0) + 1)
          WHERE state.tenant_id = $1 AND state.user_id = $3
            AND state.account_id = 'account:' || $3
            AND state.lifecycle = 'active'
          RETURNING state.revoked_after_ms
       )
       INSERT INTO ${TABLE} (tenant_id, kind, id, payload, immutable_payload,
                             created_at_ms, expires_at_ms, consumed_at_ms,
                             revocation_bound_at_ms)
       SELECT $1, 'session', $2, $4::jsonb, '{}'::jsonb,
              at.now_ms, at.now_ms + $5::bigint, NULL,
              GREATEST(at.now_ms, COALESCE(account.revoked_after_ms, 0) + 1)
       FROM at CROSS JOIN account
       WHERE true
       ON CONFLICT (tenant_id, kind, id) DO NOTHING
       RETURNING payload, created_at_ms, expires_at_ms, revocation_bound_at_ms`,
      [input.tenantId, input.sessionId, input.userId, payload, input.ttlMs]
    );
    const row = result.rows[0];
    if (!row) throw new Error('Session unavailable or ID already exists');
    return this.readSession(row, input.tenantId, input.sessionId);
  }

  /**
   * Exact mode: the session's bound is `boundAtMs` unchanged. The account row is updated only
   * while active and while its epoch is below the bound (the row lock orders it against a
   * denial, whose epoch the UPDATE then re-reads), raising `last_login_at_ms` to at least the
   * bound, in the same statement as the insert. Nothing is written when refused.
   */
  private async createSessionExact(
    input: StoreSessionInput,
    payload: string,
    boundAtMs: number
  ): Promise<TransientSession> {
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:create-session-exact */
       WITH at AS (SELECT ${DB_NOW_MS} AS now_ms),
       account AS (
         UPDATE authrim_aws_account_auth_state AS state
            SET last_login_at_ms = GREATEST(COALESCE(state.last_login_at_ms, 0), $6::bigint)
          WHERE state.tenant_id = $1 AND state.user_id = $3
            AND state.account_id = 'account:' || $3
            AND state.lifecycle = 'active'
            AND (state.revoked_after_ms IS NULL OR state.revoked_after_ms < $6::bigint)
          RETURNING state.revoked_after_ms
       )
       INSERT INTO ${TABLE} (tenant_id, kind, id, payload, immutable_payload,
                             created_at_ms, expires_at_ms, consumed_at_ms,
                             revocation_bound_at_ms)
       SELECT $1, 'session', $2, $4::jsonb, '{}'::jsonb,
              at.now_ms, at.now_ms + $5::bigint, NULL, $6::bigint
       FROM at CROSS JOIN account
       WHERE true
       ON CONFLICT (tenant_id, kind, id) DO NOTHING
       RETURNING payload, created_at_ms, expires_at_ms, revocation_bound_at_ms`,
      [input.tenantId, input.sessionId, input.userId, payload, input.ttlMs, boundAtMs]
    );
    const row = result.rows[0];
    if (row) return this.readSession(row, input.tenantId, input.sessionId);
    // Nothing was written: answer a refusal when the epoch has reached the bound (it only grows,
    // so an epoch that refused the statement is still seen here); otherwise the usual error.
    const account = await this.db.query<{ revoked_after_ms: string | number | null }>(
      `/* aws-transient:session-bound-account */
       SELECT state.revoked_after_ms
       FROM authrim_aws_account_auth_state AS state
       WHERE state.tenant_id = $1 AND state.user_id = $2
         AND state.account_id = 'account:' || $2
         AND state.lifecycle = 'active'`,
      [input.tenantId, input.userId]
    );
    const revoked = account.rows[0]?.revoked_after_ms;
    if (revoked !== undefined && revoked !== null && asMs(revoked) >= boundAtMs) {
      throw new Error('session_bound_refused');
    }
    throw new Error('Session unavailable or ID already exists');
  }

  async getSession(input: {
    tenantId: string;
    sessionId: string;
  }): Promise<TransientSession | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.sessionId, 'session ID');
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:get-session */
       SELECT state.payload, state.created_at_ms, state.expires_at_ms,
              state.revocation_bound_at_ms
       FROM ${TABLE} AS state
       JOIN authrim_aws_account_auth_state AS account
         ON account.tenant_id = state.tenant_id
        AND account.user_id = state.payload->>'userId'
        AND account.account_id = 'account:' || (state.payload->>'userId')
        AND account.lifecycle = 'active'
        AND (account.revoked_after_ms IS NULL
             OR state.revocation_bound_at_ms > account.revoked_after_ms)
       WHERE state.tenant_id = $1 AND state.kind = 'session' AND state.id = $2
         AND state.consumed_at_ms IS NULL AND state.expires_at_ms > ${DB_NOW_MS}`,
      [input.tenantId, input.sessionId]
    );
    return result.rows[0]
      ? this.readSession(result.rows[0], input.tenantId, input.sessionId)
      : null;
  }

  async deleteSession(input: { tenantId: string; sessionId: string }): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.sessionId, 'session ID');
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:delete-session */
       UPDATE ${TABLE} SET consumed_at_ms = ${DB_NOW_MS}
       WHERE tenant_id = $1 AND kind = 'session' AND id = $2
         AND consumed_at_ms IS NULL
       RETURNING id`,
      [input.tenantId, input.sessionId]
    );
    return result.rows.length === 1;
  }

  async updateSessionData(input: UpdateSessionDataInput): Promise<TransientSession | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.sessionId, 'session ID');
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const current = await this.getSession({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
      });
      if (!current) return null;
      if (input.onlyIfGuestSession && current.data?.is_guest_session !== true) {
        return current;
      }
      if (
        input.ifDataMatches &&
        !Object.entries(input.ifDataMatches).every(
          ([field, value]) => JSON.stringify(current.data?.[field]) === JSON.stringify(value)
        )
      ) {
        return current;
      }
      const mergedData = Object.fromEntries(
        Object.entries({ ...(current.data ?? {}), ...input.dataUpdates }).filter(
          ([, value]) => value !== undefined
        )
      );
      const nextPayload = jsonObject({
        userId: current.userId,
        ...(Object.keys(mergedData).length > 0 ? { data: mergedData } : {}),
      });
      const expectedPayload = jsonObject({
        userId: current.userId,
        ...(current.data ? { data: current.data } : {}),
      });
      const result = await this.db.query<StoredRow>(
        `/* aws-transient:update-session-data */
         UPDATE ${TABLE} AS state
            SET payload = $3::jsonb
           FROM authrim_aws_account_auth_state AS account
          WHERE state.tenant_id = $1 AND state.kind = 'session' AND state.id = $2
            AND state.consumed_at_ms IS NULL AND state.expires_at_ms > ${DB_NOW_MS}
            AND state.revocation_bound_at_ms = $4::bigint
            AND state.payload = $5::jsonb
            AND account.tenant_id = state.tenant_id
            AND account.user_id = $6
            AND account.account_id = 'account:' || $6
            AND account.lifecycle = 'active'
            AND (account.revoked_after_ms IS NULL
                 OR state.revocation_bound_at_ms > account.revoked_after_ms)
          RETURNING state.payload, state.created_at_ms, state.expires_at_ms,
                    state.revocation_bound_at_ms`,
        [
          input.tenantId,
          input.sessionId,
          nextPayload,
          current.revocationBoundAtMs,
          expectedPayload,
          current.userId,
        ]
      );
      if (result.rows[0]) {
        return this.readSession(result.rows[0], input.tenantId, input.sessionId);
      }
    }
    if (
      !(await this.getSession({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
      }))
    ) {
      return null;
    }
    throw new Error('aws_state_contention');
  }

  async listActiveSessions(input: {
    tenantId: string;
    userId: string;
    nowMs: number;
  }): Promise<TransientSession[]> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.userId, 'user ID');
    assertTimestamp(input.nowMs, 'session list timestamp');
    const result = await this.db.query<StoredRow & { id: string }>(
      `/* aws-transient:list-active-sessions */
       SELECT state.id, state.payload, state.created_at_ms, state.expires_at_ms,
              state.revocation_bound_at_ms
       FROM ${TABLE} AS state
       JOIN authrim_aws_account_auth_state AS account
         ON account.tenant_id = state.tenant_id
        AND account.user_id = $2
        AND account.account_id = 'account:' || $2
        AND account.lifecycle = 'active'
        AND (account.revoked_after_ms IS NULL
             OR state.revocation_bound_at_ms > account.revoked_after_ms)
       WHERE state.tenant_id = $1 AND state.kind = 'session'
         AND state.payload->>'userId' = $2
         AND state.consumed_at_ms IS NULL
         AND state.expires_at_ms > GREATEST($3::bigint, ${DB_NOW_MS})
       ORDER BY state.created_at_ms DESC, state.id ASC
       LIMIT 101`,
      [input.tenantId, input.userId, input.nowMs]
    );
    return result.rows.map((row) => this.readSession(row, input.tenantId, row.id));
  }

  private readSession(row: StoredRow, tenantId: string, sessionId: string): TransientSession {
    const payload = asObject(row.payload);
    if (typeof payload.userId !== 'string' || !payload.userId) {
      throw new Error('Session storage binding invalid');
    }
    const data = payload.data === undefined ? undefined : asObject(payload.data);
    return {
      tenantId,
      sessionId,
      userId: payload.userId,
      createdAt: asMs(row.created_at_ms),
      expiresAt: asMs(row.expires_at_ms),
      revocationBoundAtMs: asMs(row.revocation_bound_at_ms ?? 0),
      ...(data ? { data } : {}),
    };
  }

  async storeChallenge(input: StoreChallengeInput): Promise<boolean> {
    return this.writeChallenge(input, input.type === 'step_up_action');
  }

  /** An absent, consumed, or expired challenge ID is claimed atomically. */
  async claimChallenge(input: StoreChallengeInput): Promise<boolean> {
    return this.writeChallenge(input, false);
  }

  private async writeChallenge(
    input: StoreChallengeInput,
    allowStepUpActionUpdate: boolean
  ): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    assertIdentifier(input.type, 'challenge type', 128);
    assertIdentifier(input.userId, 'user ID');
    assertIdentifier(input.challenge, 'challenge value', 4096);
    assertTtlMs(input.ttlMs);
    if (input.notAfterMs !== undefined) assertTimestamp(input.notAfterMs, 'challenge deadline');
    const payload = jsonObject({
      type: input.type,
      userId: input.userId,
      challenge: input.challenge,
      ...(input.email ? { email: input.email } : {}),
      ...(input.redirectUri ? { redirectUri: input.redirectUri } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    const stepUpMeta =
      allowStepUpActionUpdate &&
      input.metadata &&
      typeof input.metadata.status === 'string' &&
      ['pending', 'completed', 'failed', 'canceled', 'expired'].includes(input.metadata.status) &&
      typeof input.metadata.attempts_used === 'number' &&
      Number.isSafeInteger(input.metadata.attempts_used) &&
      input.metadata.attempts_used >= 0 &&
      typeof input.metadata.resend_count === 'number' &&
      Number.isSafeInteger(input.metadata.resend_count) &&
      input.metadata.resend_count >= 0
        ? {
            status: input.metadata.status as
              | 'pending'
              | 'completed'
              | 'failed'
              | 'canceled'
              | 'expired',
            attemptsUsed: input.metadata.attempts_used,
            resendCount: input.metadata.resend_count,
          }
        : null;
    if (stepUpMeta && stepUpMeta.status === 'failed' && stepUpMeta.attemptsUsed < 1) {
      return false;
    }
    const isInitialStepUpCreate =
      stepUpMeta !== null &&
      stepUpMeta.status === 'pending' &&
      stepUpMeta.attemptsUsed === 0 &&
      stepUpMeta.resendCount === 0;
    const result = stepUpMeta
      ? isInitialStepUpCreate
        ? await this.db.query<{ id: string }>(
            `/* aws-transient:store-challenge */
             WITH at AS (SELECT ${DB_NOW_MS} AS now_ms)
             INSERT INTO ${TABLE} AS current
               (tenant_id, kind, id, payload, immutable_payload, created_at_ms,
                expires_at_ms, consumed_at_ms)
             SELECT $1, 'challenge', $2, $3::jsonb, '{}'::jsonb,
                    at.now_ms, LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)),
                    NULL FROM at
             WHERE LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)) > at.now_ms
             ON CONFLICT (tenant_id, kind, id) DO UPDATE
               SET payload = EXCLUDED.payload,
                   created_at_ms = EXCLUDED.created_at_ms,
                   expires_at_ms = EXCLUDED.expires_at_ms,
                   consumed_at_ms = NULL
             WHERE current.consumed_at_ms IS NOT NULL
                OR (current.expires_at_ms <= ${DB_NOW_MS}
                    AND (current.payload->>'type' <> 'step_up_action'
                         OR COALESCE(current.payload->'metadata'->>'status', 'pending') = 'pending'))
             RETURNING id`,
            [input.tenantId, input.id, payload, input.ttlMs, input.notAfterMs ?? null]
          )
        : await this.db.query<{ id: string }>(
            `/* aws-transient:store-challenge */
             WITH at AS (SELECT ${DB_NOW_MS} AS now_ms)
             UPDATE ${TABLE} AS current
                SET payload = $3::jsonb,
                    created_at_ms = at.now_ms,
                    expires_at_ms = LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)),
                    consumed_at_ms = NULL
               FROM at
              WHERE current.tenant_id = $1 AND current.kind = 'challenge' AND current.id = $2
                AND LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)) > at.now_ms
                AND current.consumed_at_ms IS NULL
                AND ($7::text = 'expired' OR current.expires_at_ms > at.now_ms)
                AND current.payload->>'type' = 'step_up_action'
                AND current.payload->>'userId' = $6
                AND jsonb_typeof(current.payload->'metadata'->'attempts_used') = 'number'
                AND jsonb_typeof(current.payload->'metadata'->'resend_count') = 'number'
                AND (
                  ($7::text = 'pending'
                    AND (current.payload->'metadata'->>'status') = 'pending'
                    AND (
                      ($8::int >= 1
                        AND (current.payload->'metadata'->>'attempts_used')::int = $8::int - 1
                        AND (current.payload->'metadata'->>'resend_count')::int = $9::int
                        AND current.payload->>'challenge' = $10)
                      OR ($9::int >= 1
                        AND (current.payload->'metadata'->>'attempts_used')::int = $8::int
                        AND (current.payload->'metadata'->>'resend_count')::int = $9::int - 1)
                    ))
                  OR ($7::text = 'failed'
                    AND (current.payload->'metadata'->>'status') = 'pending'
                    AND (current.payload->'metadata'->>'attempts_used')::int = $8::int - 1
                    AND (current.payload->'metadata'->>'resend_count')::int = $9::int
                    AND current.payload->>'challenge' = $10)
                  OR ($7::text IN ('completed', 'expired')
                    AND (current.payload->'metadata'->>'status') = 'pending'
                    AND (current.payload->'metadata'->>'attempts_used')::int = $8::int
                    AND (current.payload->'metadata'->>'resend_count')::int = $9::int
                    AND current.payload->>'challenge' = $10)
                  OR ($7::text = 'canceled'
                    AND (current.payload->'metadata'->>'status') IN ('pending', 'canceled')
                    AND (current.payload->'metadata'->>'attempts_used')::int = $8::int
                    AND (current.payload->'metadata'->>'resend_count')::int = $9::int
                    AND current.payload->>'challenge' = $10)
                )
             RETURNING current.id`,
            [
              input.tenantId,
              input.id,
              payload,
              input.ttlMs,
              input.notAfterMs ?? null,
              input.userId,
              stepUpMeta.status,
              stepUpMeta.attemptsUsed,
              stepUpMeta.resendCount,
              input.challenge,
            ]
          )
      : await this.db.query<{ id: string }>(
          `/* aws-transient:store-challenge */
           WITH at AS (SELECT ${DB_NOW_MS} AS now_ms)
           INSERT INTO ${TABLE} AS current
             (tenant_id, kind, id, payload, immutable_payload, created_at_ms,
              expires_at_ms, consumed_at_ms)
           SELECT $1, 'challenge', $2, $3::jsonb, '{}'::jsonb,
                  at.now_ms, LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)),
                  NULL FROM at
           WHERE LEAST(at.now_ms + $4::bigint, COALESCE($5::bigint, at.now_ms + $4::bigint)) > at.now_ms
           ON CONFLICT (tenant_id, kind, id) DO UPDATE
             SET payload = EXCLUDED.payload,
                 created_at_ms = EXCLUDED.created_at_ms,
                 expires_at_ms = EXCLUDED.expires_at_ms,
                 consumed_at_ms = NULL
           WHERE current.consumed_at_ms IS NOT NULL
              OR current.expires_at_ms <= ${DB_NOW_MS}
           RETURNING id`,
          [input.tenantId, input.id, payload, input.ttlMs, input.notAfterMs ?? null]
        );
    return result.rows.length === 1;
  }

  async consumeChallenge(input: ConsumeChallengeInput): Promise<TransientChallenge | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    assertIdentifier(input.type, 'challenge type', 128);
    if (input.challenge !== undefined) {
      assertIdentifier(input.challenge, 'challenge value', 4096);
    }
    if (input.operationId !== undefined) {
      assertIdentifier(input.operationId, 'challenge operation ID', 256);
    }
    // The operation id is kept on the consumed record in the same UPDATE (see getConsumedChallenge).
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:consume-challenge */
       UPDATE ${TABLE} SET consumed_at_ms = ${DB_NOW_MS},
         payload = CASE WHEN $5::text IS NULL THEN payload
                        ELSE jsonb_set(payload, '{consumedBy}', to_jsonb($5::text)) END
       WHERE tenant_id = $1 AND kind = 'challenge' AND id = $2
         AND payload->>'type' = $3
         AND ($4::text IS NULL OR payload->>'challenge' = $4)
         AND consumed_at_ms IS NULL AND expires_at_ms > ${DB_NOW_MS}
       RETURNING payload, created_at_ms, expires_at_ms`,
      [input.tenantId, input.id, input.type, input.challenge ?? null, input.operationId ?? null]
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.readChallenge(row, input.tenantId, input.id, input.type);
  }

  async getChallenge(input: { tenantId: string; id: string }): Promise<TransientChallenge | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:get-challenge */
       SELECT payload, created_at_ms, expires_at_ms FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'challenge' AND id = $2
         AND consumed_at_ms IS NULL AND expires_at_ms > ${DB_NOW_MS}`,
      [input.tenantId, input.id]
    );
    if (!result.rows[0]) return null;
    const payload = asObject(result.rows[0].payload);
    if (typeof payload.type !== 'string') throw new Error('Challenge storage binding invalid');
    return this.readChallenge(result.rows[0], input.tenantId, input.id, payload.type);
  }

  async getConsumedChallenge(input: {
    tenantId: string;
    id: string;
  }): Promise<TransientChallenge | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:get-consumed-challenge */
       SELECT payload, created_at_ms, expires_at_ms FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'challenge' AND id = $2
         AND consumed_at_ms IS NOT NULL AND expires_at_ms > ${DB_NOW_MS}
         AND payload->>'consumedBy' IS NOT NULL`,
      [input.tenantId, input.id]
    );
    if (!result.rows[0]) return null;
    const payload = asObject(result.rows[0].payload);
    if (typeof payload.type !== 'string' || typeof payload.consumedBy !== 'string') {
      throw new Error('Challenge storage binding invalid');
    }
    return {
      ...this.readChallenge(result.rows[0], input.tenantId, input.id, payload.type),
      consumedBy: payload.consumedBy,
    };
  }

  /** Check a short lease without consuming it. */
  async isChallengeClaimHeld(input: {
    tenantId: string;
    id: string;
    challenge: string;
    minRemainingMs: number;
  }): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    assertIdentifier(input.challenge, 'challenge value', 4096);
    if (!Number.isSafeInteger(input.minRemainingMs) || input.minRemainingMs < 0) {
      throw new Error('Invalid minimum remaining lifetime');
    }
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:is-challenge-claim-held */
       SELECT id FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'challenge' AND id = $2
         AND payload->>'challenge' = $3 AND consumed_at_ms IS NULL
         AND expires_at_ms > ${DB_NOW_MS}
         AND expires_at_ms - ${DB_NOW_MS} >= $4::bigint`,
      [input.tenantId, input.id, input.challenge, input.minRemainingMs]
    );
    return result.rows.length === 1;
  }

  async deleteChallenge(input: { tenantId: string; id: string }): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.id, 'challenge ID');
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:delete-challenge */
       UPDATE ${TABLE} SET consumed_at_ms = ${DB_NOW_MS}
       WHERE tenant_id = $1 AND kind = 'challenge' AND id = $2
         AND consumed_at_ms IS NULL
       RETURNING id`,
      [input.tenantId, input.id]
    );
    return result.rows.length === 1;
  }

  private readChallenge(
    row: StoredRow,
    tenantId: string,
    id: string,
    type: string
  ): TransientChallenge {
    const payload = asObject(row.payload);
    if (
      payload.type !== type ||
      typeof payload.userId !== 'string' ||
      typeof payload.challenge !== 'string'
    ) {
      throw new Error('Challenge storage binding invalid');
    }
    const metadata = payload.metadata === undefined ? undefined : asObject(payload.metadata);
    return {
      tenantId,
      id,
      type,
      userId: payload.userId,
      challenge: payload.challenge,
      createdAt: asMs(row.created_at_ms),
      expiresAt: asMs(row.expires_at_ms),
      ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
      ...(typeof payload.redirectUri === 'string' ? { redirectUri: payload.redirectUri } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }

  /**
   * Store a new AuthnRequest at revision 1. Any row with this id, waiting, completed or expired
   * but retained, makes it a replay (false); only a row past its retention (`expires_at_ms`, kept
   * until `retainUntil`) and not yet pruned is replaced. Nothing is overwritten or resurrected.
   */
  async createSamlRequest(input: CreateSamlRequestInput): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.spEntityId, 'SP entity ID', 4096);
    assertIdentifier(input.request.requestId, 'SAML request ID');
    if (input.request.type !== 'authn_request' || input.request.issuer !== input.spEntityId) {
      throw new Error('Invalid SAML request binding');
    }
    assertTimestamp(input.request.expiresAt, 'SAML request expiry');
    const retainUntil = input.request.retainUntil;
    if (retainUntil === undefined) throw new Error('Invalid SAML request retention');
    assertTimestamp(retainUntil, 'SAML request retention');
    if (retainUntil < input.request.expiresAt) throw new Error('Invalid SAML request retention');
    const stored: SAMLRequestData = { ...input.request, revision: 1, used: false };
    const payload = jsonObject({ spEntityId: input.spEntityId, request: stored });
    const immutable = jsonObject(samlImmutablePart(stored));
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:create-saml-request */
       WITH at AS (SELECT ${DB_NOW_MS} AS now_ms)
       INSERT INTO ${TABLE} AS current
         (tenant_id, kind, id, payload, immutable_payload, created_at_ms,
          expires_at_ms, consumed_at_ms)
       SELECT $1, 'saml_request', $2, $3::jsonb, $4::jsonb,
              at.now_ms, $6::bigint, NULL FROM at
       WHERE $5::bigint > at.now_ms
         AND $5::bigint <= at.now_ms + ${MAX_SAML_REQUEST_FUTURE_MS}
         AND $6::bigint >= $5::bigint
         AND $6::bigint <= at.now_ms + ${MAX_SAML_RETAIN_FUTURE_MS}
       ON CONFLICT (tenant_id, kind, id) DO UPDATE
         SET payload = EXCLUDED.payload,
             immutable_payload = EXCLUDED.immutable_payload,
             created_at_ms = EXCLUDED.created_at_ms,
             expires_at_ms = EXCLUDED.expires_at_ms,
             consumed_at_ms = NULL
       WHERE current.expires_at_ms <= ${DB_NOW_MS}
       RETURNING id`,
      [
        input.tenantId,
        input.request.requestId,
        payload,
        immutable,
        input.request.expiresAt,
        retainUntil,
      ]
    );
    // No row: a replay, or a request outside the accepted expiry/retention window.
    return result.rows.length === 1;
  }

  /** The waiting request (not completed, not expired), without changing anything. */
  async readSamlRequest(input: SamlRequestKeyInput): Promise<SAMLRequestData | null> {
    assertSamlKey(input);
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:read-saml-request */
       SELECT payload, created_at_ms, expires_at_ms FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'saml_request' AND id = $2
         AND payload->>'spEntityId' = $3
         AND immutable_payload->>'issuer' = $3
         AND consumed_at_ms IS NULL
         AND (payload->'request'->>'expiresAt')::bigint > ${DB_NOW_MS}`,
      [input.tenantId, input.requestId, input.spEntityId]
    );
    return result.rows[0] ? samlFromRow(result.rows[0], input, false) : null;
  }

  /** Replace only the context of a waiting request at `expectedRevision`, raising the revision. */
  async updateSamlRequest(input: UpdateSamlRequestInput): Promise<SAMLRequestData | null> {
    assertSamlKey(input);
    assertTimestamp(input.expectedRevision, 'SAML request revision');
    const context = jsonObject(input.context as unknown as Record<string, unknown>);
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:update-saml-request */
       UPDATE ${TABLE}
       SET payload = jsonb_set(
         jsonb_set(payload, '{request,context}', $5::jsonb, true),
         '{request,revision}', to_jsonb($4::bigint + 1), true)
       WHERE tenant_id = $1 AND kind = 'saml_request' AND id = $2
         AND payload->>'spEntityId' = $3
         AND immutable_payload->>'issuer' = $3
         AND (payload->'request'->>'revision')::bigint = $4::bigint
         AND consumed_at_ms IS NULL
         AND (payload->'request'->>'expiresAt')::bigint > ${DB_NOW_MS}
       RETURNING payload, created_at_ms, expires_at_ms`,
      [input.tenantId, input.requestId, input.spEntityId, input.expectedRevision, context]
    );
    return result.rows[0] ? samlFromRow(result.rows[0], input, false) : null;
  }

  /** Mark a waiting request completed once (optionally at a revision, or on a login nonce hash). */
  async completeSamlRequest(input: CompleteSamlRequestInput): Promise<SAMLRequestData | null> {
    assertSamlKey(input);
    if (input.expectedRevision !== undefined) {
      assertTimestamp(input.expectedRevision, 'SAML request revision');
    }
    if (input.loginNonceHash !== undefined) {
      assertIdentifier(input.loginNonceHash, 'SAML login nonce hash', 256);
    }
    const result = await this.db.query<StoredRow>(
      `/* aws-transient:complete-saml-request */
       UPDATE ${TABLE} SET consumed_at_ms = ${DB_NOW_MS}
       WHERE tenant_id = $1 AND kind = 'saml_request' AND id = $2
         AND payload->>'spEntityId' = $3
         AND immutable_payload->>'issuer' = $3
         AND ($4::text IS NULL
              OR payload->'request'->'context'->>'loginNonceHash' = $4)
         AND ($5::bigint IS NULL
              OR (payload->'request'->>'revision')::bigint = $5::bigint)
         AND consumed_at_ms IS NULL
         AND (payload->'request'->>'expiresAt')::bigint > ${DB_NOW_MS}
       RETURNING payload, created_at_ms, expires_at_ms`,
      [
        input.tenantId,
        input.requestId,
        input.spEntityId,
        input.loginNonceHash ?? null,
        input.expectedRevision ?? null,
      ]
    );
    return result.rows[0] ? samlFromRow(result.rows[0], input, true) : null;
  }

  /** A short-lived tenant-scoped string slot for SAML continuation state. */
  async putKey(input: PutTransientKeyInput): Promise<void> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.key, 'transient key', 4096);
    assertTtlMs(input.ttlMs);
    const payload = jsonObject({ value: input.value });
    await this.db.query<{ id: string }>(
      `/* aws-transient:put-key */
       WITH at AS (SELECT ${DB_NOW_MS} AS now_ms)
       INSERT INTO ${TABLE} AS current
         (tenant_id, kind, id, payload, immutable_payload, created_at_ms,
          expires_at_ms, consumed_at_ms)
       SELECT $1, 'kv', $2, $3::jsonb, '{}'::jsonb,
              at.now_ms, at.now_ms + $4::bigint, NULL FROM at
       ON CONFLICT (tenant_id, kind, id) DO UPDATE
         SET payload = EXCLUDED.payload,
             created_at_ms = EXCLUDED.created_at_ms,
             expires_at_ms = EXCLUDED.expires_at_ms,
             consumed_at_ms = NULL
       RETURNING id`,
      [input.tenantId, input.key, payload, input.ttlMs]
    );
  }

  async getKey(input: { tenantId: string; key: string }): Promise<string | null> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.key, 'transient key', 4096);
    const result = await this.db.query<{ payload: unknown }>(
      `/* aws-transient:get-key */
       SELECT payload FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'kv' AND id = $2
         AND consumed_at_ms IS NULL AND expires_at_ms > ${DB_NOW_MS}`,
      [input.tenantId, input.key]
    );
    if (!result.rows[0]) return null;
    const value = asObject(result.rows[0].payload).value;
    if (typeof value !== 'string') throw new Error('Transient key payload invalid');
    return value;
  }

  async deleteKey(input: { tenantId: string; key: string }): Promise<boolean> {
    assertTenantId(input.tenantId);
    assertIdentifier(input.key, 'transient key', 4096);
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:delete-key */
       UPDATE ${TABLE} SET consumed_at_ms = ${DB_NOW_MS}
       WHERE tenant_id = $1 AND kind = 'kv' AND id = $2
         AND consumed_at_ms IS NULL
       RETURNING id`,
      [input.tenantId, input.key]
    );
    return result.rows.length === 1;
  }

  async listKeys(input: {
    tenantId: string;
    prefix: string;
    after?: string;
    limit?: number;
  }): Promise<string[]> {
    assertTenantId(input.tenantId);
    if (typeof input.prefix !== 'string' || input.prefix.length > 4096) {
      throw new Error('Invalid transient key prefix');
    }
    if (
      input.after !== undefined &&
      (typeof input.after !== 'string' || input.after.length > 4096)
    ) {
      throw new Error('Invalid transient key cursor');
    }
    const limit = input.limit ?? 1000;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new Error('Invalid list limit');
    }
    const after = input.after && input.after.length > 0 ? input.after : null;
    const result = await this.db.query<{ id: string }>(
      `/* aws-transient:list-keys */
       SELECT id FROM ${TABLE}
       WHERE tenant_id = $1 AND kind = 'kv'
         AND starts_with(id, $2)
         AND ($3::text IS NULL OR id > $3)
         AND consumed_at_ms IS NULL AND expires_at_ms > ${DB_NOW_MS}
       ORDER BY id ASC
       LIMIT $4`,
      [input.tenantId, input.prefix, after, limit]
    );
    return result.rows.map((row) => row.id);
  }

  /**
   * Removes up to `limit` expired records (a bounded maintenance job; normal reads still enforce
   * expiry). The outer expiry test is evaluated again on a row a concurrent write has just renewed
   * (READ COMMITTED re-checks updated rows), so a record renewed meanwhile is never removed.
   */
  async pruneExpired(limit = 1000): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new Error('Invalid prune limit');
    }
    try {
      const result = await this.db.query<{ id: string }>(
        `/* aws-transient:prune-expired */
         DELETE FROM ${TABLE}
         WHERE (tenant_id, kind, id) IN (
           SELECT tenant_id, kind, id FROM ${TABLE}
           WHERE expires_at_ms <= ${DB_NOW_MS}
             AND NOT (
               kind = 'kv'
               AND id LIKE 'authrim-audit-drain-receipt:%'
               AND EXISTS (
                 SELECT 1 FROM authrim_aws_audit_events a
                 WHERE a.tenant_id = ${TABLE}.tenant_id
                   AND a.id = substring(${TABLE}.id FROM 29)
               )
             )
           ORDER BY expires_at_ms LIMIT $1
         ) AND expires_at_ms <= ${DB_NOW_MS}
         RETURNING id`,
        [limit]
      );
      return result.rowCount ?? result.rows.length;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (
        code !== '42P01' ||
        !(error instanceof Error) ||
        !error.message.includes('authrim_aws_audit_events')
      ) {
        throw error;
      }
      const fallback = await this.db.query<{ id: string }>(
        `/* aws-transient:prune-expired-standalone */
         DELETE FROM ${TABLE}
         WHERE (tenant_id, kind, id) IN (
           SELECT tenant_id, kind, id FROM ${TABLE}
           WHERE expires_at_ms <= ${DB_NOW_MS}
           ORDER BY expires_at_ms LIMIT $1
         ) AND expires_at_ms <= ${DB_NOW_MS}
         RETURNING id`,
        [limit]
      );
      return fallback.rowCount ?? fallback.rows.length;
    }
  }
}
