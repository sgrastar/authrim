import type { Context } from 'hono';
import type { ClientMetadata, Env } from '@authrim/ar-lib-core';
import {
  deleteRefreshToken,
  getRefreshToken,
  resolveIssuedTokenAccount,
  revokeToken,
  parseToken,
  verifyToken,
  getTenantIdFromContext,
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
  getKeyByKid,
  createPhase1ErrorDetails,
  RuntimePortUnavailableError,
} from '@authrim/ar-lib-core';
import { importJWK, decodeProtectedHeader, type CryptoKey } from 'jose';
import { findRoutedDeviceSecret } from './device-secret-account';
import {
  authenticateTokenManagementClient,
  portStoreUnavailable,
  verifyPortJsonBasicHeaderSyntax,
} from './token-management-client-authentication';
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

  // A runtime with ports revokes through its stores, with the token endpoint's client
  // authentication (see revokeWithPorts).
  if (c.env.AUTH_RUNTIME_PORTS) return revokeWithPorts(c, formData);

  const token = formData.token;
  const token_type_hint = formData.token_type_hint as
    | 'access_token'
    | 'refresh_token'
    | 'device_secret'
    | undefined;

  // Validate token parameter
  if (!token) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'token' },
    });
  }

  // RFC 7009 Section 2.1: the client is authenticated first, with its registered method (RFC 7009
  // lets a public client revoke its own tokens).
  const auth = await authenticateTokenManagementClient(c, {
    form: formData,
    endpointPath: '/revoke',
    allowPublicClient: true,
  });
  if (!auth.ok) return auth.response;
  const client_id = auth.clientId;
  const clientMetadata = auth.client;
  const isPublicClient = auth.isPublicClient;
  const tenantId = getTenantIdFromContext(c);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);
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

  // =========================================================================
  // Client Authentication (before buffering/parsing JSON body)
  // =========================================================================
  // The credentials are in the Authorization header (the body is JSON), and checked as the single
  // revocation checks them. A bearer token is not client authentication. On a runtime with ports,
  // reject missing/non-Basic headers syntactically with 401 before reading the body, and defer the
  // database lookup until after batch shape/limit checks in batchRevokeWithPorts.
  let preAuthenticated: { clientId: string; client: ClientMetadata } | null = null;
  if (c.env.AUTH_RUNTIME_PORTS) {
    const headerRefusal = verifyPortJsonBasicHeaderSyntax(c);
    if (headerRefusal) return headerRefusal;
  } else {
    const authHeader = c.req.header('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const auth = await authenticateTokenManagementClient(c, {
      form: {},
      endpointPath: '/revoke/batch',
      allowPublicClient: false,
    });
    if (!auth.ok) return auth.response;
    preAuthenticated = { clientId: auth.clientId, client: auth.client };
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

  // A runtime with ports revokes through its stores (see batchRevokeWithPorts).
  if (c.env.AUTH_RUNTIME_PORTS) return batchRevokeWithPorts(c, body.tokens);
  if (!preAuthenticated) {
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
  }

  const client_id = preAuthenticated.clientId;
  const clientMetadata = preAuthenticated.client;
  const tenantId = getTenantIdFromContext(c);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);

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

// =============================================================================
// A runtime with ports
// =============================================================================

/** The name a runtime with ports refuses by when it has no refresh token family store. */
const REFRESH_FAMILY_STORE = 'refresh_family_store';

/**
 * What a presented token is, judged from what the authorization server signed: its `token_use`
 * claim when it has one (the advisory `token_type_hint` cannot turn an access token into a
 * refresh token), else the hint. Null for a signed artifact that is neither (an ID token).
 */
function presentedTokenUse(
  payload: Record<string, unknown>,
  hint: string | undefined
): 'access' | 'refresh' | null {
  const use = payload.token_use;
  if (use !== undefined) return use === 'access' || use === 'refresh' ? use : null;
  return hint === 'refresh_token' ? 'refresh' : 'access';
}

type PresentedToken =
  | { kind: 'verified'; payload: Record<string, unknown> }
  /** Malformed, signed by a key the tenant does not hold, or by another issuer. */
  | { kind: 'invalid' }
  /** The tenant's verification keys could not be read. */
  | { kind: 'unavailable' };

/** The token's payload once its signature, issuer and audience are verified. */
async function verifyPresentedToken(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  issuerUrl: string,
  token: string
): Promise<PresentedToken> {
  let payload: Record<string, unknown>;
  let kid: string | undefined;
  try {
    payload = parseToken(token);
    kid = decodeProtectedHeader(token).kid;
  } catch {
    return { kind: 'invalid' };
  }
  if (typeof payload !== 'object' || payload === null) return { kind: 'invalid' };
  let jwk: Awaited<ReturnType<typeof getKeyByKid>>;
  try {
    jwk = await getKeyByKid(c.env, tenantId, kid);
  } catch (error) {
    getLogger(c)
      .module('REVOKE')
      .error('Signing keys are unavailable for revocation', { action: 'revoke' }, error as Error);
    return { kind: 'unavailable' };
  }
  if (!jwk || !issuerUrl) return { kind: 'invalid' };
  try {
    const key = (await importJWK(jwk, 'RS256')) as CryptoKey;
    await verifyToken(token, key, issuerUrl, { audience: payload.aud as string });
  } catch {
    return { kind: 'invalid' };
  }
  return { kind: 'verified', payload };
}

