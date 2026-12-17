/**
 * Internal Token Introspection Utility
 *
 * Provides comprehensive token validation for Protected Resource endpoints.
 * This is different from RFC 7662 introspection - it's an internal utility
 * that handles DPoP validation, token verification, and error response building.
 *
 * Benefits:
 * - Simplifies Protected Resource endpoint implementation
 * - Handles all token validation logic in one place
 * - Automatically validates DPoP proofs when present
 * - Builds RFC 6750-compliant error responses
 */

import type { Context } from 'hono';
import type { Env } from '../types/env';
import type { CryptoKey, JWTPayload, JWK } from 'jose';
import { importJWK } from 'jose';
import { verifyToken } from './jwt';
import { verifiedProtectedHeader } from './verified-header';
import { isTokenRevoked } from './kv';
import { extractDPoPProof, validateDPoPProof, isDPoPBoundToken, extractDPoPToken } from './dpop';
import { buildIssuerUrl } from './issuer';
import { createLogger } from './logger';
import { readKeyVersionSignal } from './tenant-keys';
import { getTenantIdFromContext } from '../middleware/request-context';
import { getPresentedClientCertificateThumbprint } from './mtls';
import {
  pairwiseTokenLacksReference,
  resolveIssuedTokenAccount,
  tokenRecordsUserGrant,
  tokenSubjectAccountSource,
} from '../services/subject-reference';
import { getClientCached } from './request-cache';
import { createAccountAuthContextFromHono } from '../context/hono-context';
import {
  resolveAccountCoreDataContext,
  resolveAccountDataContextFromHono,
} from '../services/runtime-data-context';
import { ensureDatabaseAdapter } from '../db';
import {
  accessTokenConsentGrant,
  findOAuthClientConsentRevocation,
  isAccessTokenConsentWithdrawn,
} from '../services/oauth-client-consent-revocation';
import {
  admitPresentedAccessToken,
  presentedAccountFromUserId,
} from '../services/account-lifecycle/presented-grant';

const log = createLogger().module('TOKEN_INTROSPECTION');

/**
 * Token introspection result
 */
export interface TokenIntrospectionResult {
  /** Whether the token is valid and active */
  valid: boolean;
  /** Token claims (if valid) */
  claims?: JWTPayload;
  /**
   * The account a token with a sealed subject reference is for (only when the caller allowed one):
   * its sub is the one the app was given, never to be read as a user's id.
   */
  accountUserId?: string;
  /** Error information (if invalid) */
  error?: {
    /** OAuth 2.0 error code */
    error: string;
    /** Human-readable error description */
    error_description: string;
    /** WWW-Authenticate header value */
    wwwAuthenticate: string;
    /** HTTP status code */
    statusCode: number;
  };
}

/**
 * Internal token introspection request parameters
 * (Not to be confused with RFC 7662 TokenValidationRequest from types/oidc)
 */
export interface TokenValidationRequest {
  /** HTTP method (GET, POST, etc.) */
  method: string;
  /** Full request URL */
  url: string;
  /** Request headers */
  headers: Headers;
  /** Raw request used for trusted edge-provided client certificate metadata. */
  rawRequest?: Request;
  /** Environment bindings */
  env: Env;
  /** Request body (for form-encoded POST requests) */
  body?: URLSearchParams;
  /** Tenant ID for multi-tenant key isolation */
  tenantId: string;
  /**
   * Expected access-token audience for this protected resource.
   * Defaults to the issuer URL for backwards compatibility with issuer-scoped endpoints.
   */
  audience?: string | string[];
  /**
   * Accept a token whose sub is the one its app was given (it carries the sealed account
   * reference): the account is opened from the reference after the signature, issuer, audience and
   * client checks and returned as `accountUserId`. Unset, such a token is refused (this resource
   * acts on the account its token's sub names, and that sub is not one).
   */
  allowSubjectReference?: boolean;
  /**
   * The issuer the token must carry, as the token endpoint used it for the request's host (a
   * registered custom domain included; the caller derives it from the verified host). Unset: the
   * tenant's canonical issuer (`buildIssuerUrl`).
   */
  issuer?: string;
}

export interface TokenIntrospectionContextOptions {
  /** Expected access-token audience for this protected resource. */
  audience?: string | string[];
  /** See TokenValidationRequest.allowSubjectReference. */
  allowSubjectReference?: boolean;
  /** See TokenValidationRequest.issuer. */
  issuer?: string;
  /**
   * Read the consent withdrawal from the account's Core database alone (no PII context is
   * resolved): for a resource that has no PII binding (the Check API).
   */
  consentFromAccountCoreOnly?: boolean;
}

