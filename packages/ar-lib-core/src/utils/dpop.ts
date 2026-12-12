/**
 * DPoP (Demonstrating Proof of Possession) Utilities
 * RFC 9449: OAuth 2.0 Demonstrating Proof of Possession (DPoP)
 * https://datatracker.ietf.org/doc/html/rfc9449
 */

import { importJWK, jwtVerify, calculateJwkThumbprint, base64url, type JWK } from 'jose';
import type { DPoPValidationResult } from '../types/oidc';
import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import type { Env } from '../types/env';
import { getDPoPJTIStoreForNewJTI } from './dpop-jti-sharding';
import { recordRuntimeReplay } from './jti-replay-guard';
import { ALLOWED_DPOP_ALGS } from '../constants';
import { timingSafeEqual } from './crypto';
import { createLogger } from './logger';

const log = createLogger().module('DPOP');
const MAX_DPOP_PROOF_SIZE_BYTES = 16 * 1024;
const MAX_DPOP_SEGMENT_SIZE_BYTES = 8 * 1024;

interface DPoPHeader {
  typ: string;
  alg: string;
  jwk: JWK;
}

/** How long a DPoP proof's jti is remembered: well beyond its 60 s freshness window. */
const DPOP_JTI_TTL_SECONDS = 3600;

/**
 * Validates a DPoP proof JWT
 * @param dpopProof - The DPoP proof JWT from the DPoP header
 * @param method - HTTP method (e.g., 'POST', 'GET')
 * @param url - Full request URL
 * @param accessToken - Optional access token for validation (when present, ath claim must match)
 * @param envOrJTIStore - Environment with DO bindings (preferred) or legacy DPoP JTI Store DO namespace
 * @param clientId - Optional client ID for JTI binding (used for sharding)
 * @param tenantId - Tenant ID for multi-tenant replay protection
 * @returns Validation result with JWK thumbprint if valid
 */
