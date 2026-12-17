/**
 * TokenRevocationStore Durable Object
 *
 * Manages revoked access token JTIs with atomic operations.
 * Replaces KV-based REVOKED_TOKENS namespace with strong consistency.
 *
 * Token Revocation Requirements:
 * - Store revoked access token JTIs
 * - Check if token is revoked (introspection, userinfo)
 * - TTL enforcement (tokens auto-expire, no need to keep them forever)
 * - Automatic cleanup of expired tokens
 *
 * Benefits over KV-based revocation:
 * - ✅ Strong consistency (no eventual consistency issues)
 * - ✅ Atomic operations (no race conditions)
 * - ✅ Automatic cleanup of expired entries
 * - ✅ Better performance (in-memory + persistent storage)
 *
 * Monotonic expiry (max-expiry-v1): a write never shortens a live marker. `expiresAt` becomes
 * max(existing, now + ttl); the first `revokedAt` is kept and the reason changes only when the
 * expiry grows. `/revoke` and `/bulk-revoke` acknowledge it with `semantics: 'max-expiry-v1'`
 * and the resulting `expiresAt` (per JTI for bulk), which previous code cannot return. The
 * guarantee for writers that still expect overwrite semantics depends on `ar-lib-core` being
 * deployed with the immediate Durable Object code update strategy (setup does this).
 */

import type { Env } from '../types/env';
import { createLogger, type Logger } from '../utils/logger';

/**
 * Revoked token record
 */
export interface RevokedTokenRecord {
  jti: string;
  revokedAt: number; // When the token was revoked
  expiresAt: number; // When the token would have expired naturally
  reason?: string; // Optional revocation reason
}

/**
 * Revoke token request
 */
export interface RevokeTokenRequest {
  jti: string;
  ttl: number; // Time to live in seconds (original token expiration time)
  reason?: string;
}

/** The acknowledged revocation semantic; old code answers without it. */
export const TOKEN_REVOCATION_SEMANTICS = 'max-expiry-v1' as const;

export interface RevokeTokenAcknowledgement {
  success: true;
  semantics: typeof TOKEN_REVOCATION_SEMANTICS;
  expiresAt: number;
}

export interface BulkRevokeTokensAcknowledgement {
  success: true;
  revoked: number;
  semantics: typeof TOKEN_REVOCATION_SEMANTICS;
  expiresAt: Record<string, number>;
}

/**
 * Persistent state stored in Durable Storage
 */
interface TokenRevocationStoreState {
  revokedTokens: Record<string, RevokedTokenRecord>;
  lastCleanup: number;
}

/**
 * TokenRevocationStore Durable Object
 *
 * Provides atomic token revocation operations.
 */
export class TokenRevocationStore {
  private state: DurableObjectState;
  private env: Env;
  private revokedTokens: Map<string, RevokedTokenRecord> = new Map();
  private cleanupInterval: number | null = null;
  private initialized: boolean = false;
  private readonly log: Logger = createLogger().module('TokenRevocationStore');

  // Configuration
  private readonly CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes
  private readonly MAX_ENTRIES = 100000; // Cleanup trigger threshold

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  /**
   * Initialize state from Durable Storage
   */
  private async initializeState(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      const stored = await this.state.storage.get<TokenRevocationStoreState>('state');

      if (stored) {
        this.revokedTokens = new Map(Object.entries(stored.revokedTokens));
        this.log.info('Restored revoked tokens from Durable Storage', {
          count: this.revokedTokens.size,
        });
      }
    } catch (error) {
      // Not initialized: an empty list would answer "not revoked" for revoked tokens. The caller
      // gets the failure and the next request tries again.
      this.log.error('Failed to initialize from Durable Storage', {}, error as Error);
      throw error;
    }

