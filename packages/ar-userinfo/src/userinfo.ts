import { ACCOUNT_LIFECYCLE_CLAIM, readAccountLifecycleClaim } from './account-lifecycle';
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  introspectTokenFromContext,
  getClientCached,
  createPIIContextFromHono,
  encryptJWT,
  isUserInfoEncryptionRequired,
  getClientPublicKey,
  validateJWEOptions,
  resolveEffectiveSettings,
  buildRequestIssuerUrl,
  getLogger,
  getWaitUntilFromContext,
  getTenantIdFromContext,
  type JWEAlgorithm,
  type JWEEncryption,
  parseClaimsRequest,
  evaluateClaimsForTarget,
  claimsRequestRestrictsSub,
  pairwiseTokenLacksReference,
  buildStandardUserClaims,
  canonicalProjectionToOIDCClaimsUser,
  applyOIDCIdentityMapping,
  createAuthContextFromHono,
  OIDCIdentityMappingRuntimeError,
  applyReleaseApproval,
  readReleaseApproval,
  RELEASE_APPROVAL_CLAIM,
  accessTokenConsentGrant,
  isAccessTokenConsentWithdrawn,
  findOAuthClientConsentRevocation,
  createAccountAuthContextFromHono,
  createSigningKeyCache,
  getTenantSigningKey,
  resolveAccountDataContextFromHono,
  resolveIDTokenSigningPolicy,
  resolveAssuranceClaims,
  resolveDisclosedServerClaims,
  loadSubjectServerClaims,
  DisclosedServerClaimsUnavailableError,
  IdentityMappingResolutionError,
  IdentityMappingSelectionError,
  RuntimePortUnavailableError,
} from '@authrim/ar-lib-core';
import { clientSurfaceRefusal } from './client-surface';
import {
  resolveUserInfoSigningAlgorithm,
  resolveIDTokenSigningAlgorithm,
  type OIDCSigningAlgorithm,
} from '@authrim/ar-lib-core/utils/oidc-signing';
import { SignJWT } from 'jose';
import {
  scheduleIdentityMappingFailure,
  type IdentityMappingFailureContext,
} from '@authrim/ar-lib-core/services/identity-mapping-failures';

// ===== Key Caching for Performance Optimization =====
// Per-tenant Map cache for signing keys (avoids expensive RSA key import on every request)
const KEY_CACHE_TTL = 60000; // 60 seconds
const MAX_SIGNING_KEY_CACHE_ENTRIES = 128;
const signingKeyCache = createSigningKeyCache({
  ttlMs: KEY_CACHE_TTL,
  maxEntries: MAX_SIGNING_KEY_CACHE_ENTRIES,
});

/**
 * Get signing key from KeyManager with per-tenant caching.
 * Checks KV version signal to detect cross-worker emergency rotations.
 */
function getSigningKeyFromKeyManager(
  env: Env,
  tenantId: string,
  algorithm: OIDCSigningAlgorithm
): Promise<{ privateKey: CryptoKey; kid: string }> {
  // Without a KEY_MANAGER binding this throws 'KEY_MANAGER binding not available' (previously a
  // TypeError from the missing binding).
  return getTenantSigningKey(env, tenantId, {
    cache: signingKeyCache,
    keyManagerRead: 'active-only',
    algorithm,
    importPrivateKey: async (pem, alg) => {
      const { importPKCS8 } = await import('jose');
      return importPKCS8(pem, alg);
    },
  });
}

/** A retryable refusal that carries no claims. */
function unavailable(c: Context<{ Bindings: Env }>, description: string) {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json({ error: 'temporarily_unavailable', error_description: description }, 503);
}

/**
 * Whether this runtime reads the app's identity mapping through ports. A read that cannot be made
 * there is the runtime being unavailable (retryable), where Cloudflare answers it as a fault.
 */
function readsMappingThroughPorts(env: Env): boolean {
  return env.AUTH_RUNTIME_PORTS !== undefined || env.KEY_RUNTIME_PORTS !== undefined;
}

