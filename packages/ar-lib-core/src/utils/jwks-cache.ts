/**
 * Hierarchical JWKS Cache Manager
 *
 * Implements 3-tier caching for JWKS (JSON Web Key Set):
 * 1. In-memory cache (fastest, per Worker isolate, per tenant)
 * 2. KV cache (shared across Workers, per tenant)
 * 3. KeyManager DO (authoritative source, per tenant)
 *
 * Features:
 * - Per-tenant isolation: all cache keys are scoped to tenantId
 * - Environment variable fallback (PUBLIC_JWK_JSON)
 * - Key rotation support with cache invalidation
 * - Configurable TTLs
 *
 * @see https://datatracker.ietf.org/doc/html/rfc7517
 */

import { importJWK, type JWK } from 'jose';
import type { Env } from '../types/env';
import type { KeyRuntimePorts } from '../types/key-runtime-ports';
import { createLogger } from './logger';
import { readKeyVersionSignal } from './tenant-keys';

const log = createLogger().module('JWKS');

/**
 * JWKS cache configuration options
 */
export interface JWKSCacheConfig {
  /** In-memory cache TTL in milliseconds (default: 5 minutes) */
  inMemoryTtlMs?: number;
  /** KV cache TTL in seconds (default: 60 seconds - shorter for key rotation) */
  kvTtlSeconds?: number;
  /**
   * Override KV cache key prefix (default: 'cache:jwks').
   * The effective KV key is `${kvCacheKey}:${tenantId}` unless explicitly overridden.
   */
  kvCacheKey?: string;
  /** Use environment variable fallback for PUBLIC_JWK_JSON (default: true) */
  useEnvFallback?: boolean;
  /** Skip the memory and KV caches and read the KeyManager (the caches are still refreshed). */
  bypassCache?: boolean;
}

/**
 * JWKS cache result with source information
 */
export interface JWKSCacheResult {
  /** Array of JWK keys */
  keys: JWK[];
  /** Source of the keys for debugging/monitoring */
  source: 'memory' | 'kv' | 'do' | 'env' | 'port';
  /**
   * True when the KeyManager could not be read, so `keys` come from a fallback (or are empty)
   * and a key missing from them may only be missing because the authoritative source failed.
   */
  unavailable?: boolean;
  /** True when the keys were served from the memory or KV cache without reading the KeyManager. */
  cached?: boolean;
}

/** The signing keys could not be read, so a key's absence does not mean the key does not exist. */
export class JwksUnavailableError extends Error {
  constructor(message = 'Signing keys are unavailable') {
    super(message);
    this.name = 'JwksUnavailableError';
  }
}

// Default configuration values
const DEFAULT_IN_MEMORY_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_KV_TTL_SECONDS = 60; // 1 minute (shorter to allow key rotation)
const DEFAULT_KV_CACHE_KEY = 'cache:jwks';
// How long a result served while the KeyManager is unreadable is reused before it is retried
const DEGRADED_TTL_MS = 10 * 1000;
// A kid the KeyManager was just confirmed not to hold is not re-checked for this long
const KID_REFRESH_COOLDOWN_MS = 30 * 1000;
const KID_REFRESH_MAX_ENTRIES = 1000;
const kidRefreshedAt = new Map<string, number>();

// Module-level per-tenant cache (per Worker isolate)
// Map key is tenantId, value is the cached JWKS entry
type JwksCacheEntry = {
  keys: JWK[];
  expiry: number;
  source: 'memory' | 'kv' | 'do' | 'env';
  version: string;
  /** Set from a fallback after a KeyManager failure; reused only for DEGRADED_TTL_MS. */
  degraded?: boolean;
};

const jwksCacheMap = new Map<string, JwksCacheEntry>();

type CachedJwksRecord = {
  keys: JWK[];
  version?: string;
};

