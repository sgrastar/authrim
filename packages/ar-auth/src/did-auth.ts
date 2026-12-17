/**
 * DID Authentication Handler
 *
 * Implements DID-based authentication using challenge-response pattern.
 * Supports did:web and did:key methods.
 *
 * Flow:
 * 1. Client requests challenge with their DID
 * 2. Server resolves DID, returns challenge with allowed verification methods
 * 3. Client signs challenge with their private key
 * 4. Server verifies signature using public key from DID document
 *
 * Endpoints:
 * - POST /auth/did/challenge - Generate authentication challenge
 * - POST /auth/did/verify - Verify signed challenge
 */

import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  getChallengeStoreByDID,
  getSessionStoreForNewSession,
  getSessionClientMetadata,
  getTenantIdFromContext,
  LinkedIdentityRepository,
  createPIIContextFromHono,
  resolveAccountDataContextByIdentifierFromHono,
  didLookupSubject,
  resolveDID,
  type AccountDataContext,
  type DIDDocument,
  type VerificationMethod,
  type ConsumeChallengeResponse,
  createErrorResponse,
  AR_ERROR_CODES,
  // Event System
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData,
  // Logger
  getLogger,
  // Audit Log
  createAuditLog,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { jwtVerify, importJWK, decodeProtectedHeader } from 'jose';
import { resolveSessionTtl } from './session-ttl';
import { rejectIfDidLoginDisabled } from './did-login-gate';
import {
  ALLOWED_DID_AUTH_ALGORITHMS,
  collectAuthenticationMethods,
  isLinkableDid,
  readJsonObject,
  resolveProofAlgorithm,
} from './did-proof';

/**
 * POST /auth/did/challenge
 *
 * Generate a challenge for DID authentication.
 * Returns the challenge and allowed verification methods from the DID document.
 */
