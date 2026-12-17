import {
  eligibilityRefusal,
  notifyExistingAccountSignUp,
  profileAllowsSignUp,
  flowCompletionRedirect,
  registrationRefusalResponse,
  signUpPolicyFor,
} from './registration-policy-gate';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { Env, TotpCredential, TotpProfile } from '@authrim/ar-lib-core';
import {
  accountAuthenticationDenialReason,
  signInAttemptFailureRecorder,
  signInAttemptInteractionMetadata,
} from './sign-in-attempt-recording';
import {
  AR_ERROR_CODES,
  SIGN_IN_ATTEMPT_INTERACTION_HEADER,
  AUTH_EVENTS,
  BROWSER_STATE_COOKIE_NAME,
  CanonicalRuntimeUserStore,
  buildOtpAuthUri,
  createAuditLog,
  createAccountAuthContextFromHono,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  createPIIContextFromHono,
  decryptValue,
  encryptValue,
  generateTotpBackupCodes,
  generateBrowserState,
  generateTotpSecret,
  generateUserIdFromSettings,
  consumeTotpAuthenticationState,
  getBrowserStateCookieSameSite,
  getChallengeStoreByChallengeId,
  getLogger,
  isAccountAuthenticationDeniedError,
  getSessionCookieSameSite,
  getSessionStoreForNewSession,
  getSessionClientMetadata,
  getTenantIdFromContext,
  profileForTotpPreset,
  publishEvent,
  resolvePostLoginRedirectUrl,
  signInAttemptInteractionFromMetadata,
  resolveTotpAttemptLimit,
  resolveAccountDataContextFromHono,
  verifyTotpCode,
  type AuthEventData,
  checkEmailRegistration,
  isInteractionChallengeMismatchError,
  layerTenantSettingsDocument,
} from '@authrim/ar-lib-core';
import {
  interactionChallengeMismatchResponse,
  namedInteractionChallengeRefusal,
  sessionForChallenge,
  sessionTtlForProfile,
} from './flow-session-profile';
import {
  buildCanonicalProfileRuntimeUserFields,
  persistRegistrationFieldValuesFromEnv,
  validateRegistrationFieldSubmissionFromEnv,
} from './registration-field-utils';
import { submittedSignUpName } from './signup-name';
import { checkSignUpScreen, signUpScreenRefusalResponse } from './signup-screen-check';
import {
  consumeAuthorizationChallengeContinuation,
  type AuthorizationChallengeContinuation,
} from './direct-auth';
import { verifyHumanVerificationForAction } from './human-verification';
import { readLiteMode } from './lite-mode';
import {
  isDeletedDestinationRouteError,
  provisionTenantD1EmailAccount,
  resolveTenantD1EmailAccountRoute,
  usesRoutedAccountStorage,
} from './account-provisioning';
import { timeAuthRequestDiagnosticOperation } from './request-diagnostics';
import { invitationHolderForEmail } from '@authrim/ar-lib-core/services/invitation-auth-core';
import {
  completeSignupInvitation,
  invitationDatabase,
  signupInvitationErrorResponse,
  signupInvitationFromMetadata,
  startSignupInvitation,
  type SignupInvitationStart,
} from './invitation-redemption';

const TOTP_LOGIN_CHALLENGE_TTL_SECONDS = 5 * 60;
const TOTP_SIGNUP_CHALLENGE_TTL_SECONDS = 10 * 60;
const MIN_RESPONSE_TIME_MS = 500;
const JITTER_MS = 100;
const AUTHENTICATION_METHODS_CATEGORY = 'authentication-methods';
const MAX_TOTP_LABEL_LENGTH = 100;

type AuthenticationMethodUsage = 'login' | 'signup' | 'reauth' | 'account_link';

interface TotpLoginChallenge {
  userId?: string;
  challenge: string;
  metadata?: {
    identifier_hash?: string;
    credential_count?: number;
    issued_at?: number;
    authorization_challenge_id?: string;
    usage?: 'login' | 'reauth';
  };
}

interface TotpSignupChallenge {
  userId?: string;
  challenge: string;
  metadata?: {
    credential_id?: string;
    authorization_challenge_id?: string;
    email?: string;
    name?: string | null;
    label?: string | null;
    secret_encrypted?: string;
    secret_key_version?: number;
    algorithm?: TotpProfile['algorithm'];
    digits?: TotpProfile['digits'];
    period?: TotpProfile['period'];
    window?: TotpProfile['window'];
    custom_fields?: Record<string, unknown>;
    invite_id?: string;
    invite_reservation_id?: string;
    /** The invitation email-code step proved the sign-up controls this email. */
    email_verified_by_invitation?: boolean;
    session_profile_ref?: string;
    /** The registration interaction the options were made in (checked live then). */
    runtime_interaction_id?: string;
  };
}

async function constantTimeWrapper<T>(operation: () => Promise<T>): Promise<T> {
  const startTime = Date.now();
  const result = await operation();
  const elapsed = Date.now() - startTime;
  const remaining = MIN_RESPONSE_TIME_MS + Math.random() * JITTER_MS - elapsed;
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  return result;
}

function createCanonicalRuntimeUserStore(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): CanonicalRuntimeUserStore {
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  const piiCtx = createPIIContextFromHono(c, tenantId);
  return new CanonicalRuntimeUserStore({
    coreAdapter: authCtx.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId,
  });
}

function normalizeIdentifier(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 1 || normalized.length > 320) return null;
  return normalized;
}

async function sha256Hex(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

async function readAuthenticationMethodSettings(
  env: Env,
  tenantId: string
): Promise<Record<string, unknown>> {
  try {
    const raw = await env.SETTINGS?.get(
      `settings:tenant:${tenantId}:${AUTHENTICATION_METHODS_CATEGORY}`
    );
    let stored: Record<string, unknown> = {};
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      stored = parsed as Record<string, unknown>;
    }
    // The platform's Default methods under the tenant's (the authenticator app is off by default,
    // so an unreadable layer, read as nothing set, leaves it off).
    return await layerTenantSettingsDocument(env, AUTHENTICATION_METHODS_CATEGORY, stored);
  } catch {
    return {};
  }
}

