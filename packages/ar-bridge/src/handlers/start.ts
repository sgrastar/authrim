import { generateAuthCode } from '../utils/direct-auth-code';
import {
  MAX_AUTH_STATE_LENGTH,
  validRequestScope,
  withClientState,
  withStartOrigin,
} from '../utils/state';
/**
 * External IdP Start Handler
 * GET /auth/external/:provider/start - Initiate external IdP login
 *
 * Security Features:
 * - Rate limiting per IP to prevent auth flooding
 * - Open redirect prevention
 * - Linking from the account page (a one-use link intent)
 */

import {
  reserveExternalSignupInvitation,
  type ExternalSignupInvitation,
} from '../services/signup-invitation';
import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AccountSession, Env, Session } from '@authrim/ar-lib-core';
import {
  getSessionStoreBySessionId,
  isShardedSessionId,
  isAccountReauthFresh,
  readAccountSession,
  resolveAccountReauthTtlSeconds,
  getUIConfig,
  buildIssuerUrl,
  getTenantIdFromContext,
  getLogger,
  createLogger,
  createDiagnosticLoggerFromContext,
  getDiagnosticSessionId,
  createAuthContextFromHono,
  getChallengeStoreByChallengeId,
  DIAGNOSTIC_FLOW_ID_HEADER,
  readAuthorizationChallengeKind,
  readExternalProviderReauthPolicy,
  verifyHumanVerificationWithRunner,
  resolveSignInAttemptInteraction,
  assertInteractionAnswersChallenge,
  isInteractionChallengeMismatchError,
} from '@authrim/ar-lib-core';
import { providerHttp } from '../services/provider-http';
import { getProviderByIdOrSlug } from '../services/provider-store';
import { clientSsoOverride, signInFlowProfileSso } from '../services/silent-sso';
import {
  consumeLiteExternalStart,
  liteExternalCallbackUrl,
  liteExternalFlowId,
} from '../services/lite-start';
import {
  assertExternalProviderUsageAllowed,
  externalStartPurpose,
  type ExternalProviderUsage,
} from '../services/external-usage-gate';
import { ExternalIdPError, ExternalIdPErrorCode } from '../types';
import { accountPageLinkResultUrl, consumeLinkIntent } from '../services/link-intent';
import {
  ensureDynamicClientRegistration,
  getDynamicClientRegistrationConfig,
} from '../services/dynamic-registration';
import { OIDCRPClient } from '../clients/oidc-client';
import { Fapi2Client } from '../clients/fapi2-client';
import { generatePKCE, generateState, generateNonce } from '../utils/pkce';
import {
  storeAuthState,
  getStateExpiresAt,
  consumeAuthState,
  getAuthStateCookieName,
} from '../utils/state';
import { decrypt, getEncryptionKeyOrUndefined } from '../utils/crypto';
import { separateLoginOrigin } from '../utils/browser-origin';
import { isAppleProvider, type AppleProviderQuirks } from '../providers/apple';
import { publishRequestObject } from './request-object';
import {
  isFapi2Provider,
  loadFapi2ProviderConfig,
  validateFapi2ProviderMetadata,
} from '../services/fapi2-provider';

/**
 * Rate limit configuration
 * Configurable via KV: external_idp_rate_limit
 */
interface RateLimitConfig {
  /** Maximum requests per window */
  maxRequests: number;
  /** Window duration in seconds */
  windowSeconds: number;
  /** Whether rate limiting is enabled */
  enabled: boolean;
}

const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 10,
  windowSeconds: 60,
  enabled: true,
};

function remoteIp(c: Context<{ Bindings: Env }>): string | undefined {
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    undefined
  );
}

async function verifyExternalStartHumanVerification(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  usage: ExternalProviderUsage
): Promise<Response | null> {
  try {
    const result = await verifyHumanVerificationWithRunner(c.env, {
      tenantId,
      // The screen the start was asked from: its token was made for it. A sign-up that finds the
      // account signs in to it, so the sign-in's requirement holds for it too.
      action: usage,
      ...(usage === 'signup' ? { alsoRequiredFor: ['login'] as const } : {}),
      responseToken:
        c.req.query('human_verification_response') ?? c.req.query('cf_turnstile_response'),
      remoteIp: remoteIp(c),
    });
    if (result.verified) return null;
  } catch {
    // Provider, configuration, and Runner failures share the same public denial.
  }

  return c.json(
    {
      error: 'invalid_request',
      error_description: 'Human verification failed',
    },
    400
  );
}

/**
 * Start external IdP login flow
 *
 * Query Parameters:
 * - redirect_uri: Where to redirect after successful login (default: UI base URL)
 * - link: "true" if linking to existing account (requires session)
 * - prompt: Optional OIDC prompt parameter
 * - login_hint: Optional email hint for provider
 * - max_age: Optional maximum authentication age in seconds (OIDC)
 * - acr_values: Optional authentication context class reference values (OIDC)
 * - handoff: "true" to enable Session Token Handoff SSO (page-level navigation)
 * - purpose: "signup" when started from the sign-up screen (anything else is a sign-in)
 */
