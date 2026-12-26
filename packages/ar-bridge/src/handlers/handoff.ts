import { directAuthFlowAllowsMethod } from '@authrim/ar-lib-core/services/direct-auth-flow-policy';
import { proxiedPageOrigin } from '../utils/browser-origin';
import { generateAuthCode } from '../utils/direct-auth-code';
/**
 * Handoff Token Verification Handler
 * POST /handoff/verify
 *
 * The RP verifies the handoff token and issues an RP-specific access token
 *
 * security:
 * - Origin validation (the client's redirect URIs, or its web origin registry)
 * - State validation (CSRF mitigation)
 * - aud validation (token reuse prevention)
 * - Rate Limiting (brute-force mitigation)
 */

import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { Env } from '@authrim/ar-lib-core';
import type { Session } from '@authrim/ar-lib-core';
import {
  isManagedLoginUiClient,
  getChallengeStoreByChallengeId,
  getSessionStoreBySessionId,
  getSessionStoreForNewSession,
  isShardedSessionId,
  getTenantIdFromContext,
  resolveEffectiveSettings,
  falRequiresSignedPushedRequest,
  createAuthContextFromHono,
  createAccountAuthContextFromHono,
  resolveAccountDataContextFromHono,
  createPIIContextFromHono,
  CanonicalRuntimeUserStore,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  checkRateLimit,
  type RateLimitConfig,
  isAllowedOriginForClient,
  getWebOriginRegistry,
  extractDPoPProof,
  validateDPoPProof,
  createPhase1ErrorDetails,
  getSessionCookieSameSite,
  resolvePostLoginRedirectUrl,
  readExternalProviderUsagePolicy,
} from '@authrim/ar-lib-core';

type HandoffInclude = {
  session: boolean;
  user: boolean;
};
type HandoffRequestBody = {
  handoff_token: string;
  state: string;
  client_id: string;
  response_mode?: 'direct_auth';
  code_challenge?: string;
  code_challenge_method?: 'S256';
};
type HandoffArtifactResult = {
  direct_auth_artifact: string;
  expires_in: number;
  provider_id: string;
};
type HandoffSessionResult = {
  rpAccessToken: string;
  rpTokenTTL: number;
  userId: string;
  user: {
    id: string;
    email: string | null;
    name: string | null;
    emailVerified: boolean;
  };
};

const DEFAULT_HANDOFF_ARTIFACT_TTL_SECONDS = 60;
const MIN_HANDOFF_ARTIFACT_TTL_SECONDS = 30;
const MAX_HANDOFF_ARTIFACT_TTL_SECONDS = 300;

function clampHandoffArtifactTtlSeconds(value: number): number {
  return Math.min(
    MAX_HANDOFF_ARTIFACT_TTL_SECONDS,
    Math.max(MIN_HANDOFF_ARTIFACT_TTL_SECONDS, value)
  );
}

function parseHandoffArtifactTtlSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return clampHandoffArtifactTtlSeconds(Math.trunc(value));
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return clampHandoffArtifactTtlSeconds(Math.trunc(parsed));
    }
  }
  return undefined;
}

function resolveHandoffArtifactTtlSeconds(
  c: Context<{ Bindings: Env }>,
  client: Record<string, unknown>
): number {
  const clientTtl =
    parseHandoffArtifactTtlSeconds(client.handoff_artifact_ttl_seconds) ??
    parseHandoffArtifactTtlSeconds(client.handoff_artifact_ttl);
  if (clientTtl !== undefined) {
    return clientTtl;
  }

  const envTtl = parseHandoffArtifactTtlSeconds(
    (c.env as unknown as Record<string, unknown>).HANDOFF_ARTIFACT_TTL_SECONDS
  );
  return envTtl ?? DEFAULT_HANDOFF_ARTIFACT_TTL_SECONDS;
}

