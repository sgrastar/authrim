/** AWS state composition for the existing Authrim Direct Auth passkey handlers. */

import { randomBytes } from 'node:crypto';
import type {
  AuthRuntimePorts,
  RefreshTokenFamiliesPort,
  SessionClientsPort,
  TokenRevocationPort,
} from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type {
  Challenge,
  ChallengeType,
  StoreChallengeRequest,
} from '@authrim/ar-lib-core/durable-objects/ChallengeStore';
import type {
  Session,
  SessionBoundInput,
  SessionData,
  SessionDataUpdateOptions,
} from '@authrim/ar-lib-core/durable-objects/SessionStore';
import type { UserSessionIndexEntry } from '@authrim/ar-lib-core/durable-objects/SessionRevocationStore';
import type { RegionKey } from '@authrim/ar-lib-core/utils/region-sharding';
import {
  ensureDatabaseAdapter,
  findCanonicalAccountAuthenticationState,
  type DatabaseSource,
} from '@authrim/ar-lib-core';
import {
  admitByAccountLifecycle,
  createCoreAccountLifecycleGateReader,
  type AccountLifecycleGateReader,
} from '@authrim/ar-lib-core/services/account-lifecycle/gate-reader';
import type {
  AccountAuthStateStore,
  AuthorizationCodeStore,
  RateLimitStore,
  ReplayGuardStore,
  TransientStateStore,
  StoreChallengeInput,
  TransientChallenge,
  TransientSession,
} from './storage/state-ports';
import {
  offersAuthorizationCodeAuthority,
  type AuthorizationCodeObligationSettler,
} from './storage/postgres-authorization-code';

const SESSION_REVOCATION_AUTHORITY = 'user-session-do-v1' as const;
/** ar-lib-core SessionStore's `SESSION_BOUND_CONTRACT` (that module is Cloudflare-only). */
const SESSION_BOUND_CONTRACT = 'v1' as const;
const SESSION_BOUND_PATH = /^[a-z0-9][a-z0-9._:/-]{0,127}$/u;
const TENANT_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/u;
const REGION_KEYS = new Set<RegionKey>(['apac', 'weur', 'eeur', 'enam', 'wnam', 'oc', 'afr', 'me']);

export interface CreateAuthRuntimePortsInput {
  state: TransientStateStore;
  accountAuthentication: AccountAuthStateStore;
  /**
   * Normal SAML passkey sign-in emits a Direct Auth code before session redemption. A PostgreSQL
   * store also offers the code authority (redemption at the token endpoint).
   */
  authorizationCodes: AuthorizationCodeStore;
  /**
   * Refuse composition unless the code store offers the authority: a runtime that redeems codes
   * must not start on a state backend that can only store them.
   */
  requireAuthorizationCodeAuthority?: boolean;
  /** Settles the revocations a code replay owes (the token revocation store). */
  authorizationCodeObligationSettler?: AuthorizationCodeObligationSettler;
  rateLimit: RateLimitStore;
  /** One-time token jtis (DPoP, client assertions, Native SSO, logout tokens). */
  replayGuard: ReplayGuardStore;
  /**
   * The account's Core database for the session lifecycle gate (Core decides: a session is
   * admitted only while the Core account, subject and publication are active). `null` only for a
   * composition that serves no end-user accounts (the platform admin runtime); every session there
   * is then judged by the authentication state alone.
   */
  lifecycleCore:
    | ((tenantId: string, accountId: string) => Promise<DatabaseSource | 'not_found'>)
    | null;
  /**
   * The account's Core database for ending every sign-in of an account that has no authentication
   * state yet: its state is created from Core first, so that the epoch is kept. Defaults to
   * `lifecycleCore`; given on its own by the platform admin runtime, which judges no end-user
   * session but ends them.
   */
  revocationCore?: (tenantId: string, accountId: string) => Promise<DatabaseSource | 'not_found'>;
  /** Stored only in the opaque session ID; The state store does not shard by this label. */
  sessionRegion?: RegionKey;
  /** Revoked token JWT IDs; without it token revocation is refused by name. */
  tokenRevocation?: TokenRevocationPort;
  /** A session's relying parties and `sid` aliases; without it they are refused by name. */
  sessionClients?: SessionClientsPort;
  /** Refresh token families; without it no refresh token is issued, redeemed or revoked. */
  refreshTokens?: RefreshTokenFamiliesPort;
}