async function isTotpUsageAvailable(
  env: Env,
  tenantId: string,
  usage: AuthenticationMethodUsage
): Promise<boolean> {
  const settings = await readAuthenticationMethodSettings(env, tenantId);
  const legacyEnabled = normalizeBoolean(settings['authentication-methods.totp.enabled'], false);
  const key =
    usage === 'account_link'
      ? 'authentication-methods.totp.account_link_enabled'
      : `authentication-methods.totp.${usage}_enabled`;
  return normalizeBoolean(settings[key], legacyEnabled);
}

async function resolveTotpDefaultAcr(env: Env, tenantId: string): Promise<string> {
  const settings = await readAuthenticationMethodSettings(env, tenantId);
  const raw = settings['authentication-methods.totp.default_acr'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'urn:authrim:aal:2';
}

async function resolveTotpProfile(env: Env, tenantId: string): Promise<TotpProfile> {
  const settings = await readAuthenticationMethodSettings(env, tenantId);
  return profileForTotpPreset(settings['authentication-methods.totp.preset']);
}

function encryptionKeyVersion(env: Env): number {
  return Number.parseInt(env.PII_ENCRYPTION_KEY_VERSION || '1', 10) || 1;
}

function issuerLabel(c: Context<{ Bindings: Env }>): string {
  if (!c.env.ISSUER_URL) return 'Authrim';
  try {
    return new URL(c.env.ISSUER_URL).hostname || 'Authrim';
  } catch {
    return 'Authrim';
  }
}

function normalizeLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized || null;
}

function sanitizeCredential(credential: TotpCredential) {
  return {
    id: credential.id,
    label: credential.label,
    algorithm: credential.algorithm,
    digits: credential.digits,
    period: credential.period,
    window: credential.window,
    status: credential.status,
    created_at: credential.created_at,
    activated_at: credential.activated_at,
    last_used_at: credential.last_used_at,
  };
}

async function createBackupCodes(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string,
  credentialId: string
): Promise<string[] | Response> {
  const secret = c.env.OTP_HMAC_SECRET;
  if (!secret) {
    return createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET);
  }
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  const generated = await generateTotpBackupCodes({
    tenantId,
    userId,
    secret,
    count: 10,
  });
  await authCtx.repositories.totp.replaceBackupCodes(
    userId,
    credentialId,
    generated.map((code) => ({
      user_id: userId,
      credential_id: credentialId,
      code_hash: code.hash,
      code_prefix: code.prefix,
    }))
  );
  return generated.map((code) => code.code);
}

function normalizeSignupEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return null;
  return normalized;
}

function normalizeDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized || null;
}

async function rateLimitTotpLogin(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  key: string
): Promise<Response | null> {
  const limiter = c.env.RATE_LIMITER;
  if (!limiter) return null;
  const id = limiter.idFromName(`totp-login:${tenantId}`);
  const stub = limiter.get(id);
  // The tenant's limit (rate_limit.totp_max_requests per rate_limit.totp_window; 10 per 15
  // minutes by default).
  const limit = await resolveTotpAttemptLimit(c.env, tenantId);
  // The loadTest profile does not raise it: this limit is what keeps authenticator-app codes from
  // being guessed. A conformance run raises it for its tenant through this setting instead.
  const result = await stub.incrementRpc(key, limit);
  if (result.allowed) return null;
  // retry_after also in error_details, which the SDK keeps on the errors it raises.
  return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED, {
    variables: { retry_after: result.retryAfter },
    extensions: {
      retry_after: result.retryAfter,
      error_details: { retry_after: result.retryAfter },
    },
  });
}

function getClientIp(c: Context<{ Bindings: Env }>): string {
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP') ||
    'unknown'
  );
}

async function findRuntimeUserByIdentifier(store: CanonicalRuntimeUserStore, identifier: string) {
  if (identifier.includes('@')) {
    return (
      (await store.findByEmail(identifier, { includeInactive: true })) ??
      (await store.findByPreferredUsername(identifier, { includeInactive: true })) ??
      store.findById(identifier, { includeInactive: true })
    );
  }
  return (
    (await store.findByPreferredUsername(identifier, { includeInactive: true })) ??
    store.findById(identifier, { includeInactive: true })
  );
}

function publishTotpFailure(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  errorCode: string
): void {
  const log = getLogger(c).module('TOTP');
  publishEvent(c, {
    type: AUTH_EVENTS.TOTP_FAILED,
    tenantId,
    data: {
      method: 'totp',
      clientId: 'totp-auth',
      errorCode,
    } satisfies AuthEventData,
  }).catch((err) => {
    log.error(
      'Failed to publish auth.totp.failed event',
      { action: 'event_publish' },
      err as Error
    );
  });
}

