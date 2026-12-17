/**
 * OAuth Consent Screen Handler
 * Handles OAuth2/OIDC consent screen display and approval/denial
 *
 * JSON API used by the Login UI, which renders the consent screen:
 * 1. GET /auth/consent?challenge_id=xxx - Returns consent screen data (JSON, with RBAC data)
 * 2. POST /auth/consent with JSON { challenge_id, approved, ... } - Process consent and
 *    return { redirect_url }
 *
 * Phase 2-B: Consent Screen Enhancement
 * - Acting-as (delegation) support
 */

import { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import type { AuthChallengeStoreRpc } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type {
  ConsentScreenData,
  ConsentClientInfo,
  ConsentScopeInfo,
  ConsentChallengeMetadata,
  ExtendedConsentScreenData,
  ExtendedConsentEventData,
  ConsentScreenItem,
} from '@authrim/ar-lib-core';
import {
  buildAuthorizeContinuationUrl,
  continuationBrowserOrigin,
  CONSENT_CONFIRMATION_COOKIE_NAME,
  createAuthorizationRequestContinuation,
} from './authorization-continuation';
import {
  getConsentRBACData,
  getConsentUserInfo,
  getActingAsUserInfo,
  validateActingAsRelationship,
  parseConsentFeatureFlags,
  invalidateConsentCache,
  getChallengeStoreByChallengeId,
  getSessionStoreBySessionId,
  isShardedSessionId,
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  createPIIContextFromHono,
  getTenantIdFromContext,
  getConsentDefaultExpirationDays,
  getConsentExpirationEnabled,
  getConsentGranularScopes,
  // Event System
  publishEvent,
  CONSENT_EVENTS,
  type ConsentEventData,
  // Consent Versioning
  // Consent Management
  getConsentItemsForScreen,
  checkUserConsentSatisfaction,
  resolveStatementRequirements,
  ssoConsentStatementsForTarget,
  flowConditionAttributeReader,
  StatementConsentAccountReadError,
  type StatementConsentStores,
  processConsentItemDecisions,
  hashIpAddress,
  ConsentIpSaltUnavailableError,
  upsertOAuthClientConsent,
  findOAuthClientConsentRevocation,
  isOAuthClientConsentGenerationChanged,
  parseClaimsRequest,
  // Logger
  getLogger,
  resolveProtocolSettings,
  resolveClientTrustPolicy,
  resolveAccountDataContextFromHono,
  generateSecureRandomString,
  getSessionCookieSameSite,
  resolveWalletClient,
} from '@authrim/ar-lib-core';
import { answerFormPostAsData, formPostAnsweredAsData, redirectWithError } from './authorize';
import { answerInformationRelease, loadInformationReleaseScreen } from './consent-release';
import { isDisclosureUnavailable } from './release-candidates';
import { samlConsentGet, samlConsentPost } from './consent-saml';
import { credentialConsentGet, credentialConsentPost } from './consent-credential';
import { CREDENTIAL_CONSENT_PROTOCOL } from './credential-consent-shared';
import type { FAPI2MessageSigningConfig } from './fapi-message-signing';

// Scope descriptions (human-readable)
const SCOPE_DESCRIPTIONS: Record<string, { title: string; description: string }> = {
  openid: {
    title: 'Identity',
    description: 'Access your basic profile information',
  },
  profile: {
    title: 'Profile',
    description: 'Access your full profile (name, picture, etc.)',
  },
  email: {
    title: 'Email',
    description: 'Access your email address',
  },
  phone: {
    title: 'Phone',
    description: 'Access your phone number',
  },
  address: {
    title: 'Address',
    description: 'Access your physical address',
  },
  offline_access: {
    title: 'Offline Access',
    description: 'Maintain access when you are offline',
  },
  eduperson_assurance: {
    title: 'Identity Assurance',
    description: 'Share the assurance level of your verified identity',
  },
};

export type SessionBoundConsentChallenge = {
  userId: string;
  expiresAt?: number;
  metadata?: ConsentChallengeMetadata & { session_id?: unknown };
};

export async function validateConsentSessionBinding(
  c: Context<{ Bindings: Env }>,
  challenge: SessionBoundConsentChallenge
): Promise<Response | null> {
  const boundSessionId = challenge.metadata?.session_id;
  // Consent is an authenticated browser action. A bearer challenge without an explicit session
  // binding lets any holder approve it, so legacy/unbound challenges must fail closed.
  if (typeof boundSessionId !== 'string' || boundSessionId.length === 0) {
    return c.json(
      {
        error: 'access_denied',
        error_description: 'Consent approval requires the bound authenticated session',
      },
      401
    );
  }

  const rawCookie = c.req.header('Cookie')?.match(/(?:^|;\s*)authrim_session=([^;]+)/)?.[1];
  let presentedSessionId: string | undefined;
  try {
    presentedSessionId = rawCookie ? decodeURIComponent(rawCookie) : undefined;
  } catch {
    presentedSessionId = undefined;
  }

  if (presentedSessionId !== boundSessionId || !isShardedSessionId(boundSessionId)) {
    return c.json(
      {
        error: 'access_denied',
        error_description: 'Consent approval requires the bound authenticated session',
      },
      401
    );
  }

  const tenantId = getTenantIdFromContext(c);
  const { stub } = getSessionStoreBySessionId(c.env, boundSessionId, tenantId);
  const session = (await stub.getSessionRpc(boundSessionId)) as {
    userId?: string;
    expiresAt?: number;
  } | null;
  if (
    !session ||
    session.userId !== challenge.userId ||
    typeof session.expiresAt !== 'number' ||
    session.expiresAt <= Date.now()
  ) {
    return c.json(
      {
        error: 'access_denied',
        error_description: 'Consent approval requires the bound authenticated session',
      },
      401
    );
  }

  return null;
}

export async function createConsentConfirmationChallenge(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string,
  sessionId: string,
  authorizationRequest: Record<string, unknown>,
  /** A re-authentication /authorize completed before sending the user here; it hands it back. */
  confirmedReauth: unknown,
  /** The user's consent withdrawal generation for the client when the consent was approved. */
  consentGeneration: number,
  /** The claim names the information release was approved for (information-release-consent.ts). */
  releaseApproval: string[],
  sourceChallengeId?: string,
  /** An identity credential's approval (consent-credential.ts): handed back to /authorize. */
  credentialConsent?: Record<string, unknown>
): Promise<{ id: string; browserBinding: string }> {
  const confirmationId = crypto.randomUUID();
  const browserBinding = generateSecureRandomString(32);
  const confirmationStore = (await getChallengeStoreByChallengeId(
    c.env,
    confirmationId,
    tenantId
  )) as AuthChallengeStoreRpc;
  await confirmationStore.storeChallengeRpc({
    id: confirmationId,
    tenantId,
    type: 'consent',
    userId,
    challenge: confirmationId,
    ttl: 60,
    metadata: {
      purpose: 'authorize_consent_confirmation',
      ...(sourceChallengeId ? { source_challenge_id: sourceChallengeId } : {}),
      sessionId,
      browserBinding,
      authorization_request: authorizationRequest,
      ...(confirmedReauth !== undefined ? { confirmed_reauth: confirmedReauth } : {}),
      consent_generation: consentGeneration,
      release_approval: releaseApproval,
      ...(credentialConsent ? { credential_consent: credentialConsent } : {}),
    },
  });
  return { id: confirmationId, browserBinding };
}

/**
 * Parse scope string to ConsentScopeInfo array
 */
function parseScopesToInfo(scope: string): ConsentScopeInfo[] {
  const requestedScopes = scope.split(' ').filter((s) => s.length > 0);
  return requestedScopes.map((scopeName) => {
    const scopeInfo = SCOPE_DESCRIPTIONS[scopeName];
    return {
      name: scopeName,
      title: scopeInfo?.title || scopeName,
      description: scopeInfo?.description || `Access ${scopeName} data`,
      required: scopeName === 'openid',
    };
  });
}

/**
 * Get consent screen data for the Login UI
 * GET /auth/consent?challenge_id=xxx
 */
export async function consentGetHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('CONSENT');

  try {
    const challenge_id = c.req.query('challenge_id');

    if (!challenge_id) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Missing challenge_id parameter',
        },
        400
      );
    }

    // Retrieve consent challenge from ChallengeStore (RPC)
    // Use challengeId-based sharding
    const challengeStore = (await getChallengeStoreByChallengeId(
      c.env,
      challenge_id,
      getTenantIdFromContext(c)
    )) as AuthChallengeStoreRpc;

    const challengeData = await challengeStore.getChallengeRpc(challenge_id);

    if (!challengeData) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid or expired challenge',
        },
        400
      );
    }

    const typedChallengeData = challengeData as {
      id: string;
      type: string;
      userId: string;
      metadata?: ConsentChallengeMetadata;
    };

    if (typedChallengeData.type !== 'consent') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid challenge type',
        },
        400
      );
    }

    const sessionError = await validateConsentSessionBinding(c, typedChallengeData);
    if (sessionError) return sessionError;

    // A SAML service's consent (the SAML IdP put it on the challenge): shown from the challenge.
    if ((typedChallengeData.metadata as { protocol?: unknown } | undefined)?.protocol === 'saml') {
      return await samlConsentGet(c, challenge_id, typedChallengeData);
    }
    // An end user's identity credential: shown from the challenge and the issuer's own preparation.
    if (
      (typedChallengeData.metadata as { protocol?: unknown } | undefined)?.protocol ===
      CREDENTIAL_CONSENT_PROTOCOL
    ) {
      return await credentialConsentGet(c, challenge_id, typedChallengeData);
    }

    const metadata = typedChallengeData.metadata || {};
    const client_id = metadata.client_id as string;
    const scope = metadata.scope as string;
    const userId = typedChallengeData.userId;

    // Load client metadata via Repository
    const tenantId = getTenantIdFromContext(c);
    const tenantAuthCtx = createAuthContextFromHono(c, tenantId);
    const [storedClient, trustPolicy] = await Promise.all([
      tenantAuthCtx.repositories.client.findByClientId(client_id),
      resolveClientTrustPolicy(tenantAuthCtx.coreAdapter, tenantId, 'oidc_client', client_id),
    ]);

    // A wallet type on the tenant's allowlist has no stored row; it is a client all the same.
    const client = storedClient ?? (await resolveWalletClient(c.env, tenantId, client_id));

    // Map to clientRow format for compatibility
    const clientRow =
      client && client.enabled !== false
        ? {
            client_id: client.client_id,
            client_name: client.client_name ?? null,
            logo_uri: client.logo_uri ?? null,
            client_uri: client.client_uri ?? null,
            policy_uri: client.policy_uri ?? null,
            tos_uri: client.tos_uri ?? null,
            // Legacy oauth_clients trust flags are compatibility data, not consent authority.
            is_trusted:
              trustPolicy?.first_party &&
              (trustPolicy.trusted || trustPolicy.skip_authorization_consent)
                ? 1
                : null,
          }
        : null;

    if (!clientRow) {
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        },
        401
      );
    }

    // Client and trust-policy metadata live in the tenant metadata database, while consent,
    // RBAC, and user material are account-scoped. Resolve the account route before crossing
    // that boundary so tenant metadata D1 is never used as an implicit user-store fallback.
    await resolveAccountDataContextFromHono(c, userId);

    // Parse scopes
    const scopeDetails = parseScopesToInfo(scope);

    // Return full consent screen data with RBAC info
    return handleJsonConsentGet(c, {
      challenge_id,
      userId,
      clientRow,
      scopeDetails,
      metadata,
    });
  } catch (error) {
    log.error('Consent get error', { action: 'get_consent' }, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retrieve consent data',
      },
      500
    );
  }
}