function assertTenantId(tenantId: string): void {
  if (!TENANT_ID_PATTERN.test(tenantId)) throw new Error('auth_runtime_tenant_invalid');
}

function assertIdentity(value: string, name: string): void {
  if (!value.trim()) throw new Error(`auth_runtime_${name}_missing`);
}

function assertAccountIdentity(
  expectedTenantId: string,
  expectedUserId: string,
  tenantId: string,
  userId: string,
  accountId: string
): void {
  if (
    tenantId !== expectedTenantId ||
    userId !== expectedUserId ||
    accountId !== `account:${expectedUserId}`
  ) {
    throw new Error('auth_runtime_account_identity_mismatch');
  }
}

function challengeInput(request: StoreChallengeRequest): StoreChallengeInput {
  return {
    id: request.id,
    tenantId: request.tenantId,
    type: request.type,
    userId: request.userId,
    challenge: request.challenge,
    ttlMs: request.ttl * 1000,
    ...(request.notAfterMs !== undefined ? { notAfterMs: request.notAfterMs } : {}),
    ...(request.email !== undefined ? { email: request.email } : {}),
    ...(request.redirectUri !== undefined ? { redirectUri: request.redirectUri } : {}),
    ...(request.metadata !== undefined ? { metadata: request.metadata } : {}),
  };
}

function challengeRecord(row: TransientChallenge): Challenge {
  return {
    id: row.id,
    tenantId: row.tenantId,
    type: row.type as ChallengeType,
    userId: row.userId,
    challenge: row.challenge,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    consumed: false,
    ...(row.email !== undefined ? { email: row.email } : {}),
    ...(row.redirectUri !== undefined ? { redirectUri: row.redirectUri } : {}),
    ...(row.metadata !== undefined ? { metadata: row.metadata } : {}),
    ...(row.consumedBy !== undefined ? { consumedBy: row.consumedBy } : {}),
  };
}

/** The Cloudflare SessionStore's bound-input validation, with the same error. */
function validateSessionBoundInput(bound: unknown): SessionBoundInput | undefined {
  if (bound === undefined) return undefined;
  if (bound === null || typeof bound !== 'object') throw new Error('session_bound_input_invalid');
  const input = bound as Record<string, unknown>;
  if (input.kind === 'derived') {
    if (
      typeof input.boundAtMs !== 'number' ||
      !Number.isSafeInteger(input.boundAtMs) ||
      input.boundAtMs < 1 ||
      (input.source !== 'artifact' && input.source !== 'session')
    ) {
      throw new Error('session_bound_input_invalid');
    }
    return { kind: 'derived', boundAtMs: input.boundAtMs, source: input.source };
  }
  if (input.kind === 'unchanged') {
    if (typeof input.path !== 'string' || !SESSION_BOUND_PATH.test(input.path)) {
      throw new Error('session_bound_input_invalid');
    }
    return { kind: 'unchanged', path: input.path };
  }
  throw new Error('session_bound_input_invalid');
}

function sessionRecord(row: TransientSession): Session {
  return {
    id: row.sessionId,
    tenantId: row.tenantId,
    userId: row.userId,
    accountId: `account:${row.userId}`,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revocationAuthority: SESSION_REVOCATION_AUTHORITY,
    revocationBoundAtMs: row.revocationBoundAtMs,
    sessionClientNamespaceVersion: 2,
    ...(row.data ? { data: row.data } : {}),
  };
}

