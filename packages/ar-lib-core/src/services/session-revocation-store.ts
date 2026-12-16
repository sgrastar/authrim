import type { Env } from '../types/env';
import { isValidTenantIdentifier } from '../utils/tenant-request-policy';
import type { SessionRevocationStore } from '../durable-objects/SessionRevocationStore';
import type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
} from '../durable-objects/SessionRevocationStore';
import type { AccountAuthStateFollower } from './account-lifecycle/service';
import { emitEndUserCredentialLifecycleEvent } from '../vc/end-user-credential-events';
import { createLogger } from '../utils/logger';

export const SESSION_REVOCATION_AUTHORITY = 'user-session-do-v1' as const;

type SessionRevocationEnv = Pick<Env, 'SESSION_REVOCATION_STORE' | 'AUTH_RUNTIME_PORTS'>;

export function getSessionRevocationStore(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string
): DurableObjectStub<SessionRevocationStore> {
  if (env.AUTH_RUNTIME_PORTS) {
    if (!isValidTenantIdentifier(tenantId) || !userId.trim()) {
      throw new Error('auth_runtime_account_identity_invalid');
    }
    const store = env.AUTH_RUNTIME_PORTS.sessionRevocation.forAccount({ tenantId, userId });
    if (!store) throw new Error('auth_runtime_session_revocation_unavailable');
    // Existing callers receive a DO stub type, but use only its RPC methods. The AWS port
    // implements those methods directly and never constructs a DurableObjectNamespace.
    return store as unknown as DurableObjectStub<SessionRevocationStore>;
  }
  const namespace = env.SESSION_REVOCATION_STORE;
  if (!namespace) throw new Error('session_revocation_store_unavailable');
  return namespace.get(namespace.idFromName(`tenant:${tenantId}:user-session:${userId}`));
}

export interface AccountAuthenticationHydration {
  lifecycle: AccountAuthenticationLifecycle;
  sourceVersionMs: number;
  /** The lifecycle version and operation the Core account records, when any. */
  lifecycleVersionMs?: number | null;
  lifecycleOperationId?: string | null;
}

/**
 * An uninitialized state starts by adopting Core (the same rule as every later change), at the
 * version and operation Core recorded; without a recorded one, at the account's update time.
 */
function adoptHydration(
  store: DurableObjectStub<SessionRevocationStore>,
  tenantId: string,
  userId: string,
  hydration: AccountAuthenticationHydration
): Promise<AccountAuthenticationSnapshot> {
  return store
    .adoptCoreLifecycleRpc(
      tenantId,
      userId,
      `account:${userId}`,
      hydration.lifecycle,
      hydration.lifecycleVersionMs ?? hydration.sourceVersionMs,
      hydration.lifecycleOperationId ?? null,
      Date.now()
    )
    .then((result) => result.state);
}

export function isAccountAuthenticationDeniedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === 'account_authentication_not_allowed' ||
    error.message === 'passkey_counter_replay' ||
    error.message === 'totp_time_step_replay'
  );
}

function isAccountAuthenticationStateUninitialized(error: unknown): boolean {
  return error instanceof Error && error.message === 'account_auth_state_uninitialized';
}

async function initializeAccountAuthenticationState(
  store: DurableObjectStub<SessionRevocationStore>,
  tenantId: string,
  userId: string,
  loader: () => Promise<AccountAuthenticationHydration | null>
): Promise<void> {
  const hydration = await loader();
  if (!hydration) throw new Error('account_authentication_not_allowed');
  const state = await store.getAccountStateRpc(tenantId, userId, `account:${userId}`);
  if (state.lifecycle === null) await adoptHydration(store, tenantId, userId, hydration);
}

export async function ensureAccountAuthenticationState(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string,
  loader: () => Promise<AccountAuthenticationHydration | null>
): Promise<AccountAuthenticationSnapshot> {
  const accountId = `account:${userId}`;
  const store = getSessionRevocationStore(env, tenantId, userId);
  let state: AccountAuthenticationSnapshot = await store.getAccountStateRpc(
    tenantId,
    userId,
    accountId
  );
  if (state.lifecycle === null) {
    const hydration = await loader();
    if (!hydration) throw new Error('account_authentication_not_allowed');
    state = await adoptHydration(store, tenantId, userId, hydration);
  }
  if (state.lifecycle !== 'active') throw new Error('account_authentication_not_allowed');
  return state;
}

