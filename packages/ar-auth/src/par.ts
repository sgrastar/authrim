import { resolveAuthorizationTarget } from './authorization-target';
/**
 * PAR (Pushed Authorization Request) Endpoint Handler
 * RFC 9126 - OAuth 2.0 Pushed Authorization Requests
 *
 * This endpoint allows clients to push authorization request parameters
 * directly to the authorization server, receiving a request_uri in return.
 * This enhances security by:
 * - Preventing request parameter tampering
 * - Reducing URL length limitations
 * - Providing better privacy for request parameters
 *
 * Security Features:
 * - Client authentication (RFC 9126 Section 2.1)
 * - DPoP binding (RFC 9449)
 * - FAPI 2.0 compliance
 * - JAR support (RFC 9101)
 */

import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { RFCError } from '@authrim/ar-lib-core';
import { HTTP_STATUS } from '@authrim/ar-lib-core';
import {
  validateClientId,
  validateRedirectUri,
  validateScope,
  isRedirectUriRegistered,
  redirectUriMatchOptionsFor,
  validateClientAssertion,
  validateDPoPProof,
  timingSafeEqual,
  verifyClientSecretHash,
  getTokenFormat,
  parseToken,
  parseTokenHeader,
  isInternalUrl,
  safeFetchJson,
  validateAuthorizationDetails,
  // Logging
  getLogger,
  getTenantIdFromContext,
  isSigningJWK,
  resolveProtocolSettings,
  decryptRequestObject,
  RequestObjectDecryptionError,
  resolveAppSecurityRequirements,
  type AppSecurityRequirements,
  resolveEffectiveSettings,
  falRequiresSignedPushedRequest,
  authenticateWalletClient,
  hasWalletAttestationHeaders,
  recordRefusedWalletAttempt,
  CLIENT_ATTESTATION_HEADER,
  walletScopeAllowed,
  includesWalletOnlyScope,
  IDENTITY_CREDENTIAL_SCOPE,
  MDL_CREDENTIAL_SCOPE,
  parseScopeList,
  walletScopesAreExclusive,
  type FAPIProtocolSettings,
  type OIDCProtocolSettings,
  FAPI2_MESSAGE_SIGNING_ALGS,
  parseBasicAuth,
  validateRegisteredClientAuthenticationMethod,
  validateCustomRedirectParams,
} from '@authrim/ar-lib-core';
import type { JWK } from '@authrim/ar-lib-core';
import { getClientCached, getPARRequestStoreForNewRequest } from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { readEndUserIssuanceGate } from './end-user-issuance-gate';

const supplied = (value: unknown) => Boolean(value);
const suppliedIfDefined = (value: unknown) => value !== undefined;
const suppliedIfString = (value: unknown) => typeof value === 'string';

/**
 * The authorization parameters a pushed request stores, each with when a request object supplies
 * it (the merge below takes it from the request object then, in place of the form's).
 */
const SIGNED_AUTHORIZATION_PARAMETERS: ReadonlyArray<[string, (value: unknown) => boolean]> = [
  ['response_type', supplied],
  ['redirect_uri', supplied],
  ['scope', supplied],
  ['state', supplied],
  ['nonce', supplied],
  ['resource', suppliedIfDefined],
  ['audience', suppliedIfDefined],
  ['code_challenge', supplied],
  ['code_challenge_method', supplied],
  ['response_mode', supplied],
  ['prompt', supplied],
  ['display', supplied],
  ['max_age', suppliedIfDefined],
  ['ui_locales', supplied],
  ['id_token_hint', supplied],
  ['login_hint', supplied],
  ['acr_values', supplied],
  ['claims', supplied],
  ['dpop_jkt', suppliedIfString],
  ['authorization_details', supplied],
  ['error_uri', suppliedIfString],
  ['cancel_uri', suppliedIfString],
];

/** Whether every authorization parameter the request uses came from the signed request object. */
function signedRequestCoversParameters(
  claims: Record<string, unknown>,
  params: Record<string, unknown>
): boolean {
  return SIGNED_AUTHORIZATION_PARAMETERS.every(([name, fromRequestObject]) => {
    const value = params[name];
    return value === undefined || value === null || value === '' || fromRequestObject(claims[name]);
  });
}
import { jwtVerify, importJWK } from 'jose';
import {
  type FAPI2MessageSigningConfig,
  validateFAPI2MessageSigningRequestObjectClaims,
} from './fapi-message-signing';

const LEGACY_REQUEST_OBJECT_SIGNING_ALGORITHMS = ['RS256'];
const MAX_CLIENT_ASSERTION_SIZE_BYTES = 16 * 1024;

/**
 * PAR request parameters interface
 */
interface PARRequestParams {
  client_id: string;
  response_type?: string;
  redirect_uri?: string;
  scope?: string;
  state?: string | undefined;
  nonce?: string | undefined;
  resource?: unknown;
  audience?: unknown;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  response_mode?: string | undefined;
  prompt?: string | undefined;
  display?: string | undefined;
  max_age?: string | undefined;
  ui_locales?: string | undefined;
  id_token_hint?: string | undefined;
  login_hint?: string | undefined;
  acr_values?: string | undefined;
  claims?: string | undefined;
  dpop_jkt?: string | undefined;
  authorization_details?: string | undefined; // RFC 9396: Rich Authorization Requests
  error_uri?: string | undefined; // Authrim extension: validated again at /authorize
  cancel_uri?: string | undefined; // Authrim extension: validated again at /authorize
}

interface CompletePARRequestParams extends PARRequestParams {
  response_type: string;
  redirect_uri: string;
  scope: string;
}

/**
 * Validate PAR request parameters
 */
function resolvePARClientId(
  formData: Record<string, unknown>,
  clientAssertion: string | undefined,
  clientAssertionType: string | undefined
): string {
  const requestClientId = formData.client_id;
  if (typeof requestClientId === 'string' && requestClientId.length > 0) {
    return requestClientId;
  }

  if (
    !clientAssertion ||
    clientAssertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' ||
    new TextEncoder().encode(clientAssertion).byteLength > MAX_CLIENT_ASSERTION_SIZE_BYTES
  ) {
    throw new RFCError('invalid_request', 400, 'client_id is required');
  }

  try {
    // This unverified payload is used only to select the registered client key. The assertion is
    // cryptographically verified against that client below before the request is accepted.
    const claims = parseToken(clientAssertion);
    if (
      typeof claims.iss === 'string' &&
      claims.iss.length > 0 &&
      typeof claims.sub === 'string' &&
      timingSafeEqual(claims.iss, claims.sub)
    ) {
      return claims.iss;
    }
  } catch {
    // Return the same generic authentication error for malformed and unknown assertions.
  }
  throw new RFCError('invalid_client', 401, 'Client authentication failed');
}

