import { relatedWebAuthnRpId } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import {
  requireDirectServiceFlow,
  isManagedLoginUiReauthentication,
} from './direct-auth-service-flow';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
/**
 * Direct Authentication API Handlers
 *
 * BetterAuth-style API for custom login pages.
 * Uses Authorization Code + PKCE pattern for security.
 *
 * Flow:
 * 1. start: Generate challenge, store with code_challenge, return challenge_id + WebAuthn/email options
 * 2. finish: Verify credential, verify PKCE, return direct_auth_artifact (60s TTL, single-use)
 * 3. token: Legacy token exchange endpoint returns a Phase 1 compatibility error
 *
 * Security:
 * - PKCE required for all flows
 * - Direct Auth artifact: 60 second TTL, single-use
 * - Challenge: 5 minute TTL, atomic consumption
 * - Origin validation via CORS allowlist
 * - No direct token return (artifact intermediate step)
 */

import {
  isAuthenticationMethodUsageEnabled,
  type AuthenticationMethodUsage,
} from './authentication-method-settings';
import { Context } from 'hono';
import { setCookie, getCookie, deleteCookie } from 'hono/cookie';
import { directAuthFlowAllowsMethod } from '@authrim/ar-lib-core/services/direct-auth-flow-policy';
import type { Env, Session } from '@authrim/ar-lib-core';
import {
  newAccountRegistrationPendingMark,
  normalizeMethodHandle,
  SIGN_IN_ATTEMPT_INTERACTION_METADATA_KEY,
  signInAttemptInteractionFromMetadata,
  isInteractionChallengeMismatchError,
  isRegisteredClientOrigin,
  createDerivedSession,
  ensureAccountAuthenticationState,
  reserveGrantBound,
  tier2CodeBound,
} from '@authrim/ar-lib-core';
import { settleRegistrationPending } from './registration-pending';
import {
  NO_POLICY,
  eligibilityRefusal,
  notifyExistingAccountSignUp,
  profileAllowsSignUp,
  flowCompletionRedirect,
  registrationRefusalResponse,
  signUpCodeTtlSeconds,
  signUpPolicyFor,
} from './registration-policy-gate';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import {
  accountAuthenticationDenialReason,
  scheduleSignInAttemptFailure,
  signInAttemptFailureRecorder,
  signInAttemptInteractionMetadata,
} from './sign-in-attempt-recording';
import {
  accountNotFoundResponse,
  unregisteredSignInBehavior,
  signUpAvailableForGuide,
} from './unregistered-signin-guide';
import { getRefreshTokenRotatorStubByJti } from '@authrim/ar-lib-core/services/refresh-token-family-store';
import {
  isAuthenticationMethodUsageAvailable,
  revokeGuestResumeForSession,
  GUEST_RESUME_COOKIE,
  isAllowedOrigin,
  parseAllowedOrigins,
  getSessionStoreBySessionId,
  getSessionStoreForNewSession,
  getSessionClientMetadata,
  isShardedSessionId,
  getChallengeStoreByChallengeId,
  getChallengeStoreByUserId,
  getDefaultTenantId,
  getTenantIdFromContext,
  buildDOKey,
  buildDOInstanceName,
  getTenantSettingsDocument,
  resolveEffectiveSettings,
  computeAAL,
  sessionAssuranceEvidence,
  aalToAcr,
  generateSecureRandomString,
  generateId,
  generateUserIdFromSettings,
  assertGuestCredentialAuthenticationAllowed,
  createAuthContextFromHono,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  AR_ERROR_CODES, // Event System
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData, // Logging
  getLogger, // Audit Log
  createAuditLog, // Timing-safe comparison
  timingSafeEqual, // Cookie Configuration
  getSessionCookieSameSite, // KV Client Cache
  getClient,
  getWebOriginRegistry, // Native SSO logout propagation
  isNativeSSOEnabled,
  surfaceRefusal,
  normalizeDeviceSecretLogoutScope, // Refresh Token
  issuesRefreshTokens,
  listRefreshTokenFamiliesByUser,
  expireRefreshTokenFamiliesByUser,
  createCompatibilityErrorResponse,
  generateBrowserState,
  advancePasskeyAuthenticationState,
  isAccountAuthenticationDeniedError,
  BROWSER_STATE_COOKIE_NAME,
  getBrowserStateCookieSameSite,
  produceNotificationDelivery,
  SIGN_IN_ATTEMPT_INTERACTION_HEADER,
  resolvePostLoginRedirectUrl,
  CanonicalRuntimeUserStore,
  isManagedLoginUiClient,
  validateDPoPProof,
  ensureDatabaseAdapter,
  getTenantMetadataContextFromHono,
  markOtpLoginEmailVerified,
  withGroupInputWrite,
  resolveOtpAccountCoreDataContextByIdentifierFromHono,
  resolveAccountDataContextFromHono,
  type CanonicalOtpLoginUser,
  type DatabaseAdapter,
  CREDENTIALS_SETTINGS_META,
  resolveEmailCodeTtlSeconds,
  resolveEmailSendLimit,
  checkEmailRegistration,
} from '@authrim/ar-lib-core';
import {
  findActiveInvitationByToken,
  findInvitationReservation,
  invitationHolderForEmail,
} from '@authrim/ar-lib-core/services/invitation-auth-core';
import {
  bindSignupInvitation,
  completeSignupInvitation,
  invitationDatabase,
  invitationUnknownOnHost,
  releaseSignupInvitation,
  signupInvitationErrorResponse,
  signupInvitationFromMetadata,
  startSignupInvitation,
  type SignupInvitationReservation,
  type SignupInvitationStart,
} from './invitation-redemption';

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import { isoBase64URL } from '@simplewebauthn/server/helpers';

import type {
  VerifiedRegistrationResponse,
  VerifiedAuthenticationResponse,
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
} from '@simplewebauthn/server';

import {
  generateEmailCode,
  hashEmailCode,
  verifyEmailCodeHash,
  hashEmail,
} from './utils/email-code-utils';
import { getEmailCodeHtml, getEmailCodeText } from './utils/email/templates';
import {
  buildCanonicalProfileRuntimeUserFields,
  persistRegistrationFieldValuesFromEnv,
  validateRegistrationFieldSubmissionFromEnv,
} from './registration-field-utils';
import { submittedSignUpName } from './signup-name';
import { checkSignUpScreen, signUpScreenRefusalResponse } from './signup-screen-check';
import {
  readDeclaredHumanVerificationScreen,
  verifyHumanVerificationForAction,
  type HumanVerificationAction,
} from './human-verification';
import { readLiteMode } from './lite-mode';
import {
  interactionAllowsSignInMethod,
  interactionChallengeMismatchResponse,
  namedInteractionChallengeRefusal,
  sessionTtlForInteraction,
  sessionTtlForProfile,
} from './flow-session-profile';
import {
  continueSAMLChallenge,
  isBrowserSessionOnlyChallenge,
} from './saml-authorization-challenge';
import { verifyEmailVerificationProtocol } from './email-verification-protocol';
import {
  buildAuthorizeContinuationUrl,
  continuationBrowserOrigin,
  createAuthorizationRequestContinuation,
} from './authorization-continuation';
import {
  isDeletedDestinationRouteError,
  publishTenantD1PasskeyRoute,
  provisionTenantD1EmailAccount,
  resolvePasskeyProvisioningResumeUserId,
  resolveTenantD1PasskeyAccountRoute,
  resolveTenantD1EmailAccountRoute,
  usesRoutedAccountStorage,
} from './account-provisioning';
import { getRequestIssuer } from './issuer';
import { revokeSessionDeviceSecrets } from './logout-device-secrets';

// ===== Constants =====

const RP_NAME = 'Authrim';
const CHALLENGE_TTL = 5 * 60; // 5 minutes
const AUTH_CODE_TTL = 60; // 60 seconds, when oauth.auth_code_ttl is not usable
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60; // 30 days
const DIRECT_AUTH_GRANT_REDIRECT_URI = 'https://authrim.local/direct-auth/callback';

type DirectAuthChannel = 'browser' | 'native' | 'server';

type AuthorizationChallengeType = 'login' | 'reauth';

export interface AuthorizationChallengeContinuation {
  redirectUrl: string;
  type: AuthorizationChallengeType;
}

interface AuthorizationChallengeData {
  userId?: string;
  metadata?: Record<string, unknown>;
}

async function guestCredentialDenial(
  c: Context<{ Bindings: Env }>,
  adapter: DatabaseAdapter,
  tenantId: string,
  userId: string
): Promise<Response | null> {
  try {
    await assertGuestCredentialAuthenticationAllowed(adapter, tenantId, userId);
    return null;
  } catch (error) {
    if (isAccountAuthenticationDeniedError(error))
      return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'Authentication state unavailable.' },
      503
    );
  }
}

