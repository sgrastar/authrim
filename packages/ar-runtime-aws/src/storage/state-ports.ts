/** Storage-independent contracts used by the AWS SAML runtime. */
import type {
  SAMLRequestContext,
  SAMLRequestData,
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
} from '@authrim/ar-lib-core';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type {
  RefreshTokenFamiliesPort,
  SessionClientsPort,
  TokenRevocationPort,
} from '@authrim/ar-lib-core/types/auth-runtime-ports';

export interface TransientSession {
  tenantId: string;
  sessionId: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  revocationBoundAtMs: number;
  data?: Record<string, unknown>;
}

export interface StoreSessionInput {
  tenantId: string;
  sessionId: string;
  userId: string;
  ttlMs: number;
  data?: Record<string, unknown>;
  /**
   * Exact mode (a Tier-1 derived session, as the Cloudflare revocation store's `{ mode: 'exact' }`):
   * the session's bound is this value unchanged, refused with `session_bound_refused` when the
   * account's revocation epoch has reached it, and the account's `lastLoginAtMs` is raised to at
   * least it, in the same atomic write. Created and expiry instants stay the storage instant.
   * Absent: the bound is `max(now, revokedAfterMs + 1)`, as before.
   */
  exactBoundAtMs?: number;
}

export interface StoreChallengeInput {
  tenantId: string;
  id: string;
  type: string;
  userId: string;
  challenge: string;
  ttlMs: number;
  /** Absolute upper bound in milliseconds, for a parent interaction's deadline. */
  notAfterMs?: number;
  email?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
}

export interface ConsumeChallengeInput {
  tenantId: string;
  id: string;
  type: string;
  /** Omit only when `id` itself is a high-entropy bearer secret. */
  challenge?: string;
  /**
   * Names the operation consuming it, kept on the consumed record in the same write, so the
   * operation can recognise its own consume after a lost answer (`getConsumedChallenge`).
   */
  operationId?: string;
}

export interface TransientChallenge {
  id: string;
  tenantId: string;
  type: string;
  userId: string;
  challenge: string;
  createdAt: number;
  expiresAt: number;
  email?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
  /** The operation that consumed it (only on what `getConsumedChallenge` returns). */
  consumedBy?: string;
}

/** The identity of a stored IdP AuthnRequest: tenant, SP and request id. */
export interface SamlRequestKeyInput {
  tenantId: string;
  spEntityId: string;
  requestId: string;
}

export interface CreateSamlRequestInput {
  tenantId: string;
  spEntityId: string;
  request: SAMLRequestData;
}

export interface UpdateSamlRequestInput extends SamlRequestKeyInput {
  expectedRevision: number;
  context: SAMLRequestContext;
}

export interface CompleteSamlRequestInput extends SamlRequestKeyInput {
  expectedRevision?: number;
  /**
   * Complete only a request stored with this login nonce hash (`context.loginNonceHash`, a login
   * cancel); any other is left waiting.
   */
  loginNonceHash?: string;
}

export interface PutTransientKeyInput {
  tenantId: string;
  key: string;
  value: string;
  ttlMs: number;
}

export interface UpdateSessionDataInput {
  tenantId: string;
  sessionId: string;
  dataUpdates: Record<string, unknown>;
  onlyIfGuestSession?: boolean;
  ifDataMatches?: Record<string, unknown>;
}

export interface TransientStateStore {
  createSession(input: StoreSessionInput): Promise<TransientSession>;
  getSession(input: { tenantId: string; sessionId: string }): Promise<TransientSession | null>;
  deleteSession(input: { tenantId: string; sessionId: string }): Promise<boolean>;
  updateSessionData?(input: UpdateSessionDataInput): Promise<TransientSession | null>;
  listActiveSessions?(input: {
    tenantId: string;
    userId: string;
    nowMs: number;
  }): Promise<TransientSession[]>;
  storeChallenge(input: StoreChallengeInput): Promise<boolean>;
  claimChallenge(input: StoreChallengeInput): Promise<boolean>;
  consumeChallenge(input: ConsumeChallengeInput): Promise<TransientChallenge | null>;
  getChallenge(input: { tenantId: string; id: string }): Promise<TransientChallenge | null>;
  /**
   * A challenge that was consumed with an operation id and has not expired, with `consumedBy`;
   * null for any other (live, expired, absent, or consumed without one).
   */
  getConsumedChallenge(input: { tenantId: string; id: string }): Promise<TransientChallenge | null>;
  isChallengeClaimHeld(input: {
    tenantId: string;
    id: string;
    challenge: string;
    minRemainingMs: number;
  }): Promise<boolean>;
  deleteChallenge(input: { tenantId: string; id: string }): Promise<boolean>;
  /** Store a new request at revision 1; false when its id is known in any state (never overwrites). */
  createSamlRequest(input: CreateSamlRequestInput): Promise<boolean>;
  /** The request while it is waiting (not completed, not expired), without using it up. */
  readSamlRequest(input: SamlRequestKeyInput): Promise<SAMLRequestData | null>;
  /** Replace the context of a waiting request at `expectedRevision`; null otherwise. */
  updateSamlRequest(input: UpdateSamlRequestInput): Promise<SAMLRequestData | null>;
  /** Mark a waiting request completed once and return it; null otherwise. */
  completeSamlRequest(input: CompleteSamlRequestInput): Promise<SAMLRequestData | null>;
  putKey(input: PutTransientKeyInput): Promise<void>;
  getKey(input: { tenantId: string; key: string }): Promise<string | null>;
  deleteKey(input: { tenantId: string; key: string }): Promise<boolean>;
  listKeys?(input: {
    tenantId: string;
    prefix: string;
    after?: string;
    limit?: number;
  }): Promise<string[]>;
}