function validatePARParams(formData: Record<string, unknown>, clientId: string): PARRequestParams {
  const response_type = formData.response_type;
  const redirect_uri = formData.redirect_uri;
  const scope = formData.scope;

  return {
    client_id: clientId,
    response_type: typeof response_type === 'string' ? response_type : undefined,
    redirect_uri: typeof redirect_uri === 'string' ? redirect_uri : undefined,
    scope: typeof scope === 'string' ? scope : undefined,
    state: typeof formData.state === 'string' ? formData.state : undefined,
    nonce: typeof formData.nonce === 'string' ? formData.nonce : undefined,
    resource: formData.resource,
    audience: formData.audience,
    code_challenge:
      typeof formData.code_challenge === 'string' ? formData.code_challenge : undefined,
    code_challenge_method:
      typeof formData.code_challenge_method === 'string'
        ? formData.code_challenge_method
        : undefined,
    response_mode: typeof formData.response_mode === 'string' ? formData.response_mode : undefined,
    prompt: typeof formData.prompt === 'string' ? formData.prompt : undefined,
    display: typeof formData.display === 'string' ? formData.display : undefined,
    max_age: typeof formData.max_age === 'string' ? formData.max_age : undefined,
    ui_locales: typeof formData.ui_locales === 'string' ? formData.ui_locales : undefined,
    id_token_hint: typeof formData.id_token_hint === 'string' ? formData.id_token_hint : undefined,
    login_hint: typeof formData.login_hint === 'string' ? formData.login_hint : undefined,
    acr_values: typeof formData.acr_values === 'string' ? formData.acr_values : undefined,
    claims: typeof formData.claims === 'string' ? formData.claims : undefined,
    dpop_jkt: typeof formData.dpop_jkt === 'string' ? formData.dpop_jkt : undefined,
    authorization_details:
      typeof formData.authorization_details === 'string'
        ? formData.authorization_details
        : undefined,
    error_uri: typeof formData.error_uri === 'string' ? formData.error_uri : undefined,
    cancel_uri: typeof formData.cancel_uri === 'string' ? formData.cancel_uri : undefined,
  };
}

function assertCompletePARParams(
  params: PARRequestParams
): asserts params is CompletePARRequestParams {
  if (!params.response_type) {
    throw new RFCError('invalid_request', 400, 'response_type is required');
  }
  if (!params.redirect_uri) {
    throw new RFCError('invalid_request', 400, 'redirect_uri is required');
  }
  if (!params.scope) {
    throw new RFCError('invalid_request', 400, 'scope is required');
  }
}

