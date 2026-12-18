/**
 * JWT Token Utilities
 *
 * Provides functions for creating and verifying JWT tokens (ID tokens and access tokens).
 * Uses the JOSE library for standards-compliant JWT operations.
 */

import { SignJWT, jwtVerify, importPKCS8, importJWK } from 'jose';
import type { JWK, CryptoKey, JWTPayload } from 'jose';
import { generateSecureRandomString } from './crypto';
import { attachVerifiedProtectedHeader } from './verified-header';
export { verifiedProtectedHeader } from './verified-header';
import type { IDTokenClaims } from '../types/oidc';
import type { OIDCSigningAlgorithm } from './oidc-signing';
import {
  GRANT_BOUND_CLAIM,
  GRANT_BOUND_HEADER,
  ownProtectedHeader,
  type TokenFamilyEnv,
} from './token-family';

export {
  GRANT_BOUND_CLAIM,
  GRANT_BOUND_HEADER,
  OWN_TOKEN_HEADER,
  TOKEN_FAMILY_ID_UNSET,
  mintedTokenFamilyId,
  ownProtectedHeader,
  tokenFamilyIds,
  type TokenFamilyEnv,
  type TokenFamilyIds,
} from './token-family';

/**
 * What a class-T signer needs besides its key: the deployment's token family (for the
 * `authrim_own` header). Absent, the header says `unset` (§ token-family.ts).
 */
export interface OwnTokenSigningOptions {
  tokenFamily?: TokenFamilyEnv;
}

const MAX_JWT_SIZE_BYTES = 16 * 1024;
const MAX_JWT_SEGMENT_SIZE_BYTES = 8 * 1024;

/**
 * Access Token claims interface
 */
export interface AccessTokenClaims extends JWTPayload {
  iss: string; // Issuer
  sub: string; // Subject (user identifier)
  aud: string; // Audience (client_id or resource server)
  exp: number; // Expiration time
  iat: number; // Issued at time
  jti: string; // JWT ID (unique token identifier for revocation)
  scope: string; // Granted scopes
  client_id: string; // Client identifier
  token_use?: string; // Authrim token-purpose discriminator or narrower internal token purpose
  claims?: string; // Requested claims (JSON string, per OIDC Core 5.5)
  claims_request_protected?: boolean; // Whether claims came from PAR or signed JAR
  cnf?: { jkt: string }; // DPoP confirmation (RFC 9449 Section 6)
  authrim_consent_generation?: number; // Consent generation the user × client grant recorded
  authrim_consent_client_id?: string; // Client consented to, when not client_id (Token Exchange)
  authrim_release?: string[]; // Claim names the grant's information release was approved for
  authrim_subject_issuer?: string; // External issuer that asserted sub (JWT bearer, ID-JAG)
  authrim_subject_principal?: string; // Client or admin principal a Token Exchange's subject named
  authrim_grant_bound_ms?: number; // Grant bound (ms); server-owned, meaningful only with authrim_gb
}

/**
 * Create ID Token (signed JWT)
 *
 * @param claims - ID token claims
 * @param privateKey - Private key for signing
 * @param kid - Key ID
 * @param expiresIn - Token expiration time in seconds (default: 3600)
 * @returns Promise<string> - Signed JWT
 */
export async function createIDToken(
  claims: Omit<IDTokenClaims, 'iat' | 'exp'>,
  privateKey: CryptoKey,
  kid: string,
  expiresIn: number = 3600,
  algorithm: OIDCSigningAlgorithm = 'RS256',
  signing: OwnTokenSigningOptions = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  return await new SignJWT({
    ...claims,
    token_use: 'id',
    iat: now,
    exp: now + expiresIn,
  })
    .setProtectedHeader(
      ownProtectedHeader(signing.tokenFamily, { alg: algorithm, typ: 'JWT', kid })
    )
    .sign(privateKey);
}