async function requireActiveSessionAccount(
  accountAuthentication: AccountAuthStateStore,
  gate: AccountLifecycleGateReader | null,
  row: TransientSession
): Promise<void> {
  const authDenies = async () => {
    const state = await accountAuthentication.getAccountStateRpc(
      row.tenantId,
      row.userId,
      `account:${row.userId}`
    );
    return (
      state.lifecycle !== 'active' ||
      (state.revokedAfterMs !== null && row.revocationBoundAtMs <= state.revokedAfterMs)
    );
  };
  if (gate === null) {
    if (await authDenies()) throw new Error('account_authentication_not_allowed');
    return;
  }
  // Throws account_lifecycle_unavailable when Core cannot be read (the session is kept).
  const verdict = await admitByAccountLifecycle({
    gate,
    tenantId: row.tenantId,
    userId: row.userId,
    authDenies,
  });
  if (verdict !== 'allow') throw new Error('account_authentication_not_allowed');
}

/**
 * The code port: `store` alone for a backend that only stores codes, or every authority operation
 * over PostgreSQL. A code stored without a bound gets the epoch-relative one from the account's
 * authentication state, as the Cloudflare store assigns it.
 */
function authorizationCodePort(
  input: CreateAuthRuntimePortsInput
): NonNullable<AuthRuntimePorts['authorizationCodes']> {
  const codes = input.authorizationCodes;
  if (!offersAuthorizationCodeAuthority(codes)) {
    if (input.requireAuthorizationCodeAuthority === true) {
      throw new Error('auth_runtime_authorization_code_authority_requires_postgresql');
    }
    return { store: (request) => codes.store(request) };
  }
  const readRevocationEpoch = async (tenantId: string, userId: string) =>
    (await input.accountAuthentication.getAccountStateRpc(tenantId, userId, `account:${userId}`))
      .revokedAfterMs;
  const authority = codes.authority(
    input.authorizationCodeObligationSettler
      ? { settler: input.authorizationCodeObligationSettler }
      : {}
  );
  return {
    store: (request) => codes.store(request, readRevocationEpoch),
    storeCodeRpc: (request) => codes.store(request, readRevocationEpoch),
    consumeCodeRpc: (request) => authority.consumeCodeRpc(request),
    registerIssuedTokensV2Rpc: (request) => authority.registerIssuedTokensV2Rpc(request),
    abandonIssuedTokensRpc: (request) => authority.abandonIssuedTokensRpc(request),
    attachReplayedIssueRpc: (request) => authority.attachReplayedIssueRpc(request),
    settleRpc: (request) => authority.settleRpc(request),
    authorityInfoRpc: () => authority.authorityInfoRpc(),
  };
}

/** The revocation store, refusing any tenant that is not a tenant identifier. */
function tokenRevocationPort(port: TokenRevocationPort): TokenRevocationPort {
  return {
    async revoke(request) {
      assertTenantId(request.tenantId);
      return port.revoke(request);
    },
    async isRevoked(request) {
      assertTenantId(request.tenantId);
      return port.isRevoked(request);
    },
  };
}

/** The session-client store, refusing any tenant that is not a tenant identifier. */
function sessionClientsPort(port: SessionClientsPort): SessionClientsPort {
  return {
    async register(request) {
      assertTenantId(request.tenantId);
      return port.register(request);
    },
    async list(request) {
      assertTenantId(request.tenantId);
      return port.list(request);
    },
    async resolveOidcSid(request) {
      assertTenantId(request.tenantId);
      return port.resolveOidcSid(request);
    },
    async purgeEndedSessions(request) {
      // Never throws, as the port promises: a refused tenant purges nothing.
      if (!TENANT_ID_PATTERN.test(request.tenantId)) return;
      await port.purgeEndedSessions(request);
    },
  };
}

/** The refresh family store, refusing any tenant that is not a tenant identifier. */
function refreshTokensPort(port: RefreshTokenFamiliesPort): RefreshTokenFamiliesPort {
  return {
    forFamily(input) {
      assertTenantId(input.tenantId);
      return port.forFamily(input);
    },
    async revokeUserFamilies(input) {
      assertTenantId(input.tenantId);
      return port.revokeUserFamilies(input);
    },
    pruneExpired: (input) => port.pruneExpired(input),
  };
}

/**
 * Moves the account's revocation epoch and answers it. An account that never signed in may have no
 * state row while a grant is outstanding (an external sign-in without SSO issues its code at the
 * bound of an absent epoch), so the row is then created from Core, as a code redemption does, and
 * the epoch moved on it. Rows are never removed: whoever creates it first (this call, a sign-in or
 * a redemption), the second move finds it, and success is answered only with the epoch stored.
 */