function selectRequestObjectSigningKey(
  jwks: { keys?: unknown },
  alg: string,
  kid?: string
): JWK | undefined {
  if (!Array.isArray(jwks.keys)) {
    return undefined;
  }

  const candidates = (jwks.keys as JWK[]).filter((key) => {
    if (!isSigningJWK(key)) {
      return false;
    }
    if (key.key_ops && !key.key_ops.includes('verify')) {
      return false;
    }
    if (kid && key.kid !== kid) {
      return false;
    }
    if (key.alg && key.alg !== alg) {
      return false;
    }
    if (alg === 'ES256') {
      return (
        key.kty === 'EC' &&
        key.crv === 'P-256' &&
        typeof key.x === 'string' &&
        typeof key.y === 'string'
      );
    }
    if (alg === 'PS256' || alg === 'RS256') {
      return key.kty === 'RSA' && typeof key.n === 'string' && typeof key.e === 'string';
    }
    if (alg === 'EdDSA') {
      return (
        key.kty === 'OKP' &&
        (key.crv === 'Ed25519' || key.crv === 'Ed448') &&
        typeof key.x === 'string'
      );
    }
    return false;
  });
  if (kid) {
    return candidates[0];
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * PAR endpoint handler
 * POST /par
 */
export async function parHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('PAR');
  const issuer = getRequestIssuer(c);
  try {
    // RFC 9126: PAR endpoint MUST only accept POST requests
    if (c.req.method !== 'POST') {
      throw new RFCError(
        'invalid_request',
        HTTP_STATUS.METHOD_NOT_ALLOWED,
        'PAR endpoint only accepts POST requests'
      );
    }

    // Parse request body (application/x-www-form-urlencoded)
    const contentType = c.req.header('content-type');
    if (!contentType?.includes('application/x-www-form-urlencoded')) {
      throw new RFCError(
        'invalid_request',
        400,
        'Content-Type must be application/x-www-form-urlencoded'
      );
    }

    const formData = await c.req.parseBody({ all: true });

    // RFC 9126: request_uri is an authorization endpoint parameter produced by PAR; it is not
    // accepted as input to the pushed authorization request endpoint. Reject it explicitly
    // instead of silently discarding it and issuing a new request_uri.
    if (Object.prototype.hasOwnProperty.call(formData, 'request_uri')) {
      throw new RFCError(
        'request_uri_not_supported',
        400,
        'request_uri is not supported at the PAR endpoint'
      );
    }

    // Extract client authentication parameters
    let client_secret = formData.client_secret as string | undefined;
    const client_assertion = formData.client_assertion as string | undefined;
    const client_assertion_type = formData.client_assertion_type as string | undefined;

    const basicAuth = parseBasicAuth(c.req.header('Authorization'));
    if (
      !basicAuth.success &&
      (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error')
    ) {
      throw new RFCError('invalid_client', 401, 'Invalid Authorization header format');
    }
    if (basicAuth.success) {
      if (formData.client_id && formData.client_id !== basicAuth.credentials.username) {
        throw new RFCError('invalid_client', 401, 'Client authentication failed');
      }
      formData.client_id = basicAuth.credentials.username;
      client_secret = basicAuth.credentials.password;
    }

    // RFC 9126 permits authenticated clients to omit the outer client_id. private_key_jwt
    // identifies the client through the assertion issuer; its signature is verified below.
    const clientId = resolvePARClientId(formData, client_assertion, client_assertion_type);

    // Validate request parameters
    const params = validatePARParams(formData, clientId);

    // Validate client_id
    const clientValidation = validateClientId(params.client_id);
    if (!clientValidation.valid) {
      throw new RFCError('invalid_client', 401, clientValidation.error || 'Invalid client_id');
    }

    // A wallet authenticates with a client attestation (HAIP, attest_jwt_client_auth). It is the
    // only credential that identifies a wallet type, so its verification replaces the client
    // lookup: the client is the allowlisted wallet type the attestation names.
    const requestHeaders = { get: (name: string) => c.req.header(name) ?? null };
    let walletAuthenticated = false;
    // The attested instance key of the wallet, from the verified attestation only (never from a
    // request parameter): the authorization code binds the grant to it.
    let walletInstanceKeyThumbprint: string | undefined;
    let clientData: Awaited<ReturnType<typeof getClientCached>>;
    if (hasWalletAttestationHeaders(requestHeaders)) {
      // When the request came in (the request context's clock; now, where there is none): a
      // capture window opened while it was being read and judged does not take this request.
      const requestStart = (c as unknown as { get(key: string): unknown }).get('startTime');
      const walletRequestAt = typeof requestStart === 'number' ? requestStart : Date.now();
      const wallet = await authenticateWalletClient({
        env: c.env,
        tenantId: getTenantIdFromContext(c),
        headers: requestHeaders,
        issuer,
        clientId: params.client_id,
      });
      if (!wallet.ok) {
        log.warn('Wallet attestation refused', { reason: wallet.error });
        if (wallet.error !== 'wallet_allowlist_unavailable') {
          // Kept only while an administrator has a capture window open, so that a wallet type
          // can be added to the allowlist from what it actually sent. After the response where
          // the runtime allows it: the answer and its timing do not tell whether a window is open.
          const recording = recordRefusedWalletAttempt(c.env, getTenantIdFromContext(c), {
            reason: wallet.error,
            clientId: params.client_id,
            redirectUri: params.redirect_uri,
            userAgent: c.req.header('User-Agent'),
            attestation: c.req.header(CLIENT_ATTESTATION_HEADER),
            now: walletRequestAt,
          });
          let deferred = false;
          try {
            c.executionCtx.waitUntil(recording);
            deferred = true;
          } catch {
            // No execution context (another runtime, a test): finish it within the request.
          }
          if (!deferred) await recording;
        }
        throw new RFCError(
          wallet.error === 'wallet_allowlist_unavailable'
            ? 'temporarily_unavailable'
            : 'invalid_client',
          wallet.error === 'wallet_allowlist_unavailable' ? 503 : 401,
          'Client authentication failed'
        );
      }
      // A wallet type and a stored client never share an id: with a stored row (disabled too) the
      // authorize and token endpoints would resolve another client than this one.
      if (
        await getClientCached(c, c.env, params.client_id, {
          includeDisabled: true,
          storedOnly: true,
        })
      ) {
        log.warn('Wallet client id collides with a stored client');
        throw new RFCError('invalid_client', 401, 'Client authentication failed');
      }
      walletAuthenticated = true;
      walletInstanceKeyThumbprint = wallet.instanceKeyThumbprint;
      clientData = wallet.client;
    } else {
      // Verify client exists (request-level cached)
      clientData = await getClientCached(c, c.env, params.client_id);
    }
    if (!clientData) {
      throw new RFCError('invalid_client', 401, 'Client authentication failed');
    }

    // Cast to ClientMetadata for type safety
    const clientMetadata = clientData;

    // =========================================================================
    // Load FAPI 2.0 / OIDC configuration from SETTINGS KV
    // =========================================================================
    let fapiConfig: FAPIProtocolSettings;
    let oidcConfig: OIDCProtocolSettings;
    let securityPolicy: AppSecurityRequirements;

    try {
      securityPolicy = await resolveAppSecurityRequirements(
        c.env,
        (clientMetadata.tenant_id as string) || getTenantIdFromContext(c),
        clientMetadata.client_id
      );
      const settings = await resolveProtocolSettings(
        c.env,
        (clientMetadata.tenant_id as string) || getTenantIdFromContext(c),
        {
          clientId: clientMetadata.client_id,
          sections: ['fapi'],
          keys: [
            'oauth.par_default_ttl',
            'security.allow_unsigned_request_object',
            'feature.enable_rar',
          ],
        }
      );
      fapiConfig = settings.fapi;
      oidcConfig = settings.oidc;
    } catch (error) {
      log.error('Failed to load settings from KV', { action: 'settings_load' }, error as Error);
      throw new RFCError(
        'temporarily_unavailable',
        503,
        'Security profile settings are temporarily unavailable'
      );
    }

    // =========================================================================
    // P0: Client Authentication (RFC 9126 Section 2.1)
    // The authorization server MUST authenticate the client.
    // =========================================================================
    const methodValidation = validateRegisteredClientAuthenticationMethod(clientMetadata, {
      basic: basicAuth.success,
      clientSecretPost: typeof formData.client_secret === 'string',
      clientAssertion: Boolean(client_assertion),
      clientAssertionType: client_assertion_type,
      attestation: walletAuthenticated,
    });
    if (!methodValidation.valid) {
      return c.json(
        {
          error: 'invalid_client',
          error_description: methodValidation.errorDescription,
        },
        401
      );
    }

    if (
      client_assertion &&
      client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    ) {
      // private_key_jwt or client_secret_jwt authentication
      const assertionValidation = await validateClientAssertion(
        client_assertion,
        `${issuer}/par`,
        clientMetadata,
        {
          audiencePolicy:
            fapiConfig.clientAssertionAudience === 'issuer' ? 'issuer-only' : 'endpoint-or-issuer',
          issuer,
          additionalAudiences:
            fapiConfig.clientAssertionAudience === 'issuer' ? [] : [`${issuer}/token`],
          clockSkewSeconds: 60,
          ...(fapiConfig.enabled ? { allowedAlgorithms: [...FAPI2_MESSAGE_SIGNING_ALGS] } : {}),
          replayProtection: {
            env: c.env,
            tenantId: getTenantIdFromContext(c),
          },
        }
      );

      if (!assertionValidation.valid) {
        return c.json(
          {
            error: assertionValidation.error || 'invalid_client',
            error_description:
              assertionValidation.error_description || 'Client assertion validation failed',
          },
          401
        );
      }
    } else if (
      clientMetadata.token_endpoint_auth_method !== 'none' &&
      clientMetadata.client_secret_hash
    ) {
      // client_secret_basic or client_secret_post authentication
      // SV-015: Verify client secret against stored SHA-256 hash
      if (
        !client_secret ||
        !(await verifyClientSecretHash(client_secret, clientMetadata.client_secret_hash))
      ) {
        return c.json(
          {
            error: 'invalid_client',
            error_description: 'Client authentication failed',
          },
          401
        );
      }
    }
    // Public clients (no client_secret_hash and no client_assertion) are allowed for non-FAPI mode

    // =========================================================================
    // P3: FAPI 2.0 Specific Requirements
    // =========================================================================
    if (fapiConfig.enabled) {
      // The token endpoint accepts only private_key_jwt under FAPI; a wallet is refused at both
      // endpoints rather than accepted here and refused there.
      if (walletAuthenticated) {
        return c.json(
          {
            error: 'invalid_client',
            error_description: 'FAPI 2.0 requires private_key_jwt authentication for PAR',
          },
          401
        );
      }
      // FAPI 2.0: Require private_key_jwt authentication
      if (fapiConfig.requirePrivateKeyJwt !== false) {
        if (
          clientMetadata.token_endpoint_auth_method !== 'private_key_jwt' ||
          !client_assertion ||
          client_assertion_type !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
        ) {
          return c.json(
            {
              error: 'invalid_client',
              error_description: 'FAPI 2.0 requires private_key_jwt authentication for PAR',
            },
            401
          );
        }
      }
    }

    // =========================================================================
    // P4: JAR Support (RFC 9101 - JWT-Secured Authorization Request)
    // If 'request' parameter is present, parse JWT request object
    // =========================================================================
    const requestParam = formData.request as string | undefined;
    const messageSigningConfig = fapiConfig.messageSigning;
    const messageSigningEnabled = messageSigningConfig?.enabled === true;
    const requestObjectSigningAlgorithms = messageSigningEnabled
      ? (messageSigningConfig.requestObjectSigningAlgorithms ?? [...FAPI2_MESSAGE_SIGNING_ALGS])
      : LEGACY_REQUEST_OBJECT_SIGNING_ALGORITHMS;

    // Assurance FAL3 (fal3_requires_par): only a request carrying a signed request object is pushed.
    let falRequiresSignedRequest: boolean;
    try {
      falRequiresSignedRequest = falRequiresSignedPushedRequest(
        await resolveEffectiveSettings(c.env, 'assurance', { tenantId: getTenantIdFromContext(c) })
      );
    } catch (error) {
      log.error(
        'Failed to load assurance settings',
        { action: 'assurance_settings' },
        error as Error
      );
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Assurance settings are temporarily unavailable',
        },
        503
      );
    }
    // Whether the client signed the request object (verified), for the authorization endpoint.
    let requestObjectSigned = false;
    // Whether the request object was encrypted to this tenant, for the authorization endpoint.
    let requestObjectEncrypted = false;

    // security.require_encrypted_request_object: the request comes as an encrypted request object.
    if (
      securityPolicy.requireEncryptedRequestObject &&
      (!requestParam || getTokenFormat(requestParam) !== 'jwe')
    ) {
      return c.json(
        {
          error: 'invalid_request_object',
          error_description: 'An encrypted request object is required for this client',
        },
        400
      );
    }

    if (messageSigningConfig?.requireSignedRequestObject && !requestParam) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'A signed request object is required for this FAPI profile',
        },
        400
      );
    }

    if (requestParam) {
      try {
        let requestObjectClaims: Record<string, unknown> | undefined;
        let requestProcessed = false;
        let requestCryptographicallySigned = false;

        // Check if request is JWE (encrypted) or JWT (signed)
        let tokenFormat = getTokenFormat(requestParam);

        if (tokenFormat === 'unknown') {
          return c.json(
            {
              error: 'invalid_request_object',
              error_description: 'Invalid request object format',
            },
            400
          );
        }

        let jwtRequest = requestParam;

        // Handle JWE-encrypted request objects (nested JWT: JWE containing JWS)
        if (tokenFormat === 'jwe') {
          try {
            // Encrypted to this tenant's request object encryption key (use enc in its JWKS).
            jwtRequest = await decryptRequestObject(
              c.env,
              (clientMetadata.tenant_id as string) || getTenantIdFromContext(c),
              requestParam
            );
            requestObjectEncrypted = true;

            // Check inner format
            tokenFormat = getTokenFormat(jwtRequest);
            if (tokenFormat === 'unknown' && jwtRequest.trimStart().startsWith('{')) {
              // A directly encrypted JSON request object is not signed by the client (anyone
              // can encrypt to the tenant's public key): it is an unsigned request object, as
              // alg=none is (refused in production, and elsewhere unless the tenant allows it),
              // and the Message Signing profile below rejects it as well.
              const environment = c.env.ENVIRONMENT || c.env.NODE_ENV || 'production';
              if (environment === 'production' || !(oidcConfig.allowNoneAlgorithm ?? false)) {
                return c.json(
                  {
                    error: 'invalid_request_object',
                    error_description: 'Unsigned request objects are not allowed',
                  },
                  400
                );
              }
              requestObjectClaims = JSON.parse(jwtRequest) as Record<string, unknown>;
              requestProcessed = true;
            } else if (tokenFormat !== 'jwt') {
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description: 'Decrypted request object must be a JWT or JSON object',
                },
                400
              );
            }
          } catch (decryptError) {
            log.error(
              'Failed to decrypt JWE request object',
              { action: 'jwe_decrypt' },
              decryptError as Error
            );
            if (
              decryptError instanceof RequestObjectDecryptionError &&
              decryptError.reason === 'unavailable'
            ) {
              return c.json(
                {
                  error: 'temporarily_unavailable',
                  error_description: 'Request object decryption is temporarily unavailable',
                },
                503
              );
            }
            return c.json(
              {
                error: 'invalid_request_object',
                error_description: 'Failed to decrypt request object',
              },
              400
            );
          }
        }

        // Process JWT/JWS if not already processed
        if (!requestProcessed) {
          const header = parseTokenHeader(jwtRequest);
          const alg = header?.alg;

          // Handle unsigned request objects (alg=none)
          if (alg === 'none') {
            if (messageSigningEnabled) {
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description:
                    'Unsigned request objects are not allowed for FAPI Message Signing',
                },
                400
              );
            }
            // SECURITY: Block alg=none in production
            const environment = c.env.ENVIRONMENT || c.env.NODE_ENV || 'production';
            const isProduction = environment === 'production';

            if (isProduction) {
              log.error('Blocked unsigned request object (alg=none) in production', {
                action: 'security_critical',
              });
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description:
                    'Unsigned request objects (alg=none) are not permitted in production',
                },
                400
              );
            }

            // Non-production: Check SETTINGS KV for allowNoneAlgorithm (same pattern as authorize.ts)
            const allowNoneAlgorithm = oidcConfig.allowNoneAlgorithm ?? false;

            if (!allowNoneAlgorithm) {
              log.error('Rejected unsigned request object (alg=none) - not allowed in settings', {
                action: 'security_check',
              });
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description:
                    'Unsigned request objects (alg=none) are not allowed in this environment',
                },
                400
              );
            }

            log.warn('Using unsigned request object (alg=none) - dev/testing only', {
              action: 'security_warning',
            });
            requestObjectClaims = parseToken(jwtRequest);
          } else {
            if (!alg || !requestObjectSigningAlgorithms.includes(alg)) {
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description: 'Unsupported request object signing algorithm',
                },
                400
              );
            }

            if (
              clientMetadata.request_object_signing_alg &&
              clientMetadata.request_object_signing_alg !== alg
            ) {
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description:
                    'Request object algorithm does not match the registered client metadata',
                },
                400
              );
            }

            // Signed request object - verify using client's public key
            // Get client's public key from JWKS or jwks_uri
            let cryptoKey: CryptoKey | undefined;

            if (clientMetadata.jwks) {
              // Use embedded JWKS
              const jwks =
                typeof clientMetadata.jwks === 'string'
                  ? JSON.parse(clientMetadata.jwks)
                  : clientMetadata.jwks;
              const key = selectRequestObjectSigningKey(jwks, alg, header?.kid);
              if (key) {
                const imported = await importJWK(key, alg);
                if (imported instanceof Uint8Array) {
                  return c.json(
                    {
                      error: 'invalid_request_object',
                      error_description: 'Invalid key format in client JWKS',
                    },
                    400
                  );
                }
                cryptoKey = imported;
              } else {
                return c.json(
                  {
                    error: 'invalid_request_object',
                    error_description: 'No suitable signing key found in client jwks',
                  },
                  400
                );
              }
            } else if (clientMetadata.jwks_uri) {
              // Fetch from jwks_uri
              const jwksUri = new URL(clientMetadata.jwks_uri);

              // SSRF protection: Block internal addresses
              if (isInternalUrl(jwksUri)) {
                return c.json(
                  {
                    error: 'invalid_request_object',
                    error_description: 'jwks_uri cannot point to internal addresses',
                  },
                  400
                );
              }

              try {
                const jwks = await safeFetchJson<{ keys?: unknown }>(jwksUri.toString(), {
                  timeoutMs: 5000,
                  maxResponseSize: 256 * 1024,
                  redirect: 'error',
                });
                const key = selectRequestObjectSigningKey(jwks, alg, header.kid);
                if (!key) {
                  return c.json(
                    {
                      error: 'invalid_request_object',
                      error_description: 'No suitable signing key found in client jwks_uri',
                    },
                    400
                  );
                }
                const imported = await importJWK(key, alg);
                if (imported instanceof Uint8Array) {
                  return c.json(
                    {
                      error: 'invalid_request_object',
                      error_description: 'Invalid key format in client JWKS',
                    },
                    400
                  );
                }
                cryptoKey = imported;
              } catch (error) {
                log.error(
                  'Failed to fetch client jwks_uri',
                  { action: 'jwks_fetch' },
                  error as Error
                );
                return c.json(
                  {
                    error: 'invalid_request_object',
                    error_description: 'Failed to fetch client jwks_uri',
                  },
                  400
                );
              }
            }

            if (!cryptoKey) {
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description:
                    'Cannot verify request object: client has no public key (jwks or jwks_uri)',
                },
                400
              );
            }

            try {
              const verifyOptions = {
                issuer: params.client_id, // RFC 9101: iss MUST be client_id
                audience: issuer, // RFC 9101: aud MUST be OP issuer
                algorithms: requestObjectSigningAlgorithms,
                ...(messageSigningEnabled
                  ? { clockTolerance: messageSigningConfig?.clockSkewSeconds ?? 10 }
                  : {}),
              };

              const result = await jwtVerify(jwtRequest, cryptoKey, verifyOptions);
              const payload = result.payload as Record<string, unknown>;
              requestCryptographicallySigned = true;

              if (messageSigningEnabled) {
                const claimError = validateFAPI2MessageSigningRequestObjectClaims(payload, {
                  maxAgeSeconds: messageSigningConfig?.maxRequestObjectAgeSeconds,
                  maxLifetimeSeconds: messageSigningConfig?.maxRequestObjectLifetimeSeconds,
                });
                if (claimError) {
                  return c.json(
                    {
                      error: 'invalid_request_object',
                      error_description: claimError,
                    },
                    400
                  );
                }
              }
              requestObjectClaims = payload;
            } catch (verifyError) {
              log.error('JWT verification failed', { action: 'jwt_verify' }, verifyError as Error);
              return c.json(
                {
                  error: 'invalid_request_object',
                  error_description: 'Request object signature verification failed',
                },
                400
              );
            }
          }
        }

        if (messageSigningConfig?.requireSignedRequestObject && !requestCryptographicallySigned) {
          return c.json(
            {
              error: 'invalid_request_object',
              error_description: 'A signed request object is required for this FAPI profile',
            },
            400
          );
        }

        // Merge request object claims into params (request object takes precedence)
        if (requestObjectClaims) {
          if (requestObjectClaims.request_uri !== undefined) {
            return c.json(
              {
                error: 'invalid_request_object',
                error_description: 'request_uri is not supported inside a PAR request object',
              },
              400
            );
          }
          // RFC 9101: Certain parameters in the request object override query/form params
          if (requestObjectClaims.response_type)
            params.response_type = requestObjectClaims.response_type as string;
          if (requestObjectClaims.redirect_uri)
            params.redirect_uri = requestObjectClaims.redirect_uri as string;
          if (requestObjectClaims.scope) params.scope = requestObjectClaims.scope as string;
          if (requestObjectClaims.state) params.state = requestObjectClaims.state as string;
          if (requestObjectClaims.nonce) params.nonce = requestObjectClaims.nonce as string;
          if (requestObjectClaims.resource !== undefined)
            params.resource = requestObjectClaims.resource;
          if (requestObjectClaims.audience !== undefined)
            params.audience = requestObjectClaims.audience;
          if (requestObjectClaims.code_challenge)
            params.code_challenge = requestObjectClaims.code_challenge as string;
          if (requestObjectClaims.code_challenge_method)
            params.code_challenge_method = requestObjectClaims.code_challenge_method as string;
          if (requestObjectClaims.response_mode)
            params.response_mode = requestObjectClaims.response_mode as string;
          if (requestObjectClaims.prompt) params.prompt = requestObjectClaims.prompt as string;
          if (requestObjectClaims.display) params.display = requestObjectClaims.display as string;
          if (requestObjectClaims.max_age !== undefined)
            params.max_age = String(requestObjectClaims.max_age);
          if (requestObjectClaims.ui_locales)
            params.ui_locales = requestObjectClaims.ui_locales as string;
          // Present means given, whatever its value: authorize refuses a non-string.
          if (requestObjectClaims.id_token_hint !== undefined)
            params.id_token_hint = requestObjectClaims.id_token_hint as string;
          if (requestObjectClaims.login_hint)
            params.login_hint = requestObjectClaims.login_hint as string;
          if (requestObjectClaims.acr_values)
            params.acr_values = requestObjectClaims.acr_values as string;
          if (requestObjectClaims.claims)
            params.claims =
              typeof requestObjectClaims.claims === 'string'
                ? requestObjectClaims.claims
                : JSON.stringify(requestObjectClaims.claims);
          if (typeof requestObjectClaims.dpop_jkt === 'string')
            params.dpop_jkt = requestObjectClaims.dpop_jkt;
          // RFC 9396: authorization_details from request object
          if (requestObjectClaims.authorization_details)
            params.authorization_details =
              typeof requestObjectClaims.authorization_details === 'string'
                ? requestObjectClaims.authorization_details
                : JSON.stringify(requestObjectClaims.authorization_details);
          if (typeof requestObjectClaims.error_uri === 'string')
            params.error_uri = requestObjectClaims.error_uri;
          if (typeof requestObjectClaims.cancel_uri === 'string')
            params.cancel_uri = requestObjectClaims.cancel_uri;

          // client_id in request object must match client_id from request
          if (requestObjectClaims.client_id && requestObjectClaims.client_id !== params.client_id) {
            return c.json(
              {
                error: 'invalid_request',
                error_description:
                  'client_id mismatch between request parameter and request object',
              },
              400
            );
          }

          // Signed only if every authorization parameter used came from the signed request object:
          // one signed over its issuer alone, with the parameters in the form, is not.
          requestObjectSigned =
            requestCryptographicallySigned &&
            signedRequestCoversParameters(
              requestObjectClaims,
              params as unknown as Record<string, unknown>
            );

          log.debug('Request object processed successfully', { action: 'request_object' });
        }
      } catch (error) {
        log.error('Failed to process request object', { action: 'request_object' }, error as Error);
        return c.json(
          {
            error: 'invalid_request_object',
            error_description: 'Failed to parse or verify request object',
          },
          400
        );
      }
    }

    // Validate the effective authorization request after JAR claims have been
    // merged. Signed PAR requests do not duplicate these values in the form body.
    assertCompletePARParams(params);

    if (fapiConfig.enabled && (!params.code_challenge || params.code_challenge_method !== 'S256')) {
      throw new RFCError('invalid_request', 400, 'FAPI 2.0 requires PKCE with S256 method');
    }
    // The tenant's (or app's) PKCE requirement, checked here as authorize will.
    if (
      securityPolicy.pkceRequired &&
      typeof params.response_type === 'string' &&
      params.response_type.split(' ').includes('code') &&
      (!params.code_challenge || params.code_challenge_method !== 'S256')
    ) {
      throw new RFCError('invalid_request', 400, 'PKCE with S256 is required for this client');
    }

    // =========================================================================
    // Standard Validations
    // =========================================================================

    // Validate redirect_uri against registered URIs
    // http only on a loopback host, for a native app or as the tenant allows (as authorize).
    const redirectValidation = validateRedirectUri(
      params.redirect_uri,
      clientMetadata.application_type === 'native' || !securityPolicy.httpsRedirectOnly
    );
    if (!redirectValidation.valid) {
      throw new RFCError(
        'invalid_request',
        400,
        redirectValidation.error || 'Invalid redirect_uri'
      );
    }

    // RFC 6749 Section 3.1.2.3: Use URL normalization for secure comparison
    // to prevent Open Redirect attacks via URL manipulation
    if (
      !isRedirectUriRegistered(
        params.redirect_uri,
        clientData.redirect_uris,
        redirectUriMatchOptionsFor(clientData)
      )
    ) {
      throw new RFCError('invalid_request', 400, 'redirect_uri not registered for this client');
    }

    // Authrim extension parameters are allowlisted explicitly and validated before storage.
    // The authorization endpoint validates them again before using either redirect target.
    if (params.error_uri || params.cancel_uri) {
      const allowedRedirectOrigins = Array.isArray(clientMetadata.allowed_redirect_origins)
        ? clientMetadata.allowed_redirect_origins.filter(
            (origin): origin is string => typeof origin === 'string'
          )
        : [];
      const customRedirectValidation = validateCustomRedirectParams(
        { error_uri: params.error_uri, cancel_uri: params.cancel_uri },
        params.redirect_uri,
        allowedRedirectOrigins
      );
      if (!customRedirectValidation.valid) {
        throw new RFCError(
          'invalid_request',
          400,
          Object.entries(customRedirectValidation.errors)
            .map(([parameter, message]) => `${parameter}: ${message}`)
            .join(', ')
        );
      }
      params.error_uri = customRedirectValidation.validatedUris?.error_uri;
      params.cancel_uri = customRedirectValidation.validatedUris?.cancel_uri;
    }

    // Validate scope. A wallet asks for credential scopes only, not for an OIDC login.
    const scopeValidation = walletAuthenticated
      ? validateScope(params.scope, { requireOpenid: false })
      : validateScope(params.scope);
    if (!scopeValidation.valid) {
      throw new RFCError('invalid_scope', 400, scopeValidation.error || 'Invalid scope');
    }
    // Every wallet scope, enabled or not, belongs to wallets alone.
    if (!walletAuthenticated && includesWalletOnlyScope(params.scope)) {
      throw new RFCError('invalid_scope', 400, 'Scope not allowed for this client');
    }
    if (walletAuthenticated) {
      if (!walletScopeAllowed(params.scope)) {
        throw new RFCError('invalid_scope', 400, 'Scope not allowed for this client');
      }
      // The identity credential is asked for alone, by a tenant that enabled it, and without the
      // parameters that would let the request choose who signs in or what is released.
      const parScopes = parseScopeList(params.scope);
      if (
        parScopes.includes(IDENTITY_CREDENTIAL_SCOPE) ||
        parScopes.includes(MDL_CREDENTIAL_SCOPE)
      ) {
        if (!walletScopesAreExclusive(params.scope)) {
          throw new RFCError('invalid_scope', 400, 'Scope not allowed for this client');
        }
        const gate = await readEndUserIssuanceGate(c.env, getTenantIdFromContext(c));
        if (gate === 'unreadable') {
          throw new RFCError(
            'temporarily_unavailable',
            503,
            'The credential issuance setting is temporarily unavailable'
          );
        }
        // No hint about the tenant's choice: unset and disabled answer like a scope that is not offered.
        if (gate !== 'enabled') {
          throw new RFCError('invalid_scope', 400, 'Scope not allowed for this client');
        }
        // `login` is the only prompt that makes sense (and `max_age`, `acr_values`, `login_hint` stay).
        const promptValues = (params.prompt ?? '').split(/\s+/u).filter(Boolean);
        if (promptValues.some((value) => value !== 'login')) {
          throw new RFCError('invalid_request', 400, 'prompt is not allowed for this scope');
        }
        if (params.id_token_hint) {
          throw new RFCError('invalid_request', 400, 'id_token_hint is not allowed for this scope');
        }
        if (params.claims) {
          throw new RFCError('invalid_request', 400, 'claims is not allowed for this scope');
        }
        // Every error and cancellation goes to the registered redirect_uri this request is bound
        // to, never to a custom page of the same origin.
        if (params.error_uri || params.cancel_uri) {
          throw new RFCError(
            'invalid_request',
            400,
            'error_uri and cancel_uri are not allowed for this scope'
          );
        }
        // The attestation always yields the key; the record is useless without it.
        if (!walletInstanceKeyThumbprint) {
          throw new RFCError('invalid_request', 400, 'The wallet instance key is required');
        }
      }
      // A wallet asks for the credential scope alone: no rich authorization details ride along.
      if (params.authorization_details) {
        throw new RFCError('invalid_request', 400, 'authorization_details is not allowed');
      }
      // What authorize would refuse is refused here: the code flow with PKCE S256 only.
      if (
        params.response_type !== 'code' ||
        !params.code_challenge ||
        params.code_challenge_method !== 'S256'
      ) {
        throw new RFCError('invalid_request', 400, 'The code flow with PKCE (S256) is required');
      }
    }

    // RFC 9396: Rich Authorization Requests (RAR) validation
    const rarEnabled = oidcConfig.rar?.enabled ?? c.env.ENABLE_RAR === 'true';
    if (params.authorization_details) {
      if (!rarEnabled) {
        throw new RFCError(
          'invalid_request',
          400,
          'authorization_details parameter is not supported. Enable RAR feature to use Rich Authorization Requests.'
        );
      }

      try {
        const parsedDetails = JSON.parse(params.authorization_details);
        const rarValidation = validateAuthorizationDetails(parsedDetails, {
          allowedTypes: ['ai_agent_action', 'payment_initiation', 'account_information'],
        });

        if (!rarValidation.valid) {
          const errorMessage =
            rarValidation.errors?.[0]?.message || 'Invalid authorization_details';
          throw new RFCError('invalid_authorization_details', 400, errorMessage);
        }

        // The validated entries, re-serialised. sanitize is off, so the fields a known type does not
        // define stay; allowedTypes is what keeps unknown types out.
        params.authorization_details = JSON.stringify(rarValidation.sanitized);
      } catch (e) {
        if (e instanceof RFCError) throw e;
        throw new RFCError(
          'invalid_authorization_details',
          400,
          'authorization_details must be valid JSON'
        );
      }
    }

    // Validate response_type
    // FAPI 2.0 Security Profile Final permits only the authorization code flow. Rejecting
    // hybrid/implicit response types at PAR also avoids creating a request_uri for a request
    // that the authorization endpoint can never process.
    if (fapiConfig.enabled && params.response_type !== 'code') {
      throw new RFCError(
        'unsupported_response_type',
        400,
        'FAPI 2.0 supports only response_type=code'
      );
    }

    const supportedResponseTypes = ['code', 'code id_token', 'code token', 'code id_token token'];
    if (!supportedResponseTypes.includes(params.response_type)) {
      throw new RFCError(
        'unsupported_response_type',
        400,
        `Unsupported response_type. Supported types: ${supportedResponseTypes.join(', ')}`
      );
    }

    // PKCE validation
    if (params.code_challenge) {
      if (!params.code_challenge_method) {
        throw new RFCError(
          'invalid_request',
          400,
          'code_challenge_method is required when code_challenge is present'
        );
      }
      // RFC 7636: code_challenge MUST be 43-128 characters
      if (params.code_challenge.length < 43 || params.code_challenge.length > 128) {
        throw new RFCError(
          'invalid_request',
          400,
          'code_challenge must be between 43 and 128 characters'
        );
      }
    }

    // =========================================================================
    // P2: DPoP Handling (RFC 9449)
    // If DPoP header present, validate proof and store dpop_jkt for binding
    // =========================================================================
    let dpopJkt: string | undefined;
    const dpopHeader = c.req.header('DPoP');

    if (params.dpop_jkt && !/^[A-Za-z0-9_-]{43}$/.test(params.dpop_jkt)) {
      throw new RFCError('invalid_request', 400, 'dpop_jkt must be a SHA-256 JWK thumbprint');
    }

    if (dpopHeader) {
      const parEndpointUrl = `${issuer}/par`;
      const dpopValidation = await validateDPoPProof(
        dpopHeader,
        'POST',
        parEndpointUrl,
        undefined, // No access token at PAR stage
        c.env,
        params.client_id,
        getTenantIdFromContext(c)
      );

      if (!dpopValidation.valid) {
        return c.json(
          {
            error: dpopValidation.error || 'invalid_dpop_proof',
            error_description: dpopValidation.error_description || 'DPoP proof validation failed',
          },
          400
        );
      }

      // Store dpop_jkt for authorization code binding
      dpopJkt = dpopValidation.jkt;
      if (params.dpop_jkt && dpopJkt && !timingSafeEqual(params.dpop_jkt, dpopJkt)) {
        throw new RFCError(
          'invalid_request',
          400,
          'dpop_jkt does not match the key in the DPoP proof'
        );
      }
      log.debug('DPoP proof validated', {
        action: 'dpop_validate',
        jktPrefix: dpopJkt?.substring(0, 16),
      });
    }
    // Per RFC 9449 §10, FAPI 2.0, and HAIP 1.0, DPoP key binding at PAR (DPoP proof or dpop_jkt)
    // is optional: when provided it binds the authorization code, and when omitted the token
    // endpoint still enforces DPoP-bound access tokens via dpop_bound_access_tokens=true.
    dpopJkt ??= params.dpop_jkt;

    // Priority: FAPI max limit → KV config → OIDC config → default
    let requestUriExpiry: number;
    if (fapiConfig.enabled && fapiConfig.maxRequestUriExpiry) {
      // FAPI 2.0: request_uri expires in ≤ 60 seconds (configurable)
      requestUriExpiry = Math.min(fapiConfig.maxRequestUriExpiry, 60);
    } else if (oidcConfig.parExpiry) {
      requestUriExpiry = oidcConfig.parExpiry;
    } else {
      // Default: 600 seconds (10 minutes) per RFC 9126
      requestUriExpiry = 600;
    }

    // Build request data with optional dpop_jkt and authorization_details
    if (falRequiresSignedRequest && !requestObjectSigned) {
      return c.json(
        {
          error: 'invalid_request',
          error_description:
            'A request object the client signed, carrying every authorization parameter, is required (FAL3)',
        },
        400
      );
    }

    const target = resolveAuthorizationTarget(clientMetadata, params.resource, params.audience);
    if (!target.ok)
      return c.json({ error: 'invalid_target', error_description: target.description }, 400);

    // The identity credential's grant is for the credential issuer and nothing else: omitted
    // becomes the issuer, anything else is refused here (the token endpoint would refuse it late).
    // The administrator scope keeps its behaviour: a wrong resource fails at the token endpoint.
    // Reachable only while end-user issuance is available (the scope is refused above otherwise).
    let resourceFixedToIssuer = false;
    const finalParScopes = parseScopeList(params.scope);
    if (
      walletAuthenticated &&
      (finalParScopes.includes(IDENTITY_CREDENTIAL_SCOPE) ||
        finalParScopes.includes(MDL_CREDENTIAL_SCOPE))
    ) {
      if (
        (params.resource !== undefined && params.resource !== issuer) ||
        params.audience !== undefined
      ) {
        return c.json(
          {
            error: 'invalid_target',
            error_description: 'The credential issuer is the only target for this scope',
          },
          400
        );
      }
      resourceFixedToIssuer = true;
    }

    const requestData = {
      tenant_id: getTenantIdFromContext(c),
      client_id: params.client_id,
      response_type: params.response_type,
      redirect_uri: params.redirect_uri,
      scope: params.scope,
      state: params.state,
      nonce: params.nonce,
      resource: resourceFixedToIssuer
        ? issuer
        : params.resource === undefined
          ? undefined
          : target.resource,
      audience: resourceFixedToIssuer
        ? undefined
        : params.resource === undefined
          ? target.resource
          : undefined,
      code_challenge: params.code_challenge,
      code_challenge_method: params.code_challenge_method,
      response_mode: params.response_mode,
      prompt: params.prompt,
      display: params.display,
      max_age: params.max_age === undefined ? undefined : parseInt(params.max_age, 10),
      ui_locales: params.ui_locales,
      id_token_hint: params.id_token_hint,
      login_hint: params.login_hint,
      acr_values: params.acr_values,
      claims: params.claims,
      // P2: Store DPoP key thumbprint for binding
      dpop_jkt: dpopJkt,
      // RFC 9396: Rich Authorization Requests
      authorization_details: params.authorization_details,
      // Authrim extensions. The authorization endpoint applies the same registered-origin
      // validation used for direct authorization requests before either URI can be used.
      error_uri: params.error_uri,
      cancel_uri: params.cancel_uri,
      ...(requestObjectSigned ? { request_object_signed: true } : {}),
      ...(requestObjectEncrypted ? { request_object_encrypted: true } : {}),
      // Set from the verified attestation, for wallets only; no request parameter can set these.
      ...(walletAuthenticated
        ? {
            wallet_authenticated: true as const,
            ...(walletInstanceKeyThumbprint
              ? { wallet_instance_key_thumbprint: walletInstanceKeyThumbprint }
              : {}),
          }
        : {}),
    };

    // Store in PARRequestStore DO with region-aware sharding (issue #11: single-use guarantee)
    if (!c.env.PAR_REQUEST_STORE) {
      return c.json(
        {
          error: 'server_error',
          error_description: 'PAR request storage unavailable',
        },
        500
      );
    }

    // Use region-aware sharding based on client_id
    // This generates a region-sharded request URI: urn:ietf:params:oauth:request_uri:g{gen}:{region}:{shard}:par_{uuid}
    const uuid = crypto.randomUUID();
    const { stub, requestUri } = await getPARRequestStoreForNewRequest(
      c.env,
      getTenantIdFromContext(c),
      params.client_id,
      uuid
    );

    try {
      await stub.storeRequestRpc({
        requestUri,
        data: requestData,
        ttl: requestUriExpiry,
      });
    } catch (error) {
      log.error('PAR store error', { action: 'store' }, error as Error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to store PAR request',
        },
        500
      );
    }

    // RFC 9126: Return request_uri and expires_in
    return c.json(
      {
        request_uri: requestUri,
        expires_in: requestUriExpiry,
      },
      201
    );
  } catch (error: unknown) {
    // SECURITY: Log only error type in production, not description
    const isProduction = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';

    if (error instanceof RFCError) {
      if (isProduction) {
        log.error('PAR error', {
          action: 'handler',
          rfcError: error.rfcError,
          status: error.status,
        });
      } else {
        log.error('PAR error', { action: 'handler', rfcError: error.rfcError }, error);
      }
      return c.json(
        {
          error: error.rfcError,
          error_description: error.detail,
        },
        error.status as 200 | 201 | 400 | 401 | 404 | 405 | 500
      );
    }

    // Unexpected error - log for debugging
    log.error(
      'PAR unexpected error',
      { action: 'handler', redacted: isProduction },
      error as Error
    );

    return c.json(
      {
        error: 'server_error',
        error_description: 'An unexpected error occurred',
      },
      HTTP_STATUS.INTERNAL_SERVER_ERROR as 200 | 201 | 400 | 401 | 404 | 405 | 500
    );
  }
}
