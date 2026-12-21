/**
 * VP Authorization Route
 *
 * Initiates a VP (Verifiable Presentation) request.
 * Creates a VP request and returns the authorization URL for the wallet.
 *
 * Uses region-aware sharding for Durable Object placement:
 * - ID format: g{gen}:{region}:{shard}:vp_{uuid}
 * - Colocates requests from same client for caching
 * - locationHint for optimal regional placement
 */

import type { Context } from 'hono';
import { exportJWK, generateKeyPair, type JWK, type JWTPayload } from 'jose';
import type { Env, VPRequestState } from '../../types';
import { generateSecureNonce, sha256Base64url } from '../../utils/crypto';
import { getVPRequestStoreForNewRequest } from '../../utils/vp-request-sharding';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  getTenantIdFromContext,
  resolveAuthCorePersistenceAdapterFromEnv,
  ClientRepository,
  haipLoginRequestShape,
} from '@authrim/ar-lib-core';
import { getRequestIssuerUrl } from '../../request-identifiers';
import { HAIP_LOGIN_RESPONSE_ENC_VALUES } from '../haip-login/haip-login-protocol';
import { extractRequestedMdocClaims } from './response';

/** Supported client_id_scheme values per OID4VP 1.0 Final / HAIP 1.0 */
type ClientIdScheme = 'pre-registered' | 'x509_hash';

const SUPPORTED_CLIENT_ID_SCHEMES: ClientIdScheme[] = ['pre-registered', 'x509_hash'];

interface KeyManagerHaipVerifierStub {
  getHaipLoginVerifierRpc(): Promise<{
    clientId: string;
    issuingCaAki: string;
    issuerHost: string;
    chainNotAfter: number;
  } | null>;
  signHaipLoginRequestRpc(payload: JWTPayload): Promise<{ token: string }>;
}

interface VPAuthorizeRequest {
  /** Tenant ID. If present, it must match the request context tenant. */
  tenant_id?: string;

  /** Client ID (RP identifier; optional when client_id_scheme is 'x509_hash') */
  client_id?: string;

  /** Client ID scheme (OID4VP 1.0 / HAIP 1.0) */
  client_id_scheme?: ClientIdScheme;

  /** Response mode (defaults to 'direct_post.jwt' for x509_hash, 'direct_post' otherwise) */
  response_mode?: 'direct_post' | 'direct_post.jwt';

  /** Optional request_uri_method hint for the openid4vp:// URI ('get' or 'post') */
  request_uri_method?: 'get' | 'post';

  /** Inline presentation definition */
  presentation_definition?: object;

  /** DCQL query (alternative to presentation_definition) */
  dcql_query?: object;

  /** Deprecated inputs are rejected; Authrim generates both values. */
  response_uri?: string;
  state?: string;

  /** User ID (for attribute linking) */
  user_id?: string;
}

/**
 * POST /vp/authorize
 *
 * Creates a VP authorization request and returns the request URI.
 * The wallet fetches this URI to get the presentation definition.
 */