/**
 * Accept a verified WebAuthn assertion in one DO round trip for initialized accounts. D1 is read
 * only during lazy migration of an account whose DO state has not been initialized yet.
 */
export async function advancePasskeyAuthenticationState(
  env: SessionRevocationEnv,
  input: {
    tenantId: string;
    userId: string;
    credentialId: string;
    storedCounter: number;
    observedCounter: number;
    observedAtMs: number;
  },
  loader: () => Promise<AccountAuthenticationHydration | null>
): Promise<{ counter: number; advanced: boolean }> {
  const store = getSessionRevocationStore(env, input.tenantId, input.userId);
  const advance = () =>
    store.advancePasskeyCounterRpc(
      input.tenantId,
      input.userId,
      `account:${input.userId}`,
      input.credentialId,
      input.storedCounter,
      input.observedCounter,
      input.observedAtMs
    );
  try {
    return await advance();
  } catch (error) {
    if (!isAccountAuthenticationStateUninitialized(error)) throw error;
    await initializeAccountAuthenticationState(store, input.tenantId, input.userId, loader);
    return advance();
  }
}

/**
 * Consume a verified TOTP time step in one DO round trip for initialized accounts. D1 is read only
 * for lazy state initialization.
 */
export async function consumeTotpAuthenticationState(
  env: SessionRevocationEnv,
  input: {
    tenantId: string;
    userId: string;
    credentialId: string;
    storedLastUsedTimeStep: number | null;
    observedTimeStep: number;
    observedAtMs: number;
  },
  loader: () => Promise<AccountAuthenticationHydration | null>
): Promise<{ lastAcceptedTimeStep: number }> {
  const store = getSessionRevocationStore(env, input.tenantId, input.userId);
  const consume = () =>
    store.consumeTotpTimeStepRpc(
      input.tenantId,
      input.userId,
      `account:${input.userId}`,
      input.credentialId,
      input.storedLastUsedTimeStep,
      input.observedTimeStep,
      input.observedAtMs
    );
  try {
    return await consume();
  } catch (error) {
    if (!isAccountAuthenticationStateUninitialized(error)) throw error;
    await initializeAccountAuthenticationState(store, input.tenantId, input.userId, loader);
    return consume();
  }
}

/**
 * The account's authentication state as its Durable Object holds it (lifecycle null: not
 * initialized yet; sign-in then hydrates it from the canonical account).
 */
export async function readAccountAuthenticationState(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string
): Promise<AccountAuthenticationSnapshot> {
  return getSessionRevocationStore(env, tenantId, userId).getAccountStateRpc(
    tenantId,
    userId,
    `account:${userId}`
  );
}

/**
 * Initializes an account's authentication state that has none yet from the canonical account
 * (as sign-in does), so a change made to the canonical account next is not read back as the
 * state it started from. An initialized state is left as it is.
 */
export async function initializeAccountAuthenticationFromAccount(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string,
  hydration: AccountAuthenticationHydration
): Promise<AccountAuthenticationSnapshot> {
  const store = getSessionRevocationStore(env, tenantId, userId);
  const state = await store.getAccountStateRpc(tenantId, userId, `account:${userId}`);
  if (state.lifecycle !== null) return state;
  return adoptHydration(store, tenantId, userId, hydration);
}

export async function transitionAccountAuthenticationState(
  env: SessionRevocationEnv,
  input: {
    tenantId: string;
    userId: string;
    lifecycle: AccountAuthenticationLifecycle;
    sourceVersionMs: number;
    operationId: string;
    revokeSessions: boolean;
  }
): Promise<AccountAuthenticationSnapshot> {
  return getSessionRevocationStore(env, input.tenantId, input.userId).setAccountLifecycleRpc(
    input.tenantId,
    input.userId,
    `account:${input.userId}`,
    input.lifecycle,
    input.sourceVersionMs,
    input.operationId,
    input.revokeSessions
  );
}

/**
 * As `transitionAccountAuthenticationState`, also returning the sessions the transition ended
 * (unexpired, revoked by this epoch move and not an earlier one), for telling the relying parties
 * signed in through them.
 */
export async function transitionAccountAuthenticationStateEndingSessions(
  env: Pick<Env, 'SESSION_REVOCATION_STORE'>,
  input: Parameters<typeof transitionAccountAuthenticationState>[1]
): Promise<{ state: AccountAuthenticationSnapshot; endedSessionIds: string[] }> {
  const { state, endedSessions } = await getSessionRevocationStore(
    env,
    input.tenantId,
    input.userId
  ).setAccountLifecycleEndingSessionsRpc(
    input.tenantId,
    input.userId,
    `account:${input.userId}`,
    input.lifecycle,
    input.sourceVersionMs,
    input.operationId,
    input.revokeSessions,
    Date.now()
  );
  return { state, endedSessionIds: endedSessions.map((entry) => entry.sessionId) };
}

