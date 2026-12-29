/** Durable account authentication state for the AWS sign-in profile. */

import type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
} from '@authrim/ar-lib-core';
import {
  ACCOUNT_LIFECYCLE_OPERATION_ID,
  adoptCoreLifecycle,
} from '@authrim/ar-lib-core/services/account-lifecycle/adopt';
import type { PostgresQueryClient } from './postgres-transient-state';

type AccountRow = {
  lifecycle: AccountAuthenticationLifecycle | null;
  lifecycle_version_ms: string | number | null;
  lifecycle_operation_id: string | null;
  revoked_after_ms: string | number | null;
  last_login_at_ms: string | number | null;
};

type CounterResultRow = {
  lifecycle: AccountAuthenticationLifecycle | null;
  counter: string | number | null;
};

const STATE_TABLE = 'authrim_aws_account_auth_state';
const COUNTER_TABLE = 'authrim_aws_passkey_counters';
const SAFE_TENANT_ID = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/u;
const SAFE_USER_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_CREDENTIAL_ID = /^[a-zA-Z0-9_.:-]{1,256}$/u;
const LIFECYCLES = new Set<AccountAuthenticationLifecycle>([
  'active',
  'suspended',
  'locked',
  'deleting',
  'deleted',
  'inactive',
]);

function assertIdentity(tenantId: string, userId: string, accountId: string): void {
  if (
    !SAFE_TENANT_ID.test(tenantId) ||
    !SAFE_USER_ID.test(userId) ||
    accountId !== `account:${userId}`
  ) {
    throw new Error('session_revocation_identity_invalid');
  }
}

function assertPositiveTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name}_timestamp_invalid`);
}

function assertCounter(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('passkey_counter_invalid');
}

function nullableMs(value: string | number | null): number | null {
  if (value === null) return null;
  const result = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new Error('Invalid account authentication timestamp');
  }
  return result;
}

function accountSnapshot(row: AccountRow | undefined): AccountAuthenticationSnapshot {
  if (!row) {
    return {
      revokedAfterMs: null,
      lastLoginAtMs: null,
      lifecycle: null,
      lifecycleVersionMs: null,
      lifecycleOperationId: null,
    };
  }
  if (row.lifecycle !== null && !LIFECYCLES.has(row.lifecycle)) {
    throw new Error('Invalid account authentication lifecycle');
  }
  return {
    revokedAfterMs: nullableMs(row.revoked_after_ms),
    lastLoginAtMs: nullableMs(row.last_login_at_ms),
    lifecycle: row.lifecycle,
    lifecycleVersionMs: nullableMs(row.lifecycle_version_ms),
    lifecycleOperationId: row.lifecycle_operation_id,
  };
}

/**
 * The account row is durable and must be restored or explicitly initialized from
 * a trusted source lifecycle. Reads never turn an absent row into `active`.
 */
export class PostgresAccountAuthStateStore {
  constructor(private readonly db: PostgresQueryClient) {}

  async getAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string
  ): Promise<AccountAuthenticationSnapshot> {
    assertIdentity(tenantId, userId, accountId);
    const result = await this.db.query<AccountRow>(
      `/* aws-account-auth:get-state */
       SELECT lifecycle, lifecycle_version_ms, lifecycle_operation_id,
              revoked_after_ms, last_login_at_ms
       FROM ${STATE_TABLE}
       WHERE tenant_id = $1 AND user_id = $2 AND account_id = $3`,
      [tenantId, userId, accountId]
    );
    return accountSnapshot(result.rows[0]);
  }

  async initializeAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    lifecycle: AccountAuthenticationLifecycle,
    sourceVersionMs: number
  ): Promise<AccountAuthenticationSnapshot> {
    assertIdentity(tenantId, userId, accountId);
    if (!LIFECYCLES.has(lifecycle)) throw new Error('account_authentication_lifecycle_invalid');
    assertPositiveTimestamp(sourceVersionMs, 'account_auth_state');
    const result = await this.db.query<AccountRow>(
      `/* aws-account-auth:initialize-state */
       INSERT INTO ${STATE_TABLE} AS current
         (tenant_id, user_id, account_id, lifecycle, lifecycle_version_ms,
          lifecycle_operation_id, revoked_after_ms, last_login_at_ms)
       VALUES ($1, $2, $3, $4, $5::bigint, NULL, NULL, NULL)
       ON CONFLICT (tenant_id, user_id) DO UPDATE
         SET account_id = current.account_id
       RETURNING lifecycle, lifecycle_version_ms, lifecycle_operation_id,
                 revoked_after_ms, last_login_at_ms`,
      [tenantId, userId, accountId, lifecycle, sourceVersionMs]
    );
    if (!result.rows[0]) throw new Error('Account authentication state unavailable');
    return accountSnapshot(result.rows[0]);
  }

  /**
   * The state adopts Core's lifecycle (ar-lib-core account-lifecycle/adopt.ts) in one conditional
   * upsert: it writes only when not settled and not a terminal divergence. When it writes
   * nothing, the row is read and the same rule (in TypeScript) tells settled from terminal.
   */
  async adoptCoreLifecycleRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    lifecycle: AccountAuthenticationLifecycle,
    coreVersionMs: number,
    operationId: string | null,
    nowMs: number
  ): Promise<{
    state: AccountAuthenticationSnapshot;
    endedSessions: never[];
    changed: boolean;
  }> {
    assertIdentity(tenantId, userId, accountId);
    assertPositiveTimestamp(nowMs, 'session_list');
    if (!LIFECYCLES.has(lifecycle)) throw new Error('account_authentication_lifecycle_invalid');
    assertPositiveTimestamp(coreVersionMs, 'account_auth_state');
    if (operationId !== null && !ACCOUNT_LIFECYCLE_OPERATION_ID.test(operationId)) {
      throw new Error('account_authentication_operation_id_invalid');
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await this.db.query<AccountRow>(
        `/* aws-account-auth:adopt-core-lifecycle */
         INSERT INTO ${STATE_TABLE} AS current
           (tenant_id, user_id, account_id, lifecycle, lifecycle_version_ms,
            lifecycle_operation_id, revoked_after_ms, last_login_at_ms)
         VALUES ($1, $2, $3, $4::text, $5::bigint, COALESCE($6::text, 'core-follow'),
                 CASE WHEN $4::text <> 'active' THEN GREATEST(2, $5::bigint) ELSE NULL END,
                 NULL)
         ON CONFLICT (tenant_id, user_id) DO UPDATE
           SET lifecycle = $4::text,
               lifecycle_version_ms =
                 GREATEST(COALESCE(current.lifecycle_version_ms, 0) + 1, $5::bigint),
               lifecycle_operation_id = COALESCE($6::text, 'core-follow'),
               -- nextRevocationEpoch (account-lifecycle/decide.ts), with no clock term: past
               -- every epoch-relative bound (prev + 2) and every registered or reserved bound
               -- (the watermark last_login_at_ms + 1), and at least the transition version.
               revoked_after_ms = CASE WHEN $4::text <> 'active'
                 THEN GREATEST(COALESCE(current.revoked_after_ms, 0) + 2,
                               COALESCE(current.last_login_at_ms, 0) + 1,
                               GREATEST(COALESCE(current.lifecycle_version_ms, 0) + 1, $5::bigint))
                 ELSE current.revoked_after_ms END
         WHERE current.account_id = $3
           AND NOT (current.lifecycle IS NOT DISTINCT FROM $4::text
                    AND ($4::text = 'active' OR COALESCE(current.revoked_after_ms, 0) >= $5::bigint))
           AND NOT (COALESCE(current.lifecycle, '') IN ('deleting', 'deleted')
                    AND $4::text NOT IN ('deleting', 'deleted'))
           AND NOT (COALESCE(current.lifecycle, '') = 'deleted' AND $4::text = 'deleting')
           AND NOT (current.lifecycle_operation_id IS NOT NULL
                    AND current.lifecycle_version_ms IS NOT NULL
                    AND $5::bigint < current.lifecycle_version_ms)
         RETURNING lifecycle, lifecycle_version_ms, lifecycle_operation_id,
                   revoked_after_ms, last_login_at_ms`,
        [tenantId, userId, accountId, lifecycle, coreVersionMs, operationId]
      );
      if (result.rows[0]) {
        return { state: accountSnapshot(result.rows[0]), endedSessions: [], changed: true };
      }
      const current = await this.getAccountStateRpc(tenantId, userId, accountId);
      // Throws lifecycle_divergence_terminal; null: settled. Otherwise a concurrent write: again.
      if (
        adoptCoreLifecycle(current, { lifecycle, versionMs: coreVersionMs, operationId }) === null
      )
        return { state: current, endedSessions: [], changed: false };
    }
    throw new Error('account_auth_state_contended');
  }

  /**
   * Reserves the grant bound of a fresh proof of authentication: `max(provenAtMs,
   * revokedAfterMs + 1)`, and raises the watermark `last_login_at_ms` to it so the next revoking
   * transition (adoptCoreLifecycleRpc) moves the epoch past it. Refused unless the account is
   * active.
   *
   * One conditional UPDATE is the compare-and-swap: under READ COMMITTED a concurrent writer of
   * the same row makes PostgreSQL re-check the WHERE clause and recompute the SET against the
   * committed row, so the bound always reflects the epoch it was written against and a
   * transition committed first (a revocation or a lifecycle that is not active) wins.
   */
  async reserveGrantBoundRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    provenAtMs: number
  ): Promise<{ v: 1; boundAtMs: number }> {
    assertIdentity(tenantId, userId, accountId);
    assertPositiveTimestamp(provenAtMs, 'grant_bound_reservation');
    const result = await this.db.query<{ bound_at_ms: string | number | null }>(
      `/* aws-account-auth:reserve-grant-bound */
       UPDATE ${STATE_TABLE} AS current
          SET last_login_at_ms = GREATEST(
                COALESCE(current.last_login_at_ms, 0),
                GREATEST($4::bigint, COALESCE(current.revoked_after_ms, 0) + 1))
        WHERE current.tenant_id = $1 AND current.user_id = $2 AND current.account_id = $3
          AND current.lifecycle = 'active'
        RETURNING GREATEST($4::bigint, COALESCE(current.revoked_after_ms, 0) + 1) AS bound_at_ms`,
      [tenantId, userId, accountId, provenAtMs]
    );
    const row = result.rows[0];
    if (row) {
      const boundAtMs = nullableMs(row.bound_at_ms);
      if (boundAtMs === null || boundAtMs < 1) throw new Error('grant_bound_reservation_invalid');
      return { v: 1, boundAtMs };
    }
    // Nothing written: tell an account never initialized from one that may not sign in.
    const state = await this.getAccountStateRpc(tenantId, userId, accountId);
    if (state.lifecycle === null) throw new Error('account_auth_state_uninitialized');
    throw new Error('account_authentication_not_allowed');
  }

  /**
   * Ends everything the account signed in to so far: moves the revocation epoch past every bound
   * handed out (`max(revokedAfterMs + 2, last_login_at_ms + 1, revokedAfterMs asked for)`, the
   * shared nextRevocationEpoch rule) and answers the new epoch. The lifecycle is left as it is and
   * does not matter: the sessions of a suspended account are ended too.
   *
   * One UPDATE is the compare-and-swap, as in reserveGrantBoundRpc: a concurrent writer of the row
   * makes PostgreSQL recompute the SET against the committed row, so two revocations get two
   * epochs and neither moves it back.
   *
   * Null when the account has no row: nothing was revoked. An epoch cannot be kept without a
   * lifecycle, which only Core decides, and such an account may still have a grant outstanding (a
   * code issued at the bound of an absent epoch), so the caller creates the row from Core
   * (adoptCoreLifecycleRpc) and asks again.
   */
  async revokeAllRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    revokedAfterMs: number
  ): Promise<{ revokedAfterMs: number } | null> {
    assertIdentity(tenantId, userId, accountId);
    assertPositiveTimestamp(revokedAfterMs, 'session_revocation');
    const result = await this.db.query<{ revoked_after_ms: string | number | null }>(
      `/* aws-account-auth:revoke-all */
       UPDATE ${STATE_TABLE} AS current
          SET revoked_after_ms = GREATEST(
                COALESCE(current.revoked_after_ms, 0) + 2,
                COALESCE(current.last_login_at_ms, 0) + 1,
                $4::bigint)
        WHERE current.tenant_id = $1 AND current.user_id = $2 AND current.account_id = $3
        RETURNING current.revoked_after_ms`,
      [tenantId, userId, accountId, revokedAfterMs]
    );
    const row = result.rows[0];
    if (!row) return null;
    const epoch = nullableMs(row.revoked_after_ms);
    if (epoch === null || epoch < revokedAfterMs) throw new Error('session_revocation_invalid');
    return { revokedAfterMs: epoch };
  }

  /**
   * A single SQL statement locks the account row and conditionally upserts the
   * credential counter. A missing/inactive account never creates a counter.
   * The source credential counter is a floor if replication lagged behind it.
   */
  async advancePasskeyCounterRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    credentialId: string,
    sourceCounter: number,
    newCounter: number,
    observedAtMs: number
  ): Promise<{ counter: number; advanced: boolean }> {
    assertIdentity(tenantId, userId, accountId);
    if (!SAFE_CREDENTIAL_ID.test(credentialId)) {
      throw new Error('account_authentication_credential_id_invalid');
    }
    assertCounter(sourceCounter);
    assertCounter(newCounter);
    assertPositiveTimestamp(observedAtMs, 'passkey_counter');
    const result = await this.db.query<CounterResultRow>(
      `/* aws-account-auth:advance-passkey-counter */
       WITH account AS MATERIALIZED (
         SELECT lifecycle FROM ${STATE_TABLE}
         WHERE tenant_id = $1 AND user_id = $2 AND account_id = $3
         FOR UPDATE
       ), advanced AS (
         INSERT INTO ${COUNTER_TABLE} AS current
           (tenant_id, user_id, credential_id, counter, updated_at_ms)
         SELECT $1, $2, $4, $6::bigint, $7::bigint
         FROM account
         WHERE lifecycle = 'active'
           AND (($5::bigint = 0 AND $6::bigint = 0) OR $6::bigint > $5::bigint)
         ON CONFLICT (tenant_id, user_id, credential_id) DO UPDATE
           SET counter = EXCLUDED.counter,
               updated_at_ms = EXCLUDED.updated_at_ms
         WHERE (EXCLUDED.counter = 0 AND current.counter = 0 AND $5::bigint = 0)
            OR EXCLUDED.counter > GREATEST(current.counter, $5::bigint)
         RETURNING counter
       )
       SELECT (SELECT lifecycle FROM account) AS lifecycle,
              (SELECT counter FROM advanced) AS counter`,
      [tenantId, userId, accountId, credentialId, sourceCounter, newCounter, observedAtMs]
    );
    const row = result.rows[0];
    if (!row || row.lifecycle === null) throw new Error('account_auth_state_uninitialized');
    if (row.lifecycle !== 'active') throw new Error('account_authentication_not_allowed');
    if (row.counter === null) throw new Error('passkey_counter_replay');
    const counter = nullableMs(row.counter);
    if (counter === null) throw new Error('passkey_counter_replay');
    return { counter, advanced: counter !== 0 };
  }

  async deleteCredentialStateRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    method: 'passkey' | 'totp',
    credentialId: string
  ): Promise<boolean> {
    assertIdentity(tenantId, userId, accountId);
    if (method !== 'passkey' && method !== 'totp') {
      throw new Error('account_authentication_credential_method_invalid');
    }
    if (!SAFE_CREDENTIAL_ID.test(credentialId)) {
      throw new Error('account_authentication_credential_id_invalid');
    }
    if (method !== 'passkey') {
      return false;
    }
    const result = await this.db.query<{ credential_id: string }>(
      `/* aws-account-auth:delete-passkey-counter */
       DELETE FROM ${COUNTER_TABLE}
       WHERE tenant_id = $1 AND user_id = $2 AND credential_id = $3
       RETURNING credential_id`,
      [tenantId, userId, credentialId]
    );
    return result.rows.length === 1;
  }
}
