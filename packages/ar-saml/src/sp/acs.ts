import {
  evaluateInboundMapping,
  inboundProfileTargets,
  samlInboundAttributeValue,
} from '@authrim/ar-lib-core/services/inbound-identity-mapping';
import { loadCustomClaimSchemaCatalogEntries } from '@authrim/ar-lib-core/services/identity-mapping-runtime-resolver';
import { executeTenantMapping } from '@authrim/ar-lib-core/services/mapping-hash';
/**
 * SAML SP Assertion Consumer Service (ACS) Endpoint
 *
 * Receives and validates SAML Response from IdP, then creates Authrim session.
 * POST /saml/sp/acs
 */

import type { Context } from 'hono';
import type { DatabaseSource, Env } from '@authrim/ar-lib-core';
import type { SAMLIdPConfig, SAMLAssertion, SAMLRequestData } from '@authrim/ar-lib-core';
import {
  getSessionStoreForNewSession,
  type DatabaseAdapter,
  ensureDatabaseAdapter,
  resolveAuthCorePersistenceAdapterFromEnv,
  scheduleSignInAttemptFailureRecord,
  type SignInAttemptReasonCode,
  requireAdminDatabaseAdapter,
  createErrorResponse,
  AR_ERROR_CODES,
  getUIConfig,
  buildIssuerUrl,
  buildSAMLRequestStoreInstanceName,
  getLogger,
  createLogger,
  validateCustomClaimWrite,
  persistCustomClaimWrite,
  syncUserLifecycleState,
  accountLifecycleAuditFromEnv,
  systemLifecycleAuditActor,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveAccountDataContextByIdentifier,
  type AuthAccountProvisioningInput,
  getChallengeStoreByChallengeId,
  CanonicalRuntimeUserStore,
  resolveRuntimeIdentityMappingBinding,
  // Event System
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData,
  // Audit Log
  createAuditLog,
  updateProfileOnLogin,
  readExternalProviderReauthPolicy,
  readExternalProviderUsagePolicy,
  resolveSignInFlowProfileRefs,
  normalizeMethodHandle,
  profileAllowsHandle,
  readAuthenticationProfile,
  resolveProfiledSessionTtl,
  checkEmailRegistration,
  readLiteModeAuthoritative,
  executeWithActiveAccountPiiAnchor,
  toCanonicalAccountId,
} from '@authrim/ar-lib-core';
import {
  applyExternalSignupInvitation,
  externalSignupInvitationEmailCheck,
  externalSignupInvitationRequirement,
  releaseExternalSignupInvitation,
  type ExternalSignupInvitationRequirement,
} from '@authrim/ar-lib-core/services/external-signup-invitation';
import { lastWriterMappingValues } from '@authrim/ar-lib-field-mapping/runtime';
import type { SourceValueEnvelope } from '@authrim/ar-lib-field-mapping/contract';
import { resolveSAMLTenantIdFromContext } from '../common/tenant';
import {
  parseSAMLXml,
  getAttribute,
  getTextContent,
  findDirectChildElement,
  findDirectChildElements,
} from '../common/xml-utils';
import {
  decodePostBindingMessage,
  parsePostBindingFormDataWithLimit,
} from '../common/message-limits';
import { SAML_NAMESPACES, STATUS_CODES, DEFAULTS } from '../common/constants';
import {
  verifyXmlSignatureAndGetReferences,
  hasSignature,
  type VerifiedXmlReference,
} from '../common/signature';
import {
  getIdPConfigByEntityId,
  getIdPUsageKeyByEntityId,
  resolveFederationIdPForLogin,
} from '../admin/providers';
import { samlUsageUnavailableResponse } from './usage-gate';
import { liteSamlErrorRedirect, samlSignInMayCreateAccount } from './lite-start';
import { getSAMLLocalEntityIds } from '../common/entity-id';
import { assertSAMLRelayStateSize, SAMLRelayStateTooLargeError } from '../common/relay-state';
import {
  buildSAMLRequestBindingClearCookie,
  hasSAMLRequestBrowserBinding,
} from './request-browser-binding';

const SESSION_COOKIE_NAME = 'authrim_session';
const SESSION_HANDOFF_TTL_SECONDS = 60;
const SAML_SP_HANDOFF_AUDIENCE = 'saml_sp_cookie_handoff';
const SAML_JIT_EMAIL_LINKING_POLICIES = new Set(['email_linking', 'jit_create_only', 'disabled']);
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const;

/**
 * Handle ACS request (receive SAML Response from IdP)
 */
export async function handleSPACS(c: Context<{ Bindings: Env }>): Promise<Response> {
  // A sign-in begun at a lite start reports its failures to its lite callback page (which clears
  // the start for its transaction), not as an error page: known once its request is consumed.
  const lite: LiteAcsState = { returnUrl: null, failureXml: null };
  const response = await handleSPACSFor(c, lite);
  if (response.status < 400) return response;
  if (lite.returnUrl) return liteSamlErrorRedirect(lite.returnUrl, response.status);
  // Refused before its request was consumed (an IdP's answer that is not a success carries no
  // assertion to verify), in a tenant in lite mode (read from the store now): the request this
  // browser started, named by the answer and proven by the browser's binding cookie for it, says
  // where a lite sign-in goes. Only a lite start's request is consumed (the sign-in is over either
  // way); any other (one made before the switch, another tenant's) is left as it is.
  const failure = lite.failureXml ? unverifiedResponseOrigin(lite.failureXml) : null;
  if (failure && hasSAMLRequestBrowserBinding(c.req.header('Cookie'), failure.inResponseTo)) {
    const tenantId = resolveSAMLTenantIdFromContext(c);
    const mode = await readLiteModeAuthoritative(c.env, tenantId).catch(() => 'unknown' as const);
    if (mode !== 'off') {
      const request = await consumeInResponseTo(
        c.env,
        tenantId,
        failure.inResponseTo,
        failure.issuer,
        { onlyLite: true }
      ).catch(() => null);
      const liteReturn = request?.context?.liteReturn;
      if (liteReturn) return liteSamlErrorRedirect(liteReturn, response.status);
    }
  }
  return response;
}

/** What the ACS learns of a lite sign-in for its failures (see handleSPACS). */
interface LiteAcsState {
  /** The lite return of the consumed request, once it is consumed. */
  returnUrl: string | null;
  /** The answer as decoded, before it is verified (only to route its failure). */
  failureXml: string | null;
}

/**
 * The request and the IdP an answer names, read without verifying it (only to route a failure),
 * by the SAML XML parser and its size and complexity limits; null when it names none.
 */
function unverifiedResponseOrigin(xml: string): { inResponseTo: string; issuer: string } | null {
  try {
    const root = parseSAMLXml(xml).documentElement;
    if (!root || root.namespaceURI !== SAML_NAMESPACES.SAML2P || root.localName !== 'Response') {
      return null;
    }
    const inResponseTo = getAttribute(root, 'InResponseTo');
    let issuer: string | null = null;
    for (let node = root.firstChild; node; node = node.nextSibling) {
      const element = node as Element;
      if (element.nodeType === 1 && element.localName === 'Issuer') {
        issuer = element.textContent?.trim() ?? null;
        break;
      }
    }
    return inResponseTo && inResponseTo.length <= 256 && issuer && issuer.length <= 1024
      ? { inResponseTo, issuer }
      : null;
  } catch {
    return null;
  }
}