/**
 * Handle JSON consent GET request with RBAC data
 */
async function handleJsonConsentGet(
  c: Context<{ Bindings: Env }>,
  params: {
    challenge_id: string;
    userId: string;
    clientRow: {
      client_id: string;
      client_name: string | null;
      logo_uri: string | null;
      client_uri: string | null;
      policy_uri: string | null;
      tos_uri: string | null;
      is_trusted: number | null;
    };
    scopeDetails: ConsentScopeInfo[];
    metadata: ConsentChallengeMetadata;
  }
): Promise<Response> {
  const { challenge_id, userId, clientRow, scopeDetails, metadata } = params;
  const tenantId = getTenantIdFromContext(c);
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  // Roles: defined in the tenant metadata database, assigned in the account's.
  const rbacDbs = {
    metadata: createAuthContextFromHono(c, tenantId).coreAdapter,
    account: authCtx.coreAdapter,
  };

  // Build client info
  const client: ConsentClientInfo = {
    client_id: clientRow.client_id,
    client_name: clientRow.client_name || clientRow.client_id,
    logo_uri: clientRow.logo_uri || undefined,
    client_uri: clientRow.client_uri || undefined,
    policy_uri: clientRow.policy_uri || undefined,
    tos_uri: clientRow.tos_uri || undefined,
    is_trusted: clientRow.is_trusted === 1,
  };

  // Get user info (PII/Non-PII DB separation)
  const piiCtx = createPIIContextFromHono(c, tenantId);
  const userInfo = await getConsentUserInfo(
    authCtx.coreAdapter,
    userId,
    tenantId,
    piiCtx.defaultPiiAdapter
  );
  if (!userInfo) {
    return c.json(
      {
        error: 'access_denied',
        error_description: 'Authentication required',
      },
      401
    );
  }

  // Get RBAC data (roles)
  const rbacData = await getConsentRBACData(rbacDbs, userId, tenantId);

  // Parse feature flags from environment
  const features = parseConsentFeatureFlags(
    c.env.ENABLE_RBAC_CONSENT_ACTING_AS,
    c.env.ENABLE_RBAC_CONSENT_SHOW_ROLES
  );

  // Get acting-as info if present in metadata
  let actingAsInfo = null;
  if (metadata.acting_as && features.acting_as_enabled) {
    actingAsInfo = await getActingAsUserInfo(
      authCtx.coreAdapter,
      userId,
      metadata.acting_as,
      tenantId
    );
  }

  const roles = rbacData.roles;

  // Get consent settings

  const granularScopesEnabled = await getConsentGranularScopes(c.env);

  // Check consent management items
  let consentItems: ExtendedConsentScreenData['consent_items'];
  let consentManagementEnabled = false;
  let consentLanguage = 'en';

  try {
    // Determine language from ui_locales or Accept-Language
    const uiLocales = metadata.ui_locales;
    const acceptLang = c.req.header('Accept-Language');
    consentLanguage = uiLocales?.split(' ')[0] || acceptLang?.split(',')[0]?.split('-')[0] || 'en';

    // Get default language from settings. A runtime that reads tenant secrets through its key
    // ports (AWS) has no readable KV: the read is not attempted there, and statements without a
    // text in the asked language fall back to English, as when no default is set.
    let defaultLang = 'en';
    if (c.env.KV && !c.env.KEY_RUNTIME_PORTS) {
      try {
        const kvLang = await c.env.KV.get('consent:default_language');
        if (kvLang) defaultLang = kvLang;
      } catch {
        /* use default */
      }
    }

    consentItems = await loadConsentScreenItems(c, {
      tenantId,
      clientId: clientRow.client_id,
      userId,
      language: consentLanguage,
      defaultLanguage: defaultLang,
    });
    consentManagementEnabled = (consentItems?.length ?? 0) > 0;
  } catch (err) {
    // The account's records are the only evidence of what was agreed to: when they cannot be
    // read the screen neither asks again nor skips a required item.
    if (err instanceof StatementConsentAccountReadError) {
      return consentRecordsUnavailable(c, err);
    }
    // Non-blocking: consent management items are optional
  }

  // What the app would be given about the user, to approve. Unreadable, the screen is not shown
  // without it (it would approve information the user never saw).
  let informationRelease: ExtendedConsentScreenData['information_release'];
  try {
    const consentGeneration = (
      await findOAuthClientConsentRevocation(authCtx.coreAdapter, {
        tenantId,
        userId,
        clientId: clientRow.client_id,
      })
    ).generation;
    informationRelease = await loadInformationReleaseScreen({
      c,
      tenantId,
      userId,
      clientId: clientRow.client_id,
      metadata,
      language: consentLanguage,
      defaultLanguage: 'en',
      consentGeneration,
    });
  } catch (error) {
    getLogger(c)
      .module('CONSENT')
      .error(
        'Failed to load the information release',
        { action: 'consent_release' },
        error as Error
      );
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'The information to approve is temporarily unavailable',
      },
      503
    );
  }

  // Build response with extended data
  const responseData: ExtendedConsentScreenData = {
    challenge_id,
    client,
    scopes: scopeDetails,
    user: userInfo,
    roles,
    acting_as: actingAsInfo,
    features,
    // Extended consent features
    granular_scopes_enabled: granularScopesEnabled,
    // Consent management
    consent_items: consentItems,
    consent_management_enabled: consentManagementEnabled,
    consent_language: consentLanguage,
    ...(informationRelease ? { information_release: informationRelease } : {}),
  };

  return c.json(responseData);
}

