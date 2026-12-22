import type { ChallengeStore } from '../durable-objects/ChallengeStore';
import type {
  AuthorizationCodeStore,
  StoreCodeRequest,
} from '../durable-objects/AuthorizationCodeStore';
import type { SessionRevocationStore } from '../durable-objects/SessionRevocationStore';
import type { SessionStore } from '../durable-objects/SessionStore';
import type { SessionClientRecord } from '../durable-objects/SessionClientStore';
import type {
  CreateFamilyRequestV2,
  CreateFamilyResult,
  RefreshTokenLifetimePolicy,
  RotateTokenRequestV2,
  RotateTokenResponseV2,
  TokenFamilyV2,
} from '../durable-objects/RefreshTokenRotator';
import type {
  ClampLegacyFamilyBoundRequest,
  ClampLegacyFamilyBoundResponse,
  RevokeFamilyIfCurrentResponse,
  SettleFamilyObligationResponse,
} from '../durable-objects/refresh-family-bound';

/** The ChallengeStore operations used by an AWS sign-in profile. */
export type AuthChallengeStoreRpc = Pick<
  ChallengeStore,
  | 'storeChallengeRpc'
  | 'consumeChallengeRpc'
  | 'claimChallengeRpc'
  | 'isClaimHeldRpc'
  | 'deleteChallengeRpc'
  | 'getChallengeRpc'
>;

/** The per-account authentication state needed to verify a passkey assertion. */
export type AuthSessionRevocationRpc = Pick<
  SessionRevocationStore,
  | 'getAccountStateRpc'
  | 'initializeAccountStateRpc'
  | 'advancePasskeyCounterRpc'
  | 'adoptCoreLifecycleRpc'
> &
  Partial<
    Pick<
      SessionRevocationStore,
      'listActiveSessionsRpc' | 'deleteCredentialStateRpc' | 'reserveGrantBoundRpc'
    >
  >;

/** The session operations needed to complete and use a managed browser sign-in. */
export type AuthSessionStoreRpc = Pick<
  SessionStore,
  'createSessionRpc' | 'getSessionRpc' | 'invalidateSessionRpc'
> &
  Partial<Pick<SessionStore, 'updateSessionDataRpc'>>;

/**
 * The authorization code authority: storing, redeeming once, registering the issued tokens,
 * replay and the revocations it owes. Named as the Cloudflare code store's RPC methods, with the
 * same requests, answers and errors, so the endpoints call either the same way.
 */
export type AuthorizationCodeAuthorityRpc = Pick<
  AuthorizationCodeStore,
  | 'storeCodeRpc'
  | 'consumeCodeRpc'
  | 'registerIssuedTokensV2Rpc'
  | 'abandonIssuedTokensRpc'
  | 'attachReplayedIssueRpc'
  | 'settleRpc'
  | 'authorityInfoRpc'
>;

/** The longest a revocation entry is kept (days): a token living longer cannot be revoked here. */
export const TOKEN_REVOCATION_MAX_TTL_SECONDS = 400 * 24 * 60 * 60;

/**
 * Revoked token JWT IDs of a tenant, each kept until the token it names has expired.
 *
 * `revoke` never shortens an entry: the held expiry is the later of the existing one and
 * `now + ttlSeconds`, and the answer is the expiry now held (epoch milliseconds), so a caller can
 * tell its revocation outlives the token. A TTL outside 1 s .. `TOKEN_REVOCATION_MAX_TTL_SECONDS`
 * is refused (`token_revocation_lifetime_out_of_range`), never clamped. `isRevoked` throws when
 * the store cannot answer: a token whose revocation cannot be read is not accepted.
 */
export interface TokenRevocationPort {
  revoke(input: {
    tenantId: string;
    jti: string;
    ttlSeconds: number;
    reason: string;
  }): Promise<{ expiresAtMs: number }>;
  isRevoked(input: { tenantId: string; jti: string }): Promise<boolean>;
}

/**
 * The relying parties a browser session has issued tokens to (for logout notices), and the alias
 * from the RP-facing `sid` an ID token carries to the session it names. Records live until the
 * longest possible session has ended (plus a day), like the Cloudflare store's.
 */