/**
 * The account's authentication state adopts its Core account's lifecycle (Core decides; see
 * account-lifecycle/adopt.ts). Returns the sessions it ended when it moved the epoch.
 */
export async function adoptCoreAccountLifecycle(
  env: SessionRevocationEnv,
  input: {
    tenantId: string;
    userId: string;
    lifecycle: AccountAuthenticationLifecycle;
    versionMs: number;
    operationId: string | null;
  }
): Promise<{ state: AccountAuthenticationSnapshot; endedSessionIds: string[] }> {
  const result = await getSessionRevocationStore(
    env,
    input.tenantId,
    input.userId
  ).adoptCoreLifecycleRpc(
    input.tenantId,
    input.userId,
    `account:${input.userId}`,
    input.lifecycle,
    input.versionMs,
    input.operationId,
    Date.now()
  );
  return {
    state: result.state,
    endedSessionIds: result.endedSessions.map((entry) => entry.sessionId),
  };
}

/** The authentication-state follower of AccountLifecycleService on this runtime. */
export function createEnvAccountAuthStateFollower(
  env: SessionRevocationEnv
): AccountAuthStateFollower {
  return {
    adopt: (input) => adoptCoreAccountLifecycle(env, input),
    // After the account change committed: queue the end-user credential force revoke for an
    // account that is no longer active (O2: an enqueue failure propagates so the caller retries;
    // a resumed account queues nothing and its credentials are not restored). Costs nothing while
    // end-user issuance is unavailable. `env` is the runtime's full environment in every caller.
    async onLifecycleCommitted(event) {
      if (event.lifecycleState === 'active') return;
      try {
        await emitEndUserCredentialLifecycleEvent(env as Env, {
          tenantId: event.tenantId,
          userId: event.userId,
          lifecycle: event.lifecycleState,
          versionMs: event.versionMs ?? Date.now(),
          operationId: event.operationId,
        });
      } catch (error) {
        // Some callers absorb this error (an IdP lifecycle signal, the deletion runner: the 24-hour
        // re-check then revokes), so it is made visible here, ids only.
        createLogger({ tenantId: event.tenantId }).error(
          'End-user credential revocation was not queued after an account lifecycle change',
          {
            tenantId: event.tenantId,
            userId: event.userId,
            lifecycle: event.lifecycleState,
            operationId: event.operationId,
            error: error instanceof Error ? error.message : 'unknown',
          }
        );
        throw error;
      }
    },
  };
}

/**
 * As `recordUserSessionRevocation`, also returning the sessions the revocation ended (see
 * `transitionAccountAuthenticationStateEndingSessions`).
 */
export async function recordUserSessionRevocationEndingSessions(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string,
  revokedAfterMs = Date.now()
): Promise<{ revokedAfterMs: number; endedSessionIds: string[] }> {
  const result = await getSessionRevocationStore(env, tenantId, userId).revokeAllEndingSessionsRpc(
    tenantId,
    userId,
    `account:${userId}`,
    revokedAfterMs,
    Date.now()
  );
  return {
    revokedAfterMs: result.revokedAfterMs,
    endedSessionIds: result.endedSessions.map((entry) => entry.sessionId),
  };
}

/** Advance the sole per-user session revocation authority. */
export async function recordUserSessionRevocation(
  env: SessionRevocationEnv,
  tenantId: string,
  userId: string,
  revokedAfterMs = Date.now()
): Promise<number> {
  const accountId = `account:${userId}`;
  await getSessionRevocationStore(env, tenantId, userId).revokeAllRpc(
    tenantId,
    userId,
    accountId,
    revokedAfterMs
  );
  return revokedAfterMs;
}

// Compatibility signature for SAML integrations; the user-scoped DO remains authoritative.
export async function recordHybridUserSessionRevocationEpoch(
  env: SessionRevocationEnv,
  _legacyCoreAdapter: unknown,
  tenantId: string,
  userId: string,
  revokedAfterMs = Date.now()
): Promise<number> {
  return recordUserSessionRevocation(env, tenantId, userId, revokedAfterMs);
}