export async function vpAuthorizeRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-VERIFIER');
  try {
    const body = await c.req.json<VPAuthorizeRequest>();
    const tenantId = getTenantIdFromContext(c);

    if (body.tenant_id && body.tenant_id !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Validate client_id_scheme if provided
    const clientIdScheme: ClientIdScheme = body.client_id_scheme ?? 'pre-registered';
    if (!SUPPORTED_CLIENT_ID_SCHEMES.includes(clientIdScheme)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    let resolvedClientId = body.client_id ?? '';
    let keyManagerStub: KeyManagerHaipVerifierStub | undefined;
    if (clientIdScheme === 'x509_hash') {
      keyManagerStub = c.env.KEY_MANAGER.get(
        c.env.KEY_MANAGER.idFromName(`${tenantId}-v3`)
      ) as unknown as KeyManagerHaipVerifierStub;
      const verifier = await keyManagerStub.getHaipLoginVerifierRpc();
      if (!verifier?.clientId) {
        return createErrorResponse(c, AR_ERROR_CODES.CLIENT_INVALID);
      }
      resolvedClientId = verifier.clientId;
    } else {
      if (!resolvedClientId) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'client_id' },
        });
      }
      const adapter = await resolveAuthCorePersistenceAdapterFromEnv(c.env, 'vc-vp-authorize', {
        tenantId,
      });
      const client = await new ClientRepository(adapter, tenantId).findByClientId(resolvedClientId);
      if (!client || client.enabled === false) {
        return createErrorResponse(c, AR_ERROR_CODES.CLIENT_INVALID);
      }
    }

    if (!body.presentation_definition && !body.dcql_query) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'presentation_definition' },
      });
    }
    if (body.response_uri || body.state) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    // Validate DCQL claim paths, IDs, values, trusted_authorities, and claim_sets at the
    // authorization boundary so client errors return HTTP 400 before signing or storing a request.
    if (body.dcql_query !== undefined) {
      const mdocCheck = extractRequestedMdocClaims(body.dcql_query as VPRequestState['dcqlQuery']);
      if (!mdocCheck.ok) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
    }

    const responseMode: 'direct_post' | 'direct_post.jwt' =
      body.response_mode ?? (clientIdScheme === 'x509_hash' ? 'direct_post.jwt' : 'direct_post');
    if (
      (clientIdScheme === 'x509_hash' && responseMode !== 'direct_post.jwt') ||
      (clientIdScheme === 'pre-registered' && responseMode !== 'direct_post')
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Generate UUID and nonce (16 bytes = 32 hex chars, <= 43 chars for OID4VP/HAIP interop)
    const uuid = crypto.randomUUID();
    const nonce = await generateSecureNonce(16);
    const statusToken = await generateSecureNonce(32);

    // Calculate expiry (signed x509_hash JARs are bounded to 600s per haipLoginRequestShape)
    const rawExpirySeconds = parseInt(c.env.VP_REQUEST_EXPIRY_SECONDS || '300', 10);
    const parsedExpirySeconds =
      Number.isFinite(rawExpirySeconds) && rawExpirySeconds > 0 ? rawExpirySeconds : 300;
    const expirySeconds =
      clientIdScheme === 'x509_hash' ? Math.min(parsedExpirySeconds, 600) : parsedExpirySeconds;
    const now = Date.now();
    const expiresAt = now + expirySeconds * 1000;

    // Get region-sharded DO stub and request ID
    const { stub, requestId } = await getVPRequestStoreForNewRequest(
      c.env,
      tenantId,
      resolvedClientId,
      uuid
    );

    // Build response URI (direct_post.jwt embeds requestId in path because state is inside JWE)
    const baseUrl = getRequestIssuerUrl(c);
    const responseUri =
      responseMode === 'direct_post.jwt'
        ? `${baseUrl}/vp/response/${requestId}`
        : `${baseUrl}/vp/response`;

    let signedRequestObject: string | undefined;
    let requestObjectPayload: Record<string, unknown> | undefined;
    let encryptionPrivateJwk: Record<string, unknown> | undefined;
    let encryptionKeyId: string | undefined;

    if (clientIdScheme === 'x509_hash' && keyManagerStub) {
      const pair = await generateKeyPair('ECDH-ES', { crv: 'P-256', extractable: true });
      const kid = await generateSecureNonce(16);
      const publicJwk: JWK = {
        ...(await exportJWK(pair.publicKey)),
        use: 'enc',
        alg: 'ECDH-ES',
        kid,
      };
      const privateJwk = (await exportJWK(pair.privateKey)) as Record<string, unknown>;
      encryptionPrivateJwk = privateJwk;
      encryptionKeyId = kid;

      const payload: JWTPayload = {
        aud: 'https://self-issued.me/v2',
        client_id: resolvedClientId,
        response_type: 'vp_token',
        response_mode: responseMode,
        response_uri: responseUri,
        nonce,
        state: requestId,
        iat: Math.floor(now / 1000),
        exp: Math.floor(expiresAt / 1000),
        client_metadata: {
          jwks: { keys: [publicJwk] },
          encrypted_response_enc_values_supported: [...HAIP_LOGIN_RESPONSE_ENC_VALUES],
          vp_formats_supported: {
            'dc+sd-jwt': {
              'sd-jwt_alg_values': ['ES256', 'ES384', 'ES512'],
              'kb-jwt_alg_values': ['ES256', 'ES384', 'ES512'],
            },
            mso_mdoc: {
              issuerauth_alg_values: [-7],
              deviceauth_alg_values: [-7],
            },
          },
        },
        ...(body.dcql_query !== undefined ? { dcql_query: body.dcql_query } : {}),
        ...(body.presentation_definition
          ? { presentation_definition: body.presentation_definition }
          : {}),
      };
      if (!responseUri.startsWith('https://')) {
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }
      if (!haipLoginRequestShape(payload, Math.floor(now / 1000))) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      requestObjectPayload = payload;
      const signed = await keyManagerStub.signHaipLoginRequestRpc(payload);
      signedRequestObject = signed.token;
    }

    // Create VP request state
    const vpRequest: VPRequestState = {
      id: requestId,
      tenantId,
      clientId: resolvedClientId,
      nonce,
      state: requestId,
      statusTokenHash: await sha256Base64url(statusToken),
      presentationDefinition:
        body.presentation_definition as VPRequestState['presentationDefinition'],
      dcqlQuery: body.dcql_query as VPRequestState['dcqlQuery'],
      responseUri,
      responseMode,
      signedRequestObject,
      requestObjectPayload,
      encryptionPrivateJwk,
      encryptionKeyId,
      status: 'pending',
      createdAt: now,
      expiresAt,
    };

    // Store in Durable Object
    const storeResponse = await stub.fetch(
      new Request('https://internal/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(vpRequest),
      })
    );
    if (!storeResponse.ok) throw new Error('vp_request_create_failed');

    const requestUri = `${baseUrl}/vp/request/${requestId}`;
    const openid4vpParams = new URLSearchParams({
      client_id: resolvedClientId,
      request_uri: requestUri,
    });
    if (body.request_uri_method === 'post' || body.request_uri_method === 'get') {
      openid4vpParams.set('request_uri_method', body.request_uri_method);
    }

    // Build authorization request summary
    const authorizationRequest = {
      response_type: 'vp_token',
      client_id: resolvedClientId,
      client_id_scheme: clientIdScheme,
      response_mode: responseMode,
      response_uri: responseUri,
      nonce,
      state: requestId,
      presentation_definition: body.presentation_definition,
      dcql_query: body.dcql_query,
    };

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      request_id: requestId,
      status_token: statusToken,
      request_uri: requestUri,
      openid4vp_uri: `openid4vp://?${openid4vpParams.toString()}`,
      nonce,
      expires_in: expirySeconds,
      authorization_request: authorizationRequest,
    });
  } catch (error) {
    log.error('VP authorization failed', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