// ===== Key Caching for Performance Optimization =====
// Cache public keys to avoid expensive KeyManager DO calls on every request.
// Public keys are safe to cache (public information) and dramatically reduce
// DO access under high load. TTL of 30 minutes is safe with 24h key rotation.

/** Cache TTL for public keys from KeyManager DO (30 minutes) */
const KEY_MANAGER_CACHE_TTL = 30 * 60 * 1000;

type CachedKeyManagerEntry = {
  keys: Array<JWK & { kid?: string }>;
  timestamp: number;
  version: string;
};

/** Cached public keys from KeyManager DO — per-tenant to ensure isolation */
const cachedKeyManagerKeysMap = new Map<string, CachedKeyManagerEntry>();

/**
 * Cached public key for token verification (from PUBLIC_JWK_JSON fallback)
 * Per-tenant cache for multi-tenant isolation
 */
const cachedPublicKeyMap = new Map<string, CryptoKey>();
const cachedKeyIdMap = new Map<string, string>();

/**
 * Get or create cached public key for token verification (from PUBLIC_JWK_JSON)
 */
async function getPublicKey(
  publicJWKJson: string,
  keyId: string,
  tenantId: string
): Promise<CryptoKey> {
  const cached = cachedPublicKeyMap.get(tenantId);
  if (cached && cachedKeyIdMap.get(tenantId) === keyId) {
    return cached;
  }

  const publicJWK = JSON.parse(publicJWKJson) as JWK;
  const importedKey = (await importJWK(publicJWK, 'RS256')) as CryptoKey;

  if (importedKey instanceof Uint8Array) {
    throw new Error('Unexpected key type: expected CryptoKey, got Uint8Array');
  }

  cachedPublicKeyMap.set(tenantId, importedKey);
  cachedKeyIdMap.set(tenantId, keyId);

  return importedKey;
}

/**
 * Invalidate the KeyManager key cache
 * Called when a key is not found in the cache to force a refresh
 */
function invalidateKeyManagerCache(tenantId: string): void {
  cachedKeyManagerKeysMap.delete(tenantId);
}

/**
 * Get public keys from KeyManager DO with caching
 *
 * Performance optimization: Caches all public keys from KeyManager DO to avoid
 * expensive DO calls on every request. Cache TTL is 30 minutes, which is safe
 * with 24-hour key rotation (keys have 48h overlap period).
 *
 * @param env - Environment bindings with KEY_MANAGER DO
 * @param forceRefresh - Force cache refresh (used when kid not found in cache)
 * @returns Array of JWK public keys, or null if unavailable
 */
async function getKeysFromKeyManager(
  env: Env,
  tenantId: string,
  forceRefresh = false
): Promise<Array<JWK & { kid?: string }> | null> {
  const now = Date.now();
  const currentVersion = await readKeyVersionSignal(env, tenantId);

  // Check cache first (unless force refresh)
  const cached = cachedKeyManagerKeysMap.get(tenantId);
  if (
    !forceRefresh &&
    cached &&
    now - cached.timestamp < KEY_MANAGER_CACHE_TTL &&
    cached.version === currentVersion
  ) {
    return cached.keys;
  }

  // Cache miss or force refresh: fetch from KeyManager DO
  if (!env.KEY_MANAGER) {
    return null;
  }

  try {
    const keyManagerId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
    const keyManager = env.KEY_MANAGER.get(keyManagerId);
    const keys = await keyManager.getAllPublicKeysRpc();

    if (keys && keys.length > 0) {
      // Update per-tenant cache
      cachedKeyManagerKeysMap.set(tenantId, {
        keys: keys,
        timestamp: now,
        version: currentVersion,
      });
      return cachedKeyManagerKeysMap.get(tenantId)!.keys;
    }

    return null;
  } catch {
    // PII Protection: Don't log full error object
    log.warn('Failed to fetch keys from KeyManager DO');
    return null;
  }
}

/**
 * Extract access token from Authorization header
 */
