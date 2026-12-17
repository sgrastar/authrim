/**
 * ChallengeStore Durable Object
 *
 * Manages one-time challenges for Passkey and Email Code authentication
 * with atomic consume operations to prevent replay attacks.
 *
 * Storage Architecture (v2):
 * - Individual key storage: `challenge:${id}` for each challenge
 * - O(1) reads/writes per challenge operation
 * - Sharding support: Multiple DO instances distribute load
 *
 * Security Features:
 * - Atomic consume (check + delete in single operation)
 * - TTL enforcement
 * - Challenge type validation
 * - Prevents parallel replay attacks
 *
 * Challenge Types:
 * - passkey_registration: WebAuthn registration challenge
 * - passkey_authentication: WebAuthn authentication challenge
 * - email_code: Email-based OTP verification code
 * - session_token: ITP-bypass session token (single-use)
 * - reauth: Re-authentication confirmation challenge (prompt=login, max_age)
 * - login: Login flow challenge (session-less authentication)
 * - consent: OAuth consent flow challenge
 *
 * RPC Support:
 * - Extends DurableObject base class for RPC method exposure
 * - RPC methods have 'Rpc' suffix (e.g., storeChallengeRpc, consumeChallengeRpc)
 * - fetch() handler is maintained for backward compatibility
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types/env';
import { createLogger, type Logger } from '../utils/logger';
import { isValidTenantIdentifier } from '../utils/tenant-request-policy';

/**
 * Challenge types
 */
export type ChallengeType =
  | 'passkey_registration'
  | 'passkey_authentication'
  | 'email_code'
  | 'session_token'
  | 'approval_completion'
  | 'approval_decision_receipt'
  | 'step_up_token'
  | 'step_up_action'
  | 'step_up_receipt'
  | 'reauth'
  | 'login'
  | 'consent'
  | 'did_authentication' // DID-based authentication
  | 'did_registration' // DID linking to existing account
  | 'anon_login' // Anonymous device-based login (§17)
  // Direct Auth API types
  | 'direct_auth_code' // Authorization code for Direct Auth token exchange
  | 'flow_email_verification'
  | 'flow_authentication' // Opaque proof scoped to one service Flow, never an RP access token
  | 'direct_passkey_login' // Direct Auth passkey login challenge
  | 'direct_passkey_signup' // Direct Auth passkey signup challenge
  | 'direct_passkey_signup_map' // Challenge ID to userId mapping for signup
  | 'direct_passkey_register' // Direct Auth passkey register (authenticated user)
  | 'direct_passkey_register_map' // Challenge ID to userId mapping for register
  | 'direct_email_code' // Direct Auth email code challenge
  | 'account_provisioning_resume' // Opaque handle for asynchronous account creation
  | 'direct_email_send_resume' // An email-code send left provisioning its account, resumed once as itself
  | 'external_idp_provisioning_resume' // Browser-bound external IdP JIT continuation
  | 'email_verification_protocol' // Browser/provider email ownership verification nonce
  | 'passkey_reauth' // Account Page passkey re-authentication challenge
  | 'account_email_reauth' // Account Page email code re-authentication challenge
  | 'admin_passkey_reauth' // Admin console in-session passkey re-authentication challenge
  | 'admin_second_factor_registration' // Admin step-up second factor (WebAuthn) registration
  | 'admin_second_factor_reauth' // Admin step-up second factor (WebAuthn) verification
  | 'admin_totp_enrollment' // Admin step-up second factor (authenticator app) enrolment
  | 'admin_step_up_requirement' // An admin operation refused for want of an L2 receipt
  | 'admin_step_up_receipt' // Single-use L2 receipt for one admin operation
  | 'external_idp_link_intent' // Account Page request to link an external account (one use)
  | 'external_idp_callback_relay' // A provider's form post relayed from the platform issuer host
  | 'login_method_removal_lock' // Serialises an account's removals of sign-in methods
  | 'lite_pow_used' // A lite Login UI proof of work already spent (kept until it expires)
  | 'invitation_email_code' // Code sent to the email an invitation names
  | 'invitation_email_proof' // Proof that a sign-up controls the email its invitation names
  | 'end_user_passkey_enrolment'; // WebAuthn registration opened by an administrator's enrolment link

/**
 * Challenge metadata
 */