function handoffOAuthError(
  c: Context<{ Bindings: Env }>,
  error: string,
  errorDescription: string,
  status: 400 | 401 | 403 | 503 = 400,
  detailsCode?: 'dpop_proof_missing' | 'dpop_proof_invalid'
): Response {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(
    {
      error,
      error_description: errorDescription,
      ...(detailsCode ? { error_details: createPhase1ErrorDetails(detailsCode) } : {}),
    },
    status
  );
}

function getIncludeParam(c: Context<{ Bindings: Env }>): string | null {
  return c.req.query('include') ?? null;
}

function parseHandoffInclude(c: Context<{ Bindings: Env }>): HandoffInclude | Response {
  const include = getIncludeParam(c);
  if (!include) {
    return { session: false, user: false };
  }
  if (include === 'session,user') {
    return { session: true, user: true };
  }
  return handoffOAuthError(
    c,
    'invalid_request',
    'Unsupported include parameter. Use include=session,user.',
    400
  );
}

/** The provider keys a sign-in's artifact carries, null where it names none, 'invalid' if malformed. */
function parseExternalProviderUsageKey(
  value: unknown
): { providerId: string; ids: string[] } | null | 'invalid' {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const { providerId, ids } = value as { providerId?: unknown; ids?: unknown };
  if (
    typeof providerId !== 'string' ||
    providerId.length === 0 ||
    !Array.isArray(ids) ||
    !ids.every((id) => typeof id === 'string')
  ) {
    return 'invalid';
  }
  return { providerId, ids };
}

/** Whether `origin` (scheme, host and port, exactly) is registered to redeem the client's handoffs. */
async function isHandoffOriginRegistered(
  c: Context<{ Bindings: Env }>,
  coreAdapter: Parameters<typeof getWebOriginRegistry>[3],
  tenantId: string,
  clientId: string,
  origin: string
): Promise<boolean> {
  const registry = await getWebOriginRegistry(c.env, tenantId, clientId, coreAdapter, {
    bypassCache: true,
  });
  return registry.origins.some((entry) => entry.handoff_allowed && entry.origin === origin);
}