export async function totpSignupOptionsHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TOTP');
  try {
    const body = await c.req.json<{
      email?: unknown;
      name?: unknown;
      label?: unknown;
      custom_fields?: unknown;
      authorization_challenge_id?: unknown;
      human_verification_response?: unknown;
      cf_turnstile_response?: unknown;
      invite_token?: unknown;
      invitation_email_proof?: unknown;
    }>();
    const email = normalizeSignupEmail(body.email);
    if (
      body.invite_token !== undefined &&
      (typeof body.invite_token !== 'string' || !body.invite_token)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'invite_token' },
      });
    }
    if (!email) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'email' },
      });
    }
    const displayName = normalizeDisplayName(submittedSignUpName(body.name, body.custom_fields));
    const label = normalizeLabel(body.label) ?? 'Authenticator app';
    if (label.length > MAX_TOTP_LABEL_LENGTH) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'label' },
      });
    }

    const tenantId = getTenantIdFromContext(c);
    if (!(await isTotpUsageAvailable(c.env, tenantId, 'signup'))) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    const humanVerificationError = await verifyHumanVerificationForAction(
      c,
      'signup',
      typeof body.human_verification_response === 'string'
        ? body.human_verification_response
        : typeof body.cf_turnstile_response === 'string'
          ? body.cf_turnstile_response
          : undefined
    );
    if (humanVerificationError) return humanVerificationError;

    const encryptionKey = c.env.PII_ENCRYPTION_KEY;
    if (!encryptionKey || !c.env.OTP_HMAC_SECRET) {
      return createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET);
    }

    const customFields =
      body.custom_fields &&
      typeof body.custom_fields === 'object' &&
      !Array.isArray(body.custom_fields)
        ? (body.custom_fields as Record<string, unknown>)
        : {};
    // The attributes against the screen of the Flow step they were entered on (see
    // signup-screen-check.ts).
    const screenCheck = await checkSignUpScreen(c, tenantId, { customFields, name: displayName });
    if (!screenCheck.ok) return signUpScreenRefusalResponse(c, screenCheck);
    // The registration Flow's policy (registration-policy-gate.ts): who may sign up, asked before
    // anything is looked up about the address.
    // The registration interaction it names must have been started for the request it answers.
    const interactionRefusal = await namedInteractionChallengeRefusal(
      c,
      tenantId,
      undefined,
      typeof body.authorization_challenge_id === 'string' ? body.authorization_challenge_id : null
    );
    if (interactionRefusal) return interactionRefusal;
    const signUpPolicy = await signUpPolicyFor(c, tenantId);
    const refusal = eligibilityRefusal(signUpPolicy.policy, {
      email,
      hasInvitation: typeof body.invite_token === 'string' && body.invite_token.length > 0,
    });
    if (refusal) return registrationRefusalResponse(c, signUpPolicy.policy, refusal);
    if (!(await profileAllowsSignUp(c, tenantId, signUpPolicy, 'totp'))) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    // An authenticator-app sign-up cannot be held until its address is checked: under a Flow that
    // checks it first (`email_check: before`), people sign up by email code or by passkey.
    if (signUpPolicy.fromFlow && signUpPolicy.policy.email_check === 'before') {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
        extensions: { reason: 'signup_email_check_required' },
      });
    }
    const customFieldValidation = await validateRegistrationFieldSubmissionFromEnv(
      c.env,
      tenantId,
      {
        ...customFields,
        email,
        'field.canonical.email': email,
        ...(displayName ? { name: displayName, 'field.canonical.name': displayName } : {}),
      },
      screenCheck.screenFields
    );
    if (!customFieldValidation.ok) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'custom_fields', reason: customFieldValidation.error },
        extensions: customFieldValidation.missingRequiredFields
          ? {
              missing_required_fields: customFieldValidation.missingRequiredFields.map((field) => ({
                field_key: field.fieldKey,
                label: field.label,
                field_type: field.fieldType,
              })),
            }
          : undefined,
      });
    }

    // A recently deleted account's address where the tenant blocks re-registration: answered as
    // an address that has an account, after the same lookups (a lookup that fails on a route
    // cached from before the deletion is passed over for it); checked again at activation.
    const registration = await checkEmailRegistration(c.env, { tenantId, email });
    // A check that could not be made fails every address alike, in use or not.
    if (registration === 'unavailable') {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const blocked = registration === 'blocked';
    const accountRoute = await resolveTenantD1EmailAccountRoute(c, email).catch(
      (error: unknown) => {
        if (blocked && isDeletedDestinationRouteError(error)) return 'not_found' as const;
        throw error;
      }
    );
    const runtimeUsers =
      accountRoute === 'not_found' ? null : createCanonicalRuntimeUserStore(c, tenantId);
    const existingUser = await runtimeUsers?.findByEmail(email, { includeInactive: true });
    if (existingUser || blocked) {
      // Under a registration Flow, what an address in use gets is its policy's (as a passkey
      // sign-up: the owner told by email and the same refusal as any other, or its answer).
      if (signUpPolicy.fromFlow) {
        if (signUpPolicy.policy.duplicate === 'mail' && existingUser && !blocked) {
          await notifyExistingAccountSignUp(c, {
            tenantId,
            userId: existingUser.id,
            email,
          });
          return registrationRefusalResponse(
            c,
            { ...signUpPolicy.policy, denied_response: 'generic' },
            'account_exists'
          );
        }
        return registrationRefusalResponse(c, signUpPolicy.policy, 'account_exists');
      }
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }

    // An invitation is checked and one use reserved for this sign-up (held by its email, so
    // starting again keeps it) before any account exists; activation applies it to the account
    // the activation creates.
    let signupInvitation: Extract<SignupInvitationStart, { ok: true }> | null = null;
    if (typeof body.invite_token === 'string') {
      const started = await startSignupInvitation(c, {
        token: body.invite_token,
        tenantId,
        email,
        holder: await invitationHolderForEmail(email),
        emailProof:
          typeof body.invitation_email_proof === 'string' ? body.invitation_email_proof : undefined,
      });
      if (!started.ok) return signupInvitationErrorResponse(c, started.reason);
      signupInvitation = started;
    }

    const userId = await generateUserIdFromSettings(c.env, tenantId, c.env);
    const profile = await resolveTotpProfile(c.env, tenantId);
    const secret = generateTotpSecret();
    const encrypted = await encryptValue(
      secret,
      encryptionKey,
      'AES-256-GCM',
      encryptionKeyVersion(c.env)
    );
    const credentialId = crypto.randomUUID();
    const now = Date.now();
    const credential: TotpCredential = {
      id: credentialId,
      tenant_id: tenantId,
      user_id: userId,
      secret_encrypted: encrypted.encrypted,
      secret_key_version: encrypted.keyVersion,
      label,
      algorithm: profile.algorithm,
      digits: profile.digits,
      period: profile.period,
      window: profile.window,
      status: 'pending',
      last_used_time_step: null,
      created_at: now,
      activated_at: null,
      last_used_at: null,
    };

    const challengeId = crypto.randomUUID();
    const challengeStore = await getChallengeStoreByChallengeId(c.env, challengeId, tenantId);
    await challengeStore.storeChallengeRpc({
      id: `totp_signup:${challengeId}`,
      tenantId,
      type: 'totp_signup',
      userId,
      challenge: challengeId,
      ttl: TOTP_SIGNUP_CHALLENGE_TTL_SECONDS,
      metadata: {
        credential_id: credentialId,
        // The registration Flow's session profile, for the session the activation makes.
        ...(signUpPolicy.sessionProfileRef !== 'default'
          ? { session_profile_ref: signUpPolicy.sessionProfileRef }
          : {}),
        // The registration interaction it belongs to (a live one, checked when the policy was
        // read): the activation goes to that Flow's destination, not one a later request names.
        ...(signUpPolicy.source === 'interaction'
          ? { runtime_interaction_id: c.req.header(SIGN_IN_ATTEMPT_INTERACTION_HEADER) }
          : {}),
        authorization_challenge_id:
          typeof body.authorization_challenge_id === 'string'
            ? body.authorization_challenge_id
            : undefined,
        email,
        name: displayName,
        label,
        secret_encrypted: encrypted.encrypted,
        secret_key_version: encrypted.keyVersion,
        algorithm: profile.algorithm,
        digits: profile.digits,
        period: profile.period,
        window: profile.window,
        custom_fields: customFieldValidation.values,
        ...(signupInvitation
          ? {
              ...signupInvitation.reservation,
              email_verified_by_invitation: signupInvitation.emailVerified,
            }
          : {}),
      },
    });

    return c.json(
      {
        challenge_id: challengeId,
        expires_in: TOTP_SIGNUP_CHALLENGE_TTL_SECONDS,
        credential: sanitizeCredential(credential),
        secret,
        otpauth_uri: buildOtpAuthUri({
          issuer: issuerLabel(c),
          accountName: email,
          secretBase32: secret,
          profile,
        }),
        profile,
      },
      201
    );
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('TOTP signup options error', { action: 'signup_options' }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function totpSignupActivateHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TOTP');
  let activationStage = 'request_parse';
  try {
    const body = await c.req.json<{
      challenge_id?: unknown;
      code?: unknown;
      defer_authorization_continuation?: unknown;
    }>();
    const challengeId = typeof body.challenge_id === 'string' ? body.challenge_id.trim() : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!challengeId || !code) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challenge_id and code' },
      });
    }

    activationStage = 'policy_check';
    const tenantId = getTenantIdFromContext(c);
    if (!(await isTotpUsageAvailable(c.env, tenantId, 'signup'))) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    const rateLimited = await rateLimitTotpLogin(
      c,
      tenantId,
      `signup-activate:${await sha256Hex(challengeId)}:${await sha256Hex(getClientIp(c))}`
    );
    if (rateLimited) return rateLimited;

    activationStage = 'challenge_read';
    const challengeStore = await getChallengeStoreByChallengeId(c.env, challengeId, tenantId);
    const challengeData = (await challengeStore.getChallengeRpc(
      `totp_signup:${challengeId}`
    )) as TotpSignupChallenge | null;
    let userId = challengeData?.userId;
    const credentialId = challengeData?.metadata?.credential_id;
    if (!userId || !credentialId || challengeData.challenge !== challengeId) {
      log.warn('TOTP signup activation rejected', {
        action: 'signup_activate',
        reason: 'challenge_state_invalid',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    const encryptionKey = c.env.PII_ENCRYPTION_KEY;
    if (!encryptionKey || !c.env.OTP_HMAC_SECRET) {
      return createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET);
    }

    const signupEmail =
      typeof challengeData.metadata?.email === 'string'
        ? normalizeSignupEmail(challengeData.metadata.email)
        : null;
    const metadata = challengeData.metadata ?? {};
    const profile =
      metadata.algorithm && metadata.digits && metadata.period && metadata.window
        ? {
            algorithm: metadata.algorithm,
            digits: metadata.digits,
            period: metadata.period,
            window: metadata.window,
          }
        : null;
    if (!signupEmail || !metadata.secret_encrypted || !metadata.secret_key_version || !profile) {
      log.warn('TOTP signup activation rejected', {
        action: 'signup_activate',
        reason: 'challenge_metadata_invalid',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }
    // Checked again (the address may have been deleted since the sign-up started), and answered as
    // an address in use, after the same steps (a lookup that fails on a route cached from before
    // the deletion is passed over for it).
    const registration = await checkEmailRegistration(c.env, { tenantId, email: signupEmail });
    if (registration === 'unavailable') {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const blocked = registration === 'blocked';
    activationStage = 'account_route';
    const tenantD1 = usesRoutedAccountStorage(c);
    const accountRoute = await resolveTenantD1EmailAccountRoute(c, signupEmail).catch(
      (error: unknown) => {
        if (blocked && isDeletedDestinationRouteError(error)) return 'not_found' as const;
        throw error;
      }
    );
    let runtimeUsers: CanonicalRuntimeUserStore | null =
      accountRoute === 'not_found' ? null : createCanonicalRuntimeUserStore(c, tenantId);
    let runtimeUser = await runtimeUsers?.findById(userId, { includeInactive: true });
    const signupName =
      typeof challengeData.metadata?.name === 'string'
        ? normalizeDisplayName(challengeData.metadata.name)
        : null;
    const customFields = challengeData.metadata?.custom_fields ?? {};
    activationStage = 'code_verify';
    const { decrypted } = await decryptValue(metadata.secret_encrypted, encryptionKey);
    const verification = await verifyTotpCode({
      code,
      secretBase32: decrypted,
      profile,
    });
    if (!verification.valid || verification.timeStep === null) {
      publishTotpFailure(c, tenantId, 'signup_invalid_code');
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    }
    const proofVerifiedAtMs = Date.now();

    const existingByEmail = await runtimeUsers?.findByEmail(signupEmail, {
      includeInactive: true,
    });
    if ((existingByEmail && existingByEmail.id !== userId) || blocked) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    if (!runtimeUser || runtimeUser.active !== 1) {
      const signupEmailVerified =
        runtimeUser?.email_verified === 1 || metadata.email_verified_by_invitation === true;
      const canonicalProfileFields = buildCanonicalProfileRuntimeUserFields({
        ...customFields,
        email: signupEmail,
        'field.canonical.email': signupEmail,
        ...(signupName ? { name: signupName, 'field.canonical.name': signupName } : {}),
      });
      const customAttributesJson =
        runtimeUser?.custom_attributes_json ??
        JSON.stringify({
          preferred_username: signupEmail.split('@')[0],
        });
      if (tenantD1) {
        activationStage = 'account_provision';
        const provisioned = await provisionTenantD1EmailAccount(c, {
          tenantId,
          candidateUserId: userId,
          flow: 'totp',
          email: signupEmail,
          runtimeUser: {
            active: true,
            emailVerified: signupEmailVerified,
            userType: 'end_user',
            displayName: signupName,
            sourceRef: 'auth:totp',
            piiFields: {
              ...canonicalProfileFields.piiFields,
              email: true,
              ...(signupName ? { name: true } : {}),
            },
            sensitiveValues: {
              ...canonicalProfileFields.sensitiveValues,
              email: signupEmail,
              ...(signupName ? { name: signupName } : {}),
            },
            customAttributesJson,
          },
        });
        if (provisioned.status === 'pending') return provisioned.response;
        userId = provisioned.userId;
        activationStage = 'account_context';
        await resolveAccountDataContextFromHono(c, provisioned.accountId);
        runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
      } else {
        await runtimeUsers!.syncUser({
          userId,
          email: signupEmail,
          name: signupName,
          active: true,
          emailVerified: signupEmailVerified,
          userType: 'end_user',
          sourceRef: 'direct_auth_totp',
          piiFields: canonicalProfileFields.piiFields,
          sensitiveValues: canonicalProfileFields.sensitiveValues,
          customAttributesJson,
        });
      }
      runtimeUser = await runtimeUsers!.findById(userId, { includeInactive: true });
    }
    if (!runtimeUsers || !runtimeUser || runtimeUser.active !== 1) {
      log.warn('TOTP signup activation rejected', {
        action: 'signup_activate',
        reason: 'runtime_user_not_ready',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    activationStage = 'credential_write';
    const authCtx = createAccountAuthContextFromHono(c, tenantId);
    let credential = await authCtx.repositories.totp.findById(credentialId);
    if (!credential) {
      credential = await authCtx.repositories.totp.create({
        id: credentialId,
        user_id: userId,
        secret_encrypted: metadata.secret_encrypted,
        secret_key_version: metadata.secret_key_version,
        label:
          typeof metadata.label === 'string' && metadata.label.trim()
            ? metadata.label.trim()
            : 'Authenticator app',
        algorithm: profile.algorithm,
        digits: profile.digits,
        period: profile.period,
        window: profile.window,
        status: 'pending',
      });
    }
    if (credential.user_id !== userId || credential.status !== 'pending') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'credential' },
      });
    }

    const activated = await authCtx.repositories.totp.activate(
      credential.id,
      userId,
      verification.timeStep
    );
    if (!activated || activated.status !== 'active') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'credential' },
      });
    }
    await challengeStore
      .deleteChallengeRpc(`totp_signup:${challengeId}`)
      .catch((error: unknown) => {
        log.error(
          'Failed to delete TOTP signup challenge',
          { action: 'challenge_delete' },
          error as Error
        );
      });

    if (customFields && Object.keys(customFields).length > 0) {
      await persistRegistrationFieldValuesFromEnv(c.env, tenantId, userId, customFields);
    }

    // The use the options step reserved goes to the account this activation created.
    const signupInvitation = signupInvitationFromMetadata(metadata);
    if (signupInvitation) {
      activationStage = 'invitation_apply';
      await completeSignupInvitation(
        {
          invitations: () => invitationDatabase(c, tenantId),
          assignments: authCtx.coreAdapter,
          cache: c.env.REBAC_CACHE,
        },
        log,
        { reservation: signupInvitation, tenantId, userId }
      );
    }

    activationStage = 'backup_codes';
    const backupCodes = await createBackupCodes(c, tenantId, userId, activated.id);
    if (backupCodes instanceof Response) return backupCodes;

    activationStage = 'session_config';
    let signUpSession: Awaited<ReturnType<typeof sessionTtlForProfile>>;
    try {
      signUpSession = await sessionTtlForProfile(
        c,
        tenantId,
        'totp',
        typeof metadata.session_profile_ref === 'string' ? metadata.session_profile_ref : null
      );
    } catch {
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Session settings are unavailable.',
        },
        503
      );
    }
    const sessionTtl = signUpSession.ttl;
    const authTime = Math.floor(proofVerifiedAtMs / 1000);
    const defaultAcr = await resolveTotpDefaultAcr(c.env, tenantId);
    const authorizationChallengeId = challengeData.metadata?.authorization_challenge_id;
    let authorizationContinuation: AuthorizationChallengeContinuation | undefined;
    if (authorizationChallengeId && body.defer_authorization_continuation !== true) {
      const continuation = await consumeAuthorizationChallengeContinuation(
        c,
        tenantId,
        authorizationChallengeId,
        runtimeUser.id,
        authTime,
        new URL(c.req.url).origin,
        'totp',
        proofVerifiedAtMs
      );
      if ('error' in continuation) {
        return continuation.error;
      }
      authorizationContinuation = continuation;
    }

    activationStage = 'session_create';
    const sessionCreatedAtMs = Date.now();
    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
    await sessionStore.createSessionRpc(
      sessionId,
      runtimeUser.id,
      sessionTtl.seconds,
      {
        ...getSessionClientMetadata(c.req.raw),
        email: runtimeUser.email,
        name: runtimeUser.name,
        amr: ['otp', 'totp'],
        acr: defaultAcr,
        authTime,
        // When the code was verified (milliseconds), for assurance step-ups.
        proven_at: proofVerifiedAtMs,
        totp_credential_id: activated.id,
        // The registration interaction it was made in (see login-runtime-flow).
        ...(typeof metadata.runtime_interaction_id === 'string'
          ? { runtime_interaction_id: metadata.runtime_interaction_id }
          : {}),
        ...signUpSession.snapshot,
      },
      tenantId,
      { kind: 'unchanged', path: 'totp:signup' }
    );

    setCookie(c, 'authrim_session', sessionId, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: sessionTtl.seconds,
    });

    const browserState = await generateBrowserState(sessionId);
    setCookie(c, BROWSER_STATE_COOKIE_NAME, browserState, {
      path: '/',
      secure: true,
      sameSite: getBrowserStateCookieSameSite(c.env),
      maxAge: sessionTtl.seconds,
    });

    runtimeUsers.touchLastLogin(runtimeUser.id).catch((error: unknown) => {
      log.error(
        'Failed to update TOTP signup timestamp',
        { action: 'user_update' },
        error as Error
      );
    });

    publishEvent(c, {
      type: AUTH_EVENTS.TOTP_SUCCEEDED,
      tenantId,
      data: {
        userId: runtimeUser.id,
        method: 'totp',
        clientId: 'totp-signup',
        sessionId,
      } satisfies AuthEventData,
    }).catch((err) => {
      log.error(
        'Failed to publish auth.totp.succeeded event',
        { action: 'event_publish' },
        err as Error
      );
    });

    c.executionCtx.waitUntil(
      createAuditLog(c.env, {
        tenantId,
        userId: runtimeUser.id,
        action: 'user.login',
        resource: 'session',
        resourceId: sessionId,
        ipAddress: getClientIp(c),
        userAgent: c.req.header('User-Agent') || 'unknown',
        metadata: JSON.stringify({
          method: 'totp',
          credential_id: activated.id,
          signup: true,
        }),
        severity: 'info',
      }).catch((err) => {
        log.error(
          'Failed to create audit log for TOTP signup',
          { action: 'audit_log' },
          err as Error
        );
      })
    );

    activationStage = 'response_build';
    // An application's continuation first; else the registration Flow's own destination (the
    // registration interaction its options were made in); else the tenant's.
    const postLoginRedirect = authorizationContinuation
      ? authorizationContinuation.redirectUrl
      : ((await flowCompletionRedirect(
          c,
          tenantId,
          typeof metadata.runtime_interaction_id === 'string'
            ? metadata.runtime_interaction_id
            : null
        )) ?? (await resolvePostLoginRedirectUrl(c.env, tenantId)).redirectUrl);

    return c.json({
      ok: true,
      success: true,
      credential: sanitizeCredential(activated),
      backup_codes: backupCodes,
      sessionId,
      expires_in: sessionTtl.seconds,
      session: {
        userId: runtimeUser.id,
        createdAt: sessionCreatedAtMs,
        expiresAt: sessionCreatedAtMs + sessionTtl.milliseconds,
        authTime,
        acr: defaultAcr,
        amr: ['otp', 'totp'],
      },
      user: {
        id: runtimeUser.id,
        email: runtimeUser.email,
        name: runtimeUser.name,
      },
      ...(authorizationContinuation
        ? {
            authorization: {
              challenge_id: authorizationChallengeId,
              type: authorizationContinuation.type,
            },
          }
        : {}),
      redirect_url: postLoginRedirect,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error(
      'TOTP signup activation error',
      { action: 'signup_activate', stage: activationStage },
      error as Error
    );
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function totpLoginStartHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TOTP');
  return constantTimeWrapper(async () => {
    try {
      const body = await c.req.json<{
        identifier?: unknown;
        authorization_challenge_id?: unknown;
        human_verification_response?: unknown;
      }>();
      const identifier = normalizeIdentifier(body.identifier);
      const authorizationChallengeId =
        typeof body.authorization_challenge_id === 'string'
          ? body.authorization_challenge_id.trim()
          : '';
      if (
        (!identifier && !authorizationChallengeId) ||
        (identifier && authorizationChallengeId) ||
        authorizationChallengeId.length > 128
      ) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'identifier or authorization_challenge_id' },
        });
      }

      const tenantId = getTenantIdFromContext(c);
      const usage: 'login' | 'reauth' = authorizationChallengeId ? 'reauth' : 'login';
      if (
        !(await timeAuthRequestDiagnosticOperation(c, 'auth_totp_usage_policy', () =>
          isTotpUsageAvailable(c.env, tenantId, usage)
        ))
      ) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      let boundUserId: string | null = null;
      if (authorizationChallengeId) {
        const authorizationStore = await getChallengeStoreByChallengeId(
          c.env,
          authorizationChallengeId,
          tenantId
        );
        const authorizationChallenge = (await authorizationStore.getChallengeRpc(
          authorizationChallengeId
        )) as {
          tenantId?: string;
          type?: string;
          userId?: string;
          consumed?: boolean;
        } | null;
        if (
          !authorizationChallenge ||
          authorizationChallenge.type !== 'reauth' ||
          authorizationChallenge.consumed === true ||
          (authorizationChallenge.tenantId && authorizationChallenge.tenantId !== tenantId) ||
          !authorizationChallenge.userId ||
          authorizationChallenge.userId === 'anonymous' ||
          authorizationChallenge.userId === 'unknown'
        ) {
          return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
        }
        boundUserId = authorizationChallenge.userId;
      }

      const identifierHash = await sha256Hex(
        authorizationChallengeId ? `reauth:${authorizationChallengeId}` : identifier!
      );
      const ipHash = await sha256Hex(getClientIp(c));
      const rateLimited = await rateLimitTotpLogin(
        c,
        tenantId,
        `start:${identifierHash}:${ipHash}`
      );
      if (rateLimited) return rateLimited;

      // A tenant in lite mode asks for the lite Login UI's proof of work before a TOTP sign-in
      // challenge is made, for the action the server decided (sign-in or re-authentication).
      if ((await readLiteMode(c.env, tenantId)) !== 'off') {
        const humanVerificationError = await verifyHumanVerificationForAction(
          c,
          usage,
          body.human_verification_response
        );
        if (humanVerificationError) return humanVerificationError;
      }

      let accountRouteAvailable = true;
      if (usesRoutedAccountStorage(c)) {
        if (boundUserId) {
          try {
            await resolveAccountDataContextFromHono(c, boundUserId);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'account_data_route_not_found') {
              throw error;
            }
            accountRouteAvailable = false;
          }
        } else {
          accountRouteAvailable =
            (await timeAuthRequestDiagnosticOperation(c, 'auth_totp_account_route', () =>
              resolveTenantD1EmailAccountRoute(c, identifier!)
            )) !== 'not_found';
        }
      }
      const authCtx = accountRouteAvailable ? createAccountAuthContextFromHono(c, tenantId) : null;
      const runtimeUsers = accountRouteAvailable
        ? createCanonicalRuntimeUserStore(c, tenantId)
        : null;
      const runtimeUser = runtimeUsers
        ? await timeAuthRequestDiagnosticOperation(c, 'auth_totp_user_lookup', () =>
            boundUserId
              ? runtimeUsers.findById(boundUserId, { includeInactive: true })
              : findRuntimeUserByIdentifier(runtimeUsers, identifier!)
          )
        : null;
      const activeCredentials =
        runtimeUser && runtimeUser.active === 1 && authCtx
          ? await timeAuthRequestDiagnosticOperation(c, 'auth_totp_credential_lookup', () =>
              authCtx.repositories.totp.findActiveByUserId(runtimeUser.id)
            )
          : [];

      const challengeId = crypto.randomUUID();
      const challengeStore = await getChallengeStoreByChallengeId(c.env, challengeId, tenantId);
      // The Flow interaction this attempt belongs to, once checked (for its failure records).
      let attemptInteraction: Record<string, string>;
      try {
        attemptInteraction = await signInAttemptInteractionMetadata(c, tenantId, undefined, {
          strict: true,
        });
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The sign-in flow is unavailable.',
          },
          503
        );
      }
      await timeAuthRequestDiagnosticOperation(c, 'auth_totp_challenge_store', () =>
        challengeStore.storeChallengeRpc({
          id: `totp_login:${challengeId}`,
          tenantId,
          type: 'totp_login',
          userId: activeCredentials.length > 0 && runtimeUser ? runtimeUser.id : 'unknown',
          challenge: identifierHash,
          ttl: TOTP_LOGIN_CHALLENGE_TTL_SECONDS,
          metadata: {
            identifier_hash: identifierHash,
            credential_count: activeCredentials.length,
            issued_at: Date.now(),
            authorization_challenge_id: authorizationChallengeId || undefined,
            usage,
            ...attemptInteraction,
          },
        })
      );

      return c.json({
        challenge_id: challengeId,
        expires_in: TOTP_LOGIN_CHALLENGE_TTL_SECONDS,
      });
    } catch (error) {
      const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
      if (writeFenceResponse) return writeFenceResponse;
      log.error('TOTP login start error', { action: 'login_start' }, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  });
}

