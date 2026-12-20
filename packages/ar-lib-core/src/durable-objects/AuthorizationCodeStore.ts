/**
 * AuthorizationCodeStore Durable Object
 *
 * Manages one-time authorization codes with strong consistency guarantees.
 * Provides replay attack prevention and PKCE support.
 *
 * Security Features:
 * - One-time use guarantee (CRITICAL for OAuth 2.0 security)
 * - Short TTL (60 seconds per OAuth 2.0 Security BCP)
 * - Atomic consume operation (Durable Object guarantees)
 * - PKCE validation (code_challenge/code_verifier)
 * - Replay attack detection and token revocation
 *
 * OAuth 2.0 Security Best Current Practice (BCP) Compliance:
 * - RFC 6749: Authorization Code Grant
 * - RFC 7636: Proof Key for Code Exchange (PKCE)
 * - OAuth 2.0 Security BCP: Draft 16
 *
 * Configuration Priority:
 * - KV (AUTHRIM_CONFIG namespace) > Environment variable > Default value
 *
 * Grant authority (A0): this object is the single source of a code's grant bound, its revocation
 * obligations and their settlement. Settlement needs a versioned acknowledgement from
 * TokenRevocationStore plus a confirming write; until monotonic semantics are proven, an
 * obligation is retried from a durable alarm. Deployment precondition: the `ar-lib-core` Worker
 * deploys with immediate Durable Object code update (Setup sets it; a hand-run `wrangler deploy`
 * outside Setup is not guarded).
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types/env';
import type { ActorContext } from '../actor';
import { CloudflareActorContext } from '../actor';
import { createLogger, type Logger } from '../utils/logger';
import { isValidTenantIdentifier } from '../utils/tenant-request-policy';
import {
  IDENTITY_CREDENTIAL_SCOPE,
  MDL_CREDENTIAL_SCOPE,
  effectiveCodePurpose,
  walletGrantMatches,
  type ExpectedWalletGrant,
  type WalletGrantPurpose,
} from '../vc/wallet-grants';
import { revokeTokenAcknowledged } from '../utils/kv';
import { tier2BoundMs } from '../services/account-lifecycle/tier2-bound';
import { settleFamilyObligation } from '../services/refresh-token-family-store';
import {
  AUTHORIZATION_CODE_AUTHORITY_VERSION,
  SETTLEMENT_RETRY_BASE_MS,
  abandonTransition,
  applyAccessSettlements,
  applyFamilySettlements,
  attachTransition,
  codeAuthorityState,
  earliestPendingAttemptMs,
  familyObligationRevision,
  hasLivePendingObligations,
  isNonAccountCode,
  isPositiveSafeInteger,
  pendingAccessObligations,
  pendingFamilyObligations,
  registrationTransition,
  replayTransition,
  retainsCodeRow,
  storedCodeBound,
  type AccessObligation,
  type AccessSettlementResult,
  type CodeBoundSource,
  type FamilyObligation,
  type FamilySettlementCallResult,
  type FamilySettlementResult,
  type IssuedRefreshFamily,
  type Obligation,
  type RegistrationMode,
  type RegistrationResult,
  type StoreCodeBoundInput,
  type StoredCodeBound,
} from './authorization-code-authority';

export {
  AUTHORIZATION_CODE_AUTHORITY_VERSION,
  parseStoredCodeBound,
  type AccessObligation,
  type CodeBoundSource,
  type FamilyObligation,
  type Obligation,
  type StoreCodeBoundInput,
  type StoredCodeBound,
} from './authorization-code-authority';

/** Budget for settling a replay synchronously at a legacy entrypoint before answering. */
const SYNC_SETTLEMENT_BUDGET_MS = 2_000;
/** Budget for settling one code's due obligations in `alarm()`. */
const ALARM_SETTLEMENT_BUDGET_MS = 10_000;

export type AuthorizationCodeSubjectType = 'end_user' | 'admin_user';
export type AuthorizationServerKind = 'default' | 'admin_agent';

/**
 * Authorization code metadata
 */