function isDirectAuthChannel(channel: unknown): channel is DirectAuthChannel {
  return channel === 'browser' || channel === 'native' || channel === 'server';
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

type DirectAuthClientChannelMetadata = {
  application_type?: unknown;
  allowed_channels?: unknown;
  native_channel_allowed?: unknown;
};

export function isDirectAuthClientChannelAllowed(
  client: DirectAuthClientChannelMetadata,
  channel: DirectAuthChannel
): boolean {
  if (channel === 'native' && client.native_channel_allowed === false) {
    return false;
  }

  if (Array.isArray(client.allowed_channels) && client.allowed_channels.length > 0) {
    return client.allowed_channels.includes(channel);
  }

  if (channel === 'native') {
    return client.application_type === 'native';
  }

  if (client.application_type === 'native') {
    return false;
  }

  return true;
}

/**
 * The Flow step handle of the method a Direct Auth artifact was made by: the method, or an
 * external provider's handle for an external IdP login. Null when the artifact names none.
 */
function directSessionMethodHandle(metadata: Record<string, unknown>): string | null {
  const method = typeof metadata.method === 'string' ? metadata.method : '';
  if (method === 'external_idp') {
    for (const key of ['provider_slug', 'provider_id', 'provider']) {
      const value = metadata[key];
      if (typeof value === 'string' && value) return normalizeMethodHandle(value);
    }
    return null;
  }
  if (method === 'passkey_signup') return 'passkey';
  return method || null;
}

async function rejectIfAuthenticationMethodDisabled(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  method: 'passkey' | 'email_otp',
  usage: AuthenticationMethodUsage
): Promise<Response | null> {
  let enabled: boolean;
  try {
    // Strict: a method on by default (passkey) must not stay on because the switch that would
    // turn it off could not be read.
    enabled = await isAuthenticationMethodUsageEnabled(c.env, tenantId, method, usage, {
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
    extensions: {
      authentication_method: method,
      usage,
    },
  });
}

// WebAuthn transport types
type AuthenticatorTransport = 'usb' | 'nfc' | 'ble' | 'internal' | 'hybrid';

// PKCE code_challenge_method (only S256 is supported)
type CodeChallengeMethod = 'S256';

// ===== Type Definitions =====

/**
 * @simplewebauthn registrationInfo type compatibility layer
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

type CredentialIDLike = string | ArrayBuffer | ArrayBufferView;

// ===== Helper Functions =====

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

function originForHost(host: string): string[] {
  const normalizedHost = host.trim().toLowerCase();
  if (!normalizedHost) {
    return [];
  }

  const origins = [`https://${normalizedHost}`];
  const hostnameOnly = normalizedHost.split(':')[0];
  if (isLocalHost(hostnameOnly)) {
    origins.push(`http://${normalizedHost}`);
  }
  return origins;
}

/**
 * Allow Direct Auth browser calls made through the Login UI's same-origin proxy.
 *
 * In custom-domain deployments the browser origin is the tenant login host while
 * the upstream Worker URL may be the API host. The proxy forwards the original
 * host explicitly so the auth worker can still validate the browser origin.
 */
function isSameOriginBrowserRequest(
  c: Context<{ Bindings: Env }>,
  originHeader: string | undefined
): boolean {
  if (!originHeader) {
    return false;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  const candidateOrigins = new Set<string>();

  try {
    candidateOrigins.add(normalizeOrigin(new URL(c.req.url).origin));
  } catch {
    // Ignore malformed or unavailable request URL and fall back to headers.
  }

  for (const headerName of ['x-authrim-forwarded-host', 'x-forwarded-host', 'host']) {
    const headerValue = c.req.header(headerName)?.split(',')[0]?.trim();
    if (!headerValue) {
      continue;
    }
    for (const origin of originForHost(headerValue)) {
      candidateOrigins.add(origin);
    }
  }

  return candidateOrigins.has(normalizedOrigin);
}

/**
 * Allow explicitly configured origins and the current request origin.
 *
 * This keeps same-origin passkey flows working on tenant subdomains even when
 * tenant.allowed_origins has not been populated with the tenant host yet.
 */
async function isAllowedPasskeyRequestOrigin(
  c: Context<{ Bindings: Env }>,
  originHeader: string | undefined,
  allowedOrigins: string[],
  clientId?: string
): Promise<boolean> {
  if (!originHeader) {
    return false;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (isAllowedOrigin(normalizedOrigin, allowedOrigins)) {
    return true;
  }

  if (isSameOriginBrowserRequest(c, originHeader)) return true;
  if (!clientId) return false;
  const tenantId = getTenantIdFromContext(c);
  return isRegisteredClientOrigin(
    createAuthContextFromHono(c, tenantId).coreAdapter,
    tenantId,
    normalizedOrigin,
    clientId
  );
}

function normalizeOriginHeaderValue(originHeader: string | undefined | null): string | undefined {
  if (!originHeader) {
    return undefined;
  }

  try {
    return new URL(originHeader).origin;
  } catch {
    return undefined;
  }
}

export function getDirectAuthWebAuthnOrigin(
  c: Context<{ Bindings: Env }>,
  originHeader: string | undefined
): string | undefined {
  const browserOriginHeader = c.req.header('x-authrim-browser-origin');
  const isLoginUiProxy = c.req.header('x-authrim-ui-proxy') === 'login-ui';
  if (
    isLoginUiProxy &&
    browserOriginHeader &&
    originHeader &&
    isSameOriginBrowserRequest(c, originHeader)
  ) {
    const browserOrigin = normalizeOriginHeaderValue(browserOriginHeader);
    if (browserOrigin) {
      return browserOrigin;
    }
  }

  return normalizeOriginHeaderValue(originHeader);
}

/**
 * Normalize any credential identifier to an unpadded base64url string.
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
 * Verify PKCE code_challenge using S256 method
 * Uses timing-safe comparison to prevent timing attacks
 */
async function verifyPKCE(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const data = encoder.encode(codeVerifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const computed = isoBase64URL.fromBuffer(new Uint8Array(digest));
  // Use timing-safe comparison to prevent timing attacks
  // This handles length differences securely without early return
  return timingSafeEqual(computed, codeChallenge);
}

function metadataString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * A method that can complete a re-authentication. Directory passwords and 'other' methods (DID,
 * an external IdP, SAML) have no re-authentication switch of their own.
 */
export type ReauthProvenMethod = 'passkey' | 'email_otp' | 'totp' | 'directory_password' | 'other';

/**
 * The method a session's authentication proved, from its amr (methods recorded as unverified, such
 * as a passkey only just registered, do not count).
 */
export function reauthProvenMethodFromAmr(
  amr: readonly string[] | undefined,
  unverifiedAmr: readonly string[] = []
): ReauthProvenMethod | undefined {
  const proven = (amr ?? []).filter((method) => !unverifiedAmr.includes(method));
  if (proven.includes('totp')) return 'totp';
  if (proven.includes('passkey')) return 'passkey';
  if (
    proven.some((m) => m === 'otp' || m === 'email_code' || m === 'email_verification_protocol')
  ) {
    return 'email_otp';
  }
  if (proven.includes('pwd')) return 'directory_password';
  if (proven.some((m) => m === 'did' || m === 'external_idp' || m === 'saml')) return 'other';
  return undefined;
}

/**
 * auth_time has whole seconds: an undated sign-in in the same second as the challenge may read up
 * to a second earlier than the challenge's millisecond time. Applies to auth_time only.
 */
const FRESH_SIGN_IN_CLOCK_SKEW_MS = 1000;

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * What a session (or the artifact it is made from) proves for a re-authentication: its method and
 * when that was proven (milliseconds), as one pair. A session proven by several methods records
 * the one a re-authentication takes with its own time (reauth_proven_amr and reauth_proven_at,
 * e.g. the email code of a directory fallback) apart from its oldest proof (proven_at, for
 * assurance), so methods merged in later (an older TOTP) never borrow a newer method's time.
 */
export function reauthProofFromRecord(
  record: Record<string, unknown> | undefined,
  amr: readonly string[] | undefined,
  unverifiedAmr: readonly string[] = []
): { method?: ReauthProvenMethod; provenAtMs?: number } {
  const reauthProvenAt = positiveSafeInteger(record?.reauth_proven_at);
  const reauthProvenAmr = Array.isArray(record?.reauth_proven_amr)
    ? record.reauth_proven_amr.filter((value): value is string => typeof value === 'string')
    : undefined;
  if (reauthProvenAt !== undefined && reauthProvenAmr) {
    // The pair names only methods just proven (a passkey signed for it is no longer unverified).
    const method = reauthProvenMethodFromAmr(reauthProvenAmr);
    return method ? { method, provenAtMs: reauthProvenAt } : {};
  }
  const method = reauthProvenMethodFromAmr(amr, unverifiedAmr);
  if (!method) return {};
  // A login at an external IdP or by SAML proves a re-authentication only with the pair above: the
  // bridge asked the IdP for a new login and verified that one happened. Otherwise the IdP may have
  // answered from a session of its own, however old.
  if (method === 'other' && (amr ?? []).some((m) => m === 'external_idp' || m === 'saml')) {
    return {};
  }
  const provenAtMs = positiveSafeInteger(record?.proven_at);
  return provenAtMs === undefined ? { method } : { method, provenAtMs };
}

/**
 * What an authorization challenge demands of the proof that answers it: made after `issuedAt`
 * (milliseconds). A re-authentication ('reauth') needs a proof the server dated; a sign-in for a
 * client whose SSO is off ('login') accepts an undated proof by its auth_time.
 */
export interface AuthorizationChallengeFreshness {
  kind: 'login' | 'reauth';
  issuedAt: number;
  /** The user a re-authentication was asked of: only a proof by that user answers it. */
  subjectUserId?: string;
  /**
   * Set when the challenge was used (or is gone) and this is what its confirmation says: the user
   * it was continued for, who alone may be given the result again.
   */
  confirmedFor?: string;
  /**
   * The challenge is gone and left no confirmation: nothing answers it (`issuedAt` is then never
   * reached, so that no proof is old enough to count as new).
   */
  gone?: true;
}

/**
 * Whether a proof is too old to answer the challenge. This is the one rule both the continuation
 * and the Login UI runtime (which must not offer a session the continuation would refuse) apply.
 */
export function isProofOlderThanChallengeRequirement(
  freshness: AuthorizationChallengeFreshness,
  authTime: number,
  provenAtMs?: number
): boolean {
  if (freshness.kind === 'reauth') {
    // A proof of unknown time (a session or artifact that did not record one) cannot show it.
    return provenAtMs === undefined || provenAtMs < freshness.issuedAt;
  }
  // A proof the server dated to the millisecond is compared exactly: one made before the challenge
  // (the same instant counts as after) never answers it. Only an auth_time, which is kept in whole
  // seconds, is given the skew of the second it was truncated to.
  if (provenAtMs !== undefined) return provenAtMs < freshness.issuedAt;
  return authTime * 1000 < freshness.issuedAt - FRESH_SIGN_IN_CLOCK_SKEW_MS;
}

async function authorizationConfirmationId(tenantId: string, challengeId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(['authorize_confirmation', tenantId, challengeId]))
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  // Shaped like the random identifiers it replaces.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The confirmation an authorization challenge left when it was continued, if it is still there to
 * be used: who it was made for, the binding that goes with the browser, and what the challenge
 * asked of the proof. Read from the confirmation alone.
 */
async function loadAuthorizationConfirmation(
  env: Env,
  tenantId: string,
  challengeId: string
): Promise<{
  id: string;
  type: AuthorizationChallengeType;
  userId: string;
  issuer: string;
  browserBinding: string;
  metadata: Record<string, unknown>;
} | null> {
  // A store that cannot be read throws: that is not a confirmation that is not there.
  const confirmationId = await authorizationConfirmationId(tenantId, challengeId);
  const store = await getChallengeStoreByChallengeId(env, confirmationId, tenantId);
  const confirmation = (await store.getChallengeRpc(confirmationId)) as {
    tenantId?: string;
    userId?: string;
    consumed?: boolean;
    metadata?: Record<string, unknown>;
  } | null;
  const metadata = confirmation?.metadata;
  const binding = metadata?.browserBinding;
  const type = metadata?.continuation_type;
  const issuer = metadata?.continuation_issuer;
  if (
    !confirmation ||
    !metadata ||
    confirmation.tenantId !== tenantId ||
    confirmation.consumed === true ||
    typeof confirmation.userId !== 'string' ||
    metadata.purpose !== 'authorize_confirmation' ||
    metadata.source_challenge_id !== challengeId ||
    typeof binding !== 'string' ||
    (type !== 'login' && type !== 'reauth') ||
    typeof issuer !== 'string'
  ) {
    return null;
  }
  return {
    id: confirmationId,
    type,
    userId: confirmation.userId,
    issuer,
    browserBinding: binding,
    metadata,
  };
}

/** What the challenge asked of the proof, in the form of the challenge it came from. */
function readConfirmationRequirement(
  metadata: Record<string, unknown>
): AuthorizationChallengeData {
  const requirement = (metadata.continuation_requirement ?? {}) as Record<string, unknown>;
  return {
    userId:
      typeof requirement.session_user_id === 'string' ? requirement.session_user_id : 'anonymous',
    metadata: {
      ...(typeof requirement.fresh_sign_in_after === 'number'
        ? { fresh_sign_in_after: requirement.fresh_sign_in_after }
        : {}),
      ...(typeof requirement.reauth_issued_at === 'number'
        ? { reauth_issued_at: requirement.reauth_issued_at }
        : {}),
      ...(typeof requirement.session_user_id === 'string'
        ? { sessionUserId: requirement.session_user_id }
        : {}),
    },
  };
}

/**
 * The continuation an authorization challenge already gave, if its confirmation is still there to
 * be used and was made for this user: the redirect and the binding that goes with the browser.
 */
async function readAuthorizationContinuation(
  env: Env,
  tenantId: string,
  challengeId: string,
  authenticatedUserId: string,
  browserOrigin: string | undefined
): Promise<{
  type: AuthorizationChallengeType;
  redirectUrl: string;
  browserBinding: string;
  requirement: AuthorizationChallengeData;
} | null> {
  const confirmation = await loadAuthorizationConfirmation(env, tenantId, challengeId);
  if (!confirmation || confirmation.userId !== authenticatedUserId) return null;
  return {
    type: confirmation.type,
    browserBinding: confirmation.browserBinding,
    redirectUrl: buildAuthorizeContinuationUrl(
      { issuer: confirmation.issuer },
      confirmation.id,
      confirmation.issuer,
      undefined,
      browserOrigin
    ),
    requirement: readConfirmationRequirement(confirmation.metadata),
  };
}

export async function consumeAuthorizationChallengeContinuation(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  challengeId: string,
  authenticatedUserId: string,
  authTime: number,
  fallbackIssuer: string,
  /**
   * The method that proved the user. A re-authentication needs one (an unknown method, such as a
   * just-registered passkey, cannot complete it) and requires its re-authentication switch.
   */
  provenMethod?: ReauthProvenMethod,
  /** When the proof was verified (milliseconds), if known: freshness is then judged exactly. */
  provenAtMs?: number
): Promise<AuthorizationChallengeContinuation | { error: Response }> {
  const env = c.env;
  const challengeStore = await getChallengeStoreByChallengeId(env, challengeId, tenantId);

  const refuse = (status: number, error: string, description: string) => ({
    error: new Response(JSON.stringify({ error, error_description: description }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  /**
   * Whether this proof may answer the challenge: the re-authentication method, the proof's age
   * (a re-authentication, or a sign-in for a client whose SSO is off, is answered only by a proof
   * made after it was asked for; a proof of unknown time falls back to its auth_time or, for a
   * re-authentication, cannot show it) and the user a re-authentication was issued for.
   */
  const refusalFor = async (
    kind: AuthorizationChallengeType,
    challengeData: AuthorizationChallengeData
  ): Promise<{ error: Response } | null> => {
    if (
      kind === 'reauth' &&
      (!provenMethod ||
        (provenMethod !== 'directory_password' &&
          provenMethod !== 'other' &&
          !(await isAuthenticationMethodUsageAvailable(env, tenantId, provenMethod, 'reauth', {
            strict: true,
          }).catch(() => false))))
    ) {
      return refuse(403, 'access_denied', 'This method cannot be used to re-authenticate');
    }
    const challengeMetadata = challengeData.metadata || {};
    const freshSignInAfter = challengeMetadata.fresh_sign_in_after;
    if (
      kind === 'login' &&
      typeof freshSignInAfter === 'number' &&
      isProofOlderThanChallengeRequirement(
        { kind: 'login', issuedAt: freshSignInAfter },
        authTime,
        provenAtMs
      )
    ) {
      return refuse(403, 'login_required', 'Sign in again to continue to this application');
    }
    const reauthIssuedAt = challengeMetadata.reauth_issued_at;
    if (
      kind === 'reauth' &&
      typeof reauthIssuedAt === 'number' &&
      isProofOlderThanChallengeRequirement(
        { kind: 'reauth', issuedAt: reauthIssuedAt },
        authTime,
        provenAtMs
      )
    ) {
      return refuse(403, 'login_required', 'Authenticate again to complete the re-authentication');
    }
    const expectedUser =
      kind === 'reauth'
        ? metadataString(challengeMetadata, 'sessionUserId') || challengeData.userId
        : undefined;
    if (expectedUser && expectedUser !== authenticatedUserId) {
      return refuse(
        403,
        'access_denied',
        'Authenticated user does not match the re-authentication challenge'
      );
    }
    return null;
  };

  // Judge the proof before the challenge is used up: a refused proof (an artifact older than the
  // challenge, another user's session) must leave the challenge for the proof that answers it. A
  // challenge's metadata never changes once stored, so what was read here is what is consumed;
  // the consumed record is judged again all the same.
  let preKind: AuthorizationChallengeType | undefined;
  let stored:
    | (AuthorizationChallengeData & { tenantId?: string; type?: string })
    | null
    | undefined;
  try {
    stored = (await challengeStore.getChallengeRpc(challengeId)) as typeof stored;
  } catch {
    // Not "no such challenge": consuming now could use it up for a proof that is then refused
    // (an older artifact), so the caller tries again once the store answers.
    return refuse(503, 'temporarily_unavailable', 'The authorization request could not be checked');
  }
  if (
    stored &&
    stored.tenantId === tenantId &&
    (stored.type === 'login' || stored.type === 'reauth')
  ) {
    preKind = stored.type;
    const refusal = await refusalFor(preKind, stored);
    if (refusal) return refusal;
    // The challenge of a SAML request is judged as above but continued by the SSO endpoint, not
    // /authorize, and is not used up (see saml-authorization-challenge.ts).
    const samlContinuation = continueSAMLChallenge(stored, tenantId);
    if (samlContinuation) {
      return samlContinuation.kind === 'continue'
        ? { type: samlContinuation.type, redirectUrl: samlContinuation.redirectUrl }
        : refuse(400, 'invalid_request', 'Authorization challenge is invalid or expired');
    }
  }

  // A challenge already continued (or gone since) is continued again only to give the same result
  // back: the earlier attempt may have ended, after the continuation was made, before its caller
  // learned of it. What the confirmation says of itself is enough: it was made for one user, from
  // this challenge, and expires shortly; the challenge need not still be there.
  if (stored === null || (stored as { consumed?: boolean } | undefined)?.consumed === true) {
    let repeated: Awaited<ReturnType<typeof readAuthorizationContinuation>>;
    try {
      repeated = await readAuthorizationContinuation(
        env,
        tenantId,
        challengeId,
        authenticatedUserId,
        await continuationBrowserOrigin(c)
      );
    } catch {
      return refuse(
        503,
        'temporarily_unavailable',
        'The authorization request could not be checked'
      );
    }
    if (repeated) {
      // The same terms as the first time, whatever has become of the challenge.
      const repeatedRefusal = await refusalFor(repeated.type, repeated.requirement);
      if (repeatedRefusal) return repeatedRefusal;
      c.header(
        'Set-Cookie',
        `authrim_authorize_confirmation=${encodeURIComponent(repeated.browserBinding)}; Path=/authorize; HttpOnly; SameSite=${getSessionCookieSameSite(env)}; Secure; Max-Age=120`,
        { append: true }
      );
      return { type: repeated.type, redirectUrl: repeated.redirectUrl };
    }
    return refuse(400, 'invalid_request', 'Authorization challenge is invalid or expired');
  }

  let challengeData: AuthorizationChallengeData;
  let type: AuthorizationChallengeType;
  const kinds: AuthorizationChallengeType[] =
    preKind === 'reauth' ? ['reauth', 'login'] : ['login', 'reauth'];
  try {
    challengeData = (await challengeStore.consumeChallengeRpc({
      id: challengeId,
      tenantId,
      type: kinds[0],
      challenge: challengeId,
    })) as AuthorizationChallengeData;
    type = kinds[0];
  } catch {
    try {
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: challengeId,
        tenantId,
        type: kinds[1],
        challenge: challengeId,
      })) as AuthorizationChallengeData;
      type = kinds[1];
    } catch {
      return refuse(400, 'invalid_request', 'Authorization challenge is invalid or expired');
    }
  }

  const consumedRefusal = await refusalFor(type, challengeData);
  if (consumedRefusal) return consumedRefusal;

  const metadata = challengeData.metadata || {};
  const expectedUserId =
    type === 'reauth'
      ? metadataString(metadata, 'sessionUserId') || challengeData.userId
      : undefined;

  // The same authorization request has the same confirmation, so that a continuation made once can
  // be read back (readAuthorizationContinuation) by an attempt that did not learn of it.
  const confirmationId = await authorizationConfirmationId(tenantId, challengeId);
  const browserBinding = generateSecureRandomString(32);
  const confirmationStore = await getChallengeStoreByChallengeId(env, confirmationId, tenantId);
  await confirmationStore.storeChallengeRpc({
    id: confirmationId,
    tenantId,
    type: 'reauth',
    userId: authenticatedUserId,
    challenge: confirmationId,
    ttl: 60,
    metadata: {
      purpose: 'authorize_confirmation',
      source_challenge_id: challengeId,
      // What a repeat of this continuation needs to give the same answer (see
      // readAuthorizationContinuation).
      continuation_type: type,
      continuation_issuer: metadataString(metadata, 'issuer') || fallbackIssuer,
      // What the proof had to be, so that giving the continuation again asks the same of whoever
      // asks, whether or not the challenge is still there.
      continuation_requirement: {
        ...(typeof metadata.fresh_sign_in_after === 'number'
          ? { fresh_sign_in_after: metadata.fresh_sign_in_after }
          : {}),
        ...(typeof metadata.reauth_issued_at === 'number'
          ? { reauth_issued_at: metadata.reauth_issued_at }
          : {}),
        ...(expectedUserId ? { session_user_id: expectedUserId } : {}),
      },
      authTime,
      sessionUserId: expectedUserId || authenticatedUserId,
      browserBinding,
      authorization_request: createAuthorizationRequestContinuation(metadata),
      // An assurance step-up: authorize combines the earlier session's proven factors with this one.
      ...(type === 'reauth' && metadata.assurance_step_up !== undefined
        ? { assurance_step_up: metadata.assurance_step_up }
        : {}),
      // When the re-authentication was asked for: only a session proven after it is its result.
      ...(type === 'reauth' && metadata.reauth_issued_at !== undefined
        ? { reauth_issued_at: metadata.reauth_issued_at }
        : {}),
    },
  });
  c.header(
    'Set-Cookie',
    `authrim_authorize_confirmation=${encodeURIComponent(browserBinding)}; Path=/authorize; HttpOnly; SameSite=${getSessionCookieSameSite(env)}; Secure; Max-Age=120`,
    { append: true }
  );

  return {
    type,
    redirectUrl: buildAuthorizeContinuationUrl(
      metadata,
      confirmationId,
      fallbackIssuer,
      undefined,
      await continuationBrowserOrigin(c)
    ),
  };
}

export async function readAuthorizationChallengeType(
  env: Env,
  tenantId: string,
  challengeId: string | undefined
): Promise<AuthorizationChallengeType | null> {
  if (!challengeId) return null;

  try {
    const challengeStore = await getChallengeStoreByChallengeId(env, challengeId, tenantId);
    const challenge = (await challengeStore.getChallengeRpc(challengeId)) as {
      tenantId?: string;
      type?: string;
    } | null;
    if (challenge?.tenantId !== tenantId) return null;
    if (challenge.type === 'login' || challenge.type === 'reauth') return challenge.type;
  } catch {
    return null;
  }

  return null;
}

/**
 * How long an emailed Direct Auth code lasts: the tenant's email code lifetime, but never past the
 * authorization challenge it continues (a code outliving it could no longer finish the sign-in).
 * `notAfterMs` is that challenge's end, to cap the stored code again when it is stored. A challenge
 * that can no longer be read cannot be continued, so its code lasts no time at all (the same for
 * every address).
 */
async function directEmailCodeLifetime(
  env: Env,
  tenantId: string,
  authorizationChallengeId: string | undefined
): Promise<{ ttlSeconds: number; notAfterMs?: number }> {
  const configured = await resolveEmailCodeTtlSeconds(env, tenantId);
  if (!authorizationChallengeId) return { ttlSeconds: configured };
  let expiresAt: unknown;
  try {
    const challengeStore = await getChallengeStoreByChallengeId(
      env,
      authorizationChallengeId,
      tenantId
    );
    const challenge = (await challengeStore.getChallengeRpc(authorizationChallengeId)) as {
      expiresAt?: unknown;
    } | null;
    expiresAt = challenge?.expiresAt;
  } catch {
    expiresAt = undefined;
  }
  const notAfterMs = typeof expiresAt === 'number' ? expiresAt : Date.now();
  return { ttlSeconds: remainingCodeSeconds(configured, notAfterMs), notAfterMs };
}

/** At most `ttlSeconds`, and no later than `notAfterMs` (at least a second, so it is stored). */
function remainingCodeSeconds(ttlSeconds: number, notAfterMs: number | undefined): number {
  if (notAfterMs === undefined) return ttlSeconds;
  return Math.max(1, Math.min(ttlSeconds, Math.floor((notAfterMs - Date.now()) / 1000)));
}

/** The user a re-authentication challenge was issued for (null for a login challenge or none). */
async function readAuthorizationChallengeReauthUser(
  env: Env,
  tenantId: string,
  challengeId: string | undefined
): Promise<string | null> {
  if (!challengeId) return null;
  try {
    const challengeStore = await getChallengeStoreByChallengeId(env, challengeId, tenantId);
    const challenge = (await challengeStore.getChallengeRpc(challengeId)) as {
      tenantId?: string;
      type?: string;
      userId?: string;
      metadata?: Record<string, unknown>;
    } | null;
    if (challenge?.tenantId !== tenantId || challenge.type !== 'reauth') return null;
    const sessionUserId = challenge.metadata?.sessionUserId;
    const userId =
      typeof sessionUserId === 'string' && sessionUserId ? sessionUserId : challenge.userId;
    return userId && userId !== 'anonymous' ? userId : null;
  } catch {
    return null;
  }
}

/**
 * What the challenge demands of the proof that answers it (a re-authentication, or a sign-in for a
 * client whose SSO is off), or null for no challenge, another tenant's, or neither kind.
 * Throws when the challenge cannot be read, so the caller can choose a safe path.
 */
export async function readAuthorizationChallengeFreshness(
  env: Env,
  tenantId: string,
  challengeId: string | undefined | null
): Promise<AuthorizationChallengeFreshness | null> {
  if (!challengeId) return null;
  const challengeStore = await getChallengeStoreByChallengeId(env, challengeId, tenantId);
  const challenge = (await challengeStore.getChallengeRpc(challengeId)) as {
    tenantId?: string;
    type?: string;
    userId?: string;
    consumed?: boolean;
    metadata?: Record<string, unknown>;
  } | null;
  if (!challenge || challenge.tenantId !== tenantId || challenge.consumed === true) {
    // Used, or cleared away since: what it asked is what its confirmation (if it left one) says.
    const confirmation = await loadAuthorizationConfirmation(env, tenantId, challengeId);
    if (!confirmation) {
      return { kind: 'login', issuedAt: Number.POSITIVE_INFINITY, gone: true };
    }
    const requirement = readConfirmationRequirement(confirmation.metadata);
    const kind = confirmation.type;
    const issuedAt =
      kind === 'reauth'
        ? requirement.metadata?.reauth_issued_at
        : requirement.metadata?.fresh_sign_in_after;
    return {
      kind,
      // A sign-in that asked for nothing newer asked for nothing.
      issuedAt: typeof issuedAt === 'number' ? issuedAt : 0,
      confirmedFor: confirmation.userId,
      ...(requirement.userId !== 'anonymous' ? { subjectUserId: requirement.userId } : {}),
    };
  }
  const kind = challenge.type === 'reauth' ? 'reauth' : challenge.type === 'login' ? 'login' : null;
  if (!kind) return null;
  const issuedAt =
    kind === 'reauth'
      ? challenge.metadata?.reauth_issued_at
      : challenge.metadata?.fresh_sign_in_after;
  if (typeof issuedAt !== 'number') return null;
  const sessionUserId = challenge.metadata?.sessionUserId;
  const subject =
    kind === 'reauth'
      ? typeof sessionUserId === 'string' && sessionUserId
        ? sessionUserId
        : challenge.userId
      : undefined;
  return {
    kind,
    issuedAt,
    ...(subject && subject !== 'anonymous' ? { subjectUserId: subject } : {}),
  };
}

/** How long an email-code send left provisioning its account may be resumed. */
const DIRECT_EMAIL_SEND_RESUME_TTL_SECONDS = 5 * 60;

/**
 * The send a resume record stands for: the same address and PKCE, from the same client and
 * screen (or none named), for the same authorization challenge (or none). Only that send, sent
 * again once its account exists, may use it.
 */
async function directEmailSendResumeKey(input: {
  tenantId: string;
  email: string;
  codeChallenge: string;
  clientId: string;
  screen: string;
  authorizationChallengeId?: string;
}): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([
        input.tenantId,
        input.email,
        input.codeChallenge,
        input.clientId,
        input.screen,
        input.authorizationChallengeId ?? null,
      ])
    )
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Records that a send passed its checks (human verification included) as `usage`. */
async function recordDirectEmailSendResume(
  env: Env,
  tenantId: string,
  key: string,
  usage: HumanVerificationAction
): Promise<void> {
  const id = `direct_email_send_resume:${key}`;
  const challengeStore = await getChallengeStoreByChallengeId(env, id, tenantId);
  await challengeStore.storeChallengeRpc({
    id,
    tenantId,
    type: 'direct_email_send_resume',
    userId: 'anonymous',
    challenge: key,
    ttl: DIRECT_EMAIL_SEND_RESUME_TTL_SECONDS,
    metadata: { usage },
  });
}

/** The usage of the send this one would resume, its record left in place, or null. */
async function peekDirectEmailSendResume(
  env: Env,
  tenantId: string,
  key: string
): Promise<{ usage: HumanVerificationAction } | null> {
  const id = `direct_email_send_resume:${key}`;
  try {
    const challengeStore = (await getChallengeStoreByChallengeId(env, id, tenantId)) as {
      getChallengeRpc(id: string): Promise<unknown>;
    };
    const record = (await challengeStore.getChallengeRpc(id)) as {
      type?: unknown;
      tenantId?: unknown;
      challenge?: unknown;
      consumed?: unknown;
      metadata?: { usage?: unknown };
    } | null;
    if (
      !record ||
      record.consumed === true ||
      record.type !== 'direct_email_send_resume' ||
      record.tenantId !== tenantId ||
      record.challenge !== key
    ) {
      return null;
    }
    const usage = record.metadata?.usage;
    return usage === 'signup' || usage === 'login' ? { usage } : null;
  } catch {
    return null;
  }
}

/** The usage of the send this one resumes, using its record up (once), or null. */
async function consumeDirectEmailSendResume(
  env: Env,
  tenantId: string,
  key: string
): Promise<{ usage: HumanVerificationAction } | null> {
  const id = `direct_email_send_resume:${key}`;
  try {
    const challengeStore = await getChallengeStoreByChallengeId(env, id, tenantId);
    const record = (await challengeStore.consumeChallengeRpc({
      id,
      tenantId,
      type: 'direct_email_send_resume',
      challenge: key,
    })) as { metadata?: { usage?: unknown } } | undefined;
    const usage = record?.metadata?.usage;
    return usage === 'signup' || usage === 'login' ? { usage } : null;
  } catch {
    return null;
  }
}

/**
 * How long, at most, a sign-up's email code may be sent again as that sign-up (never past the
 * authorization challenge it continues). Later, a code sent to its account signs in.
 */
const DIRECT_EMAIL_SIGNUP_RESEND_TTL_SECONDS = 30 * 60;

/**
 * The sign-up a code sent again belongs to: the same address, from the same client and channel,
 * for the same authorization challenge and Flow interaction. Only a send made with a challenge or
 * an interaction has one: without either nothing tells the sign-up's own resend from anyone else's
 * send to that address, so its resend stays a sign-in to the account.
 */
async function directEmailSignupResendKey(input: {
  tenantId: string;
  email: string;
  clientId: string;
  channel: string;
  authorizationChallengeId?: string;
  runtimeInteractionId?: string;
}): Promise<string | null> {
  if (!input.authorizationChallengeId && !input.runtimeInteractionId) return null;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([
        'direct_email_signup',
        input.tenantId,
        input.email,
        input.clientId,
        input.channel,
        input.authorizationChallengeId ?? null,
        input.runtimeInteractionId ?? null,
      ])
    )
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The challenge store calls a sign-up's resend record takes. */
type SignupResendChallengeStore = {
  storeChallengeRpc(input: {
    id: string;
    tenantId: string;
    type: string;
    userId: string;
    challenge: string;
    ttl: number;
    notAfterMs?: number;
    metadata: Record<string, unknown>;
  }): Promise<unknown>;
  getChallengeRpc(id: string): Promise<unknown>;
};

/**
 * Records the sign-up whose send created `userId` (its checked attributes with it), so a code sent
 * again within it is that sign-up still: governed by the sign-up switch, carrying the same
 * attributes. A failure only costs that (the resend signs in, as before), so it is logged only.
 */
async function recordDirectEmailSignupResend(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  key: string,
  input: { userId: string; customFields: Record<string, string>; notAfterMs?: number }
): Promise<void> {
  const id = `direct_email_signup:${key}`;
  try {
    const challengeStore = (await getChallengeStoreByChallengeId(
      c.env,
      id,
      tenantId
    )) as SignupResendChallengeStore;
    await challengeStore.storeChallengeRpc({
      id,
      tenantId,
      type: 'direct_email_signup',
      userId: input.userId,
      challenge: key,
      ttl: DIRECT_EMAIL_SIGNUP_RESEND_TTL_SECONDS,
      ...(input.notAfterMs !== undefined ? { notAfterMs: input.notAfterMs } : {}),
      metadata:
        Object.keys(input.customFields).length > 0 ? { custom_fields: input.customFields } : {},
    });
  } catch (error) {
    getLogger(c)
      .module('DIRECT-AUTH')
      .warn('Failed to record an email-code sign-up for its resend', {
        action: 'direct_email_signup_record',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
  }
}

/**
 * The sign-up a code sent again continues: its record, for this key, made for this very account.
 * Null when there is none (another sign-up's, another account's, expired, or unreadable).
 */
async function readDirectEmailSignupResend(
  env: Env,
  tenantId: string,
  key: string,
  userId: string
): Promise<{ customFields: Record<string, string> } | null> {
  const id = `direct_email_signup:${key}`;
  try {
    const challengeStore = (await getChallengeStoreByChallengeId(
      env,
      id,
      tenantId
    )) as SignupResendChallengeStore;
    const record = (await challengeStore.getChallengeRpc(id)) as {
      tenantId?: unknown;
      type?: unknown;
      userId?: unknown;
      challenge?: unknown;
      consumed?: unknown;
      metadata?: { custom_fields?: unknown };
    } | null;
    if (
      !record ||
      record.tenantId !== tenantId ||
      record.type !== 'direct_email_signup' ||
      record.challenge !== key ||
      record.userId !== userId ||
      record.consumed === true
    ) {
      return null;
    }
    return { customFields: readStoredCustomFields(record.metadata?.custom_fields) };
  } catch {
    return null;
  }
}

/** A sign-up's checked attributes as stored with a record (string values only). */
function readStoredCustomFields(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
}

async function resolveDirectStartTurnstileAction(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  authorizationChallengeId: string | undefined
): Promise<HumanVerificationAction | { error: Response }> {
  if (!authorizationChallengeId) return 'login';

  const challengeType = await readAuthorizationChallengeType(
    c.env,
    tenantId,
    authorizationChallengeId
  );
  if (!challengeType) {
    return {
      error: await createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'authorization_challenge_id' },
      }),
    };
  }

  return challengeType;
}

export async function validateDirectAuthClient(
  c: Context<{ Bindings: Env }>,
  clientId: string,
  channel: DirectAuthChannel,
  origin?: string | null
): Promise<{
  valid: boolean;
  errorResponse?: Response;
  client?: NonNullable<Awaited<ReturnType<typeof getClient>>>;
}> {
  const tenantId = getTenantIdFromContext(c);
  const authCtx = createAuthContextFromHono(c, tenantId);

  const client = await getClient(c.env, tenantId, clientId, authCtx.coreAdapter);

  if (!client) {
    return {
      valid: false,
      errorResponse: await createErrorResponse(c, AR_ERROR_CODES.CLIENT_INVALID),
    };
  }

  if (!isDirectAuthClientChannelAllowed(client, channel)) {
    return {
      valid: false,
      errorResponse: await createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE),
    };
  }

  // Browser Direct Auth uses web_origin_registry as the canonical origin allowlist.
  // allowed_redirect_origins is only a legacy fallback for deployments without registry rows.
  if (origin) {
    const registry = await getWebOriginRegistry(
      c.env,
      tenantId,
      clientId,
      authCtx.coreAdapter
    ).catch(() => ({ origins: [] }));
    const relatedOrigin =
      client.webauthn_related_origins?.includes(origin) === true &&
      !registry.origins.some((entry) => entry.origin === origin && !entry.handoff_allowed);
    const allowedOrigins =
      registry.origins.length > 0
        ? registry.origins.filter((entry) => entry.handoff_allowed).map((entry) => entry.origin)
        : (client.allowed_redirect_origins ?? []);
    if (
      (registry.origins.length > 0 || allowedOrigins.length > 0) &&
      !isAllowedOrigin(origin, allowedOrigins) &&
      !relatedOrigin &&
      !(channel === 'browser' && isSameOriginBrowserRequest(c, origin))
    ) {
      return {
        valid: false,
        errorResponse: await createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS),
      };
    }
  }

  return { valid: true, client };
}

function directPasskeyRpId(
  c: Context<{ Bindings: Env }>,
  origin: string,
  client?: NonNullable<Awaited<ReturnType<typeof getClient>>>
): string | null {
  try {
    if (!client?.webauthn_related_origins?.length) return new URL(origin).hostname;
    return relatedWebAuthnRpId(getRequestIssuer(c), origin, client.webauthn_related_origins);
  } catch {
    return null;
  }
}

async function relatedPasskeyChallengeAllowed(
  c: Context<{ Bindings: Env }>,
  metadata: { related_origin?: boolean; origin?: string; rpID?: string; client_id?: string }
): Promise<boolean> {
  if (!metadata.related_origin) return true;
  const origin = getDirectAuthWebAuthnOrigin(c, c.req.header('origin'));
  if (!origin || origin !== metadata.origin || !metadata.client_id) return false;
  const current = await validateDirectAuthClient(c, metadata.client_id, 'browser', origin);
  return current.valid && directPasskeyRpId(c, origin, current.client) === metadata.rpID;
}

// ===== Platform Detection =====

type PlatformType = 'web' | 'mobile' | 'desktop' | 'unknown';

/**
 * Detect platform from request headers
 */
function detectPlatform(origin?: string | null, userAgent?: string | null): PlatformType {
  // Web: Origin header present indicates browser request
  if (origin) {
    return 'web';
  }

  // Mobile/Desktop: Detect from User-Agent
  if (userAgent) {
    const ua = userAgent.toLowerCase();

    // Mobile detection
    if (
      ua.includes('android') ||
      ua.includes('iphone') ||
      ua.includes('ipad') ||
      ua.includes('mobile') ||
      ua.includes('okhttp') || // Android HTTP client
      (ua.includes('darwin') && ua.includes('cfnetwork')) // iOS HTTP client
    ) {
      return 'mobile';
    }

    // Desktop detection
    if (
      ua.includes('windows') ||
      ua.includes('macintosh') ||
      ua.includes('linux') ||
      ua.includes('x11')
    ) {
      return 'desktop';
    }
  }

  return 'unknown';
}

// ===== Session Helper Functions =====

/**
 * Get session ID from cookie or Authorization header
 */
function getSessionIdFromRequest(c: Context<{ Bindings: Env }>): string | null {
  // Try cookie first
  const cookieSession = getCookie(c, 'authrim_session');
  if (cookieSession) {
    return cookieSession;
  }

  // Try Authorization header
  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }

  return null;
}

/**
 * Validate session and return session data
 */
async function validateSession(
  c: Context<{ Bindings: Env }>,
  sessionId: string
): Promise<Session | null> {
  if (!isShardedSessionId(sessionId)) {
    return null;
  }

  const { stub: sessionStore } = getSessionStoreBySessionId(
    c.env,
    sessionId,
    getTenantIdFromContext(c)
  );
  const session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;

  if (!session || session.data?.flow_authentication) {
    return null;
  }

  // Check expiration
  if (session.expiresAt <= Date.now()) {
    return null;
  }

  return session;
}

/**
 * The tenant's assurance settings for a Direct Auth code, read before anything one-time (a
 * challenge, a code, a new credential) is spent: settings that cannot be read stop the request
 * with nothing lost, so it can be retried.
 */
async function readDirectAuthAssurance(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<{ settings: Record<string, unknown> } | { error: Response }> {
  try {
    return { settings: await resolveEffectiveSettings(c.env, 'assurance', { tenantId }) };
  } catch (error) {
    getLogger(c)
      .module('DIRECT-AUTH')
      .error('Failed to load assurance settings', { action: 'assurance_settings' }, error as Error);
    return {
      error: c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Assurance settings are temporarily unavailable',
        },
        503
      ),
    };
  }
}