/**
 * Revokes a verified token of the caller's own, durably, through the runtime's stores: a refresh
 * token ends the family it belongs to (named by its `fid`, whether or not it is the family's
 * latest token, so an older token of a live family revokes that family too) and its JWT ID is
 * also entered in the revocation store; an access token is entered there. Answers what was
 * revoked, or null for a token that is neither. Throws when a store could not record it: the
 * caller must not answer success then.
 */
async function revokePresentedToken(
  env: Env,
  input: {
    tenantId: string;
    clientId: string;
    jti: string;
    payload: Record<string, unknown>;
    hint: string | undefined;
    expiresIn: number;
  }
): Promise<'access_token' | 'refresh_token' | null> {
  const use = presentedTokenUse(input.payload, input.hint);
  if (use === null) return null;
  if (use === 'refresh') {
    const families = env.AUTH_RUNTIME_PORTS?.refreshTokens;
    if (!families) throw new RuntimePortUnavailableError(REFRESH_FAMILY_STORE);
    const familyJti =
      typeof input.payload.fid === 'string' && input.payload.fid.length > 0
        ? input.payload.fid
        : undefined;
    // False (no live family matched) is not an error: the token is already unusable.
    await families
      .forFamily({ tenantId: input.tenantId, clientId: input.clientId, jti: input.jti })
      .revokeByJtiRpc(input.jti, 'Token revocation requested', familyJti);
  }
  await revokeToken(env, input.jti, input.expiresIn, undefined, input.tenantId);
  return use === 'refresh' ? 'refresh_token' : 'access_token';
}

/** The `device_secret` hint names a Native SSO secret, which a runtime with ports does not serve. */
function unsupportedTokenType(c: Context<{ Bindings: Env }>): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(
    {
      error: 'unsupported_token_type',
      error_description: 'device_secret revocation is not supported',
    },
    400
  );
}

/**
 * RFC 7009 revocation on a runtime with ports. As the handler above, except:
 * - the client is authenticated as at the token endpoint (registered method, enabled client,
 *   the runtime's unmounted methods refused by name);
 * - a refresh token revokes the family it belongs to, current or not;
 * - success (200) is answered only once the revocation is recorded; a store that cannot answer
 *   gives 503, never 500 and never a 200 that did nothing. A token that is unknown, malformed,
 *   not verifiable or another client's is answered 200 without any write (RFC 7009 2.2).
 */
async function revokeWithPorts(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
): Promise<Response> {
  const token = formData.token;
  const hint = formData.token_type_hint as string | undefined;
  if (!token) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'token' },
    });
  }
  const auth = await authenticateTokenManagementClient(c, {
    form: formData,
    endpointPath: '/revoke',
    allowPublicClient: true,
  });
  if (!auth.ok) return auth.response;
  if (hint === 'device_secret') return unsupportedTokenType(c);

  const log = getLogger(c).module('REVOKE');
  const tenantId = getTenantIdFromContext(c);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);
  const presented = await verifyPresentedToken(c, tenantId, issuerUrl, token);
  if (presented.kind === 'unavailable') {
    return portStoreUnavailable(c, 'Signing keys are unavailable');
  }
  if (presented.kind === 'invalid') {
    log.warn('Unverifiable token presented for revocation', { action: 'revoke' });
    return c.body(null, 200);
  }
  const payload = presented.payload;
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!jti) return c.body(null, 200);
  if (payload.client_id !== auth.clientId) {
    log.warn('Client attempted to revoke token belonging to another client', {
      action: 'revoke',
      clientId: auth.clientId,
    });
    return c.body(null, 200);
  }

  const account = await resolveIssuedTokenAccount(c.env, tenantId, auth.clientId, payload, false);
  if (!account.ok && account.reason === 'unavailable') {
    return portStoreUnavailable(c, 'Account state is unavailable');
  }
  const userId = account.ok ? account.userId : undefined;

  let revoked: 'access_token' | 'refresh_token' | null;
  try {
    const expiresIn = revocationLifetime(
      payload,
      await accessTokenLifetime(c.env, tenantId, auth.clientId)
    );
    revoked = await revokePresentedToken(c.env, {
      tenantId,
      clientId: auth.clientId,
      jti,
      payload,
      hint,
      expiresIn,
    });
  } catch (error) {
    log.error('Token revocation could not be recorded', { action: 'revoke' }, error as Error);
    return portStoreUnavailable(c, 'Token state is unavailable');
  }
  if (revoked === null) return c.body(null, 200);

  const eventType =
    revoked === 'refresh_token' ? TOKEN_EVENTS.REFRESH_REVOKED : TOKEN_EVENTS.ACCESS_REVOKED;
  publishEvent(c, {
    type: eventType,
    tenantId,
    data: {
      jti,
      clientId: auth.clientId,
      userId,
      grantType: 'revocation',
    } satisfies TokenEventData,
  }).catch((err: unknown) => {
    log.error(
      'Failed to publish token revocation event',
      { action: 'publish_event', eventType },
      err as Error
    );
  });
  log.info('Token revoked', {
    action: 'revoke',
    jti,
    type: revoked,
    clientId: auth.clientId,
    userId: userId ?? 'unknown',
    isPublicClient: auth.isPublicClient,
  });
  return c.body(null, 200);
}