/** Whether the mapping could not be applied because a store it reads could not answer. */
function isMappingReadUnavailable(error: unknown): boolean {
  if (error instanceof RuntimePortUnavailableError) return true;
  if (error instanceof IdentityMappingSelectionError) return error.code === 'settings_unreadable';
  if (error instanceof IdentityMappingResolutionError)
    return error.code === 'admin_database_unavailable';
  return error instanceof OIDCIdentityMappingRuntimeError && error.details.infrastructure === true;
}

/**
 * UserInfo Endpoint Handler
 * https://openid.net/specs/openid-connect-core-1_0.html#UserInfo
 *
 * Returns claims about the authenticated user
 */
export async function userinfoHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('USERINFO');
  const tenantId = getTenantIdFromContext(c);
  const requestIssuer = buildRequestIssuerUrl(c.req.raw, c.env, tenantId);
  const requestInteractionId = c.req.header('x-fapi-interaction-id');
  c.header('x-fapi-interaction-id', requestInteractionId || crypto.randomUUID());

  // Perform comprehensive token validation (including DPoP if present)
  // UserInfo is a protected resource in its own right. Accept the endpoint URL as the
  // resource indicator while retaining issuer-scoped access tokens for compatibility.
  let introspection: Awaited<ReturnType<typeof introspectTokenFromContext>>;
  try {
    introspection = await introspectTokenFromContext(c, {
      audience: [requestIssuer, `${requestIssuer.replace(/\/$/u, '')}/userinfo`],
      // An app that is given a pairwise sub holds a token whose sub is not the user's id: the
      // account is opened from its sealed reference.
      allowSubjectReference: true,
    });
  } catch (error) {
    // A runtime with ports reads a token's revocation from its own store and refuses to answer
    // when that cannot be read (a revoked token must not be served). Never claims, and retryable.
    if (!(error instanceof RuntimePortUnavailableError)) throw error;
    log.error('UserInfo token state is unavailable', { port: error.code });
    return unavailable(c, 'Token state is unavailable');
  }

  if (!introspection.valid) {
    // Token validation failed - return error
    // Type narrowing: when valid is false, error is guaranteed to be present
    if (!introspection.error) {
      return c.json({ error: 'server_error', error_description: 'Unknown error' }, 500);
    }
    const error = introspection.error;
    c.header('WWW-Authenticate', error.wwwAuthenticate);

    return c.json(
      {
        error: error.error,
        error_description: error.error_description,
      },
      error.statusCode as any
    );
  }

  // Token is valid - extract claims
  // Type narrowing: when valid is true, claims is guaranteed to be present
  if (!introspection.claims) {
    return c.json({ error: 'server_error', error_description: 'Missing claims' }, 500);
  }
  const tokenClaims = introspection.claims;
  // The sub recorded in the token (the one the app was given: never derived again here), and the
  // account it is for (every lookup is by the account's id, never by the recorded sub).
  const recordedSub = tokenClaims.sub as string;
  const sub = introspection.accountUserId ?? recordedSub;
  const scope = (tokenClaims.scope as string) || '';
  const claimsParam = (tokenClaims.claims as string) || undefined;
  const scopes = scope.split(' ');

  // OIDC Core 5.3.1: Check if openid scope is required. Configurable (Settings API for the
  // client or tenant, else the older oauth-config value, else env) for OAuth 2.0 compatibility.
  const tokenClientId =
    typeof tokenClaims.client_id === 'string' ? tokenClaims.client_id : undefined;
  const requireOpenidScope =
    (
      await resolveEffectiveSettings(c.env, 'oauth', {
        tenantId: getTenantIdFromContext(c),
        clientId: tokenClientId,
      })
    )['oauth.userinfo_require_openid'] !== false;

  if (requireOpenidScope && !scopes.includes('openid')) {
    c.header('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="openid"');
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(
      {
        error: 'insufficient_scope',
        error_description: 'Access token must have openid scope for UserInfo endpoint',
      },
      403
    );
  }

  if (!sub) {
    return c.json(
      {
        error: 'invalid_token',
        error_description: 'Token does not contain subject claim',
      },
      401
    );
  }

  try {
    await resolveAccountDataContextFromHono(c, sub);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'account_data_route_unavailable';
    log.warn('UserInfo account route resolution failed', { error: code });
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    if (code === 'account_data_route_not_found') {
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json(
        { error: 'invalid_token', error_description: 'The access token is invalid' },
        401
      );
    }
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'User data is unavailable' },
      503
    );
  }

  // A withdrawal of the consent the token was granted under ends it here too, as it does at the
  // token endpoint and introspection: the token's generation must still be the current one.
  const consentGrant = accessTokenConsentGrant(tokenClaims);
  if (consentGrant.clientId) {
    let withdrawn: boolean;
    try {
      withdrawn = isAccessTokenConsentWithdrawn(
        await findOAuthClientConsentRevocation(
          createAccountAuthContextFromHono(c, tenantId).coreAdapter,
          { tenantId, userId: sub, clientId: consentGrant.clientId }
        ),
        tokenClaims
      );
    } catch (error) {
      log.error('Failed to read the consent withdrawal for UserInfo', {}, error as Error);
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json(
        { error: 'temporarily_unavailable', error_description: 'Consent state is unavailable' },
        503
      );
    }
    if (withdrawn) {
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json(
        { error: 'invalid_token', error_description: 'The access token is invalid' },
        401
      );
    }
  }

  const parsedClaims = parseClaimsRequest(claimsParam);
  const claimsRequest = parsedClaims.ok ? parsedClaims.request : undefined;

  const piiCtx = createPIIContextFromHono(c, tenantId);
  const canonicalProjectionRepository = new CanonicalRuntimeUserProjectionRepository(
    piiCtx.coreAdapter,
    tenantId,
    new CanonicalSensitiveValueResolver(piiCtx.defaultPiiAdapter)
  );
  const projection = await canonicalProjectionRepository.findByLegacyUserId(sub);
  const user = projection ? canonicalProjectionToOIDCClaimsUser(projection) : null;

  if (!user) {
    // Security: Generic message to prevent user enumeration
    // The subject from the token was valid but user data is missing
    return c.json(
      {
        error: 'invalid_token',
        error_description: 'The access token is invalid',
      },
      401
    );
  }

  const userData = {
    ...buildStandardUserClaims(user),
    sub,
  };

  // Get client metadata to check claims parameter settings (request-level cached)
  // Extract client_id from token claims
  const client_id = tokenClaims.client_id as string;
  const clientMetadata = client_id ? await getClientCached(c, c.env, client_id) : null;
  // A runtime that mounts less than everything (it declares a protocol surface) cannot answer an
  // app registered for what it does not mount: a pairwise sub or an encrypted response. No claim
  // is released for it. Without a declared surface (Cloudflare) nothing is refused here.
  const surfaceRefusal = clientMetadata ? clientSurfaceRefusal(c.env, clientMetadata) : null;
  if (surfaceRefusal) {
    log.warn('UserInfo client is registered beyond the mounted protocol surface', {
      client_id,
      refusal: surfaceRefusal,
    });
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({ error: 'invalid_client_metadata', error_description: surfaceRefusal }, 400);
  }

  if (pairwiseTokenLacksReference(tokenClaims, clientMetadata)) {
    // A pairwise app's token issued before its tokens carried the account reference.
    return c.json(
      { error: 'invalid_token', error_description: 'The access token is invalid' },
      401
    );
  }

  // The app's identity mapping decides the sub (a pairwise app's included) and what is released:
  // a token with no client, or one whose client is gone, is never answered with unmapped claims.
  if (!client_id || !clientMetadata) {
    return c.json(
      {
        error: 'invalid_token',
        error_description: 'The access token is invalid',
      },
      401
    );
  }

  // eduperson_assurance comes from the person's evidence, read now and only when the request asks
  // for it and the tenant has values to release. A failed read releases nothing (and is logged).
  // A token whose client is unknown never gets here (it is refused above): the client's claims
  // policy, identity mapping, Destination Profile and attribute release consent decide who may be
  // told a person's assurance, and they cannot be applied without the client's metadata.
  const assuranceClaims = await resolveAssuranceClaims({
    target: 'userinfo' as const,
    scopes,
    claimsRequest,
    includeScopeClaims: true,
    tenantId,
    userId: sub,
    clientPolicy: clientMetadata,
    requestScope: c,
    loadSettings: () => resolveEffectiveSettings(c.env, 'assurance', { tenantId }),
    getAdapter: () => piiCtx.coreAdapter,
    onError: (message, error) => log.error(message, { client_id }, error as Error),
  });

  // A `sub` value the claims request names is the sub the app was given, as recorded in the token
  // (never derived again: the app's configuration may have changed since), never the account's id.
  const subjectValue = claimsRequestRestrictsSub(claimsRequest, 'userinfo')
    ? recordedSub
    : undefined;
  // Authorization claims computed from the subject's effective roles and groups, under the tenant's
  // ID token claim settings. They go through the Destination Profile like the other claims (a
  // profile that hides them hides them; one that requires them gets them), as server-computed
  // values: no claims parameter or mapping can supply or replace them (see below). Computed before
  // the claims are evaluated, so an SAO omit or abort rule on them sees the real value.
  // Only the claims the app's Destination Profile lists for UserInfo are handed to the evaluator,
  // as a deep copy (the evaluator edits values in place, and the cache holds the originals): an
  // SAO rule outcome then cannot tell the app what its profile does not release.
  let serverClaims: Record<string, unknown> = {};
  try {
    serverClaims = await resolveDisclosedServerClaims({
      env: c.env,
      tenantId,
      clientId: client_id,
      selector: clientMetadata.identity_mapping,
      surface: 'userinfo',
      grantedScopes: scopes,
      claims: await loadSubjectServerClaims(
        c.env,
        {
          metadata: createAuthContextFromHono(c, tenantId).coreAdapter,
          account: createAccountAuthContextFromHono(c, tenantId).coreAdapter,
        },
        tenantId,
        sub
      ),
    });
  } catch (error) {
    if (error instanceof DisclosedServerClaimsUnavailableError) {
      // The identity mapping could not be read: retryable, and no claim is guessed.
      log.error('Identity mapping unavailable for UserInfo claims', { code: error.code });
      return unavailable(c, 'Identity mapping is temporarily unavailable');
    }
    // The same as at the token endpoint: the response goes on without claims it cannot compute.
    log.error('Failed to read RBAC claims for UserInfo', { client_id }, error as Error);
  }

  const claimEvaluation = evaluateClaimsForTarget({
    target: 'userinfo',
    ...(subjectValue !== undefined ? { subjectValue } : {}),
    claimsRequest,
    initialClaims: { sub, ...serverClaims },
    availableClaims: {
      ...userData,
      ...(assuranceClaims.eduperson_assurance
        ? { eduperson_assurance: assuranceClaims.eduperson_assurance }
        : {}),
    },
    grantedScopes: scopes,
    clientPolicy: clientMetadata,
    includeScopeClaims: true,
    requestIntegrityProtected: tokenClaims.claims_request_protected === true,
  });
  if (!claimEvaluation.ok) {
    return c.json(
      {
        error: claimEvaluation.error,
        error_description: claimEvaluation.error_description,
      },
      400
    );
  }

  // Released with the other claims, so the app's identity mapping, Destination Profile and
  // attribute release consent hold it to the same rules.
  const userClaims: Record<string, unknown> = claimEvaluation.claims;
  // A computed claim an SAO rule omitted stays omitted.
  for (const name of Object.keys(serverClaims)) {
    if (!(name in userClaims)) delete serverClaims[name];
  }

  // The optional fields of the app's Destination Profile among the claims (see below).
  const releaseOptional = new Set<string>();
  if (client_id && clientMetadata) {
    const failureContext: IdentityMappingFailureContext = {};
    try {
      const authCtx = createAuthContextFromHono(c, tenantId);
      const mapped = await applyOIDCIdentityMapping({
        adapter: authCtx.coreAdapter,
        env: c.env,
        tenantId,
        clientId: client_id,
        failureContext,
        subjectType: clientMetadata.subject_type ?? 'public',
        // The sub recorded in the token is not derived again (a failed salt or sector read must not
        // fail a valid token's UserInfo); the claims name the account for every lookup.
        fixedSubject: recordedSub,
        sectorIdentifier: clientMetadata.sector_identifier_uri,
        redirectUris: clientMetadata.redirect_uris,
        selector: clientMetadata.identity_mapping,
        destinationSurface: 'userinfo',
        grantedScopes: scopes,
        claims: userClaims,
        // The request (its scope, or a claims parameter the client's policy lets through) allowed
        // eduperson_assurance already, as authorize judges it for an ID token: a Destination
        // Profile field that names no scope does not ask for it again.
        authorizedClaimNames: [
          ...(assuranceClaims.eduperson_assurance ? ['eduperson_assurance'] : []),
          ...Object.keys(serverClaims),
        ],
        // The mapping reads the user's attributes, not only what these scopes release, so it
        // derives the same sub as the ID token does.
        sourceAttributes: userData,
        releaseOptionalOut: releaseOptional,
      });
      if (mapped.claims !== userClaims) {
        Object.keys(userClaims).forEach((key) => {
          delete userClaims[key];
        });
        Object.assign(userClaims, mapped.claims);
      }
      // The response names the user as the token does: the mapping, given the account, derives
      // today's sub, which a later change of the app's configuration may have moved.
      if ('sub' in userClaims) userClaims.sub = recordedSub;
      // The server-computed values stand: what the profile let through is the computed value, and
      // nothing the mapping wrote under these names is released.
      for (const name of ['authrim_roles', 'authrim_groups']) {
        if (name in serverClaims && name in userClaims) userClaims[name] = serverClaims[name];
        else delete userClaims[name];
      }
    } catch (mappingError) {
      failureContext.code ??=
        mappingError instanceof OIDCIdentityMappingRuntimeError
          ? mappingError.details.code
          : 'mapping_failed';
      try {
        scheduleIdentityMappingFailure({
          env: c.env,
          tenantId,
          clientId: client_id,
          failure: failureContext,
          waitUntil: getWaitUntilFromContext(c),
        });
      } catch {
        // Failure accounting is optional and cannot replace the protocol response.
      }
      log.error(
        'Failed to apply OIDC identity mapping for userinfo',
        { client_id },
        mappingError as Error
      );
      if (readsMappingThroughPorts(c.env) && isMappingReadUnavailable(mappingError)) {
        return unavailable(c, 'Identity mapping is temporarily unavailable');
      }
      if (mappingError instanceof OIDCIdentityMappingRuntimeError) {
        return c.json(
          {
            error: 'invalid_client_metadata',
            error_description: 'Client identity mapping configuration is invalid',
          },
          400
        );
      }
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to apply identity mapping',
        },
        500
      );
    }
  }

  // Reserved runtime claim: neither a claims parameter nor mapping can bypass its scope.
  delete userClaims[ACCOUNT_LIFECYCLE_CLAIM];
  try {
    const lifecycle = await readAccountLifecycleClaim({
      c,
      adapter: piiCtx.coreAdapter,
      tenantId,
      clientId: client_id,
      user: projection!,
      scopes,
    });
    if (lifecycle) userClaims[ACCOUNT_LIFECYCLE_CLAIM] = lifecycle;
  } catch (error) {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    if (error instanceof Error && error.message === 'account_lifecycle_deleted') {
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json(
        { error: 'invalid_token', error_description: 'The access token is invalid' },
        401
      );
    }
    log.error('Failed to read account lifecycle', {}, error as Error);
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'User data is unavailable' },
      503
    );
  }

  // The information release the token's authorization was approved for: claims about the person
  // it does not approve are left out, and a required one it does not approve refuses the answer
  // (the app asks for authorization again, where the person is asked).
  const held = applyReleaseApproval(
    userClaims,
    releaseOptional,
    readReleaseApproval(tokenClaims[RELEASE_APPROVAL_CLAIM])
  );
  if (!held.ok) {
    log.warn('OIDC UserInfo claim release is not approved', {
      client_id,
      missing: held.missing.length,
    });
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(
      {
        error: 'consent_required',
        error_description: 'User consent is required before releasing UserInfo claims',
      },
      403
    );
  }
  Object.keys(userClaims).forEach((key) => {
    delete userClaims[key];
  });
  Object.assign(userClaims, held.claims);

  // JWE: Check if client requires UserInfo encryption (RFC 7516)
  if (isUserInfoEncryptionRequired(clientMetadata)) {
    const alg = clientMetadata.userinfo_encrypted_response_alg as string;
    const enc = clientMetadata.userinfo_encrypted_response_enc as string;

    // Validate encryption algorithms
    try {
      validateJWEOptions(alg, enc);
    } catch (validationError) {
      // Log full error details for debugging but don't expose to client
      log.error(
        'Invalid JWE options for UserInfo',
        { alg, enc, client_id },
        validationError as Error
      );
      // SECURITY: Do not expose validation error details in response
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description: 'Client encryption configuration is invalid',
        },
        400
      );
    }

    // Get client's public key for encryption
    const publicKey = await getClientPublicKey(clientMetadata, undefined, alg as JWEAlgorithm);
    if (!publicKey) {
      log.error('Client requires UserInfo encryption but no public key available', { client_id });
      return c.json(
        {
          error: 'invalid_client_metadata',
          error_description:
            'Client requires UserInfo encryption but no public key (jwks or jwks_uri) is configured',
        },
        400
      );
    }

    // For UserInfo encryption, we need to sign the claims first (JWT), then encrypt (JWE)
    // This creates a nested JWT: JWS inside JWE
    try {
      // Unless the app names a UserInfo algorithm, signed as its ID tokens are.
      const signingAlgorithm = resolveUserInfoSigningAlgorithm(
        clientMetadata,
        true,
        resolveIDTokenSigningAlgorithm(
          clientMetadata,
          await resolveIDTokenSigningPolicy(c.env, getTenantIdFromContext(c))
        )
      );
      if (signingAlgorithm === 'none') {
        throw new Error('Encrypted UserInfo requires a signing algorithm');
      }
      // Get signing key from KeyManager (with caching)
      const { privateKey, kid } = await getSigningKeyFromKeyManager(
        c.env,
        getTenantIdFromContext(c),
        signingAlgorithm
      );

      // Sign UserInfo claims as JWT
      const signedUserInfo = await new SignJWT(userClaims)
        .setProtectedHeader({ alg: signingAlgorithm, typ: 'JWT', kid })
        .setIssuedAt()
        .setIssuer(requestIssuer)
        .setAudience(client_id)
        .sign(privateKey);

      // Encrypt the signed JWT
      const encryptedUserInfo = await encryptJWT(signedUserInfo, publicKey, {
        alg: alg as JWEAlgorithm,
        enc: enc as JWEEncryption,
        cty: 'JWT', // Content type is JWT
        kid: publicKey.kid,
      });

      // Return encrypted UserInfo as JWT (not JSON)
      // OIDC Core 5.3.4: The response MUST be a JWT
      c.header('Content-Type', 'application/jwt');
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.body(encryptedUserInfo);
    } catch (encryptError) {
      log.error('Failed to encrypt UserInfo response', { client_id }, encryptError as Error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to encrypt UserInfo response',
        },
        500
      );
    }
  }

  // OIDC Core 5.3.3: Check if UserInfo signing is required (signed but not encrypted)
  let userinfoSignedResponseAlg: ReturnType<typeof resolveUserInfoSigningAlgorithm>;
  try {
    userinfoSignedResponseAlg = resolveUserInfoSigningAlgorithm(clientMetadata, false);
  } catch (error) {
    log.error('Unsupported UserInfo signing algorithm', { client_id }, error as Error);
    return c.json(
      {
        error: 'invalid_client_metadata',
        error_description: 'Client UserInfo signing configuration is invalid',
      },
      400
    );
  }

  if (userinfoSignedResponseAlg !== 'none') {
    try {
      // Get signing key from KeyManager (with caching)
      const { privateKey, kid } = await getSigningKeyFromKeyManager(
        c.env,
        getTenantIdFromContext(c),
        userinfoSignedResponseAlg
      );

      // Sign UserInfo claims as JWT
      const signedUserInfo = await new SignJWT(userClaims)
        .setProtectedHeader({ alg: userinfoSignedResponseAlg, typ: 'JWT', kid })
        .setIssuedAt()
        .setIssuer(requestIssuer)
        .setAudience(client_id)
        .sign(privateKey);

      // Return signed UserInfo as JWT
      c.header('Content-Type', 'application/jwt');
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.body(signedUserInfo);
    } catch (signError) {
      log.error('Failed to sign UserInfo response', { client_id }, signError as Error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to sign UserInfo response',
        },
        500
      );
    }
  }

  // No signing or encryption required, return JSON response
  // OIDC Security: Set cache control headers to prevent caching of user data
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(userClaims);
}