export interface AuthorizationCode {
  code: string;
  tenantId: string;
  clientId: string;
  redirectUri: string;
  userId: string;
  scope: string;
  codeChallenge?: string;
  codeChallengeMethod?: 'S256' | 'plain';
  nonce?: string;
  state?: string;
  claims?: string; // OIDC claims parameter (JSON string)
  claimsRequestProtected?: boolean; // Whether the claims parameter came from PAR/signed JAR
  authTime?: number; // OIDC auth_time (authentication timestamp)
  acr?: string; // OIDC acr (Authentication Context Class Reference)
  amr?: string[]; // OIDC amr (Authentication Methods References)
  aal?: string; // The AAL the authentication reached (assurance enabled only)
  pushedSignedRequest?: boolean; // Pushed (PAR) with a request object the client signed (FAL3)
  assuranceAcr?: string; // The acr of the AAL reached, for access tokens (assurance enabled only)
  assuranceAmr?: string[]; // The methods proven (none unverified), for access tokens
  cHash?: string; // OIDC c_hash for hybrid flows (RFC 3.3.2.11)
  dpopJkt?: string; // DPoP JWK thumbprint (RFC 9449) - binds code to DPoP key
  sid?: string; // OIDC Session Management: Session ID for RP-Initiated Logout
  sessionId?: string; // Internal OP session storage key; never expose as the OIDC sid
  authorizationDetails?: string; // RFC 9396 authorization_details (JSON string)
  authorizationServer: AuthorizationServerKind;
  subjectType: AuthorizationCodeSubjectType;
  resource?: string;
  agentGrantId?: string;
  agentGrantGeneration?: number;
  agentConsentVersion?: number;
  consentGeneration?: number; // The user's consent withdrawal generation for the client
  releaseApproval?: string[]; // Claim names the information release was approved for
  /** What the code is for (wallet grants only); absent on legacy and ordinary codes. */
  purpose?: WalletGrantPurpose;
  /** The wallet's attested instance key thumbprint, from the consumed PAR record. */
  walletInstanceKeyThumbprint?: string;
  /** End-user identity purpose only: hex HMAC of the claims the code was granted for. */
  claimsDigest?: string;
  claimsDigestKeyGeneration?: number;
  policyRevision?: number;
  consentId?: string;
  used: boolean;
  expiresAt: number;
  createdAt: number;
  // Token JTIs for replay attack revocation (RFC 6749 Section 4.1.2)
  issuedAccessTokenJti?: string;
  issuedRefreshTokenJti?: string;
  replayDetectedBeforeTokenRegistration?: boolean;
  // Grant authority (A0), additive: never overrides `used` or the replay flag.
  /** Who consumed the code (new callers). */
  redemptionId?: string;
  /** Registration evidence: provisional JTIs became final. */
  finalizedAtMs?: number;
  /** Grant bound (ms); present only with a bounded `boundSource`. */
  revocationBoundAtMs?: number;
  /** Absent on pre-A0 codes and on non-account codes. */
  boundSource?: CodeBoundSource;
  /** Expiry of the registered access token (V2), or the legacy ceiling (old registration). */
  accessTokenExpiresAtMs?: number;
  /** The refresh family a V2 registration named, for the owner of a later family obligation. */
  issuedRefreshFamily?: IssuedRefreshFamily;
  /** Per-user count released (expiry or deletion), so it is released once. */
  countReleased?: boolean;
  obligations?: Obligation[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** The wallet grant fields of a stored code, only the ones present (records stay unchanged). */
function walletGrantResponseFields(stored: AuthorizationCode): Partial<ConsumeCodeResponse> {
  return {
    ...(stored.purpose !== undefined ? { purpose: stored.purpose } : {}),
    ...(stored.walletInstanceKeyThumbprint !== undefined
      ? { walletInstanceKeyThumbprint: stored.walletInstanceKeyThumbprint }
      : {}),
    ...(stored.claimsDigest !== undefined ? { claimsDigest: stored.claimsDigest } : {}),
    ...(stored.claimsDigestKeyGeneration !== undefined
      ? { claimsDigestKeyGeneration: stored.claimsDigestKeyGeneration }
      : {}),
    ...(stored.policyRevision !== undefined ? { policyRevision: stored.policyRevision } : {}),
    ...(stored.consentId !== undefined ? { consentId: stored.consentId } : {}),
  };
}

/**
 * The invariants of the wallet grant fields, checked when a code is stored: a purpose only with
 * the subject type, authorization server and (for the identity purpose) the binding and
 * eligibility fields it needs, and none of those fields without their purpose.
 */
function assertValidWalletGrantFields(request: StoreCodeRequest): void {
  const subjectType = request.subjectType ?? 'end_user';
  const authorizationServer = request.authorizationServer ?? 'default';
  const digestFieldPresent =
    request.claimsDigest !== undefined ||
    request.claimsDigestKeyGeneration !== undefined ||
    request.policyRevision !== undefined ||
    request.consentId !== undefined;

  if (request.purpose === undefined) {
    if (request.walletInstanceKeyThumbprint !== undefined || digestFieldPresent) {
      throw new Error('invalid_request: Wallet grant fields require a purpose');
    }
    return;
  }

  if (request.purpose === 'admin_credential') {
    if (subjectType !== 'admin_user' || authorizationServer !== 'default' || digestFieldPresent) {
      throw new Error('invalid_request: Invalid wallet grant purpose');
    }
    return;
  }

  if (request.purpose === 'end_user_identity_credential') {
    if (
      subjectType !== 'end_user' ||
      authorizationServer !== 'default' ||
      (request.scope !== IDENTITY_CREDENTIAL_SCOPE && request.scope !== MDL_CREDENTIAL_SCOPE) ||
      !isNonEmptyString(request.walletInstanceKeyThumbprint) ||
      !isNonEmptyString(request.claimsDigest) ||
      !Number.isSafeInteger(request.claimsDigestKeyGeneration) ||
      !Number.isSafeInteger(request.policyRevision) ||
      !isNonEmptyString(request.consentId)
    ) {
      throw new Error('invalid_request: Invalid wallet grant purpose');
    }
    return;
  }

  throw new Error('invalid_request: Invalid wallet grant purpose');
}

/** A request's value (code lifetime, per-user limit) when a positive integer, else the store's. */
function positiveIntegerOr(requested: number | undefined, fallback: number): number {
  return typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0
    ? requested
    : fallback;
}

/**
 * Store code request
 */
export interface StoreCodeRequest {
  code: string;
  tenantId: string;
  /**
   * Lifetime of this code in seconds, as configured for the tenant or client
   * (`oauth.auth_code_ttl`). The store's own configured lifetime applies when absent.
   */
  ttlSeconds?: number;
  /**
   * Most active codes one user may hold, as configured for the tenant
   * (`oauth.max_codes_per_user`). The store's own limit applies when absent.
   */
  maxCodesPerUser?: number;
  clientId: string;
  redirectUri: string;
  userId: string;
  scope: string;
  codeChallenge?: string;
  codeChallengeMethod?: 'S256' | 'plain';
  nonce?: string;
  state?: string;
  claims?: string;
  claimsRequestProtected?: boolean;
  authTime?: number;
  acr?: string;
  amr?: string[];
  aal?: string;
  pushedSignedRequest?: boolean;
  assuranceAcr?: string;
  assuranceAmr?: string[];
  cHash?: string; // OIDC c_hash for hybrid flows
  dpopJkt?: string; // DPoP JWK thumbprint (RFC 9449)
  sid?: string; // OIDC Session Management: Session ID for RP-Initiated Logout
  sessionId?: string; // Internal OP session storage key
  authorizationDetails?: string; // RFC 9396 authorization_details (JSON string)
  authorizationServer?: AuthorizationServerKind;
  subjectType?: AuthorizationCodeSubjectType;
  resource?: string;
  agentGrantId?: string;
  agentGrantGeneration?: number;
  agentConsentVersion?: number;
  /** The user's consent withdrawal generation for the client when the code was granted. */
  consentGeneration?: number;
  /** The claim names the authorization's information release was approved for. */
  releaseApproval?: string[];
  /** What the code is for (wallet grants only); absent on legacy and ordinary codes. */
  purpose?: WalletGrantPurpose;
  /** The wallet's attested instance key thumbprint, from the consumed PAR record. */
  walletInstanceKeyThumbprint?: string;
  /** End-user identity purpose only: hex HMAC of the claims the code was granted for. */
  claimsDigest?: string;
  claimsDigestKeyGeneration?: number;
  policyRevision?: number;
  consentId?: string;
  /**
   * The grant bound the producer supplies (A0). Absent from old producer Workers: the store then
   * assigns the Tier-2 bound itself (`store_assigned`, or `store_unbounded` on a read failure).
   */
  bound?: StoreCodeBoundInput;
}

/** `storeCodeRpc` result. `bound` is absent only from code that predates A0 (an old code DO). */
export interface StoreCodeResult {
  success: boolean;
  expiresAt: number;
  bound?: StoredCodeBound;
}

/** Registration through the versioned RPCs (`registerIssuedTokensV2Rpc`, `attachReplayedIssueRpc`). */
export interface RegisterIssuedTokensV2Request {
  tenantId: string;
  code: string;
  redemptionId: string;
  accessTokenJti: string;
  accessTokenExpiresAtMs: number;
  refresh?: { jti: string; owner: string; clientId: string };
}

export interface RegisterIssuedTokensV2Response {
  v: 1;
  result: 'registered' | 'replayed' | 'invalid';
}

export interface AttachReplayedIssueResponse {
  v: 1;
  result: 'attached' | 'already' | 'invalid';
}

/**
 * `abandonIssuedTokensRpc` answer. `held`: every presented token has an obligation, `pending` of
 * them still to be settled by the alarm and `settled` already done; `invalid`: nothing changed.
 */
export interface AbandonIssuedTokensResponse {
  v: 1;
  result: 'held' | 'invalid';
  pending: number;
  settled: number;
}

function assertValidTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || !isValidTenantIdentifier(tenantId)) {
    throw new Error('invalid_request: Invalid tenant ID');
  }
}

/**
 * Consume code request
 */
export interface ConsumeCodeRequest {
  code: string;
  tenantId: string;
  clientId: string;
  codeVerifier?: string;
  // Optional: Register issued token JTIs in the same atomic operation (DO hop optimization)
  accessTokenJti?: string;
  refreshTokenJti?: string;
  expectedAuthorizationServer?: AuthorizationServerKind;
  expectedSubjectType?: AuthorizationCodeSubjectType;
  expectedResource?: string;
  expectedRedirectUri?: string;
  enforceDpopBinding?: boolean;
  expectedDpopJkt?: string;
  /**
   * Wallet grants only: the (scope, subject type, purpose) combinations the caller accepts. The
   * code must be one of them (checked before the code is marked used).
   */
  expectedGrants?: ExpectedWalletGrant[];
  /** The instance key thumbprint of the wallet attestation presented at the token endpoint. */
  presentedWalletInstanceKeyThumbprint?: string;
  /**
   * The caller's redemption id (new `/token` and admin-agent Workers). Without it the caller is
   * an old Worker: a replay is settled synchronously before the legacy result is returned.
   */
  redemptionId?: string;
}

/**
 * Consume code response
 */
export interface ConsumeCodeResponse {
  userId: string;
  scope: string;
  redirectUri: string;
  nonce?: string;
  state?: string;
  claims?: string;
  claimsRequestProtected?: boolean;
  authTime?: number;
  acr?: string;
  amr?: string[];
  aal?: string;
  pushedSignedRequest?: boolean;
  assuranceAcr?: string;
  assuranceAmr?: string[];
  cHash?: string; // OIDC c_hash for hybrid flows
  dpopJkt?: string; // DPoP JWK thumbprint (RFC 9449)
  sid?: string; // OIDC Session Management: Session ID for RP-Initiated Logout
  sessionId?: string; // Internal OP session storage key
  authorizationDetails?: string; // RFC 9396: Rich Authorization Requests (JSON string)
  authorizationServer: AuthorizationServerKind;
  subjectType: AuthorizationCodeSubjectType;
  resource?: string;
  agentGrantId?: string;
  agentGrantGeneration?: number;
  agentConsentVersion?: number;
  consentGeneration?: number;
  releaseApproval?: string[];
  purpose?: WalletGrantPurpose;
  walletInstanceKeyThumbprint?: string;
  claimsDigest?: string;
  claimsDigestKeyGeneration?: number;
  policyRevision?: number;
  consentId?: string;
  createdAt?: number; // When the code was issued (ms): a consent withdrawn since refuses it
  // Present when replay attack is detected - contains JTIs to revoke
  replayAttack?: {
    accessTokenJti?: string;
    refreshTokenJti?: string;
  };
  /** What this attempt did, from the state it observed first. */
  outcome?: 'consumed' | 'replay';
  /** The stored bound (consumed only); absent for a pre-A0 code. */
  bound?: StoredCodeBound;
}