async function handleSPACSFor(
  c: Context<{ Bindings: Env }>,
  lite: LiteAcsState
): Promise<Response> {
  const env = c.env;
  const log = getLogger(c).module('SAML-SP');
  const tenantId = resolveSAMLTenantIdFromContext(c);
  const { issuerUrl, spEntityId } = await getSAMLLocalEntityIds(env, tenantId);
  let auditProviderId = 'unknown';
  // The invitation use this sign-in's start reserved, until it goes to an account the ACS
  // creates. Every other ending (an existing account, any refusal or failure) gives it back.
  let unsettledInvitation: { inviteId: string; inviteReservationId: string } | null = null;
  // The Flow interaction the sign-in's start checked (known once the request is consumed), and the
  // account once found: a failed sign-in is recorded with them after the response.
  let attemptInteractionId: string | null = null;
  // The authorization request the SP-initiated sign-in answers, as its start kept it.
  let flowChallengeId: string | null = null;
  let attemptRequestId: string | null = null;
  let attemptUserId: string | null = null;
  const recordFailure = <T>(response: T, reasonCode: SignInAttemptReasonCode): T => {
    scheduleSignInAttemptFailureRecord(
      {
        waitUntil: (promise) => c.executionCtx.waitUntil(promise),
        core: () =>
          resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-sign-in-attempt', { tenantId }),
        env,
        // The error's type only: a database error can quote what it was given.
        onError: (recordError) =>
          log.warn('Failed to record a failed sign-in attempt', {
            errorType: recordError instanceof Error ? recordError.name : 'unknown',
          }),
      },
      {
        tenantId,
        interactionId: attemptInteractionId,
        method: 'saml',
        reasonCode,
        userId: attemptUserId,
        ...(attemptRequestId ? { dedupeKey: attemptRequestId } : {}),
      }
    );
    return response;
  };

  try {
    // Parse POST data
    const formData = await parsePostBindingFormDataWithLimit(c.req);
    const samlResponse = formData.get('SAMLResponse') as string;
    const relayState = formData.get('RelayState') as string | null;
    // Kept first: a refusal of anything below (the RelayState included) still finds a lite
    // sign-in's return from the answer (handleSPACS).
    if (samlResponse) {
      try {
        lite.failureXml = decodePostBindingMessage(samlResponse, 'SAML Response');
      } catch {
        lite.failureXml = null;
      }
    }
    assertSAMLRelayStateSize(relayState);

    if (!samlResponse) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'SAMLResponse' },
      });
    }

    // Decode SAML Response
    const responseXml = lite.failureXml ?? decodePostBindingMessage(samlResponse, 'SAML Response');

    // Parse and validate Response
    const preliminaryResponse = parseAndValidateResponse(responseXml, issuerUrl, spEntityId);
    auditProviderId = preliminaryResponse.issuer;

    // Get IdP configuration
    const idpConfig = await getIdPConfigByEntityId(env, tenantId, preliminaryResponse.issuer);
    if (!idpConfig) {
      return createErrorResponse(c, AR_ERROR_CODES.SAML_INVALID_RESPONSE);
    }

    let verifiedResponse: ParsedResponse;
    try {
      const verifiedReferences = validateSAMLResponseSignature(
        responseXml,
        idpConfig,
        preliminaryResponse.responseId,
        preliminaryResponse.assertion.id
      );
      verifiedResponse = parseVerifiedSAMLResponse(
        preliminaryResponse,
        verifiedReferences,
        issuerUrl,
        spEntityId
      );
      if (verifiedResponse.issuer !== preliminaryResponse.issuer) {
        throw new Error('Verified SAML Response Issuer does not match the routed IdP');
      }
    } catch (error) {
      log.error('Signature verification failed', {}, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const { issuer, assertion, inResponseTo } = verifiedResponse;

    // Validate InResponseTo (if we sent an AuthnRequest)
    let validatedRequest: SAMLRequestData | null = null;
    if (inResponseTo) {
      if (!hasSAMLRequestBrowserBinding(c.req.header('Cookie'), inResponseTo)) {
        log.error('SAML Response browser binding validation failed', { inResponseTo });
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      validatedRequest = await consumeInResponseTo(env, tenantId, inResponseTo, issuer);
      if (!validatedRequest) {
        log.error('InResponseTo validation failed', { inResponseTo });
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      unsettledInvitation = validatedRequest.context?.invitation ?? null;
      attemptInteractionId = validatedRequest.context?.attemptInteractionId ?? null;
      flowChallengeId = validatedRequest.context?.flowChallengeId ?? null;
      lite.returnUrl = validatedRequest.context?.liteReturn ?? null;
      attemptRequestId = validatedRequest.requestId;
      // An IdP picked from a federation source must still be one of that source's, and the
      // signature was checked with that source's own configuration of it: another source (or a
      // source stopped since the start) holding the same entityID is not the one the user chose.
      const startedThrough = validatedRequest.context?.federationSourceId;
      if (startedThrough) {
        const stillOffered = await resolveFederationIdPForLogin(
          env,
          tenantId,
          startedThrough,
          issuer
        ).catch(() => null);
        const verifiedWithThatSource =
          stillOffered?.kind === 'explicit' ||
          idpConfig.aggregateImport?.federationTrustProfileId === startedThrough;
        if (!stillOffered || !verifiedWithThatSource) {
          log.error('SAML Response for a federation start no longer matches its source', {
            inResponseTo,
          });
          return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
        }
      }
    } else if (
      (await getStrictInResponseToSetting(env)) ||
      // A tenant in lite mode takes no unsolicited response, whatever the global setting says:
      // its sign-ins start from the lite Login UI, behind human verification.
      // (Read from the store now: a runtime cache can still say `off` just after a switch; a
      // mode that cannot be read is taken as lite.)
      (await readLiteModeAuthoritative(env, tenantId).catch(() => 'unknown' as const)) !== 'off'
    ) {
      log.error('SAML Response missing InResponseTo while strict mode is enabled', {});
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // The tenant's sign-in and sign-up switches for this IdP hold here, not only on the login
    // screen: decided before the assertion is spent and before any account or session is made.
    // A re-authentication has its own switch.
    const reauthentication = validatedRequest?.context?.spReauthentication;
    let usageKey: Awaited<ReturnType<typeof getIdPUsageKeyByEntityId>>;
    let usagePolicy: { loginEnabled: boolean; signupEnabled: boolean };
    try {
      // Finding the IdP's record is part of reading its switches: failing is "unavailable" too.
      usageKey = await getIdPUsageKeyByEntityId(env, tenantId, issuer);
      // An IdP picked from a federation source has no record of its own: a start through the
      // source files its switches under the source, as the start checked them.
      // A response nobody asked for (IdP-initiated) has no start; an IdP built from a federation
      // source still answers to that source's switches.
      const federationSourceId =
        validatedRequest?.context?.federationSourceId ??
        idpConfig.aggregateImport?.federationTrustProfileId;
      if (!usageKey && federationSourceId) {
        usageKey = {
          providerId: federationSourceId,
          ids: [`saml-federation:${federationSourceId}`, federationSourceId],
        };
      }
      usagePolicy = usageKey
        ? await readExternalProviderUsagePolicy(env, tenantId, usageKey)
        : { loginEnabled: true, signupEnabled: true };
    } catch (error) {
      log.warn(
        'SAML IdP usage settings could not be read; refusing the sign-in',
        {},
        error as Error
      );
      return recordFailure(samlUsageUnavailableResponse(c), 'service_unavailable');
    }
    // A response to a start of ours was checked at the start against the switch for what it was
    // for (sign-in or sign-up); here either still on lets it go on, and what it then does (sign in
    // to an existing account, create one) is checked against that use's own switch. A response
    // nobody asked for (IdP-initiated) is a sign-in.
    if (
      !reauthentication &&
      !usagePolicy.loginEnabled &&
      !(validatedRequest && usagePolicy.signupEnabled)
    ) {
      log.warn('SAML sign-in refused: the tenant turned sign-in off for this IdP', { issuer });
      return recordFailure(
        createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED),
        'method_disabled'
      );
    }

    // The Flow the start checked: its authentication method profile takes this IdP (as the
    // switches above, for sign-in or, for a start of ours, sign-up), and its session profile sets
    // the session made below. One no longer there or live is as a sign-in that names none (its
    // stale settings are not used); one that cannot be read refuses the sign-in.
    // A start that answers an authorization request with no usable interaction takes the
    // sign-in Flow of that request's app (the start checked an interaction it named answers it).
    let flowRefs: { methodProfileRef: string; sessionProfileRef: string } | null = null;
    // The live interaction whose Flow holds the sign-in: the session is recorded as made in it.
    let flowInteractionId: string | null = null;
    // A re-authentication keeps its own policy for which IdP may prove it (checked above), but its
    // session still follows the Flow it ran in, and is recorded as made in it.
    if (attemptInteractionId || flowChallengeId) {
      try {
        const resolved = await resolveSignInFlowProfileRefs(
          env,
          await resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-flow-profiles', { tenantId }),
          tenantId,
          { interactionId: attemptInteractionId, challengeId: flowChallengeId }
        );
        flowRefs = resolved.refs;
        flowInteractionId = resolved.interactionId;
        if (!reauthentication && flowRefs.methodProfileRef !== 'default' && usageKey) {
          const profile = await readAuthenticationProfile(env, tenantId, flowRefs.methodProfileRef);
          // The id the login screen lists this IdP under (`saml:<id>`, or `saml-federation:<id>`
          // for one picked from a federation source), which is what a method profile names.
          const handle = normalizeMethodHandle(usageKey.ids[0] ?? `saml:${usageKey.providerId}`);
          // Each use as the Flow takes it, on top of the tenant's switches: what the sign-in then
          // does (sign in to an existing account, create one) is held to both.
          usagePolicy = {
            loginEnabled: usagePolicy.loginEnabled && profileAllowsHandle(profile, handle, 'login'),
            signupEnabled:
              usagePolicy.signupEnabled && profileAllowsHandle(profile, handle, 'signup'),
          };
          const allowed =
            usagePolicy.loginEnabled || (validatedRequest !== null && usagePolicy.signupEnabled);
          if (!allowed) {
            log.warn('SAML sign-in refused: the sign-in Flow does not take this IdP', { issuer });
            return recordFailure(
              createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED),
              'method_disabled'
            );
          }
        }
      } catch (error) {
        log.warn('SAML sign-in Flow could not be read; refusing the sign-in', {}, error as Error);
        return recordFailure(samlUsageUnavailableResponse(c), 'service_unavailable');
      }
    }

    const assertionUse = await checkAndRecordBearerAssertionUse(
      env,
      tenantId,
      issuer,
      assertion.id,
      assertion.subjectConfirmationData.notOnOrAfter
    );
    if (assertionUse !== 'first_use') {
      // The same refusal either way; the record tells a replay from a check that could not be made.
      return recordFailure(
        createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE),
        assertionUse === 'replayed' ? 'replay_detected' : 'service_unavailable'
      );
    }

    const authnContextClassRef = assertion.authnStatement?.authnContext?.authnContextClassRef;
    const authnContextError = validateAuthnContextPolicy(idpConfig, authnContextClassRef);
    if (authnContextError) {
      log.warn('AuthnContext policy rejected SAML assertion', {
        issuer,
        authnContextClassRef: authnContextClassRef || 'missing',
      });
      return recordFailure(
        createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE),
        'assurance_not_met'
      );
    }

    // Extract user information from assertion through the configured Field Mapping Set.
    const userInfo = await extractUserInfo(env, tenantId, spEntityId, assertion, idpConfig);

    // Resolve the federated identity before applying any future attribute mapping. An invitation
    // the sign-in started from creates an account only for the email it names.
    const invitationRequirement = unsettledInvitation
      ? await externalSignupInvitationRequirement(
          env,
          await samlInvitationDatabase(env, tenantId),
          {
            tenantId,
            inviteId: unsettledInvitation.inviteId,
          }
        )
      : null;
    // A tenant in lite mode (or whose mode cannot be read) creates an account only for a sign-in
    // begun at a lite start: its grant was made after a proof that also met the sign-up
    // requirement. A sign-in begun before the tenant switched creates none.
    const signupAllowed =
      usagePolicy.signupEnabled &&
      (await samlSignInMayCreateAccount(env, tenantId, lite.returnUrl));
    const identityResolution = await findOrCreateUser(
      env,
      userInfo,
      idpConfig,
      tenantId,
      signupAllowed,
      invitationRequirement,
      // A re-authentication has its own switch; any other sign-in to an existing account needs
      // the sign-in one.
      reauthentication !== undefined || usagePolicy.loginEnabled
    );
    const userId = identityResolution.userId;
    attemptUserId = userId;
    // The reserved use goes to the account created here, before its session is made.
    if (
      unsettledInvitation &&
      identityResolution.action === 'jit_create' &&
      identityResolution.accountCoreDb
    ) {
      const invitation = unsettledInvitation;
      unsettledInvitation = null;
      await applyExternalSignupInvitation(
        () => samlInvitationDatabase(env, tenantId),
        identityResolution.accountCoreDb,
        log,
        { ...invitation, tenantId, userId }
      );
    }

    // A sign-in that answers a re-authentication needs the IdP to show a new login made after
    // Authrim asked for one (ForceAuthn): its AuthnInstant, within the usual clock skew.
    let reauthProvenAt: number | undefined;
    if (reauthentication) {
      const proven = await provenSPReauthentication(
        env,
        tenantId,
        reauthentication,
        assertion.authnStatement?.authnInstant
      );
      if (proven === null) {
        log.warn('SAML re-authentication was not shown to be a new login', {
          issuer,
          authnInstantPresent: Boolean(assertion.authnStatement?.authnInstant),
        });
        return recordFailure(
          createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE),
          'assurance_not_met'
        );
      }
      reauthProvenAt = proven;
    }

    // Create session (session.default_ttl: SAML sign-in has no lifetime setting of its own), as
    // the session profile of the Flow the start checked sets it.
    const profiled = await resolveProfiledSessionTtl(
      env,
      tenantId,
      'default',
      flowRefs?.sessionProfileRef ?? 'default'
    );
    const sessionTtl = profiled.ttl;
    const sessionId = await createSession(
      env,
      userId,
      tenantId,
      sessionTtl.seconds,
      authnContextClassRef,
      reauthProvenAt,
      {
        // The Flow interaction it was made in (see ar-auth login-runtime-flow).
        ...(flowInteractionId ? { runtime_interaction_id: flowInteractionId } : {}),
        ...profiled.snapshot,
      }
    );

    // Publish SAML authentication success event (non-blocking)
    publishEvent(c, {
      type: AUTH_EVENTS.SAML_SUCCEEDED,
      tenantId,
      data: {
        userId,
        method: 'saml',
        clientId: 'saml-sp', // SAML SP acts as the client
        sessionId,
      } satisfies AuthEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish auth.saml.succeeded event', {}, err as Error);
    });

    // Publish session created event (non-blocking)
    publishEvent(c, {
      type: SESSION_EVENTS.USER_CREATED,
      tenantId,
      data: {
        sessionId,
        userId,
        ttlSeconds: sessionTtl.seconds,
      } satisfies SessionEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish session.user.created event', {}, err as Error);
    });

    // Write audit log for SAML login (non-blocking)
    const ipAddress =
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown';
    const userAgent = c.req.header('User-Agent') || 'unknown';

    // Schedule audit log with waitUntil to ensure it completes after response
    const auditPromise = createAuditLog(env, {
      tenantId,
      userId,
      action: 'user.login',
      resource: 'session',
      resourceId: sessionId,
      ipAddress,
      userAgent,
      metadata: JSON.stringify({
        method: 'saml',
        idp_entity_id: issuer,
        authn_context_class_ref: authnContextClassRef,
        federated_identity_resolution: identityResolution.action,
        linked_identity_id: identityResolution.linkedIdentityId,
      }),
      severity: 'info',
    }).catch((err: unknown) => {
      log.error('Failed to create audit log for SAML login', {}, err as Error);
    });
    c.executionCtx?.waitUntil(auditPromise);

    // Determine redirect URL
    let returnUrl = validatedRequest?.relayState || resolveSafeReturnUrl(env, tenantId, relayState);
    if (!returnUrl) {
      const uiConfig = await getUIConfig(env, tenantId);
      returnUrl = uiConfig?.baseUrl ? `${uiConfig.baseUrl}/` : `${buildIssuerUrl(env, tenantId)}/`;
    }

    const handoffResponse = await createSessionHandoffResponse(
      c,
      tenantId,
      sessionId,
      userId,
      returnUrl,
      // Redeeming a sign-in's artifact checks the IdP's sign-in switch again (either switch for
      // an account this sign-in created).
      reauthentication ? null : usageKey,
      identityResolution.action === 'jit_create',
      lite.returnUrl,
      validatedRequest?.context?.liteClientId ?? null
    );
    // A lite sign-in returns only by its handoff (the lite callback finalizes it): never by a
    // session cookie set here.
    if (lite.returnUrl && !handoffResponse) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    if (handoffResponse) {
      if (inResponseTo) {
        handoffResponse.headers.append(
          'Set-Cookie',
          buildSAMLRequestBindingClearCookie(inResponseTo)
        );
      }
      return handoffResponse;
    }

    // Set session cookie and redirect
    const headers = new Headers({ Location: returnUrl });
    headers.append('Set-Cookie', buildSessionCookie(sessionId, sessionTtl.seconds));
    if (inResponseTo) {
      headers.append('Set-Cookie', buildSAMLRequestBindingClearCookie(inResponseTo));
    }
    return new Response(null, {
      status: 302,
      headers,
    });
  } catch (error) {
    log.error('ACS Error', {}, error as Error);
    recordFailure(undefined, samlSignInAttemptReason(error));

    if (error instanceof SamlProvisioningError) {
      scheduleSAMLIdentityResolutionFailureAudit(c, tenantId, auditProviderId, error);
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field:
            error.reason === 'custom_claim_validation_failed'
              ? 'custom_claims'
              : 'federated_identity',
          reason: error.message,
        },
        extensions: error.missingRequiredFields
          ? {
              missing_required_fields: error.missingRequiredFields.map((field) => ({
                field_key: field.fieldKey,
                label: field.label,
                field_type: field.fieldType,
              })),
            }
          : undefined,
      });
    }

    if (error instanceof SamlRegistrationBlockedError) {
      log.warn('SAML sign-up refused: re-registration of a deleted account is blocked', {
        issuer: auditProviderId,
      });
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED);
    }

    if (error instanceof SamlSignupDisabledError) {
      log.warn('SAML sign-up refused: the tenant turned sign-up off for this IdP', {
        issuer: auditProviderId,
      });
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED);
    }

    if (error instanceof SamlLoginDisabledError) {
      log.warn('SAML sign-in refused: the tenant turned sign-in off for this IdP', {
        issuer: auditProviderId,
      });
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_FEATURE_DISABLED);
    }

    if (error instanceof SamlAttributeMappingError) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'identity_mapping',
          reason: error.message,
        },
      });
    }

    if (error instanceof SAMLRelayStateTooLargeError) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'RelayState', reason: error.message },
      });
    }

    // Publish SAML authentication failure event (non-blocking)
    const failureTenantId = resolveSAMLTenantIdFromContext(c);
    publishEvent(c, {
      type: AUTH_EVENTS.SAML_FAILED,
      tenantId: failureTenantId,
      data: {
        method: 'saml',
        clientId: 'saml-sp',
        errorCode: error instanceof Error ? error.message : 'unknown_error',
      } satisfies AuthEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish auth.saml.failed event', {}, err as Error);
    });

    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  } finally {
    if (unsettledInvitation) {
      await releaseExternalSignupInvitation(() => samlInvitationDatabase(env, tenantId), log, {
        ...unsettledInvitation,
        tenantId,
      });
    }
  }
}