export interface Challenge {
  id: string;
  tenantId: string;
  type: ChallengeType;
  userId: string;
  challenge: string; // The actual challenge/token value
  email?: string; // For magic link
  redirectUri?: string; // For magic link
  metadata?: Record<string, unknown>; // Additional type-specific data
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
  /** The operation that consumed it, when the consume named one (see ConsumeChallengeRequest). */
  consumedBy?: string;
  /**
   * The decision taken on it, when it waits for a decision before it is used up (a SAML consent:
   * pending until the consent screen's answer, decided until the SAML request resumes).
   */
  decision?: Record<string, unknown>;
  /** The operation that decided it (a re-sent decision of the same operation is the same one). */
  decidedBy?: string;
}

/**
 * Decide a challenge: pending → decided, once. The same operation deciding again gets the same
 * result; any other decision on a decided challenge is refused.
 */
export interface DecideChallengeRequest {
  id: string;
  tenantId: string;
  type: ChallengeType;
  operationId: string;
  decision: Record<string, unknown>;
  /**
   * Replace the decision this operation made before (what it claimed, now completed). Refused
   * for a decision another operation made.
   */
  replaceOwn?: boolean;
}

export type DecideChallengeOutcome =
  /** Decided now, or already by this operation. */
  | { outcome: 'decided'; decision: Record<string, unknown> }
  /** Decided by another operation: its decision stands. */
  | { outcome: 'conflict'; decision: Record<string, unknown> }
  /** Missing, expired, used up, or not this tenant's or type's. */
  | { outcome: 'gone' };

/**
 * Store challenge request
 */
export interface StoreChallengeRequest {
  id: string; // Unique challenge ID (e.g., userId for passkey, token for magic link)
  tenantId: string;
  type: ChallengeType;
  userId: string;
  challenge: string;
  ttl: number; // Time to live in seconds
  /**
   * Never to outlast this moment (milliseconds), whatever the TTL: what the challenge continues
   * ends then, counted where it is stored rather than where the request was made.
   */
  notAfterMs?: number;
  email?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
}

function assertValidTenantId(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || !isValidTenantIdentifier(tenantId)) {
    throw new Error('Invalid tenant ID');
  }
}

/**
 * Consume challenge request
 */
export interface ConsumeChallengeRequest {
  id: string;
  tenantId: string;
  type: ChallengeType;
  challenge?: string; // Optional: If provided, must match stored challenge
  /**
   * Optional: names the operation consuming it, kept on the consumed record (atomically with the
   * consume), so a re-read tells who consumed it (`getChallengeRpc` → `consumedBy`) and an
   * operation whose answer was lost can recognise its own consume.
   */
  operationId?: string;
  /**
   * Only a decided challenge (see DecideChallengeRequest) is used up. Without it, a decided one is
   * refused: its decision is used up only by the step that waits for it.
   */
  requireDecided?: boolean;
}

/**
 * Consume challenge response
 */
export interface ConsumeChallengeResponse {
  challenge: string; // The actual challenge value
  userId: string;
  email?: string;
  redirectUri?: string;
  metadata?: Record<string, unknown>;
  /** When the challenge was stored (milliseconds). */
  createdAt?: number;
  /** The decision it was used up with (a decided challenge). */
  decision?: Record<string, unknown>;
}

/**
 * Storage key prefix for challenges
 */
const CHALLENGE_KEY_PREFIX = 'challenge:';

/**
 * ChallengeStore Durable Object
 *
 * Provides atomic one-time challenge management for authentication flows.
 * Uses individual key storage for O(1) operations.
 *
 * RPC Support:
 * - Extends DurableObject base class for RPC method exposure
 * - RPC methods have 'Rpc' suffix (e.g., storeChallengeRpc, consumeChallengeRpc)
 * - fetch() handler is maintained for backward compatibility
 */
export class ChallengeStore extends DurableObject<Env> {
  private challengeCache: Map<string, Challenge> = new Map();
  private alarmScheduled = false;
  private readonly log: Logger = createLogger().module('ChallengeStore');

  // Configuration
  private readonly CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  /**
   * Build storage key for a challenge
   */
  private buildChallengeKey(id: string): string {
    return `${CHALLENGE_KEY_PREFIX}${id}`;
  }

  // ==========================================
  // RPC Methods (public, with 'Rpc' suffix)
  // ==========================================

  /**
   * RPC: Store a new challenge
   */
  async storeChallengeRpc(request: StoreChallengeRequest): Promise<{ success: boolean }> {
    await this.storeChallenge(request);
    return { success: true };
  }

  /**
   * RPC: Consume a challenge (atomic check + delete)
   * SECURITY CRITICAL: Prevents replay attacks through atomic operation
   */
  async consumeChallengeRpc(request: ConsumeChallengeRequest): Promise<ConsumeChallengeResponse> {
    return this.consumeChallenge(request);
  }

