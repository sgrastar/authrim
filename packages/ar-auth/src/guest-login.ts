import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import {
  AR_ERROR_CODES,
  BROWSER_STATE_COOKIE_NAME,
  GUEST_RESUME_COOKIE,
  CanonicalRuntimeUserStore,
  GuestLifecycleRepository,
  parseGuestDevicesJson,
  createAccountAuthContextFromHono,
  createErrorResponse,
  createPIIContextFromHono,
  createAuditLog,
  createTenantPlacementWriteFenceResponse,
  generateBrowserState,
  generateUserIdFromSettings,
  getBrowserStateCookieSameSite,
  getChallengeStoreByChallengeId,
  getLogger,
  getSessionClientMetadata,
  getSessionCookieSameSite,
  getSessionStoreBySessionId,
  getSessionStoreForNewSession,
  getTenantIdFromContext,
  loadClientContractCached,
  resolveAccountDataContextFromHono,
  resolveGuestSettings,
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData,
  type Env,
  type Session,
  type Challenge,
} from '@authrim/ar-lib-core';
import { provisionGuestAccount, resolveGuestAccountRoute } from './account-provisioning';
import { resolveSessionTtl } from './session-ttl';
import { getDirectAuthWebAuthnOrigin, validateDirectAuthClient } from './direct-auth';
import { verifyHumanVerificationForAction } from './human-verification';
import { readLiteMode } from './lite-mode';

export { GUEST_RESUME_COOKIE } from '@authrim/ar-lib-core';
const RESUME_TTL_SECONDS = 180 * 86400;
const SECRET_PATTERN = /^[a-f0-9]{64}$/;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A random bearer credential, scoped to tenant and client. Device identifiers are never proof. */
export async function guestResumeHash(secret: string, tenantId: string, clientId: string) {
  if (!SECRET_PATTERN.test(secret)) throw new Error('invalid_guest_resume_credential');
  return hex(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(
          JSON.stringify(['authrim-guest-resume-v1', tenantId, clientId, secret])
        )
      )
    )
  );
}