/**
 * Create SD-JWT ID Token (Selective Disclosure JWT)
 *
 * Creates an ID Token in SD-JWT format per RFC 9901.
 * Sensitive claims (email, phone_number, address, birthdate by default)
 * are made selectively disclosable.
 *
 * @param claims - ID token claims (some will be made selective)
 * @param privateKey - Private key for signing
 * @param kid - Key ID
 * @param expiresIn - Token expiration time in seconds (default: 3600)
 * @param selectiveClaims - Claims to make selectively disclosable
 * @returns Promise<string> - SD-JWT combined string (JWT~disclosure1~...~)
 */
export async function createSDJWTIDTokenFromClaims(
  claims: Omit<IDTokenClaims, 'iat' | 'exp'>,
  privateKey: CryptoKey,
  kid: string,
  expiresIn: number = 3600,
  selectiveClaims: string[] = ['email', 'phone_number', 'address', 'birthdate'],
  algorithm: OIDCSigningAlgorithm = 'RS256',
  signing: OwnTokenSigningOptions = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  // Import SD-JWT functions
  const { createSDJWTIDToken } = await import('./sd-jwt');

  // Add iat and exp to claims
  const fullClaims = {
    ...claims,
    token_use: 'id',
    iat: now,
    exp: now + expiresIn,
  };

  // Create SD-JWT
  const sdJwt = await createSDJWTIDToken(
    fullClaims,
    privateKey,
    kid,
    selectiveClaims,
    algorithm,
    signing
  );

  return sdJwt.combined;
}

/**
 * Create Access Token (signed JWT)
 *
 * @param claims - Access token claims
 * @param privateKey - Private key for signing
 * @param kid - Key ID
 * @param expiresIn - Token expiration time in seconds (default: 3600)
 * @param providedJti - Optional pre-generated JTI (for region-aware sharding)
 * @returns Promise<{ token: string; jti: string }> - Signed JWT and its unique identifier
 */
export async function createAccessToken(
  claims: Omit<AccessTokenClaims, 'iat' | 'exp' | 'jti'>,
  privateKey: CryptoKey,
  kid: string,
  expiresIn: number = 3600,
  providedJti?: string,
  options: AccessTokenSigningOptions = {}
): Promise<{ token: string; jti: string }> {
  const now = Math.floor(Date.now() / 1000);
  // Use provided JTI (for region-aware sharding) or generate a random one
  const jti = providedJti ?? generateSecureRandomString(96);
  const { grantBoundMs } = options;
  // A bound is epoch-relative or registered with the authority: no relation to any clock.
  if (grantBoundMs !== undefined && !isPositiveSafeInteger(grantBoundMs)) {
    throw new Error('grant_bound_invalid');
  }
  const payload: Record<string, unknown> = {
    ...claims,
    // Preserve narrower internal token purposes while marking ordinary OAuth access tokens.
    token_use: claims.token_use ?? 'access',
    iat: now,
    exp: now + expiresIn,
    jti,
  };
  if (grantBoundMs !== undefined) {
    // The server's value, written last; a value carried in by the claims never survives.
    delete payload[GRANT_BOUND_CLAIM];
    payload[GRANT_BOUND_CLAIM] = grantBoundMs;
  }

  const token = await new SignJWT(payload)
    .setProtectedHeader(
      ownProtectedHeader(options.tokenFamily, {
        alg: 'RS256',
        typ: 'JWT',
        kid,
        ...(grantBoundMs !== undefined ? { [GRANT_BOUND_HEADER]: 1 } : {}),
      })
    )
    .sign(privateKey);

  return { token, jti };
}