export interface SessionClientsPort {
  /**
   * Records `clientId` for the session (or refreshes its record) and, with `oidcSid`, the alias
   * from that sid to the session, in one write: both or neither. An alias that already names
   * another live session is refused (`session_client_store_oidc_sid_alias_mismatch`).
   */
  register(input: {
    tenantId: string;
    sessionId: string;
    clientId: string;
    oidcSid?: string;
    oidcSub?: string;
  }): Promise<SessionClientRecord>;
  /** The session's live client records, oldest first. */
  list(input: { tenantId: string; sessionId: string }): Promise<SessionClientRecord[]>;
  /** The session a live alias names, or null. */
  resolveOidcSid(input: { tenantId: string; oidcSid: string }): Promise<string | null>;
  /**
   * Removes the ended sessions' records and the aliases naming them, once their relying parties
   * have been told. Never throws: what is left expires.
   */
  purgeEndedSessions(input: { tenantId: string; sessionIds: readonly string[] }): Promise<void>;
}

/**
 * The error code a refresh family store throws (as `RuntimePortUnavailableError`, whose `code` it
 * is) when it cannot answer now: the request is answered 503, never treated as a refusal.
 */
export const REFRESH_FAMILY_STORE_UNAVAILABLE = 'refresh_family_store_unavailable';

/** The browser session a refresh family was granted in, kept unchanged across rotations. */
export interface RefreshFamilySessionInput {
  /** The session the grant came from. */
  sessionId?: string;
  /** The RP-facing `sid` the grant's ID token carried, so a refreshed ID token carries it too. */
  sid?: string;
}

export type RefreshFamilyCreateRequest = CreateFamilyRequestV2 &
  RefreshFamilySessionInput & {
    /**
     * The lifetime model the family will be rotated under. A store that refuses a model at
     * rotation refuses it here too (`refresh_family_lifetime_out_of_range`), so it never creates a
     * family none of whose tokens could be rotated.
     */
    lifetime?: RefreshTokenLifetimePolicy;
  };

/** A stored family as the rotator's `TokenFamilyV2`, with the session it was granted in. */
export type RefreshFamilyRecord = TokenFamilyV2 & { session_id?: string; sid?: string };

export type RefreshFamilyRotateRequest = RotateTokenRequestV2 & {
  /**
   * The presented token's family (its `fid` claim: the family's first JWT ID). When it names
   * another family than the user's current one for the client, that family was replaced by a newer
   * grant: refused without revoking the current family. Absent: the rotator's rule (an older
   * version or another JWT ID revokes the family).
   */
  familyJti?: string;
};

/**
 * One client's refresh token families of a tenant, with the operations, requests, answers and
 * errors of the Cloudflare rotator's RPC methods of the same names. A user holds at most one
 * family per client: creating one replaces the earlier one, whose tokens are then refused.
 *
 * Refusals throw an `Error` whose message starts as the rotator's does (`invalid_grant:`,
 * `invalid_scope:`, `invalid_request:`). A store that cannot answer throws
 * `RuntimePortUnavailableError` with code `REFRESH_FAMILY_STORE_UNAVAILABLE`; nothing it reads
 * defaults to an answer. When a write of the operation may have been applied and the store could
 * not establish whether it was, it throws `RefreshFamilyOutcomeUnknownError` instead (a subclass,
 * code `refresh_family_outcome_unavailable`).
 */
export interface RefreshFamilyRpc {
  createFamilyRpc(request: RefreshFamilyCreateRequest): Promise<CreateFamilyResult>;
  validateRpc(
    userId: string,
    version: number,
    clientId: string,
    jti?: string
  ): Promise<{ valid: boolean; family?: RefreshFamilyRecord }>;
  getFamilyRpc(userId: string): Promise<RefreshFamilyRecord | null>;
  rotateRpc(request: RefreshFamilyRotateRequest): Promise<RotateTokenResponseV2>;
  revokeFamilyIfCurrentRpc(
    userId: string,
    lastJti: string,
    version: number,
    reason?: string
  ): Promise<RevokeFamilyIfCurrentResponse>;
  revokeFamilyIfFirstJtiRpc(userId: string, firstJti: string, reason?: string): Promise<boolean>;
  clampLegacyFamilyBoundRpc(
    request: ClampLegacyFamilyBoundRequest
  ): Promise<ClampLegacyFamilyBoundResponse>;
  settleFamilyObligationRpc(input: {
    firstJti: string;
    ownerHint?: string;
  }): Promise<SettleFamilyObligationResponse>;
  /**
   * Revokes the family a presented refresh token belongs to (RFC 7009): with `familyJti` (the
   * token's `fid`), that family whether or not the token is its latest; without it, the family
   * whose latest token is `jti`. False when no live family matches.
   */
  revokeByJtiRpc(jti: string, reason?: string, familyJti?: string): Promise<boolean>;
}