/** Why a failed SAML sign-in failed, in the attempt records' closed vocabulary. */
function samlSignInAttemptReason(error: unknown): SignInAttemptReasonCode {
  if (error instanceof SamlRegistrationBlockedError || error instanceof SamlSignupDisabledError) {
    return 'signup_disabled';
  }
  if (error instanceof SamlLoginDisabledError) return 'method_disabled';
  if (error instanceof SamlProvisioningError || error instanceof SamlAttributeMappingError) {
    return 'provisioning_failed';
  }
  return 'service_unavailable';
}

/** Where invitations and their reservations are kept: the tenant metadata database. */
function samlInvitationDatabase(env: Env, tenantId: string) {
  return resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-invitation', { tenantId });
}

function scheduleSAMLIdentityResolutionFailureAudit(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  providerId: string,
  error: SamlProvisioningError
): void {
  const auditPromise = createAuditLog(c.env, {
    tenantId,
    userId: 'saml-sp',
    action: 'saml.identity_resolution.failed',
    resource: 'linked_identity',
    resourceId: providerId,
    ipAddress:
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown',
    userAgent: c.req.header('User-Agent') || 'unknown',
    metadata: JSON.stringify({
      protocol: 'saml',
      failure_reason: error.reason,
      ...sanitizeSAMLIdentityResolutionAuditDetails(error.auditDetails),
    }),
    severity: 'warning',
  }).catch((auditError: unknown) => {
    getLogger(c)
      .module('SAML-SP')
      .error(
        'Failed to create SAML identity resolution failure audit',
        { reason: error.reason },
        auditError as Error
      );
  });

  c.executionCtx?.waitUntil(auditPromise);
}

function sanitizeSAMLIdentityResolutionAuditDetails(
  details: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!details) {
    return {};
  }

  const allowedKeys = new Set(['linked_identity_id', 'policy']);
  return Object.fromEntries(Object.entries(details).filter(([key]) => allowedKeys.has(key)));
}

async function createSessionHandoffResponse(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  sessionId: string,
  userId: string,
  returnUrl: string,
  usageKey: { providerId: string; ids: string[] } | null,
  /** Whether the sign-in created the account (a sign-up): its redemption takes either switch. */
  createdAccount: boolean,
  /** A lite sign-in's return: the handoff goes there, the same origin or not. */
  liteReturn: string | null = null,
  /** A lite sign-in's client (its grant's): its handoff is finalized only for it. */
  liteClientId: string | null = null
): Promise<Response | null> {
  const env = c.env;
  if (liteReturn) {
    returnUrl = liteReturn;
  } else if (!shouldUseSessionHandoff(env, getRequestUrl(c), returnUrl)) {
    return null;
  }

  const token = createHandoffToken();
  const state = createHandoffToken();
  // A lite handoff names its grant's client, always (finalizing checks it); none, nothing.
  if (liteReturn && !liteClientId) return null;
  const clientId = liteReturn ? liteClientId : resolveLoginUiClientId(env);
  const returnOrigin = getUrlOrigin(returnUrl);

  try {
    const handoffStore = await getChallengeStoreByChallengeId(env, token, tenantId);
    const metadata: Record<string, unknown> = {
      state,
      aud: SAML_SP_HANDOFF_AUDIENCE,
      created_at: Date.now(),
      source: 'saml_sp',
      return_url: returnUrl,
      origin: returnOrigin,
    };
    if (clientId) {
      metadata.client_id = clientId;
    }
    if (usageKey) {
      metadata.external_provider_usage_key = usageKey;
      if (createdAccount) metadata.external_provider_usage = 'signup';
    }

    await handoffStore.storeChallengeRpc({
      id: `handoff:${token}`,
      tenantId,
      type: 'handoff',
      userId,
      challenge: sessionId,
      ttl: SESSION_HANDOFF_TTL_SECONDS,
      metadata,
    });
  } catch (error) {
    getLogger(c)
      .module('SAML-SP')
      .warn('CHALLENGE_STORE is unavailable for session handoff', {}, error as Error);
    return null;
  }

  // A lite return is the lite callback itself (its transaction and grant in its query).
  const callbackUrl = liteReturn ? new URL(liteReturn) : new URL('/callback', returnUrl);
  callbackUrl.searchParams.set('handoff_token', token);
  callbackUrl.searchParams.set('state', state);
  if (!liteReturn) callbackUrl.searchParams.set('return_url', returnUrl);

  return new Response(null, {
    status: 302,
    headers: {
      Location: callbackUrl.toString(),
      ...NO_STORE_HEADERS,
    },
  });
}

function shouldUseSessionHandoff(env: Env, requestUrl: string, returnUrl: string): boolean {
  const requestOrigin = getUrlOrigin(requestUrl);
  const returnOrigin = getUrlOrigin(returnUrl);
  const uiOrigin = getUrlOrigin((env as unknown as Record<string, unknown>).UI_URL);

  return Boolean(
    requestOrigin &&
    returnOrigin &&
    uiOrigin &&
    requestOrigin !== returnOrigin &&
    returnOrigin === uiOrigin
  );
}