/**
 * `KEY_RUNTIME_PORTS` path: the port returns the keys with their revision in one read and owns
 * any read caching, so the memory and KV caches here (keyed by the KV key-version signal) are not
 * used. The port is the only key source: PUBLIC_JWK_JSON does not stand in for it, so a key the
 * port no longer holds cannot verify a token. A port failure is reported as `unavailable`.
 */
async function getJwksFromPorts(
  ports: KeyRuntimePorts,
  tenantId: string
): Promise<JWKSCacheResult> {
  try {
    const { keys } = await ports.getPublicKeys({ tenantId, set: 'rsa-signing' });
    return { keys, source: 'port' };
  } catch (error) {
    log.error('Failed to get JWKS from KEY_RUNTIME_PORTS', { tenantId }, error as Error);
    return { keys: [], source: 'port', unavailable: true };
  }
}

/**
 * Get JWKS with hierarchical caching (per tenant)
 *
 * Cache hierarchy:
 * 1. In-memory cache - Fastest, per-isolate per-tenant, 5-minute TTL
 * 2. KV cache - Shared across Workers, per-tenant, 1-minute TTL
 * 3. KeyManager DO - Authoritative source, per tenant (${tenantId}-v3)
 * 4. Environment variable fallback - PUBLIC_JWK_JSON
 *
 * @param env - Cloudflare Workers environment bindings
 * @param tenantId - Tenant ID for isolation
 * @param config - Optional cache configuration
 * @returns JWKS keys and their source
 */
export async function getJwksWithCache(
  env: Env,
  tenantId: string,
  config: JWKSCacheConfig = {}
): Promise<JWKSCacheResult> {
  const {
    inMemoryTtlMs = DEFAULT_IN_MEMORY_TTL_MS,
    kvTtlSeconds = DEFAULT_KV_TTL_SECONDS,
    useEnvFallback = true,
    bypassCache = false,
  } = config;
  // Effective KV key: use explicit override, or default per-tenant key
  const kvCacheKey = config.kvCacheKey ?? `${DEFAULT_KV_CACHE_KEY}:${tenantId}`;

  if (env.KEY_RUNTIME_PORTS) {
    return getJwksFromPorts(env.KEY_RUNTIME_PORTS, tenantId);
  }

  const now = Date.now();
  const currentVersion = await readKeyVersionSignal(env, tenantId);

  // 1. Check in-memory cache (fastest path)
  const cached = jwksCacheMap.get(tenantId);
  if (!bypassCache && cached && cached.expiry > now && cached.version === currentVersion) {
    return {
      keys: cached.keys,
      source: cached.source,
      cached: true,
      ...(cached.degraded && { unavailable: true }),
    };
  }
  if (cached && cached.version !== currentVersion) {
    jwksCacheMap.delete(tenantId);
  }

  // 2. Check KV cache (shared across Worker instances)
  if (env.AUTHRIM_CONFIG && !bypassCache) {
    try {
      const kvCached = await env.AUTHRIM_CONFIG.get<JWK[] | CachedJwksRecord>(kvCacheKey, {
        type: 'json',
      });
      const kvKeys = Array.isArray(kvCached) ? kvCached : kvCached?.keys;
      const kvVersion = Array.isArray(kvCached) ? '' : (kvCached?.version ?? '');

      if (kvKeys && Array.isArray(kvKeys) && kvKeys.length > 0 && kvVersion === currentVersion) {
        // Update in-memory cache from KV
        jwksCacheMap.set(tenantId, {
          keys: kvKeys,
          expiry: now + inMemoryTtlMs,
          source: 'kv',
          version: currentVersion,
        });
        return { keys: kvKeys, source: 'kv', cached: true };
      }
    } catch {
      // KV read failed, continue to next source
    }
  }

  // 3. Fetch from KeyManager DO — per-tenant (${tenantId}-v3)
  let keyManagerFailed = false;
  if (env.KEY_MANAGER) {
    try {
      const keyManagerId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
      const keyManager = env.KEY_MANAGER.get(keyManagerId);
      const keys = await keyManager.getAllPublicKeysRpc();

      if (keys && keys.length > 0) {
        // Update in-memory cache
        jwksCacheMap.set(tenantId, {
          keys,
          expiry: now + inMemoryTtlMs,
          source: 'do',
          version: currentVersion,
        });

        // Update KV cache (fire-and-forget, non-blocking)
        if (env.AUTHRIM_CONFIG) {
          env.AUTHRIM_CONFIG.put(
            kvCacheKey,
            JSON.stringify({ keys, version: currentVersion } satisfies CachedJwksRecord),
            {
              expirationTtl: kvTtlSeconds,
            }
          ).catch(() => {
            // Ignore KV write errors - not critical
          });
        }

        return { keys, source: 'do' };
      }
    } catch (error) {
      log.error('Failed to get JWKS from KeyManager', { tenantId }, error as Error);
      keyManagerFailed = true;
      // Continue to fallback
    }
  }

  // 4. Environment variable fallback (PUBLIC_JWK_JSON)
  if (useEnvFallback && env.PUBLIC_JWK_JSON) {
    try {
      const jwk = JSON.parse(env.PUBLIC_JWK_JSON) as JWK;
      const keys = [jwk];
      if (keyManagerFailed) {
        // Reused only briefly: long enough not to send every request to a failing KeyManager, short
        // enough that a recovery is seen (and the other kids it holds are found) within seconds
        jwksCacheMap.set(tenantId, {
          keys,
          expiry: now + DEGRADED_TTL_MS,
          source: 'env',
          version: currentVersion,
          degraded: true,
        });
        return { keys, source: 'env', unavailable: true };
      }
      // Cache env fallback with shorter TTL since it's less reliable
      jwksCacheMap.set(tenantId, {
        keys,
        expiry: now + inMemoryTtlMs,
        source: 'env',
        version: currentVersion,
      });
      return { keys, source: 'env' };
    } catch {
      log.error('Failed to parse PUBLIC_JWK_JSON');
    }
  }

  // No keys available
  if (keyManagerFailed) {
    jwksCacheMap.set(tenantId, {
      keys: [],
      expiry: now + DEGRADED_TTL_MS,
      source: 'do',
      version: currentVersion,
      degraded: true,
    });
    return { keys: [], source: 'do', unavailable: true };
  }
  return { keys: [], source: 'do' };
}