type DirectAuthCodeBound = { kind: 'proof'; boundAtMs: number } | { kind: 'tier2' };

/**
 * Generate auth_code and store in ChallengeStore. Returns the code and its lifetime in seconds
 * (`oauth.auth_code_ttl` for the client or tenant), which both stores and the response use.
 */
async function generateAuthCode(
  env: Env,
  tenantId: string,
  userId: string,
  codeChallenge: string,
  metadata: Record<string, unknown> | undefined,
  /** Read by the caller beforehand (readDirectAuthAssurance). */
  assuranceSettings: Record<string, unknown>,
  /**
   * The grant bound (§4.7): a passkey proof's reserved bound (Tier 1, also recorded on the artifact
   * as `proof_bound_at_ms`), or the read-only Tier-2 decision for the other methods.
   */
  grantBound: DirectAuthCodeBound
): Promise<{ code: string; expiresIn: number }> {
  const authCode = crypto.randomUUID();
  const clientId = typeof metadata?.client_id === 'string' ? metadata.client_id : undefined;
  const scope = typeof metadata?.scope === 'string' ? metadata.scope : 'openid profile email';

  if (!clientId) {
    throw new Error('Direct Auth artifact requires client_id binding');
  }

  const oauthSettings = await resolveEffectiveSettings(env, 'oauth', { tenantId, clientId });
  // With assurance on, how the user authenticated goes with the code: the token endpoint enforces
  // the AAL it reached and reports it (amr, the acr of that AAL) in its tokens.
  const method = typeof metadata?.method === 'string' ? metadata.method : undefined;
  const aal =
    assuranceSettings['assurance.enabled'] === true
      ? computeAAL(sessionAssuranceEvidence({ amr: method ? [method] : [] }))
      : undefined;
  const assuranceAcr = aal ? aalToAcr(aal) : null;
  const configuredTtl = oauthSettings['oauth.auth_code_ttl'];
  const maxCodesPerUser = oauthSettings['oauth.max_codes_per_user'];
  // One lifetime for the code, its challenge and the response: a code must not outlive its
  // challenge (the token exchange consumes both) or the other way round.
  const expiresIn =
    typeof configuredTtl === 'number' && Number.isSafeInteger(configuredTtl) && configuredTtl > 0
      ? configuredTtl
      : AUTH_CODE_TTL;
  // The challenge of a SAML request finishes the browser session only: no code for /token is made.
  const challengeIdOfArtifact =
    typeof metadata?.authorization_challenge_id === 'string' && metadata.authorization_challenge_id
      ? metadata.authorization_challenge_id
      : undefined;
  const browserSessionOnly = challengeIdOfArtifact
    ? await isBrowserSessionOnlyChallenge(env, tenantId, challengeIdOfArtifact)
    : false;
  let codeData: StoreCodeRequest | undefined;
  if (!browserSessionOnly) {
    const codeRequest: StoreCodeRequest = {
      code: authCode,
      tenantId,
      clientId,
      ttlSeconds: expiresIn,
      maxCodesPerUser: typeof maxCodesPerUser === 'number' ? maxCodesPerUser : undefined,
      redirectUri: DIRECT_AUTH_GRANT_REDIRECT_URI,
      userId,
      scope,
      codeChallenge,
      codeChallengeMethod: 'S256',
      authTime:
        typeof metadata?.auth_time === 'number'
          ? metadata.auth_time
          : Math.floor(Date.now() / 1000),
      // With assurance on and in ID tokens, the acr of the AAL reached (none for AAL0), as authorize
      // gives; otherwise the fixed one Direct Auth has always given.
      ...(aal && assuranceSettings['assurance.include_in_id_token'] === true
        ? assuranceAcr
          ? { acr: assuranceAcr }
          : {}
        : { acr: 'urn:mace:incommon:iap:bronze' }),
      ...(aal
        ? {
            aal,
            ...(method ? { amr: [method], assuranceAmr: [method] } : {}),
            ...(assuranceAcr ? { assuranceAcr } : {}),
          }
        : {}),
      bound:
        grantBound.kind === 'proof'
          ? { kind: 'bound', ms: grantBound.boundAtMs }
          : await tier2CodeBound(env, { tenantId, userId }),
    };
    codeData = codeRequest;
    if (env.AUTH_RUNTIME_PORTS) {
      const codeStore = env.AUTH_RUNTIME_PORTS.authorizationCodes;
      if (!codeStore) throw new Error('auth_runtime_authorization_code_store_unavailable');
      await codeStore.store(codeRequest);
    } else {
      const authCodeStoreId = env.AUTH_CODE_STORE.idFromName(
        buildDOInstanceName('auth-code', tenantId)
      );
      await env.AUTH_CODE_STORE.get(authCodeStoreId).storeCodeRpc(codeRequest);
    }
  }

  const challengeStore = await getChallengeStoreByChallengeId(env, authCode, tenantId);

  await challengeStore.storeChallengeRpc({
    id: `direct_auth:${authCode}`,
    tenantId,
    type: 'direct_auth_code',
    userId,
    challenge: codeChallenge, // Store code_challenge for verification
    ttl: expiresIn,
    metadata: {
      ...metadata,
      ...(codeData ? { code_data: codeData } : {}),
      // A redemption carries this bound unchanged (exact mode); only a fresh proof moves it.
      ...(grantBound.kind === 'proof' ? { proof_bound_at_ms: grantBound.boundAtMs } : {}),
      created_at: Date.now(),
      // Set here, from the challenge as stored, never from the request: /token refuses the
      // artifact, which only the browser session finish redeems.
      ...(browserSessionOnly ? { browser_session_only: true } : {}),
    },
  });

  return { code: authCode, expiresIn };
}

// ===== Passkey Login Handlers =====

/**
 * Passkey Login Start
 * POST /api/v1/auth/direct/passkey/login/start
 */
