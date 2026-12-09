/**
 * Shared reads of a tenant's OIDC signing keys.
 *
 * Two sources, chosen per runtime:
 * - `env.KEY_RUNTIME_PORTS` (non-Worker runtimes): the port returns the key material together
 *   with the revision and digest of the key state, in one read. A missing key fails; nothing is
 *   generated.
 * - Otherwise (Cloudflare): the per-tenant KeyManager Durable Object (`${tenantId}-v3`), with the
 *   `v1:key-version:{tenant}` KV signal used to notice cross-isolate (emergency) rotations. This
 *   path keeps the existing behaviour, including creating a key when none is active.
 */
import { importJWK, importPKCS8, type CryptoKey, type JWK } from 'jose';
import type { Env } from '../types/env';
import type { KeyRuntimePorts } from '../types/key-runtime-ports';
import { setBoundedMapEntry } from './bounded-cache';
import type { OIDCSigningAlgorithm } from './oidc-signing';

/**
 * Read the KV signal a KeyManager rotation writes (`v1:key-version:{tenant}`). An empty string
 * when it is absent or unreadable. Cloudflare path only.
 */
export async function readKeyVersionSignal(env: Env, tenantId: string): Promise<string> {
  return (await env.AUTHRIM_CONFIG?.get(`v1:key-version:${tenantId}`).catch(() => null)) ?? '';
}

interface SigningKeyCacheEntry {
  privateKey: CryptoKey;
  kid: string;
  timestamp: number;
  /** KeyManager path: the KV key-version signal. Port path: the revision and digest. */
  version: string;
}

/** An isolate-local cache of imported signing keys, owned by one caller. */
export interface SigningKeyCache {
  readonly entries: Map<string, SigningKeyCacheEntry>;
  /** How long a KeyManager-path entry is reused without an `expectedKid` match. */
  readonly ttlMs: number;
  readonly maxEntries: number;
}

export function createSigningKeyCache(options: {
  ttlMs: number;
  maxEntries: number;
}): SigningKeyCache {
  return { entries: new Map(), ttlMs: options.ttlMs, maxEntries: options.maxEntries };
}

/**
 * How the KeyManager path reads the key (each mirrors a caller's previous behaviour):
 * - `active-or-rotate`: RS256 reads the active key and rotates one in when there is none; other
 *   algorithms use `getActiveOIDCSigningKeyWithPrivateRpc` (which creates a missing key).
 * - `oidc-active-or-create`: every algorithm uses `getActiveOIDCSigningKeyWithPrivateRpc`, and the
 *   returned key is validated field by field.
 * - `active-only`: RS256 reads the active key and fails when there is none; other algorithms use
 *   `getActiveOIDCSigningKeyWithPrivateRpc`.
 */
export type KeyManagerSigningKeyRead = 'active-or-rotate' | 'oidc-active-or-create' | 'active-only';

/**
 * Callbacks at fixed points of the KeyManager path, so each caller keeps emitting its own logs
 * (same messages, module and fields as before the read was shared). None are called on the port
 * path.
 */
export interface SigningKeyReadHooks {
  /** Before an RS256 key is generated because none is active (`active-or-rotate`). */
  beforeGenerate?(): void;
  /** After that key was generated. */
  afterGenerate?(kid: string): void;
  /** The KeyManager answered with a key, before it is validated. */
  onKeyManagerKey?(keyData: { kid?: string; privatePEM?: string }): void;
  /** The key was validated and is about to be imported. */
  beforeImport?(key: { kid: string; privatePEM: string }): void;
  /** The imported key was cached. */
  afterCache?(kid: string): void;
}

export interface GetTenantSigningKeyOptions {
  cache: SigningKeyCache;
  keyManagerRead: KeyManagerSigningKeyRead;
  /**
   * KeyManager path: read the KV key-version signal once whenever an entry is cached, before
   * deciding whether to reuse it (so also before a KeyManager read when it is not reused).
   * Default: read it only when the entry is a reuse candidate.
   */
  readVersionSignalWheneverCached?: boolean;
  hooks?: SigningKeyReadHooks;
  algorithm?: OIDCSigningAlgorithm;
  /**
   * Cache-refresh hint (KeyManager path only), usually the kid of an incoming token: a cached key
   * with this kid is reused past its TTL while the KV signal is unchanged, and a cached key with
   * another kid is re-read. It does not select a key; see `kid`.
   */
  expectedKid?: string;
  /**
   * Imports the PKCS#8 PEM (default: jose `importPKCS8`). Callers pass their own import so the
   * module they import jose through (and any test double of it) stays the one in use.
   */
  importPrivateKey?: (pem: string, algorithm: OIDCSigningAlgorithm) => Promise<CryptoKey>;
  /**
   * Return exactly the key with this kid, or fail. Only `KEY_RUNTIME_PORTS` can select a key by
   * kid; the KeyManager path rejects it.
   */
  kid?: string;
}