export async function validateDPoPProof(
  dpopProof: string,
  method: string,
  url: string,
  accessToken: string | undefined,
  envOrJTIStore: Env | DurableObjectNamespace,
  clientId: string | undefined,
  tenantId: string
): Promise<DPoPValidationResult> {
  try {
    const resolvedTenantId = tenantId?.trim();
    if (!resolvedTenantId) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'Missing tenant context for DPoP replay protection',
      };
    }

    if (new TextEncoder().encode(dpopProof).byteLength > MAX_DPOP_PROOF_SIZE_BYTES) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof is too large',
      };
    }

    // Parse JWT header without verification first to extract JWK
    const parts = dpopProof.split('.');
    if (parts.length !== 3) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof must be a valid JWT',
      };
    }
    if (
      parts.some(
        (segment) => new TextEncoder().encode(segment).byteLength > MAX_DPOP_SEGMENT_SIZE_BYTES
      )
    ) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof segment is too large',
      };
    }

    const headerPart = parts[0];
    const payloadPart = parts[1];

    if (!headerPart || !payloadPart) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof must be a valid JWT',
      };
    }

    const header = JSON.parse(
      new TextDecoder().decode(base64url.decode(headerPart))
    ) as Partial<DPoPHeader>;
    // Payload parsing removed as we verify the entire JWT later

    // Validate header
    if (header.typ !== 'dpop+jwt') {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof typ header must be "dpop+jwt"',
      };
    }

    // SECURITY: Validate algorithm against allowed list
    // Prevents algorithm confusion attacks and ensures consistency with discovery
    if (
      !header.alg ||
      header.alg === 'none' ||
      !ALLOWED_DPOP_ALGS.includes(header.alg as (typeof ALLOWED_DPOP_ALGS)[number])
    ) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: `DPoP proof must use a supported signing algorithm (${ALLOWED_DPOP_ALGS.join(', ')})`,
      };
    }

    if (!header.jwk || typeof header.jwk !== 'object') {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof must include jwk header parameter',
      };
    }

    // Validate JWK
    const jwk: JWK = header.jwk;
    if (!jwk.kty) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'JWK must include kty parameter',
      };
    }

    if (jwk.use !== undefined && jwk.use !== 'sig') {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP JWK must be intended for signatures',
      };
    }
    if (
      jwk.key_ops !== undefined &&
      (!Array.isArray(jwk.key_ops) ||
        !jwk.key_ops.includes('verify') ||
        jwk.key_ops.some((operation) => operation !== 'verify'))
    ) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP JWK key operations must only permit signature verification',
      };
    }
    if (jwk.alg !== undefined && jwk.alg !== header.alg) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP JWK algorithm does not match the proof algorithm',
      };
    }

    // Ensure JWK does not contain private key material
    const keyWithPrivateParameters = jwk as JWK & { oth?: unknown };
    if (
      jwk.d ||
      jwk.p ||
      jwk.q ||
      jwk.dp ||
      jwk.dq ||
      jwk.qi ||
      keyWithPrivateParameters.oth ||
      jwk.k
    ) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'JWK must not contain private key material',
      };
    }

    // Import public key from JWK
    let publicKey;
    try {
      publicKey = await importJWK(jwk, header.alg);
    } catch {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'Invalid JWK in DPoP proof header',
      };
    }

    // Verify JWT signature with algorithm restriction
    let verifiedPayload;
    try {
      const { payload: verified } = await jwtVerify(dpopProof, publicKey, {
        typ: 'dpop+jwt',
        // Defense in depth: explicitly restrict algorithms even though key was imported with specific algorithm
        algorithms: [...ALLOWED_DPOP_ALGS],
      });
      verifiedPayload = verified;
    } catch {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof signature verification failed',
      };
    }

    // Validate claims
    const claims = verifiedPayload;

    // jti (required)
    if (!claims.jti || typeof claims.jti !== 'string') {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof must include jti claim',
      };
    }

    // htm (required) - must match HTTP method (uppercase)
    if (!claims.htm || claims.htm !== method.toUpperCase()) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: `DPoP proof htm claim must match request method (${method.toUpperCase()})`,
      };
    }

    // htu (required) - must match request URL (without query and fragment)
    const normalizeHtu = (value: string): string => {
      const parsed = new URL(value);
      parsed.search = '';
      parsed.hash = '';
      return parsed.href;
    };
    const normalizedRequestHtu = normalizeHtu(url);
    let htuMatches = false;
    if (typeof claims.htu === 'string' && claims.htu.length > 0) {
      try {
        htuMatches = normalizeHtu(claims.htu) === normalizedRequestHtu;
      } catch {
        htuMatches = false;
      }
    }
    if (!htuMatches) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof htu claim must match request URL',
      };
    }

    // iat (required) - must be recent (within 60 seconds)
    if (!claims.iat || typeof claims.iat !== 'number') {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof must include iat claim',
      };
    }

    const now = Math.floor(Date.now() / 1000);
    const clockSkew = 60; // 60 seconds clock skew tolerance
    if (claims.iat > now + clockSkew) {
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof iat claim is in the future',
      };
    }

    if (claims.iat < now - 60) {
      // DPoP proof must be fresh (within 60 seconds)
      return {
        valid: false,
        error: 'invalid_dpop_proof',
        error_description: 'DPoP proof is too old (must be within 60 seconds)',
      };
    }

    // ath (optional but required when access token is present)
    if (accessToken) {
      if (typeof claims.ath !== 'string' || claims.ath.length === 0) {
        return {
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof must include ath claim when access token is present',
        };
      }

      // Validate ath (access token hash)
      // SECURITY: Use timing-safe comparison to prevent timing attacks
      const expectedAth = await calculateAccessTokenHash(accessToken);
      if (!timingSafeEqual(claims.ath, expectedAth)) {
        return {
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof ath claim does not match access token',
        };
      }
    }

    // Replay protection: check if jti has been used before
    // Issue #12: Use DPoPJTIStore DO for atomic check-and-store (prevents race conditions)
    if (!envOrJTIStore) {
      return {
        valid: false,
        error: 'server_error',
        error_description: 'DPoP JTI validation unavailable',
      };
    }

    // Outside Cloudflare (no DPOP_JTI_STORE) the runtime's store records the jti with one
    // conditional write, keyed by client as the Durable Object path is by its shard.
    if ('AUTH_RUNTIME_PORTS' in envOrJTIStore && envOrJTIStore.AUTH_RUNTIME_PORTS) {
      const outcome = await recordRuntimeReplay(envOrJTIStore, {
        tenantId: resolvedTenantId,
        key: `dpop:${JSON.stringify([clientId ?? null, claims.jti])}`,
        ttlSeconds: DPOP_JTI_TTL_SECONDS,
      }).catch((error: unknown) => {
        log.error('DPoP JTI replay store unavailable', {}, error as Error);
        return 'unavailable' as const;
      });
      if (outcome === 'replayed') {
        return {
          valid: false,
          error: 'use_dpop_nonce',
          error_description: 'DPoP proof jti has already been used (replay attack detected)',
        };
      }
      if (outcome !== 'recorded') {
        return {
          valid: false,
          error: 'server_error',
          error_description: 'DPoP JTI validation failed',
        };
      }
      return {
        valid: true,
        jwk: { ...jwk, kty: jwk.kty },
        jkt: await calculateJwkThumbprint(jwk, 'sha256'),
      };
    }

    // Determine if we have Env (new sharded approach) or DurableObjectNamespace (legacy)
    let stub: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };

    // A resource server can validate DPoP without a SETTINGS binding. Distinguish the
    // full Env shape by the binding that this path actually needs; requiring SETTINGS
    // incorrectly treated ar-userinfo's Env as a DurableObjectNamespace.
    const isEnv = 'DPOP_JTI_STORE' in envOrJTIStore;

    if (isEnv) {
      // New region-aware sharding approach
      const env = envOrJTIStore;
      const shardKey = clientId || claims.jti;
      const { stub: shardedStub } = await getDPoPJTIStoreForNewJTI(
        env,
        resolvedTenantId,
        shardKey,
        claims.jti
      );
      stub = shardedStub;
    } else {
      // Legacy approach: use DurableObjectNamespace directly
      const dpopJTIStore = envOrJTIStore;
      const shardKey = clientId || claims.jti;
      const id = dpopJTIStore.idFromName(shardKey);
      stub = dpopJTIStore.get(id);
    }

    // Atomic check-and-store in DPoPJTIStore DO. A store that cannot be reached is an
    // infrastructure failure (server_error), not an invalid proof.
    let response: Response;
    try {
      response = await stub.fetch('http://internal/check-and-store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jti: claims.jti,
          client_id: clientId,
          iat: claims.iat,
          ttl: DPOP_JTI_TTL_SECONDS,
        }),
      });
    } catch (error) {
      log.error('DPoP JTI replay store unavailable', {}, error as Error);
      return {
        valid: false,
        error: 'server_error',
        error_description: 'DPoP JTI validation unavailable',
      };
    }

    if (!response.ok) {
      // DO detected replay or internal error
      if (response.status === 400) {
        const error = await response.json<{
          error: string;
          error_description: string;
        }>();
        return {
          valid: false,
          error: 'use_dpop_nonce',
          error_description:
            error.error_description ||
            'DPoP proof jti has already been used (replay attack detected)',
        };
      }
      // DO internal error
      return {
        valid: false,
        error: 'server_error',
        error_description: 'DPoP JTI validation failed',
      };
    }

    // Calculate JWK thumbprint (jkt)
    const jkt = await calculateJwkThumbprint(jwk, 'sha256');

    return {
      valid: true,
      jwk: {
        ...jwk,
        kty: jwk.kty, // kty is validated to exist at line 91-96
      },
      jkt,
    };
  } catch (error) {
    // PII Protection: Don't log full error object (may contain sensitive data in stack trace)
    log.error('DPoP validation error', {}, error as Error);
    // SECURITY: Do not expose internal error details in response
    return {
      valid: false,
      error: 'invalid_dpop_proof',
      error_description: 'DPoP proof validation failed',
    };
  }
}