/**
 * Batch revocation on a runtime with ports: the request is checked as above, the client must be
 * a confidential one authenticated with its registered method in the Authorization header (the
 * body is JSON, so no form credentials), and each token is revoked as `revokeWithPorts` revokes
 * it. A token whose revocation could not be recorded is `failed` and the batch is answered 503.
 */
async function batchRevokeWithPorts(
  c: Context<{ Bindings: Env }>,
  items: BatchRevokeTokenItem[],
  authenticatedClientId?: string
): Promise<Response> {
  if (items.some((item) => item.token_type_hint === 'device_secret')) {
    return unsupportedTokenType(c);
  }
  let clientId = authenticatedClientId;
  if (!clientId) {
    const auth = await authenticateTokenManagementClient(c, {
      form: {},
      endpointPath: '/revoke/batch',
      allowPublicClient: false,
    });
    if (!auth.ok) return auth.response;
    clientId = auth.clientId;
  }

  const log = getLogger(c).module('REVOKE');
  const tenantId = getTenantIdFromContext(c);
  const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);
  let accessLifetime: number;
  try {
    accessLifetime = await accessTokenLifetime(c.env, tenantId, clientId);
  } catch (error) {
    log.error('Token settings are unavailable', { action: 'batch_revoke' }, error as Error);
    return portStoreUnavailable(c, 'Token settings are unavailable');
  }

  const results = await Promise.all(
    items.map(async (item): Promise<BatchRevokeResultItem> => {
      const tokenHint =
        item.token.length > 16
          ? `${item.token.substring(0, 8)}...${item.token.substring(item.token.length - 4)}`
          : '***';
      let payload: Record<string, unknown>;
      try {
        payload = parseToken(item.token);
      } catch {
        return { token_hint: tokenHint, status: 'invalid' };
      }
      if (typeof payload !== 'object' || payload === null) {
        return { token_hint: tokenHint, status: 'invalid' };
      }
      const jti = typeof payload.jti === 'string' ? payload.jti : '';
      if (!jti || payload.client_id !== clientId) {
        return { token_hint: tokenHint, status: 'invalid' };
      }
      const presented = await verifyPresentedToken(c, tenantId, issuerUrl, item.token);
      if (presented.kind === 'unavailable') return { token_hint: tokenHint, status: 'failed' };
      if (presented.kind === 'invalid') return { token_hint: tokenHint, status: 'invalid' };
      try {
        const revoked = await revokePresentedToken(c.env, {
          tenantId,
          clientId,
          jti,
          payload: presented.payload,
          hint: item.token_type_hint,
          expiresIn: revocationLifetime(presented.payload, accessLifetime),
        });
        return { token_hint: tokenHint, status: revoked === null ? 'invalid' : 'revoked' };
      } catch (error) {
        log.error(
          'Failed to process token in batch revocation',
          { action: 'batch_revoke' },
          error as Error
        );
        return { token_hint: tokenHint, status: 'failed' };
      }
    })
  );

  const summary = {
    total: items.length,
    revoked: results.filter((r) => r.status === 'revoked').length,
    invalid: results.filter((r) => r.status === 'invalid').length,
    failed: results.filter((r) => r.status === 'failed').length,
  };
  publishEvent(c, {
    type: TOKEN_EVENTS.BATCH_REVOKED,
    tenantId,
    data: { clientId, ...summary } satisfies BatchRevokeEventData,
  }).catch((err: unknown) => {
    log.error(
      'Failed to publish batch revocation event',
      { action: 'publish_event' },
      err as Error
    );
  });
  log.info('Batch revocation completed', {
    action: 'batch_revoke',
    clientId,
    ...summary,
  });
  const response: BatchRevokeResponse = { results, summary };
  return c.json(response, summary.failed > 0 ? 503 : 200);
}