export interface AccessTokenSigningOptions extends OwnTokenSigningOptions {
  /**
   * The grant bound (ms) the token is admitted against: a safe positive integer with no upper or
   * lower bound relative to the clock. Given, the token is marked (`authrim_gb: 1`) and carries
   * the claim; absent, it is unmarked as before.
   */
  grantBoundMs?: number;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The grant bound of a verified access token, from its protected header and claims:
 * - header `authrim_gb` absent: `'unmarked'`; the payload claim is ignored entirely, whatever its
 *   presence, type or value (before A0 nothing kept a custom value from carrying the name);
 * - `authrim_gb === 1`: the claim, which must be a safe positive integer, with `iat` a safe
 *   positive integer; the bound has no relation to `iat` or to any clock (1 and E + 1 are valid);
 * - anything else (a missing or non-integer claim, any other header value): `'malformed'`.
 *
 * Only for a token whose signature has been verified.
 */
export function grantBoundMs(
  header: { readonly [GRANT_BOUND_HEADER]?: unknown },
  claims: { readonly iat?: unknown; readonly [GRANT_BOUND_CLAIM]?: unknown }
): number | 'unmarked' | 'malformed' {
  if (!Object.prototype.hasOwnProperty.call(header, GRANT_BOUND_HEADER)) return 'unmarked';
  if (header[GRANT_BOUND_HEADER] !== 1) return 'malformed';
  const bound = claims[GRANT_BOUND_CLAIM];
  if (!isPositiveSafeInteger(bound) || !isPositiveSafeInteger(claims.iat)) return 'malformed';
  return bound;
}

/**
 * Options for verifyToken function
 */
export interface VerifyTokenOptions {
  /**
   * Expected audience(s). Required unless skipAudienceCheck is true.
   */
  audience?: string | string[];

  /**
   * Explicitly skip audience verification.
   * SECURITY: Only set to true when you validate audience separately (e.g., Token Exchange).
   * Default: false
   */
  skipAudienceCheck?: boolean;

  /**
   * The signing algorithms accepted (default RS256, Authrim's access and refresh tokens). An ID
   * token may use any of ISSUED_ID_TOKEN_ALGORITHMS.
   */
  algorithms?: readonly string[];
}

/**
 * Verify JWT token signature and claims
 *
 * @param token - JWT token to verify
 * @param publicKey - Public key for verification
 * @param issuer - Expected issuer
 * @param options - Verification options (audience, skipAudienceCheck)
 * @returns Promise<JWTPayload> - Decoded and verified claims
 * @throws Error if audience is not provided and skipAudienceCheck is not true
 */
export async function verifyToken(
  token: string,
  publicKey: CryptoKey,
  issuer: string,
  options: VerifyTokenOptions = {}
): Promise<JWTPayload> {
  const { audience, skipAudienceCheck = false, algorithms = ['RS256'] } = options;

  // SECURITY: Require audience by default to prevent accidental skipping
  if (!audience && !skipAudienceCheck) {
    throw new Error(
      'verifyToken: audience is required. If you intentionally want to skip audience verification, set skipAudienceCheck: true'
    );
  }

  const { payload, protectedHeader } = await jwtVerify(token, publicKey, {
    issuer,
    // Only include audience in options if provided and not skipping
    ...(audience && !skipAudienceCheck && { audience }),
    algorithms: [...algorithms],
  });
  // The header this verification parsed, for checks that must read the same parse as the
  // signature (the grant bound).
  attachVerifiedProtectedHeader(payload, protectedHeader);

  return payload;
}

/**
 * Parse JWT token without verification (use with caution!)
 *
 * WARNING: This function does NOT verify the token signature.
 * Only use for extracting claims from already verified tokens.
 *
 * @param token - JWT token to parse
 * @returns Decoded payload (unverified)
 */
export function parseToken(token: string): JWTPayload {
  assertJwtSize(token);
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format');
  }

  const payload = parts[1];
  if (!payload) {
    throw new Error('Invalid JWT payload');
  }

  // Convert base64url to base64 (Workers-compatible)
  const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');

  // Decode using atob (available in Workers runtime)
  const decoded = atob(base64);

  return JSON.parse(decoded) as JWTPayload;
}

/**
 * JWT Header interface
 */