async function revokeAllSignIns(
  input: Pick<
    CreateAuthRuntimePortsInput,
    'accountAuthentication' | 'lifecycleCore' | 'revocationCore'
  >,
  account: { tenantId: string; userId: string; accountId: string },
  revokedAfterMs: number
): Promise<{ revokedAfterMs: number }> {
  const store = input.accountAuthentication;
  const { tenantId, userId, accountId } = account;
  const move = async () =>
    (await store.revokeAllRpc?.(tenantId, userId, accountId, revokedAfterMs)) ?? null;
  const moved = await move();
  if (moved) return moved;

  const resolveCore = input.revocationCore ?? input.lifecycleCore;
  if (!resolveCore) throw new Error('auth_runtime_revocation_core_required');
  const source = await resolveCore(tenantId, accountId);
  const core =
    source === 'not_found'
      ? null
      : await findCanonicalAccountAuthenticationState(
          ensureDatabaseAdapter(source, 'account-revocation'),
          tenantId,
          userId
        );
  // No such account in Core: no grant of it is redeemable, and there is no lifecycle to record.
  if (!core) return { revokedAfterMs };
  let adoptError: unknown;
  try {
    await store.adoptCoreLifecycleRpc(
      tenantId,
      userId,
      accountId,
      core.lifecycle,
      core.lifecycleVersionMs ?? core.sourceVersionMs,
      core.lifecycleOperationId ?? null,
      Date.now()
    );
  } catch (error) {
    // A concurrent writer may have created the row in a state Core's snapshot cannot replace (a
    // deletion): the epoch moves on that row all the same.
    adoptError = error;
  }
  const settled = await move();
  if (settled) return settled;
  throw new Error('account_auth_state_uninitialized', { cause: adoptError });
}

/**
 * Returned selectors close over tenant and account identity. No Cloudflare namespace or DO stub
 * is emulated; each RPC maps to an atomic state operation or a scoped account check.
 */