/**
 * Statement definitions are the tenant's (metadata database); the subject's consent records live
 * with the subject's account (resolved by the caller before this is used).
 */
export function statementConsentStores(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): StatementConsentStores {
  return {
    metadata: createAuthContextFromHono(c, tenantId).coreAdapter,
    account: createAccountAuthContextFromHono(c, tenantId).coreAdapter,
  };
}

export function consentRecordsUnavailable(
  c: Context<{ Bindings: Env }>,
  error: StatementConsentAccountReadError
): Response {
  getLogger(c)
    .module('CONSENT')
    .error('Consent records are unavailable', { action: 'consent_records_read' }, error);
  return c.json(
    {
      error: 'temporarily_unavailable',
      error_description: 'Consent records are temporarily unavailable',
    },
    503
  );
}

/**
 * The statements the consent screen asks for: those the app's sign-in Flow requires at single
 * sign-on (flow-sso-consent.ts), with the user's current answers.
 */
export async function loadConsentScreenItems(
  c: Context<{ Bindings: Env }>,
  params: {
    tenantId: string;
    clientId: string;
    /** The kind of service asked for (an OIDC client unless said otherwise). */
    targetType?: 'oidc_client' | 'saml_sp';
    userId: string;
    language?: string;
    defaultLanguage?: string;
  }
): Promise<ConsentScreenItem[]> {
  const stores = statementConsentStores(c, params.tenantId);
  const requirements = await resolveStatementRequirements(
    stores.metadata,
    params.tenantId,
    await ssoConsentStatementsForTarget(
      stores.metadata,
      params.tenantId,
      { type: params.targetType ?? 'oidc_client', id: params.clientId },
      flowConditionAttributeReader(c.env, params.tenantId, params.userId)
    )
  );
  // Only what the user has not yet agreed to (as the Flow leaves out what is answered): a statement
  // agreed to from the version it is required from is neither asked nor recorded again.
  const { unsatisfied } = await checkUserConsentSatisfaction(
    stores.account,
    params.tenantId,
    params.userId,
    requirements
  ).catch((error: unknown) => {
    throw new StatementConsentAccountReadError(error);
  });
  return getConsentItemsForScreen(
    stores,
    params.tenantId,
    requirements.filter((requirement) => unsatisfied.includes(requirement.statement_id)),
    params.userId,
    params.language ?? 'en',
    params.defaultLanguage ?? 'en'
  );
}