/**
 * Get a specific key by kid from cached JWKS (per tenant)
 *
 * @param env - Cloudflare Workers environment bindings
 * @param tenantId - Tenant ID for isolation
 * @param kid - Key ID to search for (optional - returns first key if not specified)
 * @param config - Optional cache configuration
 * @returns JWK if found, undefined if the keys were read and none matches
 * @throws JwksUnavailableError when no key matches and the KeyManager could not be read
 */
export async function getKeyByKid(
  env: Env,
  tenantId: string,
  kid: string | undefined,
  config: JWKSCacheConfig = {}
): Promise<JWK | undefined> {
  let result = await getJwksWithCache(env, tenantId, config);
  let found = kid ? result.keys.find((k) => k.kid === kid) : result.keys[0];

  // A kid the cached keys lack may be one issued after the cache was filled (a rotation): the
  // KeyManager is the authority, so ask it before calling the key absent. Bounded per kid so
  // unknown kids cannot send every request to the KeyManager.
  if (!found && kid && result.cached && !result.unavailable) {
    const cooldownKey = `${tenantId}\u0000${kid}`;
    const last = kidRefreshedAt.get(cooldownKey);
    if (last === undefined || Date.now() - last >= KID_REFRESH_COOLDOWN_MS) {
      result = await getJwksWithCache(env, tenantId, { ...config, bypassCache: true });
      found = result.keys.find((k) => k.kid === kid);
      if (!found && !result.unavailable) {
        if (kidRefreshedAt.size >= KID_REFRESH_MAX_ENTRIES) kidRefreshedAt.clear();
        kidRefreshedAt.set(cooldownKey, Date.now());
      }
    }
  }

  if (!found && result.unavailable) {
    throw new JwksUnavailableError();
  }
  return found;
}