    this.initialized = true;
    this.startCleanup();
  }

  /**
   * Save current state to Durable Storage
   */
  private async saveState(): Promise<void> {
    try {
      const stateToSave: TokenRevocationStoreState = {
        revokedTokens: Object.fromEntries(this.revokedTokens),
        lastCleanup: Date.now(),
      };

      await this.state.storage.put('state', stateToSave);
    } catch (error) {
      // A revocation that was not stored must not be reported as made.
      this.log.error('Failed to save to Durable Storage', {}, error as Error);
      throw error;
    }
  }

  /**
   * Start periodic cleanup of expired revoked tokens
   */
  private startCleanup(): void {
    if (this.cleanupInterval === null) {
      this.cleanupInterval = setInterval(() => {
        void this.cleanupExpiredTokens();
      }, this.CLEANUP_INTERVAL) as unknown as number;
    }
  }

  /**
   * Cleanup expired revoked tokens
   */
  private async cleanupExpiredTokens(): Promise<void> {
    const now = Date.now();
    let cleaned = 0;

    for (const [jti, record] of this.revokedTokens.entries()) {
      if (record.expiresAt <= now) {
        this.revokedTokens.delete(jti);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      this.log.info('Cleaned up expired tokens', { count: cleaned });
      // Housekeeping only: a failure here loses no revocation (the next cleanup saves again).
      await this.saveState().catch(() => undefined);
    }
  }

  /**
   * Check if token is revoked
   */
  async isRevoked(jti: string): Promise<RevokedTokenRecord | null> {
    await this.initializeState();

    const record = this.revokedTokens.get(jti);
    if (!record) {
      return null;
    }

    // Check if expired (token expired naturally, can remove from revocation list)
    if (record.expiresAt <= Date.now()) {
      this.revokedTokens.delete(jti);
      // The answer does not depend on this save.
      await this.saveState().catch(() => undefined);
      return null;
    }

    return record;
  }

  /**
   * The marker after a write: expiry max(existing, now + ttl). An expired marker counts as absent.
   * The first `revokedAt` is kept; the reason changes only when the expiry grows.
   */
  private mergeRevocation(
    jti: string,
    now: number,
    ttlSeconds: number,
    reason: string | undefined
  ): RevokedTokenRecord {
    const requestedExpiresAt = now + ttlSeconds * 1000;
    const existing = this.revokedTokens.get(jti);
    if (!existing || existing.expiresAt <= now) {
      return { jti, revokedAt: now, expiresAt: requestedExpiresAt, reason };
    }
    if (requestedExpiresAt > existing.expiresAt) {
      return { ...existing, expiresAt: requestedExpiresAt, reason };
    }
    return existing;
  }

  /**
   * Revoke a token. Never shortens a live marker; returns the stored marker.
   */
  async revokeToken(request: RevokeTokenRequest): Promise<RevokedTokenRecord> {
    await this.initializeState();

    const record = this.mergeRevocation(request.jti, Date.now(), request.ttl, request.reason);

    this.revokedTokens.set(request.jti, record);
    await this.saveState();

    // Trigger cleanup if too many entries
    if (this.revokedTokens.size > this.MAX_ENTRIES) {
      void this.cleanupExpiredTokens();
    }
    return record;
  }

  /**
   * Bulk revoke tokens (used for authorization code reuse attack). Never shortens a live marker;
   * returns the resulting expiry per JTI.
   */
  async bulkRevokeTokens(
    jtis: string[],
    ttl: number,
    reason: string
  ): Promise<Record<string, number>> {
    await this.initializeState();

    const now = Date.now();
    const expiresAt: Record<string, number> = {};

    for (const jti of jtis) {
      const record = this.mergeRevocation(jti, now, ttl, reason);
      this.revokedTokens.set(jti, record);
      expiresAt[jti] = record.expiresAt;
    }

    if (jtis.length > 0) {
      this.log.info('Bulk revoked tokens', { count: jtis.length, reason });
      await this.saveState();

      // Trigger cleanup if too many entries
      if (this.revokedTokens.size > this.MAX_ENTRIES) {
        void this.cleanupExpiredTokens();
      }
    }
    return expiresAt;
  }

  /**
   * Delete a revoked token record (for cleanup or testing)
   */
  async deleteToken(jti: string): Promise<boolean> {
    await this.initializeState();

    const had = this.revokedTokens.has(jti);
    this.revokedTokens.delete(jti);

    if (had) {
      await this.saveState();
    }

    return had;
  }

  /**
   * Handle HTTP requests to the TokenRevocationStore Durable Object
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // GET /check?jti=xxx - Check if token is revoked
      if (path === '/check' && request.method === 'GET') {
        const jti = url.searchParams.get('jti');

        if (!jti) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing jti parameter',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const record = await this.isRevoked(jti);

        if (record) {
          return new Response(
            JSON.stringify({
              revoked: true,
              revokedAt: record.revokedAt,
              expiresAt: record.expiresAt,
              reason: record.reason,
            }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        return new Response(JSON.stringify({ revoked: false }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /revoke - Revoke a token
      if (path === '/revoke' && request.method === 'POST') {
        const body = await request.json<Partial<RevokeTokenRequest>>();

        if (!body.jti || !body.ttl) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing required fields (jti, ttl)',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const record = await this.revokeToken(body as RevokeTokenRequest);
        const acknowledgement: RevokeTokenAcknowledgement = {
          success: true,
          semantics: TOKEN_REVOCATION_SEMANTICS,
          expiresAt: record.expiresAt,
        };

        return new Response(JSON.stringify(acknowledgement), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // POST /bulk-revoke - Bulk revoke tokens
      if (path === '/bulk-revoke' && request.method === 'POST') {
        const body = await request.json<{
          jtis: string[];
          ttl: number;
          reason: string;
        }>();

        if (!body.jtis || !Array.isArray(body.jtis) || !body.ttl) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Missing required fields (jtis, ttl)',
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }

        const expiresAt = await this.bulkRevokeTokens(
          body.jtis,
          body.ttl,
          body.reason || 'Bulk revocation'
        );
        const acknowledgement: BulkRevokeTokensAcknowledgement = {
          success: true,
          revoked: body.jtis.length,
          semantics: TOKEN_REVOCATION_SEMANTICS,
          expiresAt,
        };

        return new Response(JSON.stringify(acknowledgement), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // DELETE /token/:jti - Delete revoked token record
      if (path.startsWith('/token/') && request.method === 'DELETE') {
        const jti = decodeURIComponent(path.substring(7)); // Remove '/token/'
        const deleted = await this.deleteToken(jti);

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

      // GET /health - Health check
      if (path === '/health' && request.method === 'GET') {
        const now = Date.now();
        let activeCount = 0;

        for (const record of this.revokedTokens.values()) {
          if (record.expiresAt > now) {
            activeCount++;
          }
        }

        return new Response(
          JSON.stringify({
            status: 'ok',
            revokedTokens: {
              total: this.revokedTokens.size,
              active: activeCount,
              expired: this.revokedTokens.size - activeCount,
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