function buildSessionCookie(sessionId: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function createHandoffToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function resolveLoginUiClientId(env: Env): string | undefined {
  const candidates = [
    (env as unknown as Record<string, unknown>).LOGIN_UI_CLIENT_ID,
    (env as unknown as Record<string, unknown>).PUBLIC_LOGIN_UI_CLIENT_ID,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function getRequestUrl(c: Context<{ Bindings: Env }>): string {
  return typeof c.req.url === 'string'
    ? c.req.url
    : buildIssuerUrl(c.env, resolveSAMLTenantIdFromContext(c));
}

function getUrlOrigin(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function resolveSafeReturnUrl(env: Env, tenantId: string, value: string | null): string | null {
  if (!value) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }

  const issuerOrigin = getUrlOrigin(buildIssuerUrl(env, tenantId));
  const uiOrigin = getUrlOrigin((env as unknown as Record<string, unknown>).UI_URL);
  const allowedOrigins = new Set(
    [issuerOrigin, uiOrigin].filter((origin): origin is string => Boolean(origin))
  );

  return allowedOrigins.has(url.origin) ? url.toString() : null;
}

interface ParsedResponse {
  responseId: string;
  issuer: string;
  inResponseTo?: string;
  assertion: ParsedSAMLAssertion;
}

interface ParsedSAMLAssertion extends SAMLAssertion {
  subjectConfirmationData: {
    notOnOrAfter: string;
    inResponseTo?: string;
  };
}

/**
 * Parse and validate SAML Response
 */
function parseAndValidateResponse(
  xml: string,
  issuerUrl: string,
  spEntityId: string
): ParsedResponse {
  const doc = parseSAMLXml(xml);

  const responseElement = doc.documentElement;
  if (
    !responseElement ||
    responseElement.namespaceURI !== SAML_NAMESPACES.SAML2P ||
    responseElement.localName !== 'Response'
  ) {
    throw new Error('Invalid SAML Response: root element must be Response');
  }

  const responseId = getAttribute(responseElement, 'ID');
  if (!responseId) {
    throw new Error('Invalid SAML Response: missing Response ID');
  }

  // Check Destination
  const destination = getAttribute(responseElement, 'Destination');
  if (destination) {
    const expectedDestination = `${issuerUrl}/saml/sp/acs`;
    if (destination !== expectedDestination) {
      // SECURITY: Do not expose endpoint URLs in error message
      throw new Error('Invalid Destination in SAML Response');
    }
  }

  // Get InResponseTo
  const inResponseTo = getAttribute(responseElement, 'InResponseTo') || undefined;

  // Check Status
  const statusElement = findDirectChildElement(responseElement, SAML_NAMESPACES.SAML2P, 'Status');
  if (!statusElement) {
    throw new Error('Invalid SAML Response: missing Status element');
  }

  const statusCodeElement = findDirectChildElement(
    statusElement,
    SAML_NAMESPACES.SAML2P,
    'StatusCode'
  );
  if (!statusCodeElement) {
    throw new Error('Invalid SAML Response: missing StatusCode element');
  }
  const statusCode = getAttribute(statusCodeElement, 'Value');

  if (statusCode !== STATUS_CODES.SUCCESS) {
    const statusMessage = getTextContent(
      findDirectChildElement(statusElement, SAML_NAMESPACES.SAML2P, 'StatusMessage')
    );
    throw new Error(
      `SAML authentication failed: ${statusCode} - ${statusMessage || 'Unknown error'}`
    );
  }

  // Get Issuer
  const issuerElement = findDirectChildElement(responseElement, SAML_NAMESPACES.SAML2, 'Issuer');
  const issuer = getTextContent(issuerElement);
  if (!issuer) {
    throw new Error('Invalid SAML Response: missing Issuer');
  }

  const assertionElements = findDirectChildElements(
    responseElement,
    SAML_NAMESPACES.SAML2,
    'Assertion'
  );
  const encryptedAssertionElements = findDirectChildElements(
    responseElement,
    SAML_NAMESPACES.SAML2,
    'EncryptedAssertion'
  );
  if (encryptedAssertionElements.length > 0) {
    throw new Error('EncryptedAssertion is not supported by this SAML SP ACS endpoint');
  }
  if (assertionElements.length !== 1) {
    throw new Error('Invalid SAML Response: expected exactly one Assertion');
  }

  // Parse Assertion (pass inResponseTo for SubjectConfirmationData validation)
  const assertion = parseAssertion(assertionElements[0], issuerUrl, spEntityId, inResponseTo);
  if (!assertion.issuer || assertion.issuer !== issuer) {
    throw new Error('Invalid SAML Response: Assertion Issuer does not match Response Issuer');
  }

  return { responseId, issuer, inResponseTo, assertion };
}

/**
 * Parse SAML Assertion
 *
 * @param assertionElement - The Assertion XML element
 * @param env - Environment bindings
 * @param inResponseTo - The InResponseTo attribute from the Response (for SubjectConfirmationData validation)
 */
function parseAssertion(
  assertionElement: Element,
  issuerUrl: string,
  spEntityId: string,
  inResponseTo?: string
): ParsedSAMLAssertion {
  const id = getAttribute(assertionElement, 'ID') || '';
  if (!id) {
    throw new Error('Invalid Assertion: missing ID');
  }
  const issueInstant = getAttribute(assertionElement, 'IssueInstant') || '';

  // Get Issuer
  const issuerElement = findDirectChildElement(assertionElement, SAML_NAMESPACES.SAML2, 'Issuer');
  const issuer = getTextContent(issuerElement) || '';

  // Parse Subject
  const subjectElement = findDirectChildElement(assertionElement, SAML_NAMESPACES.SAML2, 'Subject');
  if (!subjectElement) {
    throw new Error('Invalid Assertion: missing Subject');
  }

  const nameIdElement = findDirectChildElement(subjectElement, SAML_NAMESPACES.SAML2, 'NameID');
  if (!nameIdElement) {
    throw new Error('Invalid Assertion: missing NameID');
  }

  const nameId = getTextContent(nameIdElement) || '';
  const nameIdFormat =
    getAttribute(nameIdElement, 'Format') ||
    'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified';

  // Validate SubjectConfirmation (SAML 2.0 Profiles 4.1.4.2)
  const expectedAcsUrl = `${issuerUrl}/saml/sp/acs`;
  const subjectConfirmationData = validateSubjectConfirmation(
    subjectElement,
    expectedAcsUrl,
    inResponseTo
  );

  // Parse Conditions
  const conditionsElement = findDirectChildElement(
    assertionElement,
    SAML_NAMESPACES.SAML2,
    'Conditions'
  );
  let conditions: SAMLAssertion['conditions'];

  if (!conditionsElement) {
    throw new Error('Invalid Assertion: missing Conditions');
  } else {
    const notBefore = getAttribute(conditionsElement, 'NotBefore');
    const notOnOrAfter = getAttribute(conditionsElement, 'NotOnOrAfter');

    // Validate time conditions
    const now = Date.now();
    const clockSkewMs = DEFAULTS.CLOCK_SKEW_SECONDS * 1000;

    if (notBefore) {
      const notBeforeTime = parseSAMLDateTimeMs(notBefore, 'Conditions NotBefore');
      if (now < notBeforeTime - clockSkewMs) {
        throw new Error('Assertion is not yet valid (NotBefore)');
      }
    }

    if (notOnOrAfter) {
      const notOnOrAfterTime = parseSAMLDateTimeMs(notOnOrAfter, 'Conditions NotOnOrAfter');
      if (now > notOnOrAfterTime + clockSkewMs) {
        throw new Error('Assertion has expired (NotOnOrAfter)');
      }
    }

    // Get Audience from direct AudienceRestriction children.
    const audienceRestrictionElements = findDirectChildElements(
      conditionsElement,
      SAML_NAMESPACES.SAML2,
      'AudienceRestriction'
    );
    const audienceGroups = audienceRestrictionElements.map((audienceRestriction) =>
      findDirectChildElements(audienceRestriction, SAML_NAMESPACES.SAML2, 'Audience')
        .map((audience) => getTextContent(audience) || '')
        .filter(Boolean)
    );
    const audiences = audienceGroups.flat();

    // Audience values within one restriction are alternatives (OR), while separate
    // AudienceRestriction elements are cumulative (AND).
    const expectedAudience = spEntityId;
    if (
      audienceGroups.length === 0 ||
      audienceGroups.some((group) => !group.includes(expectedAudience))
    ) {
      // SECURITY: Do not expose endpoint URLs in error message
      throw new Error('Invalid Audience in SAML Assertion');
    }

    // Check OneTimeUse condition (SAML 2.0 Core 2.5.1.5)
    const oneTimeUseElement = findDirectChildElement(
      conditionsElement,
      SAML_NAMESPACES.SAML2,
      'OneTimeUse'
    );
    const oneTimeUse = oneTimeUseElement !== null;

    // Check ProxyRestriction condition (SAML 2.0 Core 2.5.1.6)
    const proxyRestrictionElement = findDirectChildElement(
      conditionsElement,
      SAML_NAMESPACES.SAML2,
      'ProxyRestriction'
    );
    let proxyRestriction: number | undefined;
    if (proxyRestrictionElement) {
      const countStr = getAttribute(proxyRestrictionElement, 'Count');
      if (countStr !== null) {
        proxyRestriction = parseInt(countStr, 10);
      }
    }

    conditions = {
      notBefore: notBefore || undefined,
      notOnOrAfter: notOnOrAfter || undefined,
      audienceRestriction: audiences.length > 0 ? audiences : undefined,
      oneTimeUse: oneTimeUse || undefined,
      proxyRestriction,
    };
  }

  // Parse AuthnStatement
  const authnStatementElement = findDirectChildElement(
    assertionElement,
    SAML_NAMESPACES.SAML2,
    'AuthnStatement'
  );
  let authnStatement: SAMLAssertion['authnStatement'];

  if (authnStatementElement) {
    const authnContextElement = findDirectChildElement(
      authnStatementElement,
      SAML_NAMESPACES.SAML2,
      'AuthnContext'
    );
    const authnContextClassRefElement = authnContextElement
      ? findDirectChildElement(authnContextElement, SAML_NAMESPACES.SAML2, 'AuthnContextClassRef')
      : null;

    authnStatement = {
      authnInstant: getAttribute(authnStatementElement, 'AuthnInstant') || '',
      sessionIndex: getAttribute(authnStatementElement, 'SessionIndex') || undefined,
      sessionNotOnOrAfter: getAttribute(authnStatementElement, 'SessionNotOnOrAfter') || undefined,
      authnContext: {
        authnContextClassRef: getTextContent(authnContextClassRefElement) || '',
      },
    };
  }

  // Parse Attributes
  const attributeStatementElement = findDirectChildElement(
    assertionElement,
    SAML_NAMESPACES.SAML2,
    'AttributeStatement'
  );
  const attributeStatement: SAMLAssertion['attributeStatement'] = [];

  if (attributeStatementElement) {
    const attributeElements = findDirectChildElements(
      attributeStatementElement,
      SAML_NAMESPACES.SAML2,
      'Attribute'
    );

    for (const attrEl of attributeElements) {
      const name = getAttribute(attrEl, 'Name') || '';
      const nameFormat = getAttribute(attrEl, 'NameFormat') || undefined;
      const friendlyName = getAttribute(attrEl, 'FriendlyName') || undefined;

      const valueElements = findDirectChildElements(
        attrEl,
        SAML_NAMESPACES.SAML2,
        'AttributeValue'
      );
      const values = valueElements.map((el) => getTextContent(el) || '').filter(Boolean);

      attributeStatement.push({ name, nameFormat, friendlyName, values });
    }
  }

  return {
    id,
    issueInstant,
    issuer,
    subject: {
      nameId,
      nameIdFormat: nameIdFormat as SAMLAssertion['subject']['nameIdFormat'],
    },
    subjectConfirmationData,
    conditions,
    authnStatement,
    attributeStatement: attributeStatement.length > 0 ? attributeStatement : undefined,
  };
}

// SubjectConfirmation method constants
const SUBJECT_CONFIRMATION_METHODS = {
  BEARER: 'urn:oasis:names:tc:SAML:2.0:cm:bearer',
  HOLDER_OF_KEY: 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key',
  SENDER_VOUCHES: 'urn:oasis:names:tc:SAML:2.0:cm:sender-vouches',
} as const;

/**
 * Validate SubjectConfirmation per SAML 2.0 Profiles Section 4.1.4.2
 *
 * For bearer assertions in Web Browser SSO Profile:
 * - SubjectConfirmation MUST be present with Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"
 * - SubjectConfirmationData MUST be present
 * - SubjectConfirmationData/@Recipient MUST match the ACS URL
 * - SubjectConfirmationData/@NotOnOrAfter MUST be present and not expired
 * - SubjectConfirmationData/@InResponseTo MUST match AuthnRequest ID (if present)
 *
 * @param subjectElement - The Subject element from the assertion
 * @param expectedAcsUrl - The expected ACS URL for Recipient validation
 * @param expectedInResponseTo - The expected AuthnRequest ID for InResponseTo validation (optional for IdP-initiated)
 * @throws Error if validation fails
 */
function validateSubjectConfirmation(
  subjectElement: Element,
  expectedAcsUrl: string,
  expectedInResponseTo?: string
): ParsedSAMLAssertion['subjectConfirmationData'] {
  // Find SubjectConfirmation element
  const subjectConfirmationElement = findDirectChildElement(
    subjectElement,
    SAML_NAMESPACES.SAML2,
    'SubjectConfirmation'
  );

  if (!subjectConfirmationElement) {
    throw new Error('Invalid Assertion: missing SubjectConfirmation');
  }

  // Validate Method attribute
  const method = getAttribute(subjectConfirmationElement, 'Method');

  if (!method) {
    throw new Error('Invalid Assertion: SubjectConfirmation missing Method attribute');
  }

  // For browser SSO, only bearer method is acceptable
  if (method !== SUBJECT_CONFIRMATION_METHODS.BEARER) {
    if (method === SUBJECT_CONFIRMATION_METHODS.HOLDER_OF_KEY) {
      throw new Error('SubjectConfirmation method holder-of-key not supported for browser SSO');
    }
    if (method === SUBJECT_CONFIRMATION_METHODS.SENDER_VOUCHES) {
      throw new Error('SubjectConfirmation method sender-vouches not supported for browser SSO');
    }
    throw new Error(`SubjectConfirmation method not supported: ${method}`);
  }

  // For bearer method, SubjectConfirmationData is required
  const subjectConfirmationDataElement = findDirectChildElement(
    subjectConfirmationElement,
    SAML_NAMESPACES.SAML2,
    'SubjectConfirmationData'
  );

  if (!subjectConfirmationDataElement) {
    throw new Error(
      'Invalid Assertion: bearer SubjectConfirmation missing SubjectConfirmationData'
    );
  }

  // Validate Recipient attribute
  const recipient = getAttribute(subjectConfirmationDataElement, 'Recipient');

  if (!recipient) {
    throw new Error('Invalid Assertion: SubjectConfirmationData missing Recipient attribute');
  }

  if (recipient !== expectedAcsUrl) {
    throw new Error(
      `Invalid SubjectConfirmationData Recipient: expected ${expectedAcsUrl}, got ${recipient}`
    );
  }

  // Validate NotOnOrAfter attribute
  const notOnOrAfter = getAttribute(subjectConfirmationDataElement, 'NotOnOrAfter');

  if (!notOnOrAfter) {
    throw new Error('Invalid Assertion: SubjectConfirmationData missing NotOnOrAfter attribute');
  }

  const notOnOrAfterTime = parseSAMLDateTimeMs(
    notOnOrAfter,
    'SubjectConfirmationData NotOnOrAfter'
  );
  const now = Date.now();
  const clockSkewMs = DEFAULTS.CLOCK_SKEW_SECONDS * 1000;

  if (now > notOnOrAfterTime + clockSkewMs) {
    throw new Error('SubjectConfirmationData has expired (NotOnOrAfter)');
  }

  // Validate InResponseTo attribute if present
  // Per SAML 2.0 Profiles 4.1.4.2: If Response is in response to an AuthnRequest,
  // InResponseTo MUST match the AuthnRequest ID
  const subjectConfirmationInResponseTo = getAttribute(
    subjectConfirmationDataElement,
    'InResponseTo'
  );

  if (subjectConfirmationInResponseTo) {
    // SubjectConfirmationData has InResponseTo - validate it matches the expected value
    if (expectedInResponseTo && subjectConfirmationInResponseTo !== expectedInResponseTo) {
      throw new Error(
        `SubjectConfirmationData InResponseTo mismatch: expected ${expectedInResponseTo}, got ${subjectConfirmationInResponseTo}`
      );
    }
    // If no expectedInResponseTo provided (IdP-initiated), any value is a mismatch
    // since there was no AuthnRequest to match against
    if (!expectedInResponseTo) {
      const log = createLogger().module('SAML-SP-ACS');
      log.warn(
        'SubjectConfirmationData contains InResponseTo but this appears to be IdP-initiated SSO',
        { inResponseTo: subjectConfirmationInResponseTo }
      );
      // For compatibility, we log a warning but don't reject
      // Strict mode can be enabled via SAML_STRICT_INRESPONSETO
    }
  }

  return {
    notOnOrAfter,
    inResponseTo: subjectConfirmationInResponseTo || undefined,
  };
}

/**
 * Check and record a bearer assertion ID to prevent replay: `first_use` when it is recorded now,
 * `replayed` when it was used before, `unavailable` when the check could not be made (both of
 * the latter refuse the assertion).
 */
async function checkAndRecordBearerAssertionUse(
  env: Env,
  tenantId: string,
  idpEntityId: string,
  assertionId: string,
  notOnOrAfter?: string
): Promise<'first_use' | 'replayed' | 'unavailable'> {
  try {
    const assertionExpiresAt = notOnOrAfter
      ? parseSAMLDateTimeMs(notOnOrAfter, 'SubjectConfirmationData NotOnOrAfter') +
        DEFAULTS.CLOCK_SKEW_SECONDS * 1000
      : Date.now() + 5 * 60 * 1000;
    const storeId = env.SAML_REQUEST_STORE.idFromName(
      buildSAMLRequestStoreInstanceName(tenantId, 'sp', idpEntityId)
    );
    const store = env.SAML_REQUEST_STORE.get(storeId);
    const response = await store.fetch('https://saml-request-store/assertion/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assertionId, expiresAt: assertionExpiresAt }),
    });

    if (response.status === 409) {
      createLogger().module('SAML-SP-ACS').warn('Bearer assertion already used', { assertionId });
      return 'replayed';
    }
    return response.ok ? 'first_use' : 'unavailable';
  } catch (error) {
    createLogger()
      .module('SAML-SP-ACS')
      .error('Bearer assertion replay validation unavailable', { assertionId }, error as Error);
    return 'unavailable';
  }
}

/**
 * Get strict InResponseTo setting from KV → ENV → default
 * When enabled, InResponseTo MUST match a stored AuthnRequest ID
 */
async function getStrictInResponseToSetting(env: Env): Promise<boolean> {
  try {
    // Check KV first (if available)
    if (env.AUTHRIM_CONFIG) {
      const kvValue = await env.AUTHRIM_CONFIG.get('SAML_STRICT_INRESPONSETO');
      if (kvValue !== null) {
        return kvValue.toLowerCase() === 'true';
      }
    }
  } catch {
    // KV not available, continue to ENV
  }

  // Check environment variable
  const envValue = (env as unknown as Record<string, unknown>).SAML_STRICT_INRESPONSETO;
  if (typeof envValue === 'string') {
    return envValue.toLowerCase() === 'true';
  }

  // Return the secure default. IdP-initiated SSO requires an explicit compatibility opt-out.
  return DEFAULTS.STRICT_INRESPONSETO;
}

/**
 * Consume InResponseTo against stored request
 */
async function consumeInResponseTo(
  env: Env,
  tenantId: string,
  inResponseTo: string,
  issuer: string,
  /** Only a lite start's request (any other is left unconsumed). */
  options: { onlyLite?: boolean } = {}
): Promise<SAMLRequestData | null> {
  try {
    const samlRequestStoreId = env.SAML_REQUEST_STORE.idFromName(
      buildSAMLRequestStoreInstanceName(tenantId, 'sp', issuer)
    );
    const samlRequestStore = env.SAML_REQUEST_STORE.get(samlRequestStoreId);

    const response = await samlRequestStore.fetch(
      `https://saml-request-store/consume/${inResponseTo}${options.onlyLite ? '?only=lite' : ''}`,
      {
        method: 'POST',
      }
    );

    if (!response.ok) {
      return null;
    }
    return await response.json<SAMLRequestData>();
  } catch {
    return null;
  }
}

function validateSAMLResponseSignature(
  xml: string,
  idpConfig: SAMLIdPConfig,
  responseId: string,
  assertionId: string
): VerifiedXmlReference[] {
  const certificates = Array.from(
    new Set([idpConfig.certificate, ...(idpConfig.certificates ?? [])].filter(Boolean))
  );
  if (certificates.length === 0) {
    throw new Error('IdP certificate is required to verify SAML Response signatures');
  }

  if (!hasSignature(xml)) {
    throw new Error('Signed SAML Response or Assertion is required for configured IdP');
  }

  let verifiedReferences: VerifiedXmlReference[] | undefined;
  let lastError: unknown;
  for (const certificate of certificates) {
    try {
      verifiedReferences = verifyXmlSignatureAndGetReferences(xml, {
        certificateOrKey: certificate,
        strictXswProtection: true,
      });
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!verifiedReferences) {
    throw lastError instanceof Error ? lastError : new Error('SAML signature verification failed');
  }

  if (
    !verifiedReferences.some(
      (reference) => reference.uri === `#${responseId}` || reference.uri === `#${assertionId}`
    )
  ) {
    throw new Error('SAML signature does not cover the processed Response or Assertion');
  }

  return verifiedReferences;
}

function parseVerifiedSAMLResponse(
  preliminary: ParsedResponse,
  verifiedReferences: VerifiedXmlReference[],
  issuerUrl: string,
  spEntityId: string
): ParsedResponse {
  const signedResponse = verifiedReferences.find(
    (reference) => reference.uri === `#${preliminary.responseId}`
  );
  if (signedResponse) {
    return parseAndValidateResponse(signedResponse.xml, issuerUrl, spEntityId);
  }

  const signedAssertion = verifiedReferences.find(
    (reference) => reference.uri === `#${preliminary.assertion.id}`
  );
  if (!signedAssertion) {
    throw new Error('SAML signature does not contain the processed Assertion');
  }

  const doc = parseSAMLXml(signedAssertion.xml);
  const assertionElement = doc.documentElement;
  if (
    !assertionElement ||
    assertionElement.namespaceURI !== SAML_NAMESPACES.SAML2 ||
    assertionElement.localName !== 'Assertion'
  ) {
    throw new Error('Signed SAML reference is not an Assertion');
  }

  const assertion = parseAssertion(
    assertionElement,
    issuerUrl,
    spEntityId,
    preliminary.inResponseTo
  );
  if (assertion.id !== preliminary.assertion.id || assertion.issuer !== preliminary.issuer) {
    throw new Error('Signed Assertion does not match the routed SAML Response');
  }

  return {
    responseId: preliminary.responseId,
    issuer: assertion.issuer,
    inResponseTo: assertion.subjectConfirmationData.inResponseTo,
    assertion,
  };
}

function parseSAMLDateTimeMs(value: string, label: string): number {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) {
    throw new Error(`Invalid SAML dateTime: ${label}`);
  }
  return time;
}

function validateAuthnContextPolicy(
  idpConfig: SAMLIdPConfig,
  authnContextClassRef: string | undefined
): Error | null {
  const rawPolicy: unknown = idpConfig.authnContextPolicy;
  if (rawPolicy === undefined || rawPolicy === null) {
    return null; // No policy configured
  }
  // Fail closed: a stored policy of the wrong shape must not let authentication succeed.
  if (typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
    return new Error('AuthnContext policy is malformed');
  }
  const policy = rawPolicy as { mode?: unknown; allowedClassRefs?: unknown };
  if (policy.mode === 'observe') {
    return null;
  }
  if (policy.mode !== 'require_any') {
    return new Error('AuthnContext policy has an unknown mode');
  }

  const rawRefs = policy.allowedClassRefs ?? [];
  if (!Array.isArray(rawRefs) || rawRefs.some((value) => typeof value !== 'string')) {
    return new Error('AuthnContext policy allowedClassRefs is malformed');
  }
  const allowedClassRefs = (rawRefs as string[]).map((value) => value.trim()).filter(Boolean);
  if (allowedClassRefs.length === 0) {
    // Fail closed: require_any with nothing allowed is a misconfiguration, not "allow all".
    return new Error('AuthnContext policy requires a class reference but allows none');
  }

  if (!authnContextClassRef || !allowedClassRefs.includes(authnContextClassRef)) {
    return new Error('AuthnContextClassRef is not allowed by provider policy');
  }

  return null;
}

interface UserInfo {
  email?: string;
  name?: string;
  nameId: string;
  nameIdFormat: string;
  attributes: Record<string, string[]>;
  customClaims: Record<string, unknown>;
  /** Standard profile claims the field mapping produced (`authrim.profile`), by claim name. */
  profile: Record<string, string>;
}

/** An `authrim.profile` mapping target, as the standard profile claim a login may update. */
const SAML_PROFILE_PATH_TO_CLAIM: Readonly<Record<string, string>> = {
  name: 'name',
  given_name: 'given_name',
  family_name: 'family_name',
  middle_name: 'middle_name',
  nickname: 'nickname',
  profile: 'profile',
  picture: 'picture',
  picture_url: 'picture',
  website: 'website',
  gender: 'gender',
  birthdate: 'birthdate',
  zoneinfo: 'zoneinfo',
  locale: 'locale',
};

type SAMLIdentityResolutionAction = 'existing_link' | 'email_link' | 'jit_create';

interface SAMLIdentityResolution {
  userId: string;
  action: SAMLIdentityResolutionAction;
  linkedIdentityId?: string;
  /** The created account's core database (jit_create), where its assignments are written. */
  accountCoreDb?: DatabaseSource;
}

interface SAMLLinkedIdentityRow {
  id: string;
  user_id: string;
  provider_user_id?: string;
}

type SAMLIdentityResolutionFailureReason =
  | 'linked_identity_inactive_user'
  | 'linked_identity_email_conflict'
  | 'email_linking_disabled'
  | 'email_match_inactive_user'
  | 'email_match_unverified_local_email'
  | 'email_match_provider_subject_conflict'
  | 'jit_disabled'
  | 'jit_policy_invalid'
  | 'missing_email'
  | 'pii_database_unavailable'
  | 'custom_claim_validation_failed'
  | 'account_provisioning_pending'
  | 'account_route_inconsistent'
  | 'linked_identity_subject_conflict'
  | 'invitation_email_mismatch';

class SamlProvisioningError extends Error {
  constructor(
    message: string,
    public readonly reason: SAMLIdentityResolutionFailureReason,
    public readonly missingRequiredFields?: Array<{
      fieldKey: string;
      label: string;
      fieldType: string;
    }>,
    public readonly auditDetails?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SamlProvisioningError';
  }
}

/**
 * The address belongs to an account deleted within the retention period and the tenant blocks
 * re-registration. Answered as sign-up turned off is, without saying the address was deleted.
 */
class SamlRegistrationBlockedError extends Error {
  constructor() {
    super('SAML sign-up refused for this address');
    this.name = 'SamlRegistrationBlockedError';
  }
}

/** The tenant turned sign-up off for the IdP, so a first sign-in cannot create the account. */
class SamlSignupDisabledError extends Error {
  constructor() {
    super('SAML sign-up is turned off for this IdP');
    this.name = 'SamlSignupDisabledError';
  }
}

/**
 * The tenant turned sign-in off for the IdP, so a sign-in (a sign-up's included) that finds an
 * existing account cannot sign in to it.
 */
class SamlLoginDisabledError extends Error {
  constructor() {
    super('SAML sign-in is turned off for this IdP');
    this.name = 'SamlLoginDisabledError';
  }
}

class SamlAttributeMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SamlAttributeMappingError';
  }
}