/**
 * Get CryptoKey for verification with caching (per tenant)
 *
 * @param env - Cloudflare Workers environment bindings
 * @param tenantId - Tenant ID for isolation
 * @param kid - Key ID to search for (optional)
 * @param algorithm - JWA algorithm (default: 'RS256')
 * @param config - Optional cache configuration
 * @returns CryptoKey for verification, undefined if key not found
 */
export async function getVerificationKey(
  env: Env,
  tenantId: string,
  kid: string | undefined,
  algorithm: string = 'RS256',
  config: JWKSCacheConfig = {}
): Promise<CryptoKey | undefined> {
  const jwk = await getKeyByKid(env, tenantId, kid, config);
  if (!jwk) return undefined;

  try {
    return (await importJWK(jwk, algorithm)) as CryptoKey;
  } catch (error) {
    log.error('Failed to import JWK', {}, error as Error);
    return undefined;
  }
}

/**
 * Fetch a public key directly from the KeyManager DO by kid (per tenant).
 *
 * Unlike getVerificationKey, this bypasses the in-memory / KV cache and
 * always goes to the authoritative source. Use this for token verification
 * where cache staleness would be a security risk.
 *
 * @param env - Cloudflare Workers environment bindings
 * @param tenantId - Tenant ID for isolation
 * @param kid - Key ID to look up
 * @returns CryptoKey if found, null otherwise
 */
export async function getPublicKeyByKid(
  env: Env,
  tenantId: string,
  kid: string
): Promise<CryptoKey | null> {
  const ports = env.KEY_RUNTIME_PORTS;
  if (!ports && !env.KEY_MANAGER) return null;

  try {
    let keys: JWK[];
    if (ports) {
      keys = await ports
        .getPublicKeys({ tenantId, set: 'rsa-signing' })
        .then((result) => result.keys)
        .catch(() => [] as JWK[]);
    } else {
      const km = env.KEY_MANAGER.get(env.KEY_MANAGER.idFromName(`${tenantId}-v3`));
      keys = await km.getAllPublicKeysRpc().catch(() => [] as JWK[]);
    }
    const jwk = keys.find((k) => k.kid === kid);
    if (!jwk) return null;
    return (await importJWK(jwk, (jwk.alg as string) || 'RS256')) as CryptoKey;
  } catch (error) {
    log.error('Failed to get public key from KeyManager', { tenantId, kid }, error as Error);
    return null;
  }
}

function requireTenantId(tenantId: string, context: string): string {
  const normalized = tenantId.trim();
  if (!normalized) {
    throw new Error(`${context} requires tenantId`);
  }
  return normalized;
}

/**
 * Invalidate the in-memory JWKS cache for a specific tenant.
 *
 * @param tenantId - Tenant to invalidate
 */
export function invalidateJwksCache(tenantId: string): void {
  jwksCacheMap.delete(requireTenantId(tenantId, 'invalidateJwksCache'));
  for (const key of kidRefreshedAt.keys()) {
    if (key.startsWith(`${tenantId}\u0000`)) kidRefreshedAt.delete(key);
  }
}

/**
 * Invalidate all in-memory JWKS tenant caches.
 *
 * Use only for explicit platform/system-wide key maintenance.
 */
export function invalidateAllJwksCaches(): void {
  kidRefreshedAt.clear();
  jwksCacheMap.clear();
}

/**
 * Get current cache status for a specific tenant (for debugging/monitoring)
 *
 * @param tenantId - Tenant ID to check
 * @returns Current cache state or null if empty
 */
export function getJwksCacheStatus(tenantId: string): {
  keyCount: number;
  expiresIn: number;
  source: 'memory' | 'kv' | 'do' | 'env';
} | null {
  const cached = jwksCacheMap.get(tenantId);
  if (!cached) return null;

  const now = Date.now();
  return {
    keyCount: cached.keys.length,
    expiresIn: Math.max(0, cached.expiry - now),
    source: cached.source,
  };
}
