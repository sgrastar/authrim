import {
  eligibilityRefusal,
  profileAllowsSignUp,
  registrationRefusalResponse,
  signUpPolicyFor,
} from './registration-policy-gate';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
/**
 * WebAuthn/Passkey Handler
 * Implements Passkey registration and authentication using @simplewebauthn/server
 */

import { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { Env, Session } from '@authrim/ar-lib-core';
import { newAccountRegistrationPendingMark } from '@authrim/ar-lib-core';
import { settleRegistrationPending } from './registration-pending';
import {
  assertGuestCredentialAuthenticationAllowed,
  isAuthenticationMethodUsageAvailable,
  isAllowedOrigin,
  parseAllowedOrigins,
  getSessionStoreBySessionId,
  getSessionStoreForNewSession,
  getSessionClientMetadata,
  getChallengeStoreByChallengeId,
  getChallengeStoreByUserId,
  getTenantIdFromContext,
  getTenantSettingsDocument,
  generateUserIdFromSettings,
  createAuthContextFromHono,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  AR_ERROR_CODES,
  // Event System
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData,
  // Logging
  getLogger,
  createLogger,
  // Audit Log
  createAuditLog,
  // Cookie Configuration
  getAdminCookieSameSite,
  getSessionCookieSameSite,
  // Admin Session Repository
  AdminSessionRepository,
  requireDedicatedAdminDatabaseAdapter,
  scheduleAdminAuthenticationAudit,
  CanonicalRuntimeUserStore,
  advancePasskeyAuthenticationState,
  isAccountAuthenticationDeniedError,
  resolveAccountDataContextFromHono,
  checkEmailRegistration,
} from '@authrim/ar-lib-core';
import {
  buildCanonicalProfileRuntimeUserFields,
  persistRegistrationFieldValuesFromEnv,
  validateRegistrationFieldSubmissionFromEnv,
} from './registration-field-utils';
import { submittedSignUpName } from './signup-name';
import { checkSignUpScreen, signUpScreenRefusalResponse } from './signup-screen-check';
import { resolveSessionTtl } from './session-ttl';
import { sessionTtlForProfile } from './flow-session-profile';
import {
  isAuthenticationMethodUsageEnabled,
  type AuthenticationMethodUsage,
} from './authentication-method-settings';
import { timeAuthRequestDiagnosticOperation } from './request-diagnostics';
import {
  isDeletedDestinationRouteError,
  publishTenantD1PasskeyRoute,
  provisionTenantD1EmailAccount,
  resolvePasskeyProvisioningResumeUserId,
  resolveTenantD1PasskeyAccountRoute,
  resolveTenantD1EmailAccountRoute,
  usesRoutedAccountStorage,
} from './account-provisioning';

// ===== Module-level Logger for Helper Functions =====
const moduleLogger = createLogger().module('PASSKEY');
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { readLiteMode } from './lite-mode';

import type {
  VerifiedRegistrationResponse,
  VerifiedAuthenticationResponse,
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';

// WebAuthn transport types (matches PasskeyRepository.AuthenticatorTransport)
type AuthenticatorTransport = 'usb' | 'nfc' | 'ble' | 'internal' | 'hybrid';

/**
 * Whether the tenant lets passkeys be used for `usage` on these endpoints (null: yes). The answer
 * does not depend on any account, so refusing says nothing about who exists. Settings that cannot
 * be read refuse too: passkeys are on unless the tenant turned them off, and an unreadable switch
 * must not read as "not turned off".
 */
async function rejectIfPasskeyUsageDisabled(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  usage: AuthenticationMethodUsage
): Promise<Response | null> {
  let enabled: boolean;
  try {
    enabled = await isAuthenticationMethodUsageEnabled(c.env, tenantId, 'passkey', usage, {
      strict: true,
    });
  } catch {
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Authentication settings are unavailable.',
      },
      503
    );
  }
  if (enabled) return null;
  return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
    extensions: { authentication_method: 'passkey', usage },
  });
}

function createCanonicalRuntimeUserStore(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  options: { accountScoped?: boolean } = {}
): CanonicalRuntimeUserStore {
  const authCtx = options.accountScoped
    ? createAccountAuthContextFromHono(c, tenantId)
    : createAuthContextFromHono(c, tenantId);
  const piiCtx = createPIIContextFromHono(c, tenantId);
  return new CanonicalRuntimeUserStore({
    coreAdapter: authCtx.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId,
  });
}

/**
 * @simplewebauthn registrationInfo type compatibility layer
 * The library changed its response format across versions, so we need to support both:
 * - v9 and earlier: credentialID, credentialPublicKey, counter at root level
 * - v10+: nested under credential property
 */
interface RegistrationInfoCompat {
  credentialID?: Uint8Array;
  credentialPublicKey?: Uint8Array;
  counter?: number;
  aaguid?: string;
  credential?: {
    id: Uint8Array;
    publicKey: Uint8Array;
    counter: number;
  };
}

/**
 * Get allowed origins from env or KV (Settings Manager format)
 * Priority: env (ALLOWED_ORIGINS) > KV (tenant.allowed_origins) > ISSUER_URL
 */
