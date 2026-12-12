/**
 * DID Document Cache Repository
 *
 * Repository for caching resolved DID documents.
 * Reduces external DID resolution calls and improves performance.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { getCurrentTimestamp } from '../base';

/**
 * DID Document Cache entity
 */
export interface DIDDocumentCache {
  did: string;
  document: string; // JSON
  resolved_at: number;
  expires_at: number;
}

const DID_DOCUMENT_CACHE_SCOPE_ID = '__global__';
const DID_DOCUMENT_CACHE_NAMESPACE = 'did_document_cache';

interface DIDDocumentCacheCoordinationRow {
  state_key?: string;
  value_json: string | null;
  expires_at: number | string | null;
  updated_at?: number | string | null;
}

function parseCachedDocumentPayload(
  valueJson: string | null,
  fallbackUpdatedAt?: number | string | null
): { document: Record<string, unknown>; resolved_at: number } | null {
  if (!valueJson) return null;
  try {
    const parsed = JSON.parse(valueJson) as {
      document?: unknown;
      resolved_at?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    let doc: Record<string, unknown> | null = null;
    if (typeof parsed.document === 'string') {
      const inner = JSON.parse(parsed.document) as unknown;
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        doc = inner as Record<string, unknown>;
      }
    } else if (
      parsed.document &&
      typeof parsed.document === 'object' &&
      !Array.isArray(parsed.document)
    ) {
      doc = parsed.document as Record<string, unknown>;
    }
    if (!doc) return null;
    const resolvedAt =
      typeof parsed.resolved_at === 'number' ? parsed.resolved_at : Number(fallbackUpdatedAt ?? 0);
    return { document: doc, resolved_at: Number.isFinite(resolvedAt) ? resolvedAt : 0 };
  } catch {
    return null;
  }
}

/**
 * DID Document Cache Repository
 *
 * Stored in `core_coordination_state` (`scope_id = '__global__'`,
 * `namespace = 'did_document_cache'`, `state_key = did`).
 */
export class DIDDocumentCacheRepository {
  protected readonly adapter: DatabaseAdapter;
  protected readonly tableName = 'core_coordination_state';

  constructor(adapter: DatabaseAdapter) {
    this.adapter = adapter;
  }

  /**
   * Get a cached DID document if it exists and is not expired
   */
  async getValidCache(did: string): Promise<{
    document: Record<string, unknown>;
    metadata: { retrieved: number; cached: boolean };
  } | null> {
    const now = getCurrentTimestamp();
    const row = await this.adapter.queryOne<DIDDocumentCacheCoordinationRow>(
      `SELECT value_json, expires_at, updated_at
       FROM core_coordination_state
       WHERE scope_id = ? AND namespace = ? AND state_key = ? AND expires_at > ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE, did, now]
    );

    if (!row) {
      return null;
    }

    const payload = parseCachedDocumentPayload(row.value_json, row.updated_at);
    if (!payload) {
      return null;
    }

    return {
      document: payload.document,
      metadata: {
        retrieved: payload.resolved_at,
        cached: true,
      },
    };
  }

  /**
   * Cache a resolved DID document
   *
   * @param did The DID being cached
   * @param document The resolved DID document
   * @param ttlSeconds Time to live in seconds (default: 1 hour)
   */
  async cacheDocument(
    did: string,
    document: Record<string, unknown>,
    ttlSeconds: number = 3600
  ): Promise<void> {
    const now = getCurrentTimestamp();
    const expiresAt = now + ttlSeconds * 1000;
    const valueJson = JSON.stringify({ document, resolved_at: now });
    await this.adapter.execute(
      `INSERT INTO core_coordination_state (
         scope_id, namespace, state_key, value_json, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
         value_json = excluded.value_json,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      [
        DID_DOCUMENT_CACHE_SCOPE_ID,
        DID_DOCUMENT_CACHE_NAMESPACE,
        did,
        valueJson,
        expiresAt,
        now,
        now,
      ]
    );
  }

  /**
   * Invalidate a cached DID document
   */
  async invalidate(did: string): Promise<boolean> {
    const result = await this.adapter.execute(
      `DELETE FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE, did]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Clear all expired cache entries
   */
  async clearExpired(): Promise<number> {
    const now = getCurrentTimestamp();
    const result = await this.adapter.execute(
      `DELETE FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ? AND expires_at < ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE, now]
    );
    return result.rowsAffected;
  }

  /**
   * Clear all cache entries
   */
  async clearAll(): Promise<number> {
    const result = await this.adapter.execute(
      `DELETE FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE]
    );
    return result.rowsAffected;
  }

  /**
   * Get cache statistics
   */
  async getStats(): Promise<{
    total: number;
    expired: number;
    valid: number;
  }> {
    const now = getCurrentTimestamp();

    const totalResult = await this.adapter.queryOne<{ count: number | string }>(
      `SELECT COUNT(*) as count
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE]
    );

    const expiredResult = await this.adapter.queryOne<{ count: number | string }>(
      `SELECT COUNT(*) as count
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ? AND expires_at < ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE, now]
    );

    const total = Number(totalResult?.count ?? 0);
    const expired = Number(expiredResult?.count ?? 0);

    return {
      total,
      expired,
      valid: total - expired,
    };
  }

  /**
   * Check if a DID document is cached and valid
   */
  async isCached(did: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const row = await this.adapter.queryOne<{ state_key: string }>(
      `SELECT state_key
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = ? AND state_key = ? AND expires_at > ?`,
      [DID_DOCUMENT_CACHE_SCOPE_ID, DID_DOCUMENT_CACHE_NAMESPACE, did, now]
    );
    return row !== null;
  }
}