  /**
   * RPC: Store a challenge only when no live (unexpired, unconsumed) one has this id, so it can
   * serve as a short lease. Atomic within the DO: no other request runs between the check and the
   * write.
   */
  async claimChallengeRpc(request: StoreChallengeRequest): Promise<{ claimed: boolean }> {
    assertValidTenantId(request.tenantId);
    const existing =
      this.challengeCache.get(request.id) ??
      (await this.ctx.storage.get<Challenge>(this.buildChallengeKey(request.id)));
    if (existing && !existing.consumed && existing.expiresAt > Date.now()) {
      return { claimed: false };
    }
    await this.storeChallenge(request);
    return { claimed: true };
  }

  /**
   * RPC: Whether the lease `id` is still held by `challenge` (its owner) with at least
   * `minRemainingMs` left, so the owner can stop before a write it no longer guards.
   */
  async isClaimHeldRpc(request: {
    id: string;
    tenantId: string;
    challenge: string;
    minRemainingMs: number;
  }): Promise<{ held: boolean }> {
    assertValidTenantId(request.tenantId);
    const existing =
      this.challengeCache.get(request.id) ??
      (await this.ctx.storage.get<Challenge>(this.buildChallengeKey(request.id)));
    return {
      held: Boolean(
        existing &&
        !existing.consumed &&
        existing.tenantId === request.tenantId &&
        existing.challenge === request.challenge &&
        existing.expiresAt - Date.now() >= request.minRemainingMs
      ),
    };
  }

  /**
   * RPC: Decide a challenge (pending → decided), atomically within the DO. See
   * DecideChallengeRequest.
   */
  async decideChallengeRpc(request: DecideChallengeRequest): Promise<DecideChallengeOutcome> {
    assertValidTenantId(request.tenantId);
    const challenge = await this.getChallenge(request.id);
    if (
      !challenge ||
      challenge.consumed ||
      challenge.type !== request.type ||
      challenge.tenantId !== request.tenantId
    ) {
      return { outcome: 'gone' };
    }
    if (challenge.decision) {
      if (challenge.decidedBy !== request.operationId) {
        return { outcome: 'conflict', decision: challenge.decision };
      }
      if (!request.replaceOwn) return { outcome: 'decided', decision: challenge.decision };
    }
    challenge.decision = request.decision;
    challenge.decidedBy = request.operationId;
    this.challengeCache.set(request.id, challenge);
    await this.ctx.storage.put(this.buildChallengeKey(request.id), challenge);
    return { outcome: 'decided', decision: challenge.decision };
  }

  /**
   * RPC: Delete a challenge
   */
  async deleteChallengeRpc(id: string): Promise<{ deleted: boolean }> {
    const deleted = await this.deleteChallenge(id);
    return { deleted };
  }

  /**
   * RPC: Get challenge info (without consuming)
   */
  async getChallengeRpc(id: string): Promise<Challenge | null> {
    return this.getChallenge(id);
  }

  /**
   * RPC: Get status/health check
   */
  async getStatusRpc(): Promise<{
    status: string;
    challenges: { total: number; active: number; consumed: number };
    timestamp: number;
  }> {
    const now = Date.now();

    // Count challenges from storage
    const storedChallenges = await this.ctx.storage.list<Challenge>({
      prefix: CHALLENGE_KEY_PREFIX,
    });

    let activeCount = 0;
    for (const [, challenge] of storedChallenges) {
      if (!challenge.consumed && challenge.expiresAt > now) {
        activeCount++;
      }
    }

    return {
      status: 'ok',
      challenges: {
        total: storedChallenges.size,
        active: activeCount,
        consumed: storedChallenges.size - activeCount,
      },
      timestamp: now,
    };
  }

  // ==========================================
  // Internal Methods
  // ==========================================

  /**
   * Check if challenge is expired
   */
  private isExpired(challenge: Challenge): boolean {
    return challenge.expiresAt <= Date.now();
  }