export async function guestLoginHandler(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const log = getLogger(c).module('GUEST-LOGIN');
  try {
    const body = await c.req.json<{
      authorizationChallengeId?: unknown;
      clientId?: unknown;
      human_verification_response?: unknown;
    }>();
    let clientId: string;
    let requestedScopes: string[];
    let proofContext: string;
    let proofExpiresAt = Date.now() + 300000;
    if (body.authorizationChallengeId !== undefined) {
      if (
        typeof body.authorizationChallengeId !== 'string' ||
        !body.authorizationChallengeId ||
        body.authorizationChallengeId.length > 256
      ) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      const challengeStore = await getChallengeStoreByChallengeId(
        c.env,
        body.authorizationChallengeId,
        tenantId
      );
      const challenge = (await challengeStore.getChallengeRpc(
        body.authorizationChallengeId
      )) as Challenge | null;
      if (
        !challenge ||
        challenge.type !== 'login' ||
        challenge.tenantId !== tenantId ||
        challenge.consumed ||
        !Number.isFinite(challenge.expiresAt) ||
        challenge.expiresAt <= Date.now() ||
        (challenge.metadata?.tenant_id !== undefined && challenge.metadata.tenant_id !== tenantId)
      ) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }
      const challengeClientId = challenge.metadata?.client_id;
      if (typeof challengeClientId !== 'string' || !challengeClientId)
        return createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED);
      clientId = challengeClientId;
      requestedScopes =
        typeof challenge.metadata?.scope === 'string'
          ? challenge.metadata.scope.split(' ').filter(Boolean)
          : [];
      proofContext = body.authorizationChallengeId;
      proofExpiresAt = challenge.expiresAt;
    } else {
      // Direct Login UI creates a cookie session only; it does not mint an OAuth grant.
      if (typeof body.clientId !== 'string' || !body.clientId || body.clientId.length > 256) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      const origin = getDirectAuthWebAuthnOrigin(c, c.req.header('origin'));
      if (!origin) return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
      const validation = await validateDirectAuthClient(c, body.clientId, 'browser', origin);
      if (!validation.valid)
        return (
          validation.errorResponse ?? createErrorResponse(c, AR_ERROR_CODES.CLIENT_AUTH_FAILED)
        );
      clientId = body.clientId;
      requestedScopes = ['openid'];
      proofContext = `direct:${clientId}`;
    }
    const settings = await resolveGuestSettings(c.env, tenantId);
    const contract = await loadClientContractCached(
      c,
      c.env.AUTHRIM_CONFIG,
      c.env,
      tenantId,
      clientId
    );
    if (!settings.loginEnabled || !contract?.guestAuth?.enabled) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    if (requestedScopes.some((scope) => !contract.guestAuth!.allowedScopes.includes(scope))) {
      return c.json(
        {
          error: 'invalid_scope',
          error_description: 'The client does not permit the requested guest scopes',
        },
        400
      );
    }
    const sessionCookie = getCookie(c, 'authrim_session');
    if (sessionCookie) {
      const { stub } = getSessionStoreBySessionId(c.env, sessionCookie, tenantId);
      const existingSession = (await stub.getSessionRpc(sessionCookie)) as Session | null;
      if (
        existingSession &&
        existingSession.expiresAt > Date.now() &&
        !existingSession.data?.is_guest_session
      ) {
        return c.json(
          {
            error: 'account_session_exists',
            error_description: 'Sign out before starting a guest account',
          },
          409
        );
      }
    }
    let secret = getCookie(c, GUEST_RESUME_COOKIE);
    if (!secret || !SECRET_PATTERN.test(secret)) {
      secret = hex(crypto.getRandomValues(new Uint8Array(32)));
      // Set before provisioning so retries use the same private credential and idempotency key.
      setCookie(c, GUEST_RESUME_COOKIE, secret, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: RESUME_TTL_SECONDS,
      });
    }
    const credentialHash = await guestResumeHash(secret, tenantId, clientId);
    const proofId = `guest-human:${await guestResumeHash(secret, tenantId, proofContext)}`;
    const proofStore = await getChallengeStoreByChallengeId(c.env, proofId, tenantId);
    const proof = (await proofStore.getChallengeRpc(proofId)) as Challenge | null;
    const hasProof =
      proof?.tenantId === tenantId &&
      proof.type === 'anon_login' &&
      proof.metadata?.purpose === 'guest_human_verification' &&
      proof.metadata?.client_id === clientId &&
      proof.challenge === credentialHash &&
      !proof.consumed &&
      proof.expiresAt > Date.now();
    if (!hasProof) {
      // A guest sign-in creates an account: for a tenant in lite mode the sign-up requirement
      // applies too (the proof is still for the sign-in screen).
      const lite = (await readLiteMode(c.env, tenantId)) !== 'off';
      const verificationError = await verifyHumanVerificationForAction(
        c,
        'login',
        body.human_verification_response,
        lite ? ['signup'] : []
      );
      if (verificationError) return verificationError;
      await proofStore.storeChallengeRpc({
        id: proofId,
        tenantId,
        type: 'anon_login',
        userId: '',
        challenge: credentialHash,
        ttl: Math.max(1, Math.min(300, Math.ceil((proofExpiresAt - Date.now()) / 1000))),
        metadata: { purpose: 'guest_human_verification', client_id: clientId },
      });
    }
    let route;
    try {
      route = await resolveGuestAccountRoute(c, credentialHash);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'account_data_route_not_found')
        throw error;
    }
    let userId = route?.legacyUserId;
    let isNewUser = false;
    if (!userId) {
      const provisioned = await provisionGuestAccount(c, {
        tenantId,
        candidateUserId: await generateUserIdFromSettings(c.env, tenantId, c.env),
        resumeCredential: {
          credentialHash,
          expiresInDays: RESUME_TTL_SECONDS / 86400,
          guestLifecycle: {
            clientId,
            deletionAfterDays: settings.policy.deletionAfterDays,
            policyVersion: settings.policyVersion,
          },
        },
      });
      if (provisioned.status === 'pending') {
        for (const cookie of c.res.headers.getSetCookie())
          provisioned.response.headers.append('Set-Cookie', cookie);
        return provisioned.response;
      }
      userId = provisioned.userId;
      isNewUser = true;
      const resolved = await resolveAccountDataContextFromHono(c, userId);
      if (resolved.accountId !== provisioned.accountId || resolved.legacyUserId !== userId)
        throw new Error('guest_account_route_mismatch');
    }
    const auth = createAccountAuthContextFromHono(c, tenantId);
    const pii = createPIIContextFromHono(c, tenantId);
    const guestRow = await auth.coreAdapter.queryOne<{
      user_id: string;
      phase: string;
      primary_device_id: string | null;
      primary_resume_credential_hash: string | null;
      devices_json: string;
      created_at: number | string;
      updated_at: number | string;
    }>(
      `SELECT user_id, phase, primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
         FROM guest_accounts
        WHERE tenant_id = ? AND user_id = ?`,
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    );
    const parsedDevices = guestRow ? parseGuestDevicesJson(guestRow.devices_json, guestRow) : [];
    const credential = parsedDevices.find(
      (entry) => entry.resume_credential_hash === credentialHash && entry.is_active === 1
    );
    const credentialCheckTime = Date.now();
    if (
      !guestRow ||
      guestRow.user_id !== userId ||
      !credential ||
      !Number.isFinite(credential.created_at) ||
      credential.created_at + RESUME_TTL_SECONDS * 1000 <= credentialCheckTime ||
      (credential.expires_at !== null && credential.expires_at <= credentialCheckTime)
    ) {
      // Expired or revoked secrets never get reassigned to another subject.
      setCookie(c, GUEST_RESUME_COOKIE, '', {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 0,
      });
      return c.json(
        {
          error: 'invalid_guest_credential',
          error_description: 'The guest credential is no longer valid',
        },
        401
      );
    }
    const lifecycle = await new GuestLifecycleRepository(auth.coreAdapter, tenantId).get(userId);
    const user = await new CanonicalRuntimeUserStore({
      coreAdapter: auth.coreAdapter,
      piiAdapter: pii.defaultPiiAdapter,
      tenantId,
    }).findById(userId);
    if (
      !lifecycle ||
      lifecycle.client_id !== clientId ||
      lifecycle.phase !== 'active' ||
      user?.registration_state !== 'guest'
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_LOGIN_REQUIRED);
    }
    const resumedAt = Date.now();
    let refreshed = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const latestRow =
        attempt === 0
          ? guestRow
          : await auth.coreAdapter.queryOne<{
              user_id: string;
              phase: string;
              primary_device_id: string | null;
              primary_resume_credential_hash: string | null;
              devices_json: string;
              created_at: number | string;
              updated_at: number | string;
            }>(
              `SELECT user_id, phase, primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
                 FROM guest_accounts
                WHERE tenant_id = ? AND user_id = ?`,
              [tenantId, userId],
              { consistencyClass: 'primary_required' }
            );
      if (!latestRow || latestRow.phase !== 'active') break;
      const devices = parseGuestDevicesJson(latestRow.devices_json, latestRow);
      const target = devices.find(
        (entry) =>
          entry.id === credential.id &&
          entry.resume_credential_hash === credentialHash &&
          entry.is_active === 1 &&
          (entry.expires_at === null || entry.expires_at > resumedAt)
      );
      if (!target) break;
      const nextDevices = devices.map((entry) =>
        entry.id === target.id ? { ...entry, last_used_at: resumedAt } : entry
      );
      const prevPrimaryClause =
        latestRow.primary_resume_credential_hash === null
          ? 'primary_resume_credential_hash IS NULL'
          : 'primary_resume_credential_hash = ?';
      const updated = await auth.coreAdapter.execute(
        `UPDATE guest_accounts
            SET devices_json = ?
          WHERE tenant_id = ? AND user_id = ? AND phase = 'active'
            AND devices_json = ? AND ${prevPrimaryClause}`,
        [
          JSON.stringify(nextDevices),
          tenantId,
          userId,
          latestRow.devices_json,
          ...(latestRow.primary_resume_credential_hash === null
            ? []
            : [latestRow.primary_resume_credential_hash]),
        ]
      );
      if (updated.rowsAffected === 1) {
        refreshed = true;
        break;
      }
    }
    if (!refreshed) {
      setCookie(c, GUEST_RESUME_COOKIE, '', {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 0,
      });
      return c.json(
        {
          error: 'invalid_guest_credential',
          error_description: 'The guest credential is no longer valid',
        },
        401
      );
    }
    const ttl = await resolveSessionTtl(c.env, tenantId, 'guest');
    const { stub, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
    await stub.createSessionRpc(
      sessionId,
      userId,
      ttl.seconds,
      {
        ...getSessionClientMetadata(c.req.raw),
        amr: ['anon'],
        acr: 'urn:mace:incommon:iap:anonymous',
        is_guest_session: true,
        client_id: clientId,
        guest_resume_credential_hash: credentialHash,
        guest_resume_credential: true,
      },
      tenantId,
      { kind: 'unchanged', path: 'guest-login' }
    );
    // Recheck after session creation. A concurrent deletion must not publish a usable session.
    const latest = await new GuestLifecycleRepository(auth.coreAdapter, tenantId).get(userId);
    if (latest?.phase !== 'active') {
      await stub.invalidateSessionRpc(sessionId);
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_LOGIN_REQUIRED);
    }
    const ipAddress =
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown';
    const userAgent = c.req.header('User-Agent') || 'unknown';
    // Retry on every resume until the stable audit ID has been accepted. Audit storage treats the
    // ID idempotently, so a response failure after provisioning cannot permanently lose creation
    // evidence or create duplicate records.
    try {
      await createAuditLog(c.env, {
        id: `account-guest-created-${credential.id}`,
        tenantId,
        userId,
        action: 'account.guest.created',
        resource: 'user',
        resourceId: userId,
        ipAddress,
        userAgent,
        metadata: JSON.stringify({ method: 'browser', client_id: clientId }),
        severity: 'info',
      });
    } catch (error) {
      await stub.invalidateSessionRpc(sessionId).catch((invalidateError: unknown) => {
        log.warn(
          'Failed to invalidate unpublished guest session after audit failure',
          { action: 'guest_session_cleanup', tenantId },
          invalidateError as Error
        );
      });
      throw error;
    }
    publishEvent(c, {
      type: AUTH_EVENTS.LOGIN_SUCCEEDED,
      tenantId,
      data: { userId, method: 'guest', clientId, sessionId } satisfies AuthEventData,
    }).catch((error) => {
      log.error('Failed to publish guest login event', { action: 'event_publish' }, error as Error);
    });
    publishEvent(c, {
      type: SESSION_EVENTS.USER_CREATED,
      tenantId,
      data: { sessionId, userId, ttlSeconds: ttl.seconds } satisfies SessionEventData,
    }).catch((error) => {
      log.error(
        'Failed to publish guest session event',
        { action: 'event_publish' },
        error as Error
      );
    });
    const loginAudit = createAuditLog(c.env, {
      tenantId,
      userId,
      action: 'user.login',
      resource: 'session',
      resourceId: sessionId,
      ipAddress,
      userAgent,
      metadata: JSON.stringify({ method: 'guest', is_new_user: isNewUser, client_id: clientId }),
      severity: 'info',
    }).catch((error) => {
      log.error('Failed to create guest login audit', { action: 'audit_log' }, error as Error);
    });
    try {
      c.executionCtx.waitUntil(loginAudit);
    } catch {
      await loginAudit;
    }
    setCookie(c, 'authrim_session', sessionId, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: ttl.seconds,
    });
    setCookie(c, BROWSER_STATE_COOKIE_NAME, await generateBrowserState(sessionId), {
      path: '/',
      secure: true,
      sameSite: getBrowserStateCookieSameSite(c.env),
      maxAge: ttl.seconds,
    });
    c.header('Cache-Control', 'no-store');
    log.info('Guest login completed', {
      action: 'guest_login',
      tenantId,
      userId,
      clientId,
      isNewUser,
    });
    // The login challenge is consumed by the Login UI's normal authorization continuation, preserving OIDC validation.
    return c.json({ success: true });
  } catch (error) {
    log.error('Guest login failed', {}, error as Error);
    const errorResponse =
      createTenantPlacementWriteFenceResponse(c, error) ??
      (await createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR));
    // The resume secret is minted before provisioning. Preserve it on a failed response so a
    // retry can find the already-provisioned account and complete any required audit delivery.
    for (const cookie of c.res.headers.getSetCookie()) {
      errorResponse.headers.append('Set-Cookie', cookie);
    }
    return errorResponse;
  }
}
