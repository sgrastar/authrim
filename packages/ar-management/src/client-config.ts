import {
  clientEnableBlockers,
  requiresClientConfigurationValidation,
} from './client-configuration';
import { classifyClientTrustTransition } from './client-trust';
import { clientKeySettingsProblem } from './admin-client-advanced';
/**
 * RFC 7592 - OAuth 2.0 Dynamic Client Registration Management Protocol
 * https://www.rfc-editor.org/rfc/rfc7592.html
 *
 * This module implements the Client Configuration Endpoint which allows
 * registered clients to manage their own configuration using a
 * registration_access_token.
 *
 * Endpoints:
 * - GET /clients/:client_id - Read client configuration
 * - PUT /clients/:client_id - Update client configuration
 * - DELETE /clients/:client_id - Delete client registration
 */

import { validatePairwiseClientMetadata } from './pairwise-client-validation';
import { runLiteGuardedWrite } from './lite-mode-guard';
import type { Context } from 'hono';
import { dynamicClientRegistrationRefusal, type Env } from '@authrim/ar-lib-core';
import type { ClientRegistrationResponse, ClientMetadata } from '@authrim/ar-lib-core';
import {
  getClientCached,
  timingSafeEqual,
  arrayBufferToBase64Url,
  createAuthContextFromHono,
  getRequestCache,
  type DatabaseAdapter,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  // Audit logging
  createAuditLog,
  // Event publishing
  publishEvent,
  CLIENT_EVENTS,
  // Cache key builder
  buildKVKey,
  getTenantIdFromContext,
  validateWebhookUrl,
  GRANT_TYPES,
  SUPPORTED_JWE_ALG,
  SUPPORTED_JWE_ENC,
  CLIENT_ASSERTION_SIGNING_ALGS,
  FAPI2_MESSAGE_SIGNING_ALGS,
  resolveProtocolSettings,
} from '@authrim/ar-lib-core';
import {
  isOIDCSigningAlgorithm,
  resolveIDTokenSigningAlgorithm,
  type IDTokenSigningPolicy,
} from '@authrim/ar-lib-core/utils/oidc-signing';
import { getRequestAwareIssuerUrl } from './request-issuer';
import {
  disableTenantDiscoveryAliasDirectory,
  resolveTenantDiscoveryAliasDirectoryInput,
} from './tenant-alias-directory';
import { readIDTokenSigningPolicy, refuseIDTokenSigningAlgorithm } from './id-token-signing-policy';
import { REDIRECT_URI_POLICY_DESCRIPTION, redirectUriRefusedByPolicy } from './redirect-uri-policy';

const VALID_GRANT_TYPES: ReadonlySet<string> = new Set([
  GRANT_TYPES.AUTHORIZATION_CODE,
  GRANT_TYPES.REFRESH_TOKEN,
  GRANT_TYPES.CLIENT_CREDENTIALS,
  GRANT_TYPES.DEVICE_CODE,
  GRANT_TYPES.CIBA,
  GRANT_TYPES.TOKEN_EXCHANGE,
]);

function isLoopbackRedirectHost(hostname: string): boolean {
  // URL.hostname writes an IPv6 address in brackets.
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

/**
 * Validate URI for security (HTTPS required, no fragments, no dangerous schemes)
 *
 * @param uri - URI to validate
 * @param fieldName - Field name for error messages
 * @returns Error message if invalid, null if valid
 */
function validateSecureUri(uri: string, fieldName: string): string | null {
  try {
    const parsed = new URL(uri);

    // Block dangerous schemes (javascript:, data:, file:, etc.)
    const allowedSchemes = ['https:', 'http:'];
    if (!allowedSchemes.includes(parsed.protocol)) {
      return `${fieldName} must use HTTP or HTTPS scheme`;
    }

    // HTTPS required (allow loopback HTTP for development only)
    if (parsed.protocol !== 'https:' && !isLoopbackRedirectHost(parsed.hostname)) {
      return `${fieldName} must use HTTPS except for loopback development callbacks`;
    }

    // Fragment identifiers not allowed (security: prevents token leakage via Referer)
    if (parsed.hash) {
      return `${fieldName} must not contain fragment identifiers`;
    }

    return null;
  } catch {
    return `${fieldName} must be a valid URI`;
  }
}

/**
 * Validate server-to-server callback URIs that Authrim will actively fetch.
 *
 * These need the normal OIDC URI checks plus SSRF protection because they are
 * outbound requests from Authrim infrastructure.
 */
function validateOutboundCallbackUri(uri: string, fieldName: string): string | null {
  const result = validateWebhookUrl(uri, true);
  if (result.valid) {
    return null;
  }

  if (result.error === 'Webhook URL must use HTTPS') {
    return `${fieldName} must use HTTPS (except localhost for development)`;
  }

  if (result.error === 'Fragment identifiers are not allowed in webhook URLs') {
    return `${fieldName} must not contain fragment identifiers`;
  }

  if (result.error === 'Invalid URL format') {
    return `${fieldName} must be a valid URI`;
  }

  return `${fieldName} cannot point to internal addresses`;
}

/**
 * Validate redirect_uris array for security
 *
 * @param uris - Array of redirect URIs
 * @returns Error message if invalid, null if valid
 */
function validateRedirectUris(uris: unknown): string | null {
  if (!Array.isArray(uris)) {
    return 'redirect_uris must be an array';
  }

  for (const uri of uris) {
    if (typeof uri !== 'string') {
      return 'All redirect_uris must be strings';
    }

    const error = validateSecureUri(uri, 'redirect_uri');
    if (error) {
      return error;
    }
  }

  return null;
}

function isCharArrayLike(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.length === 1)
  );
}