export interface JWTHeader {
  alg: string;
  typ?: string;
  kid?: string;
  /** The deployment token family of an own token (token-family.ts). */
  authrim_own?: unknown;
  /** Marks an access token whose grant bound claim is server-owned (token-family.ts). */
  authrim_gb?: unknown;
}

/**
 * Parse JWT header without verification
 * Used to extract kid for key selection before signature verification
 *
 * @param token - JWT token to parse
 * @returns Decoded header (unverified)
 */
export function parseTokenHeader(token: string): JWTHeader {
  assertJwtSize(token);
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format');
  }

  const header = parts[0];
  if (!header) {
    throw new Error('Invalid JWT header');
  }

  // Convert base64url to base64 (Workers-compatible)
  const base64 = header.replace(/-/g, '+').replace(/_/g, '/');

  // Decode using atob (available in Workers runtime)
  const decoded = atob(base64);

  return JSON.parse(decoded) as JWTHeader;
}

function assertJwtSize(token: string): void {
  if (new TextEncoder().encode(token).byteLength > MAX_JWT_SIZE_BYTES) {
    throw new Error('Invalid JWT format: exceeds maximum size');
  }

  for (const segment of token.split('.')) {
    if (new TextEncoder().encode(segment).byteLength > MAX_JWT_SEGMENT_SIZE_BYTES) {
      throw new Error('Invalid JWT format: segment exceeds maximum size');
    }
  }
}

/**
 * Import private key from PEM format (PKCS#8)
 *
 * @param pem - PEM-formatted private key
 * @returns Promise<CryptoKey>
 */
export async function importPrivateKeyFromPEM(pem: string): Promise<CryptoKey> {
  return await importPKCS8(pem, 'RS256');
}

/**
 * Import public key from JWK format
 *
 * @param jwk - JWK public key
 * @returns Promise<CryptoKey>
 */
export async function importPublicKeyFromJWK(jwk: JWK): Promise<CryptoKey> {
  return (await importJWK(jwk, 'RS256')) as CryptoKey;
}

/**
 * Calculate at_hash (Access Token Hash) for ID Token
 * https://openid.net/specs/openid-connect-core-1_0.html#CodeIDToken
 *
 * The at_hash is the base64url encoding of the left-most half of the hash
 * of the octets of the ASCII representation of the access_token value.
 *
 * @param accessToken - Access token to hash
 * @param algorithm - Hash algorithm (default: SHA-256 for RS256)
 * @returns Promise<string> - base64url encoded hash
 */
export async function calculateAtHash(
  accessToken: string,
  algorithm: 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-256'
): Promise<string> {
  // Convert access token to bytes
  const encoder = new TextEncoder();
  const data = encoder.encode(accessToken);

  // Hash the access token
  const hashBuffer = await crypto.subtle.digest(algorithm, data);

  // Take the left-most half of the hash
  const halfLength = hashBuffer.byteLength / 2;
  const leftHalf = hashBuffer.slice(0, halfLength);

  // Convert to base64url
  const hashArray = Array.from(new Uint8Array(leftHalf));
  const base64 = btoa(String.fromCharCode(...hashArray));
  const base64url = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]/g, '');

  return base64url;
}

/**
 * Calculate c_hash (Code Hash) for ID Token
 * Used in implicit and hybrid flows
 *
 * @param code - Authorization code to hash
 * @param algorithm - Hash algorithm (default: SHA-256 for RS256)
 * @returns Promise<string> - base64url encoded hash
 */
export async function calculateCHash(
  code: string,
  algorithm: 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-256'
): Promise<string> {
  // Same calculation as at_hash
  return calculateAtHash(code, algorithm);
}