export async function totpLoginVerifyHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TOTP');
  return constantTimeWrapper(async () => {
    try {
      const body = await c.req.json<{
        challenge_id?: unknown;
        code?: unknown;
        authorization_challenge_id?: unknown;
        defer_authorization_continuation?: unknown;
      }>();
      const challengeId = typeof body.challenge_id === 'string' ? body.challenge_id.trim() : '';
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const authorizationChallengeId =
        typeof body.authorization_challenge_id === 'string'
          ? body.authorization_challenge_id.trim()
          : '';
      const deferAuthorizationContinuation = body.defer_authorization_continuation === true;
      if (!challengeId || !code) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'challenge_id and code' },
        });
      }
      if (!/^\d{6}$|^\d{8}$/.test(code.replace(/\s+/g, ''))) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      const tenantId = getTenantIdFromContext(c);
      const challengeStore = await getChallengeStoreByChallengeId(c.env, challengeId, tenantId);
      let challengeData: TotpLoginChallenge;
      try {
        challengeData = (await timeAuthRequestDiagnosticOperation(
          c,
          'auth_totp_challenge_consume',
          () =>
            challengeStore.consumeChallengeRpc({
              id: `totp_login:${challengeId}`,
              tenantId,
              type: 'totp_login',
            })
        )) as TotpLoginChallenge;
      } catch (error) {
        publishTotpFailure(c, tenantId, 'challenge_error');
        log.error('TOTP challenge consume failed', { action: 'challenge_consume' }, error as Error);
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }
      // From here on a failure is recorded with the challenge's Flow interaction, if it has one.
      const knownUserId =
        challengeData.userId && challengeData.userId !== 'unknown' ? challengeData.userId : null;
      const failed = signInAttemptFailureRecorder(
        c,
        tenantId,
        challengeData.metadata,
        'totp',
        knownUserId
      );

      const challengeUsage = challengeData.metadata?.usage === 'reauth' ? 'reauth' : 'login';
      if (!(await isTotpUsageAvailable(c.env, tenantId, challengeUsage))) {
        return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE), 'method_disabled');
      }
      const boundAuthorizationChallengeId = challengeData.metadata?.authorization_challenge_id;
      if (
        boundAuthorizationChallengeId &&
        boundAuthorizationChallengeId !== authorizationChallengeId
      ) {
        publishTotpFailure(c, tenantId, 'authorization_challenge_mismatch');
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
          'challenge_mismatch',
          knownUserId
        );
      }

      const userId = challengeData.userId;
      if (!userId || userId === 'unknown') {
        publishTotpFailure(c, tenantId, 'credential_not_found');
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
          'credential_not_found'
        );
      }

      const encryptionKey = c.env.PII_ENCRYPTION_KEY;
      if (!encryptionKey) {
        log.error('PII_ENCRYPTION_KEY must be configured for TOTP login', {
          action: 'login_verify',
        });
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET),
          'service_unavailable',
          userId
        );
      }

      if (usesRoutedAccountStorage(c)) {
        try {
          await resolveAccountDataContextFromHono(c, userId);
        } catch (error) {
          if (error instanceof Error && error.message === 'account_data_route_not_found') {
            publishTotpFailure(c, tenantId, 'credential_not_found');
            return failed(
              createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
              'credential_not_found',
              userId
            );
          }
          throw error;
        }
      }
      const authCtx = createAccountAuthContextFromHono(c, tenantId);
      const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
      const [accountAuthentication, responseUser, credentials] =
        await timeAuthRequestDiagnosticOperation(c, 'auth_totp_identity_read', () =>
          Promise.all([
            runtimeUsers.findAccountAuthenticationState(userId),
            runtimeUsers.findAuthenticationResponseUser(userId),
            authCtx.repositories.totp.findActiveByUserId(userId),
          ])
        );

      if (!accountAuthentication || credentials.length === 0) {
        publishTotpFailure(c, tenantId, 'credential_not_found');
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
          'credential_not_found',
          userId
        );
      }
      let verifiedCredentialId: string | null = null;
      let verifiedTimeStep: number | null = null;
      let proofVerifiedAtMs: number | null = null;
      for (const credential of credentials) {
        const { decrypted } = await decryptValue(credential.secret_encrypted, encryptionKey);
        const verification = await verifyTotpCode({
          code,
          secretBase32: decrypted,
          profile: {
            algorithm: credential.algorithm,
            digits: credential.digits,
            period: credential.period,
            window: credential.window,
          },
          lastUsedTimeStep: credential.last_used_time_step,
        });
        if (!verification.valid || verification.timeStep === null) {
          continue;
        }
        const acceptedTimeStep = verification.timeStep;
        const observedAtMs = Date.now();
        try {
          await timeAuthRequestDiagnosticOperation(c, 'auth_totp_time_step_consume', () =>
            consumeTotpAuthenticationState(
              c.env,
              {
                tenantId,
                userId,
                credentialId: credential.id,
                storedLastUsedTimeStep: credential.last_used_time_step,
                observedTimeStep: acceptedTimeStep,
                observedAtMs,
              },
              () => Promise.resolve(accountAuthentication)
            )
          );
        } catch (error) {
          if (!isAccountAuthenticationDeniedError(error)) {
            return failed(
              c.json(
                {
                  error: 'temporarily_unavailable',
                  error_description: 'Authentication state unavailable.',
                },
                503,
                { 'Retry-After': '1' }
              ),
              'service_unavailable',
              userId
            );
          }
          publishTotpFailure(c, tenantId, 'replay_detected');
          return failed(
            createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
            accountAuthenticationDenialReason(error),
            userId
          );
        }
        verifiedCredentialId = credential.id;
        verifiedTimeStep = acceptedTimeStep;
        proofVerifiedAtMs = observedAtMs;
        break;
      }

      if (!verifiedCredentialId || verifiedTimeStep === null || proofVerifiedAtMs === null) {
        publishTotpFailure(c, tenantId, 'invalid_code');
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
          'invalid_code',
          userId
        );
      }

      // The Flow the sign-in was started in takes TOTP, and its session profile sets the session.
      let flowSession: Awaited<ReturnType<typeof sessionForChallenge>>;
      try {
        flowSession = await sessionForChallenge(
          c,
          tenantId,
          'totp',
          challengeData.metadata,
          'totp',
          // A challenge bound at the start equals this one (checked above).
          authorizationChallengeId || null
        );
      } catch (error) {
        if (isInteractionChallengeMismatchError(error)) {
          return failed(interactionChallengeMismatchResponse(c), 'challenge_mismatch', userId);
        }
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Session settings are unavailable.',
          },
          503
        );
      }
      if (!flowSession.allowed) {
        return failed(
          createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
            extensions: { authentication_method: 'totp', usage: 'login' },
          }),
          'method_disabled',
          userId
        );
      }
      const sessionTtl = flowSession.profiled.ttl;
      const now = Date.now();
      const authTime = Math.floor(proofVerifiedAtMs / 1000);
      let authorizationContinuation: AuthorizationChallengeContinuation | undefined;
      if (authorizationChallengeId && !deferAuthorizationContinuation) {
        const continuation = await consumeAuthorizationChallengeContinuation(
          c,
          tenantId,
          authorizationChallengeId,
          userId,
          authTime,
          new URL(c.req.url).origin,
          'totp',
          proofVerifiedAtMs
        );
        if ('error' in continuation) {
          return continuation.error;
        }
        authorizationContinuation = continuation;
      }

      const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
      const defaultAcr = await resolveTotpDefaultAcr(c.env, tenantId);
      await timeAuthRequestDiagnosticOperation(c, 'auth_totp_session_create', () =>
        sessionStore.createSessionRpc(
          sessionId,
          userId,
          sessionTtl.seconds,
          {
            ...getSessionClientMetadata(c.req.raw),
            amr: ['otp', 'totp'],
            acr: defaultAcr,
            authTime,
            // When the code was verified (milliseconds), for assurance step-ups.
            proven_at: proofVerifiedAtMs,
            totp_credential_id: verifiedCredentialId,
            // The Flow interaction it was made in (see login-runtime-flow sessionMadeInInteraction).
            ...(flowSession.interactionId
              ? { runtime_interaction_id: flowSession.interactionId }
              : {}),
            ...flowSession.profiled.snapshot,
          },
          tenantId,
          { kind: 'unchanged', path: 'totp:login' }
        )
      );

      setCookie(c, 'authrim_session', sessionId, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: getSessionCookieSameSite(c.env),
        maxAge: sessionTtl.seconds,
      });

      const browserState = await generateBrowserState(sessionId);
      setCookie(c, BROWSER_STATE_COOKIE_NAME, browserState, {
        path: '/',
        secure: true,
        sameSite: getBrowserStateCookieSameSite(c.env),
        maxAge: sessionTtl.seconds,
      });

      c.executionCtx.waitUntil(
        samlDrAll([
          authCtx.repositories.totp.markUsed(verifiedCredentialId, userId, verifiedTimeStep),
          runtimeUsers.touchLastLogin(userId),
        ]).catch((error: unknown) => {
          log.error('Failed to mirror TOTP authentication state', {
            action: 'totp_state_mirror',
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
        })
      );

      publishEvent(c, {
        type: AUTH_EVENTS.TOTP_SUCCEEDED,
        tenantId,
        data: {
          userId,
          method: 'totp',
          clientId: 'totp-auth',
          sessionId,
        } satisfies AuthEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish auth.totp.succeeded event',
          { action: 'event_publish' },
          err as Error
        );
      });

      const auditPromise = createAuditLog(c.env, {
        tenantId,
        userId,
        action: 'user.login',
        resource: 'session',
        resourceId: sessionId,
        ipAddress: getClientIp(c),
        userAgent: c.req.header('User-Agent') || 'unknown',
        metadata: JSON.stringify({
          method: 'totp',
          credential_id: verifiedCredentialId,
        }),
        severity: 'info',
      }).catch((err) => {
        log.error(
          'Failed to create audit log for TOTP login',
          { action: 'audit_log' },
          err as Error
        );
      });
      c.executionCtx.waitUntil(auditPromise);

      // An application's continuation first; else the sign-in Flow's own destination; else the
      // tenant's.
      const postLoginRedirect = authorizationContinuation
        ? authorizationContinuation.redirectUrl
        : ((await flowCompletionRedirect(
            c,
            tenantId,
            signInAttemptInteractionFromMetadata(challengeData.metadata)
          )) ?? (await resolvePostLoginRedirectUrl(c.env, tenantId)).redirectUrl);

      return c.json({
        success: true,
        sessionId,
        expires_in: sessionTtl.seconds,
        session: {
          userId,
          createdAt: now,
          expiresAt: now + sessionTtl.milliseconds,
          authTime,
          acr: defaultAcr,
          amr: ['otp', 'totp'],
        },
        user: {
          id: responseUser.id,
          email: responseUser.email,
          name: responseUser.name,
        },
        ...(authorizationContinuation
          ? {
              authorization: {
                challenge_id: authorizationChallengeId,
                type: authorizationContinuation.type,
              },
            }
          : {}),
        redirect_url: postLoginRedirect,
      });
    } catch (error) {
      const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
      if (writeFenceResponse) return writeFenceResponse;
      log.error('TOTP login verify error', { action: 'login_verify' }, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  });
}