/**
 * Extract user information from assertion using the configured Field Mapping Set.
 */
export async function extractUserInfo(
  env: Env,
  tenantId: string,
  spEntityId: string,
  assertion: SAMLAssertion,
  idpConfig: SAMLIdPConfig
): Promise<UserInfo> {
  const userInfo: UserInfo = {
    nameId: assertion.subject.nameId,
    nameIdFormat: assertion.subject.nameIdFormat,
    attributes: {},
    customClaims: {},
    profile: {},
  };

  // Build attributes map
  if (assertion.attributeStatement) {
    for (const attr of assertion.attributeStatement) {
      userInfo.attributes[attr.name] = attr.values;
      if (attr.friendlyName) {
        userInfo.attributes[attr.friendlyName] = attr.values;
      }
    }
  }

  const configured = idpConfig.identityMapping;
  if (!configured?.fieldMappingSetId) {
    throw new SamlAttributeMappingError('SAML IdP Field Mapping Set is required');
  }

  const adapter = requireAdminDatabaseAdapter(env, 'saml-sp-identity-mapping');
  const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
    tenantId,
    protocol: 'saml',
    role: 'sp',
    fieldMappingSetId: configured.fieldMappingSetId,
    fieldMappingVersionId: configured.fieldMappingVersionId,
    localEntityId: spEntityId,
    partnerEntityId: idpConfig.entityId,
  });
  if (!binding) {
    throw new SamlAttributeMappingError('SAML IdP Field Mapping Set is not active');
  }

  if (
    configured.inboundContract === 'connection-v1' ||
    binding.activationScope?.inboundContract === 'connection-v1'
  ) {
    if (binding.activationScope?.inboundContract !== 'connection-v1')
      throw new SamlAttributeMappingError('SAML IdP incoming mapping contract is invalid');
    const core = await resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-inbound-targets', {
      tenantId,
    });
    const result = await evaluateInboundMapping({
      env,
      tenantId,
      protocol: 'saml',
      binding,
      sources: buildSAMLInboundSourceValues(assertion),
      targets: inboundProfileTargets(await loadCustomClaimSchemaCatalogEntries(core, tenantId)),
    });
    userInfo.email = result.profile.email;
    userInfo.name = result.profile.name;
    userInfo.profile = result.profile;
    userInfo.customClaims = result.customClaims;
    return userInfo;
  }

  const runtimeResult = await executeTenantMapping(env, tenantId, {
    catalog: binding.catalog,
    graphRules: binding.graphRules,
    sourceValues: buildSAMLInboundSourceValues(assertion),
    edges: binding.edges,
    transforms: binding.transforms,
    validationRules: binding.validationRules,
    resolveValidationValues: (values) =>
      lastWriterMappingValues(
        values.flatMap((value) => {
          const scalar = firstMappedScalar(value.value);
          return scalar === undefined ? [] : [{ ...value, value: scalar }];
        })
      ),
    fieldMappingSet: binding.fieldMappingSet,
    runtimeContext: {
      tenantId,
      localEntityId: spEntityId,
      partnerEntityId: idpConfig.entityId,
      protocol: 'saml',
      role: 'sp',
    },
  });
  if (runtimeResult.status === 'failed') {
    throw new SamlAttributeMappingError(
      `SAML IdP Field Mapping Set failed: ${runtimeResult.reasons.map((item) => item.code).join(', ')}`
    );
  }

  applySAMLInboundMappedValues(userInfo, runtimeResult.values);

  return userInfo;
}