async function createHandoffSession(
  c: Context<{ Bindings: Env }>,
  body: HandoffRequestBody,
  options: { dpopJkt?: string }
): Promise<HandoffSessionResult | HandoffArtifactResult | Response> {
  const log = getLogger(c).module('HANDOFF');
  const clientIp =
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';
  const { handoff_token, state, client_id } = body;
  const tenantId = getTenantIdFromContext(c);

  // 0. Rate Limiting (brute-force mitigation)
  const rateLimitKey = `handoff:verify:${client_id}:${clientIp}`;
  const rateLimitConfig: RateLimitConfig = {
    maxRequests: 10, // 10 requests
    windowSeconds: 60, // 60 seconds
  };

  try {
    const { allowed } = await checkRateLimit(c.env, rateLimitKey, rateLimitConfig, tenantId);

    if (!allowed) {
      log.warn('Rate limit exceeded', {
        client_id,
        ip: clientIp,
      });
      return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED);
    }
  } catch (rateLimitError) {
    // Rate limit check failed - log but continue (fail-open for availability)
    log.error('Rate limit check failed', {}, rateLimitError as Error);
  }

  // 1. Origin validation (required:attack prevention)
  let origin: string | null = c.req.header('Origin') || null;

  // When the Origin header is missing, extract originTo from Referer (handled with try-catch)
  if (!origin) {
    const referer = c.req.header('Referer');
    if (referer) {
      try {
        origin = new URL(referer).origin;
      } catch {
        origin = null;
      }
    }
  }

  // Behind the login UI's proxy that Origin is the issuer's: the page's own is what is checked.
  const pageOrigin = proxiedPageOrigin(c);
  if (pageOrigin !== undefined) origin = pageOrigin;

  if (!origin) {
    log.error('Missing Origin header', {
      client_id,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_ORIGIN_NOT_ALLOWED);
  }

  // Extract and validate the origin from allowedRedirectUris tied to client_id
  const authCtx = createAuthContextFromHono(c, tenantId);
  const client = await authCtx.repositories.client.findByClientId(client_id);

  if (!client || client.enabled === false) {
    log.error('Client not found', {
      client_id,
      origin,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_CLIENT_NOT_FOUND);
  }

  // Parse redirect_uris from JSON string or plain string
  let redirectUris: string[];
  try {
    // Check if redirect_uris exists
    if (!client.redirect_uris) {
      throw new Error('redirect_uris is missing or null');
    }

    // Check if redirect_uris is already an array (shouldn't happen, but defensive)
    if (Array.isArray(client.redirect_uris)) {
      redirectUris = client.redirect_uris;
    } else if (typeof client.redirect_uris === 'string') {
      // Try to parse as JSON array first
      if (client.redirect_uris.trim().startsWith('[')) {
        // Text that opens with '[' parses to an array, or not at all.
        redirectUris = JSON.parse(client.redirect_uris) as string[];
      } else {
        // Treat as single URL string (legacy format or misconfigured client)
        redirectUris = [client.redirect_uris];
      }
    } else {
      throw new Error(`redirect_uris has unexpected type: ${typeof client.redirect_uris}`);
    }
  } catch (parseError) {
    log.error('Invalid redirect_uris format', {
      client_id,
      redirect_uris_type: typeof client.redirect_uris,
      redirect_uris_length: client.redirect_uris?.length || 0,
      error: parseError instanceof Error ? parseError.message : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.CLIENT_METADATA_INVALID);
  }

  // Determine if localhost is allowed based on environment
  const allowLocalhost =
    c.env.ENVIRONMENT === 'development' ||
    c.env.ALLOW_LOCALHOST === 'true' ||
    c.env.ALLOW_LOCALHOST === '1';

  // Create client-like object for origin validation
  const clientForValidation = {
    redirect: {
      allowedRedirectUris: redirectUris,
      allowLocalhost,
    },
  };

  // The registry is where a client's own pages are approved for a handoff; a login UI client may
  // have no redirect URI at all. Read from the store, so a withdrawn origin is refused at once.
  if (
    !isAllowedOriginForClient(clientForValidation, origin) &&
    !(await isHandoffOriginRegistered(c, authCtx.coreAdapter, tenantId, client_id, origin))
  ) {
    log.error('Origin not allowed - POTENTIAL ATTACK', {
      client_id,
      origin,
      allowed_redirect_uris: redirectUris,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_ORIGIN_NOT_ALLOWED);
  }

  // 2. Consume the handoff token
  const handoffStore = await getChallengeStoreByChallengeId(
    c.env,
    handoff_token,
    getTenantIdFromContext(c)
  );

  let handoffData: {
    challenge: string; // sessionId
    userId: string;
    metadata?: {
      client_id?: string;
      state: string;
      aud: string;
      created_at: number;
      origin?: string;
      /** The external provider that signed the user in, where the artifact comes from a sign-in. */
      external_provider_usage_key?: unknown;
      /** `signup` where that sign-in created the account; otherwise it signed in to one. */
      external_provider_usage?: unknown;
      provider_id?: string;
      provider_slug?: string;
      scope?: string;
      attempt_interaction_id?: string;
      authorization_challenge_id?: string;
    };
  };

  try {
    handoffData = (await handoffStore.consumeChallengeRpc({
      id: `handoff:${handoff_token}`,
      tenantId: getTenantIdFromContext(c),
      type: 'handoff',
    })) as typeof handoffData;
  } catch {
    log.warn('Invalid or expired handoff token', {
      client_id,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  // 3. aud validation (token reuse prevention)
  const allowedHandoffAudiences = new Set(['handoff', 'saml_sp_cookie_handoff']);
  if (
    typeof handoffData.metadata?.aud !== 'string' ||
    !allowedHandoffAudiences.has(handoffData.metadata.aud)
  ) {
    log.error('Invalid token audience', {
      expected: 'handoff or saml_sp_cookie_handoff',
      received: handoffData.metadata?.aud,
      client_id,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  if (body.response_mode === 'direct_auth' && handoffData.metadata.aud !== 'handoff')
    return handoffOAuthError(
      c,
      'invalid_request',
      'This handoff only supports cookie finalization',
      400
    );

  if (
    handoffData.metadata.aud === 'saml_sp_cookie_handoff' &&
    handoffData.metadata.origin &&
    handoffData.metadata.origin !== origin
  ) {
    log.error('Origin mismatch - POTENTIAL ATTACK', {
      expected: handoffData.metadata.origin,
      received: origin,
      client_id,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  const createdAt = handoffData.metadata.created_at;
  const artifactTtlSeconds = resolveHandoffArtifactTtlSeconds(
    c,
    client as unknown as Record<string, unknown>
  );
  if (
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    createdAt + artifactTtlSeconds * 1000 <= Date.now()
  ) {
    log.warn('Expired or malformed handoff artifact', {
      client_id,
      createdAt,
      artifactTtlSeconds,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  // 4. State validation (CSRF mitigation)
  if (handoffData.metadata.state !== state) {
    log.error('State mismatch - POTENTIAL CSRF ATTACK', {
      expected: handoffData.metadata.state,
      received: state,
      client_id,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  // 5. client_id validation
  if (handoffData.metadata.client_id && handoffData.metadata.client_id !== client_id) {
    log.error('Client ID mismatch - POTENTIAL ATTACK', {
      expected: handoffData.metadata.client_id,
      received: client_id,
      ip: clientIp,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }

  // 5b. An artifact from an external provider's sign-in is honoured only while the tenant still
  // lets that provider sign people in (it may have been turned off since the sign-in), before any
  // session is made. One from a sign-in that created the account (a sign-up: the artifact says so,
  // as the server wrote it) is honoured while the tenant lets the provider sign people up or in.
  const usageKey = parseExternalProviderUsageKey(handoffData.metadata.external_provider_usage_key);
  if (usageKey === 'invalid') {
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
  }
  if (usageKey) {
    let loginEnabled: boolean;
    try {
      const policy = await readExternalProviderUsagePolicy(c.env, tenantId, usageKey);
      loginEnabled =
        policy.loginEnabled ||
        (handoffData.metadata.external_provider_usage === 'signup' && policy.signupEnabled);
    } catch (error) {
      log.error('External provider usage settings are unavailable', {}, error as Error);
      c.header('Retry-After', '1');
      return handoffOAuthError(
        c,
        'temporarily_unavailable',
        'Provider settings are unavailable',
        503
      );
    }
    if (!loginEnabled) {
      log.warn('External provider sign-in was turned off before the handoff was redeemed', {
        client_id,
      });
      return handoffOAuthError(c, 'access_denied', 'This provider cannot be used to sign in', 403);
    }
  }

  // 6. AS SSO session validation
  const asSessionId = handoffData.challenge;

  if (!isShardedSessionId(asSessionId)) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }

  const { stub: asSessionStore } = getSessionStoreBySessionId(c.env, asSessionId, tenantId);
  const asSessionResult = await asSessionStore.getSessionRpc(asSessionId);

  if (!asSessionResult) {
    log.warn('AS SSO session expired', {
      sessionId: asSessionId,
      client_id,
    });
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
  }

  // Use explicit type annotation after null check
  const asSession: Session = asSessionResult;
  if (
    asSession.userId !== handoffData.userId ||
    !Number.isFinite(asSession.expiresAt) ||
    asSession.expiresAt <= Date.now()
  )
    return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);

  // 7. Read the verified artifact user from the account that owns its Core and PII.
  // Client definitions above remain in tenant metadata.
  try {
    await resolveAccountDataContextFromHono(c, handoffData.userId);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'lookup_destination_revalidation_failed' &&
      error.cause === 'account_inactive'
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
    }
    throw error;
  }
  const accountAuth = createAccountAuthContextFromHono(c, tenantId);
  const piiCtx = createPIIContextFromHono(c, tenantId);
  const runtimeUsers = new CanonicalRuntimeUserStore({
    coreAdapter: accountAuth.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId,
  });
  const runtimeUser = await runtimeUsers.findById(handoffData.userId);

  if (!runtimeUser) {
    log.warn('User not found or inactive', {
      userId: handoffData.userId,
      client_id,
    });
    return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
  }

  if (body.response_mode === 'direct_auth') {
    if (
      !options.dpopJkt ||
      body.code_challenge_method !== 'S256' ||
      !body.code_challenge ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.code_challenge)
    )
      return handoffOAuthError(c, 'invalid_request', 'S256 PKCE is required', 400);
    const providerId = handoffData.metadata.provider_id ?? asSession.data?.external_provider_id;
    if (typeof providerId !== 'string' || !providerId)
      return handoffOAuthError(c, 'invalid_request', 'Missing handoff provider binding', 400);
    const artifact = await generateAuthCode(
      c.env,
      tenantId,
      handoffData.userId,
      body.code_challenge,
      {
        method: 'external_idp',
        ...(handoffData.metadata.scope !== undefined ? { scope: handoffData.metadata.scope } : {}),
        client_id,
        channel: 'browser',
        provider_id: providerId,
        provider_slug: handoffData.metadata.provider_slug,
        ...(handoffData.metadata.attempt_interaction_id
          ? { attempt_interaction_id: handoffData.metadata.attempt_interaction_id }
          : {}),
        ...(handoffData.metadata.authorization_challenge_id
          ? { authorization_challenge_id: handoffData.metadata.authorization_challenge_id }
          : {}),
        ...(handoffData.metadata.external_provider_usage === 'signup' ? { usage: 'signup' } : {}),
        ...(asSession.data?.upstream_acr ? { upstream_acr: asSession.data.upstream_acr } : {}),
        ...(asSession.data?.reauth_proven_at
          ? {
              reauth_proven_at: asSession.data.reauth_proven_at,
              reauth_proven_amr: asSession.data.reauth_proven_amr,
            }
          : {}),
        created_at: Date.now(),
      },
      {
        dpopJkt: options.dpopJkt,
        sessionData: asSession.data,
        authTime:
          typeof asSession.createdAt === 'number' && Number.isFinite(asSession.createdAt)
            ? Math.floor(asSession.createdAt / 1000)
            : undefined,
      }
    );
    return { direct_auth_artifact: artifact, expires_in: 60, provider_id: providerId };
  }
  // SAML handoffs retain their protocol-specific browser-session gate. External IdP handoffs
  // obey the same current service policy as Direct Auth managed sessions.
  if (handoffData.metadata.aud === 'handoff') {
    try {
      const managedLoginUi = await isManagedLoginUiClient(authCtx.coreAdapter, tenantId, client_id);
      const metadata = {
        method: 'external_idp',
        provider_id: handoffData.metadata.provider_id ?? asSession.data?.external_provider_id,
        provider_slug: handoffData.metadata.provider_slug,
        attempt_interaction_id: handoffData.metadata.attempt_interaction_id,
        authorization_challenge_id: handoffData.metadata.authorization_challenge_id,
        ...(handoffData.metadata.external_provider_usage === 'signup' ? { usage: 'signup' } : {}),
      };
      if (
        !(await directAuthFlowAllowsMethod(
          c.env,
          authCtx.coreAdapter,
          tenantId,
          client_id,
          metadata,
          {
            managedSession: managedLoginUi,
            requireCompleted: !managedLoginUi,
            ...(!managedLoginUi
              ? { completedSession: { id: asSession.id, userId: asSession.userId } }
              : {}),
          }
        ))
      )
        return handoffOAuthError(
          c,
          'access_denied',
          'The service Flow does not allow this authentication method',
          403
        );
    } catch {
      return handoffOAuthError(
        c,
        'temporarily_unavailable',
        'Authentication Flow settings are unavailable',
        503
      );
    }
  }
  // 8. Issue a new RP-specific Access Token (Session)
  // ⚠️ Important: Do not return the AS SessionID directly (XSS mitigation)
  const { stub: rpSessionStore, sessionId: rpAccessToken } = await getSessionStoreForNewSession(
    c.env,
    tenantId
  );
  const rpTokenTTL = Math.min(60 * 60, Math.floor((asSession.expiresAt - Date.now()) / 1000));

  if (rpTokenTTL <= 0) return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);

  await rpSessionStore.createSessionRpc(
    rpAccessToken,
    handoffData.userId,
    rpTokenTTL,
    {
      email: runtimeUser.email,
      name: runtimeUser.name,
      amr: asSession.data?.amr || ['external_idp'],
      acr: asSession.data?.acr || 'urn:mace:incommon:iap:bronze',
      // The assurance evidence of the AS session goes with its amr.
      ...(asSession.data?.unverified_amr !== undefined
        ? { unverified_amr: asSession.data.unverified_amr }
        : {}),
      ...(typeof asSession.data?.upstream_acr === 'string'
        ? { upstream_acr: asSession.data.upstream_acr }
        : {}),
      // A verified new upstream login goes with it, to complete a re-authentication.
      ...(Array.isArray(asSession.data?.reauth_proven_amr) &&
      typeof asSession.data?.reauth_proven_at === 'number'
        ? {
            reauth_proven_amr: asSession.data.reauth_proven_amr,
            reauth_proven_at: asSession.data.reauth_proven_at,
          }
        : {}),
      ...(typeof asSession.data?.runtime_interaction_id === 'string'
        ? { runtime_interaction_id: asSession.data.runtime_interaction_id }
        : {}),
      ...(asSession.data?.session_profile_id
        ? { session_profile_id: asSession.data.session_profile_id }
        : {}),
      ...(asSession.data?.session_extension
        ? { session_extension: asSession.data.session_extension }
        : {}),
      client_id,
      audience: 'rp', // Mark explicitly as an RP token
      source_session_id: asSessionId, // Record the AS SessionID (for audit)
      token_type: options.dpopJkt ? 'DPoP' : 'Cookie',
      ...(options.dpopJkt ? { cnf: { jkt: options.dpopJkt } } : {}),
    },
    tenantId,
    { kind: 'unchanged', path: 'bridge:handoff' }
  );

  log.info('Handoff successful', {
    userId: handoffData.userId,
    client_id,
    rpAccessToken,
    responseMode: options.dpopJkt ? 'dpop-json' : 'cookie-only',
  });

  return {
    rpAccessToken,
    rpTokenTTL,
    userId: handoffData.userId,
    user: {
      id: handoffData.userId,
      email: runtimeUser.email,
      name: runtimeUser.name,
      emailVerified: runtimeUser.email_verified === 1,
    },
  };
}

export async function handleHandoffVerify(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('HANDOFF');

  try {
    const body = await c.req.json<HandoffRequestBody>();

    const { handoff_token, state, client_id } = body;

    if (!handoff_token || !state || !client_id) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'handoff_token, state, client_id' },
      });
    }

    if (body.response_mode !== undefined && body.response_mode !== 'direct_auth')
      return handoffOAuthError(c, 'invalid_request', 'Unsupported response mode', 400);
    if (
      body.response_mode === 'direct_auth' &&
      (body.code_challenge_method !== 'S256' ||
        !body.code_challenge ||
        !/^[A-Za-z0-9_-]{43}$/.test(body.code_challenge))
    )
      return handoffOAuthError(c, 'invalid_request', 'S256 PKCE is required', 400);
    const include = parseHandoffInclude(c);
    if (include instanceof Response) {
      return include;
    }

    const dpopProof = extractDPoPProof(c.req.raw.headers);
    if (!dpopProof) {
      return handoffOAuthError(
        c,
        'invalid_request',
        'DPoP proof is required for handoff token verification',
        400,
        'dpop_proof_missing'
      );
    }

    const dpopValidation = await validateDPoPProof(
      dpopProof,
      c.req.method,
      c.req.url,
      undefined,
      c.env,
      client_id,
      getTenantIdFromContext(c)
    );
    if (!dpopValidation.valid || !dpopValidation.jkt) {
      return handoffOAuthError(
        c,
        'invalid_request',
        dpopValidation.error_description || 'DPoP validation failed',
        400,
        'dpop_proof_invalid'
      );
    }
    const dpopJkt = dpopValidation.jkt;

    // Assurance FAL3 (fal3_requires_par) needs a pushed, signed authorization request, which an
    // external IdP login handed off here never had: decided before the artifact is spent.
    let fal3Required: boolean;
    try {
      fal3Required = falRequiresSignedPushedRequest(
        await resolveEffectiveSettings(c.env, 'assurance', {
          tenantId: getTenantIdFromContext(c),
        })
      );
    } catch (error) {
      log.error(
        'Failed to load assurance settings',
        { action: 'assurance_settings' },
        error as Error
      );
      return handoffOAuthError(
        c,
        'temporarily_unavailable',
        'Assurance settings are temporarily unavailable',
        503
      );
    }
    if (fal3Required) {
      return handoffOAuthError(
        c,
        'unauthorized_client',
        'A handoff does not meet the required federation assurance level (FAL3)',
        400
      );
    }

    const handoffSession = await createHandoffSession(c, body, { dpopJkt });
    if (handoffSession instanceof Response) {
      return handoffSession;
    }

    if ('direct_auth_artifact' in handoffSession) {
      c.header('Cache-Control', 'no-store');
      return c.json(handoffSession);
    }
    // 9. Return the response
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      token_type: 'DPoP',
      access_token: handoffSession.rpAccessToken, // RP-specific token (separate from the AS SessionID)
      expires_in: handoffSession.rpTokenTTL,
      ...(include.session
        ? {
            session: {
              id: handoffSession.rpAccessToken,
              userId: handoffSession.userId,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + handoffSession.rpTokenTTL * 1000).toISOString(),
            },
          }
        : {}),
      ...(include.user ? { user: handoffSession.user } : {}),
    });
  } catch (error) {
    log.error('Handoff verify error', {
      action: 'handoff_verify',
      errorType: error instanceof Error ? error.name : 'Unknown',
      errorMessage: error instanceof Error ? error.message : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleHandoffFinalize(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('HANDOFF');

  try {
    const body = await c.req.json<HandoffRequestBody>();
    const { handoff_token, state, client_id } = body;

    if (!handoff_token || !state || !client_id) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'handoff_token, state, client_id' },
      });
    }

    const handoffSession = await createHandoffSession(c, { handoff_token, state, client_id }, {});
    if (handoffSession instanceof Response) {
      return handoffSession;
    }

    if ('direct_auth_artifact' in handoffSession)
      return handoffOAuthError(c, 'invalid_request', 'Invalid finalize response', 400);
    const isSecure = new URL(c.req.url).protocol === 'https:';
    setCookie(c, 'authrim_session', handoffSession.rpAccessToken, {
      path: '/',
      httpOnly: true,
      secure: isSecure,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: handoffSession.rpTokenTTL,
    });

    const tenantId = getTenantIdFromContext(c);
    const postLoginRedirect = await resolvePostLoginRedirectUrl(c.env, tenantId);

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      ok: true,
      expires_in: handoffSession.rpTokenTTL,
      redirect_url: postLoginRedirect.redirectUrl,
    });
  } catch (error) {
    log.error('Handoff finalize error', {
      action: 'handoff_finalize',
      errorType: error instanceof Error ? error.name : 'Unknown',
      errorMessage: error instanceof Error ? error.message : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
