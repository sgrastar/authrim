import type { Context } from 'hono';
import type { Env, ClientMetadata } from '@authrim/ar-lib-core';
import {
  validateClientId,
  timingSafeEqual,
  verifyClientSecretHash,
  deleteRefreshToken,
  getRefreshToken,
  resolveIssuedTokenAccount,
  revokeToken,
  parseToken,
  verifyToken,
  createAuthContextFromHono,
  getTenantIdFromContext,
  validateClientAssertion,
  resolveEffectiveSettings,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  // Event System
  publishEvent,
  TOKEN_EVENTS,
  type TokenEventData,
  type BatchRevokeEventData,
  // Shared utilities
  parseBasicAuth,
  getKeyByKid,
  createPhase1ErrorDetails,
} from '@authrim/ar-lib-core';
import { importJWK, decodeProtectedHeader, type CryptoKey } from 'jose';
import { findRoutedDeviceSecret } from './device-secret-account';
import { getRequestAwareIssuerUrl } from './request-issuer';
import {
  evaluateDeviceSecretRevokePolicy,
  type DeviceSecretPolicyErrorCode,
} from './device-secret-policy';

function deviceSecretPolicyErrorResponse(
  c: Context<{ Bindings: Env }>,
  code: DeviceSecretPolicyErrorCode,
  description: string
): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(
    {
      error: 'access_denied',
      error_description: description,
      error_details: createPhase1ErrorDetails(code),
    },
    403
  );
}

/** 1 hour, the `oauth.access_token_expiry` default. */
const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;

/** 1 year: the longest `oauth.refresh_token_expiry`. */
const MAX_REVOCATION_LIFETIME_SECONDS = 31536000;

/**
 * How long a revocation must last: until the token itself expires (its `exp`), and at least as
 * long as the client's access tokens can live (`oauth.access_token_expiry`), which covers the
 * access tokens a refresh token's revocation also revokes. A setting changed after the token was
 * issued therefore never ends a revocation early.
 */
function revocationLifetime(tokenPayload: Record<string, unknown>, accessLifetime: number): number {
  const exp = tokenPayload.exp;
  const remaining =
    typeof exp === 'number' && Number.isFinite(exp) ? Math.ceil(exp - Date.now() / 1000) : 0;
  // Bounded by the longest lifetime a token can be configured with (a refresh token's maximum).
  return Math.min(Math.max(remaining, accessLifetime), MAX_REVOCATION_LIFETIME_SECONDS);
}

/** The access token lifetime the Settings API resolves for the client. */
async function accessTokenLifetime(env: Env, tenantId: string, clientId: string): Promise<number> {
  const value = (
    await resolveEffectiveSettings(env, 'oauth', {
      tenantId,
      clientId,
    })
  )['oauth.access_token_expiry'];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
}
/**
 * Token Revocation Endpoint Handler
 * https://tools.ietf.org/html/rfc7009
 *
 * Allows clients to notify the authorization server that a token is no longer needed
 */