export async function directPasskeyLoginStartHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      client_id: string;
      code_challenge: string;
      code_challenge_method: CodeChallengeMethod;
      channel: DirectAuthChannel;
      scope?: string;
      email?: string; // Accepted for backward compatibility; passkey discovery ignores it.
      authorization_challenge_id?: string;
      human_verification_response?: string;
      cf_turnstile_response?: string;
    }>();

    const {
      client_id,
      code_challenge,
      code_challenge_method,
      channel,
      scope,
      authorization_challenge_id,
      human_verification_response,
      cf_turnstile_response,
    } = body;

    // Validate required fields
    if (!client_id || !code_challenge || code_challenge_method !== 'S256' || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'client_id, code_challenge, code_challenge_method=S256, channel' },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const tenantId = getTenantIdFromContext(c);
    const turnstileAction = await resolveDirectStartTurnstileAction(
      c,
      tenantId,
      authorization_challenge_id
    );
    if (typeof turnstileAction !== 'string') return turnstileAction.error;
    // The Flow interaction it names must have been started for the request it answers.
    const interactionRefusal = await namedInteractionChallengeRefusal(
      c,
      tenantId,
      undefined,
      authorization_challenge_id
    );
    if (interactionRefusal) return interactionRefusal;
    const flowRefusal = await requireDirectServiceFlow(
      c,
      tenantId,
      client_id,
      'passkey',
      authorization_challenge_id
    );
    if (flowRefusal) return flowRefusal;
    const methodDisabledError = await rejectIfAuthenticationMethodDisabled(
      c,
      tenantId,
      'passkey',
      turnstileAction
    );
    if (methodDisabledError) return methodDisabledError;
    // A re-authentication may only prove the user it was asked of: a passkey login turned off must
    // not be reachable through someone else's re-authentication challenge.
    const reauthUserId =
      turnstileAction === 'reauth'
        ? await readAuthorizationChallengeReauthUser(c.env, tenantId, authorization_challenge_id)
        : null;
    if (turnstileAction === 'reauth' && !reauthUserId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'authorization_challenge_id' },
      });
    }
    const turnstileError = await verifyHumanVerificationForAction(
      c,
      turnstileAction,
      human_verification_response ?? cf_turnstile_response
    );
    if (turnstileError) return turnstileError;

    // Validate Origin header against allowlist
    const originHeader = c.req.header('origin');
    const webAuthnOrigin = getDirectAuthWebAuthnOrigin(c, originHeader);
    const clientValidation = await validateDirectAuthClient(c, client_id, channel, webAuthnOrigin);
    if (!clientValidation.valid) {
      return clientValidation.errorResponse as Response;
    }

    const allowedOrigins = await getAllowedOriginsFromKV(c.env, tenantId);

    if (
      !webAuthnOrigin ||
      !(await isAllowedPasskeyRequestOrigin(c, webAuthnOrigin, allowedOrigins, client_id))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    const rpID = directPasskeyRpId(c, webAuthnOrigin, clientValidation.client);
    if (!rpID) return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);

    // Generate authentication options
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      // Passkey login is discoverable; email is reserved for OTP/profile collection flows.
      allowCredentials: [],
    });

    // Store challenge with code_challenge in ChallengeStore
    const challengeId = crypto.randomUUID();
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `direct_passkey_login:${challengeId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_passkey_login',
      userId: 'unknown', // Will be determined during verification
      challenge: options.challenge,
      ttl: CHALLENGE_TTL,
      metadata: {
        code_challenge,
        client_id,
        channel,
        scope,
        transaction_id: challengeId,
        origin: webAuthnOrigin,
        rpID,
        related_origin: rpID !== new URL(webAuthnOrigin).hostname,
        authorization_challenge_id,
        // The switch checked here is checked again before the session is created.
        usage: turnstileAction,
        ...(reauthUserId ? { reauth_user_id: reauthUserId } : {}),
        // The Flow interaction this attempt belongs to, once checked: its failure records, and the
        // Flow whose profiles the session follows. One named but not checked fails the start.
        ...(await signInAttemptInteractionMetadata(c, tenantId, undefined, { strict: true })),
      },
    });

    return c.json({
      challenge_id: challengeId,
      options: {
        challenge: options.challenge,
        timeout: options.timeout,
        rpId: options.rpId,
        allowCredentials: options.allowCredentials,
        userVerification: options.userVerification,
        extensions: options.extensions,
      },
    });
  } catch (error) {
    log.error('Direct passkey login start error', {
      action: 'login_start',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Passkey Login Finish
 * POST /api/v1/auth/direct/passkey/login/finish
 */
export async function directPasskeyLoginFinishHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      challenge_id: string;
      credential: AuthenticationResponseJSON;
      code_verifier: string;
      channel: DirectAuthChannel;
    }>();

    const { challenge_id, credential, code_verifier, channel } = body;

    if (!challenge_id || !credential || !code_verifier || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challenge_id, credential, code_verifier, channel' },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const assurance = await readDirectAuthAssurance(c, getTenantIdFromContext(c));
    if ('error' in assurance) return assurance.error;

    // Consume challenge atomically
    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      challenge_id,
      getTenantIdFromContext(c)
    );

    let challengeData: {
      challenge: string;
      metadata?: {
        code_challenge: string;
        client_id: string;
        channel: DirectAuthChannel;
        scope?: string;
        transaction_id?: string;
        email?: string;
        origin: string;
        rpID: string;
        related_origin?: boolean;
        authorization_challenge_id?: string;
        usage?: AuthenticationMethodUsage;
        reauth_user_id?: string;
      };
    };

    try {
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: `direct_passkey_login:${challenge_id}`,
        tenantId: getTenantIdFromContext(c),
        type: 'direct_passkey_login',
      })) as typeof challengeData;
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }
    // From here on a failure is recorded with the challenge's Flow interaction, if it has one.
    const failed = signInAttemptFailureRecorder(
      c,
      getTenantIdFromContext(c),
      challengeData.metadata,
      'passkey'
    );

    // Passkey sign-in may have been turned off since the challenge was issued.
    const methodDisabledError = await rejectIfAuthenticationMethodDisabled(
      c,
      getTenantIdFromContext(c),
      'passkey',
      challengeData.metadata?.usage === 'reauth' ? 'reauth' : 'login'
    );
    if (methodDisabledError) return failed(methodDisabledError, 'method_disabled');

    // Verify PKCE
    const isValidPKCE = await verifyPKCE(
      code_verifier,
      challengeData.metadata?.code_challenge || ''
    );
    if (!isValidPKCE) {
      return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE), 'challenge_mismatch');
    }
    if (challengeData.metadata?.channel !== channel) {
      return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE), 'challenge_mismatch');
    }

    // Get credential ID and lookup passkey
    const credentialIDBase64URL = toBase64URLString(credential.id);
    const tenantId = getTenantIdFromContext(c);
    const origin = challengeData.metadata?.origin || '';
    const rpID = challengeData.metadata?.rpID || '';
    if (!(await relatedPasskeyChallengeAllowed(c, challengeData.metadata ?? {})))
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    let accountRoute;
    try {
      accountRoute = await resolveTenantD1PasskeyAccountRoute(c, {
        credentialId: credentialIDBase64URL,
        rpId: rpID,
      });
    } catch {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'service_unavailable'
      );
    }
    const accountScoped = Boolean(accountRoute);
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);

    let passkey = await authCtx.repositories.passkey.findByCredentialId(credentialIDBase64URL);

    // Legacy fallback
    if (!passkey && isoBase64URL.isBase64URL(credentialIDBase64URL)) {
      const legacyId = isoBase64URL.toBase64(credentialIDBase64URL);
      passkey = await authCtx.repositories.passkey.findByCredentialId(legacyId);

      if (passkey) {
        await authCtx.coreAdapter.execute(
          'UPDATE passkeys SET credential_id = ? WHERE id = ? AND tenant_id = ?',
          [credentialIDBase64URL, passkey.id, tenantId]
        );
        passkey.credential_id = credentialIDBase64URL;
      }
    }

    if (!passkey) {
      publishEvent(c, {
        type: AUTH_EVENTS.PASSKEY_FAILED,
        tenantId,
        data: {
          method: 'passkey',
          clientId: challengeData.metadata?.client_id || 'direct-auth',
          errorCode: 'credential_not_found',
        } satisfies AuthEventData,
      }).catch(() => {});

      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED, {
          extensions: {
            webauthn_signal: {
              unknown_credential: true,
            },
          },
        }),
        'credential_not_found'
      );
    }

    // A re-authentication proves only the user it was asked of.
    if (
      challengeData.metadata?.usage === 'reauth' &&
      challengeData.metadata.reauth_user_id !== passkey.user_id
    ) {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'account_mismatch',
        passkey.user_id
      );
    }

    if (
      (accountRoute && accountRoute.legacyUserId !== passkey.user_id) ||
      (accountRoute &&
        !matchesPasskeyUserHandle(credential.response.userHandle, passkey.user_id)) ||
      (!accountRoute &&
        credential.response.userHandle !== undefined &&
        !matchesPasskeyUserHandle(credential.response.userHandle, passkey.user_id))
    ) {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'account_mismatch',
        passkey.user_id
      );
    }

    // Verify authentication response
    const normalizedCredentialId = normalizeStoredCredentialId(passkey.credential_id);
    if (!normalizedCredentialId) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const publicKey = Uint8Array.from(Buffer.from(passkey.public_key, 'base64'));

    let verification: VerifiedAuthenticationResponse;
    try {
      verification = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challengeData.challenge,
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
      log.error('Authentication verification failed', {
        action: 'login_finish',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'verification_failed',
        passkey.user_id
      );
    }

    const { verified, authenticationInfo } = verification;

    if (!verified) {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'verification_failed',
        passkey.user_id
      );
    }

    const proofVerifiedAtMs = Date.now();
    const authTime = Math.floor(proofVerifiedAtMs / 1000);
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });
    const accountAuthentication = await runtimeUsers.findAccountAuthenticationState(
      passkey.user_id
    );
    if (!accountAuthentication) {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'account_unavailable',
        passkey.user_id
      );
    }
    const guestDenial = await guestCredentialDenial(
      c,
      authCtx.coreAdapter,
      tenantId,
      passkey.user_id
    );
    if (guestDenial) return failed(guestDenial, 'guest_denied', passkey.user_id);
    try {
      await advancePasskeyAuthenticationState(
        c.env,
        {
          tenantId,
          userId: passkey.user_id,
          credentialId: passkey.id,
          storedCounter: passkey.counter,
          observedCounter: authenticationInfo.newCounter,
          observedAtMs: proofVerifiedAtMs,
        },
        () => Promise.resolve(accountAuthentication)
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
          passkey.user_id
        );
      }
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        accountAuthenticationDenialReason(error),
        passkey.user_id
      );
    }
    // The grant bound of this proof, reserved in the request that verified it (§4.7).
    const proofBound = await reserveGrantBound(c.env, {
      tenantId,
      userId: passkey.user_id,
      provenAtMs: proofVerifiedAtMs,
    });
    if (proofBound.outcome === 'unavailable') {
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
        passkey.user_id
      );
    }
    if (proofBound.outcome === 'deny') {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED),
        'account_unavailable',
        passkey.user_id
      );
    }

    c.executionCtx.waitUntil(
      samlDrAll([
        authCtx.repositories.passkey.mirrorCounterAfterAuth(
          passkey.id,
          authenticationInfo.newCounter
        ),
        runtimeUsers.touchLastLogin(passkey.user_id),
      ]).catch((error: unknown) => {
        log.error('Failed to mirror direct Passkey authentication state', {
          action: 'passkey_state_mirror',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      })
    );

    // Generate auth_code
    const { code: authCode, expiresIn: authCodeExpiresIn } = await generateAuthCode(
      c.env,
      tenantId,
      passkey.user_id,
      challengeData.metadata?.code_challenge || '',
      {
        method: 'passkey',
        client_id: challengeData.metadata?.client_id,
        channel,
        scope: challengeData.metadata?.scope,
        transaction_id: challengeData.metadata?.transaction_id || challenge_id,
        passkey_id: passkey.id,
        auth_time: authTime,
        // When the assertion was verified (milliseconds): the session redeemed from this artifact
        // was proven then, not when the artifact was stored or redeemed.
        proven_at: proofVerifiedAtMs,
        authorization_challenge_id: challengeData.metadata?.authorization_challenge_id,
        // The Flow interaction the start checked: the session follows its profiles.
        ...(signInAttemptInteractionFromMetadata(challengeData.metadata)
          ? {
              [SIGN_IN_ATTEMPT_INTERACTION_METADATA_KEY]: signInAttemptInteractionFromMetadata(
                challengeData.metadata
              ),
            }
          : {}),
      },
      assurance.settings,
      { kind: 'proof', boundAtMs: proofBound.boundAtMs }
    );

    // Publish success event
    publishEvent(c, {
      type: AUTH_EVENTS.PASSKEY_SUCCEEDED,
      tenantId,
      data: {
        userId: passkey.user_id,
        method: 'passkey',
        clientId: challengeData.metadata?.client_id || 'direct-auth',
      } satisfies AuthEventData,
    }).catch(() => {});

    return c.json({
      direct_auth_artifact: authCode,
      expires_in: authCodeExpiresIn,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct passkey login finish error', {
      action: 'login_finish',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// ===== Passkey Signup Handlers =====

/**
 * Passkey Signup Start
 * POST /api/v1/auth/direct/passkey/signup/start
 */
export async function directPasskeySignupStartHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      client_id: string;
      email?: string;
      display_name?: string;
      code_challenge: string;
      code_challenge_method: CodeChallengeMethod;
      channel: DirectAuthChannel;
      scope?: string;
      authenticator_type?: 'platform' | 'cross-platform' | 'any';
      resident_key?: 'required' | 'preferred' | 'discouraged';
      /** Accepted for compatibility and ignored: user verification is always required. */
      user_verification?: 'required' | 'preferred' | 'discouraged';
      custom_fields?: Record<string, unknown>;
      authorization_challenge_id?: string;
      human_verification_response?: string;
      cf_turnstile_response?: string;
      provisioning_token?: string;
      resume_user_id?: string;
      invite_token?: string;
      invitation_email_proof?: string;
    }>();

    const {
      client_id,
      email,
      display_name: submittedDisplayName,
      code_challenge,
      code_challenge_method,
      channel,
      scope,
      authenticator_type = 'any',
      resident_key = 'required',
      custom_fields,
      authorization_challenge_id,
      human_verification_response,
      cf_turnstile_response,
      provisioning_token,
      resume_user_id,
      invite_token,
      invitation_email_proof,
    } = body;
    // The name, also when a form sends it under the Identity Schema's key among the attributes.
    const display_name = submittedSignUpName(submittedDisplayName, custom_fields);

    if (!client_id || !code_challenge || code_challenge_method !== 'S256' || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: {
          field: 'client_id, code_challenge, code_challenge_method=S256, channel',
        },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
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
    const passkeySignupUsage = authorization_challenge_id
      ? await resolveDirectStartTurnstileAction(c, tenantId, authorization_challenge_id)
      : 'signup';
    if (typeof passkeySignupUsage !== 'string') return passkeySignupUsage.error;
    // A sign-up whatever challenge it arrives with: a re-authentication cannot carry one, and a
    // login challenge must not stand in for the sign-up switch.
    if (passkeySignupUsage === 'reauth') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'authorization_challenge_id' },
      });
    }
    const signupInteractionRefusal = await namedInteractionChallengeRefusal(
      c,
      tenantId,
      undefined,
      authorization_challenge_id
    );
    if (signupInteractionRefusal) return signupInteractionRefusal;
    const flowRefusal = await requireDirectServiceFlow(
      c,
      tenantId,
      client_id,
      'passkey_signup',
      authorization_challenge_id
    );
    if (flowRefusal) return flowRefusal;
    const methodDisabledError = await rejectIfAuthenticationMethodDisabled(
      c,
      tenantId,
      'passkey',
      'signup'
    );
    if (methodDisabledError) return methodDisabledError;
    const turnstileError = await verifyHumanVerificationForAction(
      c,
      'signup',
      human_verification_response ?? cf_turnstile_response
    );
    if (turnstileError) return turnstileError;

    // Validate Origin
    const originHeader = c.req.header('origin');
    const webAuthnOrigin = getDirectAuthWebAuthnOrigin(c, originHeader);
    const clientValidation = await validateDirectAuthClient(c, client_id, channel, webAuthnOrigin);
    if (!clientValidation.valid) {
      return clientValidation.errorResponse as Response;
    }

    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));

    if (
      !webAuthnOrigin ||
      !(await isAllowedPasskeyRequestOrigin(c, webAuthnOrigin, allowedOrigins, client_id))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    const rpID = directPasskeyRpId(c, webAuthnOrigin, clientValidation.client);
    if (!rpID) return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);

    // Check if user exists or create new
    let user: { id: string; email: string | null; name: string | null } | null = null;
    const normalizedEmail =
      typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
    const routedAccountStorage = usesRoutedAccountStorage(c);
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
    // Passkey signup is discoverable and does not use email to identify the
    // account. Email is only used when the caller supplies it as optional
    // profile data or as an existing-account lookup hint.
    if (invite_token !== undefined && (typeof invite_token !== 'string' || !invite_token)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'invite_token' },
      });
    }
    const accountRoute = normalizedEmail
      ? await resolveTenantD1EmailAccountRoute(c, normalizedEmail).catch((error: unknown) => {
          if (blocked && isDeletedDestinationRouteError(error)) return 'not_found' as const;
          throw error;
        })
      : 'not_required';
    let runtimeUsers: CanonicalRuntimeUserStore | null = routedAccountStorage
      ? accountRoute === 'resolved'
        ? createCanonicalRuntimeUserStore(c, tenantId, { accountScoped: true })
        : null
      : createCanonicalRuntimeUserStore(c, tenantId);

    // The registration Flow's policy (see registration-policy-gate.ts): who may sign up is asked
    // before anything is looked up about the address, so a refusal tells nothing of it. A resumed
    // provisioning passed it when it started.
    const signUpPolicy = await signUpPolicyFor(c, tenantId);
    if (!resumedUserId) {
      const refusal = eligibilityRefusal(signUpPolicy.policy, {
        email: normalizedEmail,
        hasInvitation: typeof invite_token === 'string' && invite_token.length > 0,
      });
      if (refusal) return registrationRefusalResponse(c, signUpPolicy.policy, refusal);
    }
    // The Flow's authentication method profile may not sign people up by passkey.
    if (!(await profileAllowsSignUp(c, tenantId, signUpPolicy, 'passkey'))) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
        extensions: { authentication_method: 'passkey', usage: 'signup' },
      });
    }

    if (normalizedEmail) {
      const existingUser = await runtimeUsers?.findByEmail(normalizedEmail);
      // The account a resumed provisioning made (the user its server-issued token names, never one
      // the request names alone) is that sign-up's own, while it still has no passkey: it goes on
      // with it. Any other account at the address, or one already with a passkey, is in use.
      const resumedAccount =
        existingUser !== null &&
        existingUser !== undefined &&
        resumedUserId !== null &&
        existingUser.id === resumedUserId &&
        !blocked &&
        (
          await (
            routedAccountStorage
              ? createAccountAuthContextFromHono(c, tenantId)
              : createAuthContextFromHono(c, tenantId)
          ).repositories.passkey.findByUserId(existingUser.id)
        ).length === 0;
      if ((existingUser && !resumedAccount) || blocked) {
        // Under a registration Flow, what an address in use gets is its policy's: the owner told
        // by email and the same refusal as any other (`mail`), or the refusal its answer gives.
        if (signUpPolicy.fromFlow) {
          if (signUpPolicy.policy.duplicate === 'mail' && existingUser && !blocked) {
            await notifyExistingAccountSignUp(c, {
              tenantId,
              userId: existingUser.id,
              email: normalizedEmail,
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
      if (existingUser && resumedAccount) {
        user = {
          id: existingUser.id,
          email: normalizedEmail,
          name: display_name || null,
        };
      }
    }

    // The attributes against the screen of the Flow step they were entered on (see
    // signup-screen-check.ts), a resumed provisioning's too: its attributes are sent again.
    const screenCheck = await checkSignUpScreen(c, tenantId, {
      customFields: custom_fields,
      name: display_name,
    });
    if (!screenCheck.ok) return signUpScreenRefusalResponse(c, screenCheck);

    const customFieldValidation = await validateRegistrationFieldSubmissionFromEnv(
      c.env,
      tenantId,
      {
        ...(custom_fields ?? {}),
        ...(normalizedEmail
          ? { email: normalizedEmail, 'field.canonical.email': normalizedEmail }
          : {}),
        ...(display_name ? { name: display_name, 'field.canonical.name': display_name } : {}),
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

    // An invitation is checked and one use reserved for this sign-up before its account exists;
    // the reservation is recorded on the challenge and applied, when the passkey is registered,
    // to the user the challenge names. A sign-up that gives an email holds the use by it, so a
    // restart (a provisioning replay, a new start after the passkey prompt was closed) keeps it.
    const newUserId = resumedUserId ?? (await generateUserIdFromSettings(c.env, tenantId, c.env));
    let signupInvitation: Extract<SignupInvitationStart, { ok: true }> | null = null;
    if (invite_token) {
      const started = await startSignupInvitation(c, {
        token: invite_token,
        tenantId,
        email: normalizedEmail,
        holder: normalizedEmail
          ? await invitationHolderForEmail(normalizedEmail)
          : `user:${newUserId}`,
        emailProof: invitation_email_proof,
      });
      if (!started.ok) return signupInvitationErrorResponse(c, started.reason);
      signupInvitation = started;
    }
    const emailVerifiedByInvitation = signupInvitation?.emailVerified === true;
    if (normalizedEmail && !emailVerifiedByInvitation) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
        extensions: { reason: 'signup_email_check_required' },
      });
    }

    if (!user) {
      // Create new user
      const defaultName = display_name || null;
      const preferredUsername = normalizedEmail?.split('@')[0] ?? newUserId;
      const provisioningRuntimeUser = {
        active: true as const,
        emailVerified: emailVerifiedByInvitation,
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
        if (routedAccountStorage) {
          const provisioned = await provisionTenantD1EmailAccount(c, {
            tenantId,
            candidateUserId: newUserId,
            flow: 'passkey',
            email: normalizedEmail!,
            runtimeUser: provisioningRuntimeUser,
          });
          if (provisioned.status === 'pending') return provisioned.response;
          await resolveAccountDataContextFromHono(c, provisioned.accountId);
          runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped: true });
          user = { id: provisioned.userId, email: normalizedEmail, name: defaultName };
        } else {
          await runtimeUsers!.syncUser({
            userId: newUserId,
            email: normalizedEmail,
            name: defaultName,
            active: true,
            emailVerified: emailVerifiedByInvitation,
            userType: 'end_user',
            sourceRef: 'direct_auth_passkey',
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
      } catch (piiError) {
        // No account, so the reserved use goes back (a retry reserves again).
        if (signupInvitation) {
          await releaseSignupInvitation(invitationDatabase(c, tenantId), log, {
            reservation: signupInvitation.reservation,
            tenantId,
          });
        }
        const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, piiError);
        if (writeFenceResponse) return writeFenceResponse;
        log.error('Failed to create canonical runtime user', {
          action: 'runtime_user_create',
          errorType: piiError instanceof Error ? piiError.name : 'Unknown',
        });
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }

      user ??= { id: newUserId, email: normalizedEmail, name: defaultName };
    }
    // The reserved use now belongs to this account, and can only ever be applied to it.
    if (signupInvitation) {
      await bindSignupInvitation(c, log, {
        reservation: signupInvitation.reservation,
        tenantId,
        userId: user.id,
      });
    }

    // Get existing passkeys for exclusion
    const accountScoped = routedAccountStorage;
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
        if (!normalizedId) return null;

        return {
          id: normalizedId,
          type: 'public-key' as const,
          transports: pk.transports.length > 0 ? pk.transports : undefined,
        };
      })
      .filter((cred): cred is NonNullable<typeof cred> => cred !== null);

    // Generate registration options
    const encoder = new TextEncoder();
    const authenticatorSelection: {
      authenticatorAttachment?: 'platform' | 'cross-platform';
      residentKey: 'required' | 'preferred' | 'discouraged';
      userVerification: 'required';
    } = {
      residentKey: resident_key,
      // Always required, whatever `user_verification` the request names (still accepted, ignored):
      // the finish step refuses a registration without the user-verified flag, so an option that
      // allowed one would start what it cannot complete.
      userVerification: 'required',
    };

    if (authenticator_type !== 'any') {
      authenticatorSelection.authenticatorAttachment = authenticator_type;
    }

    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      // @ts-ignore - TextEncoder.encode() returns compatible Uint8Array
      userID: encoder.encode(user.id),
      userName: normalizedEmail ?? user.id,
      userDisplayName: display_name || user.name || normalizedEmail || user.id,
      excludeCredentials,
      authenticatorSelection,
      attestationType: 'none',
    });

    // Store challenge using userId-based sharding
    const challengeId = crypto.randomUUID();
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      user.id,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `direct_passkey_signup:${user.id}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_passkey_signup',
      userId: user.id,
      challenge: options.challenge,
      ttl: CHALLENGE_TTL,
      email: normalizedEmail ?? undefined,
      metadata: {
        code_challenge,
        client_id,
        channel,
        scope,
        origin: webAuthnOrigin,
        rpID,
        related_origin: rpID !== new URL(webAuthnOrigin).hostname,
        challenge_id: challengeId,
        authorization_challenge_id,
        ...(Object.keys(customFieldValidation.values).length > 0
          ? { custom_fields: customFieldValidation.values }
          : {}),
        ...(signupInvitation ? signupInvitation.reservation : {}),
        // The registration interaction it belongs to (a live one of the tenant, checked when the
        // policy was read): the session it ends in goes to that Flow's own destination.
        ...(signUpPolicy.source === 'interaction'
          ? { runtime_interaction_id: c.req.header(SIGN_IN_ATTEMPT_INTERACTION_HEADER) }
          : {}),
        // An address not proven yet, under a Flow that checks it before the sign-up is final:
        // the passkey alone does not settle the sign-up (its email check does).
        ...(signUpPolicy.fromFlow &&
        signUpPolicy.policy.email_check === 'before' &&
        normalizedEmail &&
        !emailVerifiedByInvitation
          ? { settle_after_email_check: true }
          : {}),
      },
    });

    // Also store challenge_id -> userId mapping for finish endpoint
    const challengeMapStore = await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      getTenantIdFromContext(c)
    );
    await challengeMapStore.storeChallengeRpc({
      id: `direct_passkey_signup_map:${challengeId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_passkey_signup_map',
      userId: user.id,
      challenge: challengeId, // Just for reference
      ttl: CHALLENGE_TTL,
    });

    return c.json({
      challenge_id: challengeId,
      options: {
        rp: options.rp,
        user: options.user,
        challenge: options.challenge,
        pubKeyCredParams: options.pubKeyCredParams,
        timeout: options.timeout,
        excludeCredentials: options.excludeCredentials,
        authenticatorSelection: options.authenticatorSelection,
        attestation: options.attestation,
        extensions: options.extensions,
      },
    });
  } catch (error) {
    log.error('Direct passkey signup start error', {
      action: 'signup_start',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Passkey Signup Finish
 * POST /api/v1/auth/direct/passkey/signup/finish
 */
export async function directPasskeySignupFinishHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');
  let failureStage = 'request_parse';

  try {
    const body = await c.req.json<{
      challenge_id: string;
      credential: RegistrationResponseJSON;
      code_verifier: string;
      channel: DirectAuthChannel;
    }>();

    const { challenge_id, credential, code_verifier, channel } = body;

    if (!challenge_id || !credential || !code_verifier || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challenge_id, credential, code_verifier, channel' },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Find user by challenge_id from metadata
    // We need to search for the challenge - it's stored by userId
    // The challenge_id was stored in metadata during signup/start
    // Get tenantId for user lookup
    const tenantId = getTenantIdFromContext(c);
    const assurance = await readDirectAuthAssurance(c, tenantId);
    if ('error' in assurance) return assurance.error;

    // Passkey sign-up may have been turned off since the challenge was issued. Decided before the
    // challenge is consumed: a switch that is off, or settings that cannot be read for a moment,
    // must not burn a challenge whose account the start already created (the retry would find the
    // challenge gone, and a new start would conflict with that account). Turning the switch off
    // between this check and the consume below is a race we accept: the Durable Object
    // calls in between make it a short window (its length is not guaranteed), and the account and
    // challenge came from a start made while sign-up was allowed.
    failureStage = 'method_gate';
    const methodDisabledError = await rejectIfAuthenticationMethodDisabled(
      c,
      tenantId,
      'passkey',
      'signup'
    );
    if (methodDisabledError) return methodDisabledError;

    // Look up userId from challenge_id mapping
    // We stored this mapping in signup/start using challenge_id-based sharding
    failureStage = 'challenge_map_store';
    const challengeMapStore = await getChallengeStoreByChallengeId(
      c.env,
      challenge_id,
      getTenantIdFromContext(c)
    );
    let userId: string;

    try {
      failureStage = 'challenge_map_lookup';
      // Get userId from challenge_id mapping
      const mappingData = (await challengeMapStore.getChallengeRpc(
        `direct_passkey_signup_map:${challenge_id}`
      )) as { userId: string } | null;

      if (mappingData && mappingData.userId) {
        userId = mappingData.userId;
      } else {
        // If no mapping, the challenge wasn't stored correctly
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
      }
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Now consume the actual challenge using userId-based sharding
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      userId,
      getTenantIdFromContext(c)
    );

    let challengeData: {
      challenge: string;
      email?: string;
      metadata?: {
        code_challenge: string;
        client_id: string;
        channel: DirectAuthChannel;
        scope?: string;
        origin: string;
        rpID: string;
        related_origin?: boolean;
        custom_fields?: Record<string, unknown>;
        authorization_challenge_id?: string;
        invite_id?: string;
        invite_reservation_id?: string;
        settle_after_email_check?: boolean;
        runtime_interaction_id?: string;
      };
    };

    try {
      failureStage = 'challenge_consume';
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: `direct_passkey_signup:${userId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'direct_passkey_signup',
      })) as typeof challengeData;
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Verify PKCE
    failureStage = 'pkce_verify';
    const isValidPKCE = await verifyPKCE(
      code_verifier,
      challengeData.metadata?.code_challenge || ''
    );
    if (!isValidPKCE) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    }
    if (challengeData.metadata?.channel !== channel) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    }

    const origin = challengeData.metadata?.origin || '';
    const rpID = challengeData.metadata?.rpID || '';
    if (!(await relatedPasskeyChallengeAllowed(c, challengeData.metadata ?? {})))
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);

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
      log.error('Registration verification failed', {
        action: 'signup_finish',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    const { verified, registrationInfo } = verification;

    if (!verified || !registrationInfo) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    // When the attestation was verified: the proof instant of the grant bound reserved below.
    const proofVerifiedAtMs = Date.now();

    // Handle @simplewebauthn version compatibility
    const regInfo = registrationInfo as unknown as RegistrationInfoCompat;
    const credentialID = regInfo.credentialID || regInfo.credential?.id;
    const credentialPublicKey = regInfo.credentialPublicKey || regInfo.credential?.publicKey;
    const counter = regInfo.counter ?? regInfo.credential?.counter ?? 0;

    if (!credentialID || !credentialPublicKey) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    // Store passkey
    failureStage = 'account_context_resolve';
    if (usesRoutedAccountStorage(c)) {
      await resolveAccountDataContextFromHono(c, userId);
    }
    const accountScoped = usesRoutedAccountStorage(c);
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const publicKeyBase64 = Buffer.from(credentialPublicKey).toString('base64');
    const credentialIDBase64URL = toBase64URLString(credentialID);
    const passkeyId = crypto.randomUUID();

    failureStage = 'passkey_create';
    await authCtx.repositories.passkey.create({
      id: passkeyId,
      user_id: userId,
      credential_id: credentialIDBase64URL,
      rp_id: rpID,
      public_key: publicKeyBase64,
      counter,
      transports: (credential.response.transports || []) as AuthenticatorTransport[],
      device_name: 'Direct Auth Passkey',
      aaguid: regInfo.aaguid ?? null,
    });
    failureStage = 'passkey_route_publish';
    await publishTenantD1PasskeyRoute(c, {
      tenantId,
      userId,
      passkeyId,
      credentialId: credentialIDBase64URL,
      rpId: rpID,
    });
    // Its passkey registered: no longer an unfinished sign-up's account, unless its Flow checks
    // the address first (then its verified email code settles it, and the clean-up removes an
    // account whose address is never proven).
    if (challengeData.metadata?.settle_after_email_check !== true) {
      await settleRegistrationPending(authCtx.coreAdapter, tenantId, userId);
    } else {
      // Its mark now waits for the address: the clean-up takes nothing but a verified address
      // (not this passkey, nor the sign-in it makes) as its proof.
      await authCtx.coreAdapter.execute(
        `UPDATE identity_accounts
            SET registration_pending_flow = 'email_code'
          WHERE tenant_id = ?
            AND user_id = ?
            AND registration_pending_expires_at IS NOT NULL`,
        [tenantId, userId]
      );
    }

    const now = Date.now();
    failureStage = 'runtime_user_lookup';
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });

    // Check if this is a new user (created in this flow)
    const runtimeUser = await runtimeUsers.findById(userId, { includeInactive: true });
    const isNewUser = runtimeUser ? now - Date.parse(runtimeUser.created_at) < 60000 : false;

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

    // The use the start reserved goes to the user this challenge was bound to.
    const signupInvitation = signupInvitationFromMetadata(challengeData.metadata);
    if (signupInvitation) {
      failureStage = 'invitation_apply';
      await completeSignupInvitation(
        {
          invitations: () => invitationDatabase(c, tenantId),
          assignments: authCtx.coreAdapter,
          cache: c.env.REBAC_CACHE,
        },
        log,
        { reservation: signupInvitation, tenantId, userId, now: Math.floor(now / 1000) }
      );
    }

    // The grant bound of this proof, reserved in the request that verified it (§4.7). The new
    // account's authentication state is initialized first (reservation refuses an absent one).
    failureStage = 'grant_bound_reserve';
    try {
      await ensureAccountAuthenticationState(c.env, tenantId, userId, () =>
        runtimeUsers.findAccountAuthenticationState(userId)
      );
    } catch (error) {
      if (!isAccountAuthenticationDeniedError(error)) throw error;
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }
    const proofBound = await reserveGrantBound(c.env, {
      tenantId,
      userId,
      provenAtMs: proofVerifiedAtMs,
    });
    if (proofBound.outcome === 'unavailable') {
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Authentication state unavailable.',
        },
        503,
        { 'Retry-After': '1' }
      );
    }
    if (proofBound.outcome === 'deny') {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    // Generate auth_code
    failureStage = 'auth_code_issue';
    const { code: authCode, expiresIn: authCodeExpiresIn } = await generateAuthCode(
      c.env,
      tenantId,
      userId,
      challengeData.metadata?.code_challenge || '',
      {
        method: 'passkey_signup',
        client_id: challengeData.metadata?.client_id,
        channel,
        scope: challengeData.metadata?.scope,
        transaction_id: challenge_id,
        passkey_id: passkeyId,
        is_new_user: isNewUser,
        authorization_challenge_id: challengeData.metadata?.authorization_challenge_id,
        ...(typeof challengeData.metadata?.runtime_interaction_id === 'string'
          ? { runtime_interaction_id: challengeData.metadata.runtime_interaction_id }
          : {}),
      },
      assurance.settings,
      { kind: 'proof', boundAtMs: proofBound.boundAtMs }
    );

    return c.json({
      direct_auth_artifact: authCode,
      expires_in: authCodeExpiresIn,
      is_new_user: isNewUser,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct passkey signup finish error', {
      action: 'signup_finish',
      failureStage,
      errorType: error instanceof Error ? error.name : 'Unknown',
      errorCode:
        error instanceof Error && /^[a-z0-9_]+$/u.test(error.message)
          ? error.message
          : 'unclassified',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// ===== Email Code Handlers =====

type DirectEmailVerificationMethod = 'email_code' | 'email_verification_protocol';

interface DirectEmailVerificationCompletionInput {
  tenantId: string;
  userId: string;
  trustedEmail: string;
  channel: DirectAuthChannel;
  transactionId: string;
  method: DirectEmailVerificationMethod;
  metadata: Record<string, unknown>;
  /** Read before the challenge was spent (readDirectAuthAssurance). */
  assuranceSettings: Record<string, unknown>;
}

interface EmailVerificationProtocolChallengeData {
  challenge?: string;
  tenantId?: string;
  type?: string;
  metadata?: Record<string, unknown>;
}

function emailVerificationProtocolMetadataMatches(
  metadata: Record<string, unknown> | undefined,
  runtimeInteractionId: string,
  externalOrigin: string
): boolean {
  if (!metadata) return false;

  return (
    metadataString(metadata, 'interaction_id') === runtimeInteractionId &&
    metadataString(metadata, 'expected_origin') === externalOrigin
  );
}

async function emailVerificationProtocolChallengeIsCurrent(
  c: Context<{ Bindings: Env }>,
  challengeTenantId: string,
  metadata: Record<string, unknown> | undefined
): Promise<boolean> {
  if (!metadata) return false;
  const interactionId = metadataString(metadata, 'interaction_id');
  const sourceStepId = metadataString(metadata, 'source_step_id');
  const verificationStepId = metadataString(metadata, 'verification_step_id');
  const contractHash = metadataString(metadata, 'contract_hash');
  if (!interactionId || !sourceStepId || !verificationStepId || !contractHash) {
    return false;
  }

  try {
    const authCtx = createAuthContextFromHono(c, challengeTenantId);
    const interaction = await authCtx.coreAdapter.queryOne<{
      state: string;
      current_step_id: string | null;
      contract_hash: string;
      expires_at: number;
    }>(
      `SELECT state, current_step_id, contract_hash, expires_at
         FROM flow_interactions
        WHERE tenant_id = ? AND id = ?`,
      [challengeTenantId, interactionId]
    );
    return Boolean(
      interaction &&
      (interaction.state === 'created' || interaction.state === 'active') &&
      interaction.expires_at > Math.floor(Date.now() / 1000) &&
      interaction.contract_hash === contractHash &&
      (interaction.current_step_id === sourceStepId ||
        interaction.current_step_id === verificationStepId)
    );
  } catch {
    return false;
  }
}

async function completeDirectEmailVerification(
  c: Context<{ Bindings: Env }>,
  input: DirectEmailVerificationCompletionInput
): Promise<Response> {
  const {
    tenantId,
    userId,
    trustedEmail,
    channel,
    transactionId,
    method,
    metadata,
    assuranceSettings,
  } = input;
  const log = getLogger(c).module('DIRECT-AUTH');
  // The code (or provider proof) was verified just before this was called.
  const provenAtMs = Date.now();
  // What the code was sent for still holds: the method's switch for that usage, and a
  // re-authentication proves only the user it was asked of.
  // An email code attempt's failures are recorded with its Flow interaction, if it has one.
  const failed = signInAttemptFailureRecorder(
    c,
    tenantId,
    method === 'email_code' ? metadata : null,
    'email_code',
    userId
  );
  const usage = metadata.usage;
  if (usage !== 'login' && usage !== 'signup' && usage !== 'reauth') {
    // Sent before the usage was recorded (or tampered with): ask for a new code.
    return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED), 'challenge_expired');
  }
  const disabled = await rejectIfAuthenticationMethodDisabled(c, tenantId, 'email_otp', usage);
  if (disabled) return failed(disabled, 'method_disabled');
  if (usage === 'reauth' && metadata.reauth_user_id !== userId) {
    return failed(
      createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
      'account_mismatch',
      userId
    );
  }
  const tenantD1 = usesRoutedAccountStorage(c);
  let runtimeUser: CanonicalOtpLoginUser | null;
  let coreAdapter: DatabaseAdapter;

  if (tenantD1) {
    const accountData = await resolveOtpAccountCoreDataContextByIdentifierFromHono(c, {
      indexKind: 'account_id',
      identifier: `account:${userId}`,
      expectedAccountId: `account:${userId}`,
      expectedLegacyUserId: userId,
      trustedEmail,
    });
    runtimeUser = accountData.user;
    coreAdapter = ensureDatabaseAdapter(accountData.coreDb, 'otp-account-core');
  } else {
    const authCtx = createAuthContextFromHono(c, tenantId);
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
    runtimeUser = await runtimeUsers.findForOtpLogin(userId, trustedEmail, {
      includeInactive: true,
    });
    coreAdapter = authCtx.coreAdapter;
  }

  if (!runtimeUser || runtimeUser.active !== 1) {
    return failed(
      createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS),
      'account_unavailable',
      userId
    );
  }

  const guestDenial = await guestCredentialDenial(c, coreAdapter, tenantId, userId);
  if (guestDenial) return failed(guestDenial, 'guest_denied', userId);

  // The account is proven now (a code to its address, whatever began it): no longer an unfinished
  // sign-up's. A clear that fails is logged; the clean-up checks an account again before it acts.
  await settleRegistrationPending(coreAdapter, tenantId, userId);

  const now = Date.now();
  const isNewUser = now - Date.parse(runtimeUser.created_at) < 60000;
  await withGroupInputWrite(
    coreAdapter,
    tenantId,
    userId,
    'registration:direct-email',
    async () => {
      if (tenantD1) {
        if (runtimeUser.email_verified !== 1) {
          await markOtpLoginEmailVerified(coreAdapter, tenantId, userId, now);
        }
      } else {
        const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
        await runtimeUsers.markEmailVerifiedAndTouchLastLogin(userId, now);
      }

      // The use the send reserved goes to the user the code was sent to, the account that send
      // created (an existing account never carries a reservation).
      const signupInvitation = signupInvitationFromMetadata(metadata);
      if (signupInvitation) {
        await completeSignupInvitation(
          {
            invitations: () => invitationDatabase(c, tenantId),
            assignments: coreAdapter,
            cache: c.env.REBAC_CACHE,
          },
          log,
          { reservation: signupInvitation, tenantId, userId, now: Math.floor(now / 1000) }
        );
      }

      // Save custom registration fields if present.
      const customFieldsValue = metadata.custom_fields;
      const customFields =
        customFieldsValue &&
        typeof customFieldsValue === 'object' &&
        !Array.isArray(customFieldsValue)
          ? (customFieldsValue as Record<string, unknown>)
          : undefined;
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
    }
  ).catch((error: unknown) => {
    log.warn(
      'Failed to settle registration attributes',
      { action: 'registration_fields_persist' },
      error as Error
    );
  });

  const { code: authCode, expiresIn: authCodeExpiresIn } = await generateAuthCode(
    c.env,
    tenantId,
    userId,
    metadataString(metadata, 'code_challenge') || '',
    {
      method,
      client_id: metadataString(metadata, 'client_id'),
      channel,
      scope: metadataString(metadata, 'scope'),
      transaction_id: metadataString(metadata, 'transaction_id') || transactionId,
      is_new_user: isNewUser,
      // What the code was sent for (sign-up or sign-in), as the challenge recorded it.
      usage,
      // When the email was proven (milliseconds), as the passkey artifact records it.
      proven_at: provenAtMs,
      authorization_challenge_id: metadataString(metadata, 'authorization_challenge_id'),
      runtime_interaction_id: metadataString(metadata, 'runtime_interaction_id'),
      // The interaction the send checked (a header names it too): the session follows its Flow.
      ...(signInAttemptInteractionFromMetadata(metadata)
        ? {
            [SIGN_IN_ATTEMPT_INTERACTION_METADATA_KEY]:
              signInAttemptInteractionFromMetadata(metadata),
          }
        : {}),
    },
    assuranceSettings,
    // Tier 2 (D15): provenance unchanged; the code stores the read-only epoch-relative bound.
    { kind: 'tier2' }
  );

  if (method === 'email_code') {
    publishEvent(c, {
      type: AUTH_EVENTS.EMAIL_CODE_SUCCEEDED,
      tenantId,
      data: {
        userId,
        method: 'email_code',
        clientId: metadataString(metadata, 'client_id') || 'direct-auth',
      } satisfies AuthEventData,
    }).catch(() => {});
  } else {
    publishEvent(c, {
      type: 'auth.email_verification_protocol.succeeded',
      tenantId,
      data: {
        userId,
        method: 'email_verification_protocol',
        clientId: metadataString(metadata, 'client_id') || 'direct-auth',
      },
    }).catch(() => {});
  }

  return c.json({
    direct_auth_artifact: authCode,
    expires_in: authCodeExpiresIn,
    is_new_user: isNewUser,
  });
}