function extractAccessToken(authHeader: string): {
  token: string;
  isDPoP: boolean;
} | null {
  // Check for DPoP-bound token
  if (isDPoPBoundToken(authHeader)) {
    const token = extractDPoPToken(authHeader);
    if (!token) {
      return null;
    }
    return { token, isDPoP: true };
  }

  // Check for Bearer token
  const parts = authHeader.split(' ');
  if (parts.length === 2 && parts[0] === 'Bearer') {
    return { token: parts[1], isDPoP: false };
  }

  return null;
}

function getValidationIssuerUrl(request: TokenValidationRequest): string {
  return request.issuer ?? buildIssuerUrl(request.env, request.tenantId);
}

/**
 * Comprehensive token introspection with DPoP validation
 *
 * This function performs all necessary validations for a Protected Resource:
 * 1. Extracts access token from Authorization header
 * 2. Verifies JWT signature and expiration
 * 3. Validates DPoP proof (if token is DPoP-bound)
 * 4. Checks token revocation status
 * 5. Returns validation result with claims or error details
 *
 * @param request - Introspection request parameters
 * @returns Token introspection result
 *
 * @example
 * ```typescript
 * const result = await introspectToken({
 *   method: c.req.method,
 *   url: c.req.url,
 *   headers: c.req.raw.headers,
 *   env: c.env,
 * });
 *
 * if (!result.valid) {
 *   c.header('WWW-Authenticate', result.error!.wwwAuthenticate);
 *   return c.json({
 *     error: result.error!.error,
 *     error_description: result.error!.error_description,
 *   }, result.error!.statusCode);
 * }
 *
 * // Token is valid, use result.claims
 * const sub = result.claims!.sub;
 * ```
 */