/**
 * Calculates the access token hash (ath) for DPoP
 * RFC 9449 Section 4.2: ath = base64url(SHA-256(access_token))
 * @param accessToken - The access token to hash
 * @returns Base64url-encoded SHA-256 hash of the access token
 */
export async function calculateAccessTokenHash(accessToken: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(accessToken);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return base64url.encode(new Uint8Array(hashBuffer));
}

/**
 * Extracts the DPoP proof from the request headers
 * @param headers - Request headers
 * @returns DPoP proof JWT or undefined if not present
 */
export function extractDPoPProof(headers: Headers): string | undefined {
  const proof = headers.get('dpop') || headers.get('DPoP');
  return proof || undefined;
}

/**
 * Checks if the Authorization header contains a DPoP-bound token
 * @param authHeader - Authorization header value
 * @returns True if the token is DPoP-bound
 */
export function isDPoPBoundToken(authHeader: string): boolean {
  return authHeader.trim().toLowerCase().startsWith('dpop ');
}

/**
 * Extracts the access token from a DPoP Authorization header
 * @param authHeader - Authorization header value
 * @returns Access token or undefined if invalid
 */
export function extractDPoPToken(authHeader: string): string | undefined {
  if (!isDPoPBoundToken(authHeader)) {
    return undefined;
  }

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2) {
    return undefined;
  }

  return parts[1];
}

