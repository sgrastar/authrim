/**
 * Admin step-up second factors
 *
 * The current admin's second factors for L2: credentials registered for step-up only, never used
 * to sign in. A WebAuthn second factor must be device-bound (backup eligibility off).
 *
 * Registering needs an L2 receipt once the admin has a second factor. The first one can be
 * registered with a fresh passkey alone, but only inside the admin's one-time enrollment window;
 * after it, an admin without any must go through recovery. The last-resort recovery (setup tool,
 * see admin-last-resort-recovery.ts) opens a short re-enrolment window that allows this once
 * more. Removing needs an L2 receipt and never leaves fewer than the minimum.
 *
 * Endpoints:
 * - GET    /api/admin/me/second-factors                  - List own second factors and the enrollment state
 * - POST   /api/admin/me/second-factors/webauthn/options - Registration options for a security key
 * - POST   /api/admin/me/second-factors/webauthn/verify  - Verify the registration and store it
 * - DELETE /api/admin/me/second-factors/:id              - Revoke a second factor
 *
 * The options/verify pair also registers the new credential of a recovery request
 * (`purpose: 'recovery'`); the request itself is handled in my-second-factor-recovery.ts.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type {
  AdminAuthContext,
  AdminSecondFactor,
  Env,
  StoreChallengeRequest,
} from '@authrim/ar-lib-core';
import {
  ADMIN_KEYRING_DC_API_KEY,
  ADMIN_SECOND_FACTOR_MINIMUM,
  ADMIN_UI_BFF_MODE_HEADER,
  ADMIN_UI_FORWARDED_ORIGIN_HEADER,
  AR_ERROR_CODES,
  AdminPasskeyRepository,
  AdminSecondFactorRepository,
  adminAuthMiddleware,
  adminWebAuthnOriginMatchesRpId,
  createErrorResponse,
  evaluateAdminStepUpEvidence,
  generateId,
  getAdminWebAuthnRpIdForOrigin,
  getChallengeStoreByChallengeId,
  getLogger,
  adminSecondFactorKindsAllowedBy,
  isAdminSecondFactorKindAllowed,
  isAdminStepUpHumanSession,
  readAdminStepUpPolicy,
  requireDedicatedAdminDatabaseAdapter,
  resolveAdminSecondFactorAllowedKinds,
  resolveAdminWebAuthnBrowserOrigin,
  resolveEffectiveSettings,
} from '@authrim/ar-lib-core';
import { generateRegistrationOptions, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { runAuditedAdminMutation } from '../../admin-audited-mutation';
import { refuseAdminFreshAuth, requireAdminStepUp } from '../../admin-step-up-gate';
import {
  fileRecoveryRequest,
  hasAnotherAdmin,
  refuseRecoveryRequest,
} from './my-second-factor-recovery';
import { resolveAaguidAuthenticator } from '@authrim/ar-lib-core/webauthn/aaguid-metadata';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
type HumanSession = AdminAuthContext & { sessionId: string; sessionTenantId: string };

export const mySecondFactorsRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

// An admin manages only their own second factors; what each change needs is checked per route.
mySecondFactorsRouter.use('*', adminAuthMiddleware({}));

const RP_NAME = 'Authrim Admin';
const CHALLENGE_TYPE = 'admin_second_factor_registration';
const CHALLENGE_TTL_SECONDS = 300;
const MAX_LABEL_LENGTH = 64;
const VALID_TRANSPORTS: readonly string[] = [
  'usb',
  'nfc',
  'ble',
  'internal',
  'hybrid',
  'smart-card',
];

type EnrollmentMode = 'first' | 'step_up';
/** A challenge also serves a recovery request, which registers the credential only as pending. */
type ChallengeMode = EnrollmentMode | 'recovery';

interface RegistrationChallenge {
  userId: string;
  challenge: string;
  metadata?: {
    rpID?: string;
    origin?: string;
    sessionId?: string;
    mode?: ChallengeMode;
    label?: string | null;
    /** For an added key: the factor whose L2 receipt authorized it. */
    approvingFactorId?: string | null;
  };
}

interface RegistrationChallengeStore {
  storeChallengeRpc(request: StoreChallengeRequest): Promise<unknown>;
  consumeChallengeRpc(request: { id: string; tenantId: string; type: string }): Promise<unknown>;
}

async function challengeStore(
  env: Env,
  challengeId: string,
  tenantId: string
): Promise<RegistrationChallengeStore> {
  const stub: unknown = await getChallengeStoreByChallengeId(env, challengeId, tenantId);
  return stub as RegistrationChallengeStore;
}