function buildSAMLInboundSourceValues(assertion: SAMLAssertion): SourceValueEnvelope[] {
  const values: SourceValueEnvelope[] = [
    {
      value: assertion.subject.nameId,
      sourceRef: { side: 'source', namespace: 'saml.subject', path: 'nameId' },
      metadata: { sourceType: 'saml' },
    },
    {
      value: assertion.subject.nameIdFormat,
      sourceRef: { side: 'source', namespace: 'saml.subject', path: 'nameIdFormat' },
      metadata: { sourceType: 'saml' },
    },
  ];

  for (const attribute of assertion.attributeStatement ?? []) {
    const value = samlInboundAttributeValue(attribute.values);
    values.push({
      value,
      sourceRef: { side: 'source', namespace: 'saml.attribute', path: attribute.name },
      metadata: {
        sourceType: 'saml',
        samlAttributeName: attribute.name,
        samlNameFormat: attribute.nameFormat,
      },
    });
    if (attribute.friendlyName) {
      values.push({
        value,
        sourceRef: { side: 'source', namespace: 'saml.attribute', path: attribute.friendlyName },
        metadata: {
          sourceType: 'saml',
          samlAttributeName: attribute.name,
          samlNameFormat: attribute.nameFormat,
        },
      });
    }
  }

  return values;
}

function applySAMLInboundMappedValues(userInfo: UserInfo, values: SourceValueEnvelope[]): void {
  for (const mappedValue of values) {
    const value = firstMappedScalar(mappedValue.value);
    if (value === undefined) continue;
    const namespace = mappedValue.sourceRef.namespace;
    const path = mappedValue.sourceRef.path;
    if (namespace === 'authrim.profile' && Object.hasOwn(SAML_PROFILE_PATH_TO_CLAIM, path)) {
      userInfo.profile[SAML_PROFILE_PATH_TO_CLAIM[path]] = value;
    }

    if (path === 'email') {
      userInfo.email = value;
      continue;
    }
    if (path === 'name' || path === 'display_name') {
      userInfo.name = value;
      if (path === 'display_name') userInfo.customClaims.display_name = value;
      continue;
    }
    if (
      namespace === 'authrim.profile' &&
      [
        'email_verified',
        'given_name',
        'family_name',
        'preferred_username',
        'picture_url',
        'locale',
      ].includes(path)
    ) {
      userInfo.customClaims[path] = value;
      continue;
    }
    if (
      namespace === 'authrim.custom_claims' ||
      namespace === 'custom_claims' ||
      namespace === 'authrim.custom_fields' ||
      namespace === 'custom_fields'
    ) {
      userInfo.customClaims[path] = value;
      continue;
    }
    if (path.startsWith('custom_claims.') || path.startsWith('custom_fields.')) {
      userInfo.customClaims[path.slice(path.indexOf('.') + 1)] = value;
    }
  }
}