/**
 * Calculate ds_hash (Device Secret Hash) for ID Token
 * OIDC Native SSO 1.0 (draft-07)
 * https://openid.net/specs/openid-connect-native-sso-1_0.html
 *
 * ⚠️ IMPORTANT: This function accepts RAW device secret (not stored hash)
 * - The ds_hash is the base64url encoding of the left-most half of the hash
 *   of the octets of the ASCII representation of the device_secret value
 * - App B can verify the ID Token's ds_hash against its own device_secret
 * - Provides man-in-the-middle protection in Native SSO flow
 *
 * @param deviceSecret - Raw device secret (NOT the stored hash)
 * @param algorithm - Hash algorithm (default: SHA-256 for RS256)
 * @returns Promise<string> - base64url encoded hash (left half)
 */
export async function calculateDsHash(
  deviceSecret: string,
  algorithm: 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-256'
): Promise<string> {
  // Same calculation as at_hash, c_hash
  return calculateAtHash(deviceSecret, algorithm);
}

/**
 * Check if a token string is JWE format (5 parts) or JWT format (3 parts)
 *
 * @param token - Token string to check
 * @returns 'jwe' | 'jwt' | 'unknown'
 */
export function getTokenFormat(token: string): 'jwe' | 'jwt' | 'unknown' {
  const parts = token.split('.');
  if (parts.length === 5) {
    return 'jwe';
  } else if (parts.length === 3) {
    return 'jwt';
  }
  return 'unknown';
}

/**
 * Refresh Token claims interface (V2)
 *
 * V2 adds rtv (Refresh Token Version) for version-based theft detection.
 * Each rotation increments the version, allowing detection of old token reuse.
 */
export interface RefreshTokenClaims extends JWTPayload {
  iss: string; // Issuer
  sub: string; // Subject (user identifier)
  aud: string; // Audience (client_id)
  exp: number; // Expiration time
  iat: number; // Issued at time
  jti: string; // JWT ID (unique token identifier)
  scope: string; // Granted scopes
  client_id: string; // Client identifier
  token_use?: 'refresh'; // Authrim token-purpose discriminator
  cnf?: { jkt: string }; // DPoP confirmation (RFC 9449 Section 6)
  rtv?: number; // Refresh Token Version (V2) - for theft detection
  /**
   * The token's family: the JWT ID the family was issued with. It tells a stale token of a family
   * a newer grant replaced (refused, nothing revoked) from a replayed token of the current family.
   */
  fid?: string;
}

/**
 * Create Refresh Token (signed JWT) - V2
 * https://tools.ietf.org/html/rfc6749#section-6
 *
 * V2 adds rtv (Refresh Token Version) for version-based theft detection.
 *
 * @param claims - Refresh token claims
 * @param privateKey - Private key for signing
 * @param kid - Key ID
 * @param expiresIn - Token expiration time in seconds (default: 2592000 = 30 days)
 * @param providedJti - Optional JTI from RefreshTokenRotator DO
 * @param rtv - Optional Refresh Token Version (V2) for theft detection
 * @returns Promise<{ token: string; jti: string; rtv?: number }> - Signed JWT with metadata
 */
export async function createRefreshToken(
  claims: Omit<RefreshTokenClaims, 'iat' | 'exp' | 'jti' | 'rtv'>,
  privateKey: CryptoKey,
  kid: string,
  expiresIn: number = 2592000,
  providedJti?: string,
  rtv?: number,
  signing: OwnTokenSigningOptions = {}
): Promise<{ token: string; jti: string; rtv?: number }> {
  const now = Math.floor(Date.now() / 1000);
  // Use provided JTI (from RefreshTokenRotator) or generate a new one
  const jti = providedJti || generateSecureRandomString(96);

  const token = await new SignJWT({
    ...claims,
    token_use: claims.token_use ?? 'refresh',
    iat: now,
    exp: now + expiresIn,
    jti,
    ...(rtv !== undefined && { rtv }), // Include rtv if provided (V2)
  })
    .setProtectedHeader(ownProtectedHeader(signing.tokenFamily, { alg: 'RS256', typ: 'JWT', kid }))
    .sign(privateKey);

  return { token, jti, rtv };
}