/** The key runtime holds no key for the request; nothing is created on the port path. */
export class SigningKeyNotFoundError extends Error {
  constructor(message = 'Signing key not found') {
    super(message);
    this.name = 'SigningKeyNotFoundError';
  }
}

/**
 * The tenant's signing key for `algorithm`, imported and cached in `options.cache`.
 */
export async function getTenantSigningKey(
  env: Env,
  tenantId: string,
  options: GetTenantSigningKeyOptions
): Promise<{ privateKey: CryptoKey; kid: string }> {
  const algorithm = options.algorithm ?? 'RS256';
  if (env.KEY_RUNTIME_PORTS) {
    return getSigningKeyFromPorts(env.KEY_RUNTIME_PORTS, tenantId, algorithm, options);
  }
  if (options.kid !== undefined) {
    throw new Error('Selecting a signing key by kid requires KEY_RUNTIME_PORTS');
  }
  return getSigningKeyFromKeyManager(env, tenantId, algorithm, options);
}

async function getSigningKeyFromPorts(
  ports: KeyRuntimePorts,
  tenantId: string,
  algorithm: OIDCSigningAlgorithm,
  options: GetTenantSigningKeyOptions
): Promise<{ privateKey: CryptoKey; kid: string }> {
  const key = await ports.getSigningKey({
    tenantId,
    algorithm,
    ...(options.kid !== undefined && { kid: options.kid }),
  });
  if (!key) {
    throw new SigningKeyNotFoundError();
  }
  if (typeof key.kid !== 'string' || key.kid.length === 0) {
    throw new Error('Signing key from KEY_RUNTIME_PORTS has no kid');
  }
  if (options.kid !== undefined && key.kid !== options.kid) {
    throw new SigningKeyNotFoundError('Signing key with the requested kid not found');
  }
  if (typeof key.privateKeyPem !== 'string' || key.privateKeyPem.length === 0) {
    throw new Error('Signing key from KEY_RUNTIME_PORTS has no private key');
  }

  // The material and its identity came from one read, so the cached key is reused only while the
  // tenant, algorithm, kid, revision and digest are all unchanged.
  const version = `${key.revision}\u0000${key.digest}`;
  const cacheKey = `${tenantId}:${algorithm}`;
  const cached = options.cache.entries.get(cacheKey);
  if (cached && cached.kid === key.kid && cached.version === version) {
    return { privateKey: cached.privateKey, kid: cached.kid };
  }

  const privateKey = await (options.importPrivateKey ?? importPKCS8)(key.privateKeyPem, algorithm);
  setBoundedMapEntry(
    options.cache.entries,
    cacheKey,
    { privateKey, kid: key.kid, timestamp: Date.now(), version },
    options.cache.maxEntries
  );
  return { privateKey, kid: key.kid };
}

type KeyManagerKeyData = { kid?: string; privatePEM?: string } | null | undefined;