export type DisplayedStatementVersions = Record<
  string,
  { version_id: string; content_hash: string | null }
>;
export function statementSnapshotsMatch(
  items: ConsentScreenItem[],
  displayed: DisplayedStatementVersions | undefined
): boolean {
  if (items.length === 0 && displayed === undefined) return true;
  return Boolean(
    displayed &&
    typeof displayed === 'object' &&
    !Array.isArray(displayed) &&
    Object.keys(displayed).length === items.length &&
    items.every((item) => {
      const shown = displayed[item.statement_id];
      return (
        shown &&
        typeof shown === 'object' &&
        !Array.isArray(shown) &&
        shown.version_id === item.version_id &&
        Object.hasOwn(shown, 'content_hash') &&
        shown.content_hash === (item.content_hash ?? null)
      );
    })
  );
}

/** Refresh consent, never approval. Preserve the original challenge's expiry and session binding. */
export async function changedConsentDocument(
  c: Context<{ Bindings: Env }>,
  pending: SessionBoundConsentChallenge,
  consumed: boolean
): Promise<Response> {
  let details: Record<string, unknown> = { refresh_consent: true };
  if (consumed) {
    const remaining = Number(pending.expiresAt) - Date.now();
    if (Number.isSafeInteger(pending.expiresAt) && remaining > 0) {
      const id = crypto.randomUUID();
      const store = (await getChallengeStoreByChallengeId(
        c.env,
        id,
        getTenantIdFromContext(c)
      )) as AuthChallengeStoreRpc;
      await store.storeChallengeRpc({
        id,
        tenantId: getTenantIdFromContext(c),
        type: 'consent',
        userId: pending.userId,
        challenge: id,
        ttl: Math.ceil(remaining / 1000),
        notAfterMs: pending.expiresAt,
        metadata: { ...pending.metadata },
      });
      details = { consent_challenge_id: id };
    } else details = { restart_required: true };
  }
  return c.json(
    {
      error: 'document_changed',
      error_description:
        'Consent documents changed. Review the updated consent screen before submitting.',
      error_details: details,
    },
    409
  );
}