/**
 * Validate client update request body for security
 *
 * Critical: Prevents SSRF, Open Redirect, and injection attacks
 *
 * @param body - Request body
 * @returns Error response if invalid, null if valid
 */
function validateUpdateRequest(
  body: Partial<ClientMetadata>
): { error: string; error_description: string } | null {
  if (
    typeof body.scope === 'string' &&
    body.scope.split(/\s+/u).filter(Boolean).includes('customer_profile:write')
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: 'customer_profile:write can only be granted by an administrator',
    };
  }
  if (body.jwks !== undefined && body.jwks_uri !== undefined) {
    return {
      error: 'invalid_client_metadata',
      error_description: 'jwks and jwks_uri must not both be provided',
    };
  }
  if (
    body.token_endpoint_auth_signing_alg !== undefined &&
    !CLIENT_ASSERTION_SIGNING_ALGS.includes(
      body.token_endpoint_auth_signing_alg as (typeof CLIENT_ASSERTION_SIGNING_ALGS)[number]
    )
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: `token_endpoint_auth_signing_alg must be one of: ${CLIENT_ASSERTION_SIGNING_ALGS.join(', ')}`,
    };
  }
  if (
    body.id_token_signed_response_alg !== undefined &&
    !isOIDCSigningAlgorithm(body.id_token_signed_response_alg)
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: 'id_token_signed_response_alg must be one of: RS256, ES256, PS256',
    };
  }
  if (
    body.userinfo_signed_response_alg !== undefined &&
    body.userinfo_signed_response_alg !== 'none' &&
    !isOIDCSigningAlgorithm(body.userinfo_signed_response_alg)
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: 'userinfo_signed_response_alg must be one of: none, RS256, ES256',
    };
  }
  if (
    body.authorization_signed_response_alg !== undefined &&
    !isOIDCSigningAlgorithm(body.authorization_signed_response_alg)
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: 'authorization_signed_response_alg must be one of: RS256, ES256',
    };
  }
  if (
    body.authorization_encrypted_response_alg !== undefined &&
    !SUPPORTED_JWE_ALG.includes(
      body.authorization_encrypted_response_alg as (typeof SUPPORTED_JWE_ALG)[number]
    )
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: `authorization_encrypted_response_alg must be one of: ${SUPPORTED_JWE_ALG.join(', ')}`,
    };
  }
  if (
    body.authorization_encrypted_response_enc !== undefined &&
    !SUPPORTED_JWE_ENC.includes(
      body.authorization_encrypted_response_enc as (typeof SUPPORTED_JWE_ENC)[number]
    )
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description: `authorization_encrypted_response_enc must be one of: ${SUPPORTED_JWE_ENC.join(', ')}`,
    };
  }
  if (
    (body.authorization_encrypted_response_alg === undefined) !==
    (body.authorization_encrypted_response_enc === undefined)
  ) {
    return {
      error: 'invalid_client_metadata',
      error_description:
        'authorization_encrypted_response_alg and authorization_encrypted_response_enc must be provided together',
    };
  }

  // Validate grant_types if provided
  if (body.grant_types !== undefined) {
    if (!Array.isArray(body.grant_types)) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'grant_types must be an array',
      };
    }
    if (body.grant_types.some((grantType) => typeof grantType !== 'string')) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'All grant_types must be strings',
      };
    }
    if (isCharArrayLike(body.grant_types)) {
      return {
        error: 'invalid_client_metadata',
        error_description:
          'grant_types appears malformed. Send grant type values, not character arrays.',
      };
    }
    if (body.grant_types.length === 0) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'grant_types must be a non-empty array',
      };
    }
    for (const grantType of body.grant_types) {
      if (!VALID_GRANT_TYPES.has(grantType)) {
        return {
          error: 'invalid_client_metadata',
          error_description: `Unsupported grant_type: ${grantType}`,
        };
      }
    }
  }

  // Validate response_types if provided
  if (body.response_types !== undefined) {
    if (!Array.isArray(body.response_types)) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'response_types must be an array',
      };
    }
    if (body.response_types.some((responseType) => typeof responseType !== 'string')) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'All response_types must be strings',
      };
    }
    if (isCharArrayLike(body.response_types)) {
      return {
        error: 'invalid_client_metadata',
        error_description:
          'response_types appears malformed. Send response type values, not character arrays.',
      };
    }
  }

  // Validate jwks_uri if provided. This URI is fetched server-side later, so
  // reject internal/metadata targets at configuration time as well.
  if (body.jwks_uri !== undefined) {
    if (typeof body.jwks_uri !== 'string') {
      return {
        error: 'invalid_client_metadata',
        error_description: 'jwks_uri must be a string',
      };
    }
    const error = validateOutboundCallbackUri(body.jwks_uri, 'jwks_uri');
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate redirect_uris if provided
  if (body.redirect_uris !== undefined) {
    const error = validateRedirectUris(body.redirect_uris);
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate backchannel_logout_uri if provided
  if (body.backchannel_logout_uri !== undefined) {
    if (typeof body.backchannel_logout_uri !== 'string') {
      return {
        error: 'invalid_client_metadata',
        error_description: 'backchannel_logout_uri must be a string',
      };
    }
    const error = validateOutboundCallbackUri(
      body.backchannel_logout_uri,
      'backchannel_logout_uri'
    );
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate frontchannel_logout_uri if provided
  if (body.frontchannel_logout_uri !== undefined) {
    if (typeof body.frontchannel_logout_uri !== 'string') {
      return {
        error: 'invalid_client_metadata',
        error_description: 'frontchannel_logout_uri must be a string',
      };
    }
    const error = validateSecureUri(body.frontchannel_logout_uri, 'frontchannel_logout_uri');
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate initiate_login_uri if provided
  if (body.initiate_login_uri !== undefined) {
    if (typeof body.initiate_login_uri !== 'string') {
      return {
        error: 'invalid_client_metadata',
        error_description: 'initiate_login_uri must be a string',
      };
    }
    const error = validateSecureUri(body.initiate_login_uri, 'initiate_login_uri');
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate login_ui_url if provided
  if (body.login_ui_url !== undefined) {
    if (typeof body.login_ui_url !== 'string') {
      return {
        error: 'invalid_client_metadata',
        error_description: 'login_ui_url must be a string',
      };
    }
    const error = validateSecureUri(body.login_ui_url, 'login_ui_url');
    if (error) {
      return { error: 'invalid_client_metadata', error_description: error };
    }
  }

  // Validate post_logout_redirect_uris if provided
  if (body.post_logout_redirect_uris !== undefined) {
    if (!Array.isArray(body.post_logout_redirect_uris)) {
      return {
        error: 'invalid_client_metadata',
        error_description: 'post_logout_redirect_uris must be an array',
      };
    }
    for (const uri of body.post_logout_redirect_uris) {
      if (typeof uri !== 'string') {
        return {
          error: 'invalid_client_metadata',
          error_description: 'All post_logout_redirect_uris must be strings',
        };
      }
      const error = validateSecureUri(uri, 'post_logout_redirect_uri');
      if (error) {
        return { error: 'invalid_client_metadata', error_description: error };
      }
    }
  }

  return null;
}

/**
 * Validate registration_access_token from Authorization header
 *
 * Security considerations:
 * - Uses timing-safe comparison to prevent timing attacks
 * - Token is hashed (SHA-256) before comparison
 * - Returns null on any validation failure (no information leakage)
 *
 * @param c - Hono context
 * @returns client_id if valid, null otherwise
 */
async function validateRegistrationAccessToken(
  c: Context<{ Bindings: Env }>
): Promise<string | null> {
  const authHeader = c.req.header('Authorization');

  // Check for Bearer token
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7); // Remove 'Bearer ' prefix
  const clientId = c.req.param('client_id')!;

  if (!clientId || !token) {
    return null;
  }

  // Fetch client from D1/cache
  const client = await getClientCached(c, c.env, clientId, { includeDisabled: true });
  if (!client) {
    return null;
  }

  // Check if registration_access_token_hash exists
  const storedHash = client.registration_access_token_hash as string | null;
  if (!storedHash) {
    // Client doesn't have a registration_access_token (legacy client)
    return null;
  }

  // Hash the provided token
  const encoder = new TextEncoder();
  const tokenData = encoder.encode(token);
  const tokenHashBuffer = await crypto.subtle.digest('SHA-256', tokenData);
  const tokenHash = arrayBufferToBase64Url(tokenHashBuffer);

  // Timing-safe comparison
  if (!timingSafeEqual(tokenHash, storedHash)) {
    return null;
  }

  return clientId;
}

/**
 * Build client metadata response (excludes sensitive fields)
 *
 * Per RFC 7592, the response MUST NOT include:
 * - client_secret (security risk)
 * - registration_access_token (already possessed by client)
 *
 * @param client - Client data from database
 * @param issuerUrl - ISSUER_URL for building registration_client_uri
 * @returns Client metadata suitable for response
 */
function buildClientResponse(
  client: ClientMetadata,
  issuerUrl: string,
  idTokenSigning: IDTokenSigningPolicy
): Partial<ClientRegistrationResponse> {
  const response: Partial<ClientRegistrationResponse> = {
    client_id: client.client_id,
    // registration_client_uri is dynamically generated
    registration_client_uri: `${issuerUrl}/clients/${client.client_id}`,
  };

  // Add optional fields if present
  if (client.client_name) response.client_name = client.client_name;
  if (client.redirect_uris) response.redirect_uris = client.redirect_uris;
  if (client.grant_types) response.grant_types = client.grant_types;
  if (client.response_types) response.response_types = client.response_types;
  if (client.token_endpoint_auth_method)
    response.token_endpoint_auth_method = client.token_endpoint_auth_method;
  if (client.token_endpoint_auth_signing_alg)
    response.token_endpoint_auth_signing_alg = client.token_endpoint_auth_signing_alg;
  if (client.scope) response.scope = client.scope;
  if (client.contacts) response.contacts = client.contacts;
  if (client.logo_uri) response.logo_uri = client.logo_uri;
  if (client.client_uri) response.client_uri = client.client_uri;
  if (client.policy_uri) response.policy_uri = client.policy_uri;
  if (client.tos_uri) response.tos_uri = client.tos_uri;
  if (client.jwks_uri) response.jwks_uri = client.jwks_uri;
  if (client.jwks) response.jwks = client.jwks;
  if (client.subject_type) response.subject_type = client.subject_type;
  if (client.sector_identifier_uri) response.sector_identifier_uri = client.sector_identifier_uri;
  if (client.userinfo_signed_response_alg)
    response.userinfo_signed_response_alg = client.userinfo_signed_response_alg;
  // The algorithm the app's ID tokens are actually signed with: its own, or the tenant's (named
  // when it is not RS256, which an omitted value means).
  let idTokenAlgorithm: string | undefined = client.id_token_signed_response_alg;
  try {
    idTokenAlgorithm = resolveIDTokenSigningAlgorithm(client, idTokenSigning);
  } catch {
    // An unsupported stored value is reported as stored.
  }
  if (idTokenAlgorithm && (client.id_token_signed_response_alg || idTokenAlgorithm !== 'RS256'))
    response.id_token_signed_response_alg = idTokenAlgorithm;
  if (client.request_object_signing_alg)
    response.request_object_signing_alg = client.request_object_signing_alg;
  if (client.authorization_signed_response_alg)
    response.authorization_signed_response_alg = client.authorization_signed_response_alg;
  if (client.authorization_encrypted_response_alg)
    response.authorization_encrypted_response_alg = client.authorization_encrypted_response_alg;
  if (client.authorization_encrypted_response_enc)
    response.authorization_encrypted_response_enc = client.authorization_encrypted_response_enc;
  if (client.post_logout_redirect_uris)
    response.post_logout_redirect_uris = client.post_logout_redirect_uris;
  if (client.backchannel_logout_uri)
    response.backchannel_logout_uri = client.backchannel_logout_uri;
  if (client.backchannel_logout_session_required !== undefined)
    response.backchannel_logout_session_required = client.backchannel_logout_session_required;
  if (client.frontchannel_logout_uri)
    response.frontchannel_logout_uri = client.frontchannel_logout_uri;
  if (client.frontchannel_logout_session_required !== undefined)
    response.frontchannel_logout_session_required = client.frontchannel_logout_session_required;
  // OIDC 3rd Party Initiated Login
  if (client.initiate_login_uri) response.initiate_login_uri = client.initiate_login_uri;

  // Timestamps
  if (client.created_at) {
    // Convert to Unix timestamp if stored in milliseconds
    const createdAt =
      typeof client.created_at === 'number' && client.created_at > 1e12
        ? Math.floor(client.created_at / 1000)
        : client.created_at;
    response.client_id_issued_at = createdAt;
  }

  // client_secret_expires_at (0 = never expires)
  response.client_secret_expires_at = 0;

  return response;
}

/**
 * GET /clients/:client_id - Read Client Configuration
 *
 * RFC 7592 Section 2.1
 *
 * Returns the current configuration of a registered client.
 * Requires valid registration_access_token in Authorization header.
 */
export async function clientConfigGetHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  // The platform can turn dynamic client registration off for tenants.
  const capabilityRefusal = await dynamicClientRegistrationRefusal(c.env);
  if (capabilityRefusal) return c.json(capabilityRefusal, 403);
  try {
    const tenantId = getTenantIdFromContext(c);
    const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);

    // Validate registration_access_token
    const clientId = await validateRegistrationAccessToken(c);
    if (!clientId) {
      // RFC 7592: Return 401 with invalid_token error
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Invalid or missing registration_access_token',
        },
        401
      );
    }

    // Fetch client data
    const client = await getClientCached(c, c.env, clientId, { includeDisabled: true });
    if (!client) {
      // Should not happen if validateRegistrationAccessToken passed
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Client not found',
        },
        404
      );
    }

    // Build response (excludes sensitive fields)
    const idTokenSigning = await readIDTokenSigningPolicy(c, tenantId);
    if (idTokenSigning instanceof Response) return idTokenSigning;
    const response = buildClientResponse(client, issuerUrl, idTokenSigning);

    const log = getLogger(c).module('RFC7592');
    // Publish event (non-blocking)
    publishEvent(c, {
      type: CLIENT_EVENTS.CONFIG_READ,
      tenantId,
      data: { clientId },
    }).catch((err) =>
      log.error('Failed to publish config read event', { action: 'config_read' }, err as Error)
    );

    log.info('Client config read', { action: 'config_read', clientId });

    return c.json(response, 200, {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
  } catch (error) {
    const log = getLogger(c).module('RFC7592');
    log.error('Client config GET error', { action: 'config_read' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * PUT /clients/:client_id - Update Client Configuration
 *
 * RFC 7592 Section 2.2
 *
 * Updates the configuration of a registered client.
 * The request body contains the complete updated client metadata.
 * Requires valid registration_access_token in Authorization header.
 */
async function clientConfigUpdateUnguarded(
  c: Context<{ Bindings: Env }>,
  prevalidated?: {
    clientId: string;
    body: Partial<ClientMetadata> | null;
  }
): Promise<Response> {
  try {
    const tenantId = getTenantIdFromContext(c);
    const issuerUrl = getRequestAwareIssuerUrl(c, tenantId);

    // Validate registration_access_token
    const clientId = prevalidated?.clientId ?? (await validateRegistrationAccessToken(c));
    if (!clientId) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Invalid or missing registration_access_token',
        },
        401
      );
    }

    // Parse request body
    const body = prevalidated
      ? prevalidated.body
      : ((await c.req.json().catch(() => null)) as Partial<ClientMetadata> | null);
    if (!body) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid or missing request body',
        },
        400
      );
    }

    // RFC 7592: client_id in body must match URL parameter if present
    if (body.client_id && body.client_id !== clientId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'client_id in request body does not match URL',
        },
        400
      );
    }

    // Security: Validate all URIs to prevent SSRF and Open Redirect attacks
    const validationError = validateUpdateRequest(body);
    if (validationError) {
      return c.json(validationError, 400);
    }
    const idTokenAlgorithmError = await refuseIDTokenSigningAlgorithm(
      c,
      tenantId,
      body.id_token_signed_response_alg,
      'invalid_client_metadata'
    );
    if (idTokenAlgorithmError) return idTokenAlgorithmError;

    // FAPI can be set per client, so validate with the settings as they apply to this client.
    const systemSettings = await resolveProtocolSettings(c.env, tenantId, {
      clientId,
      sections: ['fapi'],
    });
    if (
      systemSettings.fapi.enabled === true &&
      body.token_endpoint_auth_signing_alg &&
      !FAPI2_MESSAGE_SIGNING_ALGS.includes(
        body.token_endpoint_auth_signing_alg as (typeof FAPI2_MESSAGE_SIGNING_ALGS)[number]
      )
    ) {
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description:
            'token_endpoint_auth_signing_alg is not allowed by the active FAPI profile',
        },
        400
      );
    }
    const messageSigning = systemSettings.fapi.messageSigning;
    if (
      messageSigning?.enabled === true &&
      body.authorization_signed_response_alg &&
      !((messageSigning.authorizationSigningAlgorithms ?? ['ES256']) as string[]).includes(
        body.authorization_signed_response_alg
      )
    ) {
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description:
            'authorization_signed_response_alg is not allowed by the active FAPI profile',
        },
        400
      );
    }

    // Fetch existing client
    if (Object.prototype.hasOwnProperty.call(body, 'enabled'))
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description: 'enabled can only be changed by an administrator',
        },
        400
      );
    const existingClient = await getClientCached(c, c.env, clientId, { includeDisabled: true });
    if (!existingClient) {
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Client not found',
        },
        404
      );
    }
    // Match the SQL writer: scalar null retains its value; JSON null clears it.
    const jsonFields = new Set([
      'redirect_uris',
      'grant_types',
      'response_types',
      'contacts',
      'jwks',
      'post_logout_redirect_uris',
    ]);
    const scalarFields = new Set([
      'client_name',
      'scope',
      'logo_uri',
      'client_uri',
      'policy_uri',
      'tos_uri',
      'jwks_uri',
      'subject_type',
      'sector_identifier_uri',
      'token_endpoint_auth_signing_alg',
      'id_token_signed_response_alg',
      'userinfo_signed_response_alg',
      'request_object_signing_alg',
      'authorization_signed_response_alg',
      'authorization_encrypted_response_alg',
      'authorization_encrypted_response_enc',
      'backchannel_logout_uri',
      'frontchannel_logout_uri',
      'initiate_login_uri',
      'login_ui_url',
    ]);
    const booleanFields = new Set([
      'backchannel_logout_session_required',
      'frontchannel_logout_session_required',
    ]);
    const previousClient: Record<string, unknown> = { ...existingClient };
    // Compare the persisted representation so omitted legacy fields do not become trust edits.
    for (const field of [...jsonFields, ...scalarFields]) {
      previousClient[field] ??= null;
    }
    for (const field of booleanFields) previousClient[field] = Boolean(previousClient[field]);
    const effectiveClient = { ...previousClient };
    const updates = body as Record<string, unknown>;
    for (const field of jsonFields) {
      effectiveClient[field] =
        updates[field] !== undefined ? updates[field] || null : (effectiveClient[field] ?? null);
    }
    for (const field of scalarFields) {
      effectiveClient[field] = updates[field] ?? effectiveClient[field] ?? null;
    }
    for (const field of booleanFields) {
      effectiveClient[field] = Boolean(
        updates[field] !== undefined ? updates[field] : effectiveClient[field]
      );
    }
    // OIDC Core 8.1, as at registration: the pairwise configuration the client would have after
    // this update (what the body leaves out is what it has now).
    {
      const effectiveRedirectUris = Array.isArray(body.redirect_uris)
        ? body.redirect_uris
        : Array.isArray(existingClient.redirect_uris)
          ? existingClient.redirect_uris
          : [];
      // As the update stores them: a value the body leaves out or sets to null stays as it is.
      const effectiveSectorUri =
        body.sector_identifier_uri ?? existingClient.sector_identifier_uri ?? null;
      const pairwiseError = await validatePairwiseClientMetadata({
        subjectType: body.subject_type ?? existingClient.subject_type ?? 'public',
        allowIncomplete: true,
        redirectUris: effectiveRedirectUris,
        sectorIdentifierUri: effectiveSectorUri,
        // Whenever the subject type, the sector URI or the redirect URIs are in the update, the
        // sector document is fetched and checked against the effective values.
        checkSectorContent:
          body.subject_type !== undefined ||
          body.sector_identifier_uri != null ||
          Array.isArray(body.redirect_uris),
      });
      if (pairwiseError) return c.json(pairwiseError, 400);
    }
    // The tenant's redirect URI policy, as at registration and authorize.
    if (Array.isArray(body.redirect_uris)) {
      let refusedRedirectUri: string | null;
      try {
        refusedRedirectUri = await redirectUriRefusedByPolicy(c.env, tenantId, {
          redirectUris: body.redirect_uris,
          applicationType: existingClient.application_type ?? 'web',
          clientId,
        });
      } catch {
        return c.json({ error: 'server_error', error_description: 'Failed to update client' }, 500);
      }
      if (refusedRedirectUri) {
        return c.json(
          {
            error: 'invalid_redirect_uri',
            error_description: `${REDIRECT_URI_POLICY_DESCRIPTION}: ${refusedRedirectUri}`,
          },
          400
        );
      }
    }
    if (
      systemSettings.fapi.enabled === true &&
      (body.token_endpoint_auth_method ?? existingClient.token_endpoint_auth_method) !==
        'private_key_jwt'
    ) {
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description:
            'token_endpoint_auth_method must be private_key_jwt for the active FAPI profile',
        },
        400
      );
    }

    const level = classifyClientTrustTransition({
      before: previousClient,
      after: effectiveClient,
    });
    const validateConfiguration = requiresClientConfigurationValidation(
      existingClient.enabled,
      level
    );
    if (validateConfiguration) {
      const missing = clientEnableBlockers(effectiveClient);
      if (missing.length)
        return c.json({ error: 'client_configuration_required_to_enable', missing }, 400);
    }
    if (
      validateConfiguration ||
      body.jwks !== undefined ||
      body.jwks_uri !== undefined ||
      body.token_endpoint_auth_signing_alg !== undefined
    ) {
      const keyError = await clientKeySettingsProblem(
        effectiveClient,
        typeof effectiveClient.token_endpoint_auth_method === 'string'
          ? effectiveClient.token_endpoint_auth_method
          : 'client_secret_basic',
        true,
        false
      );
      if (keyError)
        return c.json({ error: 'invalid_client_metadata', error_description: keyError }, 400);
    }

    // Build complete update SQL with all updatable fields
    const coreAdapter: DatabaseAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const now = Math.max(Date.now(), (existingClient.updated_at ?? 0) + 1);
    try {
      const updated = await coreAdapter.execute(
        `
        UPDATE oauth_clients SET
          client_name = ?,
          redirect_uris = ?,
          grant_types = ?,
          response_types = ?,
          scope = ?,
          contacts = ?,
          logo_uri = ?,
          client_uri = ?,
          policy_uri = ?,
          tos_uri = ?,
          jwks_uri = ?,
          jwks = ?,
          subject_type = ?,
          sector_identifier_uri = ?,
          token_endpoint_auth_signing_alg = ?,
          id_token_signed_response_alg = ?,
          userinfo_signed_response_alg = ?,
          request_object_signing_alg = ?,
          authorization_signed_response_alg = ?,
          authorization_encrypted_response_alg = ?,
          authorization_encrypted_response_enc = ?,
          post_logout_redirect_uris = ?,
          backchannel_logout_uri = ?,
          backchannel_logout_session_required = ?,
          frontchannel_logout_uri = ?,
          frontchannel_logout_session_required = ?,
          initiate_login_uri = ?,
          login_ui_url = ?,
          updated_at = ?
        WHERE tenant_id = ? AND client_id = ? AND updated_at = ?
        `,
        [
          // Persist the same effective settings that passed validation.
          ...[
            'client_name',
            'redirect_uris',
            'grant_types',
            'response_types',
            'scope',
            'contacts',
            'logo_uri',
            'client_uri',
            'policy_uri',
            'tos_uri',
            'jwks_uri',
            'jwks',
            'subject_type',
            'sector_identifier_uri',
            'token_endpoint_auth_signing_alg',
            'id_token_signed_response_alg',
            'userinfo_signed_response_alg',
            'request_object_signing_alg',
            'authorization_signed_response_alg',
            'authorization_encrypted_response_alg',
            'authorization_encrypted_response_enc',
            'post_logout_redirect_uris',
            'backchannel_logout_uri',
            'backchannel_logout_session_required',
            'frontchannel_logout_uri',
            'frontchannel_logout_session_required',
            'initiate_login_uri',
            'login_ui_url',
          ].map((field) => {
            const value = effectiveClient[field];
            if (jsonFields.has(field)) return value === null ? null : JSON.stringify(value);
            if (booleanFields.has(field)) return value ? 1 : 0;
            return value;
          }),
          // Timestamp
          now,
          // WHERE clause
          tenantId,
          clientId,
          existingClient.updated_at,
        ]
      );
      if (!updated.rowsAffected)
        return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);
    } catch (updateError) {
      const log = getLogger(c).module('RFC7592');
      log.error('D1 UPDATE error', { action: 'config_update', clientId }, updateError as Error);
      throw updateError;
    }

    const log = getLogger(c).module('RFC7592');
    // Invalidate cache (use same key format as kv.ts getClient)
    const cacheKey = buildKVKey('client', clientId, tenantId);
    await c.env.CLIENTS_CACHE.delete(cacheKey).catch(() => {
      log.warn('Failed to invalidate client cache', { action: 'config_update', clientId });
    });
    getRequestCache(c).clients.delete(`${tenantId}:${clientId}:include-disabled`);
    getRequestCache(c).clients.delete(`${tenantId}:${clientId}`);

    // Fetch updated client and return response
    const updatedClient = await getClientCached(c, c.env, clientId, { includeDisabled: true });
    if (!updatedClient) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const idTokenSigning = await readIDTokenSigningPolicy(c, tenantId);
    if (idTokenSigning instanceof Response) return idTokenSigning;
    const response = buildClientResponse(updatedClient, issuerUrl, idTokenSigning);

    // Audit log (non-blocking) - client self-modification is security-relevant
    createAuditLog(c.env, {
      tenantId,
      userId: clientId, // Client acting on its own behalf
      action: 'client.config.updated',
      resource: 'oauth_clients',
      resourceId: clientId,
      ipAddress: c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown',
      userAgent: c.req.header('User-Agent')?.substring(0, 256) || 'unknown',
      metadata: JSON.stringify({ method: 'PUT', endpoint: '/clients/:client_id' }),
      severity: 'info',
    }).catch((err) =>
      log.error('Failed to create audit log', { action: 'config_update' }, err as Error)
    );

    // Publish event (non-blocking)
    publishEvent(c, {
      type: CLIENT_EVENTS.CONFIG_UPDATED,
      tenantId,
      data: { clientId },
    }).catch((err) =>
      log.error('Failed to publish config updated event', { action: 'config_update' }, err as Error)
    );

    log.info('Client config updated', { action: 'config_update', clientId });

    return c.json(response, 200, {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    });
  } catch (error) {
    // Log detailed error for debugging
    const log = getLogger(c).module('RFC7592');
    log.error('Client config PUT error', { action: 'config_update' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * DELETE /clients/:client_id - Delete Client Registration
 *
 * RFC 7592 Section 2.3
 *
 * Deletes a registered client and all associated data.
 * Requires valid registration_access_token in Authorization header.
 */
export async function clientConfigDeleteHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  // The platform can turn dynamic client registration off for tenants.
  const capabilityRefusal = await dynamicClientRegistrationRefusal(c.env);
  if (capabilityRefusal) return c.json(capabilityRefusal, 403);
  try {
    const tenantId = getTenantIdFromContext(c);

    // Validate registration_access_token
    const clientId = await validateRegistrationAccessToken(c);
    if (!clientId) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Invalid or missing registration_access_token',
        },
        401
      );
    }

    await disableTenantDiscoveryAliasDirectory(
      c.env,
      await resolveTenantDiscoveryAliasDirectoryInput(c.env, {
        tenantId,
        aliasKind: 'client_id',
        aliasValue: clientId,
      })
    );

    // Delete client from D1
    const coreAdapter: DatabaseAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    await coreAdapter.execute('DELETE FROM oauth_clients WHERE tenant_id = ? AND client_id = ?', [
      tenantId,
      clientId,
    ]);

    const log = getLogger(c).module('RFC7592');
    // Invalidate cache (use same key format as kv.ts getClient)
    const cacheKey = buildKVKey('client', clientId, tenantId);
    await c.env.CLIENTS_CACHE.delete(cacheKey).catch(() => {
      log.warn('Failed to invalidate client cache', { action: 'config_delete', clientId });
    });

    // Audit log (non-blocking) - client deletion is security-critical
    createAuditLog(c.env, {
      tenantId,
      userId: clientId, // Client acting on its own behalf
      action: 'client.config.deleted',
      resource: 'oauth_clients',
      resourceId: clientId,
      ipAddress: c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown',
      userAgent: c.req.header('User-Agent')?.substring(0, 256) || 'unknown',
      metadata: JSON.stringify({ method: 'DELETE', endpoint: '/clients/:client_id' }),
      severity: 'warning', // Deletion is a significant action
    }).catch((err) =>
      log.error('Failed to create audit log', { action: 'config_delete' }, err as Error)
    );

    // Publish event (non-blocking)
    publishEvent(c, {
      type: CLIENT_EVENTS.CONFIG_DELETED,
      tenantId,
      data: { clientId },
    }).catch((err) =>
      log.error('Failed to publish config deleted event', { action: 'config_delete' }, err as Error)
    );

    log.info('Client deleted', { action: 'config_delete', clientId });

    // RFC 7592: Return 204 No Content on successful deletion
    return c.body(null, 204);
  } catch (error) {
    const log = getLogger(c).module('RFC7592');
    log.error('Client config DELETE error', { action: 'config_delete' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * RFC 7592 client update. Setting `login_ui_url` (the application's own Login UI) is refused for a
 * tenant in lite mode (lite-mode-guard.ts); the registration access token is checked first, so a
 * caller without it learns nothing about the tenant.
 */
export async function clientConfigUpdateHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  // The platform can turn dynamic client registration off for tenants.
  const capabilityRefusal = await dynamicClientRegistrationRefusal(c.env);
  if (capabilityRefusal) return c.json(capabilityRefusal, 403);
  const clientId = await validateRegistrationAccessToken(c);
  if (!clientId) {
    return c.json(
      {
        error: 'invalid_token',
        error_description: 'Invalid or missing registration_access_token',
      },
      401
    );
  }
  const body = (await c.req.json().catch(() => null)) as Partial<ClientMetadata> | null;
  const loginUiUrl = (body as { login_ui_url?: unknown } | null)?.login_ui_url;
  if (typeof loginUiUrl !== 'string' || loginUiUrl.trim() === '') {
    return clientConfigUpdateUnguarded(c, { clientId, body });
  }
  return runLiteGuardedWrite(c, getTenantIdFromContext(c), {
    check: async () => [{ code: 'client_login_ui_url', subject: clientId }],
    write: () => clientConfigUpdateUnguarded(c, { clientId, body }),
  });
}