async function tryEmailVerificationProtocol(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    challengeTenantId: string;
    userId: string;
    normalizedEmail: string;
    channel: DirectAuthChannel;
    presentationToken: string | undefined;
    challengeId: string | undefined;
    runtimeInteractionId: string | undefined;
    completionMetadata: Record<string, unknown>;
    /** Read before the send limit was counted; none when no presentation came. */
    assuranceSettings: Record<string, unknown> | undefined;
  }
): Promise<Response | null> {
  const {
    tenantId,
    challengeTenantId,
    userId,
    normalizedEmail,
    channel,
    presentationToken,
    challengeId,
    runtimeInteractionId,
    completionMetadata,
    assuranceSettings,
  } = input;

  // The runtime interaction, browser challenge, user, and resulting managed session must all
  // remain within one tenant. Email-domain routing can change the Direct Auth tenant after the
  // Flow challenge was issued, so never complete EVP across that boundary.
  if (tenantId !== challengeTenantId) {
    return null;
  }

  if (
    !assuranceSettings ||
    channel !== 'browser' ||
    typeof presentationToken !== 'string' ||
    presentationToken.length === 0 ||
    typeof challengeId !== 'string' ||
    challengeId.length === 0 ||
    typeof runtimeInteractionId !== 'string' ||
    runtimeInteractionId.length === 0
  ) {
    return null;
  }

  const externalOrigin = getDirectAuthWebAuthnOrigin(c, c.req.header('origin'));
  if (!externalOrigin) return null;

  const challengeKey = `email_verification_protocol:${challengeId}`;
  const challengeStore = await getChallengeStoreByChallengeId(
    c.env,
    challengeId,
    challengeTenantId
  ).catch(() => null);
  if (!challengeStore) return null;

  let challengeData: EmailVerificationProtocolChallengeData | null;

  try {
    challengeData = (await challengeStore.getChallengeRpc(
      challengeKey
    )) as EmailVerificationProtocolChallengeData | null;
  } catch {
    return null;
  }

  if (
    !challengeData ||
    challengeData.type !== 'email_verification_protocol' ||
    challengeData.tenantId !== challengeTenantId ||
    typeof challengeData.challenge !== 'string' ||
    challengeData.challenge.length === 0 ||
    !emailVerificationProtocolMetadataMatches(
      challengeData.metadata,
      runtimeInteractionId,
      externalOrigin
    )
  ) {
    return null;
  }

  if (
    !(await emailVerificationProtocolChallengeIsCurrent(
      c,
      challengeTenantId,
      challengeData.metadata
    ))
  ) {
    return null;
  }

  const expectedNonce = challengeData.challenge;
  const verificationResult = await verifyEmailVerificationProtocol({
    presentationToken,
    expectedEmail: normalizedEmail,
    expectedNonce,
    expectedAudience: externalOrigin,
  }).catch(() => ({ verified: false as const, reason: 'invalid_presentation' as const }));

  if (!verificationResult.verified) return null;

  let consumedChallenge: EmailVerificationProtocolChallengeData;
  try {
    consumedChallenge = (await challengeStore.consumeChallengeRpc({
      id: challengeKey,
      tenantId: challengeTenantId,
      type: 'email_verification_protocol',
      challenge: expectedNonce,
    })) as EmailVerificationProtocolChallengeData;
  } catch {
    return null;
  }

  if (
    consumedChallenge.challenge !== expectedNonce ||
    !emailVerificationProtocolMetadataMatches(
      consumedChallenge.metadata,
      runtimeInteractionId,
      externalOrigin
    )
  ) {
    return null;
  }
  if (
    !(await emailVerificationProtocolChallengeIsCurrent(
      c,
      challengeTenantId,
      consumedChallenge.metadata
    ))
  ) {
    return null;
  }

  return completeDirectEmailVerification(c, {
    tenantId,
    userId,
    trustedEmail: normalizedEmail,
    channel,
    transactionId: challengeId,
    method: 'email_verification_protocol',
    metadata: {
      ...completionMetadata,
      runtime_interaction_id: runtimeInteractionId,
    },
    assuranceSettings,
  });
}

/**
 * Email Code Send
 * POST /api/v1/auth/direct/email-code/send
 */