async function getSigningKeyFromKeyManager(
  env: Env,
  tenantId: string,
  algorithm: OIDCSigningAlgorithm,
  options: GetTenantSigningKeyOptions
): Promise<{ privateKey: CryptoKey; kid: string }> {
  const { cache, expectedKid, keyManagerRead, hooks } = options;
  const now = Date.now();
  const cacheKey = `${tenantId}:${algorithm}`;
  const cached = cache.entries.get(cacheKey);

  if (cached && options.readVersionSignalWheneverCached) {
    const ttlValid = now - cached.timestamp < cache.ttlMs;
    const currentVersion = await readKeyVersionSignal(env, tenantId);
    if (expectedKid && cached.kid === expectedKid && currentVersion === cached.version) {
      return { privateKey: cached.privateKey, kid: cached.kid };
    }
    if (!expectedKid && ttlValid && currentVersion === cached.version) {
      return { privateKey: cached.privateKey, kid: cached.kid };
    }
  } else if (cached) {
    const ttlValid = now - cached.timestamp < cache.ttlMs;

    // expectedKid matches the cache: reuse it (past the TTL) while the KV signal is unchanged
    if (expectedKid && cached.kid === expectedKid) {
      if ((await readKeyVersionSignal(env, tenantId)) === cached.version) {
        return { privateKey: cached.privateKey, kid: cached.kid };
      }
    }

    // No expectedKid and within the TTL: reuse it while the KV signal is unchanged
    if (!expectedKid && ttlValid) {
      if ((await readKeyVersionSignal(env, tenantId)) === cached.version) {
        return { privateKey: cached.privateKey, kid: cached.kid };
      }
    }

    // An expectedKid other than the cached kid (rotation), an expired TTL or a changed signal:
    // read the KeyManager again
  }

  if (!env.KEY_MANAGER) {
    throw new Error('KEY_MANAGER binding not available');
  }
  const keyManager = env.KEY_MANAGER.get(env.KEY_MANAGER.idFromName(`${tenantId}-v3`));

  let keyData: KeyManagerKeyData;
  if (keyManagerRead === 'oidc-active-or-create' || algorithm !== 'RS256') {
    keyData = await keyManager.getActiveOIDCSigningKeyWithPrivateRpc(algorithm);
  } else {
    keyData = await keyManager.getActiveKeyWithPrivateRpc();
    if (!keyData && keyManagerRead === 'active-or-rotate') {
      hooks?.beforeGenerate?.();
      const generated = await keyManager.rotateKeysWithPrivateRpc();
      hooks?.afterGenerate?.(generated.kid);
      keyData = generated;
    }
  }
  if (keyData) hooks?.onKeyManagerKey?.(keyData);

  const { kid, privatePEM } = validateKeyManagerKey(keyData, keyManagerRead);
  hooks?.beforeImport?.({ kid, privatePEM });

  // Import private key (expensive operation: 5-7ms)
  const privateKey = await (options.importPrivateKey ?? importPKCS8)(privatePEM, algorithm);

  // Fetch current version for cache coherence
  const version = await readKeyVersionSignal(env, tenantId);

  setBoundedMapEntry(
    cache.entries,
    cacheKey,
    { privateKey, kid, timestamp: now, version },
    cache.maxEntries
  );
  hooks?.afterCache?.(kid);
  return { privateKey, kid };
}

/** Each read mode keeps the checks and error messages its callers had. */
function validateKeyManagerKey(
  keyData: KeyManagerKeyData,
  keyManagerRead: KeyManagerSigningKeyRead
): { kid: string; privatePEM: string } {
  if (keyManagerRead === 'active-only') {
    if (!keyData || !keyData.privatePEM) {
      throw new Error('Private key not available from KeyManager');
    }
    return { kid: keyData.kid as string, privatePEM: keyData.privatePEM };
  }
  if (keyManagerRead === 'oidc-active-or-create') {
    if (!keyData) {
      throw new Error('Failed to retrieve signing key: keyData is undefined');
    }
    if (!keyData.kid) {
      throw new Error('Failed to retrieve signing key: kid is missing');
    }
    if (!keyData.privatePEM) {
      throw new Error('Failed to retrieve signing key: privatePEM is missing');
    }
    if (typeof keyData.privatePEM !== 'string' || keyData.privatePEM.length === 0) {
      throw new Error(
        `Failed to retrieve signing key: privatePEM is invalid (type: ${typeof keyData.privatePEM}, length: ${(keyData.privatePEM as { length?: number } | undefined)?.length})`
      );
    }
    return { kid: keyData.kid, privatePEM: keyData.privatePEM };
  }
  if (!keyData) {
    throw new Error('OIDC signing key is unavailable');
  }
  return { kid: keyData.kid as string, privatePEM: keyData.privatePEM as string };
}

/**
 * The RS256 public key that verifies a token this tenant issued, read from `KEY_RUNTIME_PORTS`:
 * the key `kid` names, or the first key without a `kid`. Nothing is cached here (the port owns
 * read caching) and no other key source stands in: a port failure propagates, and a token whose
 * kid the port does not hold fails.
 */
export async function getRs256VerificationKeyFromPorts(
  ports: KeyRuntimePorts,
  tenantId: string,
  options: {
    kid?: string;
    /** Default: jose `importJWK`. See `GetTenantSigningKeyOptions.importPrivateKey`. */
    importPublicKey?: (jwk: JWK, algorithm: 'RS256') => Promise<CryptoKey>;
  } = {}
): Promise<CryptoKey> {
  const { keys } = await ports.getPublicKeys({ tenantId, set: 'rsa-signing' });
  const importPublicKey =
    options.importPublicKey ??
    (async (jwk, algorithm) => (await importJWK(jwk, algorithm)) as CryptoKey);
  if (options.kid !== undefined) {
    const jwk = keys.find((candidate) => candidate.kid === options.kid);
    // SECURITY: Do not expose the kid, to prevent key enumeration.
    if (!jwk) throw new Error('Signing key not found or has been revoked');
    return importPublicKey(jwk, 'RS256');
  }
  const first = keys[0];
  if (!first) throw new Error('No valid keys in JWKS');
  return importPublicKey(first, 'RS256');
}