export async function didAuthChallengeHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('DID-AUTH');

  try {
    const loginDisabled = await rejectIfDidLoginDisabled(c, getTenantIdFromContext(c));
    if (loginDisabled) return loginDisabled;

    const body = await readJsonObject(c);
    if (!body) return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    const { did } = body;

    // SECURITY: Check for both null/undefined and empty/whitespace-only string
    if (!did || (typeof did === 'string' && did.trim() === '')) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'did' },
      });
    }

    // Validate DID format: a string that is a DID (not a DID URL with path, query or fragment)
    if (typeof did !== 'string' || !isLinkableDid(did)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Resolve DID document
    let didDocument: DIDDocument;
    try {
      didDocument = await resolveDID(did);
    } catch (error) {
      // SECURITY: Do not expose DID value in error message to prevent DID enumeration
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Get all authentication verification methods
    const verificationMethods: VerificationMethod[] = collectAuthenticationMethods(didDocument);

    if (verificationMethods.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Generate challenge
    const challenge = crypto.randomUUID();
    const challengeId = crypto.randomUUID();
    const nonce = crypto.randomUUID();

    // Store challenge in ChallengeStore
    const challengeStore = getChallengeStoreByDID(c.env, did, getTenantIdFromContext(c));
    await challengeStore.storeChallengeRpc({
      id: `did_auth:${challengeId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'did_authentication',
      userId: '', // Will be resolved after verification
      challenge,
      ttl: 300, // 5 minutes
      metadata: {
        did,
        allowedVerificationMethods: verificationMethods.map((vm) => vm.id),
        nonce,
      },
    });

    // Return challenge with verification methods (without private key info)
    const safeVerificationMethods = verificationMethods.map((vm) => ({
      id: vm.id,
      type: vm.type,
      controller: vm.controller,
      // Include public key info for client to identify which key to use
      publicKeyJwk: vm.publicKeyJwk ? { ...vm.publicKeyJwk, d: undefined } : undefined,
    }));

    return c.json({
      challenge_id: challengeId,
      challenge,
      nonce,
      allowed_verification_methods: safeVerificationMethods,
      expires_in: 300,
    });
  } catch (error) {
    log.error('DID challenge generation error', { action: 'challenge' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /auth/did/verify
 *
 * Verify a signed challenge for DID authentication.
 * Creates a session on success.
 */
export async function didAuthVerifyHandler(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('DID-AUTH');
  const tenantId = getTenantIdFromContext(c);

  try {
    // Before the challenge is consumed: a settings read that failed for a moment must not burn
    // the challenge, and a tenant with DID login off opens no session.
    const loginDisabled = await rejectIfDidLoginDisabled(c, tenantId);
    if (loginDisabled) return loginDisabled;

    const body = await readJsonObject(c);
    if (!body) return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    // proof: the JWS containing the signed challenge
    const { challenge_id, proof } = body as { challenge_id?: unknown; proof?: unknown };

    // SECURITY: Check for both null/undefined and empty/whitespace-only strings
    const isEmptyString = (val: unknown): boolean => typeof val === 'string' && val.trim() === '';

    if (!challenge_id || !proof || isEmptyString(challenge_id) || isEmptyString(proof)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challenge_id and proof' },
      });
    }
    // Both are strings: an array or number would be string-interpolated into the challenge id.
    if (typeof challenge_id !== 'string' || typeof proof !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Decode proof header to get kid (verification method ID)
    let protectedHeader;
    try {
      protectedHeader = decodeProtectedHeader(proof);
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const kid = protectedHeader.kid;
    if (!kid) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'kid header' },
      });
    }

    // A kid that is not a string (`"kid": 123`) is as invalid as one that is not a DID URL.
    if (typeof kid !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Extract DID from kid (kid format: did:method:identifier#key-id)
    const didMatch = kid.match(/^(did:[^#]+)/);
    if (!didMatch) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const did = didMatch[1];
    // The kid names a key of a DID, never of a DID URL such as `did:key:zK/a`: refused before the
    // challenge is consumed, like any other invalid DID.
    if (!isLinkableDid(did)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Get challenge store and consume challenge
    const challengeStore = getChallengeStoreByDID(c.env, did, getTenantIdFromContext(c));
    let challengeData: ConsumeChallengeResponse;
    try {
      challengeData = await challengeStore.consumeChallengeRpc({
        id: `did_auth:${challenge_id}`,
        tenantId: getTenantIdFromContext(c),
        type: 'did_authentication',
      });
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    }

    // Verify kid is in allowed methods
    const metadata = challengeData.metadata as
      | { allowedVerificationMethods?: string[]; nonce?: string; did?: string }
      | undefined;
    const allowedMethods = metadata?.allowedVerificationMethods || [];
    if (!allowedMethods.includes(kid)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Resolve DID document
    let didDocument: DIDDocument;
    try {
      didDocument = await resolveDID(did);
    } catch {
      // SECURITY: Do not expose DID value in error message to prevent DID enumeration
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Find the verification method: it must be an authentication method of the document as it is
    // now, not only of the document at the time the challenge was issued.
    const verificationMethod = collectAuthenticationMethods(didDocument).find(
      (vm) => vm.id === kid
    );
    if (!verificationMethod || !verificationMethod.publicKeyJwk) {
      // SECURITY: Use generic message to prevent DID key enumeration
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // A failed proof (signature, algorithm): the same answer and event however it fails.
    const proofRejected = async (): Promise<Response> => {
      // Publish DID authentication failure event (non-blocking)
      publishEvent(c, {
        type: AUTH_EVENTS.DID_FAILED,
        tenantId,
        data: {
          method: 'did',
          clientId: 'did-auth',
          errorCode: 'signature_verification_failed',
        } satisfies AuthEventData,
      }).catch((err: unknown) => {
        log.warn('Failed to publish auth.did.failed event', { action: 'event_publish' });
      });

      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    };

    // The key is imported under the JWK's alg, or the proof's when the JWK has none (alg is
    // optional in a JWK, and jose will not import a key without one). An algorithm outside the
    // allow-list, or one the JWK and the proof disagree on, fails like a bad signature.
    const algorithm = resolveProofAlgorithm(verificationMethod.publicKeyJwk, protectedHeader.alg);
    if (!algorithm) return proofRejected();

    // Import public key
    let publicKey;
    try {
      publicKey = await importJWK(verificationMethod.publicKeyJwk, algorithm);
    } catch {
      // SECURITY: Use generic message to prevent information leakage
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Verify JWT signature against the request-resolved issuer.
    const issuerUrl = getRequestIssuer(c);
    if (!issuerUrl) {
      // Log internally but return generic error to avoid revealing server configuration
      log.error('ISSUER_URL is not configured', { action: 'verify' });
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    let payload;
    try {
      const result = await jwtVerify(proof, publicKey, {
        audience: issuerUrl,
        algorithms: ALLOWED_DID_AUTH_ALGORITHMS,
      });
      payload = result.payload;
    } catch {
      return proofRejected();
    }

    // Verify required claims
    const expectedNonce = metadata?.nonce;
    if (payload.iss !== did) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    if (payload.nonce !== expectedNonce) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    // The DID proof is verified here (milliseconds), before anything else is awaited.
    const provenAtMs = Date.now();

    // A DID nobody linked has no route in the lookup directory. That is the same answer as a route
    // without a link row ("not linked"), not a server error: both go down the path below.
    let account: AccountDataContext | null = null;
    try {
      account = await resolveAccountDataContextByIdentifierFromHono(c, {
        indexKind: 'external_subject',
        identifier: didLookupSubject(did),
      });
    } catch (routeError) {
      // A DID the lookup directory cannot index (too long, control characters) cannot have been
      // linked either.
      if (
        !(
          routeError instanceof Error &&
          (routeError.message === 'account_data_route_not_found' ||
            routeError.message === 'did_route_subject_invalid' ||
            routeError.message === 'lookup_external_subject_value_invalid')
        )
      ) {
        throw routeError;
      }
    }
    const linkedIdentity = account
      ? await new LinkedIdentityRepository(
          createPIIContextFromHono(c, tenantId).defaultPiiAdapter
        ).findByProviderUser(tenantId, 'did', did)
      : null;

    if (!linkedIdentity) {
      // Publish DID authentication failure event (non-blocking)
      publishEvent(c, {
        type: AUTH_EVENTS.DID_FAILED,
        tenantId,
        data: {
          method: 'did',
          clientId: 'did-auth',
          errorCode: 'identity_not_linked',
        } satisfies AuthEventData,
      }).catch((err: unknown) => {
        log.warn('Failed to publish auth.did.failed event', { action: 'event_publish' });
      });

      return createErrorResponse(c, AR_ERROR_CODES.BRIDGE_LINK_REQUIRED);
    }
    if (!account || linkedIdentity.user_id !== account.legacyUserId) {
      throw new Error('did_identity_account_route_mismatch');
    }

    // Create session
    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
    const sessionTtl = await resolveSessionTtl(c.env, tenantId, 'did');

    await sessionStore.createSessionRpc(
      sessionId,
      linkedIdentity.user_id,
      sessionTtl.seconds,
      {
        ...getSessionClientMetadata(c.req.raw),
        amr: ['did'],
        acr: 'urn:authrim:acr:did',
        auth_time: Math.floor(Date.now() / 1000),
        // When the DID proof was verified (milliseconds), for assurance step-ups.
        proven_at: provenAtMs,
        did,
        verification_method: kid,
      },
      tenantId,
      { kind: 'unchanged', path: 'did-auth:login' }
    );

    // Publish DID authentication success event (non-blocking)
    publishEvent(c, {
      type: AUTH_EVENTS.DID_SUCCEEDED,
      tenantId,
      data: {
        userId: linkedIdentity.user_id,
        method: 'did',
        clientId: 'did-auth', // DID auth is direct, no client involved
        sessionId,
      } satisfies AuthEventData,
    }).catch((err: unknown) => {
      log.warn('Failed to publish auth.did.succeeded event', { action: 'event_publish' });
    });

    // Publish session created event (non-blocking)
    publishEvent(c, {
      type: SESSION_EVENTS.USER_CREATED,
      tenantId,
      data: {
        sessionId,
        userId: linkedIdentity.user_id,
        ttlSeconds: sessionTtl.seconds,
      } satisfies SessionEventData,
    }).catch((err: unknown) => {
      log.warn('Failed to publish session.user.created event', { action: 'event_publish' });
    });

    // Write audit log for DID login (non-blocking)
    const ipAddress =
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown';
    const userAgent = c.req.header('User-Agent') || 'unknown';

    // Schedule audit log with waitUntil to ensure it completes after response
    const auditPromise = createAuditLog(c.env, {
      tenantId,
      userId: linkedIdentity.user_id,
      action: 'user.login',
      resource: 'session',
      resourceId: sessionId,
      ipAddress,
      userAgent,
      metadata: JSON.stringify({
        method: 'did',
        did,
      }),
      severity: 'info',
    }).catch((err: unknown) => {
      log.warn('Failed to create audit log for DID login', { action: 'audit_log' });
    });
    c.executionCtx?.waitUntil(auditPromise);

    return c.json({
      session_id: sessionId,
      user_id: linkedIdentity.user_id,
      expires_in: sessionTtl.seconds,
    });
  } catch (error) {
    log.error('DID verification error', { action: 'verify' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