/**
 * Handle consent approval/denial
 * POST /auth/consent
 *
 * JSON body only: { challenge_id, approved, acting_as_user_id, selected_scopes,
 * consent_item_decisions }. Responds with { redirect_url }.
 */
export async function consentPostHandler(c: Context<{ Bindings: Env }>) {
  // The lite Login UI's server sends a form post itself (its relay page): it asks for the data.
  if (c.req.header('X-Authrim-Relay') === 'structured') answerFormPostAsData(c);
  const log = getLogger(c).module('CONSENT');
  // Only an approval consumed by this request may be restored after a storage failure.
  // Keep its original deadline and session binding; never restore a completed approval.
  let retryableApproval: (SessionBoundConsentChallenge & { id: string }) | undefined;

  try {
    const contentType = c.req.header('Content-Type') || '';
    if (!contentType.includes('application/json')) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Content-Type must be application/json',
        },
        400
      );
    }

    const jsonBody = await c.req.json<{
      challenge_id?: string;
      approved?: boolean;
      acting_as_user_id?: string;
      selected_scopes?: string[];
      consent_item_decisions?: Record<string, 'granted' | 'denied'>;
      consent_item_versions?: DisplayedStatementVersions;
      release_selected?: unknown;
      release_presentation_key?: unknown;
      credential_presentation_key?: unknown;
    }>();
    const releaseSelected = Array.isArray(jsonBody.release_selected)
      ? jsonBody.release_selected.filter((name): name is string => typeof name === 'string')
      : undefined;
    const releasePresentationKey =
      typeof jsonBody.release_presentation_key === 'string'
        ? jsonBody.release_presentation_key
        : undefined;
    const challenge_id = jsonBody.challenge_id;
    const approved = jsonBody.approved === true;
    const acting_as_user_id = jsonBody.acting_as_user_id;
    const selected_scopes = jsonBody.selected_scopes;
    const consent_item_decisions = jsonBody.consent_item_decisions;

    if (!challenge_id) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Missing challenge_id parameter',
        },
        400
      );
    }

    // Verify the current browser session before consuming the bearer challenge. The challenge is
    // routing state, not proof that the stored user approved this operation.
    // Use challengeId-based sharding - must match the shard used during challenge creation
    const challengeStore = (await getChallengeStoreByChallengeId(
      c.env,
      challenge_id,
      getTenantIdFromContext(c)
    )) as AuthChallengeStoreRpc;

    const pendingChallenge = (await challengeStore.getChallengeRpc(
      challenge_id
    )) as SessionBoundConsentChallenge | null;
    if (!pendingChallenge) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid or expired challenge',
        },
        400
      );
    }
    const sessionError = await validateConsentSessionBinding(c, pendingChallenge);
    if (sessionError) return sessionError;
    // A SAML service's consent is decided on the challenge, not used up here (consent-saml.ts).
    if ((pendingChallenge.metadata as { protocol?: unknown } | undefined)?.protocol === 'saml') {
      return await samlConsentPost(c, challenge_id, pendingChallenge, {
        approved,
        consentItemDecisions: consent_item_decisions,
        consentItemVersions: jsonBody.consent_item_versions,
        releaseSelected,
        releasePresentationKey,
      });
    }
    // An identity credential's consent is answered on its own terms (consent-credential.ts).
    if (
      (pendingChallenge.metadata as { protocol?: unknown } | undefined)?.protocol ===
      CREDENTIAL_CONSENT_PROTOCOL
    ) {
      return await credentialConsentPost(c, challenge_id, pendingChallenge, {
        approved,
        presentationKey:
          typeof jsonBody.credential_presentation_key === 'string'
            ? jsonBody.credential_presentation_key
            : undefined,
      });
    }
    const consentSessionId = pendingChallenge.metadata!.session_id as string;

    // The consent withdrawal generation an approval is given under, read before the challenge is
    // consumed so a failed read leaves the consent screen usable. The consent is recorded only
    // while it is still current, and /authorize issues the code under it.
    let consentGeneration = 0;
    if (approved) {
      const pendingClientId = pendingChallenge.metadata?.client_id;
      if (typeof pendingClientId !== 'string' || pendingClientId.length === 0) {
        return c.json(
          { error: 'invalid_request', error_description: 'Invalid or expired challenge' },
          400
        );
      }
      try {
        await resolveAccountDataContextFromHono(c, pendingChallenge.userId);
        consentGeneration = (
          await findOAuthClientConsentRevocation(
            createAccountAuthContextFromHono(c, getTenantIdFromContext(c)).coreAdapter,
            {
              tenantId: getTenantIdFromContext(c),
              userId: pendingChallenge.userId,
              clientId: pendingClientId,
            }
          )
        ).generation;
      } catch (error) {
        log.error('Failed to read consent withdrawals', { action: 'grant' }, error as Error);
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Consent state is temporarily unavailable',
          },
          503
        );
      }
    }

    if (
      approved &&
      pendingChallenge.metadata &&
      typeof pendingChallenge.metadata.client_id === 'string'
    ) {
      const pendingItems = await loadConsentScreenItems(c, {
        tenantId: getTenantIdFromContext(c),
        clientId: pendingChallenge.metadata.client_id,
        userId: pendingChallenge.userId,
        language: 'en',
        defaultLanguage: 'en',
      });
      if (!statementSnapshotsMatch(pendingItems, jsonBody.consent_item_versions))
        return await changedConsentDocument(c, pendingChallenge, false);
      // The information release shown must be the one the app would be given now.
      const shownRelease = await answerInformationRelease({
        c,
        tenantId: getTenantIdFromContext(c),
        userId: pendingChallenge.userId,
        clientId: pendingChallenge.metadata.client_id,
        metadata: pendingChallenge.metadata,
        effectiveScopes: (pendingChallenge.metadata.scope ?? '').split(' ').filter(Boolean),
        selected: releaseSelected,
        presentationKey: releasePresentationKey,
      });
      if (!shownRelease.ok) return await changedConsentDocument(c, pendingChallenge, false);
    }

    let consumedChallengeData: {
      userId: string;
      metadata?: ConsentChallengeMetadata;
    };

    try {
      consumedChallengeData = await challengeStore.consumeChallengeRpc({
        id: challenge_id,
        tenantId: getTenantIdFromContext(c),
        type: 'consent',
        challenge: challenge_id,
      });
    } catch {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid or expired challenge',
        },
        400
      );
    }

    const metadata = consumedChallengeData.metadata || {};
    const userId = consumedChallengeData.userId;
    if (approved) retryableApproval = { ...pendingChallenge, id: challenge_id };

    // If denied, return the error redirect for the Login UI to follow
    // User cancellation uses cancel_uri (Authrim Extension) if available
    if (!approved) {
      const tenantId = getTenantIdFromContext(c);

      // Publish consent.denied event (non-blocking)
      publishEvent(c, {
        type: CONSENT_EVENTS.DENIED,
        tenantId,
        data: {
          userId,
          clientId: metadata.client_id as string,
          scopes: (metadata.scope as string).split(' '),
        } satisfies ConsentEventData,
      }).catch((err) => {
        log.warn('Failed to publish consent.denied event', { action: 'event_publish' });
      });

      const redirectUri = metadata.redirect_uri as string;
      const cancelUri = metadata.cancel_uri;

      const responseMode = metadata.response_mode;
      const isJarm =
        responseMode === 'jwt' ||
        (typeof responseMode === 'string' && responseMode.endsWith('.jwt'));
      if (isJarm) {
        const clientId = metadata.client_id;
        if (typeof clientId !== 'string' || clientId.length === 0) {
          return c.json(
            {
              error: 'server_error',
              error_description: 'Unable to create JWT-secured authorization error response',
            },
            500
          );
        }

        let messageSigning: FAPI2MessageSigningConfig | undefined;
        try {
          const settings = await resolveProtocolSettings(c.env, tenantId, {
            clientId,
            sections: ['fapi'],
          });
          messageSigning = settings.fapi.messageSigning;
        } catch (error) {
          log.error(
            'Failed to load JARM settings for consent denial',
            { action: 'settings_load' },
            error as Error
          );
          return c.json(
            {
              error: 'temporarily_unavailable',
              error_description: 'Security profile settings are temporarily unavailable',
            },
            503
          );
        }

        const response = await redirectWithError(
          c,
          redirectUri,
          'access_denied',
          'User denied the consent request',
          metadata.state,
          {
            responseMode,
            responseType: metadata.response_type,
            clientId,
            messageSigning,
            cancelUri,
            isUserCancellation: true,
          }
        );
        const location = response.headers.get('Location');
        if (location) {
          return c.json({ redirect_url: location });
        }
        return response;
      }

      // A form post response mode, for a caller that sends the form itself (the lite Login UI's
      // relay): the destination and its fields. The SPA follows `redirect_url` as before.
      if (responseMode === 'form_post' && formPostAnsweredAsData(c)) {
        return await redirectWithError(
          c,
          redirectUri,
          'access_denied',
          'User denied the consent request',
          metadata.state,
          { responseMode, cancelUri, isUserCancellation: true }
        );
      }

      // Use cancel_uri for user-initiated denial, fallback to redirect_uri
      const targetUri = cancelUri || redirectUri;
      const redirectUrl = new URL(targetUri);
      redirectUrl.searchParams.set('error', 'access_denied');
      redirectUrl.searchParams.set('error_description', 'User denied the consent request');
      // state is always included (same rules as redirect_uri)
      if (metadata.state) {
        redirectUrl.searchParams.set('state', metadata.state);
      }

      // The Login UI navigates to the returned URL
      return c.json({ redirect_url: redirectUrl.toString() });
    }

    // Save consent via Adapter (database-agnostic)
    const requestedScope = metadata.scope as string;
    const client_id = metadata.client_id as string;
    const consentId = crypto.randomUUID();
    const now = Date.now();

    // Get AuthContext for database access
    const tenantId = getTenantIdFromContext(c);
    await resolveAccountDataContextFromHono(c, userId);
    const authCtx = createAccountAuthContextFromHono(c, tenantId);

    const requestedActingAsUserId =
      acting_as_user_id ||
      (typeof metadata.acting_as === 'string' ? metadata.acting_as : undefined);
    let validatedActingAsUserId: string | undefined;
    if (requestedActingAsUserId) {
      const features = parseConsentFeatureFlags(
        c.env.ENABLE_RBAC_CONSENT_ACTING_AS,
        c.env.ENABLE_RBAC_CONSENT_SHOW_ROLES
      );
      if (!features.acting_as_enabled) {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Acting-as consent is not permitted',
          },
          403
        );
      }

      const relationship = await validateActingAsRelationship(
        authCtx.coreAdapter,
        userId,
        requestedActingAsUserId,
        tenantId
      );
      if (!relationship.valid) {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Acting-as consent is not permitted',
          },
          403
        );
      }
      validatedActingAsUserId = requestedActingAsUserId;
    }

    // Get settings for granular scopes and expiration
    const granularScopesEnabled = await getConsentGranularScopes(c.env);
    const expirationEnabled = await getConsentExpirationEnabled(c.env);
    const defaultExpirationDays = await getConsentDefaultExpirationDays(c.env);

    // Determine effective scope (granular scopes or all requested)
    let effectiveScope = requestedScope;
    let selectedScopesJson: string | null = null;

    if (granularScopesEnabled && selected_scopes && selected_scopes.length > 0) {
      // Validate: openid is required and cannot be deselected
      if (requestedScope.split(' ').includes('openid') && !selected_scopes.includes('openid')) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'The openid scope is required and cannot be deselected',
          },
          400
        );
      }

      // Filter to only include scopes that were originally requested
      const requestedScopeList = requestedScope.split(' ');
      const validSelectedScopes = selected_scopes.filter((s) => requestedScopeList.includes(s));

      if (validSelectedScopes.length === 0) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'At least one valid scope must be selected',
          },
          400
        );
      }

      effectiveScope = validSelectedScopes.join(' ');
      selectedScopesJson = JSON.stringify(validSelectedScopes);
    }

    const consentItems = await loadConsentScreenItems(c, {
      tenantId,
      clientId: client_id,
      userId,
      language: 'en',
      defaultLanguage: 'en',
    });
    if (!statementSnapshotsMatch(consentItems, jsonBody.consent_item_versions))
      return await changedConsentDocument(c, pendingChallenge, true);
    // The information release, taken for what was shown and approved for the scopes kept.
    const releaseAnswer = await answerInformationRelease({
      c,
      tenantId,
      userId,
      clientId: client_id,
      metadata,
      effectiveScopes: effectiveScope.split(' ').filter(Boolean),
      selected: releaseSelected,
      presentationKey: releasePresentationKey,
    });
    if (!releaseAnswer.ok) return await changedConsentDocument(c, pendingChallenge, true);
    const targets = Object.fromEntries(
      consentItems.map((item) => [
        item.statement_id,
        {
          version_id: item.version_id,
          version: item.version,
          content_hash: item.content_hash ?? null,
          withdrawal_allowed: item.withdrawal_allowed,
        },
      ])
    );
    const submittedConsentItemDecisions = consent_item_decisions ?? {};
    const validConsentItemDecisions = Object.fromEntries(
      consentItems.map((item) => {
        const submittedDecision = submittedConsentItemDecisions[item.statement_id];
        return [
          item.statement_id,
          submittedDecision === 'granted' || submittedDecision === 'denied'
            ? submittedDecision
            : item.checkbox_mode === 'none'
              ? 'granted'
              : 'denied',
        ];
      })
    ) as Record<string, 'granted' | 'denied'>;
    const missingRequiredConsentItems = consentItems.filter(
      (item) =>
        item.is_required &&
        item.enforcement === 'block' &&
        validConsentItemDecisions[item.statement_id] !== 'granted'
    );
    if (missingRequiredConsentItems.length > 0) {
      return c.json(
        {
          error: 'consent_required',
          error_description: 'Required consent items must be granted',
        },
        400
      );
    }

    // Calculate expiration if enabled
    let expiresAt: number | null = null;
    if (expirationEnabled && defaultExpirationDays > 0) {
      expiresAt = now + defaultExpirationDays * 24 * 60 * 60 * 1000;
    }

    // Process consent item decisions (consent management)
    if (consentItems.length > 0) {
      const hasBlockingConsentItems = consentItems.some(
        (item) => item.is_required && item.enforcement === 'block'
      );
      try {
        const ipAddress = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || '';
        const ipHash = ipAddress
          ? await hashIpAddress(ipAddress, tenantId, c.env.KV ?? null, c.env)
          : undefined;

        await processConsentItemDecisions(
          statementConsentStores(c, tenantId),
          tenantId,
          userId,
          validConsentItemDecisions,
          {
            ip_address: ipAddress || undefined,
            user_agent: c.req.header('User-Agent'),
            client_id,
          },
          ipHash,
          targets,
          { env: c.env }
        );

        // Publish events for each decision
        for (const [statementId, decision] of Object.entries(validConsentItemDecisions)) {
          const eventType =
            decision === 'granted' ? CONSENT_EVENTS.ITEM_GRANTED : CONSENT_EVENTS.ITEM_DENIED;
          if (eventType) {
            publishEvent(c, {
              type: eventType,
              tenantId,
              data: {
                userId,
                clientId: client_id,
                scopes: effectiveScope.split(' '),
              } satisfies ConsentEventData,
            }).catch((eventErr) => {
              log.warn('Failed to publish consent event', {
                action: 'consent_event',
                eventType,
                statementId,
                decision,
                error: eventErr instanceof Error ? eventErr.message : 'Unknown error',
              });
            });
          }
        }
      } catch (err) {
        // Without the tenant's salt no decision is recorded: the outer handler gives the
        // approval back and answers 503, so the person can submit again.
        if (err instanceof ConsentIpSaltUnavailableError) throw err;
        if (
          err instanceof Error &&
          ['document_changed', 'statement_consent_transition_rejected'].includes(err.message)
        )
          return await changedConsentDocument(c, pendingChallenge, true);
        if (err instanceof Error && err.message === 'statement_consent_atomic_backend_unsupported')
          return c.json(
            {
              error: 'temporarily_unavailable',
              error_description:
                'Statement consent writes are unavailable on this database backend',
            },
            503
          );
        log.warn('Failed to process consent item decisions', { action: 'consent_items' });
        if (hasBlockingConsentItems) {
          return c.json(
            {
              error: 'server_error',
              error_description: 'Failed to record required consent items',
            },
            500
          );
        }
      }
    }

    try {
      await upsertOAuthClientConsent(authCtx.coreAdapter, {
        consentId,
        userId,
        clientId: client_id,
        tenantId,
        scope: effectiveScope,
        selectedScopesJson,
        grantedAt: now,
        expiresAt,
        privacyPolicyVersion: null,
        tosVersion: null,
        now,
        consentGeneration,
        ...(releaseAnswer.decision ? { release: releaseAnswer.decision } : {}),
        // The history of this approval, written with it (a withdrawal racing it leaves neither).
        history: {
          action: 'granted',
          scopesAfter: effectiveScope.split(' '),
          userAgent: c.req.header('User-Agent') ?? null,
        },
      });
    } catch (error) {
      // The application's consent generation changed; approval must restart.
      if (isOAuthClientConsentGenerationChanged(error)) {
        return c.json(
          {
            error: 'consent_withdrawn',
            error_description:
              'Consent for this application changed while it was being approved. Start again.',
          },
          409
        );
      }
      throw error;
    }

    // Invalidate consent cache so next check reflects updated consent
    await invalidateConsentCache(c.env, userId, tenantId, client_id);

    // Publish consent.granted event (non-blocking)
    publishEvent(c, {
      type: CONSENT_EVENTS.GRANTED,
      tenantId,
      data: {
        userId,
        clientId: client_id,
        scopes: effectiveScope.split(' '),
      } satisfies ConsentEventData,
    }).catch((err) => {
      log.warn('Failed to publish consent.granted event', { action: 'event_publish' });
    });

    // PII Protection: Don't log userId (can be used for user tracking)
    log.info('Consent granted', { action: 'grant', scope: effectiveScope });

    const authorizationMetadata = metadata as unknown as Record<string, unknown>;
    const authorizationRequest = createAuthorizationRequestContinuation(authorizationMetadata, {
      scope: effectiveScope,
      acting_as: validatedActingAsUserId,
    });
    const consentConfirmation = await createConsentConfirmationChallenge(
      c,
      tenantId,
      userId,
      consentSessionId,
      authorizationRequest,
      authorizationMetadata.confirmed_reauth,
      consentGeneration,
      releaseAnswer.approval,
      typeof authorizationMetadata.source_challenge_id === 'string'
        ? authorizationMetadata.source_challenge_id
        : undefined
    );
    const redirectUrl = buildAuthorizeContinuationUrl(
      authorizationMetadata,
      consentConfirmation.id,
      c.env.ISSUER_URL || 'https://authrim.local',
      '_consent_confirmation_challenge',
      await continuationBrowserOrigin(c)
    );

    const response = c.json({ redirect_url: redirectUrl });
    response.headers.append(
      'Set-Cookie',
      `${CONSENT_CONFIRMATION_COOKIE_NAME}=${encodeURIComponent(
        consentConfirmation.browserBinding
      )}; Path=/authorize; HttpOnly; SameSite=${getSessionCookieSameSite(
        c.env
      )}; Secure; Max-Age=120`
    );
    retryableApproval = undefined;
    return response;
  } catch (error) {
    if (retryableApproval && Number.isSafeInteger(retryableApproval.expiresAt)) {
      const remaining = Number(retryableApproval.expiresAt) - Date.now();
      if (remaining > 0) {
        try {
          const store = (await getChallengeStoreByChallengeId(
            c.env,
            retryableApproval.id,
            getTenantIdFromContext(c)
          )) as AuthChallengeStoreRpc;
          await store.storeChallengeRpc({
            id: retryableApproval.id,
            tenantId: getTenantIdFromContext(c),
            type: 'consent',
            userId: retryableApproval.userId,
            challenge: retryableApproval.id,
            ttl: Math.ceil(remaining / 1000),
            notAfterMs: retryableApproval.expiresAt,
            metadata: { ...retryableApproval.metadata },
          });
        } catch (restoreError) {
          log.error(
            'Failed to restore consent after storage failure',
            { action: 'restore_consent' },
            restoreError as Error
          );
        }
      }
    }
    // The screen's items are rebuilt on submit; unreadable account records are a temporary outage,
    // not a failed submission, and nothing was recorded.
    if (error instanceof StatementConsentAccountReadError) {
      return consentRecordsUnavailable(c, error);
    }
    if (isDisclosureUnavailable(error)) {
      log.error('Information release unavailable', { action: 'consent_release' });
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'The information to approve is temporarily unavailable',
        },
        503,
        { 'Retry-After': '1', 'Cache-Control': 'no-store' }
      );
    }
    if (error instanceof ConsentIpSaltUnavailableError) {
      log.error('Consent IP salt unavailable', { action: 'consent_items', code: error.code });
      return c.json({ error: 'temporarily_unavailable', error_description: error.code }, 503, {
        'Retry-After': '1',
        'Cache-Control': 'no-store',
      });
    }
    log.error('Consent post error', { action: 'post_consent' }, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to process consent',
      },
      500
    );
  }
}