export interface AccountAuthStateStore {
  getAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string
  ): Promise<AccountAuthenticationSnapshot>;
  initializeAccountStateRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    lifecycle: AccountAuthenticationLifecycle,
    sourceVersionMs: number
  ): Promise<AccountAuthenticationSnapshot>;
  /** Adopt Core's lifecycle (ar-lib-core account-lifecycle/adopt.ts), one conditional write. */
  adoptCoreLifecycleRpc(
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
  }>;
  advancePasskeyCounterRpc(
    tenantId: string,
    userId: string,
    accountId: string,
    credentialId: string,
    sourceCounter: number,
    newCounter: number,
    observedAtMs: number
  ): Promise<{ counter: number; advanced: boolean }>;
  /**
   * Reserve the grant bound of a fresh proof of authentication (`max(provenAtMs, revokedAfterMs
   * + 1)`, raising the watermark to it). A store without it leaves the sign-in to carry the
   * proof instant clamped against the epoch read instead.
   */
  reserveGrantBoundRpc?(
    tenantId: string,
    userId: string,
    accountId: string,
    provenAtMs: number
  ): Promise<{ v: 1; boundAtMs: number }>;
  /**
   * End every sign-in of the account so far: move the revocation epoch past every bound handed
   * out, whatever the lifecycle, and answer it; null, with nothing revoked, when the account has
   * no state yet. A store without it cannot end a user's sessions on request.
   */
  revokeAllRpc?(
    tenantId: string,
    userId: string,
    accountId: string,
    revokedAfterMs: number
  ): Promise<{ revokedAfterMs: number } | null>;
  deleteCredentialStateRpc?(
    tenantId: string,
    userId: string,
    accountId: string,
    method: 'passkey' | 'totp',
    credentialId: string
  ): Promise<boolean>;
}

export interface CheckRateLimitInput {
  tenantId?: string;
  key: string;
  windowSeconds: number;
  maxRequests: number;
}

export interface RateLimitStore {
  check(
    input: CheckRateLimitInput
  ): Promise<{ allowed: boolean; remaining: number; resetAt: number }>;
}

export interface RecordReplayInput {
  tenantId: string;
  /** A namespaced token jti; stored only as a hash. */
  key: string;
  ttlSeconds: number;
}

/** One-time token jti records; `record` is a single conditional write in the store. */
export interface ReplayGuardStore {
  record(input: RecordReplayInput): Promise<'recorded' | 'replayed'>;
  isRecorded(input: { tenantId: string; key: string }): Promise<boolean>;
}

export interface AuthorizationCodeStore {
  store(request: StoreCodeRequest): Promise<{ success: boolean; expiresAt: number }>;
}

export interface PersistentNameIDStore {
  get(input: { tenantId: string; key: string }): Promise<string | null>;
  put(input: { tenantId: string; key: string; value: string }): Promise<void>;
}

export interface AwsStateStores {
  state: TransientStateStore;
  accountAuthentication: AccountAuthStateStore;
  authorizationCodes: AuthorizationCodeStore;
  rateLimit: RateLimitStore;
  replayGuard: ReplayGuardStore;
  persistentNameIDs: PersistentNameIDStore;
  /** Revoked token JWT IDs (PostgreSQL only; a runtime without it refuses token issuance). */
  tokenRevocation?: TokenRevocationPort;
  /** A session's relying parties and its `sid` aliases (PostgreSQL only). */
  sessionClients?: SessionClientsPort;
  /** Refresh token families (PostgreSQL only; a runtime without it issues no refresh token). */
  refreshFamilies?: RefreshTokenFamiliesPort;
}