async function getAllowedOriginsFromKV(env: Env, tenantId: string): Promise<string[]> {
  let allowedOriginsValue: string | undefined;

  const settings = await getTenantSettingsDocument(env, tenantId, 'tenant', {
    // Without the tenant's settings the fallback is at least as strict.
    onUnreadable: 'empty',
  });
  if (settings && typeof settings['tenant.allowed_origins'] === 'string') {
    allowedOriginsValue = settings['tenant.allowed_origins'];
  }

  const allowedOriginsEnv = env.ALLOWED_ORIGINS || allowedOriginsValue || env.ISSUER_URL;
  return parseAllowedOrigins(allowedOriginsEnv);
}

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/$/, '');
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Allow explicitly configured origins and the current request origin.
 *
 * Same-origin WebAuthn requests should not require duplicating the tenant host
 * in tenant.allowed_origins, especially in multi-tenant subdomain deployments.
 */
function isAllowedPasskeyRequestOrigin(
  c: Context<{ Bindings: Env }>,
  originHeader: string | undefined,
  allowedOrigins: string[]
): boolean {
  if (!originHeader) {
    return false;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (isAllowedOrigin(normalizedOrigin, allowedOrigins)) {
    return true;
  }

  try {
    if (normalizeOrigin(new URL(c.req.url).origin) === normalizedOrigin) {
      return true;
    }
  } catch {
    // Ignore malformed or unavailable request URL and fall back to Host header.
  }

  const host = c.req.header('host');
  if (!host) {
    return false;
  }

  const normalizedHost = host.trim().toLowerCase();
  const candidates = new Set<string>([`https://${normalizedHost}`]);

  const hostnameOnly = normalizedHost.split(':')[0];
  if (isLocalHost(hostnameOnly)) {
    candidates.add(`http://${normalizedHost}`);
  }

  return candidates.has(normalizedOrigin);
}

// RP (Relying Party) configuration
const RP_NAME = 'Authrim';

type CredentialIDLike = string | ArrayBuffer | ArrayBufferView;

/**
 * Normalize any credential identifier to an unpadded base64url string.
 * Handles legacy base64-encoded values saved in D1 as well as ArrayBuffer inputs.
 */
function toBase64URLString(input: CredentialIDLike): string {
  if (typeof input === 'string') {
    if (isoBase64URL.isBase64URL(input)) {
      return isoBase64URL.trimPadding(input);
    }

    if (isoBase64URL.isBase64(input)) {
      const buffer = isoBase64URL.toBuffer(input, 'base64');
      return isoBase64URL.fromBuffer(buffer);
    }

    return isoBase64URL.fromUTF8String(input);
  }

  if (input instanceof ArrayBuffer) {
    return isoBase64URL.fromBuffer(new Uint8Array(input));
  }

  const view = input;
  const typedArray = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  // @ts-ignore - TypeScript strict buffer type mismatch
  return isoBase64URL.fromBuffer(typedArray);
}

function normalizeStoredCredentialId(id?: string | null): string | null {
  if (!id) {
    return null;
  }

  return toBase64URLString(id);
}

function matchesPasskeyUserHandle(userHandle: string | undefined, userId: string): boolean {
  return (
    typeof userHandle === 'string' &&
    userHandle.length > 0 &&
    userHandle === isoBase64URL.fromUTF8String(userId)
  );
}

/**
 * Generate registration options for Passkey creation
 * POST /auth/passkey/register/options
 */
export async function passkeyRegisterOptionsHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('PASSKEY');
  try {
    const body = await c.req.json<{
      email?: string;
      userId?: string;
      name?: string;
      custom_fields?: Record<string, unknown>;
      provisioning_token?: string;
      resume_user_id?: string;
    }>();

    const { email, userId, custom_fields, provisioning_token, resume_user_id } = body;
    const name = submittedSignUpName(body.name, custom_fields);
    if (userId) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_LOGIN_REQUIRED);
    }

    // This endpoint only ever creates a new account (an address that has one is a conflict), so
    // it is a sign-up: it works only where the tenant allows passkey sign-up. Decided before any
    // account is looked up or created.
    const signupDisabled = await rejectIfPasskeyUsageDisabled(
      c,
      getTenantIdFromContext(c),
      'signup'
    );
    if (signupDisabled) return signupDisabled;

    const normalizedEmail =
      typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;

    // Validate Origin header against allowlist
    const originHeader = c.req.header('origin');
    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));

    // Reject unauthorized origins
    if (!originHeader || !isAllowedPasskeyRequestOrigin(c, originHeader, allowedOrigins)) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    // Use validated origin for RP ID and origin
    const originUrl = new URL(originHeader);
    const rpID = originUrl.hostname;
    const origin = originHeader;

    const tenantId = getTenantIdFromContext(c);
    const hasProvisioningResumeFields =
      provisioning_token !== undefined || resume_user_id !== undefined;
    let resumedUserId: string | null = null;
    if (hasProvisioningResumeFields) {
      if (provisioning_token === undefined || resume_user_id === undefined) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      resumedUserId = await resolvePasskeyProvisioningResumeUserId(
        c,
        provisioning_token,
        resume_user_id
      );
      if (!resumedUserId) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
    }
    // The attributes against the screen of the Flow step they were entered on (see
    // signup-screen-check.ts), a resumed provisioning's too: its attributes are sent again.
    const screenCheck = await checkSignUpScreen(c, tenantId, {
      customFields: custom_fields,
      name,
    });
    if (!screenCheck.ok) return signUpScreenRefusalResponse(c, screenCheck);
    // Who may sign up, by the registration Flow's policy (registration-policy-gate.ts). This route
    // takes no invitation: a Flow that signs up the invited only is refused here.
    const signUpPolicy = await signUpPolicyFor(c, tenantId);
    const refusal = eligibilityRefusal(signUpPolicy.policy, {
      email: normalizedEmail,
      hasInvitation: false,
    });
    if (refusal) return registrationRefusalResponse(c, signUpPolicy.policy, refusal);
    if (!(await profileAllowsSignUp(c, tenantId, signUpPolicy, 'passkey'))) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    // This route cannot hold a sign-up until its address is checked (`email_check: before`):
    // such a sign-up goes through Direct Auth, which can.
    if (signUpPolicy.fromFlow && signUpPolicy.policy.email_check === 'before' && normalizedEmail) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
        extensions: { reason: 'signup_email_check_required' },
      });
    }
    const customFieldValidation = await validateRegistrationFieldSubmissionFromEnv(
      c.env,
      tenantId,
      {
        ...(custom_fields ?? {}),
        ...(normalizedEmail
          ? { email: normalizedEmail, 'field.canonical.email': normalizedEmail }
          : {}),
        ...(name ? { name, 'field.canonical.name': name } : {}),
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
    const canonicalProfileFields = buildCanonicalProfileRuntimeUserFields({
      ...(custom_fields ?? {}),
      ...customFieldValidation.values,
    });

    // The address of an account deleted within the tenant's retention period, where the tenant
    // blocks re-registration: answered as an address that has an account, after the same lookups
    // (a lookup that fails on a route cached from before the deletion is passed over for it). A
    // resumed provisioning already passed the check.
    const registration = resumedUserId
      ? 'allowed'
      : await checkEmailRegistration(c.env, { tenantId, email: normalizedEmail });
    // A check that could not be made fails every address alike, in use or not.
    if (registration === 'unavailable') {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const blocked = registration === 'blocked';

    // Check if user exists in the canonical runtime user store.
    const tenantD1 = usesRoutedAccountStorage(c);
    const accountRoute = normalizedEmail
      ? await resolveTenantD1EmailAccountRoute(c, normalizedEmail).catch((error: unknown) => {
          if (blocked && isDeletedDestinationRouteError(error)) return 'not_found' as const;
          throw error;
        })
      : 'not_required';
    let runtimeUsers: CanonicalRuntimeUserStore | null = tenantD1
      ? accountRoute === 'resolved'
        ? createCanonicalRuntimeUserStore(c, tenantId, { accountScoped: true })
        : null
      : createCanonicalRuntimeUserStore(c, tenantId);
    let user: { id: string; email: string | null; name: string | null } | null = null;

    const runtimeUser = normalizedEmail ? await runtimeUsers?.findByEmail(normalizedEmail) : null;
    // The account a resumed provisioning made (the user its server-issued token names, never one
    // the request names alone) is that sign-up's own, while it still has no passkey: it goes on
    // with it. Any other account at the address, or one already with a passkey, is in use.
    const resumedAccount =
      runtimeUser !== null &&
      runtimeUser !== undefined &&
      resumedUserId !== null &&
      runtimeUser.id === resumedUserId &&
      !blocked &&
      (
        await (
          tenantD1 && accountRoute
            ? createAccountAuthContextFromHono(c, tenantId)
            : createAuthContextFromHono(c, tenantId)
        ).repositories.passkey.findByUserId(runtimeUser.id)
      ).length === 0;
    if ((runtimeUser && !resumedAccount) || blocked) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    if (runtimeUser && resumedAccount) {
      user = {
        id: runtimeUser.id,
        email: normalizedEmail,
        name: name || normalizedEmail?.split('@')[0] || runtimeUser.id,
      };
    }

    // This route has no mailbox proof. An unverified address must not acquire a passkey that
    // survives when its real owner later signs in with an email code.
    if (normalizedEmail) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
        extensions: { reason: 'signup_email_check_required' },
      });
    }

    // If user doesn't exist, create a new canonical runtime user.
    if (!user) {
      const newUserId = resumedUserId ?? (await generateUserIdFromSettings(c.env, tenantId, c.env));
      const defaultName = name || null;
      const preferredUsername = normalizedEmail?.split('@')[0] ?? newUserId;
      const provisioningRuntimeUser = {
        active: true as const,
        emailVerified: false,
        userType: 'end_user',
        displayName: defaultName,
        sourceRef: 'auth:passkey',
        piiFields: {
          ...canonicalProfileFields.piiFields,
          ...(normalizedEmail ? { email: true } : {}),
          ...(defaultName ? { name: true } : {}),
        },
        sensitiveValues: {
          ...canonicalProfileFields.sensitiveValues,
          ...(normalizedEmail ? { email: normalizedEmail } : {}),
          ...(defaultName ? { name: defaultName } : {}),
        },
        customAttributesJson: JSON.stringify({ preferred_username: preferredUsername }),
      };

      try {
        if (tenantD1) {
          const provisioned = await provisionTenantD1EmailAccount(c, {
            tenantId,
            candidateUserId: newUserId,
            flow: 'passkey',
            email: normalizedEmail,
            runtimeUser: provisioningRuntimeUser,
          });
          if (provisioned.status === 'pending') return provisioned.response;
          await resolveAccountDataContextFromHono(c, provisioned.accountId);
          runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped: true });
          user = {
            id: provisioned.userId,
            email: normalizedEmail,
            name: defaultName || normalizedEmail?.split('@')[0] || provisioned.userId,
          };
        } else {
          await runtimeUsers!.syncUser({
            userId: newUserId,
            email: normalizedEmail,
            name: defaultName,
            active: true,
            emailVerified: false,
            userType: 'end_user',
            sourceRef: 'passkey',
            piiFields: canonicalProfileFields.piiFields,
            sensitiveValues: canonicalProfileFields.sensitiveValues,
            customAttributesJson: provisioningRuntimeUser.customAttributesJson,
            registrationPending: await newAccountRegistrationPendingMark(
              c.env,
              tenantId,
              'passkey'
            ),
          });
        }
      } catch (piiError: unknown) {
        const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, piiError);
        if (writeFenceResponse) return writeFenceResponse;
        // PII Protection: Don't log full error (may contain PII)
        log.error('Failed to create canonical runtime user', {
          action: 'runtime_user_create',
          errorType: piiError instanceof Error ? piiError.name : 'Unknown',
        });
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }

      user ??= {
        id: newUserId,
        email: normalizedEmail,
        name: defaultName || normalizedEmail?.split('@')[0] || newUserId,
      };
    }

    // Get user's existing passkeys via Repository
    const accountScoped = usesRoutedAccountStorage(c) && Boolean(accountRoute);
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const existingPasskeys = await authCtx.repositories.passkey.findByUserId(user.id);

    const excludeCredentials: Array<{
      id: string;
      type: 'public-key';
      transports?: AuthenticatorTransport[];
    }> = existingPasskeys
      .map((pk) => {
        const normalizedId = normalizeStoredCredentialId(pk.credential_id);
        if (!normalizedId) {
          return null;
        }

        return {
          id: normalizedId,
          type: 'public-key' as const,
          transports: pk.transports.length > 0 ? pk.transports : undefined,
        };
      })
      .filter((cred): cred is NonNullable<typeof cred> => cred !== null);

    // Generate registration options
    const encoder = new TextEncoder();
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      // @ts-ignore - TextEncoder.encode() returns compatible Uint8Array
      userID: encoder.encode(user.id),
      userName: normalizedEmail ?? user.id,
      userDisplayName: (user.name as string) || normalizedEmail || user.id,
      excludeCredentials: excludeCredentials,
      // Use platform authenticator (device-bound) for better security
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      attestationType: 'none',
    });

    // Store challenge in ChallengeStore DO for verification (TTL: 5 minutes) (RPC)
    // Use userId-based sharding (UUID, no PII in DO instance name)
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      user.id,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `passkey_reg:${user.id}`,
      tenantId: getTenantIdFromContext(c),
      type: 'passkey_registration',
      userId: user.id,
      challenge: options.challenge,
      ttl: 300, // 5 minutes
      email: normalizedEmail ?? undefined,
      metadata: {
        ...(Object.keys(customFieldValidation.values).length > 0
          ? { custom_fields: customFieldValidation.values }
          : {}),
        // The registration Flow's session profile, kept with the challenge for the session the
        // finished registration makes.
        ...(signUpPolicy.sessionProfileRef !== 'default'
          ? { session_profile_ref: signUpPolicy.sessionProfileRef }
          : {}),
      },
    });

    return c.json({
      options,
      userId: user.id,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    // PII Protection: Don't log full error (may contain user data)
    log.error('Passkey registration options error', {
      action: 'register_options',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Verify Passkey registration
 * POST /auth/passkey/register/verify
 */
export async function passkeyRegisterVerifyHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('PASSKEY');
  try {
    const body = await c.req.json<{
      userId: string;
      credential: RegistrationResponseJSON;
      deviceName?: string;
    }>();

    const { userId, credential, deviceName } = body;

    if (!userId || !credential) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'userId and credential' },
      });
    }

    // Completing a sign-up opens a session: sign-up may have been turned off since the options
    // were issued.
    const signupDisabled = await rejectIfPasskeyUsageDisabled(
      c,
      getTenantIdFromContext(c),
      'signup'
    );
    if (signupDisabled) return signupDisabled;

    // Consume challenge from ChallengeStore DO (atomic operation, RPC)
    // This prevents parallel replay attacks
    // Use userId-based sharding (UUID, no PII) - must match the shard used during options generation
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      userId,
      getTenantIdFromContext(c)
    );

    let challengeData: {
      challenge: string;
      metadata?: {
        custom_fields?: Record<string, unknown>;
        session_profile_ref?: string;
      };
    };
    try {
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: `passkey_reg:${userId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'passkey_registration',
        // No challenge value needed - DO will return it
      })) as typeof challengeData;
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }
    if ((challengeData as { userId?: string }).userId !== userId) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Validate Origin header against allowlist
    const originHeader = c.req.header('origin');
    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));

    // Reject unauthorized origins
    if (!originHeader || !isAllowedPasskeyRequestOrigin(c, originHeader, allowedOrigins)) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    // Use validated origin for RP ID and origin
    const originUrl = new URL(originHeader);
    const rpID = originUrl.hostname;
    const origin = originHeader;

    // Verify registration response
    let verification: VerifiedRegistrationResponse;
    try {
      verification = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge: challengeData.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (error) {
      // PII Protection: Don't log full error
      log.error('Registration verification failed', {
        action: 'register_verify',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED, {
        extensions: {
          webauthn_signal: {
            unknown_credential: true,
          },
        },
      });
    }

    const { verified, registrationInfo } = verification;

    if (!verified || !registrationInfo) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    // Handle @simplewebauthn version compatibility (v9 vs v10+ response format)
    const regInfo = registrationInfo as unknown as RegistrationInfoCompat;
    const credentialID = regInfo.credentialID || regInfo.credential?.id;
    const credentialPublicKey = regInfo.credentialPublicKey || regInfo.credential?.publicKey;
    const counter = regInfo.counter ?? regInfo.credential?.counter ?? 0;

    if (!credentialID || !credentialPublicKey) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    // Convert credentialPublicKey (Uint8Array) to base64
    const publicKeyBase64 = Buffer.from(credentialPublicKey).toString('base64');
    const credentialIDBase64URL = toBase64URLString(credentialID);

    const passkeyId = crypto.randomUUID();
    const now = Date.now();
    const tenantId = getTenantIdFromContext(c);
    // The registration Flow's session profile (kept with the challenge) sets the session.
    let profiled: Awaited<ReturnType<typeof sessionTtlForProfile>>;
    try {
      profiled = await sessionTtlForProfile(
        c,
        tenantId,
        'passkey_registration',
        challengeData.metadata?.session_profile_ref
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
    const sessionTtl = profiled.ttl;

    if (usesRoutedAccountStorage(c)) {
      await resolveAccountDataContextFromHono(c, userId);
    }

    // Step 1: Create session using SessionStore Durable Object (FIRST, sharded) via RPC
    // This ensures that if session creation fails, we don't store the passkey
    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);
    // A registration that fails must not leave a session behind, not even one whose creation
    // committed although its RPC failed. A fresh stub: a failed RPC can break the one it used.
    const endRegistrationSession = async (): Promise<void> => {
      try {
        await getSessionStoreBySessionId(c.env, sessionId, tenantId).stub.invalidateSessionRpc(
          sessionId
        );
      } catch (invalidateError) {
        log.error('Failed to end the session of a failed passkey registration', {
          action: 'session_invalidate',
          errorType: invalidateError instanceof Error ? invalidateError.name : 'Unknown',
        });
      }
    };

    let sessionData: { id: string };
    try {
      const createdSession = (await sessionStore.createSessionRpc(
        sessionId,
        userId,
        sessionTtl.seconds,
        {
          ...getSessionClientMetadata(c.req.raw),
          amr: ['passkey'],
          // Registered with attestation none: no signature proves the key yet, so no assurance
          // level counts this passkey until it signs in.
          unverified_amr: ['passkey'],
          acr: 'urn:mace:incommon:iap:bronze',
          ...profiled.snapshot,
        },
        tenantId,
        { kind: 'unchanged', path: 'passkey:register' }
      )) as Session;
      sessionData = { id: createdSession.id };
    } catch (error) {
      // PII Protection: Don't log full error
      log.error('Failed to create session', {
        action: 'session_create',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      await endRegistrationSession();
      return createErrorResponse(c, AR_ERROR_CODES.SESSION_STORE_ERROR);
    }

    // Step 2: Store passkey in the account database where accounts are routed (either scope).
    // The session is only for a registration that completes: if storing the passkey or reading
    // the user back fails, the session just created is ended before the error is answered.
    let updatedUser: Awaited<ReturnType<CanonicalRuntimeUserStore['findById']>>;
    try {
      const accountScoped = usesRoutedAccountStorage(c);
      const authCtx = accountScoped
        ? createAccountAuthContextFromHono(c, tenantId)
        : createAuthContextFromHono(c, tenantId);
      const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });

      await authCtx.repositories.passkey.create({
        id: passkeyId,
        user_id: userId,
        credential_id: credentialIDBase64URL,
        rp_id: rpID,
        public_key: publicKeyBase64,
        counter,
        transports: (credential.response.transports || []) as AuthenticatorTransport[],
        device_name: deviceName || 'Unknown Device',
        aaguid: regInfo.aaguid ?? null,
      });
      await publishTenantD1PasskeyRoute(c, {
        tenantId,
        userId,
        passkeyId,
        credentialId: credentialIDBase64URL,
        rpId: rpID,
      });

      // Its passkey registered: no longer an unfinished sign-up's account.
      await settleRegistrationPending(authCtx.coreAdapter, tenantId, userId);
      // Registration creates an authenticated session, so retain it as the user's first login.
      await runtimeUsers.touchLastLogin(userId, now);

      // Registering a passkey proves possession of the authenticator, not the email address.
      // Keep email verification tied to email-code or explicit verification flows.
      updatedUser = await runtimeUsers.findById(userId, { includeInactive: true });
      if (!updatedUser) throw new Error('passkey_registration_user_not_found');
    } catch (error) {
      await endRegistrationSession();
      throw error;
    }

    const customFields = challengeData.metadata?.custom_fields;
    if (customFields) {
      try {
        await persistRegistrationFieldValuesFromEnv(c.env, tenantId, userId, customFields);
      } catch (persistError) {
        log.warn(
          'Failed to persist registration field values',
          { action: 'registration_fields_persist' },
          persistError as Error
        );
      }
    }

    // Note: Challenge is already consumed by ChallengeStore DO (atomic operation)
    // No need to explicitly delete - consumed challenges are auto-cleaned by DO

    return c.json({
      verified: true,
      passkeyId,
      sessionId: sessionData.id,
      message: 'Passkey registered successfully',
      userId: userId,
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        email_verified: updatedUser.email_verified,
        created_at: updatedUser.created_at,
        updated_at: updatedUser.updated_at,
        last_login_at: updatedUser.last_login_at,
      },
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    // PII Protection: Don't log full error (may contain credential data)
    log.error('Passkey registration verify error', {
      action: 'register_verify_final',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Generate authentication options for Passkey login
 * POST /auth/passkey/login/options
 */
export async function passkeyLoginOptionsHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('PASSKEY');
  try {
    // Validate Origin header against allowlist
    const originHeader = c.req.header('origin');
    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));

    // Reject unauthorized origins
    if (!originHeader || !isAllowedPasskeyRequestOrigin(c, originHeader, allowedOrigins)) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    // Use validated origin for RP ID
    const originUrl = new URL(originHeader);
    const rpID = originUrl.hostname;

    // Generate authentication options
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      // Always use discoverable credentials. Email collection belongs to OTP or profile flows.
      allowCredentials: [],
    });

    // WebAuthn Level 3: Add hints to influence browser UI
    // 'hybrid' suggests cross-device authentication (1Password, phone as authenticator)
    // 'client-device' suggests platform authenticators (Touch ID, etc.)
    // 'security-key' suggests roaming authenticators (YubiKey, etc.)
    // Order indicates preference - hybrid first for password managers like 1Password
    options.hints = ['hybrid', 'client-device', 'security-key'];

    // Store challenge in ChallengeStore DO for verification (TTL: 5 minutes) (RPC)
    // Use challengeId-based sharding for discoverable credentials (email may not be provided)
    const challengeId = crypto.randomUUID();
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `passkey_auth:${challengeId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'passkey_authentication',
      userId: 'unknown', // Will be determined during verification
      challenge: options.challenge,
      ttl: 300, // 5 minutes
    });

    return c.json({
      options,
      challengeId,
    });
  } catch (error) {
    // PII Protection: Don't log full error (may contain user data)
    log.error('Passkey login options error', {
      action: 'login_options',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Verify Passkey authentication
 * POST /auth/passkey/login/verify
 */
export async function passkeyLoginVerifyHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('PASSKEY');
  try {
    const body = await c.req.json<{
      challengeId: string;
      credential: AuthenticationResponseJSON;
    }>();

    const { challengeId, credential } = body;

    if (!challengeId || !credential) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challengeId and credential' },
      });
    }

    // Consume challenge from ChallengeStore DO (atomic operation, RPC)
    // Use challengeId-based sharding - must match the shard used during options generation
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      getTenantIdFromContext(c)
    );

    let challenge: string;
    try {
      const challengeData = (await challengeStore.consumeChallengeRpc({
        id: `passkey_auth:${challengeId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'passkey_authentication',
      })) as { challenge: string };
      challenge = challengeData.challenge;
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Get credential ID from response
    const credentialIDBase64URL = toBase64URLString(credential.id);

    // Validate Origin before using rpID as part of the credential routing namespace.
    const originHeader = c.req.header('origin');
    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));
    if (!originHeader || !isAllowedPasskeyRequestOrigin(c, originHeader, allowedOrigins)) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }
    const originUrl = new URL(originHeader);
    const rpID = originUrl.hostname;
    const origin = originHeader;

    // Look up passkey via Repository
    const tenantId = getTenantIdFromContext(c);
    let accountRoute;
    try {
      accountRoute = await resolveTenantD1PasskeyAccountRoute(c, {
        credentialId: credentialIDBase64URL,
        rpId: rpID,
      });
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    const accountScoped = usesRoutedAccountStorage(c) && Boolean(accountRoute);
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);

    let passkey = await authCtx.repositories.passkey.findByCredentialId(credentialIDBase64URL);

    // Legacy fallback: credential IDs used to be stored as standard base64
    if (!passkey && isoBase64URL.isBase64URL(credentialIDBase64URL)) {
      const legacyId = isoBase64URL.toBase64(credentialIDBase64URL);
      passkey = await authCtx.repositories.passkey.findByCredentialId(legacyId);

      if (passkey) {
        // Update legacy credential ID to base64url format via Adapter
        await authCtx.coreAdapter.execute(
          'UPDATE passkeys SET credential_id = ? WHERE id = ? AND tenant_id = ?',
          [credentialIDBase64URL, passkey.id, tenantId]
        );
        passkey.credential_id = credentialIDBase64URL;
      }
    }

    if (!passkey) {
      // Publish auth.passkey.failed event (non-blocking)
      // Security: Don't include userId to prevent enumeration
      publishEvent(c, {
        type: AUTH_EVENTS.PASSKEY_FAILED,
        tenantId,
        data: {
          method: 'passkey',
          clientId: 'passkey-auth',
          errorCode: 'credential_not_found',
        } satisfies AuthEventData,
      }).catch((err) => {
        log.error('Failed to publish auth.passkey.failed event', {
          action: 'event_publish',
          errorType: err instanceof Error ? err.name : 'Unknown',
        });
      });

      // Security: Generic message to prevent passkey enumeration
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    if (
      (accountRoute && accountRoute.legacyUserId !== passkey.user_id) ||
      (accountRoute &&
        !matchesPasskeyUserHandle(credential.response.userHandle, passkey.user_id)) ||
      (!accountRoute &&
        credential.response.userHandle !== undefined &&
        !matchesPasskeyUserHandle(credential.response.userHandle, passkey.user_id))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    // Convert stored public key from base64 to Uint8Array
    const normalizedCredentialId = normalizeStoredCredentialId(passkey.credential_id);
    if (!normalizedCredentialId) {
      // PII Protection: Don't log passkey.id
      log.error('Stored credential ID could not be normalized', { action: 'credential_normalize' });
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
    const publicKey = Uint8Array.from(Buffer.from(passkey.public_key, 'base64'));

    // Verify authentication response
    let verification: VerifiedAuthenticationResponse;
    try {
      verification = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: normalizedCredentialId,
          publicKey: publicKey,
          counter: passkey.counter,
        },
        // Explicit (the library default): a sign-in without the user-verified flag is refused.
        requireUserVerification: true,
      });
    } catch (error) {
      // Publish auth.passkey.failed event (non-blocking)
      publishEvent(c, {
        type: AUTH_EVENTS.PASSKEY_FAILED,
        tenantId,
        data: {
          method: 'passkey',
          clientId: 'passkey-auth',
          errorCode: 'verification_exception',
        } satisfies AuthEventData,
      }).catch((err) => {
        log.error('Failed to publish auth.passkey.failed event', {
          action: 'event_publish',
          errorType: err instanceof Error ? err.name : 'Unknown',
        });
      });

      // PII Protection: Don't log full error
      log.error('Authentication verification failed', {
        action: 'login_verify',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    const { verified, authenticationInfo } = verification;

    if (!verified) {
      // Publish auth.passkey.failed event (non-blocking)
      publishEvent(c, {
        type: AUTH_EVENTS.PASSKEY_FAILED,
        tenantId,
        data: {
          method: 'passkey',
          clientId: 'passkey-auth',
          errorCode: 'verification_failed',
        } satisfies AuthEventData,
      }).catch((err) => {
        log.error('Failed to publish auth.passkey.failed event', {
          action: 'event_publish',
          errorType: err instanceof Error ? err.name : 'Unknown',
        });
      });

      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    const proofVerifiedAtMs = Date.now();
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });
    const [accountAuthenticationRecord, responseUser] = await Promise.all([
      runtimeUsers.findAccountAuthenticationState(passkey.user_id),
      runtimeUsers.findAuthenticationResponseUser(passkey.user_id),
    ]);
    if (!accountAuthenticationRecord) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    // The tenant's passkey sign-in switch governs its users (administrators sign in to the
    // console through this endpoint whatever the tenant's end-user settings say).
    if (accountAuthenticationRecord.accountType !== 'admin') {
      let passkeyLogin: boolean;
      try {
        // Strict: a switch that cannot be read must not let a user in.
        passkeyLogin = await isAuthenticationMethodUsageAvailable(
          c.env,
          tenantId,
          'passkey',
          'login',
          { strict: true }
        );
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Authentication settings are unavailable.',
          },
          503
        );
      }
      if (!passkeyLogin) {
        return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
          extensions: { authentication_method: 'passkey', usage: 'login' },
        });
      }
    }
    const authTime = Math.floor(proofVerifiedAtMs / 1000);
    try {
      if (accountAuthenticationRecord.accountType !== 'admin') {
        await assertGuestCredentialAuthenticationAllowed(
          authCtx.coreAdapter,
          tenantId,
          passkey.user_id
        );
      }
      await timeAuthRequestDiagnosticOperation(c, 'auth_passkey_counter_advance', () =>
        advancePasskeyAuthenticationState(
          c.env,
          {
            tenantId,
            userId: passkey.user_id,
            credentialId: passkey.id,
            storedCounter: passkey.counter,
            observedCounter: authenticationInfo.newCounter,
            observedAtMs: proofVerifiedAtMs,
          },
          () => Promise.resolve(accountAuthenticationRecord)
        )
      );
    } catch (error) {
      if (!isAccountAuthenticationDeniedError(error)) {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Authentication state unavailable.',
          },
          503,
          { 'Retry-After': '1' }
        );
      }
      c.executionCtx.waitUntil(
        publishEvent(c, {
          type: AUTH_EVENTS.PASSKEY_FAILED,
          tenantId,
          data: {
            userId: passkey.user_id,
            method: 'passkey',
            clientId: 'passkey-auth',
            errorCode:
              error instanceof Error && error.message === 'passkey_counter_replay'
                ? 'counter_replay'
                : 'user_inactive',
          } satisfies AuthEventData,
        }).catch((eventError: unknown) => {
          log.error('Failed to publish auth.passkey.failed event', {
            action: 'event_publish',
            errorType: eventError instanceof Error ? eventError.name : 'Unknown',
          });
        })
      );
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    const referer = c.req.header('Referer') || '';
    const isAdminContext = referer.includes('/admin');
    const isAdminSessionContext =
      isAdminContext && accountAuthenticationRecord.accountType === 'admin';
    // A tenant in lite mode signs its users in only through the lite Login UI (with its human
    // verification): here, only an administrator signing in to the admin console is let through.
    if (!isAdminSessionContext && (await readLiteMode(c.env, tenantId)) !== 'off') {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    const sessionTtl = await resolveSessionTtl(
      c.env,
      tenantId,
      isAdminSessionContext ? 'admin_passkey' : 'passkey'
    );

    // Create a session only after the user-scoped DO accepted the WebAuthn counter.
    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);

    let sessionData: { id: string };
    try {
      const createdSession = (await sessionStore.createSessionRpc(
        sessionId,
        passkey.user_id,
        sessionTtl.seconds,
        {
          ...getSessionClientMetadata(c.req.raw),
          amr: ['passkey'],
          acr: 'urn:mace:incommon:iap:bronze',
          authTime,
          // When the assertion was verified (milliseconds), for assurance step-ups.
          proven_at: proofVerifiedAtMs,
        },
        tenantId,
        { kind: 'unchanged', path: 'passkey:login' }
      )) as Session;
      sessionData = { id: createdSession.id };
    } catch (error) {
      // PII Protection: Don't log full error
      log.error('Failed to create session', {
        action: 'session_create',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return createErrorResponse(c, AR_ERROR_CODES.SESSION_STORE_ERROR);
    }

    c.executionCtx.waitUntil(
      samlDrAll([
        authCtx.repositories.passkey.mirrorCounterAfterAuth(
          passkey.id,
          authenticationInfo.newCounter
        ),
        runtimeUsers.touchLastLogin(passkey.user_id),
      ]).catch((error: unknown) => {
        log.error('Failed to mirror Passkey authentication state', {
          action: 'passkey_state_mirror',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      })
    );

    // Admin/EndUser Separation: Create session in admin_sessions table for admin users
    // This is required because admin-auth middleware reads from admin_sessions (DB_ADMIN)
    if (accountAuthenticationRecord.accountType === 'admin' && c.env.DB_ADMIN) {
      try {
        const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'passkey-admin');
        const adminSessionRepo = new AdminSessionRepository(adminAdapter, tenantId);

        // Get client IP from Cloudflare header
        const clientIp =
          c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || null;
        const userAgent = c.req.header('User-Agent') || null;

        await adminSessionRepo.createSession({
          id: sessionData.id, // Use same session ID as SessionStore DO
          tenant_id: tenantId,
          admin_user_id: passkey.user_id,
          ip_address: clientIp || undefined,
          user_agent: userAgent || undefined,
          expires_at: Date.now() + sessionTtl.milliseconds,
          mfa_verified: true, // Passkey is MFA
          passkey_credential_id: passkey.credential_id,
        });

        log.info('Admin session created in admin_sessions table', {
          action: 'admin_session_create',
          sessionId: sessionData.id,
        });

        scheduleAdminAuthenticationAudit(c, {
          tenantId,
          action: 'admin.login',
          method: 'passkey',
          adminUserId: passkey.user_id,
          sessionId: sessionData.id,
        });
      } catch (error) {
        // Log but don't fail - SessionStore DO session is already created
        log.error('Failed to create admin session in DB_ADMIN', {
          action: 'admin_session_create',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }

    // Note: Challenge is already consumed by ChallengeStore DO (atomic operation)
    // No need to explicitly delete - consumed challenges are auto-cleaned by DO

    // Publish auth.passkey.succeeded event (non-blocking)
    publishEvent(c, {
      type: AUTH_EVENTS.PASSKEY_SUCCEEDED,
      tenantId,
      data: {
        userId: passkey.user_id,
        method: 'passkey',
        clientId: 'passkey-auth', // Direct passkey auth has no OAuth client
        sessionId: sessionData.id,
      } satisfies AuthEventData,
    }).catch((err) => {
      // Non-blocking: log error but don't fail the request
      log.error('Failed to publish auth.passkey.succeeded event', {
        action: 'event_publish',
        errorType: err instanceof Error ? err.name : 'Unknown',
      });
    });

    // Publish session.user.created event (non-blocking)
    publishEvent(c, {
      type: SESSION_EVENTS.USER_CREATED,
      tenantId,
      data: {
        sessionId: sessionData.id,
        userId: passkey.user_id,
        ttlSeconds: sessionTtl.seconds,
      } satisfies SessionEventData,
    }).catch((err) => {
      log.error('Failed to publish session.user.created event', {
        action: 'event_publish',
        errorType: err instanceof Error ? err.name : 'Unknown',
      });
    });

    // Write audit log for passkey login (non-blocking)
    const ipAddress =
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      c.req.header('X-Real-IP') ||
      'unknown';
    const userAgent = c.req.header('User-Agent') || 'unknown';

    // Schedule audit log with waitUntil to ensure it completes after response
    const auditPromise = createAuditLog(c.env, {
      tenantId,
      userId: passkey.user_id,
      action: 'user.login',
      resource: 'session',
      resourceId: sessionData.id,
      ipAddress,
      userAgent,
      metadata: JSON.stringify({ method: 'passkey', passkey_id: passkey.id }),
      severity: 'info',
    }).catch((err) => {
      log.error('Failed to create audit log for passkey login', {
        action: 'audit_log',
        errorType: err instanceof Error ? err.name : 'Unknown',
      });
    });
    c.executionCtx?.waitUntil(auditPromise);

    // Set session cookie based on validated login context.
    // - Admin UI login by an admin user: 'authrim_admin_session'
    // - Login UI / End-user login: 'authrim_session' for OIDC SSO
    // This allows admin users to also have end-user sessions for SSO testing
    // SameSite is determined dynamically based on origin configuration:
    // - Same origin: 'Lax' (more secure)
    // - Cross origin: 'None' (required for cross-origin)
    const cookieName = isAdminSessionContext ? 'authrim_admin_session' : 'authrim_session';
    const sameSiteFn = isAdminSessionContext ? getAdminCookieSameSite : getSessionCookieSameSite;
    const sameSiteValue = sameSiteFn(c.env);

    // Debug: Log session cookie creation for SSO troubleshooting
    log.info('Setting session cookie', {
      action: 'session_cookie_set',
      cookieName,
      sessionIdPrefix: sessionData.id.substring(0, 30),
      sameSite: sameSiteValue,
      isAdminContext: isAdminSessionContext,
    });

    setCookie(c, cookieName, sessionData.id, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: sameSiteValue,
      maxAge: sessionTtl.seconds,
    });

    return c.json({
      verified: true,
      sessionId: sessionData.id,
      userId: passkey.user_id,
      user: {
        id: responseUser.id,
        email: responseUser.email,
        name: responseUser.name,
        email_verified: responseUser.emailVerified,
        created_at: responseUser.createdAt,
        updated_at: responseUser.updatedAt,
        last_login_at: responseUser.lastLoginAt,
      },
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    // PII Protection: Don't log full error (may contain credential data)
    log.error('Passkey login verify error', {
      action: 'login_verify_final',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