function firstMappedScalar(value: unknown): string | undefined {
  const firstValue = Array.isArray(value) ? value[0] : value;
  if (firstValue === undefined || firstValue === null) return undefined;
  if (typeof firstValue === 'string') return firstValue;
  if (typeof firstValue === 'number' || typeof firstValue === 'boolean') {
    return String(firstValue);
  }
  return undefined;
}

/**
 * Find existing user or create new one
 */
async function findOrCreateUser(
  env: Env,
  userInfo: UserInfo,
  idpConfig: SAMLIdPConfig,
  tenantId: string,
  signupEnabled: boolean,
  invitation: ExternalSignupInvitationRequirement | null | undefined,
  loginEnabled: boolean
): Promise<SAMLIdentityResolution> {
  const providerId = idpConfig.entityId;
  const providerUserKey = buildSAMLProviderUserKey(userInfo);
  const normalizedEmail = normalizeEmail(userInfo.email);
  const jitEmailLinkingPolicy = resolveJitEmailLinkingPolicy(idpConfig);
  let account = null;
  try {
    account = await resolveAccountDataContextByIdentifier(env, {
      tenantId,
      indexKind: 'external_subject',
      identifier: { issuer: providerId, subject: providerUserKey },
    });
  } catch (error) {
    if (!(error instanceof Error && error.message === 'account_data_route_not_found')) throw error;
  }
  if (!account && normalizedEmail) {
    try {
      account = await resolveAccountDataContextByIdentifier(env, {
        tenantId,
        indexKind: 'email_exact',
        identifier: normalizedEmail,
      });
    } catch (error) {
      if (!(error instanceof Error && error.message === 'account_data_route_not_found'))
        throw error;
    }
  }
  if (!account) {
    if (jitEmailLinkingPolicy === 'disabled') {
      throw new SamlProvisioningError(
        'SAML JIT provisioning is disabled for this IdP',
        'jit_disabled'
      );
    }
    // Creating an account is a sign-up: decided before anything is written.
    if (!signupEnabled) throw new SamlSignupDisabledError();
    // An invitation that names an email creates an account only for that email (a SAML IdP's
    // email is taken as verified, as the account it creates records).
    if (
      externalSignupInvitationEmailCheck(invitation, {
        email: normalizedEmail,
        emailVerified: true,
      }) !== 'ok'
    ) {
      throw new SamlProvisioningError(
        'This invitation is for another email address',
        'invitation_email_mismatch'
      );
    }

    const registration = await checkEmailRegistration(env, { tenantId, email: normalizedEmail });
    if (registration === 'unavailable') throw new Error('saml_reregistration_check_unavailable');
    if (registration === 'blocked') throw new SamlRegistrationBlockedError();
    return provisionSamlJitAccount(env, {
      tenantId,
      providerId,
      providerUserKey,
      normalizedEmail: normalizedEmail ?? null,
      userInfo,
      allowSyntheticEmailFallback: idpConfig.allowSyntheticEmailFallback === true,
    });
  }
  // From here the sign-in is for an existing account (by its subject or its email): only with an
  // IdP the tenant lets sign people in, decided before anything is written.
  if (!loginEnabled) throw new SamlLoginDisabledError();
  const coreAdapter: DatabaseAdapter = ensureDatabaseAdapter(account.coreDb, 'saml-acs-core');
  const piiAdapter = ensureDatabaseAdapter(account.piiDb, 'saml-acs-pii');
  const runtimeUsers = new CanonicalRuntimeUserStore({
    coreAdapter,
    piiAdapter,
    tenantId,
  });
  const linkedIdentityAdapter = piiAdapter;

  const existingLink = await findSAMLLinkedIdentity(
    linkedIdentityAdapter,
    tenantId,
    providerId,
    providerUserKey
  );
  if (existingLink) {
    const activeUser = await runtimeUsers.findById(existingLink.user_id);
    if (!activeUser) {
      throw new SamlProvisioningError(
        'SAML linked identity points to an inactive user',
        'linked_identity_inactive_user',
        undefined,
        { linked_identity_id: existingLink.id }
      );
    }

    if (normalizedEmail && piiAdapter) {
      const emailUser = await runtimeUsers.findByEmail(normalizedEmail);
      if (emailUser && emailUser.id !== activeUser.id) {
        throw new SamlProvisioningError(
          'SAML linked identity email conflicts with another local user',
          'linked_identity_email_conflict',
          undefined,
          { linked_identity_id: existingLink.id }
        );
      }
    }

    await touchSAMLLinkedIdentity(
      linkedIdentityAdapter,
      tenantId,
      existingLink.id,
      Boolean(piiAdapter)
    );
    // The user's profile from the IdP's attributes (after the field mapping), where the tenant
    // turns updates on login on: the IdP's own fields, else the tenant's.
    await updateProfileOnLogin({
      env,
      tenantId,
      userId: activeUser.id,
      // The standard profile claims the mapping produced, and the user's name as the login sets it.
      claims: { ...userInfo.profile, ...(userInfo.name ? { name: userInfo.name } : {}) },
      providerFields: idpConfig.profileUpdateFields,
      users: runtimeUsers,
    });
    return {
      userId: activeUser.id,
      action: 'existing_link',
      linkedIdentityId: existingLink.id,
    };
  }

  // Try to find user by email (PII/Non-PII DB separation)
  if (normalizedEmail && piiAdapter) {
    const existingUserPII = await runtimeUsers.findByEmail(normalizedEmail);

    if (existingUserPII) {
      if (jitEmailLinkingPolicy !== 'email_linking') {
        throw new SamlProvisioningError(
          'SAML email matched an existing user but email linking is disabled for this IdP',
          'email_linking_disabled',
          undefined,
          { policy: jitEmailLinkingPolicy }
        );
      }

      const activeUser = await runtimeUsers.findById(existingUserPII.id);
      if (!activeUser) {
        throw new SamlProvisioningError(
          'SAML email matched an inactive user',
          'email_match_inactive_user'
        );
      }
      if (!isTruthyDatabaseFlag(activeUser.email_verified)) {
        throw new SamlProvisioningError(
          'SAML email matched a local user with unverified email',
          'email_match_unverified_local_email'
        );
      }

      const existingUserProviderLink = await findUserSAMLLinkedIdentityForProvider(
        linkedIdentityAdapter,
        tenantId,
        activeUser.id,
        providerId
      );
      if (
        existingUserProviderLink &&
        existingUserProviderLink.provider_user_id !== providerUserKey
      ) {
        throw new SamlProvisioningError(
          'SAML email matched a user already linked to a different subject for this IdP',
          'email_match_provider_subject_conflict',
          undefined,
          { linked_identity_id: existingUserProviderLink.id }
        );
      }
      if (existingUserProviderLink) {
        await touchSAMLLinkedIdentity(
          linkedIdentityAdapter,
          tenantId,
          existingUserProviderLink.id,
          Boolean(piiAdapter)
        );
        return {
          userId: activeUser.id,
          action: 'email_link',
          linkedIdentityId: existingUserProviderLink.id,
        };
      }

      const linkedIdentityId = await createSAMLLinkedIdentity({
        adapter: linkedIdentityAdapter,
        tenantId,
        userId: activeUser.id,
        providerId,
        providerUserKey,
        userInfo: { ...userInfo, email: normalizedEmail },
        piiShape: Boolean(piiAdapter),
      });
      await publishSamlExternalRoute(env, {
        tenantId,
        accountId: account.accountId,
        userId: activeUser.id,
        linkedIdentityId,
        providerId,
        providerUserKey,
      });

      return {
        userId: activeUser.id,
        action: 'email_link',
        linkedIdentityId,
      };
    }
  }

  if (jitEmailLinkingPolicy === 'disabled') {
    throw new SamlProvisioningError(
      'SAML JIT provisioning is disabled for this IdP',
      'jit_disabled'
    );
  }

  throw new SamlProvisioningError(
    'SAML account route did not resolve to a usable linked identity',
    'account_route_inconsistent'
  );
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function publishSamlExternalRoute(
  env: Env,
  input: {
    tenantId: string;
    accountId: string;
    userId: string;
    linkedIdentityId: string;
    providerId: string;
    providerUserKey: string;
  }
): Promise<void> {
  const provisioner = env.SAML_ACCOUNT_PROVISIONER;
  if (!provisioner) throw new Error('saml_account_provisioner_unavailable');
  const digest = await sha256Hex(
    JSON.stringify({
      tenantId: input.tenantId,
      accountId: input.accountId,
      linkedIdentityId: input.linkedIdentityId,
      providerId: input.providerId,
      providerUserKey: input.providerUserKey,
    })
  );
  const operationId = `saml-route-${digest.slice(0, 32)}`;
  const result = await provisioner.publishExternalIdpRoute({
    schemaVersion: 1,
    operationId,
    idempotencyKey: `saml-route:${digest}`,
    tenantId: input.tenantId,
    accountId: input.accountId,
    userId: input.userId,
    linkedIdentityId: input.linkedIdentityId,
    providerId: input.providerId,
    providerUserId: input.providerUserKey,
  });
  if (
    result.operationId !== operationId ||
    result.accountId !== input.accountId ||
    (result.status !== 201 && result.status !== 202)
  ) {
    throw new Error('saml_external_route_publication_invalid');
  }
}

async function provisionSamlJitAccount(
  env: Env,
  input: {
    tenantId: string;
    providerId: string;
    providerUserKey: string;
    normalizedEmail: string | null;
    userInfo: UserInfo;
    allowSyntheticEmailFallback: boolean;
  }
): Promise<SAMLIdentityResolution> {
  const provisioner = env.SAML_ACCOUNT_PROVISIONER;
  if (!provisioner) throw new Error('saml_account_provisioner_unavailable');
  if (!input.normalizedEmail && !input.allowSyntheticEmailFallback) {
    throw new SamlProvisioningError(
      'SAML JIT provisioning requires an email unless synthetic email fallback is explicitly enabled',
      'missing_email'
    );
  }
  const customClaimSources = await resolveCustomClaimRuntimeSourcesFromEnv(env, input.tenantId);
  const customClaimValidation = await validateCustomClaimWrite({
    db: customClaimSources.schemaDb,
    dbPii: null,
    piiStorageAvailable: true,
    schemaDb: customClaimSources.schemaDb,
    tenantId: input.tenantId,
    submitted: input.userInfo.customClaims,
    requireCompleteRecord: true,
  });
  if (!customClaimValidation.ok) {
    throw new SamlProvisioningError(
      customClaimValidation.error,
      'custom_claim_validation_failed',
      customClaimValidation.missingRequiredFields
    );
  }
  const candidateUserId = crypto.randomUUID();
  const subjectDigest = await sha256Hex(
    `${input.tenantId}\u0000${input.providerId}\u0000${input.providerUserKey}`
  );
  const email =
    input.normalizedEmail ?? (await buildSyntheticSAMLEmail(`${subjectDigest.slice(0, 32)}`));
  const runtimeUser: AuthAccountProvisioningInput['runtimeUser'] = {
    active: true,
    emailVerified: true,
    userType: 'end_user',
    displayName: input.userInfo.name ?? null,
    sourceRef: 'auth:saml',
    piiFields: { email: true, name: Boolean(input.userInfo.name) },
    sensitiveValues: { email, name: input.userInfo.name ?? null },
  };
  const stableRequest = JSON.stringify({
    tenantId: input.tenantId,
    providerId: input.providerId,
    providerUserKey: input.providerUserKey,
    email,
    runtimeUser,
  });
  const requestDigest = await sha256Hex(stableRequest);
  const provisioned = await provisioner.provisionAuthAccount({
    schemaVersion: 1,
    operationId: `saml-account-${crypto.randomUUID()}`,
    idempotencyKey: `saml-account:${requestDigest}`,
    tenantId: input.tenantId,
    candidateUserId,
    flow: 'saml',
    email,
    externalSubject: { issuer: input.providerId, subject: input.providerUserKey },
    runtimeUser,
  });
  if (provisioned.status === 202) {
    // The sign-in fails here, and an invitation it carried is given back (the ACS has no
    // continuation for an account created later).
    throw new SamlProvisioningError(
      'SAML account provisioning is still pending',
      'account_provisioning_pending'
    );
  }
  const account = await resolveAccountDataContextByIdentifier(env, {
    tenantId: input.tenantId,
    indexKind: 'external_subject',
    identifier: { issuer: input.providerId, subject: input.providerUserKey },
    expectedAccountId: provisioned.accountId,
  });
  if (account.legacyUserId !== provisioned.userId) {
    throw new Error('saml_account_provisioning_route_mismatch');
  }
  await persistCustomClaimWrite({
    db: account.coreDb,
    dbPii: account.piiDb,
    schemaDb: customClaimSources.schemaDb,
    tenantId: input.tenantId,
    userId: account.legacyUserId,
    validation: customClaimValidation,
  });
  await syncUserLifecycleState({
    db: account.coreDb,
    dbPii: account.piiDb,
    schemaDb: customClaimSources.schemaDb,
    stateDb: ensureDatabaseAdapter(account.coreDb, 'saml-jit-lifecycle'),
    tenantId: input.tenantId,
    userId: account.legacyUserId,
    accountAuthenticationEnv: env,
    lifecycleAudit: accountLifecycleAuditFromEnv(
      env,
      'user.lifecycle_changed',
      systemLifecycleAuditActor('saml-jit')
    ),
  });
  const linkedIdentityId = await createSAMLLinkedIdentity({
    adapter: ensureDatabaseAdapter(account.piiDb, 'saml-jit-linked-identity'),
    tenantId: input.tenantId,
    userId: account.legacyUserId,
    providerId: input.providerId,
    providerUserKey: input.providerUserKey,
    userInfo: { ...input.userInfo, email },
    piiShape: true,
  });
  await publishSamlExternalRoute(env, {
    tenantId: input.tenantId,
    accountId: account.accountId,
    userId: account.legacyUserId,
    linkedIdentityId,
    providerId: input.providerId,
    providerUserKey: input.providerUserKey,
  });
  return {
    userId: account.legacyUserId,
    action: 'jit_create',
    linkedIdentityId,
    accountCoreDb: account.coreDb,
  };
}

function buildSAMLProviderUserKey(userInfo: UserInfo): string {
  return `saml:${encodeURIComponent(userInfo.nameIdFormat)}:${encodeURIComponent(userInfo.nameId)}`;
}

async function buildSyntheticSAMLEmail(providerUserKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(providerUserKey));
  const localPart = Array.from(new Uint8Array(digest).slice(0, 16))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `saml-${localPart}@saml.local`;
}