export interface RefreshTokenFamiliesPort {
  /**
   * The families of one client of a tenant. `jti` is a JWT ID of the family being worked on (the
   * Cloudflare rotator is located by it); the request's tenant and client must be these.
   */
  forFamily(input: { tenantId: string; clientId: string; jti: string }): RefreshFamilyRpc;
  /** Revokes every live family of the user (of one client, when given). Answers how many. */
  revokeUserFamilies(input: {
    tenantId: string;
    userId: string;
    clientId?: string;
    reason: string;
  }): Promise<{ revoked: number }>;
  /** Removes up to `limit` families past their end (bounded maintenance). Answers how many. */
  pruneExpired(input?: { limit?: number }): Promise<number>;
}

export interface AuthRuntimePorts {
  /** Atomic, tenant-scoped request counter used by existing rate-limit middleware. */
  rateLimit?: {
    check(input: {
      tenantId?: string;
      key: string;
      windowSeconds: number;
      maxRequests: number;
    }): Promise<{ allowed: boolean; remaining: number; resetAt: number }>;
  };
  /**
   * Records a namespaced token jti once per tenant until it expires (replay protection for
   * DPoP proofs, client assertions, Native SSO ID tokens and logout tokens). `record` must be a
   * single atomic insert-if-absent-or-expired in the store itself: concurrent Lambda instances
   * share no memory, so a read followed by a write would let two presentations both pass.
   */
  replayGuard?: {
    record(input: {
      tenantId: string;
      key: string;
      ttlSeconds: number;
    }): Promise<'recorded' | 'replayed'>;
    isRecorded(input: { tenantId: string; key: string }): Promise<boolean>;
  };
  /**
   * Required only if this runtime issues authorization codes. `store` alone serves a sign-in that
   * only stores a code (Direct Auth); a runtime that redeems codes at its token endpoint offers
   * the authority operations too, all of them or none.
   */
  authorizationCodes?: {
    store(request: StoreCodeRequest): Promise<{ success: boolean; expiresAt: number }>;
  } & Partial<AuthorizationCodeAuthorityRpc>;
  challenges: {
    /**
     * The returned RPC object is scoped to this identity. In particular, reads and deletes,
     * whose Cloudflare RPC signatures omit tenantId, must enforce this tenant boundary.
     */
    forIdentity(input: {
      tenantId: string;
      kind: 'challenge' | 'user' | 'email' | 'lease' | 'did';
      key: string;
    }): AuthChallengeStoreRpc;
  };
  sessionRevocation: {
    /** Both tenantId and userId identify the state holding passkey replay counters. */
    forAccount(input: { tenantId: string; userId: string }): AuthSessionRevocationRpc;
  };
  sessions: {
    /** Must return an unguessable ID accepted by parseRegionShardedSessionId. */
    newSessionId(input: { tenantId: string }): string | Promise<string>;
    /** The returned RPC object must enforce tenantId for every operation. */
    forSession(input: { tenantId: string; sessionId: string }): AuthSessionStoreRpc;
  };
  /**
   * Required on a runtime that issues or accepts access tokens: without it revocation is neither
   * recorded nor read (both refused by name, never skipped).
   */
  tokenRevocation?: TokenRevocationPort;
  /** Required on a runtime that issues ID tokens with a `sid` or answers logout. */
  sessionClients?: SessionClientsPort;
  /**
   * Required on a runtime that issues refresh tokens: without it none is issued (a token nothing
   * records could neither be rotated nor revoked).
   */
  refreshTokens?: RefreshTokenFamiliesPort;
}
