/**
 * SessionStore Durable Object
 *
 * Manages active user sessions with Durable Object storage as the sole authority.
 * Provides instant session invalidation and ITP-compatible session management.
 *
 * Storage Architecture (v2):
 * - Individual key storage: `session:${sessionId}` for each session
 * - O(1) reads/writes per session operation
 * - Sharding support: Multiple DO instances distribute load
 *
 * Storage pattern:
 * 1. Active sessions stored in-memory for sub-millisecond access (hot)
 * 2. Durable Object storage survives actor eviction and restart
 * 3. Sessions are validated against the per-user SessionRevocationStore
 * 4. Expired sessions are cleaned up periodically
 *
 * Security Features:
 * - Instant session revocation (security requirement)
 * - Automatic expiration handling
 * - Multi-device session management
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types/env';
import type { ActorContext } from '../actor';
import { CloudflareActorContext } from '../actor';
import { createLogger } from '../utils/logger';
import {
  getSessionRevocationStore,
  SESSION_REVOCATION_AUTHORITY,
} from '../services/session-revocation-store';
import { SESSION_BOUND_REFUSED } from './SessionRevocationStore';
import {
  admitByAccountLifecycle,
  createCoreAccountLifecycleGateReader,
  type AccountLifecycleGateReader,
} from '../services/account-lifecycle/gate-reader';
import { resolveAccountCoreForLifecycleGate } from '../services/runtime-data-context';

const log = createLogger().module('DO-SESSION-STORE');

/**
 * Session data interface
 */
export interface Session {
  id: string;
  tenantId?: string;
  userId: string;
  accountId: string;
  expiresAt: number;
  createdAt: number;
  revocationAuthority: typeof SESSION_REVOCATION_AUTHORITY;
  revocationBoundAtMs: number;
  /** Version 2 separates the internal OP session key from every RP-facing OIDC sid. */
  sessionClientNamespaceVersion?: number;
  data?: SessionData;
}

/**
 * Additional session metadata
 */
export interface SessionData {
  amr?: string[]; // Authentication Methods References
  acr?: string; // Authentication Context Class Reference
  /** Methods in amr whose possession was not proven (a passkey just registered): no AAL counts them. */
  unverified_amr?: string[];
  /** The acr (or SAML AuthnContextClassRef) an external or SAML IdP gave for this login. */
  upstream_acr?: string;
  /** When the authentication was proven (milliseconds), where it was before the session was made. */
  proven_at?: number;
  /**
   * The method a re-authentication takes from this session and when it was proven (milliseconds),
   * as one pair, where that differs from the oldest proof (proven_at): a later re-authentication
   * by one method, or a verified new upstream login.
   */
  reauth_proven_amr?: string[];
  reauth_proven_at?: number;
  deviceName?: string;
  ipAddress?: string;
  userAgent?: string;
  /** ISO 3166-1 alpha-2 country captured from trusted edge metadata, when available */
  countryCode?: string;

  // Anonymous authentication (architecture-decisions.md §17)
  /** Whether this session belongs to an anonymous user */
  is_guest_session?: boolean;
  /** Whether the anonymous user can upgrade to registered */
  upgrade_eligible?: boolean;
  /** Device ID hash for anonymous sessions (for re-identification) */
  guest_resume_credential_hash?: string;

  [key: string]: unknown;
}

/**
 * Session creation request
 */
/**
 * How a new session gets its grant bound.
 * - `derived` (Tier 1): the session carries its source's bound (`boundAtMs`, from a proof
 *   artifact or a source session) exactly; it is registered in exact mode and never raised. An
 *   epoch at or past it refuses the creation (`session_bound_refused`).
 * - `unchanged` (Tier 2): today's behaviour, registered at the storage instant
 *   (`max(now, revokedAfterMs + 1)`). `path` names the caller for diagnostics.
 * Absent (a caller that predates the contract): as `unchanged`.
 */
export type SessionBoundInput =
  | { kind: 'derived'; boundAtMs: number; source: 'artifact' | 'session' }
  | { kind: 'unchanged'; path: string };

/** The bound contract a `createSessionRpc` response proves; previous code returns none. */
export const SESSION_BOUND_CONTRACT = 'v1' as const;

/**
 * A `createSessionRpc` result: the session and the bound contract it was created under. The
 * contract is optional in the type: a store that predates it (or another runtime's store) answers
 * without it, and a derived creator then refuses.
 */
export type CreatedSession = Session & { boundContract?: typeof SESSION_BOUND_CONTRACT };

export { SESSION_BOUND_REFUSED };

const SESSION_BOUND_PATH = /^[a-z0-9][a-z0-9._:/-]{0,127}$/u;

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

export interface CreateSessionRequest {
  sessionId: string; // Required: Sharded session ID from session-helper
  tenantId: string;
  userId: string;
  ttl: number; // Time to live in seconds
  data?: SessionData;
}