function normalizeEmail(email: string | undefined): string | undefined {
  const normalized = email?.trim().toLowerCase();
  return normalized || undefined;
}

function resolveJitEmailLinkingPolicy(
  idpConfig: SAMLIdPConfig
): 'email_linking' | 'jit_create_only' | 'disabled' {
  const policy = idpConfig.jitEmailLinkingPolicy ?? 'email_linking';
  if (SAML_JIT_EMAIL_LINKING_POLICIES.has(policy)) {
    return policy;
  }
  throw new SamlProvisioningError(
    'SAML IdP has an invalid JIT email linking policy',
    'jit_policy_invalid',
    undefined,
    { policy: 'invalid' }
  );
}

function isTruthyDatabaseFlag(value: number | string | boolean | null | undefined): boolean {
  return value === true || value === 1 || value === '1';
}

async function findSAMLLinkedIdentity(
  adapter: DatabaseAdapter,
  tenantId: string,
  providerId: string,
  providerUserKey: string
): Promise<SAMLLinkedIdentityRow | null> {
  return adapter.queryOne<SAMLLinkedIdentityRow>(
    `SELECT id, user_id, provider_user_id FROM linked_identities
     WHERE tenant_id = ? AND provider_id = ? AND provider_user_id = ?`,
    [tenantId, providerId, providerUserKey]
  );
}

async function findUserSAMLLinkedIdentityForProvider(
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string,
  providerId: string
): Promise<SAMLLinkedIdentityRow | null> {
  return adapter.queryOne<SAMLLinkedIdentityRow>(
    `SELECT id, user_id, provider_user_id FROM linked_identities
     WHERE tenant_id = ? AND user_id = ? AND provider_id = ?`,
    [tenantId, userId, providerId]
  );
}

async function touchSAMLLinkedIdentity(
  adapter: DatabaseAdapter,
  tenantId: string,
  linkedIdentityId: string,
  piiShape: boolean
): Promise<void> {
  const now = Date.now();
  if (piiShape) {
    await adapter.execute(
      'UPDATE linked_identities SET last_used_at = ? WHERE tenant_id = ? AND id = ?',
      [now, tenantId, linkedIdentityId]
    );
    return;
  }

  await adapter.execute(
    'UPDATE linked_identities SET last_login_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?',
    [now, now, tenantId, linkedIdentityId]
  );
}

async function createSAMLLinkedIdentity(params: {
  adapter: DatabaseAdapter;
  tenantId: string;
  userId: string;
  providerId: string;
  providerUserKey: string;
  userInfo: UserInfo;
  piiShape: boolean;
}): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const rawAttributes = JSON.stringify({
    source: 'saml_sp_acs',
    nameId: params.userInfo.nameId,
    nameIdFormat: params.userInfo.nameIdFormat,
    attributes: params.userInfo.attributes,
    customClaims: params.userInfo.customClaims,
  });

  const accountId = toCanonicalAccountId(params.userId);
  try {
    // K1: the anchor upsert and the insert commit together, so a link cannot be written once
    // the account's PII is frozen for deletion (the anchor refuses and the batch rolls back).
    const insert = params.piiShape
      ? {
          sql: `INSERT INTO linked_identities (
          id, tenant_id, user_id, provider_id, provider_user_id,
          provider_email, provider_name, raw_attributes, linked_at, last_used_at, account_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            id,
            params.tenantId,
            params.userId,
            params.providerId,
            params.providerUserKey,
            normalizeEmail(params.userInfo.email) ?? null,
            params.userInfo.name ?? null,
            rawAttributes,
            now,
            now,
            accountId,
          ],
        }
      : {
          sql: `INSERT INTO linked_identities (
        id, tenant_id, user_id, provider_id, provider_user_id,
        provider_email, email_verified, access_token_encrypted, refresh_token_encrypted,
        token_expires_at, raw_claims, profile_data, linked_at, last_login_at, updated_at, account_id
      ) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
          params: [
            id,
            params.tenantId,
            params.userId,
            params.providerId,
            params.providerUserKey,
            normalizeEmail(params.userInfo.email) ?? null,
            rawAttributes,
            now,
            now,
            now,
            accountId,
          ],
        };
    await executeWithActiveAccountPiiAnchor(
      params.adapter,
      { tenantId: params.tenantId, userId: params.userId, accountId, now },
      [insert]
    );
    return id;
  } catch (error) {
    const existing = await findSAMLLinkedIdentity(
      params.adapter,
      params.tenantId,
      params.providerId,
      params.providerUserKey
    );
    if (existing?.user_id === params.userId) {
      return existing.id;
    }
    if (existing) {
      throw new SamlProvisioningError(
        'SAML linked identity subject conflicts with another user',
        'linked_identity_subject_conflict'
      );
    }
    throw error;
  }
}

/**
 * Whether the IdP showed a new login made after Authrim asked for one (ForceAuthn): its
 * AuthnInstant, within the usual clock skew, from an IdP the tenant still lets re-authenticate.
 * Returns the proof's time (when Authrim asked, its own clock), or null.
 */
export async function provenSPReauthentication(
  env: Env,
  tenantId: string,
  reauthentication: NonNullable<NonNullable<SAMLRequestData['context']>['spReauthentication']>,
  authnInstant: string | undefined
): Promise<number | null> {
  // A request stored before the IdP's stable id was kept cannot be matched to its settings.
  if (!reauthentication.providerId || !Array.isArray(reauthentication.providerIds)) return null;
  const authnInstantMs = authnInstant ? new Date(authnInstant).getTime() : Number.NaN;
  if (
    !Number.isFinite(authnInstantMs) ||
    authnInstantMs + DEFAULTS.CLOCK_SKEW_SECONDS * 1000 < reauthentication.requestedAt
  ) {
    return null;
  }
  try {
    const policy = await readExternalProviderReauthPolicy(env, tenantId, {
      providerId: reauthentication.providerId,
      ids: reauthentication.providerIds,
    });
    // The proof counts from when Authrim asked, so a re-authentication asked for later (which a
    // held-back response would otherwise complete) is not.
    return policy.reauthEnabled ? reauthentication.requestedAt : null;
  } catch {
    return null;
  }
}

/**
 * Create session for user (sharded)
 */
async function createSession(
  env: Env,
  userId: string,
  tenantId: string,
  ttlSeconds: number,
  authnContextClassRef?: string,
  reauthProvenAt?: number,
  /** What the session keeps of its session profile. */
  profileData: Record<string, unknown> = {}
): Promise<string> {
  const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(env, tenantId);

  const response = await sessionStore.fetch('https://session-store/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      userId,
      ttl: ttlSeconds,
      tenantId,
      data: {
        amr: ['saml'],
        acr: 'urn:mace:incommon:iap:bronze',
        // The IdP's AuthnContextClassRef, for the AAL assurance takes the login for
        // (upstream_acr_mappings).
        ...(authnContextClassRef ? { upstream_acr: authnContextClassRef } : {}),
        // No proof time (proven_at): the AuthnInstant is in the IdP's own clock, so this login is
        // never taken as the result of a step-up. It completes a re-authentication only when the
        // IdP was asked for a new login (ForceAuthn) and showed one (reauth_proven_at, Authrim's
        // clock). It can still be the session a step-up starts from.
        ...(reauthProvenAt !== undefined
          ? { reauth_proven_amr: ['saml'], reauth_proven_at: reauthProvenAt }
          : {}),
        ...profileData,
      },
      // Tier 2 (D15): registered as today; no derived bound is ever sent over HTTP.
      bound: { kind: 'unchanged', path: 'saml:acs' },
    }),
  });

  if (!response.ok) {
    throw new Error('Session creation failed');
  }

  return sessionId;
}