  /**
   * Make sure a cleanup alarm is set while challenges are stored: what a challenge holds (a
   * consent screen's values among them) is deleted once it expires even if nothing reads the
   * object again or it restarts, which an in-memory timer would not do.
   */
  private async ensureCleanupAlarm(): Promise<void> {
    if (this.alarmScheduled) return;
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + this.CLEANUP_INTERVAL);
    }
    this.alarmScheduled = true;
  }

  /** Delete what expired or was used up, and run again while anything is left. */
  async alarm(): Promise<void> {
    this.alarmScheduled = false;
    await this.cleanupExpiredChallenges();
    const left = await this.ctx.storage.list<Challenge>({ prefix: CHALLENGE_KEY_PREFIX, limit: 1 });
    if (left.size > 0) {
      await this.ctx.storage.setAlarm(Date.now() + this.CLEANUP_INTERVAL);
      this.alarmScheduled = true;
    }
  }

  /**
   * Cleanup expired challenges from memory cache and Durable Storage
   */
  private async cleanupExpiredChallenges(): Promise<void> {
    const now = Date.now();
    let cleaned = 0;

    // Clean memory cache
    for (const [id, challenge] of this.challengeCache.entries()) {
      if (challenge.expiresAt <= now || challenge.consumed) {
        this.challengeCache.delete(id);
        // Delete from Durable Storage
        await this.ctx.storage.delete(this.buildChallengeKey(id));
        cleaned++;
      }
    }

    // Also scan storage for expired challenges not in cache
    const storedChallenges = await this.ctx.storage.list<Challenge>({
      prefix: CHALLENGE_KEY_PREFIX,
    });

    for (const [key, challenge] of storedChallenges) {
      if (challenge.expiresAt <= now || challenge.consumed) {
        await this.ctx.storage.delete(key);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      this.log.info('Cleaned up expired/consumed challenges', { count: cleaned });
    }
  }

  /**
   * Store a new challenge
   */
  async storeChallenge(request: StoreChallengeRequest): Promise<void> {
    assertValidTenantId(request.tenantId);

    const now = Date.now();
    const challenge: Challenge = {
      id: request.id,
      tenantId: request.tenantId,
      type: request.type,
      userId: request.userId,
      challenge: request.challenge,
      email: request.email,
      redirectUri: request.redirectUri,
      metadata: request.metadata,
      createdAt: now,
      expiresAt:
        typeof request.notAfterMs === 'number'
          ? Math.min(now + request.ttl * 1000, request.notAfterMs)
          : now + request.ttl * 1000,
      consumed: false,
    };

    // 1. Store in memory cache (hot)
    this.challengeCache.set(request.id, challenge);

    // 2. Persist to Durable Storage (individual key - O(1))
    await this.ctx.storage.put(this.buildChallengeKey(request.id), challenge);
    await this.ensureCleanupAlarm();
  }

  /**
   * Consume a challenge (atomic check + delete)
   *
   * CRITICAL: This operation is atomic within the DO
   * - Checks if challenge exists
   * - Marks as consumed
   * - Returns challenge value and data
   *
   * Parallel requests will fail because first request marks as consumed.
   *
   * If challenge parameter is provided, it must match the stored value.
   */
  async consumeChallenge(request: ConsumeChallengeRequest): Promise<ConsumeChallengeResponse> {
    assertValidTenantId(request.tenantId);

    // 1. Check in-memory cache (hot)
    let challenge = this.challengeCache.get(request.id);

    // 2. If not in cache, check Durable Storage
    if (!challenge) {
      const storedChallenge = await this.ctx.storage.get<Challenge>(
        this.buildChallengeKey(request.id)
      );
      if (storedChallenge) {
        challenge = storedChallenge;
        // Promote to cache
        this.challengeCache.set(request.id, challenge);
      }
    }

    // Challenge not found
    if (!challenge) {
      throw new Error('Challenge not found or already consumed');
    }

    // Type mismatch
    if (challenge.type !== request.type) {
      throw new Error('Challenge type mismatch');
    }

    if (challenge.tenantId !== request.tenantId) {
      throw new Error('Challenge tenant mismatch');
    }

    // Already consumed
    if (challenge.consumed) {
      throw new Error('Challenge already consumed');
    }

    // Expired
    if (this.isExpired(challenge)) {
      // Cleanup expired challenge
      this.challengeCache.delete(request.id);
      await this.ctx.storage.delete(this.buildChallengeKey(request.id));
      throw new Error('Challenge expired');
    }

    // Challenge value mismatch (if provided)
    if (request.challenge && challenge.challenge !== request.challenge) {
      throw new Error('Challenge value mismatch');
    }

    // A challenge that waits for a decision is used up only once decided, by the step waiting for
    // it; a decided one is not used up by anything else.
    if (request.requireDecided ? !challenge.decision : challenge.decision) {
      throw new Error(request.requireDecided ? 'Challenge not decided' : 'Challenge decided');
    }

    // ATOMIC: Mark as consumed (prevents parallel replay)
    challenge.consumed = true;
    if (request.operationId) challenge.consumedBy = request.operationId;
    this.challengeCache.set(request.id, challenge);
    await this.ctx.storage.put(this.buildChallengeKey(request.id), challenge);

    // Return challenge value and data
    return {
      challenge: challenge.challenge,
      userId: challenge.userId,
      email: challenge.email,
      redirectUri: challenge.redirectUri,
      metadata: challenge.metadata,
      createdAt: challenge.createdAt,
      ...(challenge.decision ? { decision: challenge.decision } : {}),
    };
  }

  /**
   * Delete a challenge (for cleanup or cancellation)
   *
   * Optimized: No read-before-delete pattern.
   * storage.delete() is idempotent and works safely on non-existent keys.
   */
  async deleteChallenge(id: string): Promise<boolean> {
    // 1. Remove from memory cache
    const hadInCache = this.challengeCache.has(id);
    this.challengeCache.delete(id);

    // 2. Delete from Durable Storage (individual key - O(1))
    // No need to check existence first - delete() is idempotent
    await this.ctx.storage.delete(this.buildChallengeKey(id));

    return hadInCache;
  }

  /**
   * Get challenge info (without consuming)
   * Used for validation before consumption
   */
  async getChallenge(id: string): Promise<Challenge | null> {
    // 1. Check in-memory cache (hot)
    let challenge = this.challengeCache.get(id);

    // 2. If not in cache, check Durable Storage
    if (!challenge) {
      const storedChallenge = await this.ctx.storage.get<Challenge>(this.buildChallengeKey(id));
      if (storedChallenge) {
        challenge = storedChallenge;
        // Promote to cache
        this.challengeCache.set(id, challenge);
      }
    }

    if (!challenge) {
      return null;
    }

    // Check expiration
    if (this.isExpired(challenge)) {
      // Cleanup expired challenge
      this.challengeCache.delete(id);
      await this.ctx.storage.delete(this.buildChallengeKey(id));
      return null;
    }

    return challenge;
  }

  /**
   * Handle HTTP requests to the ChallengeStore Durable Object
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // POST /challenge - Store new challenge
      if (path === '/challenge' && request.method === 'POST') {
        const body = await request.json<Partial<StoreChallengeRequest>>();

        if (!body.id || !body.type || !body.userId || !body.challenge || !body.ttl) {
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

        await this.storeChallenge(body as StoreChallengeRequest);

        return new Response(JSON.stringify({ success: true }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /challenge/consume - Consume challenge (atomic)
      if (path === '/challenge/consume' && request.method === 'POST') {
        const body = await request.json<Partial<ConsumeChallengeRequest>>();

        // Note: challenge field is optional - it's only validated if provided
        if (!body.id || !body.type) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing required fields: id and type',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        try {
          const result = await this.consumeChallenge(body as ConsumeChallengeRequest);

          return new Response(JSON.stringify(result), {
            headers: { 'Content-Type': 'application/json' },
          });
        } catch (error) {
          this.log.warn('consumeChallenge error', {}, error as Error);
          const message = error instanceof Error ? error.message : '';

          // SECURITY: Use generic error descriptions
          let errorDescription = 'Challenge is invalid or expired';

          if (message.includes('already consumed')) {
            errorDescription = 'Challenge has already been used';
          } else if (message.includes('expired')) {
            errorDescription = 'Challenge has expired';
          } else if (message.includes('not found')) {
            errorDescription = 'Challenge not found';
          }

          return new Response(
            JSON.stringify({
              error: 'invalid_challenge',
              error_description: errorDescription,
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      }

      // DELETE /challenge/:id - Delete challenge
      if (path.startsWith('/challenge/') && request.method === 'DELETE') {
        const id = path.substring(11); // Remove '/challenge/'
        const deleted = await this.deleteChallenge(id);

        return new Response(
          JSON.stringify({
            success: true,
            deleted,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      // GET /challenge/:id - Get challenge info
      if (path.startsWith('/challenge/') && request.method === 'GET') {
        const id = path.substring(11);
        const challenge = await this.getChallenge(id);

        if (!challenge) {
          return new Response(JSON.stringify({ error: 'Challenge not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        // Return challenge info including metadata (needed for consent flow)
        // Note: The actual challenge value is not exposed for security
        return new Response(
          JSON.stringify({
            id: challenge.id,
            type: challenge.type,
            userId: challenge.userId,
            metadata: challenge.metadata, // Include metadata for consent flow
            createdAt: challenge.createdAt,
            expiresAt: challenge.expiresAt,
            consumed: challenge.consumed,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      // GET /status - Health check
      if (path === '/status' && request.method === 'GET') {
        const status = await this.getStatusRpc();

        return new Response(JSON.stringify(status), {
          headers: { 'Content-Type': 'application/json' },
        });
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