function challengeKey(challengeId: string): string {
  return `${CHALLENGE_TYPE}:${challengeId}`;
}

function setNoStore(c: AdminContext): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function humanSession(auth: AdminAuthContext | undefined): HumanSession | null {
  if (!auth || !isAdminStepUpHumanSession(auth) || !auth.sessionTenantId) return null;
  return auth as HumanSession;
}

function resolveBrowserOrigin(c: AdminContext): string | null {
  return resolveAdminWebAuthnBrowserOrigin({
    env: c.env,
    originHeader: c.req.header('origin'),
    bffModeHeader: c.req.header(ADMIN_UI_BFF_MODE_HEADER),
    forwardedOriginHeader: c.req.header(ADMIN_UI_FORWARDED_ORIGIN_HEADER),
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function readObject(c: AdminContext): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await c.req.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function secondFactorLog(c: AdminContext) {
  return getLogger(c as unknown as Context<{ Bindings: Env }>).module('ADMIN-SECOND-FACTOR');
}

function repository(c: AdminContext): AdminSecondFactorRepository {
  return new AdminSecondFactorRepository(
    requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management')
  );
}

export function presentSecondFactor(factor: AdminSecondFactor) {
  return {
    id: factor.id,
    kind: factor.kind,
    label: factor.label,
    aaguid: factor.aaguid,
    // The authenticator named from its AAGUID, with its icons (display only, never for trust).
    provider: resolveAaguidAuthenticator(factor.aaguid),
    created_at: factor.created_at,
    last_used_at: factor.last_used_at,
    revoked_at: factor.revoked_at,
  };
}

function minimumReached(c: AdminContext): Response {
  return c.json(
    {
      error: 'second_factor_minimum',
      error_description: 'Register another second factor before removing this one',
      minimum: ADMIN_SECOND_FACTOR_MINIMUM,
    },
    409
  );
}

/**
 * How the admin may register now: `step_up` with an L2 receipt once a factor is active, `first`
 * with a fresh passkey inside the enrollment window (or the re-enrolment window the last-resort
 * recovery opened), otherwise `recovery_required`. `graceEndsAt` is when the window that applies
 * closes: the re-enrolment window's end while that one is what allows a first registration.
 */
export async function enrollmentState(
  repo: AdminSecondFactorRepository,
  adminUserId: string,
  now: number
): Promise<{
  mode: EnrollmentMode | 'recovery_required';
  active: AdminSecondFactor[];
  graceEndsAt: number | null;
  reenrollUntil: number | null;
}> {
  const active = await repo.listActiveByUser(adminUserId);
  const graceEndsAt = await repo.getEnrollmentGraceEndsAt(adminUserId);
  const reenrollUntil = await repo.getReenrollWindowEndsAt(adminUserId, now);
  if (active.length > 0) return { mode: 'step_up', active, graceEndsAt, reenrollUntil };
  // The first enrollment is once: an admin whose keys were all revoked recovers instead.
  if (graceEndsAt !== null && now < graceEndsAt && !(await repo.hasEverEnrolled(adminUserId)))
    return { mode: 'first', active, graceEndsAt, reenrollUntil };
  // Unless the last-resort recovery opened a re-enrolment window (revoked keys stay revoked).
  if (reenrollUntil !== null)
    return { mode: 'first', active, graceEndsAt: reenrollUntil, reenrollUntil };
  return { mode: 'recovery_required', active, graceEndsAt, reenrollUntil };
}

/**
 * GET /api/admin/me/second-factors
 */
mySecondFactorsRouter.get('/', async (c) => {
  setNoStore(c);
  const auth = humanSession(c.get('adminAuth'));
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  try {
    const repo = repository(c);
    const state = await enrollmentState(repo, auth.userId, Date.now());
    const factors = await repo.listByUser(auth.userId);
    // Whether Keyring may also be presented through the browser (Digital Credentials API).
    const dcApi = await resolveEffectiveSettings(c.env, 'security', {
      tenantId: auth.sessionTenantId,
    })
      .then((settings) => settings[ADMIN_KEYRING_DC_API_KEY] === true)
      .catch(() => false);
    // Whether the tenant of the session lets an authenticator app be registered and used here.
    const totpAllowed = await readAdminStepUpPolicy(c.env, auth.sessionTenantId)
      .then((policy) =>
        isAdminSecondFactorKindAllowed(
          'totp',
          resolveAdminSecondFactorAllowedKinds(policy.allowedKinds)
        )
      )
      .catch(() => false);
    return c.json({
      second_factors: factors.map(presentSecondFactor),
      active_count: state.active.length,
      minimum: ADMIN_SECOND_FACTOR_MINIMUM,
      enrollment: {
        mode: state.mode,
        first_enrollment_ends_at: state.graceEndsAt,
        reenroll_until: state.reenrollUntil,
      },
      keyring: { dc_api: dcApi },
      totp: { allowed: totpAllowed },
      // A sole administrator cannot request a recovery (nobody could cancel it): the console says
      // so up front instead of after the admin has prepared a new factor.
      recovery: (await hasAnotherAdmin(
        requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management'),
        auth.userId
      ))
        ? { available: true }
        : { available: false, reason: 'sole_admin' },
    });
  } catch (error) {
    secondFactorLog(c).error('Failed to list second factors', {
      action: 'admin_second_factor_list',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/me/second-factors/webauthn/options
 * Body: { rp_id: string, label?: string, purpose?: 'recovery' }
 *
 * With `purpose: 'recovery'` the credential is for a recovery request (see
 * my-second-factor-recovery.ts) instead of being registered directly.
 */
mySecondFactorsRouter.post('/webauthn/options', async (c) => {
  setNoStore(c);
  const auth = humanSession(c.get('adminAuth'));
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);

  const body = await readObject(c);
  if (
    !body ||
    typeof body.rp_id !== 'string' ||
    body.rp_id.length === 0 ||
    (body.label !== undefined &&
      (typeof body.label !== 'string' || body.label.length > MAX_LABEL_LENGTH)) ||
    (body.purpose !== undefined && body.purpose !== 'recovery')
  ) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
  }
  const recovery = body.purpose === 'recovery';
  const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null;

  const browserOrigin = resolveBrowserOrigin(c);
  if (!browserOrigin || !adminWebAuthnOriginMatchesRpId(browserOrigin, body.rp_id)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
  }
  const rpID = getAdminWebAuthnRpIdForOrigin(browserOrigin);
  if (!rpID) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);

  try {
    const adapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management');
    const repo = new AdminSecondFactorRepository(adapter);
    const now = Date.now();
    let mode: ChallengeMode;
    if (recovery) {
      const refused = await refuseRecoveryRequest(c, auth, adapter, now);
      if (refused) return refused;
      mode = 'recovery';
    } else {
      const state = await enrollmentState(repo, auth.userId, now);
      if (state.mode === 'recovery_required') {
        return c.json(
          {
            error: 'second_factor_recovery_required',
            error_description:
              'No second factor is registered and the first-enrollment window has closed',
          },
          403
        );
      }
      if (state.mode === 'first') {
        if (evaluateAdminStepUpEvidence(auth, 'L1', now).missing.length > 0) {
          return refuseAdminFreshAuth(c);
        }
      } else {
        // The receipt is spent here; the challenge below carries the authorization to verify.
        const refused = await requireAdminStepUp(
          c,
          {
            operation: 'admin.second_factor.add',
            targetTenantId: auth.sessionTenantId,
            targetIds: [auth.userId],
          },
          now
        );
        if (refused) return refused;
      }
      mode = state.mode;
    }

    // A first or added key rests on fresh sign-in evidence: the challenge lasts no longer than it.
    let ttl = CHALLENGE_TTL_SECONDS;
    if (mode !== 'recovery') {
      const evidence = evaluateAdminStepUpEvidence(auth, mode === 'step_up' ? 'L2' : 'L1', now);
      if (evidence.freshUntil === undefined) return refuseAdminFreshAuth(c);
      ttl = Math.min(ttl, Math.max(1, Math.floor((evidence.freshUntil - now) / 1000)));
    }

    // Neither a sign-in passkey nor a registered second factor may be registered again.
    const passkeys = await new AdminPasskeyRepository(adapter).getPasskeysByUser(auth.userId);
    const factors = await repo.listByUser(auth.userId);
    const excludeCredentials = [
      ...passkeys.map((passkey) => passkey.credential_id),
      ...factors.flatMap((factor) => (factor.credential_id ? [factor.credential_id] : [])),
    ].map((id) => ({ id, type: 'public-key' as const }));

    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName: auth.email || auth.userId,
      userDisplayName: auth.email || auth.userId,
      userID: Uint8Array.from(new TextEncoder().encode(auth.userId)),
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'discouraged',
        userVerification: 'required',
      },
      timeout: 60000,
    });

    const challengeId = generateId();
    await (
      await challengeStore(c.env, challengeId, auth.sessionTenantId)
    ).storeChallengeRpc({
      id: challengeKey(challengeId),
      tenantId: auth.sessionTenantId,
      type: CHALLENGE_TYPE,
      userId: auth.userId,
      challenge: options.challenge,
      ttl,
      metadata: {
        rpID,
        origin: browserOrigin,
        sessionId: auth.sessionId,
        mode,
        label,
        approvingFactorId: mode === 'step_up' ? (auth.secondFactorId ?? null) : null,
      },
    });

    return c.json({ options, challenge_id: challengeId, mode });
  } catch (error) {
    secondFactorLog(c).error('Failed to create second-factor registration options', {
      action: 'admin_second_factor_options',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/me/second-factors/webauthn/verify
 * Body: { challenge_id: string, credential: RegistrationResponseJSON }
 */
mySecondFactorsRouter.post('/webauthn/verify', async (c) => {
  setNoStore(c);
  const auth = humanSession(c.get('adminAuth'));
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);

  const body = await readObject(c);
  const credential = body?.credential as RegistrationResponseJSON | undefined;
  if (
    !body ||
    typeof body.challenge_id !== 'string' ||
    body.challenge_id.length === 0 ||
    !credential ||
    typeof credential !== 'object' ||
    typeof credential.id !== 'string'
  ) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
  }

  // Single use: consumed before anything else.
  let challengeData: RegistrationChallenge;
  try {
    challengeData = (await (
      await challengeStore(c.env, body.challenge_id, auth.sessionTenantId)
    ).consumeChallengeRpc({
      id: challengeKey(body.challenge_id),
      tenantId: auth.sessionTenantId,
      type: CHALLENGE_TYPE,
    })) as RegistrationChallenge;
  } catch {
    return c.json(
      { error: 'invalid_challenge', error_description: 'Challenge not found or expired' },
      400
    );
  }

  const metadata = challengeData.metadata;
  if (
    challengeData.userId !== auth.userId ||
    metadata?.sessionId !== auth.sessionId ||
    !metadata.origin ||
    !metadata.rpID ||
    (metadata.mode !== 'first' && metadata.mode !== 'step_up' && metadata.mode !== 'recovery') ||
    resolveBrowserOrigin(c) !== metadata.origin
  ) {
    return c.json(
      { error: 'invalid_challenge', error_description: 'Challenge does not match this session' },
      400
    );
  }

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: credential,
      expectedChallenge: challengeData.challenge,
      expectedOrigin: metadata.origin,
      expectedRPID: metadata.rpID,
      requireUserVerification: true,
    });
  } catch {
    return c.json(
      { error: 'verification_failed', error_description: 'Security key was not verified' },
      400
    );
  }
  if (!verification.verified) {
    return c.json(
      { error: 'verification_failed', error_description: 'Security key was not verified' },
      400
    );
  }

  const info = verification.registrationInfo;
  // A credential that can sync (backup eligible) is not independent of the account's devices.
  if (info.credentialDeviceType !== 'singleDevice' || info.credentialBackedUp) {
    return c.json(
      {
        error: 'second_factor_not_device_bound',
        error_description: 'Use a security key or credential that cannot be synced',
      },
      400
    );
  }

  const transports = (credential.response.transports ?? []).filter((transport) =>
    VALID_TRANSPORTS.includes(transport)
  );
  if (metadata.mode === 'recovery') {
    return fileRecoveryRequest(c, auth, {
      credential_id: info.credential.id,
      public_key: bytesToBase64(info.credential.publicKey),
      counter: info.credential.counter,
      transports,
      aaguid: info.aaguid ?? null,
      label: metadata.label ?? null,
    });
  }

  try {
    const repo = repository(c);
    // The evidence the registration rests on must still be fresh when the key is saved.
    if (
      evaluateAdminStepUpEvidence(auth, metadata.mode === 'step_up' ? 'L2' : 'L1', Date.now())
        .missing.length > 0
    ) {
      return c.json(
        {
          error: 'step_up_expired',
          error_description:
            'The sign-in this registration rests on is no longer fresh: start again',
        },
        403
      );
    }
    // An added key was authorized by the factor that issued the receipt: if that factor has been
    // revoked since (and with it the session's evidence), the authorization is gone too.
    if (
      metadata.mode === 'step_up' &&
      (!metadata.approvingFactorId ||
        auth.secondFactorId !== metadata.approvingFactorId ||
        !(await repo.isActive(auth.userId, metadata.approvingFactorId)))
    ) {
      return c.json(
        {
          error: 'step_up_required',
          error_description: 'The security key that approved this registration is no longer active',
        },
        403
      );
    }
    const result = await runAuditedAdminMutation(
      c,
      requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management'),
      async (db) => {
        const inserted = await new AdminSecondFactorRepository(db).insertWebAuthn(
          {
            admin_user_id: auth.userId,
            credential_id: info.credential.id,
            public_key: bytesToBase64(info.credential.publicKey),
            counter: info.credential.counter,
            transports,
            aaguid: info.aaguid ?? null,
            backup_eligible: false,
            backup_state: false,
            label: metadata.label ?? null,
          },
          {
            firstOnly: metadata.mode === 'first',
            sessionId: auth.sessionId,
            ...(metadata.mode === 'step_up' && metadata.approvingFactorId
              ? { approvedBy: { factorId: metadata.approvingFactorId, sessionId: auth.sessionId } }
              : {}),
          }
        );
        return {
          value: inserted,
          audit: inserted.inserted
            ? {
                action: 'admin.second_factor.added',
                resourceType: 'admin_second_factor',
                resourceId: inserted.factor.id,
                result: 'success' as const,
                metadata: { kind: inserted.factor.kind, mode: metadata.mode },
              }
            : null,
        };
      }
    );

    if (!result.inserted && result.reason === 'approval_revoked') {
      return c.json(
        {
          error: 'step_up_required',
          error_description: 'The security key that approved this registration is no longer active',
        },
        403
      );
    }
    if (!result.inserted && result.reason === 'session_ended') {
      return c.json(
        { error: 'session_ended', error_description: 'This session has ended: sign in again' },
        401
      );
    }
    if (!result.inserted && result.reason === 'enrollment_closed') {
      return c.json(
        {
          error: 'second_factor_recovery_required',
          error_description: 'The first-enrollment window has closed',
        },
        403
      );
    }
    if (!result.inserted) {
      return c.json(
        result.reason === 'credential_in_use'
          ? {
              error: 'credential_in_use',
              error_description: 'This credential is already registered',
            }
          : {
              error: 'second_factor_already_enrolled',
              error_description: 'A second factor was registered in the meantime',
            },
        409
      );
    }

    return c.json({ second_factor: presentSecondFactor(result.factor) }, 201);
  } catch (error) {
    secondFactorLog(c).error('Failed to register a second factor', {
      action: 'admin_second_factor_register',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * DELETE /api/admin/me/second-factors/:id
 */
mySecondFactorsRouter.delete('/:id', async (c) => {
  setNoStore(c);
  const auth = humanSession(c.get('adminAuth'));
  if (!auth) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  const id = c.req.param('id');

  try {
    const repo = repository(c);
    const active = await repo.listActiveByUser(auth.userId);
    const target = active.find((factor) => factor.id === id);
    if (!target) {
      return c.json({ error: 'not_found', error_description: 'Second factor not found' }, 404);
    }
    // Only a factor that still satisfies L2 under this tenant's policy counts towards the
    // minimum: one of a kind the tenant has since removed from its allowed list cannot stand in
    // for the last key. A policy that cannot be read refuses, never counts everything.
    let countedKinds: string[];
    try {
      const policy = await readAdminStepUpPolicy(c.env, auth.sessionTenantId);
      countedKinds = adminSecondFactorKindsAllowedBy(
        resolveAdminSecondFactorAllowedKinds(policy.allowedKinds)
      );
    } catch {
      return c.json(
        { error: 'step_up_unavailable', error_description: 'The step-up policy could not be read' },
        503
      );
    }
    const counted = active.filter((factor) => countedKinds.includes(factor.kind));
    // Refused before the receipt is spent; the revocation below checks it again atomically.
    if (countedKinds.includes(target.kind) && counted.length <= ADMIN_SECOND_FACTOR_MINIMUM) {
      return minimumReached(c);
    }
    const refused = await requireAdminStepUp(c, {
      operation: 'admin.second_factor.remove',
      targetTenantId: auth.sessionTenantId,
      targetIds: [id],
    });
    if (refused) return refused;

    const result = await runAuditedAdminMutation(
      c,
      requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management'),
      async (db) => {
        const revoked = await new AdminSecondFactorRepository(db).revoke(auth.userId, id, {
          countedKinds,
        });
        return {
          value: revoked,
          audit: revoked.revoked
            ? {
                action: 'admin.second_factor.revoked',
                resourceType: 'admin_second_factor',
                resourceId: id,
                result: 'success' as const,
              }
            : null,
        };
      }
    );
    if (!result.revoked) {
      return result.reason === 'minimum_reached'
        ? minimumReached(c)
        : c.json({ error: 'not_found', error_description: 'Second factor not found' }, 404);
    }

    return c.json({ revoked: true });
  } catch (error) {
    secondFactorLog(c).error('Failed to revoke a second factor', {
      action: 'admin_second_factor_revoke',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});