export function createAuthRuntimePorts(input: CreateAuthRuntimePortsInput): AuthRuntimePorts {
  const sessionRegion = input.sessionRegion ?? 'apac';
  if (input.lifecycleCore === undefined) throw new Error('auth_runtime_lifecycle_gate_required');
  const lifecycleCore = input.lifecycleCore;
  const gate: AccountLifecycleGateReader | null =
    lifecycleCore === null
      ? null
      : // Decision only: the gate never settles the authentication state (the lifecycle service
        // does, and reports the sessions it ends).
        createCoreAccountLifecycleGateReader({ resolveCore: lifecycleCore });
  if (!REGION_KEYS.has(sessionRegion)) throw new Error('auth_runtime_session_region_invalid');

  return {
    rateLimit: { check: (request) => input.rateLimit.check(request) },
    replayGuard: {
      record(request) {
        assertTenantId(request.tenantId);
        return input.replayGuard.record(request);
      },
      isRecorded(request) {
        assertTenantId(request.tenantId);
        return input.replayGuard.isRecorded(request);
      },
    },
    authorizationCodes: authorizationCodePort(input),
    ...(input.tokenRevocation
      ? { tokenRevocation: tokenRevocationPort(input.tokenRevocation) }
      : {}),
    ...(input.sessionClients ? { sessionClients: sessionClientsPort(input.sessionClients) } : {}),
    ...(input.refreshTokens ? { refreshTokens: refreshTokensPort(input.refreshTokens) } : {}),
    challenges: {
      forIdentity(identity) {
        assertTenantId(identity.tenantId);
        assertIdentity(identity.key, 'challenge_identity');
        const tenantId = identity.tenantId;
        return {
          async storeChallengeRpc(request) {
            if (request.tenantId !== tenantId) {
              throw new Error('auth_runtime_challenge_tenant_mismatch');
            }
            const stored = await input.state.storeChallenge(challengeInput(request));
            if (!stored) throw new Error('Challenge already exists');
            return { success: true };
          },
          async consumeChallengeRpc(request) {
            if (request.tenantId !== tenantId) {
              throw new Error('auth_runtime_challenge_tenant_mismatch');
            }
            const row = await input.state.consumeChallenge(request);
            if (!row) throw new Error('Challenge not found or already consumed');
            return {
              challenge: row.challenge,
              userId: row.userId,
              ...(row.email !== undefined ? { email: row.email } : {}),
              ...(row.redirectUri !== undefined ? { redirectUri: row.redirectUri } : {}),
              ...(row.metadata !== undefined ? { metadata: row.metadata } : {}),
              createdAt: row.createdAt,
            };
          },
          async claimChallengeRpc(request) {
            if (request.tenantId !== tenantId) {
              throw new Error('auth_runtime_challenge_tenant_mismatch');
            }
            return { claimed: await input.state.claimChallenge(challengeInput(request)) };
          },
          async isClaimHeldRpc(request) {
            if (request.tenantId !== tenantId) {
              throw new Error('auth_runtime_challenge_tenant_mismatch');
            }
            return { held: await input.state.isChallengeClaimHeld(request) };
          },
          async deleteChallengeRpc(id) {
            return { deleted: await input.state.deleteChallenge({ tenantId, id }) };
          },
          async getChallengeRpc(id) {
            const row = await input.state.getChallenge({ tenantId, id });
            if (row) return challengeRecord(row);
            // A consumed challenge is read back only when it was consumed with an operation id,
            // so that operation can recognise its own consume (a login cancel whose answer was
            // lost). Any other consumed challenge stays unreadable, as before.
            const consumed = await input.state.getConsumedChallenge({ tenantId, id });
            return consumed ? { ...challengeRecord(consumed), consumed: true } : null;
          },
        };
      },
    },
    sessionRevocation: {
      forAccount(identity) {
        assertTenantId(identity.tenantId);
        assertIdentity(identity.userId, 'user_id');
        const { tenantId, userId } = identity;
        const reserveGrantBound = input.accountAuthentication.reserveGrantBoundRpc?.bind(
          input.accountAuthentication
        );
        return {
          async getAccountStateRpc(requestTenantId, requestUserId, accountId) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            return input.accountAuthentication.getAccountStateRpc(tenantId, userId, accountId);
          },
          async initializeAccountStateRpc(
            requestTenantId,
            requestUserId,
            accountId,
            lifecycle,
            sourceVersionMs
          ) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            return input.accountAuthentication.initializeAccountStateRpc(
              tenantId,
              userId,
              accountId,
              lifecycle,
              sourceVersionMs
            );
          },
          async adoptCoreLifecycleRpc(
            requestTenantId,
            requestUserId,
            accountId,
            lifecycle,
            coreVersionMs,
            operationId,
            nowMs
          ) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            const result = await input.accountAuthentication.adoptCoreLifecycleRpc(
              tenantId,
              userId,
              accountId,
              lifecycle,
              coreVersionMs,
              operationId,
              nowMs
            );
            // AWS sessions are refused by the epoch at use; no index lists them here.
            return { ...result, endedSessions: [] };
          },
          // The transition that ends sessions (an account deletion's `end_sessions` step): on AWS
          // Core decides the lifecycle, so the state adopts it, as adoptCoreLifecycleRpc does,
          // with the transition's version as Core's; a denying lifecycle moves the revocation
          // epoch. Only a transition that ends sessions is taken; no index lists them here.
          async setAccountLifecycleEndingSessionsRpc(
            requestTenantId: string,
            requestUserId: string,
            accountId: string,
            lifecycle: Parameters<typeof input.accountAuthentication.adoptCoreLifecycleRpc>[3],
            sourceVersionMs: number,
            operationId: string,
            revokeSessions: boolean,
            nowMs: number
          ) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            if (revokeSessions !== true)
              throw new Error('aws_account_lifecycle_transition_unsupported');
            const result = await input.accountAuthentication.adoptCoreLifecycleRpc(
              tenantId,
              userId,
              accountId,
              lifecycle,
              sourceVersionMs,
              operationId,
              nowMs
            );
            return { state: result.state, endedSessions: [] };
          },
          async advancePasskeyCounterRpc(
            requestTenantId,
            requestUserId,
            accountId,
            credentialId,
            sourceCounter,
            newCounter,
            observedAtMs
          ) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            return input.accountAuthentication.advancePasskeyCounterRpc(
              tenantId,
              userId,
              accountId,
              credentialId,
              sourceCounter,
              newCounter,
              observedAtMs
            );
          },
          async listActiveSessionsRpc(requestTenantId, requestUserId, accountId, nowMs) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
              throw new Error('session_list_timestamp_invalid');
            }
            if (!input.state.listActiveSessions) {
              return [];
            }
            const rows = await input.state.listActiveSessions({ tenantId, userId, nowMs });
            const active: UserSessionIndexEntry[] = [];
            for (const row of rows) {
              try {
                await requireActiveSessionAccount(input.accountAuthentication, gate, row);
              } catch (error) {
                if (
                  error instanceof Error &&
                  error.message === 'account_authentication_not_allowed'
                ) {
                  continue;
                }
                throw error;
              }
              active.push({
                sessionId: row.sessionId,
                tenantId,
                userId,
                accountId,
                createdAtMs: row.createdAt,
                expiresAtMs: row.expiresAt,
                revocationBoundAtMs: row.revocationBoundAtMs,
                ipAddress: typeof row.data?.ipAddress === 'string' ? row.data.ipAddress : null,
                userAgent: typeof row.data?.userAgent === 'string' ? row.data.userAgent : null,
              });
            }
            return active.sort((left, right) => right.createdAtMs - left.createdAtMs);
          },
          async deleteCredentialStateRpc(
            requestTenantId,
            requestUserId,
            accountId,
            method,
            credentialId
          ) {
            assertAccountIdentity(tenantId, userId, requestTenantId, requestUserId, accountId);
            if (!input.accountAuthentication.deleteCredentialStateRpc) {
              return false;
            }
            return input.accountAuthentication.deleteCredentialStateRpc(
              tenantId,
              userId,
              accountId,
              method,
              credentialId
            );
          },
          // Offered only when the state store reserves bounds itself; without it the sign-in
          // carries the proof instant clamped against the epoch it reads (producer-bound.ts).
          ...(reserveGrantBound
            ? {
                async reserveGrantBoundRpc(
                  requestTenantId: string,
                  requestUserId: string,
                  accountId: string,
                  provenAtMs: number
                ) {
                  assertAccountIdentity(
                    tenantId,
                    userId,
                    requestTenantId,
                    requestUserId,
                    accountId
                  );
                  return reserveGrantBound(tenantId, userId, accountId, provenAtMs);
                },
              }
            : {}),
          // Offered only when the state store can move the epoch on request. Every session, code,
          // refresh family and token of the account that carries a bound is refused from then on.
          ...(input.accountAuthentication.revokeAllRpc
            ? {
                async revokeAllEndingSessionsRpc(
                  requestTenantId: string,
                  requestUserId: string,
                  accountId: string,
                  revokedAfterMs: number,
                  nowMs: number
                ) {
                  assertAccountIdentity(
                    tenantId,
                    userId,
                    requestTenantId,
                    requestUserId,
                    accountId
                  );
                  if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
                    throw new Error('session_list_timestamp_invalid');
                  }
                  const revoked = await revokeAllSignIns(
                    input,
                    { tenantId, userId, accountId },
                    revokedAfterMs
                  );
                  // The caller tells the apps of each session listed here that it ended. Nothing
                  // on AWS delivers that to an app (the Admin API has no signing key for a logout
                  // token and no task runs the delivery), so none is listed: a listed session
                  // would be recorded as announced and never be.
                  return { revokedAfterMs: revoked.revokedAfterMs, endedSessions: [] };
                },
              }
            : {}),
        };
      },
    },
    sessions: {
      newSessionId({ tenantId }) {
        assertTenantId(tenantId);
        const entropy = btoa(String.fromCharCode(...randomBytes(16)))
          .replace(/\+/gu, '-')
          .replace(/\//gu, '_')
          .replace(/=+$/u, '');
        return `g1:${sessionRegion}:0:session_${entropy}`;
      },
      forSession(identity) {
        assertTenantId(identity.tenantId);
        assertIdentity(identity.sessionId, 'session_id');
        const { tenantId, sessionId } = identity;
        return {
          async createSessionRpc(requestedSessionId, userId, ttl, data, requestedTenantId, bound) {
            const boundInput = validateSessionBoundInput(bound);
            if (requestedTenantId !== tenantId || requestedSessionId !== sessionId) {
              throw new Error('auth_runtime_session_identity_mismatch');
            }
            assertIdentity(userId, 'user_id');
            const before = await input.accountAuthentication.getAccountStateRpc(
              tenantId,
              userId,
              `account:${userId}`
            );
            if (before.lifecycle !== 'active') {
              throw new Error('account_authentication_not_allowed');
            }
            if (gate) {
              const verdict = await admitByAccountLifecycle({
                gate,
                tenantId,
                userId,
                authDenies: async () =>
                  (
                    await input.accountAuthentication.getAccountStateRpc(
                      tenantId,
                      userId,
                      `account:${userId}`
                    )
                  ).lifecycle !== 'active',
              });
              if (verdict !== 'allow') throw new Error('account_authentication_not_allowed');
            }
            const row = await input.state.createSession({
              tenantId,
              sessionId,
              userId,
              ttlMs: ttl * 1000,
              ...(data ? { data } : {}),
              ...(boundInput?.kind === 'derived' ? { exactBoundAtMs: boundInput.boundAtMs } : {}),
            });
            try {
              await requireActiveSessionAccount(input.accountAuthentication, gate, row);
            } catch (error) {
              await input.state.deleteSession({ tenantId, sessionId });
              throw error;
            }
            // A caller that states its bound input gets the contract proof, as from the
            // Cloudflare SessionStore; a caller that predates it gets the record as before.
            return boundInput
              ? { ...sessionRecord(row), boundContract: SESSION_BOUND_CONTRACT }
              : sessionRecord(row);
          },
          async getSessionRpc(requestedSessionId) {
            if (requestedSessionId !== sessionId) {
              throw new Error('auth_runtime_session_identity_mismatch');
            }
            const row = await input.state.getSession({ tenantId, sessionId });
            if (!row) return null;
            try {
              await requireActiveSessionAccount(input.accountAuthentication, gate, row);
            } catch (error) {
              if (
                error instanceof Error &&
                error.message === 'account_authentication_not_allowed'
              ) {
                return null;
              }
              throw error;
            }
            return sessionRecord(row);
          },
          async invalidateSessionRpc(requestedSessionId) {
            if (requestedSessionId !== sessionId) {
              throw new Error('auth_runtime_session_identity_mismatch');
            }
            return input.state.deleteSession({ tenantId, sessionId });
          },
          async updateSessionDataRpc(
            requestedSessionId: string,
            dataUpdates: Partial<SessionData>,
            options?: SessionDataUpdateOptions
          ) {
            if (requestedSessionId !== sessionId) {
              throw new Error('auth_runtime_session_identity_mismatch');
            }
            if (!input.state.updateSessionData) {
              return null;
            }
            const existing = await input.state.getSession({ tenantId, sessionId });
            if (!existing) return null;
            try {
              await requireActiveSessionAccount(input.accountAuthentication, gate, existing);
            } catch (error) {
              if (
                error instanceof Error &&
                error.message === 'account_authentication_not_allowed'
              ) {
                return null;
              }
              throw error;
            }
            const updated = await input.state.updateSessionData({
              tenantId,
              sessionId,
              dataUpdates,
              ...(options?.onlyIfGuestSession !== undefined
                ? { onlyIfGuestSession: options.onlyIfGuestSession }
                : {}),
              ...(options?.ifDataMatches !== undefined
                ? { ifDataMatches: options.ifDataMatches }
                : {}),
            });
            if (!updated) return null;
            try {
              await requireActiveSessionAccount(input.accountAuthentication, gate, updated);
            } catch (error) {
              if (
                error instanceof Error &&
                error.message === 'account_authentication_not_allowed'
              ) {
                return null;
              }
              throw error;
            }
            return sessionRecord(updated);
          },
        };
      },
    },
  } satisfies AuthRuntimePorts;
}