export async function introspectToken(
  request: TokenValidationRequest
): Promise<TokenIntrospectionResult> {
  let accessToken: string | null = null;
  let isDPoP = false;

  // Extract Authorization header
  const authHeader = request.headers.get('Authorization');

  if (authHeader) {
    // Extract access token from Authorization header
    const tokenInfo = extractAccessToken(authHeader);
    if (!tokenInfo) {
      return {
        valid: false,
        error: {
          error: 'invalid_request',
          error_description:
            'Invalid Authorization header format. Expected: Bearer <token> or DPoP <token>',
          wwwAuthenticate: 'Bearer',
          statusCode: 401,
        },
      };
    }
    accessToken = tokenInfo.token;
    isDPoP = tokenInfo.isDPoP;
  } else if (request.method === 'POST' && request.body) {
    // RFC 6750 Section 2.2: Form-Encoded Body Parameter
    // When sending the access token in the HTTP request entity-body, the client
    // adds the access token to the request-body using the "access_token" parameter.

    // Verify Content-Type is application/x-www-form-urlencoded
    const contentType = request.headers.get('Content-Type');
    if (!contentType || !contentType.includes('application/x-www-form-urlencoded')) {
      return {
        valid: false,
        error: {
          error: 'invalid_request',
          error_description: 'Missing Authorization header',
          wwwAuthenticate: 'Bearer',
          statusCode: 401,
        },
      };
    }

    // Extract access_token from form body
    const bodyToken = request.body.get('access_token');
    if (!bodyToken) {
      return {
        valid: false,
        error: {
          error: 'invalid_request',
          error_description: 'Missing Authorization header',
          wwwAuthenticate: 'Bearer',
          statusCode: 401,
        },
      };
    }

    accessToken = bodyToken;
    isDPoP = false; // Form-encoded body only supports Bearer tokens
  } else {
    return {
      valid: false,
      error: {
        error: 'invalid_request',
        error_description: 'Missing Authorization header',
        wwwAuthenticate: 'Bearer',
        statusCode: 401,
      },
    };
  }

  if (!accessToken) {
    return {
      valid: false,
      error: {
        error: 'invalid_request',
        error_description: 'Missing access token',
        wwwAuthenticate: 'Bearer',
        statusCode: 401,
      },
    };
  }

  // Resolve tenantId for per-tenant key isolation.
  const tenantId = request.tenantId.trim();
  if (!tenantId) {
    return {
      valid: false,
      error: {
        error: 'invalid_request',
        error_description: 'Missing tenant context',
        wwwAuthenticate: 'Bearer',
        statusCode: 401,
      },
    };
  }

  // Load public key for verification
  // First, try to extract kid from JWT header
  let kid: string | undefined;
  try {
    const parts = accessToken.split('.');
    if (parts.length === 3) {
      const headerBase64url = parts[0];
      const headerBase64 = headerBase64url.replace(/-/g, '+').replace(/_/g, '/');
      const headerJson = JSON.parse(atob(headerBase64)) as { kid?: string; alg?: string };
      kid = headerJson.kid;
    }
  } catch {
    // PII Protection: Don't log full error object
    log.warn('Failed to extract kid from JWT header');
  }

  let publicKey: CryptoKey | null = null;

  // KEY_RUNTIME_PORTS: the port is the only key source (the one signing uses). It owns any read
  // caching; neither the KeyManager nor PUBLIC_JWK_JSON stands in for a key it does not hold.
  const keyPorts = request.env.KEY_RUNTIME_PORTS;
  if (keyPorts) {
    let portKeys: Array<JWK & { kid?: string }>;
    try {
      portKeys = (await keyPorts.getPublicKeys({ tenantId, set: 'rsa-signing' })).keys;
    } catch {
      // PII Protection: Don't log full error object
      log.error('Failed to load verification key');
      return {
        valid: false,
        error: {
          error: 'server_error',
          error_description: 'Failed to load verification key',
          wwwAuthenticate: isDPoP ? 'DPoP' : 'Bearer',
          statusCode: 500,
        },
      };
    }
    const portJwk = kid ? portKeys.find((k) => k.kid === kid) : portKeys[0];
    if (!portJwk) {
      // The token's key is not (or no longer) one of this tenant's keys
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description: 'Invalid or expired token',
          wwwAuthenticate: isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"',
          statusCode: 401,
        },
      };
    }
    try {
      publicKey = (await importJWK(portJwk, 'RS256')) as CryptoKey;
    } catch {
      log.warn('Failed to import JWK from KEY_RUNTIME_PORTS');
    }
  }

  // Try to fetch JWKS from KeyManager DO with caching (30-minute TTL)
  // This dramatically reduces DO calls under high load while maintaining security
  let keys = keyPorts ? null : await getKeysFromKeyManager(request.env, tenantId);
  if (keys && keys.length > 0) {
    // Find key by kid (key ID from JWT header)
    let jwk = kid ? keys.find((k) => k.kid === kid) : keys[0];

    // Key rotation handling: If kid not found in cache, refresh and retry once
    // This handles the case where a new key was added after the cache was populated
    if (!jwk && kid) {
      invalidateKeyManagerCache(tenantId);
      keys = await getKeysFromKeyManager(request.env, tenantId, true);
      if (keys && keys.length > 0) {
        jwk = keys.find((k) => k.kid === kid);
      }
    }

    if (jwk) {
      try {
        publicKey = (await importJWK(jwk, 'RS256')) as CryptoKey;
      } catch {
        // PII Protection: Don't log full error object
        log.warn('Failed to import JWK from KeyManager');
      }
    }
  }

  // Fallback to PUBLIC_JWK_JSON if KeyManager unavailable or failed
  if (!publicKey && !keyPorts) {
    const publicJWKJson = request.env.PUBLIC_JWK_JSON;
    const keyId = request.env.KEY_ID || 'default';

    if (!publicJWKJson) {
      return {
        valid: false,
        error: {
          error: 'server_error',
          error_description: 'Server configuration error: no public key available',
          wwwAuthenticate: isDPoP ? 'DPoP' : 'Bearer',
          statusCode: 500,
        },
      };
    }

    try {
      publicKey = await getPublicKey(publicJWKJson, keyId, tenantId);
    } catch {
      // PII Protection: Don't log full error object
      log.error('Failed to load verification key');
      return {
        valid: false,
        error: {
          error: 'server_error',
          error_description: 'Failed to load verification key',
          wwwAuthenticate: isDPoP ? 'DPoP' : 'Bearer',
          statusCode: 500,
        },
      };
    }
  }

  // Ensure we have a public key
  if (!publicKey) {
    return {
      valid: false,
      error: {
        error: 'server_error',
        error_description: 'No public key available for token verification',
        wwwAuthenticate: isDPoP ? 'DPoP' : 'Bearer',
        statusCode: 500,
      },
    };
  }

  const issuerUrl = getValidationIssuerUrl(request);
  if (!issuerUrl) {
    return {
      valid: false,
      error: {
        error: 'server_error',
        error_description: 'Server configuration error',
        wwwAuthenticate: isDPoP ? 'DPoP' : 'Bearer',
        statusCode: 500,
      },
    };
  }

  // Verify JWT signature and expiration
  let tokenClaims: JWTPayload;
  try {
    tokenClaims = await verifyToken(accessToken, publicKey, issuerUrl, {
      audience: request.audience ?? issuerUrl,
    });
  } catch (error) {
    // Log full error for debugging but don't expose to client
    log.error('Token introspection error', {}, error as Error);
    const wwwAuth = isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"';
    // SECURITY: Do not expose internal error details in response
    return {
      valid: false,
      error: {
        error: 'invalid_token',
        error_description: 'Invalid or expired token',
        wwwAuthenticate: wwwAuth,
        statusCode: 401,
      },
    };
  }

  // The resources behind this check act on the account the token's sub names. A pairwise or
  // persistent sub (a token carrying the sealed account reference, which only the authorization
  // server can open) is not that account's id, nor is the sub of an ID token that does not show
  // it is the user's id: either may equal another user's id.
  let referencedAccountUserId: string | undefined;
  if (
    request.allowSubjectReference === true &&
    typeof tokenClaims.sub === 'string' &&
    tokenSubjectAccountSource(tokenClaims) === 'reference'
  ) {
    const clientId = typeof tokenClaims.client_id === 'string' ? tokenClaims.client_id : '';
    const account = clientId
      ? await resolveIssuedTokenAccount(request.env, tenantId, clientId, tokenClaims, false)
      : ({ ok: false, reason: 'invalid' } as const);
    if (!account.ok) {
      return {
        valid: false,
        error: {
          error: account.reason === 'unavailable' ? 'temporarily_unavailable' : 'invalid_token',
          error_description:
            account.reason === 'unavailable'
              ? 'Account data is unavailable'
              : 'Invalid or expired token',
          wwwAuthenticate: isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"',
          statusCode: account.reason === 'unavailable' ? 503 : 401,
        },
      };
    }
    referencedAccountUserId = account.userId;
  } else if (
    typeof tokenClaims.sub === 'string' &&
    tokenSubjectAccountSource(tokenClaims) !== 'sub'
  ) {
    log.warn('Token subject is not an account id this resource can act on');
    return {
      valid: false,
      error: {
        error: 'invalid_token',
        error_description: 'Invalid or expired token',
        wwwAuthenticate: isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"',
        statusCode: 401,
      },
    };
  }

  // DPoP validation (if token is DPoP-bound)
  if (isDPoP) {
    // Extract DPoP proof from header
    const dpopProof = extractDPoPProof(request.headers);
    if (!dpopProof) {
      return {
        valid: false,
        error: {
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof is required for DPoP-bound tokens',
          wwwAuthenticate: 'DPoP error="invalid_dpop_proof"',
          statusCode: 401,
        },
      };
    }

    // Extract client_id from token claims (azp or client_id claim)
    const client_id =
      (tokenClaims.azp as string | undefined) || (tokenClaims.client_id as string | undefined);

    // Validate DPoP proof with htm, htu, and ath parameters (issue #12: DPoP JTI replay protection via DO)
    // Pass full Env for region-aware sharding support
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      request.method,
      request.url,
      accessToken, // Include access token for ath validation
      request.env, // Pass full Env for region-aware DPoP JTI sharding
      client_id, // Bind JTI to client_id for additional security
      tenantId
    );

    if (!dpopValidation.valid) {
      // The replay store unavailable (server_error) is an infrastructure failure: 503, so a
      // caller does not read it as an invalid proof. Every other failure is the proof's: 401.
      const storeUnavailable = dpopValidation.error === 'server_error';
      return {
        valid: false,
        error: {
          error: dpopValidation.error || 'invalid_dpop_proof',
          error_description: dpopValidation.error_description || 'DPoP proof validation failed',
          wwwAuthenticate: 'DPoP error="invalid_dpop_proof"',
          statusCode: storeUnavailable ? 503 : 401,
        },
      };
    }

    // Verify that the DPoP proof's JWK thumbprint matches the token's cnf claim
    const cnf = tokenClaims.cnf as { jkt?: string } | undefined;
    if (!cnf || !cnf.jkt) {
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description: 'Access token is not DPoP-bound (missing cnf claim)',
          wwwAuthenticate: 'DPoP error="invalid_token"',
          statusCode: 401,
        },
      };
    }

    if (cnf.jkt !== dpopValidation.jkt) {
      return {
        valid: false,
        error: {
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof JWK does not match token binding',
          wwwAuthenticate: 'DPoP error="invalid_dpop_proof"',
          statusCode: 401,
        },
      };
    }
  } else {
    // If Bearer token is used, ensure the token is NOT DPoP-bound
    const cnf = tokenClaims.cnf as { jkt?: string } | undefined;
    if (cnf && cnf.jkt) {
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description:
            'This token is DPoP-bound and requires DPoP proof. Use "DPoP" token type instead of "Bearer".',
          wwwAuthenticate: 'DPoP error="invalid_token"',
          statusCode: 401,
        },
      };
    }
  }

  // A token can carry both DPoP and mTLS constraints; each presented sender must satisfy both.
  const mtlsConfirmation = tokenClaims.cnf as { 'x5t#S256'?: string } | undefined;
  if (mtlsConfirmation?.['x5t#S256']) {
    const presentedThumbprint = request.rawRequest
      ? await getPresentedClientCertificateThumbprint(request.rawRequest)
      : undefined;
    if (!presentedThumbprint || presentedThumbprint !== mtlsConfirmation['x5t#S256']) {
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description: 'Client certificate does not match access token binding',
          wwwAuthenticate: isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"',
          statusCode: 401,
        },
      };
    }
  }

  // Check if token has been revoked
  const jti = tokenClaims.jti;
  if (jti && typeof jti === 'string') {
    const revoked = await isTokenRevoked(request.env, jti, tenantId);
    if (revoked) {
      const wwwAuth = isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"';
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description: 'Token has been revoked',
          wwwAuthenticate: wwwAuth,
          statusCode: 401,
        },
      };
    }
  }

  // A0 (§4.3): a marked token is admitted against its account's revocation epoch, read from the
  // header and payload this verification parsed. An unmarked token takes no read here.
  const admission = await admitPresentedAccessToken(request.env, {
    tenantId,
    header: verifiedProtectedHeader(tokenClaims),
    payload: tokenClaims,
    account: presentedAccountFromUserId(referencedAccountUserId ?? tokenClaims.sub),
  });
  if (admission.outcome !== 'allow') {
    const unavailable = admission.outcome === 'unavailable';
    if (!unavailable)
      log.warn('Access token refused at grant admission', { reason: admission.reason });
    return {
      valid: false,
      error: {
        error: unavailable ? 'temporarily_unavailable' : 'invalid_token',
        error_description: unavailable
          ? 'Account state is unavailable'
          : 'The access token is invalid',
        wwwAuthenticate: isDPoP ? 'DPoP error="invalid_token"' : 'Bearer error="invalid_token"',
        statusCode: unavailable ? 503 : 401,
      },
    };
  }

  // Token is valid - return claims
  return {
    valid: true,
    claims: tokenClaims,
    ...(referencedAccountUserId !== undefined && { accountUserId: referencedAccountUserId }),
  };
}