export async function directEmailCodeSendHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      client_id: string;
      email: string;
      code_challenge: string;
      code_challenge_method: CodeChallengeMethod;
      channel: DirectAuthChannel;
      scope?: string;
      locale?: string;
      invite_token?: string;
      authorization_challenge_id?: string;
      display_name?: string;
      name?: string;
      custom_fields?: Record<string, unknown>;
      human_verification_response?: string;
      cf_turnstile_response?: string;
      email_verification_token?: string;
      email_verification_challenge_id?: string;
      runtime_interaction_id?: string;
    }>();

    const {
      client_id,
      email,
      code_challenge,
      code_challenge_method,
      channel,
      scope,
      locale,
      invite_token,
      authorization_challenge_id,
      display_name,
      name,
      custom_fields,
      human_verification_response,
      cf_turnstile_response,
      email_verification_token,
      email_verification_challenge_id,
      runtime_interaction_id,
    } = body;

    if (!client_id || !email || !code_challenge || code_challenge_method !== 'S256' || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: {
          field: 'client_id, email, code_challenge, code_challenge_method=S256, channel',
        },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const clientValidation = await validateDirectAuthClient(
      c,
      client_id,
      channel,
      c.req.header('origin')
    );
    if (!clientValidation.valid) {
      return clientValidation.errorResponse as Response;
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const normalizedEmail = email.toLowerCase();
    const boundRuntimeInteractionId =
      typeof runtime_interaction_id === 'string' &&
      runtime_interaction_id.length > 0 &&
      runtime_interaction_id.length <= 128
        ? runtime_interaction_id
        : undefined;
    const rawDisplayName = submittedSignUpName(
      typeof display_name === 'string' ? display_name : typeof name === 'string' ? name : undefined,
      custom_fields
    );
    const displayName = rawDisplayName?.trim() || null;

    // Check/create user
    const challengeTenantId = getTenantIdFromContext(c);
    let tenantId = challengeTenantId;
    const routingCoreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;

    // Invitation token routing: overrides all other tenant resolution. Whether the invitation still
    // has a use for this sign-up is decided when its use is reserved, below.
    let invitedTokenId: string | null = null;
    if (invite_token) {
      const nowTs = Math.floor(Date.now() / 1000);
      const invitation = await findActiveInvitationByToken(routingCoreAdapter, invite_token, nowTs);

      if (!invitation || invitationUnknownOnHost(c, invitation)) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
      }
      // If invitation is restricted to a specific email, enforce it
      if (invitation.invited_email && invitation.invited_email.toLowerCase() !== normalizedEmail) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      tenantId = invitation.tenant_id;
      invitedTokenId = invitation.id;
    }

    // A Flow interaction is tenant-bound before Direct Auth begins. Invitations must not move a
    // runtime-bound request into another tenant, otherwise the user, OTP/EVP challenge, artifact,
    // managed session, and Flow interaction would be split across tenant stores.
    if (boundRuntimeInteractionId && tenantId !== challengeTenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const tenantD1 = usesRoutedAccountStorage(c);
    if (tenantD1 && tenantId !== challengeTenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // An email verification presentation can complete the login here: its assurance settings are
    // read before the send limit is counted, so settings that cannot be read cost nothing.
    let presentationAssurance: Record<string, unknown> | undefined;
    if (typeof email_verification_token === 'string' && email_verification_token.length > 0) {
      const assurance = await readDirectAuthAssurance(c, tenantId);
      if ('error' in assurance) return assurance.error;
      presentationAssurance = assurance.settings;
    }

    // Rate limiting: the tenant's email send limit (rate_limit.email_max_requests per
    // rate_limit.email_window; 3 per 15 minutes by default)
    const emailSendLimit = await resolveEmailSendLimit(c.env, tenantId);
    const emailCodeLimiterKey = buildDOKey('rate-limit', 'email-code', tenantId);
    const sendRateLimiter = c.env.AUTH_RUNTIME_PORTS?.rateLimit;
    const rateLimitResult = sendRateLimiter
      ? await (async () => {
          const checked = await sendRateLimiter.check({
            tenantId,
            key: `${emailCodeLimiterKey}:direct_email_code:${normalizedEmail}`,
            windowSeconds: emailSendLimit.windowSeconds,
            maxRequests: emailSendLimit.maxRequests,
          });
          return {
            allowed: checked.allowed,
            retryAfter: Math.min(
              emailSendLimit.windowSeconds,
              Math.max(1, Math.ceil(checked.resetAt - Date.now() / 1000))
            ),
          };
        })()
      : await c.env.RATE_LIMITER.get(
          c.env.RATE_LIMITER.idFromName(emailCodeLimiterKey)
        ).incrementRpc(`direct_email_code:${normalizedEmail}`, {
          windowSeconds: emailSendLimit.windowSeconds,
          maxRequests: emailSendLimit.maxRequests,
        });

    if (!rateLimitResult.allowed) {
      return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED, {
        variables: { retry_after: rateLimitResult.retryAfter },
      });
    }

    let runtimeUsers: CanonicalRuntimeUserStore | null = null;
    let user: { id: string; email: string; name: string | null } | null = null;
    let routedUser: CanonicalOtpLoginUser | null = null;
    let customFieldValues: Record<string, string> = {};

    if (tenantD1) {
      try {
        const accountData = await resolveOtpAccountCoreDataContextByIdentifierFromHono(c, {
          indexKind: 'email_exact',
          identifier: normalizedEmail,
          trustedEmail: normalizedEmail,
        });
        routedUser = accountData.user.active === 1 ? accountData.user : null;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'account_data_route_not_found') {
          throw error;
        }
      }
    } else {
      runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
    }

    const existingUser = tenantD1 ? routedUser : await runtimeUsers?.findByEmail(normalizedEmail);
    if (existingUser) {
      user = {
        id: existingUser.id,
        email: existingUser.email || normalizedEmail,
        name: existingUser.name || null,
      };
    }
    const existingEmailVerified = existingUser?.email_verified === 1;

    let suppressEmailCodeSend = false;

    // The usage is what this code will do (sign up a new address, re-authenticate the user a
    // re-authentication challenge names, or sign in), not merely the challenge's type: a login or
    // re-authentication challenge must not carry a sign-up, nor someone else's re-authentication.
    let challengeType: HumanVerificationAction | null = null;
    if (authorization_challenge_id) {
      const resolvedAction = await resolveDirectStartTurnstileAction(
        c,
        tenantId,
        authorization_challenge_id
      );
      if (typeof resolvedAction !== 'string') return resolvedAction.error;
      challengeType = resolvedAction;
      const interactionRefusal = await namedInteractionChallengeRefusal(
        c,
        tenantId,
        boundRuntimeInteractionId,
        authorization_challenge_id
      );
      if (interactionRefusal) return interactionRefusal;
    }
    const flowRefusal = await requireDirectServiceFlow(
      c,
      tenantId,
      client_id,
      'email_code',
      authorization_challenge_id,
      boundRuntimeInteractionId ?? ''
    );
    if (flowRefusal) return flowRefusal;
    const reauthUserId =
      challengeType === 'reauth'
        ? await readAuthorizationChallengeReauthUser(c.env, tenantId, authorization_challenge_id)
        : null;
    // Every answer, a code sent or not, states the same lifetime; a stored code is capped again
    // when it is stored, by the challenge it continues.
    const emailCodeLifetime = await directEmailCodeLifetime(
      c.env,
      tenantId,
      authorization_challenge_id
    );
    // A send within a registration Flow is held to its policy (registration-policy-gate.ts). Its
    // code lifetime is the Flow's for every send of it, a new address or not: the answer states
    // it, and must not tell the two apart.
    // A send held to a sign-up policy (registration-policy-gate.ts): the registration interaction
    // it names, else the tenant's own registration Flow. Not a re-authentication's.
    const signUpPolicy =
      challengeType === 'reauth'
        ? NO_POLICY
        : await signUpPolicyFor(c, tenantId, boundRuntimeInteractionId ?? null);
    // This endpoint signs in as well. Only a registration interaction's send is a sign-up
    // whatever the address; one that names none is a sign-up for a new address only.
    const inRegistration = signUpPolicy.source === 'interaction' && signUpPolicy.fromFlow;
    // One lifetime for every send under a sign-up policy, an address with an account or not: the
    // answer states it, and must not tell the two apart.
    const emailCodeTtl = signUpPolicy.fromFlow
      ? signUpCodeTtlSeconds(signUpPolicy.policy, emailCodeLifetime.ttlSeconds)
      : emailCodeLifetime.ttlSeconds;
    // Who may sign up: one not taken gets nothing, answered as any send (a refusal would tell a
    // new address from one with an account, where a sign-in goes on).
    const signUpRefused =
      signUpPolicy.fromFlow && (inRegistration || !user)
        ? eligibilityRefusal(signUpPolicy.policy, {
            email: normalizedEmail,
            hasInvitation: invitedTokenId !== null,
          })
        : null;
    // Answered like any other send, so the address's owner is not revealed; nothing else about the
    // address is looked at (no human verification either, whose requirements depend on it).
    if (challengeType === 'reauth' && (!user || !reauthUserId || user.id !== reauthUserId)) {
      log.info('Suppressing email-code send for another user than the re-authentication', {
        action: 'direct_email_code_send_suppressed',
        reason: 'reauth_user_mismatch',
      });
      return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
    }
    // A send that left its account being provisioned is sent again once the account exists; it is
    // still the send it was (a sign-up, already through its checks), not a new sign-in.
    const declaredScreen = readDeclaredHumanVerificationScreen(c);
    const resumeKey = await directEmailSendResumeKey({
      tenantId,
      email: normalizedEmail,
      codeChallenge: code_challenge,
      clientId: client_id,
      screen: declaredScreen ?? 'unspecified',
      ...(authorization_challenge_id
        ? { authorizationChallengeId: authorization_challenge_id }
        : {}),
    });
    // The record is read now and used up only once the send passed every check below (a refused
    // proof or attribute leaves it for the next try). A tenant in lite mode does not let it (made
    // of values that are not secret) stand in for human verification: a resumed send needs a proof
    // again (lite-mode.ts).
    const liteTenant = (await readLiteMode(c.env, tenantId)) !== 'off';
    const resumedSend =
      user && challengeType !== 'reauth'
        ? await peekDirectEmailSendResume(c.env, tenantId, resumeKey)
        : null;
    // A code sent again within a sign-up, to the account (not yet verified) its first send
    // created, is still that sign-up: the sign-up switch governs it and its code carries the
    // sign-up's attributes. Only the same sign-up has it (the same address, client, channel,
    // authorization challenge and Flow interaction, for the account its record names): a send from
    // any other sign-up, or with neither a challenge nor an interaction, signs in to the account.
    const signupResendKey = await directEmailSignupResendKey({
      tenantId,
      email: normalizedEmail,
      clientId: client_id,
      channel,
      ...(authorization_challenge_id
        ? { authorizationChallengeId: authorization_challenge_id }
        : {}),
      ...(boundRuntimeInteractionId ? { runtimeInteractionId: boundRuntimeInteractionId } : {}),
    });
    const signupResend =
      user &&
      !existingEmailVerified &&
      !resumedSend &&
      challengeType !== 'reauth' &&
      signupResendKey
        ? await readDirectEmailSignupResend(c.env, tenantId, signupResendKey, user.id)
        : null;
    const unregisteredBehavior =
      !user && challengeType !== 'reauth'
        ? await unregisteredSignInBehavior(c, tenantId, boundRuntimeInteractionId, !!invite_token)
        : null;
    const emailCodeUsage: HumanVerificationAction = unregisteredBehavior
      ? 'login'
      : (resumedSend?.usage ??
        (!user || signupResend ? 'signup' : challengeType === 'reauth' ? 'reauth' : 'login'));
    // An address with an account, sent for within a registration Flow: what it gets is the
    // Flow's. `login`: the sign-in code it gets today. `reject`: refused, saying so. `mail`: the
    // usual answer and no code; its owner is told by email instead.
    // An account whose address is not proven yet (a sign-up still checking it, a passkey sign-up
    // under `email_check: before`) is not an address in use: its code is the one it waits for.
    const addressInUse = inRegistration && user !== null && existingEmailVerified;
    if (addressInUse && emailCodeUsage === 'login') {
      if (signUpPolicy.policy.duplicate === 'reject') {
        return registrationRefusalResponse(c, signUpPolicy.policy, 'account_exists');
      }
    }
    const noticeExistingAccount =
      addressInUse &&
      user !== null &&
      emailCodeUsage === 'login' &&
      signUpPolicy.policy.duplicate === 'mail';
    // The token is checked against the screen it came from (a re-authentication only ever takes
    // its own screen's token). A client that does not say keeps the earlier inference. Whatever the
    // screen, the setting for what the code does (signing up a new address) asks for a token too.
    // A sign-up's resend is asked for what a code to an existing account is (a sign-in): its
    // sign-up passed the sign-up's check when the account was created, and the resend asks no
    // less than it did before it was a sign-up.
    const turnstileAction: HumanVerificationAction =
      challengeType === 'reauth'
        ? 'reauth'
        : (declaredScreen ?? challengeType ?? (user ? 'login' : 'signup'));
    const humanVerificationUsage: HumanVerificationAction = signupResend ? 'login' : emailCodeUsage;
    // A sign-in Flow that guides an address without an account (unregistered_signin: guide): such
    // an address is never signed up from here. Only a sign-in (not a re-authentication or an
    // invitation's sign-up) bound to such an interaction. What it is held to is the LOGIN human
    // verification, whatever screen the caller says its token came from.
    const guiding = unregisteredBehavior === 'guide';
    const turnstileAlsoRequiredFor: HumanVerificationAction[] = unregisteredBehavior
      ? turnstileAction === 'login'
        ? []
        : ['login']
      : humanVerificationUsage === turnstileAction
        ? []
        : [humanVerificationUsage];
    // The attributes the code carries: a new address's, or a resumed send's (sent again), are
    // checked below; a resend's are the ones its sign-up's record holds, as they were checked then,
    // and nothing this request sends is taken (the check below is not run for it).
    customFieldValues = signupResend?.customFields ?? {};
    const emailOtpEnabled = await isAuthenticationMethodUsageEnabled(
      c.env,
      tenantId,
      'email_otp',
      emailCodeUsage
    );
    // A sign-up's code, where the Flow's profile does not sign people up by email code.
    if (
      emailOtpEnabled &&
      emailCodeUsage === 'signup' &&
      !(await profileAllowsSignUp(c, tenantId, signUpPolicy, 'mail_otp'))
    ) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because the Flow profile does not offer it', {
        action: 'direct_email_code_send_suppressed',
        reason: 'profile_method_disabled',
      });
    }
    if (!emailOtpEnabled) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because email OTP usage is disabled', {
        action: 'direct_email_code_send_suppressed',
        reason: 'method_disabled',
        usage: emailCodeUsage,
      });
    }
    // A resumed send already passed human verification (its single-use token is spent), except on
    // a lite tenant (above).
    const turnstileError =
      resumedSend && !liteTenant
        ? null
        : await verifyHumanVerificationForAction(
            c,
            turnstileAction,
            human_verification_response ?? cf_turnstile_response,
            turnstileAlsoRequiredFor
          );
    if (turnstileError) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because human verification failed', {
        action: 'direct_email_code_send_suppressed',
        reason: 'human_verification',
        usage: turnstileAction,
      });
    }
    // A guided address (above) is never signed up: it is told there is no account once the send
    // has passed what a real sign-in code goes through (the send limit and client checks above,
    // the login human verification, the email code switch for sign-in); a send that has not is
    // answered as any other send is, creating and sending nothing.
    if (guiding) {
      if (
        turnstileError ||
        !(await isAuthenticationMethodUsageEnabled(c.env, tenantId, 'email_otp', 'login'))
      ) {
        log.info('Suppressing email-code send to an address a sign-in Flow guides', {
          action: 'direct_email_code_send_suppressed',
          reason: turnstileError ? 'human_verification' : 'method_disabled',
          usage: 'login',
        });
        return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
      }
      log.info('Not creating an account for an address a sign-in Flow guides', {
        action: 'direct_email_code_send_suppressed',
        reason: 'account_not_found',
      });
      scheduleSignInAttemptFailure(c, {
        tenantId,
        metadata: await signInAttemptInteractionMetadata(c, tenantId, boundRuntimeInteractionId),
        method: 'email_code',
        reasonCode: 'credential_not_found',
      });
      return accountNotFoundResponse(
        c,
        await signUpAvailableForGuide(c, tenantId, boundRuntimeInteractionId)
      );
    }
    if (unregisteredBehavior === 'generic') {
      return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
    }

    if (signUpRefused && !suppressEmailCodeSend) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because the registration policy refuses it', {
        action: 'direct_email_code_send_suppressed',
        reason: 'signup_policy',
        refusal: signUpRefused,
      });
    }
    // The owner of an address with an account, told of a sign-up for it (`duplicate: mail`) once
    // the request passed human verification, like any send: no code, the usual answer.
    if (noticeExistingAccount && user && !suppressEmailCodeSend) {
      suppressEmailCodeSend = true;
      await notifyExistingAccountSignUp(c, {
        tenantId,
        userId: user.id,
        email: normalizedEmail,
      });
      log.info('Suppressing email-code send for an address that has an account', {
        action: 'direct_email_code_send_suppressed',
        reason: 'signup_account_exists',
      });
    }

    // A recently deleted account's address where the tenant blocks re-registration: nothing is
    // created or sent, and the reply is the usual one.
    if (
      !user &&
      !suppressEmailCodeSend &&
      (await checkEmailRegistration(c.env, { tenantId, email: normalizedEmail })) !== 'allowed'
    ) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because re-registration is not allowed', {
        action: 'direct_email_code_send_suppressed',
        reason: 'reregistration_not_allowed',
      });
    }

    // A new address signs up: its attributes are checked against the screen of the Flow step
    // they were entered on (see signup-screen-check.ts). A refusal sends nothing and answers as
    // usual, so it does not tell that the address has no account. A sign-up's send resumed once
    // its account was made is that sign-up still: its attributes, sent again, are checked (and
    // kept with its code) the same way.
    const signsUp = !user || resumedSend?.usage === 'signup';
    // The attributes the sign-up's screen asks for: kept with the account as the registration
    // list's are.
    let signUpScreenFields: string[] = [];
    if (signsUp && !suppressEmailCodeSend) {
      // The tenant the account is made in (an invitation may name another; one bound to an
      // interaction cannot, above), and the interaction from the body only, as for the rest of
      // this send.
      const screenCheck = await checkSignUpScreen(c, tenantId, {
        customFields: custom_fields,
        name: displayName,
        interactionId: boundRuntimeInteractionId ?? null,
      });
      if (!screenCheck.ok) {
        suppressEmailCodeSend = true;
        log.info('Suppressing email-code send because the sign-up does not fit its Flow screen', {
          action: 'direct_email_code_send_suppressed',
          reason: 'signup_screen',
          refusal: screenCheck.reason,
        });
      } else {
        signUpScreenFields = screenCheck.screenFields;
      }
    }
    if (signsUp && !suppressEmailCodeSend) {
      const customFieldValidation = await validateRegistrationFieldSubmissionFromEnv(
        c.env,
        tenantId,
        {
          ...(custom_fields ?? {}),
          email: normalizedEmail,
          'field.canonical.email': normalizedEmail,
          ...(displayName ? { name: displayName, 'field.canonical.name': displayName } : {}),
        },
        signUpScreenFields
      );
      if (!customFieldValidation.ok) {
        suppressEmailCodeSend = true;
        log.info('Suppressing email-code send because signup field validation failed', {
          action: 'direct_email_code_send_suppressed',
          reason: 'signup_field_validation',
        });
      } else {
        customFieldValues = customFieldValidation.values;
      }
    }

    // A resumed send through every check: its record is used up now (once; a send that another used
    // meanwhile sends nothing, answered as usual).
    if (
      resumedSend &&
      !suppressEmailCodeSend &&
      !(await consumeDirectEmailSendResume(c.env, tenantId, resumeKey))
    ) {
      suppressEmailCodeSend = true;
      log.info('Suppressing email-code send because its resume was already used', {
        action: 'direct_email_code_send_suppressed',
        reason: 'resume_used',
      });
    }

    if (suppressEmailCodeSend) {
      return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
    }

    // An invitation is only for the account this sign-up creates. A new address reserves one use
    // now (held by the address, so a resent code keeps it) and binds it to the account once that
    // exists. An existing account takes the invitation only when it is that sign-up's own
    // account: an unexpired use bound to it, or, for the resumed send of a sign-up whose account
    // was still being provisioned, one not yet bound. Any other existing account signs in without
    // it. Neither case changes the answer, so the answer does not tell whether the address has an
    // account: a new address whose invitation has no use left gets the same answer, with no
    // account created and no code sent.
    let signupInvitation: SignupInvitationReservation | null = null;
    if (invite_token && invitedTokenId) {
      const holder = await invitationHolderForEmail(normalizedEmail);
      const held = user
        ? await findInvitationReservation(invitationDatabase(c, tenantId), {
            invitationId: invitedTokenId,
            tenantId,
            holder,
          })
        : null;
      const ownAccount =
        user &&
        held?.status === 'reserved' &&
        held.expires_at > Math.floor(Date.now() / 1000) &&
        (held.user_id === user.id || (held.user_id === null && resumedSend !== null));
      if (!user || ownAccount) {
        const started = await startSignupInvitation(c, {
          token: invite_token,
          tenantId,
          email: normalizedEmail,
          holder,
          methodVerifiesEmail: true,
        });
        if (started.ok) {
          signupInvitation = started.reservation;
        } else if (!user) {
          return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
        }
      }
    }

    if (!user) {
      // Only a new account takes the attributes this request sends (a resend reads none).
      const canonicalProfileFields = buildCanonicalProfileRuntimeUserFields({
        ...(custom_fields ?? {}),
        ...customFieldValues,
      });
      const userId = await generateUserIdFromSettings(c.env, tenantId, c.env);
      const preferredUsername = normalizedEmail.split('@')[0];
      const runtimeUser = {
        active: true as const,
        emailVerified: false,
        userType: 'end_user',
        displayName,
        sourceRef: 'auth:email_code',
        piiFields: {
          ...canonicalProfileFields.piiFields,
          email: true,
          ...(displayName ? { name: true } : {}),
        },
        sensitiveValues: {
          ...canonicalProfileFields.sensitiveValues,
          email: normalizedEmail,
          ...(displayName ? { name: displayName } : {}),
        },
        customAttributesJson: JSON.stringify({
          preferred_username: preferredUsername,
        }),
      };

      try {
        if (tenantD1) {
          const provisioned = await provisionTenantD1EmailAccount(c, {
            tenantId,
            candidateUserId: userId,
            flow: 'email_code',
            email: normalizedEmail,
            runtimeUser,
          });
          if (provisioned.status === 'pending') {
            await recordDirectEmailSendResume(c.env, tenantId, resumeKey, emailCodeUsage);
            return provisioned.response;
          }
          user = {
            id: provisioned.userId,
            email: normalizedEmail,
            name: displayName,
          };
        } else {
          await runtimeUsers!.syncUser({
            userId,
            email: normalizedEmail,
            name: displayName,
            active: true,
            emailVerified: false,
            userType: 'end_user',
            sourceRef: 'direct_auth_email',
            piiFields: canonicalProfileFields.piiFields,
            sensitiveValues: canonicalProfileFields.sensitiveValues,
            customAttributesJson: runtimeUser.customAttributesJson,
            registrationPending: await newAccountRegistrationPendingMark(
              c.env,
              tenantId,
              'email_code'
            ),
          });
        }
      } catch (error) {
        // No account, so the reserved use goes back (a retry reserves again).
        if (signupInvitation) {
          await releaseSignupInvitation(invitationDatabase(c, tenantId), log, {
            reservation: signupInvitation,
            tenantId,
          });
        }
        const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
        if (writeFenceResponse) return writeFenceResponse;
        // The address's previous account still being deleted, or made and deleted too often:
        // answered as a send, so the reply does not tell what became of an address.
        if (error instanceof Error && SUPPRESSED_PROVISIONING_REFUSALS.has(error.message)) {
          return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
        }
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }

      user ??= { id: userId, email: normalizedEmail, name: displayName };
    }
    // The reserved use now belongs to this account, and can only ever be applied to it.
    if (signupInvitation) {
      await bindSignupInvitation(c, log, {
        reservation: signupInvitation,
        tenantId,
        userId: user.id,
      });
    }
    // The sign-up that made this account (now, or in the send this one resumes, its attributes
    // checked again above), with those checked attributes, for its resend.
    if (emailCodeUsage === 'signup' && !signupResend && signupResendKey) {
      await recordDirectEmailSignupResend(c, tenantId, signupResendKey, {
        userId: user.id,
        customFields: customFieldValues,
        ...(emailCodeLifetime.notAfterMs !== undefined
          ? { notAfterMs: emailCodeLifetime.notAfterMs }
          : {}),
      });
    }

    const emailVerificationMetadata: Record<string, unknown> = {
      code_challenge,
      client_id,
      channel,
      scope,
      authorization_challenge_id,
      // Checked again when the code is verified.
      usage: emailCodeUsage,
      ...(reauthUserId ? { reauth_user_id: reauthUserId } : {}),
      ...(boundRuntimeInteractionId ? { runtime_interaction_id: boundRuntimeInteractionId } : {}),
      // The same interaction, once checked live in this tenant: its failure records, and the Flow
      // whose profiles the session follows. One named but not checked fails the send.
      ...(await signInAttemptInteractionMetadata(c, tenantId, boundRuntimeInteractionId, {
        strict: true,
      })),
      ...(signupInvitation ?? {}),
      ...(Object.keys(customFieldValues).length > 0 ? { custom_fields: customFieldValues } : {}),
    };

    const emailVerificationResponse = await tryEmailVerificationProtocol(c, {
      tenantId,
      challengeTenantId,
      userId: user.id,
      normalizedEmail,
      channel,
      presentationToken: email_verification_token,
      challengeId: email_verification_challenge_id,
      runtimeInteractionId: boundRuntimeInteractionId,
      completionMetadata: emailVerificationMetadata,
      assuranceSettings: presentationAssurance,
    });
    if (emailVerificationResponse) return emailVerificationResponse;

    // Generate attempt ID and code
    const attemptId = crypto.randomUUID();
    const code = generateEmailCode();
    const issuedAt = Date.now();
    let failureStage = 'prepare';
    type DirectEmailCodeChallengeStore = {
      storeChallengeRpc(input: {
        id: string;
        tenantId: string;
        type: string;
        userId: string;
        challenge: string;
        ttl: number;
        email: string;
        metadata: Record<string, unknown>;
      }): Promise<unknown>;
      deleteChallengeRpc(id: string): Promise<unknown>;
    };
    let challengeStore: DirectEmailCodeChallengeStore | undefined;
    try {
      const hmacSecret = c.env.OTP_HMAC_SECRET;
      if (!hmacSecret) {
        throw new Error('otp_hmac_secret_missing');
      }

      const [codeHash, emailHash, resolvedChallengeStore] = await Promise.all([
        hashEmailCode(code, normalizedEmail, attemptId, issuedAt, hmacSecret),
        hashEmail(normalizedEmail),
        getChallengeStoreByChallengeId(
          c.env,
          attemptId,
          getTenantIdFromContext(c)
        ) as Promise<DirectEmailCodeChallengeStore>,
      ]);
      challengeStore = resolvedChallengeStore;

      failureStage = 'challenge_store';
      // The store ends the code with the challenge it continues, however long storing takes.
      const storedAtMs = Date.now();
      const codeExpiresAtMs = Math.min(
        storedAtMs + emailCodeTtl * 1000,
        emailCodeLifetime.notAfterMs ?? Number.POSITIVE_INFINITY
      );
      await challengeStore.storeChallengeRpc({
        id: `direct_email_code:${attemptId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'direct_email_code',
        userId: user.id,
        challenge: codeHash,
        ttl: emailCodeTtl,
        ...(emailCodeLifetime.notAfterMs !== undefined
          ? { notAfterMs: emailCodeLifetime.notAfterMs }
          : {}),
        email: normalizedEmail,
        metadata: {
          ...emailVerificationMetadata,
          transaction_id: attemptId,
          email_hash: emailHash,
          issued_at: issuedAt,
        },
      });

      failureStage = 'delivery';
      const fromEmail = c.env.EMAIL_FROM || 'noreply@authrim.dev';
      const delivery = await produceNotificationDelivery(c.env, {
        owner: { owner: 'tenant', tenantId },
        intentId: `direct-email-code:${attemptId}`,
        outboxId: `notification:${attemptId}`,
        notificationKind: 'auth.direct-email-code',
        accountId: user.id,
        idempotencyKey: `direct-email-code:${attemptId}`,
        expiresAt: Math.floor(codeExpiresAtMs / 1000),
        payload: {
          channel: 'email',
          to: normalizedEmail,
          from: fromEmail,
          subject: 'Your verification code',
          body: getEmailCodeHtml({
            name: user.name || undefined,
            email: normalizedEmail,
            code,
            expiresInMinutes: Math.max(1, Math.ceil((codeExpiresAtMs - Date.now()) / 60_000)),
            appName: 'Authrim',
            logoUrl: undefined,
          }),
          metadata: {
            textBody: getEmailCodeText({
              name: user.name || undefined,
              email: normalizedEmail,
              code,
              expiresInMinutes: Math.max(1, Math.ceil((codeExpiresAtMs - Date.now()) / 60_000)),
              appName: 'Authrim',
            }),
          },
        },
      });
      if (delivery.delivery === 'permanent_failure') {
        throw new Error('notification_delivery_permanent_failure');
      }
    } catch (error) {
      // Login and signup must not reveal whether the submitted address belongs to an account.
      // Delivery failures remain available to operators through notification history and logs,
      // while the public response stays indistinguishable from a suppressed send.
      if (challengeStore) {
        await challengeStore.deleteChallengeRpc(`direct_email_code:${attemptId}`).catch(() => {});
      }
      log.error('Failed to send direct email code', {
        action: 'email_send',
        failureStage,
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return acceptedEmailCodeSendResponse(c, normalizedEmail, emailCodeTtl);
    }

    return c.json({
      attempt_id: attemptId,
      expires_in: emailCodeTtl,
      masked_email: maskEmail(normalizedEmail),
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct email code send error', {
      action: 'email_send',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Mask email for display (u***@example.com)
 */
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;

  const masked =
    local.length <= 2 ? local.charAt(0) + '***' : local.charAt(0) + '***' + local.slice(-1);

  return `${masked}@${domain}`;
}

/** Answers a send that sent nothing exactly as one that did, its lifetime included. */
/** Account provisioning's refusals that depend on what became of the address (see the send). */
const SUPPRESSED_PROVISIONING_REFUSALS = new Set([
  'account_creation_previous_account_deleting',
  'account_creation_generations_exhausted',
]);

function acceptedEmailCodeSendResponse(
  c: Context<{ Bindings: Env }>,
  normalizedEmail: string,
  emailCodeTtl: number
) {
  return c.json({
    attempt_id: crypto.randomUUID(),
    expires_in: emailCodeTtl,
    masked_email: maskEmail(normalizedEmail),
  });
}

/**
 * Email Code Verify
 * POST /api/v1/auth/direct/email-code/verify
 */
export async function directEmailCodeVerifyHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      attempt_id: string;
      code: string;
      code_verifier: string;
      channel: DirectAuthChannel;
    }>();

    const { attempt_id, code, code_verifier, channel } = body;

    if (!attempt_id || !code || !code_verifier || !channel) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'attempt_id, code, code_verifier, channel' },
      });
    }
    if (!isDirectAuthChannel(channel)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Validate code format
    if (!/^\d{6}$/.test(code)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Rate limit: Max 5 attempts per code. Assurance settings are read first, so settings that
    // cannot be read cost no attempt.
    const tenantId = getTenantIdFromContext(c);
    const assurance = await readDirectAuthAssurance(c, tenantId);
    if ('error' in assurance) return assurance.error;
    const verifyWindowSeconds = CREDENTIALS_SETTINGS_META['credentials.email_code_ttl'].max ?? 900;
    const verifyLimiterKey = buildDOKey('rate-limit', 'email-code-verify', tenantId);
    const verifyRateLimiter = c.env.AUTH_RUNTIME_PORTS?.rateLimit;
    const attemptResult = verifyRateLimiter
      ? await (async () => {
          const checked = await verifyRateLimiter.check({
            tenantId,
            key: `${verifyLimiterKey}:verify:${attempt_id}`,
            windowSeconds: verifyWindowSeconds,
            maxRequests: 5,
          });
          return {
            allowed: checked.allowed,
            retryAfter: Math.min(
              verifyWindowSeconds,
              Math.max(1, Math.ceil(checked.resetAt - Date.now() / 1000))
            ),
          };
        })()
      : await c.env.RATE_LIMITER.get(c.env.RATE_LIMITER.idFromName(verifyLimiterKey)).incrementRpc(
          `verify:${attempt_id}`,
          {
            // As long as any code can last, so a code's five attempts never reset while it is valid.
            windowSeconds: verifyWindowSeconds,
            maxRequests: 5, // Max 5 attempts per code
          }
        );

    if (!attemptResult.allowed) {
      // Invalidate the challenge when max attempts exceeded
      const challengeStore = await getChallengeStoreByChallengeId(c.env, attempt_id, tenantId);
      await challengeStore.deleteChallengeRpc(`direct_email_code:${attempt_id}`).catch(() => {});

      return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED, {
        variables: { retry_after: attemptResult.retryAfter },
      });
    }

    // Read first so an invalid code does not consume the attempt. The challenge is
    // atomically consumed below only after all submitted values have been verified.
    const challengeStore = await getChallengeStoreByChallengeId(c.env, attempt_id, tenantId);

    let challengeData: {
      challenge: string;
      userId: string;
      email?: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      metadata?: Record<string, any>;
    };

    try {
      challengeData = (await challengeStore.getChallengeRpc(
        `direct_email_code:${attempt_id}`
      )) as typeof challengeData;
      if (!challengeData) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
    }
    // From here on a failure is recorded with the challenge's Flow interaction, if it has one.
    const failed = signInAttemptFailureRecorder(
      c,
      tenantId,
      challengeData.metadata,
      'email_code',
      challengeData.userId ?? null
    );

    // Verify PKCE
    const isValidPKCE = await verifyPKCE(
      code_verifier,
      challengeData.metadata?.code_challenge || ''
    );
    if (!isValidPKCE) {
      return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE), 'challenge_mismatch');
    }
    if (challengeData.metadata?.channel !== channel) {
      return failed(createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE), 'challenge_mismatch');
    }

    // Verify code hash
    const hmacSecret = c.env.OTP_HMAC_SECRET;
    if (!hmacSecret) {
      log.error('OTP_HMAC_SECRET must be configured for direct email-code verification', {
        action: 'direct_email_code_verify',
      });
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET),
        'service_unavailable'
      );
    }
    const isValidCode = await verifyEmailCodeHash(
      code,
      challengeData.email?.toLowerCase() || '',
      attempt_id,
      challengeData.metadata?.issued_at || 0,
      challengeData.challenge,
      hmacSecret
    );

    if (!isValidCode) {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
        'invalid_code',
        challengeData.userId
      );
    }

    try {
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: `direct_email_code:${attempt_id}`,
        tenantId,
        type: 'direct_email_code',
      })) as typeof challengeData;
    } catch {
      return failed(
        createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE),
        'challenge_expired',
        challengeData.userId
      );
    }

    return completeDirectEmailVerification(c, {
      tenantId,
      userId: challengeData.userId,
      trustedEmail: challengeData.email ?? '',
      channel,
      transactionId: attempt_id,
      method: 'email_code',
      metadata: challengeData.metadata ?? {},
      assuranceSettings: assurance.settings,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct email code verify error', {
      action: 'email_verify',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// ===== Token Exchange Handler =====

/**
 * Managed Browser Session Finish
 * POST /api/v1/auth/direct/session
 *
 * Redeems a canonical Direct Auth artifact into an Authrim-managed
 * HttpOnly browser session. This is the built-in LoginUI/BFF-style path:
 * no OAuth/OIDC token material is returned to browser JavaScript.
 */
export function directSessionCreateHandler(c: Context<{ Bindings: Env }>) {
  return createDirectManagedSession(c);
}

/** Internal proof step: its session identifier never leaves the Flow authentication handler. */
export async function createDirectManagedSession(
  c: Context<{ Bindings: Env }>,
  /** Flow: its interaction, and the proof bound it admitted (absent when the artifact has none). */
  flowAuthentication?: { interactionId: string; proofBoundAtMs?: number }
) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      direct_auth_artifact: string;
      client_id: string;
      code_verifier: string;
      channel: DirectAuthChannel;
      provider_id?: string;
      authorization_challenge_id?: string;
      defer_authorization_continuation?: boolean;
    }>();

    const {
      direct_auth_artifact,
      client_id,
      code_verifier,
      channel,
      provider_id,
      authorization_challenge_id,
      defer_authorization_continuation,
    } = body;

    const missingFields = [
      !direct_auth_artifact ? 'direct_auth_artifact' : null,
      !client_id ? 'client_id' : null,
      !code_verifier ? 'code_verifier' : null,
      !channel ? 'channel' : null,
    ].filter((field): field is string => field !== null);

    if (missingFields.length > 0) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: `Missing required fields: ${missingFields.join(', ')}`,
          error_details: {
            code: 'DIRECT_SESSION_REQUIRED_FIELDS_MISSING',
            missing_fields: missingFields,
          },
        },
        400
      );
    }

    if (channel !== 'browser') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'managed browser session finish requires channel=browser',
          error_details: {
            code: 'DIRECT_SESSION_INVALID_CHANNEL',
            expected: 'browser',
          },
        },
        400
      );
    }

    const clientValidation = await validateDirectAuthClient(
      c,
      client_id,
      channel,
      c.req.raw.headers.get('Origin')
    );
    if (!clientValidation.valid) return clientValidation.errorResponse!;

    const challengeStore = await getChallengeStoreByChallengeId(
      c.env,
      direct_auth_artifact,
      getTenantIdFromContext(c)
    );
    let artifactData: {
      challenge: string;
      userId: string;
      metadata?: Record<string, unknown>;
      createdAt?: number;
    };

    try {
      artifactData = (await challengeStore.consumeChallengeRpc({
        id: `direct_auth:${direct_auth_artifact}`,
        tenantId: getTenantIdFromContext(c),
        type: 'direct_auth_code',
      })) as typeof artifactData;
    } catch (error) {
      log.warn('Direct Auth session artifact consume failed', {
        action: 'direct_auth_session_finish',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact is invalid or expired',
        },
        400
      );
    }

    const metadata = artifactData.metadata || {};
    const boundCode = metadata.code_data as StoreCodeRequest | undefined;
    if (!flowAuthentication && metadata.flow_final_artifact === true && boundCode?.dpopJkt) {
      const proof = c.req.header('DPoP');
      const validated = proof
        ? await validateDPoPProof(
            proof,
            c.req.method,
            c.req.url,
            undefined,
            c.env,
            client_id,
            getTenantIdFromContext(c)
          )
        : null;
      if (!validated?.valid || validated.jkt !== boundCode.dpopJkt)
        return c.json(
          {
            error: 'invalid_dpop_proof',
            error_description: 'The final credential requires its bound DPoP key.',
          },
          401
        );
    }

    if (metadata.client_id !== client_id) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact client binding mismatch',
        },
        400
      );
    }

    if (metadata.channel !== channel) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact channel binding mismatch',
        },
        400
      );
    }

    const allowedProviders = new Set<string>();
    for (const key of ['provider_id', 'provider_slug', 'provider']) {
      const value = metadata[key];
      if (typeof value === 'string' && value) {
        allowedProviders.add(value);
      }
    }
    if (allowedProviders.size > 0 && (!provider_id || !allowedProviders.has(provider_id))) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact provider binding mismatch',
        },
        400
      );
    }

    const pkceValid = await verifyPKCE(code_verifier, artifactData.challenge);
    if (!pkceValid) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact PKCE verification failed',
        },
        400
      );
    }

    // A passkey artifact's proof bound (§4.7): the session is derived from it in exact mode and
    // never raised. Without one (pre-A0, or a Tier-2 method) the session is made as before.
    const proofBound = artifactProofBound(metadata);
    if (
      proofBound === 'malformed' ||
      (flowAuthentication && flowAuthentication.proofBoundAtMs !== (proofBound ?? undefined))
    ) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact grant bound is invalid',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const accountScoped = usesRoutedAccountStorage(c);
    // OIDC-app Direct Auth cannot evade the service's assigned methods by omitting a Flow.
    let managedLoginUi = false;
    // SAML browser-session-only artifacts are governed by their SP's existing challenge gate.
    if (metadata.browser_session_only !== true) {
      try {
        const db = createAuthContextFromHono(c, tenantId).coreAdapter;
        managedLoginUi =
          !flowAuthentication && (await isManagedLoginUiClient(db, tenantId, client_id));
        if (!flowAuthentication && !managedLoginUi && metadata.flow_final_artifact !== true)
          return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
        const managedReauthentication =
          managedLoginUi &&
          (await isManagedLoginUiReauthentication(
            c,
            tenantId,
            client_id,
            typeof metadata.authorization_challenge_id === 'string'
              ? metadata.authorization_challenge_id
              : undefined
          ));
        if (
          !managedReauthentication &&
          !(await directAuthFlowAllowsMethod(c.env, db, tenantId, client_id, metadata, {
            managedSession: managedLoginUi,
            requireCompleted: !managedLoginUi && !flowAuthentication,
            ...(!managedLoginUi && !flowAuthentication
              ? {
                  completedSession: {
                    id:
                      typeof metadata.flow_session_id === 'string' ? metadata.flow_session_id : '',
                    userId: artifactData.userId,
                  },
                }
              : {}),
          }))
        )
          return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Authentication Flow settings are unavailable.',
          },
          503
        );
      }
    }
    if (accountScoped) {
      await resolveAccountDataContextFromHono(c, artifactData.userId);
    }
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });
    const runtimeUser = await runtimeUsers.findById(artifactData.userId);
    if (!runtimeUser) {
      return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
    }

    const accountAuth = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const guestDenial = await guestCredentialDenial(
      c,
      accountAuth.coreAdapter,
      tenantId,
      artifactData.userId
    );
    if (guestDenial) return guestDenial;

    // The Flow the sign-in ran (bound to the artifact on the server) takes this method, and its
    // session profile sets how long the session lasts and how it may be extended.
    // The interaction a start step checked, else the one the artifact was made in.
    const runtimeInteractionId =
      signInAttemptInteractionFromMetadata(metadata) ??
      (typeof metadata.runtime_interaction_id === 'string'
        ? metadata.runtime_interaction_id
        : null);
    // What the proof was for, as its challenge recorded it (not how new the account is).
    const signedUp = metadata.method === 'passkey_signup' || metadata.usage === 'signup';
    const signInMethod = directSessionMethodHandle(metadata);
    // The authorization request the session answers (the artifact's, or the one named here, as
    // continued below): the interaction must have been started for it, and with none the app's
    // own sign-in Flow holds (a sign-up's is its registration Flow).
    const artifactChallengeForFlow =
      typeof metadata.authorization_challenge_id === 'string'
        ? metadata.authorization_challenge_id
        : null;
    const flowSource = {
      allowCompleted: !flowAuthentication && !managedLoginUi,
      interactionId: runtimeInteractionId,
      challengeId:
        metadata.browser_session_only === true
          ? artifactChallengeForFlow
          : authorization_challenge_id || artifactChallengeForFlow,
      assignedFallback: !signedUp,
    };
    let profiled: Awaited<ReturnType<typeof sessionTtlForInteraction>>;
    try {
      if (
        !(await interactionAllowsSignInMethod(
          c,
          tenantId,
          flowSource,
          signInMethod,
          signedUp ? 'signup' : 'login'
        ))
      ) {
        return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
          extensions: {
            authentication_method: signInMethod ?? 'unknown',
            usage: signedUp ? 'signup' : 'login',
          },
        });
      }
      // A sign-up with no Flow interaction follows the tenant's registration Flow, as its
      // methods and policy did.
      profiled =
        signedUp && !runtimeInteractionId
          ? await sessionTtlForProfile(
              c,
              tenantId,
              'direct_auth',
              (await signUpPolicyFor(c, tenantId, null)).sessionProfileRef
            )
          : await sessionTtlForInteraction(c, tenantId, 'direct_auth', flowSource);
    } catch (error) {
      if (isInteractionChallengeMismatchError(error)) {
        return interactionChallengeMismatchResponse(c);
      }
      log.error('Direct Auth session profile unavailable', {
        action: 'direct_auth_session_profile',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Session settings are unavailable.',
        },
        503
      );
    }
    const sessionTtl = profiled.ttl;
    const now = Date.now();
    // The session was authenticated when its artifact's proof was verified, not when it is
    // redeemed; an artifact without one (an external IdP login) counts from now.
    // A passkey only just registered (passkey_signup) proves nothing yet.
    const reauthProof = reauthProofFromRecord(
      metadata,
      typeof metadata.method === 'string' ? [metadata.method] : []
    );
    const provenAtMs = directSessionProvenAt(metadata).proven_at;
    const authTime = Math.floor((provenAtMs ?? now) / 1000);
    const amr = [typeof metadata.method === 'string' ? metadata.method : 'direct_auth'];
    const acr = 'urn:mace:incommon:iap:bronze';

    const artifactAuthorizationChallengeId =
      typeof metadata.authorization_challenge_id === 'string'
        ? metadata.authorization_challenge_id
        : undefined;
    // An artifact made for the browser session alone (the challenge of a SAML request) continues
    // only at the challenge it was made for: another one named here (an OIDC login's, say) would
    // turn a re-authentication into an ordinary sign-in. Whether that challenge is still there
    // makes no difference to this; the session can still be made with the continuation deferred.
    const browserSessionOnly = metadata.browser_session_only === true;
    if (
      browserSessionOnly &&
      authorization_challenge_id &&
      authorization_challenge_id !== artifactAuthorizationChallengeId
    ) {
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Direct Auth artifact authorization challenge binding mismatch',
        },
        400
      );
    }
    const effectiveAuthorizationChallengeId =
      flowAuthentication || defer_authorization_continuation
        ? undefined
        : browserSessionOnly
          ? artifactAuthorizationChallengeId
          : authorization_challenge_id || artifactAuthorizationChallengeId;

    let authorizationContinuation: AuthorizationChallengeContinuation | undefined;
    if (effectiveAuthorizationChallengeId) {
      const continuation = await consumeAuthorizationChallengeContinuation(
        c,
        tenantId,
        effectiveAuthorizationChallengeId,
        artifactData.userId,
        authTime,
        new URL(c.req.url).origin,
        reauthProof.method,
        reauthProof.provenAtMs
      );
      if ('error' in continuation) {
        return continuation.error;
      }
      authorizationContinuation = continuation;
    }

    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(c.env, tenantId);

    const sessionData = {
      ...getSessionClientMetadata(c.req.raw),
      email: runtimeUser.email || null,
      name: runtimeUser.name,
      amr,
      acr,
      authTime,
      client_id,
      direct_auth_channel: channel,
      ...(flowAuthentication ? { flow_authentication: flowAuthentication.interactionId } : {}),
      // Non-secret correlation: a BFF can recover a lost exchange response only for the exact
      // verified attempt, never an earlier login cookie for the same person or Flow.
      ...(typeof metadata.transaction_id === 'string'
        ? { direct_auth_transaction_id: metadata.transaction_id }
        : {}),
      // The interaction the sign-in ran in (the one its start checked, else the artifact's).
      ...(runtimeInteractionId ? { runtime_interaction_id: runtimeInteractionId } : {}),
      // What the session keeps of its profile: extending it later follows the same rules.
      ...profiled.snapshot,
      // When the authentication was proven, not when it is stored or redeemed: an assurance
      // step-up counts only proof made after it began.
      ...directSessionProvenAt(metadata),
      // The method a re-authentication takes and when (a verified new upstream login).
      ...directSessionReauthProof(metadata),
      // An external IdP login's upstream acr (from its validated ID token), for assurance.
      ...(metadata.method === 'external_idp' &&
      typeof metadata.upstream_acr === 'string' &&
      metadata.upstream_acr.length > 0 &&
      metadata.upstream_acr.length <= 1024
        ? { upstream_acr: metadata.upstream_acr }
        : {}),
    };
    // The session's registered bound, for the Flow's final code.
    let sessionBoundAtMs: number | undefined;
    if (proofBound !== null) {
      const derived = await createDerivedSession(sessionStore, {
        sessionId,
        userId: artifactData.userId,
        ttlSeconds: sessionTtl.seconds,
        data: sessionData,
        tenantId,
        boundAtMs: proofBound,
        source: 'artifact',
      });
      if (derived.outcome === 'unavailable') {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The session store is being updated; try again.',
          },
          503,
          { 'Retry-After': '1' }
        );
      }
      if (derived.outcome === 'refused') {
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'The authentication is no longer valid; sign in again.',
            error_details: {
              code:
                derived.reason === 'grant_revoked'
                  ? 'DIRECT_SESSION_GRANT_REVOKED'
                  : 'DIRECT_SESSION_ACCOUNT_NOT_ACTIVE',
            },
          },
          400
        );
      }
      sessionBoundAtMs = derived.session.revocationBoundAtMs;
    } else {
      const created = (await sessionStore.createSessionRpc(
        sessionId,
        artifactData.userId,
        sessionTtl.seconds,
        sessionData,
        tenantId,
        { kind: 'unchanged', path: 'direct-auth:session' }
      )) as Partial<Session> | null;
      sessionBoundAtMs =
        typeof created?.revocationBoundAtMs === 'number' ? created.revocationBoundAtMs : undefined;
    }

    if (flowAuthentication) {
      c.header('Cache-Control', 'no-store');
      return c.json({
        session_id: sessionId,
        user_id: artifactData.userId,
        expires_in: sessionTtl.seconds,
        ...(sessionBoundAtMs !== undefined ? { revocation_bound_at_ms: sessionBoundAtMs } : {}),
      });
    }

    const isSecure = new URL(c.req.url).protocol === 'https:';
    setCookie(c, 'authrim_session', sessionId, {
      path: '/',
      httpOnly: true,
      secure: isSecure,
      sameSite: getSessionCookieSameSite(c.env),
      maxAge: sessionTtl.seconds,
    });

    const browserState = await generateBrowserState(sessionId);
    setCookie(c, BROWSER_STATE_COOKIE_NAME, browserState, {
      path: '/',
      secure: isSecure,
      sameSite: getBrowserStateCookieSameSite(c.env),
      maxAge: sessionTtl.seconds,
    });

    // An application's continuation first; else a registration Flow's own destination, for a
    // session made within it; else the tenant's.
    const postLoginRedirect = authorizationContinuation
      ? authorizationContinuation.redirectUrl
      : ((await flowCompletionRedirect(c, tenantId, runtimeInteractionId)) ??
        (await resolvePostLoginRedirectUrl(c.env, tenantId)).redirectUrl);

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      ok: true,
      expires_in: sessionTtl.seconds,
      session: {
        userId: artifactData.userId,
        createdAt: now,
        expiresAt: now + sessionTtl.milliseconds,
        authTime,
        acr,
        amr,
      },
      user: {
        id: artifactData.userId,
        email: runtimeUser.email,
        name: runtimeUser.name,
      },
      ...(authorizationContinuation
        ? {
            authorization: {
              challenge_id: effectiveAuthorizationChallengeId,
              type: authorizationContinuation.type,
            },
          }
        : {}),
      redirect_url: postLoginRedirect,
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct Auth session finish error', {
      action: 'direct_auth_session_finish',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Token Exchange
 * POST /api/v1/auth/direct/token
 *
 * Legacy Direct Auth token endpoint.
 *
 * Phase 1 uses the canonical OAuth token endpoint with the
 * direct-auth-finish grant. This legacy endpoint must not issue tokens.
 */
export async function directTokenHandler(c: Context<{ Bindings: Env }>) {
  return createCompatibilityErrorResponse('legacy_endpoint_not_supported', 400);
}

// ===== Passkey Register Handlers (Authenticated User) =====

/**
 * Passkey Register Start (for authenticated users)
 * POST /api/v1/auth/direct/passkey/register/start
 *
 * Allows authenticated users to add additional passkeys to their account.
 */
export async function directPasskeyRegisterStartHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    // Get session from cookie or Authorization header
    const sessionId = getSessionIdFromRequest(c);
    if (!sessionId) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_LOGIN_REQUIRED);
    }

    // Validate session
    const session = await validateSession(c, sessionId);
    if (!session) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    const body = await c.req.json<{
      client_id?: string;
      display_name?: string;
      authenticator_type?: 'platform' | 'cross-platform' | 'any';
      resident_key?: 'required' | 'preferred' | 'discouraged';
      /** Accepted for compatibility and ignored: user verification is always required. */
      user_verification?: 'required' | 'preferred' | 'discouraged';
    }>();

    if (
      body.client_id !== undefined &&
      (typeof body.client_id !== 'string' || !body.client_id.trim())
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'client_id' },
      });
    }

    const { display_name, authenticator_type = 'any', resident_key = 'required' } = body;

    // Validate Origin header
    const originHeader = c.req.header('origin');
    const webAuthnOrigin = getDirectAuthWebAuthnOrigin(c, originHeader);
    const allowedOrigins = await getAllowedOriginsFromKV(c.env, getTenantIdFromContext(c));

    if (
      !webAuthnOrigin ||
      !(await isAllowedPasskeyRequestOrigin(c, webAuthnOrigin, allowedOrigins, body.client_id))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
    }

    const registrationClient = body.client_id
      ? await getClient(
          c.env,
          getTenantIdFromContext(c),
          body.client_id,
          createAuthContextFromHono(c, getTenantIdFromContext(c)).coreAdapter
        )
      : undefined;
    const clientValidation =
      registrationClient?.webauthn_related_origins?.length && body.client_id
        ? await validateDirectAuthClient(c, body.client_id, 'browser', webAuthnOrigin)
        : { valid: true, client: registrationClient ?? undefined, errorResponse: undefined };
    if (!clientValidation.valid) return clientValidation.errorResponse!;
    const rpID = directPasskeyRpId(c, webAuthnOrigin, clientValidation.client);
    if (!rpID) return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);

    // Get user info: from the account's own databases where accounts are routed.
    const tenantId = getTenantIdFromContext(c);
    const accountScoped = usesRoutedAccountStorage(c);
    if (accountScoped) {
      await resolveAccountDataContextFromHono(c, session.userId);
    }
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });

    const runtimeUser = await runtimeUsers.findById(session.userId);
    if (!runtimeUser) {
      return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
    }

    // Get existing passkeys for exclusion
    const existingPasskeys = await authCtx.repositories.passkey.findByUserId(session.userId);

    const excludeCredentials: Array<{
      id: string;
      type: 'public-key';
      transports?: AuthenticatorTransport[];
    }> = existingPasskeys
      .map((pk) => {
        const normalizedId = normalizeStoredCredentialId(pk.credential_id);
        if (!normalizedId) return null;

        return {
          id: normalizedId,
          type: 'public-key' as const,
          transports: pk.transports.length > 0 ? pk.transports : undefined,
        };
      })
      .filter((cred): cred is NonNullable<typeof cred> => cred !== null);

    // Generate registration options
    const encoder = new TextEncoder();
    const authenticatorSelection: {
      authenticatorAttachment?: 'platform' | 'cross-platform';
      residentKey: 'required' | 'preferred' | 'discouraged';
      userVerification: 'required';
    } = {
      residentKey: resident_key,
      // Always required, whatever `user_verification` the request names (still accepted, ignored):
      // the finish step refuses a registration without the user-verified flag, so an option that
      // allowed one would start what it cannot complete.
      userVerification: 'required',
    };

    if (authenticator_type !== 'any') {
      authenticatorSelection.authenticatorAttachment = authenticator_type;
    }

    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      // @ts-ignore - TextEncoder.encode() returns compatible Uint8Array
      userID: encoder.encode(session.userId),
      userName: runtimeUser.email || session.userId,
      userDisplayName: display_name || runtimeUser.name || runtimeUser.email || session.userId,
      excludeCredentials,
      authenticatorSelection,
      attestationType: 'none',
    });

    // Store challenge
    const challengeId = crypto.randomUUID();
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      session.userId,
      getTenantIdFromContext(c)
    );

    await challengeStore.storeChallengeRpc({
      id: `direct_passkey_register:${session.userId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_passkey_register',
      userId: session.userId,
      challenge: options.challenge,
      ttl: CHALLENGE_TTL,
      metadata: {
        origin: webAuthnOrigin,
        rpID,
        client_id: body.client_id,
        related_origin: rpID !== new URL(webAuthnOrigin).hostname,
        challenge_id: challengeId,
        session_id: sessionId,
        display_name,
        authenticator_type,
      },
    });

    // Store challenge_id -> userId mapping
    const challengeMapStore = await getChallengeStoreByChallengeId(
      c.env,
      challengeId,
      getTenantIdFromContext(c)
    );
    await challengeMapStore.storeChallengeRpc({
      id: `direct_passkey_register_map:${challengeId}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_passkey_register_map',
      userId: session.userId,
      challenge: challengeId,
      ttl: CHALLENGE_TTL,
    });

    return c.json({
      challenge_id: challengeId,
      options: {
        rp: options.rp,
        user: options.user,
        challenge: options.challenge,
        pubKeyCredParams: options.pubKeyCredParams,
        timeout: options.timeout,
        excludeCredentials: options.excludeCredentials,
        authenticatorSelection: options.authenticatorSelection,
        attestation: options.attestation,
        extensions: options.extensions,
      },
    });
  } catch (error) {
    log.error('Direct passkey register start error', {
      action: 'register_start',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Passkey Register Finish (for authenticated users)
 * POST /api/v1/auth/direct/passkey/register/finish
 */
export async function directPasskeyRegisterFinishHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req.json<{
      challenge_id: string;
      credential: RegistrationResponseJSON;
      device_name?: string;
    }>();

    const { challenge_id, credential, device_name } = body;

    if (!challenge_id || !credential) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'challenge_id, credential' },
      });
    }

    // Look up userId from challenge_id mapping
    const challengeMapStore = await getChallengeStoreByChallengeId(
      c.env,
      challenge_id,
      getTenantIdFromContext(c)
    );
    let userId: string;

    try {
      const mappingData = (await challengeMapStore.getChallengeRpc(
        `direct_passkey_register_map:${challenge_id}`
      )) as { userId: string } | null;

      if (mappingData?.userId) {
        userId = mappingData.userId;
      } else {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
      }
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Consume the actual challenge
    const challengeStore = await getChallengeStoreByUserId(
      c.env,
      userId,
      getTenantIdFromContext(c)
    );

    let challengeData: {
      challenge: string;
      metadata?: {
        origin: string;
        rpID: string;
        related_origin?: boolean;
        client_id?: string;
        session_id: string;
        display_name?: string;
        authenticator_type?: 'platform' | 'cross-platform' | 'any';
      };
    };

    try {
      challengeData = (await challengeStore.consumeChallengeRpc({
        id: `direct_passkey_register:${userId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'direct_passkey_register',
      })) as typeof challengeData;
    } catch {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    // Verify session is still valid
    const sessionId = challengeData.metadata?.session_id;
    if (!sessionId) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    const session = await validateSession(c, sessionId);
    if (!session || session.userId !== userId) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
    }

    const origin = challengeData.metadata?.origin || '';
    const rpID = challengeData.metadata?.rpID || '';
    if (!(await relatedPasskeyChallengeAllowed(c, challengeData.metadata ?? {})))
      return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);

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
      log.error('Registration verification failed', {
        action: 'register_finish',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    const { verified, registrationInfo } = verification;

    if (!verified || !registrationInfo) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_PASSKEY_FAILED);
    }

    // Handle @simplewebauthn version compatibility
    const regInfo = registrationInfo as unknown as RegistrationInfoCompat;
    const credentialID = regInfo.credentialID || regInfo.credential?.id;
    const credentialPublicKey = regInfo.credentialPublicKey || regInfo.credential?.publicKey;
    const counter = regInfo.counter ?? regInfo.credential?.counter ?? 0;

    if (!credentialID || !credentialPublicKey) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    // Store passkey
    const tenantId = getTenantIdFromContext(c);
    if (usesRoutedAccountStorage(c)) {
      await resolveAccountDataContextFromHono(c, userId);
    }
    const accountScoped = usesRoutedAccountStorage(c);
    const authCtx = accountScoped
      ? createAccountAuthContextFromHono(c, tenantId)
      : createAuthContextFromHono(c, tenantId);
    const publicKeyBase64 = Buffer.from(credentialPublicKey).toString('base64');
    const credentialIDBase64URL = toBase64URLString(credentialID);
    const passkeyId = crypto.randomUUID();
    const transports = (credential.response.transports || []) as AuthenticatorTransport[];

    // Determine authenticator type from stored metadata or infer from transports
    let authenticatorType: 'platform' | 'cross-platform' = 'cross-platform';
    if (challengeData.metadata?.authenticator_type === 'platform') {
      authenticatorType = 'platform';
    } else if (transports.includes('internal' as AuthenticatorTransport)) {
      authenticatorType = 'platform';
    }

    await authCtx.repositories.passkey.create({
      id: passkeyId,
      user_id: userId,
      credential_id: credentialIDBase64URL,
      rp_id: rpID,
      public_key: publicKeyBase64,
      counter,
      transports,
      device_name: device_name || challengeData.metadata?.display_name || 'Additional Passkey',
      aaguid: regInfo.aaguid ?? null,
    });
    await publishTenantD1PasskeyRoute(c, {
      tenantId,
      userId,
      passkeyId,
      credentialId: credentialIDBase64URL,
      rpId: rpID,
    });

    // Clean up challenge mapping
    await challengeMapStore
      .deleteChallengeRpc(`direct_passkey_register_map:${challenge_id}`)
      .catch(() => {});

    // Return SDK-compatible response
    return c.json({
      credential_id: credentialIDBase64URL,
      public_key: publicKeyBase64,
      authenticator_type: authenticatorType,
      transports: transports.length > 0 ? transports : undefined,
      created_at: new Date().toISOString(),
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct passkey register finish error', {
      action: 'register_finish',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// ===== Session Handler =====

/**
 * Get Session Information
 * GET /api/v1/auth/direct/session
 *
 * Returns current session and user information.
 */
/**
 * The proof bound a Direct Auth artifact carries (`proof_bound_at_ms`): `null` when it has none,
 * `'malformed'` when it is not a positive safe integer or differs from its code's stored bound.
 */
function artifactProofBound(metadata: Record<string, unknown>): number | null | 'malformed' {
  if (!Object.prototype.hasOwnProperty.call(metadata, 'proof_bound_at_ms')) return null;
  const bound = metadata.proof_bound_at_ms;
  if (typeof bound !== 'number' || !Number.isSafeInteger(bound) || bound < 1) return 'malformed';
  const codeBound = (metadata.code_data as StoreCodeRequest | undefined)?.bound;
  if (codeBound?.kind === 'bound' && codeBound.ms !== bound) return 'malformed';
  return bound;
}

function directSessionProvenAt(metadata: Record<string, unknown>): { proven_at?: number } {
  // When its producer verified the authentication (proven_at). An external IdP login has none: the
  // IdP's time is in its own clock (see the bridge callback). Unknown: never combined.
  const proven = metadata.method === 'external_idp' ? undefined : metadata.proven_at;
  return typeof proven === 'number' && Number.isSafeInteger(proven) && proven > 0
    ? { proven_at: proven }
    : {};
}

function directSessionReauthProof(metadata: Record<string, unknown>): {
  reauth_proven_amr?: string[];
  reauth_proven_at?: number;
} {
  const provenAt = positiveSafeInteger(metadata.reauth_proven_at);
  const provenAmr = Array.isArray(metadata.reauth_proven_amr)
    ? metadata.reauth_proven_amr.filter((value): value is string => typeof value === 'string')
    : [];
  return provenAt !== undefined && provenAmr.length > 0
    ? { reauth_proven_amr: provenAmr, reauth_proven_at: provenAt }
    : {};
}

/** Session data only Authrim reads (assurance evidence): never returned to the client. */
const INTERNAL_SESSION_DATA_KEYS = [
  'unverified_amr',
  'upstream_acr',
  'proven_at',
  'reauth_proven_at',
  'reauth_proven_amr',
];

function publicSessionData(data: Session['data']): Session['data'] {
  if (!data) return data;
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => !INTERNAL_SESSION_DATA_KEYS.includes(key))
  );
}