/**
 * DPoP Mode type for client configuration
 */
export type DPoPMode = 'disabled' | 'critical_only' | 'all';

/**
 * Critical paths that require DPoP when dpop_mode is 'critical_only'
 * These are endpoints where token theft would be most damaging:
 * - /token: Token issuance (authorization code exchange, refresh)
 * - /revoke: Token revocation
 * - /introspect: Token introspection (reveals token validity)
 * - /par: Pushed Authorization Request (initiates auth flow)
 * - /device: Device authorization (device code exchange)
 */
const DPOP_CRITICAL_PATHS = [
  '/token',
  '/oauth/token',
  '/revoke',
  '/oauth/revoke',
  '/introspect',
  '/oauth/introspect',
  '/par',
  '/oauth/par',
  '/device',
  '/oauth/device',
];

/**
 * Checks if a request path is a critical path for DPoP enforcement
 * @param path - Request pathname (e.g., '/token', '/oauth/token')
 * @returns True if the path is a critical path
 */
export function isDPoPCriticalPath(path: string): boolean {
  // Normalize path: remove trailing slash and convert to lowercase
  const normalizedPath = path.replace(/\/$/, '').toLowerCase();

  return DPOP_CRITICAL_PATHS.some(
    (criticalPath) => normalizedPath === criticalPath || normalizedPath.endsWith(criticalPath)
  );
}

/**
 * Determines if DPoP is required for a request based on client's dpop_mode setting
 * @param dpopMode - Client's DPoP mode setting
 * @param path - Request pathname
 * @param dpopBoundAccessTokens - Legacy setting (client.dpop_bound_access_tokens)
 * @returns True if DPoP is required for this request
 */
export function isDPoPRequiredForRequest(
  dpopMode: DPoPMode,
  path: string,
  dpopBoundAccessTokens: boolean = false
): boolean {
  // Legacy setting takes precedence if enabled (backwards compatibility)
  if (dpopBoundAccessTokens) {
    return true;
  }

  switch (dpopMode) {
    case 'disabled':
      return false;
    case 'critical_only':
      return isDPoPCriticalPath(path);
    case 'all':
      return true;
    default:
      return false;
  }
}