/**
 * Session response (without sensitive data)
 */
export interface SessionResponse {
  id: string;
  tenantId?: string;
  userId: string;
  accountId: string;
  expiresAt: number;
  createdAt: number;
  data?: SessionData; // Include session data for OIDC conformance (authTime etc.)
}

/** Conditions under which a session data update is written (otherwise the session is returned as is). */
export interface SessionDataUpdateOptions {
  /** Only while the session is a guest session. */
  onlyIfGuestSession?: boolean;
  /** Only while each of these fields still holds this value (absent: undefined). */
  ifDataMatches?: Partial<SessionData>;
}

function sessionDataMatches(
  data: SessionData | undefined,
  expected: Partial<SessionData>
): boolean {
  return Object.entries(expected).every(
    ([field, value]) => JSON.stringify(data?.[field]) === JSON.stringify(value)
  );
}

/**
 * Whether two copies are the same session binding: the same user, account and revocation
 * registration. A session deleted and created again, or rebound to another user, is not.
 */
function sameRevocationBinding(a: Session, b: Session): boolean {
  return (
    a.id === b.id &&
    a.tenantId === b.tenantId &&
    a.userId === b.userId &&
    a.accountId === b.accountId &&
    a.revocationAuthority === b.revocationAuthority &&
    a.revocationBoundAtMs === b.revocationBoundAtMs &&
    a.sessionClientNamespaceVersion === b.sessionClientNamespaceVersion
  );
}

/**
 * Storage key prefix for sessions
 */
const SESSION_KEY_PREFIX = 'session:';
const SESSION_STORE_TENANT_CONTEXT_KEY = 'meta:tenant-context';
const SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
export const SESSION_CLIENT_NAMESPACE_VERSION = 2;

/**
 * SessionStore Durable Object
 *
 * Provides distributed session storage with strong consistency guarantees.
 * Uses individual key storage for O(1) operations.
 *
 * RPC Support:
 * - Extends DurableObject base class for RPC method exposure
 * - RPC methods have 'Rpc' suffix (e.g., getSessionRpc)
 * - fetch() handler is maintained for backward compatibility and debugging
 */