export async function revokeHandler(c: Context<{ Bindings: Env }>) {
  // Verify Content-Type is application/x-www-form-urlencoded
  const contentType = c.req.header('Content-Type');
  if (!contentType || !contentType.includes('application/x-www-form-urlencoded')) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  // Parse form data
  let formData: Record<string, string>;
  try {
    const body = await c.req.parseBody();
    formData = Object.fromEntries(
      Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : ''])
    );
  } catch {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  const token = formData.token;
  const token_type_hint = formData.token_type_hint as
    | 'access_token'
    | 'refresh_token'
    | 'device_secret'
    | undefined;

  // Extract client credentials from either form data or Authorization header
  let client_id = formData.client_id;
  let client_secret = formData.client_secret;

  // P0: Extract client_assertion for private_key_jwt authentication (RFC 7523)
  const client_assertion = formData.client_assertion;
  const client_assertion_type = formData.client_assertion_type;

  // Check for HTTP Basic authentication (client_secret_basic)
  // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    if (!client_id) client_id = basicAuth.credentials.username;
    if (!client_secret) client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error !== 'missing_header' && basicAuth.error !== 'invalid_scheme') {
    // Basic auth was attempted but malformed
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // Validate token parameter
  if (!token) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'token' },
    });
  }

  // Validate client_id (client authentication required for revocation)
  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // RFC 7009 Section 2.1: The authorization server first validates the client credentials
  // Fetch client to verify client_secret via Repository
  const tenantId = getTenantIdFromContext(c);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);
  const authCtx = createAuthContextFromHono(c, tenantId);
  const clientRecord = await authCtx.repositories.client.findByClientId(client_id);

  if (!clientRecord) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // Cast to ClientMetadata for type safety
  const clientMetadata = clientRecord as unknown as ClientMetadata;
  // A wallet client is authenticated by its attestation, which this endpoint does not verify: it
  // is neither a public client nor one with a secret here.
  if (clientMetadata.token_endpoint_auth_method === 'attest_jwt_client_auth') {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // =========================================================================
  // Client Authentication (supports multiple methods)
  // Priority: private_key_jwt > client_secret_basic/post > public client
  // =========================================================================
  let clientAuthenticated = false;

  // P0: private_key_jwt authentication (RFC 7523)
  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    const assertionValidation = await validateClientAssertion(
      client_assertion,
      `${issuerUrl}/revoke`, // Revocation endpoint URL
      clientMetadata,
      { replayProtection: { env: c.env, tenantId } }
    );

    if (!assertionValidation.valid) {
      return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
    }
    clientAuthenticated = true;
  }
  // client_secret_basic or client_secret_post authentication
  else if (clientMetadata.client_secret_hash && client_secret) {
    // Verify client_secret against stored SHA-256 hash
    if (await verifyClientSecretHash(client_secret, clientMetadata.client_secret_hash)) {
      clientAuthenticated = true;
    } else {
      return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
    }
  }
  // P2: Public client - no client_secret_hash required
  // RFC 7009: Public clients can revoke their own tokens
  else if (!clientMetadata.client_secret_hash) {
    // Public client - will verify token ownership later
    clientAuthenticated = true;
  }
  // Confidential client without proper authentication
  else {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // Track if this is a public client for token ownership verification
  const isPublicClient = !clientMetadata.client_secret_hash;
  const log = getLogger(c).module('REVOKE');

  if (token_type_hint === 'device_secret') {
    const tenantId = getTenantIdFromContext(c);
    // The secret lives in its owner's account database, which its route hint names.
    let routedDeviceSecret: Awaited<ReturnType<typeof findRoutedDeviceSecret>>;
    try {
      // Revoked even while its owner is not active, so a reactivation does not revive it.
      routedDeviceSecret = await findRoutedDeviceSecret(c.env, tenantId, token, {
        includeInactiveOwner: true,
      });
    } catch (error) {
      log.error('Failed to read the device secret to revoke', { action: 'revoke' }, error as Error);
      return c.json(
        { error: 'temporarily_unavailable', error_description: 'Device secret is unavailable' },
        503
      );
    }
    const deviceSecret = routedDeviceSecret?.deviceSecret ?? null;
    const nowMs = Date.now();

    if (
      !deviceSecret ||
      deviceSecret.is_active !== 1 ||
      deviceSecret.revoked_at ||
      deviceSecret.expires_at <= nowMs
    ) {
      log.info('Inactive or unknown device secret revoke requested', {
        action: 'revoke',
        type: 'device_secret',
        clientId: client_id,
        isPublicClient,
      });
      return c.body(null, 200);
    }

    const deviceSecretPolicy = evaluateDeviceSecretRevokePolicy(clientMetadata, {
      clientId: deviceSecret.client_id,
      trustGroupId: deviceSecret.trust_group_id,
    });
    if (!deviceSecretPolicy.allowed) {
      log.warn('Device secret revoke denied by caller policy', {
        action: 'revoke',
        type: 'device_secret',
        clientId: client_id,
        callerClass: deviceSecretPolicy.callerClass,
        code: deviceSecretPolicy.code,
      });
      return deviceSecretPolicyErrorResponse(
        c,
        deviceSecretPolicy.code,
        deviceSecretPolicy.description
      );
    }

    const revokeReason =
      deviceSecretPolicy.callerClass === 'native_public_client' ? 'logout' : 'token_revocation';
    await routedDeviceSecret!.repository.revoke(deviceSecret.id, revokeReason, tenantId);

    log.info('Device secret revoke requested', {
      action: 'revoke',
      type: 'device_secret',
      clientId: client_id,
      targetClientId: deviceSecret.client_id,
      targetInstallationId: deviceSecret.installation_id ?? deviceSecret.id,
      isPublicClient,
      callerClass: deviceSecretPolicy.callerClass,
      revokeReason,
    });

    return c.body(null, 200);
  }

  // Parse token to extract claims (without verification yet)
  let tokenPayload;
  try {
    tokenPayload = parseToken(token);
  } catch (error) {
    // Per RFC 7009 Section 2.2: The authorization server responds with HTTP status code 200
    // if the token has been revoked successfully or if the client submitted an invalid token.
    // This is to prevent token scanning attacks.
    log.warn('Failed to parse token for revocation', { action: 'revoke' });
    return c.body(null, 200);
  }

  const jti = tokenPayload.jti as string;
  const tokenClientId = tokenPayload.client_id as string;
  // V2: Extract the version for refresh token operations (the account is resolved below, after the
  // signature and the client are verified: a sub may be the one the app was given)
  const version = typeof tokenPayload.rtv === 'number' ? tokenPayload.rtv : 1;
  // Extract audience for signature verification
  const aud = tokenPayload.aud as string;

  if (!jti) {
    // No JTI, cannot revoke - return success to prevent information disclosure
    return c.body(null, 200);
  }

  // ========== Signature Verification (Security Enhancement) ==========
  // Verify token signature to prevent forged token attacks
  // Without this, an attacker with valid client credentials could forge tokens
  // with arbitrary JTIs and revoke other clients' tokens

  // Load public key for verification
  let publicKey: CryptoKey | undefined;
  let tokenKid: string | undefined;

  // Extract kid from token header
  try {
    const header = decodeProtectedHeader(token);
    tokenKid = header.kid;
  } catch {
    // If we can't decode the header, token is invalid
    log.warn('Failed to decode token header for revocation', { action: 'revoke' });
    return c.body(null, 200);
  }

  // Get matching key from KeyManager DO (with hierarchical caching: memory → KV → DO → env)
  let matchingKey: Awaited<ReturnType<typeof getKeyByKid>>;
  try {
    matchingKey = await getKeyByKid(c.env, getTenantIdFromContext(c), tokenKid);
  } catch (err) {
    // Answering 200 would tell the client the token is revoked while it was never verified
    log.error('Signing keys are unavailable for revocation', { action: 'revoke' }, err as Error);
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  if (matchingKey) {
    try {
      publicKey = (await importJWK(matchingKey, 'RS256')) as CryptoKey;
    } catch (err) {
      log.error('Failed to import public key for revocation', { action: 'revoke' }, err as Error);
      return c.body(null, 200);
    }
  } else {
    log.error('No matching key found for revocation', { action: 'revoke' });
    return c.body(null, 200);
  }

  // Verify token signature
  try {
    const expectedIssuer = issuerUrl;
    if (!expectedIssuer) {
      log.error('ISSUER_URL not configured for revocation', { action: 'revoke' });
      return c.body(null, 200);
    }
    // Use aud from token for audience verification
    await verifyToken(token, publicKey, expectedIssuer, { audience: aud });
  } catch (error) {
    // Token signature verification failed - could be forged token
    log.warn('Token signature verification failed for revocation', { action: 'revoke' });
    return c.body(null, 200);
  }
  // ========== Signature Verification END ==========

  // Verify that the token belongs to the requesting client
  // This prevents clients from revoking each other's tokens
  if (tokenClientId !== client_id) {
    log.warn('Client attempted to revoke token belonging to another client', {
      action: 'revoke',
      clientId: client_id,
      tokenClientId,
    });
    // Per RFC 7009: Return success even if client doesn't own the token
    return c.body(null, 200);
  }

  // The account the token is for: its sealed reference opened for its client (verified above), else
  // its sub.
  const revokedAccount = await resolveIssuedTokenAccount(
    c.env,
    tenantId,
    tokenClientId,
    tokenPayload,
    false
  );
  if (!revokedAccount.ok && revokedAccount.reason === 'unavailable') {
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  const userId = revokedAccount.ok
    ? revokedAccount.userId
    : tokenPayload.authrim_subject_ref === undefined && typeof tokenPayload.sub === 'string'
      ? tokenPayload.sub
      : '';

  // =========================================================================
  // Token Revocation with Cascade Support (RFC 7009 Section 2.1)
  // When revoking refresh_token, SHOULD revoke related access tokens
  // =========================================================================
  const expiresIn = revocationLifetime(
    tokenPayload,
    await accessTokenLifetime(c.env, tenantId, client_id)
  );

  // P1: Helper function for cascade revocation
  const performCascadeRevocation = async (refreshTokenJti: string, familyId?: string) => {
    // RFC 7009: When revoking refresh_token, SHOULD revoke related access tokens
    // Strategy: Revoke the refresh token JTI in access token revocation store as well
    // This ensures any access token with the same JTI pattern is invalidated
    try {
      // Also add the refresh token to the access token revocation list
      // This handles cases where access tokens might share JTI prefix with refresh tokens
      await revokeToken(c.env, refreshTokenJti, expiresIn, undefined, tenantId);

      // Log cascade revocation for audit
      log.info('Cascade revocation triggered', {
        action: 'cascade_revoke',
        refreshTokenJti,
        clientId: tokenClientId,
        userId: userId || 'unknown',
        familyId: familyId || 'unknown',
      });
    } catch (error) {
      // Don't fail the main revocation if cascade fails
      log.error('Cascade revocation failed', { action: 'cascade_revoke' }, error as Error);
    }
  };

  // Determine token type and revoke accordingly
  let revokedTokenType: 'access_token' | 'refresh_token' = 'access_token';

  if (token_type_hint === 'refresh_token') {
    // Revoke refresh token
    await deleteRefreshToken(c.env, jti, tokenClientId, tenantId);
    // P1: Cascade - also revoke related access tokens
    await performCascadeRevocation(jti);
    revokedTokenType = 'refresh_token';
  } else if (token_type_hint === 'access_token') {
    // Revoke access token
    await revokeToken(c.env, jti, expiresIn, undefined, tenantId);
    revokedTokenType = 'access_token';
  } else {
    // No hint provided, try both types
    // First, check if it's a refresh token (V2 API)
    let refreshTokenData: Awaited<ReturnType<typeof getRefreshToken>> = null;
    if (userId) {
      try {
        refreshTokenData = await getRefreshToken(
          c.env,
          userId,
          version,
          tokenClientId,
          jti,
          tenantId
        );
      } catch {
        // Revoking only the access-token form would leave a live refresh token: retryable 503
        return c.json({ error: 'temporarily_unavailable' }, 503);
      }
    }
    if (refreshTokenData) {
      // It's a refresh token
      await deleteRefreshToken(c.env, jti, tokenClientId, tenantId);
      // P1: Cascade - also revoke related access tokens
      const familyId = refreshTokenData.familyId;
      await performCascadeRevocation(jti, familyId);
      revokedTokenType = 'refresh_token';
    } else {
      // Assume it's an access token
      await revokeToken(c.env, jti, expiresIn, undefined, tenantId);
      revokedTokenType = 'access_token';
    }
  }

  // Publish token revocation event (non-blocking)
  const eventType =
    revokedTokenType === 'refresh_token'
      ? TOKEN_EVENTS.REFRESH_REVOKED
      : TOKEN_EVENTS.ACCESS_REVOKED;
  publishEvent(c, {
    type: eventType,
    tenantId,
    data: {
      jti,
      clientId: client_id,
      userId: userId || undefined,
      grantType: 'revocation', // RFC 7009 revocation
    } satisfies TokenEventData,
  }).catch((err: unknown) => {
    log.error(
      'Failed to publish token revocation event',
      { action: 'publish_event', eventType },
      err as Error
    );
  });

  // Audit log for security monitoring
  log.info('Token revoked', {
    action: 'revoke',
    jti,
    type: token_type_hint || 'auto',
    clientId: client_id,
    userId: userId || 'unknown',
    isPublicClient,
  });

  // Per RFC 7009 Section 2.2: The authorization server responds with HTTP status code 200
  // The content of the response body is ignored by the client
  return c.body(null, 200);
}

// =============================================================================
// Batch Revocation Types
// =============================================================================

interface BatchRevokeTokenItem {
  token: string;
  token_type_hint?: 'access_token' | 'refresh_token' | 'device_secret';
}

interface BatchRevokeRequest {
  tokens: BatchRevokeTokenItem[];
}

interface BatchRevokeResultItem {
  token_hint: string;
  // 'invalid': the token cannot be revoked by this request (malformed, not the caller's, bad
  // signature). 'failed': an operational error (storage/DO/transport); the token may still be
  // valid and the request can be retried.
  status: 'revoked' | 'invalid' | 'failed';
}

interface BatchRevokeResponse {
  results: BatchRevokeResultItem[];
  summary: {
    total: number;
    revoked: number;
    invalid: number;
    failed: number;
  };
}

// Default maximum tokens per batch request (KV configurable)
const DEFAULT_BATCH_REVOKE_MAX_TOKENS = 100;

/**
 * Batch Token Revocation Handler
 *
 * Extension of RFC 7009 for batch operations.
 * Allows revoking multiple tokens in a single request.
 *
 * Security:
 * - Client authentication required (same as single revoke)
 * - Only tokens owned by the authenticated client can be revoked
 * - Invalid/forged tokens return "invalid" status (no information disclosure)
 */
export async function batchRevokeHandler(c: Context<{ Bindings: Env }>) {
  // Verify Content-Type is application/json
  const contentType = c.req.header('Content-Type');
  if (!contentType || !contentType.includes('application/json')) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  // Parse JSON body
  let body: BatchRevokeRequest;
  try {
    body = (await c.req.json()) as BatchRevokeRequest;
  } catch {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  // Validate tokens array
  if (!body.tokens || !Array.isArray(body.tokens) || body.tokens.length === 0) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tokens' },
    });
  }

  // Get max tokens limit from KV (with fallback to default)
  // KV key: batch_revoke_max_tokens
  let maxTokens = DEFAULT_BATCH_REVOKE_MAX_TOKENS;
  try {
    const kvValue = await c.env.KV?.get('batch_revoke_max_tokens');
    if (kvValue) {
      const parsed = parseInt(kvValue, 10);
      if (!isNaN(parsed) && parsed > 0) {
        maxTokens = parsed;
      }
    }
  } catch {
    // Use default if KV fails
  }

  if (body.tokens.length > maxTokens) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  // Validate each token item
  for (let i = 0; i < body.tokens.length; i++) {
    const item = body.tokens[i];
    if (!item.token || typeof item.token !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    if (
      item.token_type_hint &&
      item.token_type_hint !== 'access_token' &&
      item.token_type_hint !== 'refresh_token' &&
      item.token_type_hint !== 'device_secret'
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
  }

  // =========================================================================
  // Client Authentication (same as single revoke)
  // =========================================================================

  // Extract client credentials from Authorization header
  let client_id: string | undefined;
  let client_secret: string | undefined;

  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    client_id = basicAuth.credentials.username;
    client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error') {
    // Basic auth was attempted but malformed
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  } else if (authHeader && authHeader.startsWith('Bearer ')) {
    // Support Bearer token for admin API access (not RFC 7009 standard)
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }

  // Validate client_id
  if (!client_id) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // Fetch and verify client
  const tenantId = getTenantIdFromContext(c);
  const authCtx = createAuthContextFromHono(c, tenantId);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);
  const clientRecord = await authCtx.repositories.client.findByClientId(client_id);

  if (!clientRecord) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  const clientMetadata = clientRecord as unknown as ClientMetadata;
  // See the single revocation: an attestation client is not authenticated here.
  if (clientMetadata.token_endpoint_auth_method === 'attest_jwt_client_auth') {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  // Verify client_secret for confidential clients
  if (clientMetadata.client_secret_hash) {
    if (
      !client_secret ||
      !(await verifyClientSecretHash(client_secret, clientMetadata.client_secret_hash))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
    }
  }

  // =========================================================================
  // Batch Revocation Processing
  // =========================================================================

  const accessLifetime = await accessTokenLifetime(c.env, tenantId, client_id);

  // Process all tokens in parallel
  const results = await Promise.allSettled(
    body.tokens.map(async (item): Promise<BatchRevokeResultItem> => {
      const tokenHint =
        item.token.length > 16
          ? `${item.token.substring(0, 8)}...${item.token.substring(item.token.length - 4)}`
          : '***';

      try {
        if (item.token_type_hint === 'device_secret') {
          const tenantId = getTenantIdFromContext(c);
          // Revoked in its owner's account database, which its route hint names.
          const routed = await findRoutedDeviceSecret(c.env, tenantId, item.token, {
            includeInactiveOwner: true,
          });
          if (routed) {
            // The caller may revoke only what the single /revoke lets it revoke (its own secrets,
            // or its trust group's when allowlisted); another client's secret is left as it is.
            const policy = evaluateDeviceSecretRevokePolicy(clientMetadata, {
              clientId: routed.deviceSecret.client_id,
              trustGroupId: routed.deviceSecret.trust_group_id,
            });
            if (!policy.allowed) {
              getLogger(c)
                .module('REVOKE')
                .warn('Batch device secret revoke denied by caller policy', {
                  action: 'batch_revoke',
                  type: 'device_secret',
                  clientId: client_id,
                  callerClass: policy.callerClass,
                  code: policy.code,
                });
              return { token_hint: tokenHint, status: 'invalid' };
            }
            await routed.repository.revoke(
              routed.deviceSecret.id,
              'batch_token_revocation',
              tenantId
            );
          }
          return { token_hint: tokenHint, status: 'revoked' };
        }

        // Parse token to extract claims (a token that does not parse is invalid, not a failure)
        let tokenPayload: ReturnType<typeof parseToken>;
        try {
          tokenPayload = parseToken(item.token);
        } catch {
          return { token_hint: tokenHint, status: 'invalid' };
        }
        // A payload that parses to something other than an object (e.g. JSON null) is not a token
        if (typeof tokenPayload !== 'object' || tokenPayload === null) {
          return { token_hint: tokenHint, status: 'invalid' };
        }
        const jti = tokenPayload.jti as string;
        const tokenClientId = tokenPayload.client_id as string;
        const version = typeof tokenPayload.rtv === 'number' ? tokenPayload.rtv : 1;
        const aud = tokenPayload.aud as string;
        const expiresIn = revocationLifetime(tokenPayload, accessLifetime);

        if (!jti) {
          return { token_hint: tokenHint, status: 'invalid' };
        }

        // Verify token belongs to requesting client
        if (tokenClientId !== client_id) {
          // Cannot revoke other client's tokens
          return { token_hint: tokenHint, status: 'invalid' };
        }

        // Get public key for signature verification
        let publicKey: CryptoKey | undefined;
        let tokenKid: string | undefined;

        try {
          const header = decodeProtectedHeader(item.token);
          tokenKid = header.kid;
        } catch {
          return { token_hint: tokenHint, status: 'invalid' };
        }

        // Get matching key with hierarchical caching (memory → KV → DO → env)
        const matchingKey = await getKeyByKid(c.env, getTenantIdFromContext(c), tokenKid);
        if (matchingKey) {
          try {
            publicKey = (await importJWK(matchingKey, 'RS256')) as CryptoKey;
          } catch {
            return { token_hint: tokenHint, status: 'invalid' };
          }
        }

        if (!publicKey) {
          return { token_hint: tokenHint, status: 'invalid' };
        }

        // Verify token signature
        try {
          if (!issuerUrl) {
            return { token_hint: tokenHint, status: 'invalid' };
          }
          await verifyToken(item.token, publicKey, issuerUrl, { audience: aud });
        } catch {
          return { token_hint: tokenHint, status: 'invalid' };
        }

        // Revoke the token
        if (item.token_type_hint === 'refresh_token') {
          await deleteRefreshToken(c.env, jti, tokenClientId, tenantId);
          await revokeToken(c.env, jti, expiresIn, undefined, tenantId); // Cascade
        } else if (item.token_type_hint === 'access_token') {
          await revokeToken(c.env, jti, expiresIn, undefined, tenantId);
        } else {
          // No hint - check if refresh token first. The family is kept by the account's id: opened
          // from the token's sealed reference (verified above), else its sub.
          const batchAccount = await resolveIssuedTokenAccount(
            c.env,
            tenantId,
            tokenClientId,
            tokenPayload,
            false
          );
          if (!batchAccount.ok && batchAccount.reason === 'unavailable') {
            // Same condition the single /revoke answers with 503: retryable, not an invalid token
            return { token_hint: tokenHint, status: 'failed' };
          }
          const userId = batchAccount.ok
            ? batchAccount.userId
            : tokenPayload.authrim_subject_ref === undefined && typeof tokenPayload.sub === 'string'
              ? tokenPayload.sub
              : '';
          const refreshTokenData = userId
            ? await getRefreshToken(c.env, userId, version, tokenClientId, jti, tenantId)
            : null;
          if (refreshTokenData) {
            await deleteRefreshToken(c.env, jti, tokenClientId, tenantId);
            await revokeToken(c.env, jti, expiresIn, undefined, tenantId); // Cascade
          } else {
            await revokeToken(c.env, jti, expiresIn, undefined, tenantId);
          }
        }

        return { token_hint: tokenHint, status: 'revoked' };
      } catch (error) {
        const log = getLogger(c).module('REVOKE');
        log.error(
          'Failed to process token in batch revocation',
          { action: 'batch_revoke' },
          error as Error
        );
        return { token_hint: tokenHint, status: 'failed' };
      }
    })
  );

  // Aggregate results
  const aggregatedResults: BatchRevokeResultItem[] = results.map((result) => {
    if (result.status === 'fulfilled') {
      return result.value;
    }
    // Promise.allSettled rejected - the outcome is unknown, so report a retryable failure
    return { token_hint: '***', status: 'failed' as const };
  });

  const revokedCount = aggregatedResults.filter((r) => r.status === 'revoked').length;
  const invalidCount = aggregatedResults.filter((r) => r.status === 'invalid').length;
  const failedCount = aggregatedResults.filter((r) => r.status === 'failed').length;

  const response: BatchRevokeResponse = {
    results: aggregatedResults,
    summary: {
      total: body.tokens.length,
      revoked: revokedCount,
      invalid: invalidCount,
      failed: failedCount,
    },
  };

  const log = getLogger(c).module('REVOKE');
  // Publish batch revocation event
  publishEvent(c, {
    type: TOKEN_EVENTS.BATCH_REVOKED,
    tenantId,
    data: {
      clientId: client_id,
      total: body.tokens.length,
      revoked: revokedCount,
      invalid: invalidCount,
      failed: failedCount,
    } satisfies BatchRevokeEventData,
  }).catch((err: unknown) => {
    log.error(
      'Failed to publish batch revocation event',
      { action: 'publish_event' },
      err as Error
    );
  });

  // Audit log
  log.info('Batch revocation completed', {
    action: 'batch_revoke',
    clientId: client_id,
    total: body.tokens.length,
    revoked: revokedCount,
    invalid: invalidCount,
    failed: failedCount,
  });

  // Revocation is idempotent, so a batch with failed items is answered 503: the client retries it
  // instead of treating tokens that may still be valid as done.
  return c.json(response, failedCount > 0 ? 503 : 200);
}