/** Validates a versioned registration request (a malformed one is a caller bug: thrown). */
function parseV2Request(request: RegisterIssuedTokensV2Request): {
  mode: RegistrationMode;
  presented: { accessTokenJti: string; refreshTokenJti?: string };
} {
  assertValidTenantId(request?.tenantId);
  if (
    !isNonEmptyString(request.code) ||
    !isNonEmptyString(request.redemptionId) ||
    request.redemptionId.length > 128 ||
    !isNonEmptyString(request.accessTokenJti) ||
    !isPositiveSafeInteger(request.accessTokenExpiresAtMs)
  ) {
    throw new Error('invalid_request: Invalid token registration');
  }
  const refresh = request.refresh;
  if (
    refresh !== undefined &&
    (refresh === null ||
      !isNonEmptyString(refresh.jti) ||
      !isNonEmptyString(refresh.owner) ||
      !isNonEmptyString(refresh.clientId))
  ) {
    throw new Error('invalid_request: Invalid token registration');
  }
  return {
    mode: {
      kind: 'v2',
      redemptionId: request.redemptionId,
      accessTokenExpiresAtMs: request.accessTokenExpiresAtMs,
      ...(refresh
        ? { refresh: { jti: refresh.jti, owner: refresh.owner, clientId: refresh.clientId } }
        : {}),
    },
    presented: {
      accessTokenJti: request.accessTokenJti,
      ...(refresh ? { refreshTokenJti: refresh.jti } : {}),
    },
  };
}

/**
 * Storage key prefix for individual authorization codes
 * Each code is stored as: `code:${code}` -> AuthorizationCode
 * This enables O(1) read/write operations instead of O(n) full state serialization
 */
const CODE_KEY_PREFIX = 'code:';

/**
 * AuthorizationCodeStore Durable Object
 *
 * Provides distributed authorization code storage with one-time use guarantee.
 *
 * RPC Support:
 * - Extends DurableObject base class for RPC method exposure
 * - RPC methods have 'Rpc' suffix (e.g., storeCodeRpc, consumeCodeRpc)
 * - fetch() handler is maintained for backward compatibility and debugging
 *
 * SECURITY NOTE:
 * This DO handles security-critical operations including:
 * - Replay attack detection
 * - One-time code consumption (consume-once guarantee)
 * - PKCE validation
 * - Nonce binding
 * Worker callers should implement fetch fallback for RPC failures.
 */
export class AuthorizationCodeStore extends DurableObject<Env> {
  private codes: Map<string, AuthorizationCode> = new Map();
  private cleanupInterval: number | null = null;
  private initialized: boolean = false;
  private actorCtx: ActorContext;
  private readonly log: Logger = createLogger().module('AuthorizationCodeStore');

  // User code counter for O(1) DDoS protection check (instead of O(n) scan)
  // Maps userId to count of active (non-expired) codes
  private userCodeCounts: Map<string, number> = new Map();

  // A Durable Object can interleave requests across non-storage awaits (for
  // example WebCrypto). Acquire this synchronously before any per-code await so
  // only one request can cross the one-time redemption boundary.
  private consumingCodes: Set<string> = new Set();

  // Fallbacks from env (else defaults), for requests that do not carry their own values
  private CODE_TTL: number; // Default: 60 seconds per OAuth 2.0 Security BCP
  private CLEANUP_INTERVAL_MS: number; // Default: 30 seconds
  private MAX_CODES_PER_USER: number; // DDoS protection

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.actorCtx = new CloudflareActorContext(ctx);

    // Lifetime and per-user limit when a request does not carry them (callers pass the values
    // the Settings API resolves for the tenant and client). Default: 60 seconds per OAuth 2.0 Security BCP, but can be increased for load testing
    const codeTtlEnv = env.AUTH_CODE_EXPIRY;
    this.CODE_TTL = codeTtlEnv && !isNaN(Number(codeTtlEnv)) ? Number(codeTtlEnv) : 60;

    // Configure CLEANUP_INTERVAL_MS from environment variable (in seconds, converted to ms)
    // Default: 30 seconds, but can be increased for load testing with many seeds
    const cleanupIntervalEnv = env.AUTH_CODE_CLEANUP_INTERVAL;
    this.CLEANUP_INTERVAL_MS =
      cleanupIntervalEnv && !isNaN(Number(cleanupIntervalEnv))
        ? Number(cleanupIntervalEnv) * 1000
        : 30 * 1000;

    // Configure MAX_CODES_PER_USER from environment variable
    // Default: 100, but can be increased for load testing
    const maxCodesEnv = env.MAX_CODES_PER_USER;
    this.MAX_CODES_PER_USER =
      maxCodesEnv && !isNaN(Number(maxCodesEnv)) ? Number(maxCodesEnv) : 100;