export class SessionStore extends DurableObject<Env> {
  private sessionCache: Map<string, Session> = new Map();
  // Extensions in progress, per session: the next one waits for the last (extendSession).
  private sessionExtensions: Map<string, Promise<Session | null>> = new Map();
  /** Rebinds in progress, per session: one at a time, so none undoes another's index entry. */
  private sessionRebinds = new Map<string, Promise<unknown>>();
  private actorCtx: ActorContext;
  private tenantId: string | null = null;
  private lifecycleGateReader: AccountLifecycleGateReader | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.actorCtx = new CloudflareActorContext(ctx);

    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + SESSION_CLEANUP_INTERVAL_MS);
      }
    });
  }

  // ==========================================
  // RPC Methods (public, with 'Rpc' suffix)
  // ==========================================

  /**
   * RPC: Get session by ID
   */
  async getSessionRpc(sessionId: string): Promise<Session | null> {
    return this.getSession(sessionId);
  }

  /**
   * RPC: Create new session
   */
  async createSessionRpc(
    sessionId: string,
    userId: string,
    ttl: number,
    data: SessionData | undefined,
    tenantId: string,
    bound?: SessionBoundInput
  ): Promise<CreatedSession> {
    const session = await this.createSession(sessionId, userId, ttl, data, tenantId, bound);
    return { ...session, boundContract: SESSION_BOUND_CONTRACT };
  }

  /**
   * RPC: Invalidate session immediately
   */
  async invalidateSessionRpc(sessionId: string): Promise<boolean> {
    return this.invalidateSession(sessionId);
  }

  /**
   * RPC: Batch invalidate multiple sessions
   */
  async invalidateSessionsBatchRpc(
    sessionIds: string[]
  ): Promise<{ deleted: number; failed: string[] }> {
    return this.invalidateSessionsBatch(sessionIds);
  }

  /**
   * RPC: List all active sessions for a user
   */
  async listUserSessionsRpc(userId: string): Promise<SessionResponse[]> {
    return this.listUserSessions(userId);
  }

  /**
   * RPC: Extend session expiration
   */
  async extendSessionRpc(
    sessionId: string,
    additionalSeconds: number,
    maxLifetimeMs?: number
  ): Promise<Session | null> {
    return this.extendSession(sessionId, additionalSeconds, maxLifetimeMs);
  }

  /**
   * RPC: Update session data (merge with existing data)
   * Used for updating session metadata without changing userId or expiration
   */
  async updateSessionDataRpc(
    sessionId: string,
    dataUpdates: Partial<SessionData>,
    options?: SessionDataUpdateOptions
  ): Promise<Session | null> {
    return this.updateSessionData(sessionId, dataUpdates, options);
  }

  /**
   * RPC: Update session user ID
   * Used when anonymous user sub changes during upgrade (preserve_sub=false)
   */
  async updateSessionUserIdRpc(sessionId: string, newUserId: string): Promise<Session | null> {
    return this.updateSessionUserId(sessionId, newUserId);
  }

  /**
   * RPC: Get status/health check
   */
  async getStatusRpc(): Promise<{
    status: string;
    sessions: number;
    cached: number;
    timestamp: number;
  }> {
    const storedSessions = await this.actorCtx.storage.list<Session>({
      prefix: SESSION_KEY_PREFIX,
    });

    return {
      status: 'ok',
      sessions: storedSessions.size,
      cached: this.sessionCache.size,
      timestamp: Date.now(),
    };
  }

  // ==========================================
  // Internal Methods (private)
  // ==========================================

  /**
   * Build storage key for a session
   */
  private buildSessionKey(sessionId: string): string {
    return `${SESSION_KEY_PREFIX}${sessionId}`;
  }

  /**
   * Cleanup expired sessions from memory and Durable Storage
   */
  private async cleanupExpiredSessions(): Promise<void> {
    const now = Date.now();
    let cleanedSessions = 0;

    // Clean memory cache
    for (const [sessionId, session] of this.sessionCache.entries()) {
      if (session.expiresAt <= now) {
        this.sessionCache.delete(sessionId);
        // Delete from Durable Storage
        await this.actorCtx.storage.delete(this.buildSessionKey(sessionId));
        cleanedSessions++;
      }
    }

    // Also scan storage for expired sessions not in cache
    const storedSessions = await this.actorCtx.storage.list<Session>({
      prefix: SESSION_KEY_PREFIX,
    });

    for (const [key, session] of storedSessions) {
      if (session.expiresAt <= now) {
        await this.actorCtx.storage.delete(key);
        cleanedSessions++;
      }
    }

    if (cleanedSessions > 0) {
      log.info('Cleaned up expired sessions', { sessions: cleanedSessions });
    }
  }

  async alarm(): Promise<void> {
    await this.cleanupExpiredSessions();
    await this.ctx.storage.setAlarm(Date.now() + SESSION_CLEANUP_INTERVAL_MS);
  }

  /**
   * Check if session is expired
   */
  private isExpired(session: Session): boolean {
    return session.expiresAt <= Date.now();
  }

  private requireTenantId(tenantId: string | undefined, context: string): string {
    const normalized = tenantId?.trim();
    if (!normalized) {
      throw new Error(`${context} requires tenantId`);
    }
    return normalized;
  }

  private async setTenantContext(tenantId: string): Promise<void> {
    const normalizedTenantId = this.requireTenantId(tenantId, 'SessionStore tenant context');
    const currentTenantId = await this.ensureTenantContext();
    if (currentTenantId && currentTenantId !== normalizedTenantId) {
      throw new Error('SessionStore tenant context mismatch');
    }
    if (this.tenantId === normalizedTenantId) {
      return;
    }
    this.tenantId = normalizedTenantId;
    await this.actorCtx.storage.put(SESSION_STORE_TENANT_CONTEXT_KEY, normalizedTenantId);
  }

  private async ensureTenantContext(): Promise<string | undefined> {
    if (this.tenantId) {
      return this.tenantId;
    }

    const stored = await this.actorCtx.storage.get<string>(SESSION_STORE_TENANT_CONTEXT_KEY);
    if (stored) {
      this.tenantId = stored;
      return stored;
    }

    return undefined;
  }

  /** The Core side of the session lifecycle gate (account-lifecycle/gate-reader.ts). */
  private lifecycleGate(): AccountLifecycleGateReader {
    this.lifecycleGateReader ??= createCoreAccountLifecycleGateReader({
      resolveCore: (tenantId, accountId) =>
        resolveAccountCoreForLifecycleGate(this.env, { tenantId, accountId }),
    });
    return this.lifecycleGateReader;
  }

  /**
   * The session lifecycle gate for a stored session: `deny_auth` when the account's
   * authentication state refuses it (the session is then dropped), `deny_core` when only Core
   * refuses it so far (kept; the gate only decides, the lifecycle service settles). Throws
   * `account_lifecycle_unavailable` when Core cannot be read.
   */
  private async lifecycleVerdict(session: Session): Promise<'allow' | 'deny_auth' | 'deny_core'> {
    const tenantId = this.requireTenantId(session.tenantId, 'Session revocation validation');
    return admitByAccountLifecycle({
      gate: this.lifecycleGate(),
      tenantId,
      userId: session.userId,
      authDenies: () => this.isRevokedByUserEpoch(session),
    });
  }

  /**
   * Refuses a new session binding for `userId` (create, rebind) unless the authentication state
   * and Core both allow the account. Read before the session index registration.
   */
  private async assertAccountAdmitsNewSession(tenantId: string, userId: string): Promise<void> {
    const authDenies = async () => {
      let state: { revokedAfterMs: number | null; lifecycle: string | null };
      try {
        state = await getSessionRevocationStore(
          this.env,
          tenantId,
          userId
        ).getSessionValidationStateRpc(tenantId, userId, `account:${userId}`);
      } catch (error) {
        log.error('Session revocation store lookup error', {}, error as Error);
        throw new Error('session_revocation_store_unavailable');
      }
      return state.lifecycle !== null && state.lifecycle !== 'active';
    };
    const verdict = await admitByAccountLifecycle({
      gate: this.lifecycleGate(),
      tenantId,
      userId,
      authDenies,
    });
    if (verdict !== 'allow') throw new Error('account_authentication_not_allowed');
  }

  private async isRevokedByUserEpoch(session: Session): Promise<boolean> {
    const tenantId = this.requireTenantId(session.tenantId, 'Session revocation validation');
    if (session.accountId !== `account:${session.userId}`) {
      throw new Error('session_revocation_binding_invalid');
    }
    if (
      session.revocationAuthority !== SESSION_REVOCATION_AUTHORITY ||
      !Number.isSafeInteger(session.revocationBoundAtMs) ||
      session.revocationBoundAtMs < 1
    ) {
      throw new Error('session_revocation_binding_invalid');
    }

    let state: { revokedAfterMs: number | null; lifecycle: string | null };
    try {
      state = await getSessionRevocationStore(
        this.env,
        tenantId,
        session.userId
      ).getSessionValidationStateRpc(tenantId, session.userId, session.accountId);
    } catch (error) {
      log.error('Session revocation store lookup error', {}, error as Error);
      throw new Error('session_revocation_store_unavailable');
    }

    if (state.lifecycle !== null && state.lifecycle !== 'active') return true;
    return state.revokedAfterMs !== null && session.revocationBoundAtMs <= state.revokedAfterMs;
  }

  private async dropRevokedSession(session: Session): Promise<void> {
    this.sessionCache.delete(session.id);
    await this.actorCtx.storage.delete(this.buildSessionKey(session.id));
  }

  private async dropLegacySessionClientNamespace(session: Session): Promise<void> {
    await this.dropRevokedSession(session);
    this.unregisterSessionIndex(session);
  }

  private usesCurrentSessionClientNamespace(session: Session): boolean {
    return session.sessionClientNamespaceVersion === SESSION_CLIENT_NAMESPACE_VERSION;
  }

  private async persistSession(session: Session): Promise<void> {
    await this.actorCtx.storage.put(this.buildSessionKey(session.id), session);
  }

  private unregisterSessionIndex(session: Session): void {
    const tenantId = this.requireTenantId(session.tenantId, 'Session index removal');
    this.ctx.waitUntil(
      getSessionRevocationStore(this.env, tenantId, session.userId)
        .unregisterSessionRpc(tenantId, session.userId, session.accountId, session.id)
        .catch((error) => {
          log.warn('Failed to remove asynchronous session index entry', {
            error: error instanceof Error ? error.message : 'unknown_error',
          });
        })
    );
  }

  private async validateStoredSessionBinding(sessionId: string, session: Session): Promise<void> {
    const tenantId = await this.ensureTenantContext();
    if (!tenantId || session.id !== sessionId || session.tenantId !== tenantId) {
      throw new Error('session_storage_binding_invalid');
    }
  }

  /**
   * Get session by ID (cache → Durable Object storage)
   *
   * The revocation check awaits another Durable Object, and an invalidation of this session can
   * run meanwhile. A copy read before that await is therefore never put back: the cache is filled
   * only from storage re-read without interleaving, and a cached copy is returned only while it
   * is still the cached one.
   */
  async getSession(sessionId: string): Promise<Session | null> {
    // 1. Check in-memory cache (hot)
    const cached = this.sessionCache.get(sessionId);
    if (cached) {
      if (!(await this.admitSession(sessionId, cached))) return null;
      if (this.sessionCache.get(sessionId) === cached) return cached;
      // Invalidated, evicted or replaced meanwhile: decide from storage.
    }

    // 2. Check Durable Storage
    const key = this.buildSessionKey(sessionId);
    const storedSession = await this.actorCtx.storage.get<Session>(key);
    if (!storedSession) return null;
    if (!(await this.admitSession(sessionId, storedSession))) return null;
    return this.actorCtx.blockConcurrencyWhile(async () => {
      const current = await this.actorCtx.storage.get<Session>(key);
      if (!current || !sameRevocationBinding(current, storedSession) || this.isExpired(current)) {
        this.sessionCache.delete(sessionId);
        return null;
      }
      // Promote to cache
      this.sessionCache.set(sessionId, current);
      return current;
    });
  }

  /**
   * Whether a session read from the cache or storage may be used: bound to this store, in the
   * current client namespace, not revoked for its user, and not expired. Drops it otherwise.
   */
  private async admitSession(sessionId: string, session: Session): Promise<boolean> {
    await this.validateStoredSessionBinding(sessionId, session);
    if (!this.usesCurrentSessionClientNamespace(session)) {
      await this.dropLegacySessionClientNamespace(session);
      return false;
    }
    if (this.isExpired(session)) {
      // Cleanup expired session
      this.sessionCache.delete(sessionId);
      await this.actorCtx.storage.delete(this.buildSessionKey(sessionId));
      return false;
    }
    const verdict = await this.lifecycleVerdict(session);
    if (verdict === 'deny_auth') {
      await this.dropRevokedSession(session);
      return false;
    }
    // Core alone refuses so far: refused, but kept (the authentication state catches up).
    return verdict === 'allow';
  }

  /**
   * Create new session
   * Session ID must be provided by the caller (generated via session-helper)
   */
  async createSession(
    sessionId: string,
    userId: string,
    ttl: number,
    data: SessionData | undefined,
    tenantId: string,
    bound?: SessionBoundInput
  ): Promise<Session> {
    const boundInput = validateSessionBoundInput(bound);
    if (!boundInput) log.info('session_bound_input_absent');
    const resolvedTenantId = this.requireTenantId(tenantId, 'Session creation');
    await this.setTenantContext(resolvedTenantId);

    await this.assertAccountAdmitsNewSession(resolvedTenantId, userId);
    const accountId = `account:${userId}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + ttl * 1000;
    const revocationStore = getSessionRevocationStore(this.env, resolvedTenantId, userId);
    const derived = boundInput?.kind === 'derived' ? boundInput : null;
    const metadata = {
      ipAddress: data?.ipAddress,
      userAgent: data?.userAgent,
    };
    // `createdAt` and `expiresAt` stay the storage instant; only the bound input differs.
    const registration = derived
      ? await revocationStore.registerSessionRpc(
          resolvedTenantId,
          userId,
          accountId,
          derived.boundAtMs,
          sessionId,
          expiresAt,
          metadata,
          { mode: 'exact' }
        )
      : await revocationStore.registerSessionRpc(
          resolvedTenantId,
          userId,
          accountId,
          createdAt,
          sessionId,
          expiresAt,
          metadata
        );
    // A revocation store that predates exact mode applies `max`: a different bound means an
    // epoch reached the requested one. Withdraw the registration and refuse.
    if (derived && registration.revocationBoundAtMs !== derived.boundAtMs) {
      await this.compensateRegistration(revocationStore, resolvedTenantId, userId, sessionId);
      throw new Error(SESSION_BOUND_REFUSED);
    }
    const session: Session = {
      id: sessionId,
      tenantId: resolvedTenantId,
      userId,
      accountId,
      expiresAt,
      createdAt,
      revocationAuthority: SESSION_REVOCATION_AUTHORITY,
      revocationBoundAtMs: registration.revocationBoundAtMs,
      sessionClientNamespaceVersion: SESSION_CLIENT_NAMESPACE_VERSION,
      data,
    };

    // Promote only after the authoritative actor storage write succeeds. If that write fails,
    // compensate the cross-DO index registration so a nonexistent session is not listed.
    try {
      await this.persistSession(session);
    } catch (error) {
      await this.compensateRegistration(revocationStore, resolvedTenantId, userId, sessionId);
      throw new Error('session_storage_write_failed', { cause: error });
    }
    this.sessionCache.set(sessionId, session);

    return session;
  }

  private async compensateRegistration(
    revocationStore: ReturnType<typeof getSessionRevocationStore>,
    tenantId: string,
    userId: string,
    sessionId: string
  ): Promise<void> {
    try {
      await revocationStore.unregisterSessionRpc(tenantId, userId, `account:${userId}`, sessionId);
    } catch (cleanupError) {
      log.warn('Failed to compensate session index registration', {
        error: cleanupError instanceof Error ? cleanupError.message : 'unknown_error',
      });
    }
  }

  /**
   * Invalidate session immediately
   *
   * Durable Object storage is authoritative, so deletion cannot be undone by a D1 fallback.
   */
  async invalidateSession(sessionId: string): Promise<boolean> {
    const storageKey = this.buildSessionKey(sessionId);
    const session =
      this.sessionCache.get(sessionId) ?? (await this.actorCtx.storage.get<Session>(storageKey));
    const hadSession = Boolean(session);
    this.sessionCache.delete(sessionId);
    await this.actorCtx.storage.delete(storageKey);
    if (session) this.unregisterSessionIndex(session);
    return hadSession;
  }

  /**
   * Batch invalidate multiple sessions
   * Optimized for admin operations (e.g., delete all user sessions)
   *
   * Uses chunking to keep each storage operation bounded.
   */
  async invalidateSessionsBatch(
    sessionIds: string[]
  ): Promise<{ deleted: number; failed: string[] }> {
    const MAX_BATCH_SIZE = 1000;
    const failed: string[] = [];
    let deleted = 0;

    // Process in chunks to prevent timeout on large batches
    for (let i = 0; i < sessionIds.length; i += MAX_BATCH_SIZE) {
      const chunk = sessionIds.slice(i, i + MAX_BATCH_SIZE);
      const storageKeysToDelete: string[] = [];
      const sessionsToUnregister: Session[] = [];

      // Process each session in chunk - remove from cache and collect storage keys
      for (const sessionId of chunk) {
        const stored =
          this.sessionCache.get(sessionId) ??
          (await this.actorCtx.storage.get<Session>(this.buildSessionKey(sessionId)));
        if (stored) sessionsToUnregister.push(stored);
        // Remove from memory cache
        this.sessionCache.delete(sessionId);
        // Collect storage keys for batch delete
        storageKeysToDelete.push(this.buildSessionKey(sessionId));
      }

      // Batch delete from Durable Storage - delete() is idempotent
      try {
        if (storageKeysToDelete.length > 0) {
          await this.actorCtx.storage.deleteMany(storageKeysToDelete);
        }
        deleted += chunk.length;
        for (const session of sessionsToUnregister) this.unregisterSessionIndex(session);
      } catch (error) {
        log.error('Failed to delete chunk', { chunkIndex: i }, error as Error);
        failed.push(...chunk);
        continue;
      }
    }

    return {
      deleted,
      failed,
    };
  }

  /**
   * List all active sessions for a user
   * Note: In sharded mode, this only returns sessions in this shard
   */
  async listUserSessions(userId: string): Promise<SessionResponse[]> {
    const sessions: SessionResponse[] = [];
    const now = Date.now();

    // 1. Get from Durable Storage (individual keys)
    const storedSessions = await this.actorCtx.storage.list<Session>({
      prefix: SESSION_KEY_PREFIX,
    });

    for (const [, session] of storedSessions) {
      await this.validateStoredSessionBinding(session.id, session);
      if (!this.usesCurrentSessionClientNamespace(session)) {
        await this.dropLegacySessionClientNamespace(session);
        continue;
      }
      if (
        session.userId === userId &&
        session.expiresAt > now &&
        (await this.lifecycleVerdict(session)) === 'allow'
      ) {
        sessions.push({
          id: session.id,
          tenantId: session.tenantId,
          userId: session.userId,
          accountId: session.accountId,
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
        });
      }
    }

    return sessions;
  }

  /**
   * Extend session expiration (Active TTL): to `additionalSeconds` from now, but never past its
   * creation plus `maxLifetimeMs` (session.max_ttl). An extension never shortens a session: one
   * made under a longer limit keeps its expiry and is not extended. Null when the session is gone.
   * Extensions of a session run one at a time, each from the expiry the previous one left.
   */
  async extendSession(
    sessionId: string,
    additionalSeconds: number,
    maxLifetimeMs?: number
  ): Promise<Session | null> {
    const previous = this.sessionExtensions.get(sessionId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.extendSessionNow(sessionId, additionalSeconds, maxLifetimeMs));
    this.sessionExtensions.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.sessionExtensions.get(sessionId) === run) this.sessionExtensions.delete(sessionId);
    }
  }

  private async extendSessionNow(
    sessionId: string,
    additionalSeconds: number,
    maxLifetimeMs?: number
  ): Promise<Session | null> {
    const current = await this.getSession(sessionId);
    if (!current) {
      return null;
    }

    const requested = Date.now() + additionalSeconds * 1000;
    const expiresAt =
      maxLifetimeMs === undefined
        ? requested
        : Math.min(requested, current.createdAt + maxLifetimeMs);
    if (expiresAt <= current.expiresAt) return current;
    const session = { ...current, expiresAt };
    const tenantId = this.requireTenantId(current.tenantId, 'Session extension');
    let indexUpdated: boolean;
    try {
      indexUpdated = await getSessionRevocationStore(
        this.env,
        tenantId,
        current.userId
      ).updateSessionExpirationRpc(
        tenantId,
        current.userId,
        current.accountId,
        current.id,
        session.expiresAt
      );
    } catch (error) {
      log.error('Session index expiration update failed', {}, error as Error);
      throw new Error('session_revocation_store_unavailable');
    }
    if (!indexUpdated) throw new Error('session_revocation_index_missing');
    // The index update awaited another actor: write only if the session is still the one read.
    return this.actorCtx.blockConcurrencyWhile(async () => {
      const stored = await this.actorCtx.storage.get<Session>(this.buildSessionKey(sessionId));
      if (!stored || !sameRevocationBinding(stored, current) || this.isExpired(stored)) {
        this.sessionCache.delete(sessionId);
        return null;
      }
      const extended = { ...stored, expiresAt: session.expiresAt };
      await this.persistSession(extended);
      this.sessionCache.set(sessionId, extended);
      return extended;
    });
  }

  /**
   * Update session data (merge with existing data)
   * Used for updating session metadata without changing userId or expiration
   */
  async updateSessionData(
    sessionId: string,
    dataUpdates: Partial<SessionData>,
    options?: SessionDataUpdateOptions
  ): Promise<Session | null> {
    if (!(await this.getSession(sessionId))) return null;
    // Validation can await another actor. Re-read authoritative data in a storage-only
    // critical section so stale updates cannot replace a newer login or revive a session.
    return this.actorCtx.blockConcurrencyWhile(async () => {
      const key = this.buildSessionKey(sessionId);
      const current = await this.actorCtx.storage.get<Session>(key);
      if (!current || current.expiresAt <= Date.now()) {
        this.sessionCache.delete(sessionId);
        return null;
      }
      if (
        (options?.onlyIfGuestSession && current.data?.is_guest_session !== true) ||
        (options?.ifDataMatches && !sessionDataMatches(current.data, options.ifDataMatches))
      ) {
        this.sessionCache.set(sessionId, current);
        return current;
      }
      const updated = { ...current, data: { ...current.data, ...dataUpdates } };
      await this.actorCtx.storage.put(key, updated);
      this.sessionCache.set(sessionId, updated);
      return updated;
    });
  }

  /**
   * Update session user ID
   * Used when anonymous user sub changes during upgrade (preserve_sub=false)
   *
   * Rebinds of one session run one after another: a rebind that found the session changed
   * withdraws its index registration, which must not be the one a concurrent rebind kept.
   */
  async updateSessionUserId(sessionId: string, newUserId: string): Promise<Session | null> {
    const previous = this.sessionRebinds.get(sessionId) ?? Promise.resolve();
    const run = previous.then(() => this.rebindSessionUser(sessionId, newUserId));
    const settled = run.catch(() => undefined);
    this.sessionRebinds.set(sessionId, settled);
    try {
      return await run;
    } finally {
      if (this.sessionRebinds.get(sessionId) === settled) this.sessionRebinds.delete(sessionId);
    }
  }

  private async rebindSessionUser(sessionId: string, newUserId: string): Promise<Session | null> {
    const current = await this.getSession(sessionId);
    if (!current) {
      return null;
    }
    // Already bound to this user (a repeated rebind): nothing to register or withdraw.
    if (current.userId === newUserId) return current;

    const accountId = `account:${newUserId}`;
    const tenantId = this.requireTenantId(current.tenantId, 'Session user update');
    await this.assertAccountAdmitsNewSession(tenantId, newUserId);
    const revocationStore = getSessionRevocationStore(this.env, tenantId, newUserId);
    // The session keeps its bound (exact mode): a rebind never raises it.
    const registration = await revocationStore.registerSessionRpc(
      tenantId,
      newUserId,
      accountId,
      current.revocationBoundAtMs,
      sessionId,
      current.expiresAt,
      {
        ipAddress: current.data?.ipAddress,
        userAgent: current.data?.userAgent,
      },
      { mode: 'exact' }
    );
    const compensate = async (): Promise<void> => {
      try {
        await revocationStore.unregisterSessionRpc(tenantId, newUserId, accountId, sessionId);
      } catch (cleanupError) {
        log.warn('Failed to compensate updated session index registration', {
          error: cleanupError instanceof Error ? cleanupError.message : 'unknown_error',
        });
      }
    };
    // A revocation store that predates exact mode applies `max`: an epoch reached the bound.
    if (registration.revocationBoundAtMs !== current.revocationBoundAtMs) {
      await compensate();
      throw new Error(SESSION_BOUND_REFUSED);
    }
    // The registration awaited another actor: rebind only if the session is still the one read.
    const outcome = await this.actorCtx.blockConcurrencyWhile(async () => {
      const stored = await this.actorCtx.storage.get<Session>(this.buildSessionKey(sessionId));
      if (!stored || !sameRevocationBinding(stored, current) || this.isExpired(stored)) {
        this.sessionCache.delete(sessionId);
        return null;
      }
      const rebound = {
        ...stored,
        userId: newUserId,
        accountId,
        revocationAuthority: SESSION_REVOCATION_AUTHORITY,
        revocationBoundAtMs: registration.revocationBoundAtMs,
      };
      try {
        await this.persistSession(rebound);
      } catch (error) {
        return { error };
      }
      this.sessionCache.set(sessionId, rebound);
      return { rebound };
    });
    if (!outcome) {
      await compensate();
      return null;
    }
    if ('error' in outcome) {
      await compensate();
      throw new Error('session_storage_write_failed', { cause: outcome.error });
    }
    this.unregisterSessionIndex(current);

    log.info('Updated session user binding');

    return outcome.rebound;
  }

  /**
   * Sanitize session data for HTTP response (remove sensitive data)
   * Note: data field is included for OIDC conformance (authTime consistency)
   */
  private sanitizeSession(session: Session): SessionResponse {
    return {
      id: session.id,
      tenantId: session.tenantId,
      userId: session.userId,
      accountId: session.accountId,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
      data: session.data, // Include data for OIDC conformance (prompt=none authTime consistency)
    };
  }

  /**
   * Handle HTTP requests to the SessionStore Durable Object
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // GET /session/:id - Get session by ID
      if (path.startsWith('/session/') && request.method === 'GET') {
        const sessionId = path.substring(9); // Remove '/session/'
        const session = await this.getSession(sessionId);

        if (!session) {
          return new Response(JSON.stringify({ error: 'Session not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        return new Response(JSON.stringify(this.sanitizeSession(session)), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /session - Create new session
      if (path === '/session' && request.method === 'POST') {
        const body = await request.json<Partial<CreateSessionRequest> & { bound?: unknown }>();

        // No derived creator uses HTTP: its response carries no bound contract.
        if (
          body.bound !== undefined &&
          (body.bound === null ||
            typeof body.bound !== 'object' ||
            (body.bound as { kind?: unknown }).kind !== 'unchanged')
        ) {
          return new Response(
            JSON.stringify({ error: 'session_bound_input_unsupported_over_http' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        if (!body.sessionId || !body.userId || !body.ttl || !body.tenantId) {
          return new Response(
            JSON.stringify({ error: 'Missing required fields: sessionId, userId, ttl, tenantId' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const session = await this.createSession(
          body.sessionId,
          body.userId,
          body.ttl,
          body.data,
          body.tenantId,
          body.bound as SessionBoundInput | undefined
        );

        return new Response(JSON.stringify(this.sanitizeSession(session)), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // DELETE /session/:id - Invalidate session
      if (path.startsWith('/session/') && request.method === 'DELETE') {
        const sessionId = path.substring(9);
        const deleted = await this.invalidateSession(sessionId);

        return new Response(
          JSON.stringify({
            success: true,
            deleted: deleted ? sessionId : null,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      // POST /sessions/batch-delete - Batch invalidate multiple sessions
      if (path === '/sessions/batch-delete' && request.method === 'POST') {
        const body = await request.json<{ sessionIds?: string[] }>();

        if (!body.sessionIds || !Array.isArray(body.sessionIds)) {
          return new Response(
            JSON.stringify({ error: 'Missing required field: sessionIds (array)' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const result = await this.invalidateSessionsBatch(body.sessionIds);

        return new Response(
          JSON.stringify({
            success: true,
            deleted: result.deleted,
            failed: result.failed.length,
            failedIds: result.failed,
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      // GET /sessions/user/:userId - List all sessions for user
      if (path.startsWith('/sessions/user/') && request.method === 'GET') {
        const userId = path.substring(15); // Remove '/sessions/user/'
        const sessions = await this.listUserSessions(userId);

        return new Response(JSON.stringify({ sessions }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /session/:id/extend - Extend session expiration
      if (path.match(/^\/session\/[^/]+\/extend$/) && request.method === 'POST') {
        const sessionId = path.split('/')[2];
        const body = await request.json<{ seconds?: number }>();

        if (!body.seconds || body.seconds <= 0) {
          return new Response(JSON.stringify({ error: 'Invalid seconds value' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const session = await this.extendSession(sessionId, body.seconds);

        if (!session) {
          return new Response(JSON.stringify({ error: 'Session not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        return new Response(JSON.stringify(this.sanitizeSession(session)), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // GET /status - Health check and stats
      if (path === '/status' && request.method === 'GET') {
        // Count sessions in storage
        const storedSessions = await this.actorCtx.storage.list<Session>({
          prefix: SESSION_KEY_PREFIX,
        });

        return new Response(
          JSON.stringify({
            status: 'ok',
            sessions: storedSessions.size,
            cached: this.sessionCache.size,
            timestamp: Date.now(),
          }),
          {
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      return new Response('Not Found', { status: 404 });
    } catch (error) {
      log.error('Request error', {}, error as Error);
      return new Response(
        JSON.stringify({
          error: 'Internal Server Error',
          // SECURITY: Do not expose internal error details in response
          message: 'An error occurred while processing the session',
        }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
  }
}