export async function directSessionHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    // Get session from cookie or Authorization header
    const sessionId = getSessionIdFromRequest(c);

    if (!sessionId) {
      // Return 401 for SDK compatibility (SDK expects !response.ok for no session)
      return c.json({ error: 'no_session', error_description: 'No session found' }, 401);
    }

    // Validate session
    const session = await validateSession(c, sessionId);
    if (!session) {
      // Return 401 for SDK compatibility
      return c.json({ error: 'session_expired', error_description: 'Session has expired' }, 401);
    }

    // Get user info
    const tenantId = getTenantIdFromContext(c);
    const accountScoped = usesRoutedAccountStorage(c);
    if (accountScoped) {
      await resolveAccountDataContextFromHono(c, session.userId);
    }
    const runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId, { accountScoped });

    const runtimeUser = await runtimeUsers.findById(session.userId, { includeInactive: true });
    if (!runtimeUser || runtimeUser.active !== 1) {
      // Return 401 for SDK compatibility
      return c.json({ error: 'user_not_found', error_description: 'User not found' }, 401);
    }

    // Return SDK-compatible response: { session: Session, user: User }
    return c.json({
      session: {
        id: session.id,
        userId: session.userId,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        data: publicSessionData(session.data),
      },
      user: {
        id: runtimeUser.id,
        email: runtimeUser.email,
        name: runtimeUser.name,
        emailVerified: runtimeUser.email_verified === 1,
        createdAt: runtimeUser.created_at,
        updatedAt: runtimeUser.updated_at,
        lastLoginAt: runtimeUser.last_login_at,
      },
    });
  } catch (error) {
    log.error('Direct session error', {
      action: 'session',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// ===== Logout Handler =====

/**
 * Logout
 * POST /api/v1/auth/direct/logout
 *
 * Ends the current session and clears cookies.
 */
export async function directLogoutHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DIRECT-AUTH');

  try {
    const body = await c.req
      .json<{
        client_id?: string;
        revoke_tokens?: boolean;
        logout_scope?: string;
      }>()
      .catch(() => ({ client_id: undefined, revoke_tokens: false, logout_scope: undefined }));

    const { client_id, revoke_tokens } = body;
    const logoutScope = body.logout_scope
      ? normalizeDeviceSecretLogoutScope(body.logout_scope)
      : 'local';

    // A runtime that issues no refresh token has no refresh store to revoke them from. Refused
    // before anything changes (the session is kept), so a caller never takes the end of the
    // session for the revocation it asked for.
    if (revoke_tokens && !issuesRefreshTokens(c.env)) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'refresh_token_revocation_unavailable',
        },
        400,
        { 'Cache-Control': 'no-store' }
      );
    }

    // Get session from cookie or Authorization header
    const sessionId = getSessionIdFromRequest(c);
    let logoutSession: Session | null = null;

    if (sessionId) {
      let session: Session | null = null;

      // Invalidate session from SessionStore
      if (isShardedSessionId(sessionId)) {
        const { stub: sessionStore } = getSessionStoreBySessionId(
          c.env,
          sessionId,
          getTenantIdFromContext(c)
        );

        try {
          session = (await sessionStore.getSessionRpc(sessionId)) as Session | null;
          logoutSession = session;
          // Revoke the durable resume credential before losing the session that identifies it.
          await revokeGuestResumeForSession(c, session);
          // Likewise the session's Native SSO device secrets: the session names their user (and
          // so, where accounts are routed, their database), and a failure keeps the session for a
          // retry instead of answering a logout that left the secrets usable.
          // A runtime whose declared surface does not mount Native SSO never issued a device
          // secret: nothing to revoke, and its setting is not read.
          if (
            session &&
            surfaceRefusal(c.env, 'native_sso') === null &&
            (await isNativeSSOEnabled(c.env))
          ) {
            const result = await revokeSessionDeviceSecrets(c, {
              tenantId: getTenantIdFromContext(c),
              issuer: getRequestIssuer(c),
              sessionId,
              userId: session.userId,
              clientId: client_id,
              scope: logoutScope,
              reason: 'logout',
              callerAuthMode: 'access_token',
            });
            if (result.revokedDeviceSecrets > 0 || result.revokedInstallations > 0) {
              log.info('Revoked device secrets on Direct Auth logout', {
                action: 'direct_logout_device_secret_revoke',
                revokedCount: result.revokedDeviceSecrets,
                revokedInstallations: result.revokedInstallations,
                logoutScope: result.scope,
                trustGroupId: result.trustGroupId,
                targetClientId: result.clientId,
              });
            }
          }
          // With a refresh port the user's refresh families end before the session does: a
          // failure keeps the session (503) so the caller can retry the whole logout, instead of
          // ending the session and leaving the tokens it asked to revoke usable.
          const refreshFamilies = c.env.AUTH_RUNTIME_PORTS?.refreshTokens;
          if (revoke_tokens && refreshFamilies && session?.userId) {
            const { revoked } = await refreshFamilies.revokeUserFamilies({
              tenantId: getTenantIdFromContext(c),
              userId: session.userId,
              reason: 'direct_auth_revoke_tokens',
            });
            log.info('Revoked refresh tokens on logout', {
              action: 'revoke_refresh_tokens',
              userId: session.userId,
              familyCount: revoked,
            });
          }
          await sessionStore.invalidateSessionRpc(sessionId);
        } catch (error) {
          log.warn('Failed to revoke session during logout', {
            action: 'logout_session_revoke',
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
          return c.json({ error: 'logout_unavailable' }, 503);
        }
      }

      const tenantId = getTenantIdFromContext(c);

      // Revoke refresh tokens for this user if requested
      if (revoke_tokens && c.env.REFRESH_TOKEN_ROTATOR) {
        try {
          if (session?.userId) {
            // ar-token indexes the user's families in its account database, not tenant metadata.
            await resolveAccountDataContextFromHono(c, session.userId);
            const accountCore = createAccountAuthContextFromHono(c, tenantId).coreAdapter;
            // Find all active token families for this user
            const families = await listRefreshTokenFamiliesByUser(accountCore, {
              tenantId,
              userId: session.userId,
              activeOnly: true,
              nowMs: Date.now(),
            });

            // Revoke the user's family in each RefreshTokenRotator the index names. By user, not
            // by the indexed JWT ID: that is the family's first one, gone once it has rotated.
            const revokedInstances = new Set<string>();
            let revocationFailed = false;
            for (const family of families) {
              try {
                const { stub: rotator, resolution } = getRefreshTokenRotatorStubByJti(
                  c.env,
                  family.client_id,
                  family.jti,
                  getTenantIdFromContext(c)
                );
                if (revokedInstances.has(resolution.instanceName)) continue;
                await rotator.revokeFamilyRpc(session.userId, 'direct_auth_revoke_tokens');
                revokedInstances.add(resolution.instanceName);
              } catch (familyError) {
                // Log but continue with other families
                revocationFailed = true;
                log.warn('Failed to revoke token family', {
                  action: 'revoke_token_family',
                  jti: family.jti,
                  errorType: familyError instanceof Error ? familyError.name : 'Unknown',
                });
              }
            }

            // Mark families as revoked in D1, only when every rotator revoked: a family left
            // live must stay findable, so that revoking again (or an admin) can still reach it.
            if (revocationFailed) {
              log.warn('Refresh token families left in the index for a retry', {
                action: 'revoke_refresh_tokens_partial',
              });
            } else {
              await expireRefreshTokenFamiliesByUser(accountCore, {
                tenantId,
                userId: session.userId,
              });
            }

            log.info('Revoked refresh tokens on logout', {
              action: 'revoke_refresh_tokens',
              userId: session.userId,
              familyCount: families.length,
            });
          }
        } catch (revokeError) {
          // Log but don't fail logout
          log.warn('Failed to revoke refresh tokens', {
            action: 'revoke_tokens_error',
            errorType: revokeError instanceof Error ? revokeError.name : 'Unknown',
          });
        }
      }
    }

    if (sessionId && logoutSession?.userId) {
      const tenantId = getTenantIdFromContext(c);
      const auditPromise = createAuditLog(c.env, {
        tenantId,
        userId: logoutSession.userId,
        action: 'user.logout',
        resource: 'session',
        resourceId: logoutSession.id ?? sessionId,
        ipAddress:
          c.req.header('CF-Connecting-IP') ||
          c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
          c.req.header('X-Real-IP') ||
          'unknown',
        userAgent: c.req.header('User-Agent') || 'unknown',
        metadata: JSON.stringify({
          method: 'direct',
          client_id: client_id ?? null,
          logout_scope: logoutScope,
          is_guest_session:
            logoutSession.data?.is_guest_session === true ||
            logoutSession.data?.guest_resume_credential === true,
        }),
        severity: 'info',
      }).catch((error) => {
        log.error(
          'Failed to create Direct Auth logout audit',
          { action: 'audit_log' },
          error as Error
        );
      });
      try {
        c.executionCtx.waitUntil(auditPromise);
      } catch {
        await auditPromise;
      }
      log.info('Direct Auth logout completed', {
        action: 'logout',
        tenantId,
        userId: logoutSession.userId,
        sessionId,
      });
    }

    deleteCookie(c, GUEST_RESUME_COOKIE, {
      path: '/',
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
    });

    // Clear session cookie (SameSite must match when setting)
    deleteCookie(c, 'authrim_session', {
      path: '/',
      secure: true,
      sameSite: getSessionCookieSameSite(c.env),
    });

    return c.json({
      success: true,
      message: 'Logged out successfully',
    });
  } catch (error) {
    const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
    if (writeFenceResponse) return writeFenceResponse;
    log.error('Direct logout error', {
      action: 'logout',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