    // Block all requests until initialization completes
    // This ensures the DO is in a consistent state before processing any requests
    // Critical for one-time code consumption guarantee
    void this.actorCtx.blockConcurrencyWhile(async () => {
      await this.initializeStateBlocking();
    });
  }

  /**
   * Initialize state from Durable Storage
   * Called by blockConcurrencyWhile() in constructor
   */
  private async initializeStateBlocking(): Promise<void> {
    try {
      // Load all codes from individual key storage (code:*)
      const storedCodes = await this.actorCtx.storage.list<AuthorizationCode>({
        prefix: CODE_KEY_PREFIX,
      });

      const now = Date.now();
      for (const [key, authCode] of storedCodes) {
        // Extract code from key (remove prefix)
        const code = key.substring(CODE_KEY_PREFIX.length);
        this.codes.set(code, authCode);

        // Rebuild userCodeCounts from restored codes (only count non-expired codes)
        if (authCode.expiresAt > now && !authCode.countReleased) {
          this.incrementUserCodeCount(authCode.userId);
        }
      }

      if (this.codes.size > 0) {
        this.log.info('Restored authorization codes from Durable Storage', {
          count: this.codes.size,
        });
      }
      await this.recoverWakeUp(storedCodes.values(), now);
    } catch (error) {
      // A failed scan is never "nothing pending": the alarm is left as it is.
      this.log.error('Failed to initialize from Durable Storage', {}, error as Error);
      // Continue with empty state
    }

    this.initialized = true;

    // Start periodic cleanup after initialization
    this.startCleanup();
  }

  /**
   * Restores the wake-up invariant after a scan that found pending obligations: the alarm is set
   * only when there is none or it is later than the earliest due attempt, never unconditionally
   * and never later. A failure is logged; the obligations stay pending for the next scan.
   */
  private async recoverWakeUp(entries: Iterable<AuthorizationCode>, nowMs: number): Promise<void> {
    let earliest: number | null = null;
    for (const entry of entries) {
      const due = earliestPendingAttemptMs(entry, nowMs);
      if (due !== null && (earliest === null || due < earliest)) earliest = due;
    }
    if (earliest === null) return;
    try {
      const armed = await this.ctx.storage.getAlarm();
      if (armed === null || earliest < armed) await this.ctx.storage.setAlarm(earliest);
    } catch (error) {
      this.log.error('Failed to restore the obligation wake-up', {}, error as Error);
    }
  }

  // ==========================================
  // RPC Methods (public, with 'Rpc' suffix)
  // ==========================================

  /**
   * RPC: Store authorization code
   */
  async storeCodeRpc(request: StoreCodeRequest): Promise<StoreCodeResult> {
    return this.storeCode(request);
  }

  /**
   * RPC: Consume authorization code (one-time use, atomic operation)
   * SECURITY CRITICAL: This method handles replay attack detection and PKCE validation
   */
  async consumeCodeRpc(request: ConsumeCodeRequest): Promise<ConsumeCodeResponse> {
    return this.consumeCode(request);
  }

  /**
   * RPC: Check if code exists
   */
  async hasCodeRpc(code: string): Promise<boolean> {
    return this.hasCode(code);
  }

  /**
   * RPC: Delete code manually
   */
  async deleteCodeRpc(code: string): Promise<boolean> {
    return this.deleteCode(code);
  }

  /**
   * RPC: Register issued token JTIs for replay attack revocation
   */
  async registerIssuedTokensRpc(
    code: string,
    accessTokenJti: string,
    refreshTokenJti?: string
  ): Promise<boolean> {
    return this.registerIssuedTokens(code, accessTokenJti, refreshTokenJti);
  }

  /**
   * RPC (A0): settles the pending obligations of a code now, within the settlement budget, for a
   * new caller that answers `invalid_grant` only after settlement or a durable attach. `pending`
   * leaves them to the alarm. A storage failure is thrown (503 at the caller).
   */
  async settleRpc(request: {
    tenantId: string;
    code: string;
  }): Promise<{ v: 1; result: 'settled' | 'pending' }> {
    await this.initializeState();
    assertValidTenantId(request?.tenantId);
    if (!isNonEmptyString(request.code)) throw new Error('invalid_request: Invalid code');
    const entry = await this.readEntry(request.code);
    if (entry && entry.tenantId !== request.tenantId) {
      throw new Error('invalid_request: Tenant mismatch');
    }
    if (entry) {
      await this.settleEntry(request.code, {
        dueOnly: false,
        budgetMs: SYNC_SETTLEMENT_BUDGET_MS,
      });
    }
    const after = this.codes.get(request.code) ?? entry;
    return {
      v: 1,
      result: after && hasLivePendingObligations(after, Date.now()) ? 'pending' : 'settled',
    };
  }

  /**
   * Durable retry of pending obligations (§3.4). (1) A safety wake-up is armed first, so a crash
   * or a failure below leaves one; (2) the due obligations are settled outside any transaction;
   * (3) in one transaction, a storage scan re-arms at the earliest remaining attempt or deletes
   * the alarm when nothing is pending. Duplicate delivery is harmless (CAS on `pending`).
   */
  async alarm(): Promise<void> {
    await this.initializeState();
    const startedAt = Date.now();
    await this.runTransaction(async (txn) => {
      const safety = startedAt + SETTLEMENT_RETRY_BASE_MS;
      const armed = await txn.getAlarm();
      if (armed === null || armed > safety) await txn.setAlarm(safety);
    });

    const entries = await this.ctx.storage.list<AuthorizationCode>({ prefix: CODE_KEY_PREFIX });
    for (const [key, entry] of entries) {
      const due = (entry.obligations ?? []).some(
        (obligation) => obligation.state === 'pending' && obligation.nextAttemptAtMs <= startedAt
      );
      if (!due) continue;
      try {
        await this.settleEntry(key.substring(CODE_KEY_PREFIX.length), {
          dueOnly: true,
          budgetMs: ALARM_SETTLEMENT_BUDGET_MS,
        });
      } catch (error) {
        this.log.error('Obligation settlement failed in alarm', {}, error as Error);
      }
    }

    try {
      await this.runTransaction(async (txn) => {
        const now = Date.now();
        let earliest: number | null = null;
        const stored = await txn.list<AuthorizationCode>({ prefix: CODE_KEY_PREFIX });
        for (const entry of stored.values()) {
          const due = earliestPendingAttemptMs(entry, now);
          if (due !== null && (earliest === null || due < earliest)) earliest = due;
        }
        if (earliest === null) await txn.deleteAlarm();
        else await txn.setAlarm(earliest);
      });
    } catch (error) {
      // The safety wake-up armed in (1) stays.
      this.log.error('Failed to re-arm the obligation wake-up', {}, error as Error);
    }
  }

  /**
   * RPC: Get status/health check
   */
  async getStatusRpc(): Promise<{
    status: string;
    codes: { total: number; active: number; expired: number };
    config: { ttl: number; maxCodesPerUser: number };
    timestamp: number;
  }> {
    await this.initializeState();
    const now = Date.now();
    let activeCodes = 0;

    for (const authCode of this.codes.values()) {
      if (authCode.expiresAt > now) {
        activeCodes++;
      }
    }

    return {
      status: 'ok',
      codes: {
        total: this.codes.size,
        active: activeCodes,
        expired: this.codes.size - activeCodes,
      },
      config: {
        ttl: this.CODE_TTL,
        maxCodesPerUser: this.MAX_CODES_PER_USER,
      },
      timestamp: now,
    };
  }

  // ==========================================
  // Internal Methods
  // ==========================================

  /**
   * Ensure state is initialized
   * Called by public methods for backward compatibility
   *
   * Note: With blockConcurrencyWhile() in constructor, this is now a no-op guard.
   * The actual initialization happens in initializeStateBlocking() during construction.
   */
  private async initializeState(): Promise<void> {
    // Guard - initialization already completed by blockConcurrencyWhile()
    if (this.initialized) {
      return;
    }

    // This should not happen with blockConcurrencyWhile(), but as a safety fallback:
    this.log.warn('initializeState called but not initialized - this should not happen');
    await this.initializeStateBlocking();
  }

  /**
   * Build storage key for a code
   */
  private buildCodeKey(code: string): string {
    return `${CODE_KEY_PREFIX}${code}`;
  }

  /**
   * Start periodic cleanup of expired codes
   */
  private startCleanup(): void {
    if (this.cleanupInterval === null) {
      this.cleanupInterval = setInterval(() => {
        // Nothing awaits a timer callback: a storage failure is logged here, not left unhandled.
        // The codes are already out of memory and expired; a restart reloads and cleans them up.
        this.cleanupExpiredCodes().catch((error: unknown) => {
          this.log.error('Failed to clean up expired codes', {}, error as Error);
        });
      }, this.CLEANUP_INTERVAL_MS) as unknown as number;
    }
  }

  /**
   * Cleanup expired codes from memory and Durable Storage
   * Uses batch delete for efficiency
   */
  private async cleanupExpiredCodes(): Promise<void> {
    const now = Date.now();
    const expiredCodes: string[] = [];
    const retainedCodes: string[] = [];

    for (const [code, authCode] of this.codes.entries()) {
      if (authCode.expiresAt > now) continue;
      // Retention: a row with a pending obligation stays; only its per-user count is released.
      if (retainsCodeRow(authCode, now)) {
        if (!authCode.countReleased) retainedCodes.push(code);
      } else {
        expiredCodes.push(code);
      }
    }

    // Batch delete from Durable Storage - O(k) where k = expired codes. Each row is re-read in
    // the transaction, so one that gained an obligation meanwhile is kept.
    if (expiredCodes.length > 0) {
      const deleted = await this.runTransaction(async (txn) => {
        const removable: Array<{ code: string; stored: AuthorizationCode | undefined }> = [];
        for (const code of expiredCodes) {
          const stored = await txn.get<AuthorizationCode>(this.buildCodeKey(code));
          if (stored && retainsCodeRow(stored, now)) continue;
          removable.push({ code, stored });
        }
        if (removable.length > 0) {
          await txn.delete(removable.map(({ code }) => this.buildCodeKey(code)));
        }
        return removable;
      });
      for (const { code, stored } of deleted) {
        const authCode = stored ?? this.codes.get(code);
        this.codes.delete(code);
        // Decrement user code counter for O(1) DDoS protection (once per code)
        if (authCode && !authCode.countReleased) this.decrementUserCodeCount(authCode.userId);
      }
      this.log.info('Cleaned up expired codes', { count: deleted.length });
    }

    for (const code of retainedCodes) await this.releaseRetainedCount(code);
  }

  /** Releases the per-user count of a row kept for its obligations, once (persisted mark). */
  private async releaseRetainedCount(code: string): Promise<void> {
    const userId = await this.updateEntry(code, (current) =>
      current && !current.countReleased
        ? { next: { ...current, countReleased: true }, result: current.userId }
        : { next: null, result: null }
    );
    if (userId !== null) this.decrementUserCodeCount(userId);
  }

  /**
   * Deletes a row unless it holds a pending obligation (retention), re-read in a transaction.
   * Returns the deleted row, or `null` when it was kept or absent.
   */
  private async deleteUnlessRetained(code: string): Promise<AuthorizationCode | null> {
    const key = this.buildCodeKey(code);
    const now = Date.now();
    const outcome = await this.runTransaction(async (txn) => {
      const stored = await txn.get<AuthorizationCode>(key);
      if (stored && retainsCodeRow(stored, now)) return { kept: true as const };
      if (stored) await txn.delete(key);
      return { kept: false as const, stored };
    });
    if (outcome.kept) return null;
    const removed = outcome.stored ?? this.codes.get(code);
    this.codes.delete(code);
    if (removed && !removed.countReleased) this.decrementUserCodeCount(removed.userId);
    return removed ?? null;
  }

  /**
   * Check if code is expired
   */
  private isExpired(authCode: AuthorizationCode): boolean {
    return authCode.expiresAt <= Date.now();
  }

  /**
   * Generate code challenge from verifier (for PKCE validation)
   */
  private async generateCodeChallenge(
    verifier: string,
    method: 'S256' | 'plain' = 'S256'
  ): Promise<string> {
    if (method === 'plain') {
      return verifier;
    }

    // S256: base64url(sha256(verifier))
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = new Uint8Array(hashBuffer);

    // Convert to base64url
    let base64 = btoa(String.fromCharCode(...hashArray));
    base64 = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');

    return base64;
  }

  /**
   * Count codes for a user (DDoS protection) - O(1) operation
   * Uses userCodeCounts Map for constant-time lookup instead of O(n) scan
   */
  private countUserCodes(userId: string): number {
    return this.userCodeCounts.get(userId) || 0;
  }

  /**
   * Increment user code count when storing a new code
   */
  private incrementUserCodeCount(userId: string): void {
    const current = this.userCodeCounts.get(userId) || 0;
    this.userCodeCounts.set(userId, current + 1);
  }

  /**
   * Decrement user code count when a code is deleted or expired
   */
  private decrementUserCodeCount(userId: string): void {
    const current = this.userCodeCounts.get(userId) || 0;
    if (current > 1) {
      this.userCodeCounts.set(userId, current - 1);
    } else {
      // Remove entry when count reaches 0 to prevent memory leak
      this.userCodeCounts.delete(userId);
    }
  }

  /**
   * Store authorization code
   * O(1) operation - stores individual key
   */
  async storeCode(request: StoreCodeRequest): Promise<StoreCodeResult> {
    await this.initializeState();
    assertValidTenantId(request.tenantId);
    if (
      request.consentGeneration !== undefined &&
      (!Number.isSafeInteger(request.consentGeneration) || request.consentGeneration < 0)
    ) {
      throw new Error('invalid_request: Invalid consent generation');
    }
    if (
      request.releaseApproval !== undefined &&
      (!Array.isArray(request.releaseApproval) ||
        request.releaseApproval.length > 256 ||
        request.releaseApproval.some((name) => typeof name !== 'string' || name.length > 256))
    ) {
      throw new Error('invalid_request: Invalid release approval');
    }
    assertValidWalletGrantFields(request);
    // Read before the per-user check: the epoch read is a non-storage await.
    const boundFields = await this.resolveStoreBound(request);

    // DDoS protection: Limit codes per user
    const userCodeCount = this.countUserCodes(request.userId);
    if (userCodeCount >= positiveIntegerOr(request.maxCodesPerUser, this.MAX_CODES_PER_USER)) {
      throw new Error('Too many authorization codes for this user');
    }

    const now = Date.now();
    const authCode: AuthorizationCode = {
      code: request.code,
      tenantId: request.tenantId,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      userId: request.userId,
      scope: request.scope,
      codeChallenge: request.codeChallenge,
      codeChallengeMethod: request.codeChallengeMethod,
      nonce: request.nonce,
      state: request.state,
      claims: request.claims,
      claimsRequestProtected: request.claimsRequestProtected,
      authTime: request.authTime,
      acr: request.acr,
      amr: request.amr,
      ...(request.aal ? { aal: request.aal } : {}),
      ...(request.pushedSignedRequest ? { pushedSignedRequest: true } : {}),
      ...(request.assuranceAcr ? { assuranceAcr: request.assuranceAcr } : {}),
      ...(request.assuranceAmr ? { assuranceAmr: request.assuranceAmr } : {}),
      cHash: request.cHash,
      dpopJkt: request.dpopJkt,
      sid: request.sid, // OIDC Session Management: Session ID for RP-Initiated Logout
      sessionId: request.sessionId,
      authorizationDetails: request.authorizationDetails, // RFC 9396 authorization_details
      authorizationServer: request.authorizationServer ?? 'default',
      subjectType: request.subjectType ?? 'end_user',
      resource: request.resource,
      agentGrantId: request.agentGrantId,
      agentGrantGeneration: request.agentGrantGeneration,
      agentConsentVersion: request.agentConsentVersion,
      ...(request.consentGeneration !== undefined
        ? { consentGeneration: request.consentGeneration }
        : {}),
      ...(request.releaseApproval !== undefined
        ? { releaseApproval: [...request.releaseApproval] }
        : {}),
      ...(request.purpose !== undefined ? { purpose: request.purpose } : {}),
      ...(request.walletInstanceKeyThumbprint !== undefined
        ? { walletInstanceKeyThumbprint: request.walletInstanceKeyThumbprint }
        : {}),
      ...(request.claimsDigest !== undefined ? { claimsDigest: request.claimsDigest } : {}),
      ...(request.claimsDigestKeyGeneration !== undefined
        ? { claimsDigestKeyGeneration: request.claimsDigestKeyGeneration }
        : {}),
      ...(request.policyRevision !== undefined ? { policyRevision: request.policyRevision } : {}),
      ...(request.consentId !== undefined ? { consentId: request.consentId } : {}),
      ...boundFields,
      used: false,
      expiresAt: now + positiveIntegerOr(request.ttlSeconds, this.CODE_TTL) * 1000,
      createdAt: now,
    };

    // Persist to Durable Storage - O(1) individual key
    await this.actorCtx.storage.put(this.buildCodeKey(request.code), authCode);

    // Publish only durably stored codes to the hot cache and DDoS counter.
    this.codes.set(request.code, authCode);
    this.incrementUserCodeCount(request.userId);

    const bound = storedCodeBound(authCode);
    return {
      success: true,
      expiresAt: authCode.expiresAt,
      ...(bound !== null && bound !== 'malformed' ? { bound } : {}),
    };
  }

  /**
   * The bound fields to persist for a store request (§4.7). A supplied bound is recorded as
   * `supplied`; a request without one comes from an old producer Worker, and the store assigns the
   * Tier-2 bound `(revokedAfterMs ?? 0) + 1` (`store_assigned`), or records `store_unbounded` when
   * the epoch read fails, and stores the code anyway. Non-account codes (admin user, admin agent)
   * get nothing and make no epoch read. An end-user wallet credential code without a bound gets no
   * assigned bound either: no Tier-2 path exists for it, so it stays unmarked (refused at /token).
   */
  private async resolveStoreBound(
    request: StoreCodeRequest
  ): Promise<Pick<AuthorizationCode, 'revocationBoundAtMs' | 'boundSource'>> {
    const nonAccount = isNonAccountCode({
      subjectType: request.subjectType ?? 'end_user',
      authorizationServer: request.authorizationServer ?? 'default',
    });
    const input: unknown = request.bound;
    if (input !== undefined) {
      if (nonAccount) throw new Error('invalid_request: Grant bound on a non-account code');
      if (input === null || typeof input !== 'object') {
        throw new Error('invalid_request: Invalid grant bound');
      }
      const bound = input as Record<string, unknown>;
      if (bound.kind === 'bound' && isPositiveSafeInteger(bound.ms)) {
        return { revocationBoundAtMs: bound.ms, boundSource: 'supplied' };
      }
      if (bound.kind === 'tier2_unbounded' && !('ms' in bound)) {
        return { boundSource: 'tier2_unbounded' };
      }
      throw new Error('invalid_request: Invalid grant bound');
    }
    if (nonAccount || request.purpose === 'end_user_identity_credential') return {};
    const decision = await tier2BoundMs(this.env, {
      tenantId: request.tenantId,
      userId: request.userId,
    });
    return decision.kind === 'bound'
      ? { revocationBoundAtMs: decision.ms, boundSource: 'store_assigned' }
      : { boundSource: 'store_unbounded' };
  }

  /**
   * Consume authorization code (one-time use, atomic operation)
   *
   * Security: MUST read code to check `used` flag for replay attack detection.
   * Durable Objects' single-threaded execution model provides atomic guarantees.
   *
   * Optimization: Lazy-load + fallback get pattern
   * - First check memory cache (this.codes)
   * - If not found, try storage.get() as fallback
   */
  async consumeCode(request: ConsumeCodeRequest): Promise<ConsumeCodeResponse> {
    const response = await this.consumeObserved(request);
    // An old Worker (no redemption id) writes only its own short marker after a replay result, so
    // the full-duration marker is established here before that result is returned (§3.5).
    if (response.outcome === 'replay' && request.redemptionId === undefined) {
      await this.settleReplaySynchronously(request.code);
    }
    return response;
  }

  /**
   * One consume attempt, classified by the state it reads first (`observed`): issued → consume;
   * consumed, registered or replayed → replay (the only path to a replay transition). An attempt
   * overlapping another on the same code throws (concurrent): no mark, no obligation. The
   * caller-binding checks, the wallet checks and PKCE run before the replay classification, so a
   * refused presenter neither spends the code nor creates an obligation.
   */
  private async consumeObserved(request: ConsumeCodeRequest): Promise<ConsumeCodeResponse> {
    await this.initializeState();
    assertValidTenantId(request.tenantId);
    if (
      request.redemptionId !== undefined &&
      (typeof request.redemptionId !== 'string' ||
        request.redemptionId === '' ||
        request.redemptionId.length > 128)
    ) {
      throw new Error('invalid_request: Invalid redemption ID');
    }

    if (this.consumingCodes.has(request.code)) {
      throw new Error('invalid_grant: Authorization code is already being consumed');
    }
    this.consumingCodes.add(request.code);

    try {
      // Lazy-load + fallback get: Check memory first, then storage
      let stored = this.codes.get(request.code);

      if (!stored) {
        // Fallback: Try to load from storage (handles edge case where code was stored
        // but DO restarted before initializeState saw it)
        const fromStorage = await this.actorCtx.storage.get<AuthorizationCode>(
          this.buildCodeKey(request.code)
        );
        if (fromStorage) {
          stored = fromStorage;
          // Promote to memory cache
          this.codes.set(request.code, stored);
        }
      }

      if (!stored) {
        throw new Error('invalid_grant: Authorization code not found or expired');
      }

      // Old persisted entries predate explicit journey tagging and are end-user codes.
      stored.authorizationServer ??= 'default';
      stored.subjectType ??= 'end_user';

      // Check expiration. A row with a pending obligation is kept (retention); its per-user
      // count is released once either way.
      if (this.isExpired(stored)) {
        if (!(await this.deleteUnlessRetained(request.code))) {
          await this.releaseRetainedCount(request.code);
        }
        throw new Error('invalid_grant: Authorization code expired');
      }

      // Validate the caller's security boundary before returning replay metadata.
      if (stored.clientId !== request.clientId) {
        throw new Error('invalid_grant: Client ID mismatch');
      }
      if (stored.tenantId !== request.tenantId) {
        throw new Error('invalid_grant: Tenant mismatch');
      }
      if (
        request.expectedAuthorizationServer &&
        stored.authorizationServer !== request.expectedAuthorizationServer
      ) {
        throw new Error('invalid_grant: Authorization server mismatch');
      }
      if (request.expectedSubjectType && stored.subjectType !== request.expectedSubjectType) {
        throw new Error('invalid_grant: Authorization code subject type mismatch');
      }
      // Wallet grants: the combination and the wallet instance are checked here, before the
      // code is marked used, so a refused presenter neither spends nor replay-revokes the code.
      if (request.expectedGrants && !walletGrantMatches(request.expectedGrants, stored)) {
        throw new Error('invalid_grant: Authorization code grant mismatch');
      }
      const storedPurpose = effectiveCodePurpose(stored);
      if (storedPurpose === 'end_user_identity_credential') {
        if (
          !stored.walletInstanceKeyThumbprint ||
          stored.walletInstanceKeyThumbprint !== request.presentedWalletInstanceKeyThumbprint
        ) {
          throw new Error('invalid_grant: Wallet instance mismatch');
        }
      } else if (
        storedPurpose === 'admin_credential' &&
        stored.walletInstanceKeyThumbprint &&
        request.presentedWalletInstanceKeyThumbprint &&
        stored.walletInstanceKeyThumbprint !== request.presentedWalletInstanceKeyThumbprint
      ) {
        // Administrator wallets are not refused for this (the attestation may be renewed with a
        // different instance key between PAR and token); the log gives the data to decide later.
        this.log.warn('wallet_instance_key_changed', {
          purpose: storedPurpose,
          clientId: stored.clientId,
        });
      }
      if (request.expectedResource && stored.resource !== request.expectedResource) {
        throw new Error('invalid_grant: Resource mismatch');
      }
      if (request.expectedRedirectUri && stored.redirectUri !== request.expectedRedirectUri) {
        throw new Error('invalid_grant: Redirect URI mismatch');
      }
      if (
        request.enforceDpopBinding &&
        stored.dpopJkt &&
        stored.dpopJkt !== request.expectedDpopJkt
      ) {
        throw new Error(
          request.expectedDpopJkt
            ? 'invalid_grant: DPoP key mismatch'
            : 'invalid_grant: DPoP proof required'
        );
      }

      // Validate PKCE before treating a used code as an authenticated replay. Otherwise an
      // interceptor who only observed the code could omit/guess the verifier and trigger
      // revocation of the legitimate client's tokens.
      if (stored.codeChallenge) {
        if (!request.codeVerifier) {
          throw new Error('invalid_grant: code_verifier required for PKCE');
        }
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(request.codeVerifier)) {
          throw new Error('invalid_grant: Invalid code_verifier format');
        }
        const challenge = await this.generateCodeChallenge(
          request.codeVerifier,
          stored.codeChallengeMethod || 'S256'
        );
        if (challenge !== stored.codeChallenge) {
          throw new Error('invalid_grant: Invalid code_verifier (PKCE validation failed)');
        }
      }

      // CRITICAL: Check if already used (replay attack detection)
      const observed = codeAuthorityState(stored);
      if (observed !== 'issued') {
        this.log.error('SECURITY: Replay attack detected', {
          code: request.code.substring(0, 8) + '...',
          userId: stored.userId,
        });

        // OAuth 2.0 Security BCP (RFC 6749 Section 4.1.2):
        // "If an authorization code is used more than once, the authorization server
        //  MUST deny the request and SHOULD revoke (when possible) all tokens
        //  previously issued based on that authorization code."
        //
        // Return replayAttack field with token JTIs for the caller to revoke
        // This allows the token endpoint to revoke tokens before returning the error
        if (stored.issuedAccessTokenJti || stored.issuedRefreshTokenJti) {
          this.log.error('SECURITY: Tokens to revoke', {
            accessTokenJti: stored.issuedAccessTokenJti,
            refreshTokenJti: stored.issuedRefreshTokenJti,
          });
        }
        // The flag is always set (old code reads it only in registration), and every recorded
        // JTI gets an obligation. Persisted before responding, so a registration racing this
        // replay is refused and its tokens get obligations too.
        const observedEntry = stored;
        const replayNowMs = Date.now();
        stored = await this.updateEntry(request.code, (current) => {
          const base = current ?? observedEntry;
          const next = replayTransition(base, replayNowMs);
          return { next, result: next ?? base };
        });

        // Return response with replayAttack field containing JTIs to revoke
        // The caller is responsible for revoking these tokens and returning an error
        return {
          userId: stored.userId,
          scope: stored.scope,
          redirectUri: stored.redirectUri,
          nonce: stored.nonce,
          state: stored.state,
          claims: stored.claims,
          claimsRequestProtected: stored.claimsRequestProtected,
          authTime: stored.authTime,
          acr: stored.acr,
          amr: stored.amr,
          aal: stored.aal,
          pushedSignedRequest: stored.pushedSignedRequest,
          assuranceAcr: stored.assuranceAcr,
          assuranceAmr: stored.assuranceAmr,
          cHash: stored.cHash,
          dpopJkt: stored.dpopJkt,
          sid: stored.sid,
          sessionId: stored.sessionId,
          authorizationDetails: stored.authorizationDetails,
          authorizationServer: stored.authorizationServer,
          subjectType: stored.subjectType,
          resource: stored.resource,
          agentGrantId: stored.agentGrantId,
          agentGrantGeneration: stored.agentGrantGeneration,
          agentConsentVersion: stored.agentConsentVersion,
          ...(stored.purpose !== undefined ? { purpose: stored.purpose } : {}),
          replayAttack: {
            accessTokenJti: stored.issuedAccessTokenJti,
            refreshTokenJti: stored.issuedRefreshTokenJti,
          },
          outcome: 'replay',
        };
      }

      const bound = storedCodeBound(stored);
      if (bound === 'malformed') {
        throw new Error('invalid_grant: Authorization code grant bound malformed');
      }

      // Commit the consumed state while the code-specific guard is held. Durable
      // Storage provides the strongly consistent publication boundary. JTIs passed here are
      // provisional until registration finalizes them.
      const consumed: AuthorizationCode = {
        ...stored,
        used: true,
        ...(request.redemptionId !== undefined ? { redemptionId: request.redemptionId } : {}),
        ...(request.accessTokenJti ? { issuedAccessTokenJti: request.accessTokenJti } : {}),
        ...(request.refreshTokenJti ? { issuedRefreshTokenJti: request.refreshTokenJti } : {}),
      };

      // Persist to Durable Storage - O(1) individual key
      await this.actorCtx.storage.put(this.buildCodeKey(request.code), consumed);

      // Publish the consumed state only after the one-time marker is durable.
      this.codes.set(request.code, consumed);
      stored = consumed;

      // Return authorization data
      return {
        userId: stored.userId,
        scope: stored.scope,
        redirectUri: stored.redirectUri,
        nonce: stored.nonce,
        state: stored.state,
        claims: stored.claims,
        claimsRequestProtected: stored.claimsRequestProtected,
        authTime: stored.authTime,
        acr: stored.acr,
        amr: stored.amr,
        aal: stored.aal,
        pushedSignedRequest: stored.pushedSignedRequest,
        assuranceAcr: stored.assuranceAcr,
        assuranceAmr: stored.assuranceAmr,
        cHash: stored.cHash,
        dpopJkt: stored.dpopJkt,
        sid: stored.sid, // OIDC Session Management: Session ID for RP-Initiated Logout
        sessionId: stored.sessionId,
        authorizationDetails: stored.authorizationDetails, // RFC 9396 authorization_details
        authorizationServer: stored.authorizationServer,
        subjectType: stored.subjectType,
        resource: stored.resource,
        agentGrantId: stored.agentGrantId,
        agentGrantGeneration: stored.agentGrantGeneration,
        agentConsentVersion: stored.agentConsentVersion,
        consentGeneration: stored.consentGeneration,
        releaseApproval: stored.releaseApproval,
        ...walletGrantResponseFields(stored),
        createdAt: stored.createdAt,
        outcome: 'consumed',
        ...(bound !== null ? { bound } : {}),
      };
    } finally {
      this.consumingCodes.delete(request.code);
    }
  }

  /**
   * Check if code exists (for testing/debugging)
   */
  async hasCode(code: string): Promise<boolean> {
    await this.initializeState();
    const stored = this.codes.get(code);
    return stored !== undefined && !this.isExpired(stored);
  }

  /**
   * Delete code manually (cleanup)
   * O(1) operation - deletes individual key
   */
  async deleteCode(code: string): Promise<boolean> {
    await this.initializeState();
    const authCode = this.codes.get(code);
    if (!authCode) {
      return false;
    }
    // Retention: a row with a pending obligation is not deleted (false). Otherwise the row is
    // deleted and the per-user count released once.
    return (await this.deleteUnlessRetained(code)) !== null;
  }

  /**
   * Register issued token JTIs (old boolean RPC and HTTP route), per the registration table:
   * `true` only when the code is consumed (or registered with the same JTIs) by this registration;
   * unknown, unconsumed, replayed and conflicting registrations answer `false`. A conflict or a late
   * registration on a replayed code creates obligations for every JTI, and, since the caller is an
   * old Worker, settles them synchronously before answering (§3.5).
   */
  async registerIssuedTokens(
    code: string,
    accessTokenJti: string,
    refreshTokenJti?: string
  ): Promise<boolean> {
    await this.initializeState();
    const presented = { accessTokenJti, ...(refreshTokenJti ? { refreshTokenJti } : {}) };
    const nowMs = Date.now();
    const { result, known } = await this.updateEntry(code, (current) => {
      const transition = registrationTransition(current, presented, { kind: 'legacy' }, nowMs);
      return {
        next: transition.next,
        result: { result: transition.result, known: current !== undefined },
      };
    });
    if (!known) {
      this.log.warn('Cannot register tokens for unknown code', {
        code: code.substring(0, 8) + '...',
      });
      return false;
    }
    if (result === 'registered') {
      this.log.info('Registered token JTIs for code', { code: code.substring(0, 8) + '...' });
      return true;
    }
    if (result === 'replayed') {
      await this.settleReplaySynchronously(code);
    }
    return false;
  }

  /** RPC: the authority version, proving the A0 semantics of this object. */
  async authorityInfoRpc(): Promise<{
    authorityVersion: typeof AUTHORIZATION_CODE_AUTHORITY_VERSION;
  }> {
    return { authorityVersion: AUTHORIZATION_CODE_AUTHORITY_VERSION };
  }

  /**
   * RPC: registration with the redemption id, the real access-token expiry and the refresh
   * family's owner. Registered only by the caller that consumed the code (same redemption id).
   * No settlement here: the caller settles a replay through its own sequence.
   */
  async registerIssuedTokensV2Rpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<RegisterIssuedTokensV2Response> {
    await this.initializeState();
    const { mode, presented } = parseV2Request(request);
    const nowMs = Date.now();
    const result = await this.updateEntry(
      request.code,
      (current): { next: AuthorizationCode | null; result: RegistrationResult } => {
        if (!current || current.tenantId !== request.tenantId) {
          return { next: null, result: 'invalid' };
        }
        return registrationTransition(current, presented, mode, nowMs);
      }
    );
    return { v: 1, result };
  }

  /**
   * RPC (A0): the redeeming caller abandons the tokens it minted and will not return. In one
   * native transaction their obligations (the access JTI, the refresh family with its real owner)
   * become pending and the alarm is armed; the code keeps its state. A request with another
   * redemption id changes nothing (`invalid`). Idempotent.
   */
  async abandonIssuedTokensRpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<AbandonIssuedTokensResponse> {
    await this.initializeState();
    const { mode, presented } = parseV2Request(request);
    if (mode.kind !== 'v2') throw new Error('invalid_request: Invalid token abandonment');
    const nowMs = Date.now();
    const outcome = await this.updateEntry(
      request.code,
      (
        current
      ): { next: AuthorizationCode | null; result: Omit<AbandonIssuedTokensResponse, 'v'> } => {
        if (!current || current.tenantId !== request.tenantId) {
          return { next: null, result: { result: 'invalid', pending: 0, settled: 0 } };
        }
        const { next, ...result } = abandonTransition(current, presented, mode, nowMs);
        return { next, result };
      }
    );
    return { v: 1, ...outcome };
  }

  /** RPC: attach the JTIs a caller minted to a replayed code as obligations. */
  async attachReplayedIssueRpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<AttachReplayedIssueResponse> {
    await this.initializeState();
    const { mode, presented } = parseV2Request(request);
    const nowMs = Date.now();
    const result = await this.updateEntry(
      request.code,
      (
        current
      ): { next: AuthorizationCode | null; result: AttachReplayedIssueResponse['result'] } => {
        if (
          !current ||
          current.tenantId !== request.tenantId ||
          codeAuthorityState(current) !== 'replayed'
        ) {
          return { next: null, result: 'invalid' };
        }
        const next = attachTransition(current, presented, mode, nowMs);
        return next ? { next, result: 'attached' } : { next: null, result: 'already' };
      }
    );
    return { v: 1, result };
  }

  /** The entry from the hot cache, else from storage (promoted to the cache). */
  private async readEntry(code: string): Promise<AuthorizationCode | undefined> {
    const cached = this.codes.get(code);
    if (cached) return cached;
    const fromStorage = await this.actorCtx.storage.get<AuthorizationCode>(this.buildCodeKey(code));
    if (!fromStorage) return undefined;
    this.codes.set(code, fromStorage);
    return fromStorage;
  }

  /**
   * Runs `callback` in one native storage transaction: its writes and the alarm commit together
   * or not at all. The callback may be run again by the platform, so it only reads and writes this
   * object's storage (no external call, no hot-cache change).
   */
  private async runTransaction<T>(
    callback: (txn: DurableObjectTransaction) => Promise<T>
  ): Promise<T> {
    const storage = this.ctx.storage;
    if (typeof storage.transaction === 'function') return storage.transaction(callback);
    // Test doubles only: DurableObjectStorage always has transaction(). The same steps run in
    // order without atomicity; callers arm the alarm before writing the entry.
    return callback(storage as unknown as DurableObjectTransaction);
  }

  /**
   * Applies `change` to one entry inside a native transaction (§3.4): the entry is re-read, the
   * pure change computed, the alarm armed no later than the earliest pending attempt (an earlier
   * alarm is never moved later), then the entry written. The hot cache takes the new entry only
   * after the commit. Every obligation write goes through here; `next: null` writes nothing.
   */
  private async updateEntry<R>(
    code: string,
    change: (current: AuthorizationCode | undefined) => {
      next: AuthorizationCode | null;
      result: R;
    }
  ): Promise<R> {
    const key = this.buildCodeKey(code);
    const nowMs = Date.now();
    const outcome = await this.runTransaction(async (txn) => {
      const applied = change(await txn.get<AuthorizationCode>(key));
      if (applied.next) {
        const due = earliestPendingAttemptMs(applied.next, nowMs);
        if (due !== null) {
          const armed = await txn.getAlarm();
          if (armed === null || due < armed) await txn.setAlarm(due);
        }
        await txn.put(key, applied.next);
      }
      return applied;
    });
    if (outcome.next) this.codes.set(code, outcome.next);
    return outcome.result;
  }

  /**
   * Synchronous settlement at a legacy entrypoint (§3.5): the code's pending obligations (access
   * with their full remaining duration, and families) are settled within the budget before the
   * legacy result is returned. A failed or unacknowledged settlement leaves the obligation pending
   * with its alarm already armed, and the legacy result is still returned.
   */
  private async settleReplaySynchronously(code: string): Promise<void> {
    try {
      await this.settleEntry(code, { dueOnly: false, budgetMs: SYNC_SETTLEMENT_BUDGET_MS });
    } catch (error) {
      // The obligations stay pending as committed; the legacy result is still returned.
      this.log.error('Synchronous replay settlement failed', {}, error as Error);
    }
  }

  /**
   * Settles the pending obligations of one code: the external calls run outside any transaction
   * (access first, then families), then one transaction re-reads the entry and applies the results
   * by a CAS on `pending`. A call that has not answered within the budget counts as a failure, so
   * its retry backs off; its late answer is ignored.
   */
  private async settleEntry(
    code: string,
    options: { dueOnly: boolean; budgetMs: number }
  ): Promise<void> {
    const entry = await this.readEntry(code);
    if (!entry) return;
    const startedAt = Date.now();
    const isDue = (obligation: Obligation) =>
      !options.dueOnly || obligation.nextAttemptAtMs <= startedAt;
    const access = pendingAccessObligations(entry).filter(isDue);
    const families = pendingFamilyObligations(entry).filter(isDue);
    if (access.length === 0 && families.length === 0) return;

    const accessResults = new Map<string, AccessSettlementResult>();
    const familyResults = new Map<string, FamilySettlementResult>();
    const work = (async () => {
      for (const obligation of access) {
        accessResults.set(
          obligation.jti,
          await this.settleAccessObligation(obligation, entry.tenantId)
        );
      }
      for (const obligation of families) {
        // Tagged with the revision observed before the call (CAS in applyFamilySettlements).
        familyResults.set(obligation.firstJti, {
          ...(await this.settleFamilyObligationOnce(obligation, entry.tenantId)),
          revision: familyObligationRevision(obligation),
        });
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.budgetMs);
    });
    try {
      await Promise.race([work, budget]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    // Results that arrived within the budget; the rest count as failures.
    const settledAccess = new Map(accessResults);
    for (const obligation of access) {
      if (!settledAccess.has(obligation.jti)) {
        settledAccess.set(obligation.jti, {
          jti: obligation.jti,
          attempted: true,
          monotonicProven: false,
          confirmingWriteDone: false,
          settled: false,
          failure: 'failure',
        });
      }
    }
    const settledFamilies = new Map(familyResults);
    for (const obligation of families) {
      if (!settledFamilies.has(obligation.firstJti)) {
        settledFamilies.set(obligation.firstJti, {
          firstJti: obligation.firstJti,
          revision: familyObligationRevision(obligation),
          pending: 'failure',
        });
      }
    }
    const nowMs = Date.now();
    await this.updateEntry(code, (current) => {
      if (!current) return { next: null, result: undefined };
      const afterAccess = applyAccessSettlements(current, settledAccess, nowMs);
      const afterFamilies = applyFamilySettlements(afterAccess ?? current, settledFamilies, nowMs);
      return { next: afterFamilies ?? afterAccess, result: undefined };
    });
  }

  /** One `settleFamilyObligationRpc` attempt on the rotator that holds the family (§3.5). */
  private async settleFamilyObligationOnce(
    obligation: FamilyObligation,
    tenantId: string
  ): Promise<FamilySettlementCallResult> {
    const settlement = await settleFamilyObligation(this.env, {
      tenantId,
      clientId: obligation.clientId,
      firstJti: obligation.firstJti,
      ...(obligation.owner !== undefined ? { ownerHint: obligation.owner } : {}),
    });
    if (settlement.kind === 'proven') {
      return {
        firstJti: obligation.firstJti,
        outcome: settlement.outcome,
        ...(settlement.owner !== undefined ? { owner: settlement.owner } : {}),
      };
    }
    this.log.warn('Family obligation pending', {
      metric:
        settlement.reason === 'unsupported'
          ? 'grant_revocation_capability_unsupported'
          : 'grant_revocation_pending_age',
      store: 'refresh_token_rotator',
      reason: settlement.reason,
      attempts: obligation.attempts + 1,
    });
    return { firstJti: obligation.firstJti, pending: settlement.reason };
  }

  /**
   * Settles one access obligation: `ttl = ceil((expiresAtMs - now) / 1000)`, settled by expiry at
   * or below 0. Settlement needs the versioned acknowledgement (`monotonicProven`) and one further
   * acknowledged write (`confirmingWriteDone`); an unversioned answer is `unsupported` and any
   * other error a `failure`, both pending.
   */
  private async settleAccessObligation(
    obligation: AccessObligation,
    tenantId: string
  ): Promise<AccessSettlementResult> {
    let monotonicProven = obligation.monotonicProven === true;
    let confirmingWriteDone = obligation.confirmingWriteDone === true;
    let attempted = false;
    while (!(monotonicProven && confirmingWriteDone)) {
      const now = Date.now();
      const ttlSeconds = Math.ceil((obligation.expiresAtMs - now) / 1000);
      if (ttlSeconds <= 0) {
        return {
          jti: obligation.jti,
          attempted,
          monotonicProven,
          confirmingWriteDone,
          settled: true,
        };
      }
      attempted = true;
      const acknowledgement = await revokeTokenAcknowledged(
        this.env,
        obligation.jti,
        ttlSeconds,
        'Authorization code replay',
        tenantId
      );
      if (acknowledgement.kind !== 'acknowledged') {
        return {
          jti: obligation.jti,
          attempted,
          monotonicProven,
          confirmingWriteDone,
          settled: false,
          failure: acknowledgement.kind,
        };
      }
      if (acknowledgement.expiresAt < now + ttlSeconds * 1000) {
        return {
          jti: obligation.jti,
          attempted,
          monotonicProven,
          confirmingWriteDone,
          settled: false,
          failure: 'failure',
        };
      }
      if (!monotonicProven) monotonicProven = true;
      else confirmingWriteDone = true;
    }
    return { jti: obligation.jti, attempted, monotonicProven, confirmingWriteDone, settled: true };
  }

  /**
   * Handle HTTP requests to the AuthorizationCodeStore Durable Object
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // POST /code - Store authorization code
      if (path === '/code' && request.method === 'POST') {
        const body = await request.json<Partial<StoreCodeRequest>>();

        // Validate required fields
        if (!body.code || !body.clientId || !body.redirectUri || !body.userId || !body.scope) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing required fields',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const result = await this.storeCode(body as StoreCodeRequest);

        return new Response(JSON.stringify(result), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /code/consume - Consume authorization code
      if (path === '/code/consume' && request.method === 'POST') {
        const body = await request.json<Partial<ConsumeCodeRequest>>();

        // Validate required fields
        if (!body.code || !body.clientId) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing required fields',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        try {
          const result = await this.consumeCode(body as ConsumeCodeRequest);

          // RFC 6749 Section 4.1.2: If replay attack detected, return error
          // The replayAttack field contains JTIs for caller to revoke tokens
          // HTTP handler returns error; RPC callers handle revocation themselves
          if (result.replayAttack) {
            this.log.warn('Replay attack detected, returning error', {
              accessTokenJti: result.replayAttack.accessTokenJti,
              refreshTokenJti: result.replayAttack.refreshTokenJti,
            });
            return new Response(
              JSON.stringify({
                error: 'invalid_grant',
                error_description: 'Authorization code has already been used',
                // Note: replayAttack field is included for RPC callers that need to revoke tokens
                // HTTP callers typically don't have access to TokenRevocationStore
                _replayAttack: result.replayAttack,
              }),
              {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }

          return new Response(JSON.stringify(result), {
            headers: { 'Content-Type': 'application/json' },
          });
        } catch (error) {
          this.log.warn('consumeCode error', {}, error as Error);
          const message = error instanceof Error ? error.message : 'Unknown error';

          // SECURITY: Use generic error descriptions to prevent information leakage
          // Only use structured error messages that don't expose internal details
          let errorDescription = 'Authorization code is invalid or expired';

          // Only expose safe, predefined error messages
          if (message.includes('already consumed') || message.includes('replay')) {
            errorDescription = 'Authorization code has already been used';
          } else if (message.includes('expired')) {
            errorDescription = 'Authorization code has expired';
          } else if (message.includes('PKCE') || message.includes('code_verifier')) {
            errorDescription = 'PKCE verification failed';
          } else if (message.includes('client_id') || message.includes('client mismatch')) {
            errorDescription = 'Invalid client';
          }

          return new Response(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: errorDescription,
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      }

      // GET /code/:code/exists - Check if code exists (testing/debugging)
      if (path.startsWith('/code/') && path.endsWith('/exists') && request.method === 'GET') {
        const code = path.substring(6, path.length - 7); // Remove '/code/' and '/exists'
        const exists = await this.hasCode(code);

        return new Response(JSON.stringify({ exists }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /code/:code/tokens - Register issued token JTIs for replay attack revocation
      if (path.startsWith('/code/') && path.endsWith('/tokens') && request.method === 'POST') {
        const code = path.substring(6, path.length - 7); // Remove '/code/' and '/tokens'
        const body = await request.json<{
          accessTokenJti?: string;
          refreshTokenJti?: string;
        }>();

        if (!body.accessTokenJti) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'accessTokenJti is required',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const success = await this.registerIssuedTokens(
          code,
          body.accessTokenJti,
          body.refreshTokenJti
        );

        return new Response(JSON.stringify({ success }), {
          status: success ? 200 : 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // DELETE /code/:code - Delete code manually
      if (path.startsWith('/code/') && request.method === 'DELETE') {
        const code = path.substring(6); // Remove '/code/'
        const deleted = await this.deleteCode(code);

        return new Response(
          JSON.stringify({
            success: true,
            deleted: deleted ? code : null,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      // GET /status - Health check and stats
      if (path === '/status' && request.method === 'GET') {
        await this.initializeState();

        const now = Date.now();
        let activeCodes = 0;

        for (const authCode of this.codes.values()) {
          if (authCode.expiresAt > now) {
            activeCodes++;
          }
        }

        return new Response(
          JSON.stringify({
            status: 'ok',
            codes: {
              total: this.codes.size,
              active: activeCodes,
              expired: this.codes.size - activeCodes,
            },
            config: {
              ttl: this.CODE_TTL,
              maxCodesPerUser: this.MAX_CODES_PER_USER,
            },
            timestamp: now,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      return new Response('Not Found', { status: 404 });
    } catch (error) {
      // Log full error for debugging but don't expose to client
      this.log.error('Request handling error', {}, error as Error);
      // SECURITY: Do not expose internal error details in response
      return new Response(
        JSON.stringify({
          error: 'server_error',
          error_description: 'Internal server error',
        }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
  }
}