/**
 * Convenience function for Hono context
 *
 * @example
 * ```typescript
 * const result = await introspectTokenFromContext(c);
 * if (!result.valid) {
 *   c.header('WWW-Authenticate', result.error!.wwwAuthenticate);
 *   return c.json({
 *     error: result.error!.error,
 *     error_description: result.error!.error_description,
 *   }, result.error!.statusCode);
 * }
 * ```
 */
export async function introspectTokenFromContext(
  c: Context<{ Bindings: Env }>,
  options: TokenIntrospectionContextOptions = {}
): Promise<TokenIntrospectionResult> {
  // Parse request body if it's a POST request with form-encoded content
  let body: URLSearchParams | undefined;
  if (c.req.method === 'POST') {
    const contentType = c.req.header('Content-Type');
    if (contentType && contentType.includes('application/x-www-form-urlencoded')) {
      try {
        // Parse form-encoded body
        const formData = await c.req.parseBody();
        // Convert to URLSearchParams
        body = new URLSearchParams();
        for (const [key, value] of Object.entries(formData)) {
          if (typeof value === 'string') {
            body.append(key, value);
          }
        }
      } catch {
        // PII Protection: Don't log full error object (may contain request body data)
        log.warn('Failed to parse request body');
      }
    }
  }

  const tenantId = getTenantIdFromContext(c);
  const result = await introspectToken({
    method: c.req.method,
    url: c.req.url,
    headers: c.req.raw.headers,
    rawRequest: c.req.raw,
    env: c.env,
    body,
    tenantId,
    audience: options.audience,
    allowSubjectReference: options.allowSubjectReference,
    ...(options.issuer !== undefined && { issuer: options.issuer }),
  });
  if (result.valid && result.claims) {
    const clientId = result.claims.client_id ?? result.claims.azp;
    const client =
      typeof clientId === 'string'
        ? await getClientCached(c, c.env, clientId, { includeDisabled: true })
        : null;
    // JWT bearer issuers need not have an OAuth client registration.
    if (typeof clientId !== 'string' || client?.enabled === false) {
      return {
        valid: false,
        error: {
          error: 'invalid_token',
          error_description: 'The access token is invalid',
          wwwAuthenticate: 'Bearer error="invalid_token"',
          statusCode: 401,
        },
      };
    }
  }
  if (!result.valid || !result.claims || !tokenRecordsUserGrant(result.claims)) return result;

  const userId = result.accountUserId ?? result.claims.sub;
  const consentClientId = accessTokenConsentGrant(result.claims).clientId;
  if (!userId || !consentClientId) {
    return {
      valid: false,
      error: {
        error: 'invalid_token',
        error_description: 'The access token is invalid',
        wwwAuthenticate: 'Bearer error="invalid_token"',
        statusCode: 401,
      },
    };
  }
  try {
    let accountCore;
    if (options.consentFromAccountCoreOnly) {
      // The account's Core database only (the withdrawal is there): no PII context.
      const core = await resolveAccountCoreDataContext(c.env, { tenantId, accountId: userId });
      accountCore = ensureDatabaseAdapter(core.coreDb, 'token-introspection-consent');
    } else {
      await resolveAccountDataContextFromHono(c, userId);
      accountCore = createAccountAuthContextFromHono(c, tenantId).coreAdapter;
    }
    const withdrawal = await findOAuthClientConsentRevocation(accountCore, {
      tenantId,
      userId,
      clientId: consentClientId,
    });
    if (!isAccessTokenConsentWithdrawn(withdrawal, result.claims)) return result;
  } catch (error) {
    log.error('Failed to read access-token consent withdrawal', {}, error as Error);
    return {
      valid: false,
      error: {
        error: 'temporarily_unavailable',
        error_description: 'Consent state is unavailable',
        wwwAuthenticate: 'Bearer error="invalid_token"',
        statusCode: 503,
      },
    };
  }
  return {
    valid: false,
    error: {
      error: 'invalid_token',
      error_description: 'The access token is invalid',
      wwwAuthenticate: 'Bearer error="invalid_token"',
      statusCode: 401,
    },
  };
}