export async function handleExternalStart(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('START');
  let diagnosticLogger: Awaited<ReturnType<typeof createDiagnosticLoggerFromContext>> = null;
  let diagnosticFlowId: string | undefined;
  // Once a link intent is consumed, every outcome returns to the account page (tenant id).
  let linkTenantId: string | null = null;
  try {
    // Rate limiting check
    const rateLimitResult = await checkRateLimit(c);
    if (!rateLimitResult.allowed) {
      return c.json(
        {
          error: 'rate_limit_exceeded',
          error_description: 'Too many authentication requests. Please try again later.',
          retry_after: rateLimitResult.retryAfter,
        },
        429,
        {
          'Retry-After': String(rateLimitResult.retryAfter),
        }
      );
    }

    const providerIdOrName = c.req.param('provider');
    if (!providerIdOrName) {
      return c.json({ error: 'invalid_request', error_description: 'Missing provider' }, 400);
    }
    const tenantId = getTenantIdFromContext(c);
    // A tenant in lite mode starts external sign-in only from the lite Login UI: by the one-time
    // start grant ar-auth made for this browser's transaction after the page's proof of work. It
    // is consumed before anything else is done; the start then takes everything from the
    // transaction and the grant, nothing from its query (no link, invitation, prompt or hint).
    //
    // A link from the account page (the SPA's or the lite one's) is no sign-in: it is started by
    // its one-use intent alone, whatever the tenant's mode, and reads nothing else from its query.
    // The intent was made by the links API for the session the browser's own cookie names, and is
    // checked against that cookie again below; it signs no one in and creates no account.
    const linkStart =
      c.req.query('link_intent') !== undefined &&
      c.req.query('lite_txn') === undefined &&
      c.req.query('lite_grant') === undefined;
    const lite = linkStart ? null : await consumeLiteExternalStart(c, tenantId, providerIdOrName);
    if (lite && !lite.ok) return lite.response;
    if (linkStart) c.header('Cache-Control', 'no-store');
    const query = (name: string): string | undefined =>
      lite || linkStart ? undefined : c.req.query(name);
    const requestedRedirectUri = query('redirect_uri');
    const linkIntentToken = linkStart ? c.req.query('link_intent') : undefined;
    let loginHint = query('login_hint');
    const maxAgeParam = query('max_age');
    let acrValues = query('acr_values');
    // A lite start's PKCE pair is the Bridge's own: its handoff is finalized without a verifier,
    // and the authorization code path (a provider without SSO) is not taken by the lite UI.
    const clientId = lite ? lite.start.clientId : query('client_id');
    const codeChallenge = lite ? (await generatePKCE()).codeChallenge : query('code_challenge');
    const codeChallengeMethod = lite ? 'S256' : query('code_challenge_method');
    const stateParam = query('state');
    const rpScope = lite || linkStart ? undefined : query('scope');
    if (rpScope !== undefined && !validRequestScope(rpScope))
      return c.json({ error: 'invalid_scope', error_description: 'Invalid Authrim scope' }, 400);

    // Linking from the account page: only a one-use intent, issued to this browser's own
    // re-authenticated session, starts it. It replaces the sign-in checks (human verification,
    // the client's PKCE) because nobody signs in.
    let link: { userId: string; sessionId: string; providerId: string } | null = null;
    if (linkIntentToken !== undefined) {
      const intent = await consumeLinkIntent(c.env, tenantId, linkIntentToken);
      const session = intent ? await readStartSession(c, tenantId) : null;
      if (
        !intent ||
        !session ||
        session.sessionId !== intent.sessionId ||
        session.userId !== intent.userId ||
        session.isGuestSession ||
        !isAccountReauthFresh(
          session.authTime,
          undefined,
          await resolveAccountReauthTtlSeconds(c.env, tenantId)
        )
      ) {
        return c.redirect(
          await accountPageLinkResultUrl(c.env, tenantId, {
            linked: false,
            reason: 'session_expired',
          })
        );
      }
      link = intent;
      linkTenantId = tenantId;
      loginHint = undefined;
      acrValues = undefined;
    }
    // A sign-in that answers an Authrim re-authentication must be a new login at the provider.
    const authorizationChallengeId = link
      ? undefined
      : lite
        ? (lite.txn.bound.challengeId ?? undefined)
        : query('authorization_challenge_id');
    let reauth: { challengeId: string; requestedAt: number } | null = null;
    if (authorizationChallengeId) {
      const challengeType = await readAuthorizationChallengeKind(
        c.env,
        tenantId,
        authorizationChallengeId
      );
      if (!challengeType) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Authorization challenge is invalid or expired',
          },
          400
        );
      }
      if (challengeType === 'reauth') {
        // A lite grant is made only for a sign-in challenge (re-authentication transactions are
        // not lite yet): its proof was not made for the re-authentication requirement.
        if (lite) {
          return c.json(
            {
              error: 'lite_mode_endpoint_unavailable',
              error_description: 'This tenant starts external sign-in from the lite Login UI',
            },
            403
          );
        }
        reauth = { challengeId: authorizationChallengeId, requestedAt: Date.now() };
      }
    }
    // Linking never answers silently or for a client; a re-authentication always asks again.
    const prompt = link ? undefined : reauth ? 'login' : query('prompt');
    // What the sign-in is for: a lite start's is its transaction's (server-bound), any other's
    // the one its screen asked for. A link, a re-authentication and a silent sign-in create no
    // account. It selects only the switch checked here: the callback checks what the sign-in
    // turns out to do (sign in to an existing account, create one) against that use's own switch.
    const requestedPurpose = lite
      ? externalStartPurpose(lite.txn.bound.purpose)
      : externalStartPurpose(query('purpose'));
    const usage: ExternalProviderUsage =
      requestedPurpose === 'signup' &&
      !link &&
      !reauth &&
      !(prompt ?? '').split(' ').includes('none')
        ? 'signup'
        : 'login';

    // A lite start's proof of work was verified (and spent) when its grant was made.
    if (!link && !lite) {
      const turnstileError = await verifyExternalStartHumanVerification(c, tenantId, usage);
      if (turnstileError) return turnstileError;
    }

    // Parse max_age parameter (OIDC Core)
    // A link asks the provider for nothing but the account (no max_age either). A
    // re-authentication asks for a login made now (max_age=0), which also makes auth_time required.
    const maxAge = reauth ? 0 : !link && maxAgeParam ? parseInt(maxAgeParam, 10) : undefined;
    if (!reauth && !link && maxAgeParam && (isNaN(maxAge!) || maxAge! < 0)) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'max_age must be a non-negative integer',
        },
        400
      );
    }

    // 1. Get client configuration (to validate redirect_uri)
    const tenantIdResolved = getTenantIdFromContext(c);
    let clientRedirectUris: string[] | undefined;

    if (clientId) {
      try {
        const authCtx = createAuthContextFromHono(c, tenantIdResolved);
        const client = await authCtx.repositories.client.findByClientId(clientId);

        if (client?.enabled === false) return c.json({ error: 'invalid_client' }, 400);
        if (client && client.redirect_uris) {
          // Parse redirect_uris (handle both JSON array and single string)
          if (typeof client.redirect_uris === 'string') {
            if (client.redirect_uris.trim().startsWith('[')) {
              clientRedirectUris = JSON.parse(client.redirect_uris);
            } else {
              clientRedirectUris = [client.redirect_uris];
            }
          } else if (Array.isArray(client.redirect_uris)) {
            clientRedirectUris = client.redirect_uris;
          }
        }
      } catch {
        // Client lookup failed - continue without client redirect_uris
        log.warn('Failed to load client for redirect_uri validation', { clientId });
      }
    }

    // Validate and sanitize redirect_uri to prevent Open Redirect attacks. A link always returns
    // to the account page.
    const redirectUri = link
      ? await accountPageLinkResultUrl(c.env, tenantIdResolved, { linked: true })
      : lite
        ? liteExternalCallbackUrl(lite.txn, lite.grantId)
        : await validateRedirectUri(
            requestedRedirectUri,
            c.env,
            tenantIdResolved,
            clientId,
            clientRedirectUris
          );

    // 2. Get provider configuration (by slug or ID)
    let provider = await getProviderByIdOrSlug(c.env, providerIdOrName, tenantIdResolved);

    // A lite sign-in returns by a handoff (the lite UI finalizes it). A provider without SSO
    // answers with an authorization code instead, for a PKCE verifier no one holds here.
    if (lite && provider && provider.enabled && provider.enableSso === false) {
      return c.json(
        {
          error: 'access_denied',
          error_description: 'This provider cannot be used to sign in here',
        },
        403
      );
    }
    if (!provider || !provider.enabled) {
      if (link) {
        return c.redirect(
          await accountPageLinkResultUrl(c.env, tenantIdResolved, {
            linked: false,
            reason: 'failed',
          })
        );
      }
      return c.json(
        {
          error: 'unknown_provider',
          error_description: `Provider "${providerIdOrName}" not found or disabled`,
        },
        404
      );
    }

    // 2. Only a provider that can date a new login (an OIDC ID token's auth_time), and that the
    // tenant lets re-authenticate, answers a re-authentication.
    if (reauth) {
      let reauthEnabled = false;
      try {
        reauthEnabled =
          provider.providerType === 'oidc' &&
          (
            await readExternalProviderReauthPolicy(c.env, tenantIdResolved, {
              providerId: provider.id,
              ids: [provider.id, provider.slug ?? ''].filter(Boolean),
            })
          ).reauthEnabled;
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Re-authentication settings are unavailable',
          },
          503,
          { 'Retry-After': '1' }
        );
      }
      if (!reauthEnabled) {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'This provider cannot be used to re-authenticate',
          },
          403
        );
      }
    }

    // 2. A sign-in (including a silent one) uses only a provider the tenant lets sign people in,
    // a sign-up only one it lets sign people up; the screens merely hide the others. A link and a
    // re-authentication have their own switches.
    if (!link && !reauth) {
      try {
        await assertExternalProviderUsageAllowed(c.env, tenantIdResolved, provider, usage);
      } catch (error) {
        if (!(error instanceof ExternalIdPError)) throw error;
        if (error.code === ExternalIdPErrorCode.SETTINGS_UNAVAILABLE) {
          log.warn('External provider usage settings are unavailable', {
            providerId: provider.id,
          });
          return c.json(
            {
              error: 'temporarily_unavailable',
              error_description: 'Provider settings are unavailable',
            },
            503,
            { 'Retry-After': '1' }
          );
        }
        return c.json(
          {
            error: 'access_denied',
            error_description:
              usage === 'signup'
                ? 'This provider cannot be used to sign up'
                : 'This provider cannot be used to sign in',
          },
          403
        );
      }
    }

    // 2. A link is for the provider it was asked for.
    if (link && link.providerId !== provider.id) {
      return c.redirect(
        await accountPageLinkResultUrl(c.env, tenantIdResolved, { linked: false, reason: 'failed' })
      );
    }
    const userId = link?.userId;
    const linkSessionId = link?.sessionId;

    // 3. Validate PKCE parameters from client (sign-in only)
    if (!link && !clientId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'client_id is required',
        },
        400
      );
    }

    if (!link && (!codeChallenge || codeChallengeMethod !== 'S256')) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'code_challenge and code_challenge_method=S256 are required',
        },
        400
      );
    }

    // 4. Generate state, nonce, and flowId
    if (stateParam && stateParam.length > 512)
      return c.json({ error: 'invalid_request', error_description: 'State is too long' }, 400);
    // The provider answers to the issuer's callback. For a browser on the login UI's own host, where
    // its state cookie and session are, the state says where that callback passes it on to.
    const state = withStartOrigin(
      withClientState(generateState(), stateParam, rpScope),
      await separateLoginOrigin(
        c,
        tenantIdResolved,
        () => createAuthContextFromHono(c, tenantIdResolved).coreAdapter
      )
    );
    if (state.length > MAX_AUTH_STATE_LENGTH)
      return c.json({ error: 'invalid_request', error_description: 'State is too long' }, 400);
    const nonce = generateNonce();
    const flowId = lite ? liteExternalFlowId() : crypto.randomUUID();
    diagnosticFlowId = flowId;
    c.header(DIAGNOSTIC_FLOW_ID_HEADER, flowId);
    c.header('Cache-Control', 'no-store');

    // 4b. A sign-in started from an invitation reserves one use of it now, so the use is there
    // when the callback creates the account. A link, a re-authentication or a silent sign-in
    // creates no account, so it carries no invitation.
    // A lite start's invitation is the one its sign-up's transaction keeps (its grant carries it).
    const inviteToken = lite ? (lite.start.inviteToken ?? undefined) : query('invite_token');
    const silent = (prompt ?? '').split(' ').includes('none');
    let signupInvitation: ExternalSignupInvitation | null = null;
    if (inviteToken !== undefined && !link && !reauth && !silent) {
      if (!inviteToken || inviteToken.length > 512) {
        return c.json(
          { error: 'invalid_request', error_description: 'invite_token is invalid' },
          400
        );
      }
      signupInvitation = await reserveExternalSignupInvitation(c.env, {
        token: inviteToken,
        tenantId: tenantIdResolved,
        flowId,
      });
      if (!signupInvitation) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'The invitation is invalid, expired, or has no use left',
          },
          404
        );
      }
    }

    // 5. Decrypt client secret
    let clientSecret = await decryptClientSecret(c.env, provider.clientSecretEncrypted);

    // 5b. Decrypt private key for request object signing (if configured)
    let privateKeyJwk: Record<string, unknown> | undefined;
    if (provider.useRequestObject && provider.privateKeyJwkEncrypted) {
      const decryptedPrivateKey = await decryptClientSecret(c.env, provider.privateKeyJwkEncrypted);
      privateKeyJwk = JSON.parse(decryptedPrivateKey);
    }

    // 6. Build callback URL (use slug if available for cleaner URLs)
    const providerIdentifier = provider.slug || provider.id;
    const callbackUri = `${buildIssuerUrl(c.env, tenantIdResolved)}/auth/external/${providerIdentifier}/callback`;

    // Register dynamically when enabled and no registration exists for the
    // current issuer. Changing issuer deliberately invalidates the cached
    // credentials, which is also required by the OIDC Dynamic RP tests.
    const dynamicResult = await ensureDynamicClientRegistration({
      env: c.env,
      tenantId: tenantIdResolved,
      provider,
      callbackUri,
    });
    provider = dynamicResult.provider;
    clientSecret = dynamicResult.clientSecret;

    // 7. Generate PKCE for Authrim ↔ External IdP flow
    // This is separate from the client ↔ Authrim PKCE flow
    const externalIdpPKCE = await generatePKCE();

    // 7b. The Flow interaction this sign-in belongs to, once checked a live interaction of the
    // tenant: the callback records the sign-in's failures with it. A link is not a sign-in.
    const requestedInteractionId = link
      ? undefined
      : lite
        ? (lite.start.interactionId ?? undefined)
        : query('runtime_interaction_id');
    // Its Flow's profiles also hold the sign-in (methods, session): a check that cannot be made
    // refuses the start; one that is not a live interaction of the tenant is left out.
    let attemptInteractionId: string | null = null;
    if (requestedInteractionId) {
      try {
        attemptInteractionId = await resolveSignInAttemptInteraction(
          createAuthContextFromHono(c, tenantIdResolved).coreAdapter,
          { tenantId: tenantIdResolved, interactionId: requestedInteractionId }
        );
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The sign-in flow is unavailable.',
          },
          503
        );
      }
    }
    // A sign-in that answers an authorization request may only name an interaction started for
    // it (another request's Flow would lend it its methods and session).
    if (attemptInteractionId && authorizationChallengeId) {
      try {
        await assertInteractionAnswersChallenge(
          createAuthContextFromHono(c, tenantIdResolved).coreAdapter,
          tenantIdResolved,
          attemptInteractionId,
          authorizationChallengeId
        );
      } catch (error) {
        if (isInteractionChallengeMismatchError(error)) {
          return c.json(
            {
              error: 'authorization_challenge_mismatch',
              error_description: 'The sign-in was not started for this authorization request.',
            },
            403
          );
        }
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The sign-in flow is unavailable.',
          },
          503
        );
      }
    }

    // 8. Store state in D1 (including code_challenge for client-side PKCE)
    await storeAuthState(c.env, {
      tenantId: tenantIdResolved,
      clientId: link ? undefined : clientId,
      providerId: provider.id,
      state,
      nonce,
      codeVerifier: externalIdpPKCE.codeVerifier,
      codeChallenge: link ? undefined : codeChallenge,
      flowId,
      redirectUri,
      userId,
      sessionId: linkSessionId,
      maxAge,
      acrValues,
      prompt,
      enableSso: provider.enableSso !== false,
      ...(reauth
        ? { reauthChallengeId: reauth.challengeId, reauthRequestedAt: reauth.requestedAt }
        : {}),
      ...(signupInvitation ?? {}),
      ...(attemptInteractionId ? { attemptInteractionId } : {}),
      ...(authorizationChallengeId ? { flowChallengeId: authorizationChallengeId } : {}),
      expiresAt: getStateExpiresAt(),
    });

    // 9. Silent Auth handling (prompt=none) + Session Token Handoff SSO (handoff=true)
    // OIDC Core 3.1.2.1: when prompt=none, authenticated users succeed and unauthenticated users return error=login_required
    // ⚠️ Note: prompt can contain multiple values (space-separated), example: "none login"
    // 📝 handoff=true: SDK → direct External IdP Start call (third-party cookie blocking support)
    //    - Check the session via top-level navigation
    //    - Return a handoff token and redirect to the RP callback
    //    - Same logic as the existing prompt=none flow (maintain backward compatibility)
    const promptValues = (prompt ?? '').split(' ').filter(Boolean);
    const isSilentAuth = promptValues.includes('none');

    if (isSilentAuth) {
      // The client's own state is what a silent answer returns, as received (RFC 6749 4.1.2);
      // the state of this Authrim-to-provider request stays internal. A client that sent none
      // is given the internal one, which the handoff exchange asks it to present again.
      const returnedState = stateParam ?? state;
      // OIDC spec: prompt=none cannot be combined with other prompt values
      // example: "none login" conflicts (no user interaction vs forced login)
      if (promptValues.length > 1) {
        log.warn('Silent Auth: prompt=none with other values', { allPrompts: prompt });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'invalid_request');
        errorRedirectUrl.searchParams.set(
          'error_description',
          'prompt=none cannot be combined with other values'
        );
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // The browser's own session (its cookie) is what a silent sign-in asks about. The state
      // keeps no session of its own: only a link names one.
      const sessionId = readStartSessionId(c);
      log.info('Silent Auth: prompt=none detected', { sessionId });

      // Check SSO settings
      // Priority: Client KV > Tenant KV > Client ENV > Tenant ENV > Default (provider.enableSso)
      let ssoEnabled = provider.enableSso !== false; // Default from provider config
      let clientSet = false;
      let profileSet: boolean | null = null;

      try {
        const [settingsManagerModule, clientSettingsModule, oauthSettingsModule] =
          await Promise.all([
            import('@authrim/ar-lib-core/utils/settings-manager'),
            import('@authrim/ar-lib-core/types/settings/client'),
            import('@authrim/ar-lib-core/types/settings/oauth'),
          ]);
        const { createSettingsManager } = settingsManagerModule;
        const { CLIENT_CATEGORY_META } = clientSettingsModule;
        const { OAUTH_CATEGORY_META } = oauthSettingsModule;
        const settingsManager = createSettingsManager({
          env: c.env as unknown as Record<string, string | undefined>,
          kv: c.env.SETTINGS ?? null,
        });

        // Register category metadata
        settingsManager.registerCategory(CLIENT_CATEGORY_META);
        settingsManager.registerCategory(OAUTH_CATEGORY_META);

        // 1. Try client-level setting first (highest priority)
        if (clientId) {
          try {
            // Only a value set for the client counts: its category default is no override (as
            // authorize reads it), so the profile and the tenant are still asked.
            const clientSettings = await settingsManager.getAll('client', {
              type: 'client',
              id: clientId,
              tenantId,
            });
            const clientSsoSetting = clientSsoOverride(clientSettings);
            if (clientSsoSetting !== null) {
              ssoEnabled = clientSsoSetting;
              clientSet = true;
              log.debug('SSO setting from client config', { clientId, ssoEnabled });
            }
          } catch (error) {
            // Client setting not found or error - continue to tenant level
            log.debug('Client SSO setting not found, trying tenant level', {
              clientId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        // 2. Where the client sets nothing, the session profile of the sign-in Flow the client
        // uses (as authorize decides it); one that cannot be read turns single sign-on off.
        if (!clientSet) {
          profileSet = await signInFlowProfileSso(
            c.env,
            createAuthContextFromHono(c, tenantIdResolved).coreAdapter,
            tenantIdResolved,
            clientId
          );
          if (profileSet !== null) ssoEnabled = profileSet;
        }

        // 3. If neither set it, try tenant-level setting
        if (!clientSet && profileSet === null && ssoEnabled === (provider.enableSso !== false)) {
          try {
            // The tenant's Default session rules over the platform's (default-profile-layer.ts).
            const { resolveEffectiveSettings } =
              await import('@authrim/ar-lib-core/services/effective-settings');
            const tenantSsoSetting = (
              await resolveEffectiveSettings(c.env, 'oauth', { tenantId: tenantIdResolved })
            )['oauth.sso_enabled'];
            if (typeof tenantSsoSetting === 'boolean') {
              ssoEnabled = tenantSsoSetting;
              log.debug('SSO setting from tenant config', {
                tenantId: tenantIdResolved,
                ssoEnabled,
              });
            }
          } catch (error) {
            // Settings that cannot be read turn single sign-on off (as authorize does), rather
            // than leaving the provider's default where the platform may have locked it off.
            ssoEnabled = false;
            log.warn('Tenant SSO setting unreadable, single sign-on off', {
              tenantId: tenantIdResolved,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } catch (error) {
        log.warn('Failed to load SSO settings, using provider default', {
          action: 'sso_check_error',
          error: error instanceof Error ? error.message : String(error),
        });
        // Keep provider default
      }

      if (!ssoEnabled) {
        // SSO disabled → login_required
        log.info('Silent Auth: SSO disabled', { clientId, tenantId: tenantIdResolved });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'login_required');
        errorRedirectUrl.searchParams.set('error_description', 'SSO is disabled for this client');
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // Check whether the session exists
      if (!sessionId) {
        // No session → error=login_required
        log.info('Silent Auth: No active session', { clientId });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'login_required');
        errorRedirectUrl.searchParams.set('error_description', 'Authentication required');
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // Check session validity
      const { stub: sessionStore } = getSessionStoreBySessionId(c.env, sessionId, tenantIdResolved);
      const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;

      if (!session) {
        // Invalid session → error=login_required
        log.info('Silent Auth: Session expired or invalid', { sessionId });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'login_required');
        errorRedirectUrl.searchParams.set('error_description', 'Authentication required');
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // Only a full, current session answers silently, and one no older than max_age (OIDC Core
      // 3.1.2.1; as the authorize endpoint decides it): anything else needs the user's attention.
      const nowSeconds = Math.floor(Date.now() / 1000);
      const sessionAuthTime =
        typeof session.data?.authTime === 'number'
          ? session.data.authTime
          : Math.floor(session.createdAt / 1000);
      if (
        session.expiresAt <= Date.now() ||
        session.data?.is_guest_session === true ||
        (maxAge !== undefined && (maxAge === 0 || nowSeconds - sessionAuthTime > maxAge))
      ) {
        log.info('Silent Auth: session not usable for a silent sign-in', { sessionId });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'login_required');
        errorRedirectUrl.searchParams.set('error_description', 'Authentication required');
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // ⚠️ CRITICAL: Consume state (replay attack mitigation)
      // Mark consumed_at even on Silent Auth success to prevent state reuse
      // 📝 Timing: after session validation and before token issuance
      //   - failure paths leave state unconsumed (retryable)
      //   - success paths consume it before issuance (handoff/codeissuance failure is near zero)
      const consumedAuthState = await consumeAuthState(c.env, tenantIdResolved, state);
      if (!consumedAuthState) {
        // State consumption failed (already used, expired, or conflicted)
        // 📝 error=invalid_request: indicates a state issue (vs login_required=not logged in)
        log.info('Silent Auth: State already consumed or expired', { state });
        const errorRedirectUrl = new URL(redirectUri);
        errorRedirectUrl.searchParams.set('error', 'invalid_request');
        errorRedirectUrl.searchParams.set('error_description', 'Authentication request expired');
        if (stateParam) errorRedirectUrl.searchParams.set('state', stateParam);

        return c.newResponse(null, 302, {
          Location: errorRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }

      // Valid session → handoff token or code issuance
      // TypeScript type narrowing: session is guaranteed non-null after the check above
      const validSession: Session = session;
      log.info('Silent Auth: Issuing token', { sessionId, userId: validSession.userId });

      // Issue a handoff token only when SSO is enabled (issue a code when enableSso=false)
      const enableSso = provider.enableSso !== false;

      if (enableSso) {
        // handoff tokengenerate (reuse the callback.ts pattern)
        const handoffToken = crypto.randomUUID();
        const handoffStore = await getChallengeStoreByChallengeId(
          c.env,
          handoffToken,
          getTenantIdFromContext(c)
        );

        await handoffStore.storeChallengeRpc({
          id: `handoff:${handoffToken}`,
          tenantId: getTenantIdFromContext(c),
          type: 'handoff',
          userId: validSession.userId,
          challenge: sessionId,
          ttl: 30, // 30 seconds
          metadata: {
            client_id: clientId,
            state: returnedState,
            aud: 'handoff',
            ...(rpScope !== undefined ? { scope: rpScope } : {}),
            provider_id: provider.id,
            provider_slug: provider.slug,
            ...(attemptInteractionId ? { attempt_interaction_id: attemptInteractionId } : {}),
            ...(authorizationChallengeId
              ? { authorization_challenge_id: authorizationChallengeId }
              : {}),
            created_at: Date.now(),
          },
        });

        // Redirect to the RP (with handoff token)
        const successRedirectUrl = new URL(redirectUri);
        successRedirectUrl.searchParams.set('handoff_token', handoffToken);
        successRedirectUrl.searchParams.set('state', returnedState);

        return c.newResponse(null, 302, {
          Location: successRedirectUrl.toString(),
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
      } else {
        // When SSO is disabled: issue an authorization code
        // codeChallenge was checked above and is safe to use
        const authCode = await generateAuthCode(
          c.env,
          tenantId,
          validSession.userId,
          // The sign-in guard above refuses a start without one (a silent start is never a link).
          codeChallenge as string,
          {
            method: 'silent_auth',
            ...(rpScope !== undefined ? { scope: rpScope } : {}),
            provider: provider.id,
            provider_id: provider.id,
            provider_slug: provider.slug ?? provider.id,
            client_id: clientId!,
            is_new_user: false,
            stitched_from_existing: false,
          }
        );

        const successRedirectUrl = new URL(redirectUri);
        successRedirectUrl.searchParams.set('code', authCode);
        successRedirectUrl.searchParams.set('state', returnedState);

        return c.newResponse(null, 302, {
          Location: successRedirectUrl.toString(),
          'Cache-Control': 'no-store',
        });
      }
    }

    // 10. Create OIDC client and generate authorization URL
    const http = providerHttp(c.env, provider);
    const client = OIDCRPClient.fromProvider(
      provider,
      callbackUri,
      clientSecret,
      privateKeyJwk,
      http
    );

    // Initialize before discovery so metadata validation failures are visible
    // in RP certification evidence and operational diagnostics.
    diagnosticLogger = await createDiagnosticLoggerFromContext(c, {
      tenantId,
      clientId: provider.clientId,
    });

    // Apple Sign In requires response_mode=form_post when requesting name or email scope
    let responseMode: string | undefined;
    if (isAppleProvider(provider)) {
      const quirks = provider.providerQuirks as unknown as AppleProviderQuirks | undefined;
      // Use form_post if configured (default: true) or if name/email scope is requested
      const scopes = provider.scopes?.toLowerCase() || '';
      const needsFormPost = scopes.includes('name') || scopes.includes('email');
      if (quirks?.useFormPost !== false && needsFormPost) {
        responseMode = 'form_post';
      }
    }

    const configuredResponseType = provider.providerQuirks?.responseType;
    const responseType = configuredResponseType === 'code id_token' ? 'code id_token' : 'code';

    if (isFapi2Provider(provider)) {
      const encryptionKey = getEncryptionKeyOrUndefined(c.env);
      if (!encryptionKey) throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
      const fapiConfig = await loadFapi2ProviderConfig(provider, encryptionKey);
      const metadata = await client.discover();
      validateFapi2ProviderMetadata(metadata, fapiConfig.profile, fapiConfig);
      const fapiClient = new Fapi2Client({
        issuer: metadata.issuer,
        clientId: provider.clientId,
        redirectUri: callbackUri,
        clientAssertionPrivateJwk: fapiConfig.clientAssertionPrivateJwk,
        dpopPrivateJwk: fapiConfig.dpopPrivateJwk,
        http,
      });
      const authorizationParams = {
        client_id: provider.clientId,
        redirect_uri: callbackUri,
        response_type: 'code',
        scope: provider.scopes,
        state,
        ...(fapiConfig.profile === 'oidc' ? { nonce } : {}),
        code_challenge: externalIdpPKCE.codeChallenge,
        code_challenge_method: 'S256',
        ...(fapiConfig.jarm ? { response_mode: 'jwt' } : {}),
        // A re-authentication asks for a new login here too.
        ...(reauth ? { prompt: 'login' } : {}),
      };
      // max_age is a JSON number inside a request object (RFC 9101), a string in a form.
      const parParameters: Record<string, string> = fapiConfig.requestObjectSigning
        ? {
            request: await fapiClient.createAuthorizationRequestObject({
              ...authorizationParams,
              ...(reauth ? { max_age: 0 } : {}),
            }),
          }
        : { ...authorizationParams, ...(reauth ? { max_age: '0' } : {}) };
      const par = await fapiClient.pushAuthorizationRequest(
        metadata.pushed_authorization_request_endpoint!,
        parParameters
      );
      const authUrl = new URL(metadata.authorization_endpoint);
      authUrl.searchParams.set('client_id', provider.clientId);
      authUrl.searchParams.set('request_uri', par.request_uri);

      if (diagnosticLogger) {
        await diagnosticLogger.logAuthDecision({
          diagnosticSessionId: getDiagnosticSessionId(c),
          decision: 'allow',
          reason: 'fapi2_pushed_authorization_request',
          flow: 'external_idp',
          flowId,
          context: {
            provider: provider.slug ?? provider.id,
            client_id: provider.clientId,
            authrim_client_id: clientId,
            authorization_endpoint: authUrl.origin + authUrl.pathname,
            pushed_authorization_request_endpoint: metadata.pushed_authorization_request_endpoint,
            redirect_uri: callbackUri,
            response_type: 'code',
            scope: provider.scopes,
            state_present: true,
            nonce_present: Boolean(nonce),
            code_challenge_present: true,
            code_challenge_method: 'S256',
          },
        });
        await diagnosticLogger.cleanup();
        diagnosticLogger = null;
      }

      const stateCookieName = await getAuthStateCookieName(state);
      const secureCookie = buildIssuerUrl(c.env, tenantIdResolved).startsWith('https://');
      setCookie(c, stateCookieName, state, {
        path: '/auth/external/',
        httpOnly: true,
        secure: secureCookie,
        sameSite: secureCookie ? 'None' : 'Lax',
        maxAge: 10 * 60,
      });
      return c.redirect(authUrl.toString());
    }

    const authUrl = await client.createAuthorizationUrl({
      state,
      nonce,
      codeVerifier: externalIdpPKCE.codeVerifier, // For Authrim ↔ External IdP PKCE
      prompt,
      loginHint,
      maxAge,
      acrValues,
      responseType,
      responseMode,
      requestUri: (() => {
        const registeredUri = getDynamicClientRegistrationConfig(provider)?.requestUris?.[0];
        if (!registeredUri) return undefined;
        const uri = new URL(registeredUri);
        uri.searchParams.set('id', state);
        return uri.toString();
      })(),
      publishRequestObject: async (requestObject) =>
        publishRequestObject(c.env, tenantIdResolved, provider.id, state, requestObject),
    });

    if (diagnosticLogger) {
      const authUrlParsed = new URL(authUrl);
      await diagnosticLogger.logAuthDecision({
        diagnosticSessionId: getDiagnosticSessionId(c),
        decision: 'allow',
        reason: 'authorization_request',
        flow: 'external_idp',
        flowId,
        context: {
          provider: provider.slug ?? provider.id,
          client_id: provider.clientId,
          authrim_client_id: clientId,
          authorization_endpoint: authUrlParsed.origin + authUrlParsed.pathname,
          redirect_uri: callbackUri,
          response_type: responseType,
          scope: provider.scopes,
          state_present: true,
          nonce_present: Boolean(nonce),
          code_challenge_present: authUrlParsed.searchParams.has('code_challenge'),
          code_challenge_method: authUrlParsed.searchParams.get('code_challenge_method'),
          request_uri_present: authUrlParsed.searchParams.has('request_uri'),
          request_object_by_reference: authUrlParsed.searchParams.has('request_uri'),
          request_object_signing_alg: provider.requestObjectSigningAlg,
          response_mode: responseMode,
          prompt_present: Boolean(prompt),
          login_hint_present: Boolean(loginHint),
          max_age: maxAge,
          acr_values: acrValues,
        },
      });
      await diagnosticLogger.cleanup();
      diagnosticLogger = null;
    }

    // Bind this state to the initiating browser. A per-state cookie supports
    // concurrent login tabs and prevents login-CSRF/session swapping.
    const stateCookieName = await getAuthStateCookieName(state);
    const secureCookie = buildIssuerUrl(c.env, tenantIdResolved).startsWith('https://');
    setCookie(c, stateCookieName, state, {
      path: '/auth/external/',
      httpOnly: true,
      secure: secureCookie,
      sameSite: secureCookie ? 'None' : 'Lax',
      maxAge: 10 * 60,
    });

    // 10. Redirect to provider
    return c.redirect(authUrl);
  } catch (error) {
    const err = error as Error;
    if (diagnosticLogger) {
      try {
        await diagnosticLogger.logAuthDecision({
          diagnosticSessionId: getDiagnosticSessionId(c),
          flowId: diagnosticFlowId,
          decision: 'deny',
          reason: classifyExternalStartDiagnosticFailure(err),
          flow: 'external_idp',
          context: {
            provider: c.req.param('provider'),
            error_name: err.name,
            error_message: err.message,
          },
        });
      } catch (diagnosticError) {
        log.warn('Failed to record external start rejection diagnostic', {
          error:
            diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
        });
      } finally {
        await diagnosticLogger.cleanup().catch(() => undefined);
        diagnosticLogger = null;
      }
    }
    log.error(
      'External start error',
      {
        errorName: err.name,
        errorMessage: err.message,
        errorStack: err.stack,
        provider: c.req.param('provider'),
      },
      err
    );

    if (linkTenantId) {
      try {
        return c.redirect(
          await accountPageLinkResultUrl(c.env, linkTenantId, { linked: false, reason: 'failed' })
        );
      } catch {
        // Fall through to the JSON error.
      }
    }

    // Include error details in development/conformance mode
    const isDev = c.env.ENABLE_CONFORMANCE_MODE === 'true';

    return c.json(
      {
        error: 'server_error',
        error_description: isDev
          ? `Failed to start external login: ${err.message}`
          : 'Failed to start external login',
      },
      500
    );
  }
}

export function classifyExternalStartDiagnosticFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /discovery|issuer|jwks/i.test(message)
    ? 'discovery_validation_failed'
    : 'authorization_request_failed';
}

// =============================================================================
// Rate Limiting
// =============================================================================

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
}

/**
 * Check rate limit for the current request
 * Uses KV for distributed rate limiting
 */
async function checkRateLimit(c: Context<{ Bindings: Env }>): Promise<RateLimitResult> {
  const config = await getRateLimitConfig(c.env);

  if (!config.enabled) {
    return { allowed: true, remaining: config.maxRequests, retryAfter: 0 };
  }

  // Get client IP
  const clientIp = getClientIp(c);
  const tenantId = getTenantIdFromContext(c);
  const key = `tenant:${tenantId}:rate_limit:external_idp:start:${clientIp}`;

  try {
    // A runtime that counts requests atomically in its own store does so here.
    const limiter = c.env.AUTH_RUNTIME_PORTS?.rateLimit;
    if (limiter) {
      const counted = await limiter.check({
        tenantId,
        key,
        windowSeconds: config.windowSeconds,
        maxRequests: config.maxRequests,
      });
      return {
        allowed: counted.allowed,
        remaining: counted.remaining,
        retryAfter: counted.allowed
          ? 0
          : Math.max(1, counted.resetAt - Math.floor(Date.now() / 1000)),
      };
    }

    // Get current count from KV
    const stored = await c.env.SETTINGS?.get(key);
    const current = stored ? JSON.parse(stored) : { count: 0, windowStart: Date.now() };
    const now = Date.now();

    // Check if window has expired
    if (now - current.windowStart > config.windowSeconds * 1000) {
      // Start new window
      current.count = 0;
      current.windowStart = now;
    }

    // Check if limit exceeded
    if (current.count >= config.maxRequests) {
      const windowEnd = current.windowStart + config.windowSeconds * 1000;
      const retryAfter = Math.ceil((windowEnd - now) / 1000);
      return {
        allowed: false,
        remaining: 0,
        retryAfter: Math.max(1, retryAfter),
      };
    }

    // Increment count
    current.count++;
    await c.env.SETTINGS?.put(key, JSON.stringify(current), {
      expirationTtl: config.windowSeconds + 60, // Add buffer for cleanup
    });

    return {
      allowed: true,
      remaining: config.maxRequests - current.count,
      retryAfter: 0,
    };
  } catch {
    // If rate limiting fails, allow the request (fail open)
    const log = getLogger(c).module('START');
    log.warn('Rate limit check failed, allowing request');
    return { allowed: true, remaining: config.maxRequests, retryAfter: 0 };
  }
}

/**
 * Get rate limit configuration from KV or use defaults
 */
async function getRateLimitConfig(env: Env): Promise<RateLimitConfig> {
  try {
    const stored = await env.SETTINGS?.get('external_idp_rate_limit');
    if (stored) {
      return { ...DEFAULT_RATE_LIMIT, ...JSON.parse(stored) };
    }
  } catch {
    // Use defaults if KV fails
  }
  return DEFAULT_RATE_LIMIT;
}

/**
 * Get client IP from request headers
 */
function getClientIp(c: Context<{ Bindings: Env }>): string {
  // Cloudflare provides real client IP in CF-Connecting-IP header
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP') ||
    'unknown'
  );
}

// =============================================================================
// Session Verification
// =============================================================================

/**
 * The browser's account session (cookie only), or null when there is none or it cannot be read.
 */
/** The session id in the browser's `authrim_session` cookie, when it is a sharded session id. */
function readStartSessionId(c: Context<{ Bindings: Env }>): string | undefined {
  const raw = c.req.header('Cookie')?.match(/(?:^|;\s*)authrim_session=([^;]+)/)?.[1];
  if (!raw) return undefined;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  return isShardedSessionId(sessionId) ? sessionId : undefined;
}

async function readStartSession(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<AccountSession | null> {
  const sessionId = c.req.header('Cookie')?.match(/(?:^|;\s*)authrim_session=([^;]+)/)?.[1];
  try {
    return await readAccountSession(
      c.env,
      tenantId,
      sessionId ? decodeURIComponent(sessionId) : null
    );
  } catch {
    return null;
  }
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Decrypt client secret
 * Requires RP_TOKEN_ENCRYPTION_KEY to be configured
 */
async function decryptClientSecret(env: Env, encrypted: string): Promise<string> {
  const encryptionKey = getEncryptionKeyOrUndefined(env);

  if (!encryptionKey) {
    throw new Error('RP_TOKEN_ENCRYPTION_KEY is not configured');
  }

  return decrypt(encrypted, encryptionKey);
}

/**
 * Default allowed redirect paths (when origin matches)
 * These are standard OAuth/OIDC callback and flow endpoints
 */
const DEFAULT_ALLOWED_REDIRECT_PATHS = [
  '/',
  '/callback',
  '/consent',
  '/reauth',
  '/device',
  '/ciba',
];

/**
 * Validate redirect_uri to prevent Open Redirect attacks
 *
 * Uses whitelist-based validation with exact path matching:
 * 1. Origin must match UI URL or Issuer URL
 * 2. Path must be in the allowed list (exact match)
 * 3. OR: redirect_uri must match client's registered redirect_uris
 *
 * Falls back to UI URL if redirect_uri is invalid or not provided
 *
 * SECURITY: This prevents Open Redirect attacks by rejecting arbitrary paths
 * even if they share the same origin (e.g., /malicious-page?redirect=evil.com)
 */
async function validateRedirectUri(
  requestedUri: string | undefined,
  env: Env,
  tenantId: string,
  clientId?: string,
  clientRedirectUris?: string[]
): Promise<string> {
  // Get UI config and build base URL
  const uiConfig = await getUIConfig(env, tenantId);
  const issuerUrl = buildIssuerUrl(env, tenantId);

  // Determine base URL: UI config > issuer URL
  const baseUrl = uiConfig?.baseUrl || issuerUrl;
  const defaultRedirect = `${baseUrl}/`;

  if (!requestedUri) {
    return defaultRedirect;
  }

  const log = createLogger().module('START');

  try {
    // Handle relative paths - convert to absolute and re-validate
    if (requestedUri.startsWith('/')) {
      const absoluteUri = new URL(requestedUri, baseUrl).toString();
      // Recursively validate the absolute URI
      return validateRedirectUri(absoluteUri, env, tenantId, clientId, clientRedirectUris);
    }

    // Parse the requested URI
    const requestedUrl = new URL(requestedUri);
    const baseUrlParsed = new URL(baseUrl);
    const issuerUrlParsed = new URL(issuerUrl);

    // Extract allowed origins from configuration
    const allowedOrigins = new Set([baseUrlParsed.origin, issuerUrlParsed.origin]);

    // Add origins from ALLOWED_ORIGINS environment variable
    if (env.ALLOWED_ORIGINS) {
      const additionalOrigins = env.ALLOWED_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0);
      additionalOrigins.forEach((origin) => {
        try {
          const parsed = new URL(origin);
          allowedOrigins.add(parsed.origin);
        } catch {
          // Ignore invalid origins
        }
      });
    }

    // SECURITY: Check both origin AND path (whitelist-based exact match)
    if (!allowedOrigins.has(requestedUrl.origin)) {
      log.warn('Blocked redirect to unauthorized origin', {
        requestedOrigin: requestedUrl.origin,
        allowedOrigins: Array.from(allowedOrigins),
      });
      return defaultRedirect;
    }

    // Origin is allowed, now check the path
    const requestedPath = requestedUrl.pathname;

    // First, check if redirect_uri matches client's registered redirect_uris
    if (clientRedirectUris && clientRedirectUris.length > 0) {
      // Check if requested URI matches any registered redirect_uri
      // Remove query params and hash for comparison
      const requestedUriBase = requestedUrl.origin + requestedUrl.pathname;
      for (const registeredUri of clientRedirectUris) {
        try {
          const registeredUrl = new URL(registeredUri);
          const registeredUriBase = registeredUrl.origin + registeredUrl.pathname;

          if (requestedUriBase === registeredUriBase) {
            // Match found - allow the redirect_uri
            return requestedUri;
          }
        } catch {
          // Invalid registered URI - skip
        }
      }
    }

    // Fallback: Check against default allowed paths (for same-origin UI)
    const allowedPaths = DEFAULT_ALLOWED_REDIRECT_PATHS;

    if (!allowedPaths.includes(requestedPath)) {
      log.warn('Blocked redirect to unauthorized path', {
        requestedPath,
        requestedOrigin: requestedUrl.origin,
        allowedPaths,
        clientId,
      });
      return defaultRedirect;
    }

    // Both origin and path are allowed - accept the redirect_uri
    // Note: Query parameters are preserved and passed through
    return requestedUri;
  } catch {
    // Invalid URL format - use default
    log.warn('Invalid redirect_uri format', { requestedUri });
    return defaultRedirect;
  }
}

/**
 * Generate authorization code for Direct Auth token exchange
 * TTL: 60 seconds, single-use
 */