/**
 * The account an introspected access token is for, for a resource that acts on the user (call
 * `introspectTokenFromContext` with `allowSubjectReference: true`): the account its sealed
 * reference opens, else its sub (the user's id). null for a token that is not valid, has no sub, or
 * is a token without the reference whose client is not known to be given the user's id (a pairwise
 * app's token issued before its tokens carried one, or a client that cannot be read): pass the
 * token's client (read when the result carries no reference). The token's own sub is the one the
 * app was given: never to be used as the account, nor returned as if it were.
 */
export function resolveIntrospectedAccountUserId(
  result: TokenIntrospectionResult,
  client?: { subject_type?: string } | null
): string | null {
  const claims = result.claims;
  if (!result.valid || !claims) return null;
  const sub = claims.sub;
  if (typeof sub !== 'string' || sub.length === 0) return null;
  if (result.accountUserId) return result.accountUserId;
  // A reference that was not opened is not an account: its sub is never the user's id.
  if (claims.authrim_subject_ref !== undefined) return null;
  // A token with no reference names the user by its sub only for an app that is known not to be
  // given pairwise subjects: a client that could not be read (deleted, unknown) is not trusted.
  if (!client || pairwiseTokenLacksReference(claims, client)) return null;
  return sub;
}

/**
 * The client of an introspected token, to judge it by (resolveIntrospectedAccountUserId): only read
 * for a token that carries no reference (a pairwise app's token that does is judged by the reference).
 */
export async function introspectedTokenClient(
  c: Context<{ Bindings: Env }>,
  result: TokenIntrospectionResult
): Promise<{ subject_type?: string } | null> {
  const clientId = result.claims?.client_id;
  if (!result.valid || result.accountUserId || typeof clientId !== 'string' || !clientId) {
    return null;
  }
  return getClientCached(c, c.env, clientId);
}
