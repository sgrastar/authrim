/**
 * Email Code (OTP) Authentication Handler
 * Passwordless authentication via email verification codes
 *
 * Security Features:
 * - 6-digit numeric OTP
 * - 5-minute TTL
 * - Single-use (consumed on verification)
 * - Session binding (otp_session_id cookie)
 * - HMAC hash storage (no plaintext)
 * - Rate limiting (3/15min per email)
 * - Safari autofill compatible
 * - Constant-time response (prevents user enumeration via timing)
 */

import {
  eligibilityRefusal,
  profileAllowsSignUp,
  signUpCodeTtlSeconds,
  signUpPolicyFor,
} from './registration-policy-gate';
import { Context } from 'hono';
import { setCookie, getCookie } from 'hono/cookie';
import type { Env } from '@authrim/ar-lib-core';
import { newAccountRegistrationPendingMark } from '@authrim/ar-lib-core';
import { settleRegistrationPending } from './registration-pending';
import {
  assertGuestCredentialAuthenticationAllowed,
  getSessionStoreForNewSession,
  getSessionClientMetadata,
  getChallengeStoreByChallengeId,
  getTenantIdFromContext,
  buildDOKey,
  generateId,
  generateUserIdFromSettings,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  createDataTemporarilyUnavailableResponse,
  AR_ERROR_CODES,
  produceNotificationDelivery,
  generateBrowserState,
  ensureAccountAuthenticationState,
  findCanonicalAccountAuthenticationState,
  BROWSER_STATE_COOKIE_NAME,
  // Event System
  publishEvent,
  AUTH_EVENTS,
  SESSION_EVENTS,
  type AuthEventData,
  type SessionEventData,
  // Logging
  getLogger,
  // Audit Log
  createAuditLog,
  // Cookie Configuration
  getSessionCookieSameSite,
  getBrowserStateCookieSameSite,
  CanonicalRuntimeUserStore,
  ensureDatabaseAdapter,
  markOtpLoginEmailVerified,
  withGroupInputWrite,
  resolveOtpAccountCoreDataContextByIdentifierFromHono,
  type CanonicalOtpLoginUser,
  type OtpAccountCoreDataContext,
  resolveEmailCodeTtlSeconds,
  resolveEmailSendLimit,
  checkEmailRegistration,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { getEmailCodeHtml, getEmailCodeText } from './utils/email/templates';
import {
  generateEmailCode,
  hashEmailCode,
  verifyEmailCodeHash,
  hashEmail,
} from './utils/email-code-utils';
import {
  buildCanonicalProfileRuntimeUserFields,
  persistRegistrationFieldValuesFromEnv,
  validateRegistrationFieldSubmissionFromEnv,
} from './registration-field-utils';
import { submittedSignUpName } from './signup-name';
import { checkSignUpScreen } from './signup-screen-check';
import { sessionTtlForProfile } from './flow-session-profile';
import { provisionTenantD1EmailAccount, usesRoutedAccountStorage } from './account-provisioning';
import { isAuthenticationMethodUsageEnabled } from './authentication-method-settings';
import { timeAuthRequestDiagnosticOperation } from './request-diagnostics';

const OTP_SESSION_COOKIE = 'authrim_otp_session';

/**
 * Minimum response time for email-code operations (milliseconds)
 *
 * Security: This prevents user enumeration via timing attacks.
 * The value is set higher than the maximum expected processing time
 * to ensure consistent response times regardless of code path.
 *
 * Typical timings:
 * - New user (no DB lookup): ~200ms
 * - Existing user (with DB lookup): ~350ms
 * - Minimum constant time: 500ms (with some jitter)
 */
const MIN_RESPONSE_TIME_MS = 500;
const JITTER_MS = 100; // Random jitter to prevent statistical analysis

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

/**
 * Ensure constant-time execution
 *
 * This function ensures that an async operation takes at least
 * MIN_RESPONSE_TIME_MS to complete, preventing timing attacks.
 *
 * @param operation - Async operation to wrap
 * @returns Result of the operation
 */
async function constantTimeWrapper<T>(operation: () => Promise<T>): Promise<T> {
  const startTime = Date.now();

  // Execute the operation
  const result = await operation();

  // Calculate remaining time to wait
  const elapsed = Date.now() - startTime;
  // Add random jitter to prevent statistical analysis
  const jitter = Math.random() * JITTER_MS;
  const targetTime = MIN_RESPONSE_TIME_MS + jitter;
  const remaining = targetTime - elapsed;

  // Wait if we finished too early
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }

  return result;
}

/**
 * The public reply to a send: the one a sent code gets, with an OTP cookie. It is also the reply
 * when nothing was sent (a method the tenant has switched off, an address that may not sign up, a
 * failure while sending), so what comes back never tells whether the address has an account.
 * Failures are for the logs, not for the caller.
 */
async function suppressedSendResponse(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  /** The lifetime a sent code would have had (a sign-up policy's, else the tenant's). */
  ttlSeconds?: number
) {
  const otpSessionId = crypto.randomUUID();
  setCookie(c, OTP_SESSION_COOKIE, otpSessionId, {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    maxAge: ttlSeconds ?? (await resolveEmailCodeTtlSeconds(c.env, tenantId)),
  });
  return c.json({
    success: true,
    message: 'Verification code sent to your email',
    messageId: `email-code:${otpSessionId}`,
  });
}

/**
 * Records, in the audit log, a failure the caller is not told about (see suppressedSendResponse).
 * Neither the address nor the code is written: the address only as its hash.
 */
async function auditHiddenSendFailure(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  failure: { reason: string; email: string; userId?: string }
): Promise<void> {
  let resourceId = 'unknown';
  try {
    resourceId = await hashEmail(failure.email.toLowerCase());
  } catch {
    // The entry is still worth writing without the address hash.
  }
  const audit = createAuditLog(c.env, {
    tenantId,
    userId: failure.userId ?? 'anonymous',
    action: 'auth.email_code.send_failed',
    resource: 'email_code',
    resourceId,
    ipAddress:
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0] ||
      'unknown',
    userAgent: c.req.header('User-Agent') || 'unknown',
    metadata: JSON.stringify({ method: 'email_code', reason: failure.reason }),
    severity: 'warning',
  }).catch((err) => {
    getLogger(c)
      .module('EMAIL-CODE')
      .error('Failed to create audit log for a hidden email code failure', {
        action: 'audit_log',
        errorType: err instanceof Error ? err.name : 'Unknown',
      });
  });
  try {
    c.executionCtx.waitUntil(audit);
  } catch {
    await audit;
  }
}

/**
 * Send Email Code (OTP)
 * POST /api/auth/email-code/send
 *
 * Security: Uses constant-time wrapper to prevent user enumeration via timing attacks.
 * All responses take at least MIN_RESPONSE_TIME_MS to complete.
 */
export async function emailCodeSendHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('EMAIL-CODE');
  return constantTimeWrapper(async () => {
    try {
      const body = await c.req.json<{
        email: string;
        name?: string;
        custom_fields?: Record<string, unknown>;
      }>();

      const { email, custom_fields } = body;
      const name = submittedSignUpName(body.name, custom_fields);

      if (!email) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'email' },
        });
      }

      // Email validation
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }

      const tenantId = getTenantIdFromContext(c);
      // The tenant's sign-up policy (its registration Flow's, registration-policy-gate.ts): who
      // may sign up, and one code lifetime for every send of it, an address with an account or
      // not (the reply's cookie states it).
      const signUpPolicy = await signUpPolicyFor(c, tenantId);
      // Whether this send signs a new address up (its session then follows the registration
      // Flow's session profile).
      let signedUpHere = false;
      const codeTtlSeconds = signUpCodeTtlSeconds(
        signUpPolicy.policy,
        await resolveEmailCodeTtlSeconds(c.env, tenantId)
      );

      // Rate limiting check per email via RPC: the tenant's email send limit
      // (rate_limit.email_max_requests per rate_limit.email_window; 3 per 15 minutes by default)
      const emailSendLimit = await resolveEmailSendLimit(c.env, tenantId);
      const emailLimiterKey = buildDOKey('rate-limit', 'email-code', tenantId);
      const emailRateLimiter = c.env.AUTH_RUNTIME_PORTS?.rateLimit;
      const rateLimitResult = emailRateLimiter
        ? await (async () => {
            const checked = await emailRateLimiter.check({
              tenantId,
              key: `${emailLimiterKey}:email_code:${email.toLowerCase()}`,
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
        : await c.env.RATE_LIMITER.get(c.env.RATE_LIMITER.idFromName(emailLimiterKey)).incrementRpc(
            `email_code:${email.toLowerCase()}`,
            {
              windowSeconds: emailSendLimit.windowSeconds,
              maxRequests: emailSendLimit.maxRequests,
            }
          );

      if (!rateLimitResult.allowed) {
        return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED, {
          variables: { retry_after: rateLimitResult.retryAfter },
        });
      }

      // This endpoint signs a person in with an email code, so it works only where the tenant
      // allows email code for login. Signing up with an email code is the Direct Auth API's job
      // (/api/v1/auth/direct/email-code/*, which the Login UI uses); a tenant that allows only
      // signup has nothing here. When it is off nothing happens (no account, no code, no mail).
      if (!(await isAuthenticationMethodUsageEnabled(c.env, tenantId, 'email_otp', 'login'))) {
        log.warn('Suppressing email-code send because email OTP login is disabled', {
          action: 'email_code_send_suppressed',
        });
        return suppressedSendResponse(c, tenantId, codeTtlSeconds);
      }

      const hmacSecret = c.env.OTP_HMAC_SECRET;
      if (!hmacSecret) {
        log.error('OTP_HMAC_SECRET must be configured for email-code auth', {
          action: 'email_code_send',
        });
        await auditHiddenSendFailure(c, tenantId, { reason: 'otp_secret_missing', email });
        return suppressedSendResponse(c, tenantId, codeTtlSeconds);
      }

      // From here on, what the caller sees must not depend on whether the address has an account:
      // whatever fails (finding the account, routing, reading it, hashing, saving the code,
      // creating an account, a write fence) is logged and audited and answered with the usual
      // reply. A failed lookup is never taken for "no such account": it ends the request here, so
      // nothing is created. (Known limit: the reply waits at least MIN_RESPONSE_TIME_MS plus
      // jitter, so a lookup, save or send that runs past that still shows in the timing.)
      try {
        // Check if user exists, if not create a new canonical runtime user.
        let user: { id: string; email: string; name: string | null } | null = null;
        const tenantD1 = usesRoutedAccountStorage(c);
        let runtimeUsers: CanonicalRuntimeUserStore | null = null;
        const normalizedEmail = email.toLowerCase();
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

        const existingUser = tenantD1
          ? routedUser
          : await runtimeUsers?.findByEmail(normalizedEmail);
        if (existingUser) {
          user = {
            id: existingUser.id,
            email: existingUser.email ?? normalizedEmail,
            name: existingUser.name || null,
          };
        }

        // An address with no account is signed up only where the tenant allows email code for
        // signup; otherwise nothing is created or sent, and the reply is the usual one.
        if (
          !user &&
          !(await isAuthenticationMethodUsageEnabled(c.env, tenantId, 'email_otp', 'signup'))
        ) {
          log.warn('Suppressing email-code send because email OTP signup is disabled', {
            action: 'email_code_send_suppressed',
          });
          return suppressedSendResponse(c, tenantId, codeTtlSeconds);
        }

        // The address of an account deleted within the retention period, where the tenant blocks
        // re-registration: nothing is created or sent, and the reply is the usual one. No audit
        // entry carries the address (not even its hash) to link it to the deleted account.
        if (
          !user &&
          (await checkEmailRegistration(c.env, { tenantId, email: normalizedEmail })) !== 'allowed'
        ) {
          log.warn('Suppressing email-code send because re-registration is not allowed', {
            action: 'email_code_send_suppressed',
          });
          return suppressedSendResponse(c, tenantId, codeTtlSeconds);
        }

        if (!user) {
          // The attributes against the screen of the Flow step they were entered on (see
          // signup-screen-check.ts). A refusal sends nothing and answers as usual, so it does not
          // tell that the address has no account.
          const screenCheck = await checkSignUpScreen(c, tenantId, {
            customFields: custom_fields,
            name,
          });
          if (!screenCheck.ok) {
            log.warn(
              'Suppressing email-code send because the sign-up does not fit its Flow screen',
              {
                action: 'email_code_send_suppressed',
                reason: 'signup_screen',
                refusal: screenCheck.reason,
              }
            );
            return suppressedSendResponse(c, tenantId, codeTtlSeconds);
          }
          // Who may sign up, by the registration Flow's policy (registration-policy-gate.ts): a
          // new address it does not take gets nothing, answered as usual. This route takes no
          // invitation.
          if (
            eligibilityRefusal(signUpPolicy.policy, {
              email: normalizedEmail,
              hasInvitation: false,
            }) ||
            !(await profileAllowsSignUp(c, tenantId, signUpPolicy, 'mail_otp'))
          ) {
            log.warn('Suppressing email-code send because the registration policy refuses it', {
              action: 'email_code_send_suppressed',
              reason: 'signup_policy',
            });
            return suppressedSendResponse(c, tenantId, codeTtlSeconds);
          }
          const customFieldValidation = await validateRegistrationFieldSubmissionFromEnv(
            c.env,
            tenantId,
            {
              ...(custom_fields ?? {}),
              email: normalizedEmail,
              'field.canonical.email': normalizedEmail,
              ...(name ? { name, 'field.canonical.name': name } : {}),
            },
            screenCheck.screenFields
          );
          if (!customFieldValidation.ok) {
            return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
              variables: { field: 'custom_fields', reason: customFieldValidation.error },
              extensions: customFieldValidation.missingRequiredFields
                ? {
                    missing_required_fields: customFieldValidation.missingRequiredFields.map(
                      (field) => ({
                        field_key: field.fieldKey,
                        label: field.label,
                        field_type: field.fieldType,
                      })
                    ),
                  }
                : undefined,
            });
          }
          customFieldValues = customFieldValidation.values;
          const canonicalProfileFields = buildCanonicalProfileRuntimeUserFields({
            ...(custom_fields ?? {}),
            ...customFieldValues,
          });

          const userId = await generateUserIdFromSettings(c.env, tenantId, c.env);
          const defaultName = name || null;
          const preferredUsername = normalizedEmail.split('@')[0];
          const runtimeUser = {
            active: true as const,
            emailVerified: false,
            userType: 'end_user',
            displayName: defaultName,
            sourceRef: 'auth:email_code',
            piiFields: {
              ...canonicalProfileFields.piiFields,
              email: true,
              ...(defaultName ? { name: true } : {}),
            },
            sensitiveValues: {
              ...canonicalProfileFields.sensitiveValues,
              email: normalizedEmail,
              ...(defaultName ? { name: defaultName } : {}),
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
              if (provisioned.status === 'pending') return provisioned.response;
              user = {
                id: provisioned.userId,
                email: normalizedEmail,
                name: defaultName,
              };
            } else {
              await runtimeUsers!.syncUser({
                userId,
                email: normalizedEmail,
                name: defaultName,
                active: true,
                emailVerified: false,
                userType: 'end_user',
                sourceRef: 'email_code',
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
          } catch (piiError: unknown) {
            // PII Protection: Don't log full error (may contain PII)
            log.error(
              'Failed to create canonical runtime user',
              { action: 'runtime_user_create' },
              piiError instanceof Error ? piiError : undefined
            );
            // The reply must not tell a new address from one that has an account.
            await auditHiddenSendFailure(c, tenantId, { reason: 'account_create_failed', email });
            return suppressedSendResponse(c, tenantId, codeTtlSeconds);
          }

          signedUpHere = true;
          user ??= {
            id: userId,
            email: normalizedEmail,
            name: defaultName || email.split('@')[0],
          };
        }

        // The account the code is for (found or just created); fixed here for the closures below.
        const account = user;

        // Generate OTP session ID for session binding
        const otpSessionId = crypto.randomUUID();
        const issuedAt = Date.now();

        // Generate 6-digit OTP code
        const code = generateEmailCode();

        // Hash the code and get ChallengeStore in parallel (independent operations), with the
        // tenant's email code lifetime (credentials.email_code_ttl).
        const [codeHash, emailHash, challengeStore, emailCodeTtl] = await Promise.all([
          hashEmailCode(code, email.toLowerCase(), otpSessionId, issuedAt, hmacSecret),
          hashEmail(email.toLowerCase()),
          getChallengeStoreByChallengeId(c.env, otpSessionId, getTenantIdFromContext(c)),
          Promise.resolve(codeTtlSeconds),
        ]);

        await challengeStore.storeChallengeRpc({
          id: `email_code:${otpSessionId}`,
          tenantId: getTenantIdFromContext(c),
          type: 'email_code',
          userId: account.id,
          challenge: codeHash, // Store hash, not plaintext
          ttl: emailCodeTtl,
          email: email.toLowerCase(),
          metadata: {
            email_hash: emailHash,
            otp_session_id: otpSessionId,
            issued_at: issuedAt,
            purpose: 'login',
            ...(signedUpHere && signUpPolicy.sessionProfileRef !== 'default'
              ? { session_profile_ref: signUpPolicy.sessionProfileRef }
              : {}),
            ...(Object.keys(customFieldValues).length > 0
              ? { custom_fields: customFieldValues }
              : {}),
          },
        });

        // Set OTP session cookie
        setCookie(c, OTP_SESSION_COOKIE, otpSessionId, {
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
          maxAge: emailCodeTtl,
        });

        const fromEmail = c.env.EMAIL_FROM || 'noreply@authrim.dev';

        // Authentication-Info header for OTP AutoFill (Safari/iOS)
        // This enables domain-bound code verification for phishing protection
        const authenticationInfoHeader = `<${getRequestIssuer(c)}>; otpauth=email`;

        const sendCode = async () => {
          const delivery = await produceNotificationDelivery(c.env, {
            owner: { owner: 'tenant', tenantId: getTenantIdFromContext(c) },
            intentId: `email-code:${otpSessionId}`,
            outboxId: `notification:${otpSessionId}`,
            notificationKind: 'auth.email-code',
            accountId: account.id,
            idempotencyKey: `email-code:${otpSessionId}`,
            expiresAt: Math.floor(issuedAt / 1000) + emailCodeTtl,
            payload: {
              channel: 'email',
              to: email,
              from: fromEmail,
              subject: 'Your Authrim verification code',
              body: getEmailCodeHtml({
                name: account.name || undefined,
                email,
                code,
                expiresInMinutes: Math.ceil(emailCodeTtl / 60),
                appName: 'Authrim',
                logoUrl: undefined,
              }),
              metadata: {
                // Plain text version for email clients that prefer it
                textBody: getEmailCodeText({
                  name: account.name || undefined,
                  email,
                  code,
                  expiresInMinutes: Math.ceil(emailCodeTtl / 60),
                  appName: 'Authrim',
                }),
                // OTP AutoFill header for Safari/iOS
                headers: {
                  'Authentication-Info': authenticationInfoHeader,
                },
              },
            },
          });
          if (delivery.delivery === 'permanent_failure') {
            throw new Error('notification_delivery_permanent_failure');
          }
        };

        // The mail goes out after the reply, so how long it takes does not show in the reply's
        // timing, and a failure cannot change what the caller is told (the code is taken back and
        // the failure is logged, as the Direct Auth API does).
        const deliver = sendCode().catch(async (error: unknown) => {
          log.error('Failed to send email code', {
            action: 'email_send',
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
          await auditHiddenSendFailure(c, tenantId, {
            reason: 'delivery_failed',
            email,
            userId: account.id,
          });
          try {
            await challengeStore.deleteChallengeRpc(`email_code:${otpSessionId}`);
          } catch {
            // The code expires on its own.
          }
        });
        try {
          c.executionCtx.waitUntil(deliver);
        } catch {
          await deliver;
        }

        return c.json({
          success: true,
          message: 'Verification code sent to your email',
          messageId: `email-code:${otpSessionId}`,
        });
      } catch (error) {
        log.error('Failed to send email code', {
          action: 'email_send',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        await auditHiddenSendFailure(c, tenantId, { reason: 'send_failed', email });
        return suppressedSendResponse(c, tenantId, codeTtlSeconds);
      }
    } catch (error) {
      const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
      if (writeFenceResponse) return writeFenceResponse;
      const unavailableResponse = createDataTemporarilyUnavailableResponse(c, error);
      if (unavailableResponse) return unavailableResponse;
      // PII Protection: Don't log full error (may contain email/user data)
      log.error('Email code send error', { action: 'send' }, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  });
}

/**
 * Verify Email Code (OTP)
 * POST /api/auth/email-code/verify
 *
 * Security: Uses constant-time wrapper to prevent timing-based user enumeration.
 */
export async function emailCodeVerifyHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('EMAIL-CODE');
  return constantTimeWrapper(async () => {
    try {
      const body = await c.req.json<{
        code: string;
        email: string;
      }>();

      const { code, email } = body;

      if (!code || !email) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'code and email' },
        });
      }

      // Validate code format (6 digits)
      if (!/^\d{6}$/.test(code)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }

      // Get OTP session ID from cookie
      const otpSessionId = getCookie(c, OTP_SESSION_COOKIE);

      if (!otpSessionId) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_SESSION_EXPIRED);
      }

      // Get challenge from ChallengeStore (RPC)
      // Use otpSessionId-based sharding - same UUID always routes to same shard
      const challengeStore = await timeAuthRequestDiagnosticOperation(
        c,
        'auth_otp_challenge_route',
        () => getChallengeStoreByChallengeId(c.env, otpSessionId, getTenantIdFromContext(c))
      );

      let challengeData: {
        challenge: string;
        userId: string;
        email?: string;
        metadata?: {
          email_hash: string;
          otp_session_id: string;
          issued_at: number;
          purpose: string;
          custom_fields?: Record<string, unknown>;
          session_profile_ref?: string;
        };
      };

      try {
        // Consume challenge atomically (includes existence, expiry, and consumed checks)
        // This replaces the previous getChallengeRpc + consumeChallengeRpc pattern
        challengeData = (await timeAuthRequestDiagnosticOperation(
          c,
          'auth_otp_challenge_consume',
          () =>
            challengeStore.consumeChallengeRpc({
              id: `email_code:${otpSessionId}`,
              tenantId: getTenantIdFromContext(c),
              type: 'email_code',
            })
        )) as typeof challengeData;
      } catch (error) {
        // Publish auth.email_code.failed event (non-blocking)
        const tenantIdForEvent = getTenantIdFromContext(c);
        publishEvent(c, {
          type: AUTH_EVENTS.EMAIL_CODE_FAILED,
          tenantId: tenantIdForEvent,
          data: {
            method: 'email_code',
            clientId: 'email-auth',
            errorCode: 'challenge_error',
          } satisfies AuthEventData,
        }).catch((err) => {
          log.error(
            'Failed to publish auth.email_code.failed event',
            { action: 'event_publish' },
            err as Error
          );
        });

        // Security: Return same generic error for all challenge-related failures
        // to prevent user enumeration via timing or error message differences.
        // Do NOT branch on error message content (e.g., 'not found', 'expired', 'already consumed')
        // as this can leak information about challenge state to attackers.
        // PII Protection: Don't log full error
        log.error('Challenge store error', { action: 'challenge_consume' }, error as Error);
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      // Verify session binding and email match
      if (challengeData.metadata?.otp_session_id !== otpSessionId) {
        return createErrorResponse(c, AR_ERROR_CODES.SESSION_INVALID_STATE);
      }
      if (challengeData.email?.toLowerCase() !== email.toLowerCase()) {
        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      // Parallel: verify the code hash and resolve the minimal OTP user projection.
      const tenantId = getTenantIdFromContext(c);
      // Like the send, this works only where the tenant allows email code for login.
      if (!(await isAuthenticationMethodUsageEnabled(c.env, tenantId, 'email_otp', 'login'))) {
        return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS, {
          extensions: { authentication_method: 'email_otp', usage: 'login' },
        });
      }
      const tenantD1 = usesRoutedAccountStorage(c);
      const hmacSecret = c.env.OTP_HMAC_SECRET;
      if (!hmacSecret) {
        log.error('OTP_HMAC_SECRET must be configured for email-code verification', {
          action: 'email_code_verify',
        });
        return createErrorResponse(c, AR_ERROR_CODES.CONFIG_MISSING_SECRET);
      }
      // A sign-up's session follows its registration Flow's session profile (kept with the code).
      const sessionTtlPromise = timeAuthRequestDiagnosticOperation(c, 'auth_otp_session_ttl', () =>
        sessionTtlForProfile(c, tenantId, 'email_code', challengeData.metadata?.session_profile_ref)
      );
      // Read once below; a failure is answered there, not left unhandled meanwhile.
      sessionTtlPromise.catch(() => undefined);
      let runtimeUsers: CanonicalRuntimeUserStore | null = null;
      let userLookupPromise: Promise<
        | { kind: 'tenant_d1'; context: OtpAccountCoreDataContext }
        | { kind: 'standard'; user: CanonicalOtpLoginUser | null }
      >;
      if (tenantD1) {
        userLookupPromise = timeAuthRequestDiagnosticOperation(
          c,
          'auth_otp_account_route_and_user',
          async () => ({
            kind: 'tenant_d1' as const,
            context: await resolveOtpAccountCoreDataContextByIdentifierFromHono(c, {
              indexKind: 'account_id',
              identifier: `account:${challengeData.userId}`,
              expectedAccountId: `account:${challengeData.userId}`,
              expectedLegacyUserId: challengeData.userId,
              trustedEmail: challengeData.email ?? email,
            }),
          })
        );
      } else {
        runtimeUsers = createCanonicalRuntimeUserStore(c, tenantId);
        userLookupPromise = runtimeUsers
          .findForOtpLogin(challengeData.userId, challengeData.email ?? email, {
            includeInactive: true,
          })
          .then((user) => ({ kind: 'standard' as const, user }));
      }

      const [codeVerification, userLookup] = await timeAuthRequestDiagnosticOperation(
        c,
        'auth_otp_hash_and_user',
        () =>
          Promise.all([
            verifyEmailCodeHash(
              code,
              email.toLowerCase(),
              otpSessionId,
              challengeData.metadata?.issued_at || 0,
              challengeData.challenge,
              hmacSecret
            ).then((valid) => ({ valid, verifiedAtMs: Date.now() })),
            userLookupPromise,
          ])
      );
      const runtimeUser =
        userLookup.kind === 'tenant_d1' ? userLookup.context.user : userLookup.user;

      if (!codeVerification.valid) {
        // Publish auth.email_code.failed event (non-blocking)
        publishEvent(c, {
          type: AUTH_EVENTS.EMAIL_CODE_FAILED,
          tenantId,
          data: {
            method: 'email_code',
            clientId: 'email-auth',
            errorCode: 'invalid_code',
          } satisfies AuthEventData,
        }).catch((err) => {
          log.error(
            'Failed to publish auth.email_code.failed event',
            { action: 'event_publish' },
            err as Error
          );
        });

        return createErrorResponse(c, AR_ERROR_CODES.AUTH_INVALID_CODE);
      }

      if (!runtimeUser || runtimeUser.active !== 1) {
        log.warn('Canonical runtime user unavailable after account route resolution', {
          action: 'email_code_verify_user_read',
          routeLegacyUserMatches:
            userLookup.kind === 'tenant_d1'
              ? userLookup.context.legacyUserId === challengeData.userId
              : undefined,
          runtimeUserState: runtimeUser ? 'inactive' : 'missing',
        });
        // Publish auth.email_code.failed event (non-blocking)
        publishEvent(c, {
          type: AUTH_EVENTS.EMAIL_CODE_FAILED,
          tenantId,
          data: {
            method: 'email_code',
            clientId: 'email-auth',
            errorCode: 'user_inactive',
          } satisfies AuthEventData,
        }).catch((err) => {
          log.error(
            'Failed to publish auth.email_code.failed event',
            { action: 'event_publish' },
            err as Error
          );
        });

        return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
      }

      // Merge Core and PII data
      const user = {
        id: runtimeUser.id,
        email: runtimeUser.email || email.toLowerCase(),
        name: runtimeUser.name || null,
      };

      const now = codeVerification.verifiedAtMs;
      const authTime = Math.floor(now / 1000);
      const accountCoreAdapter =
        userLookup.kind === 'tenant_d1'
          ? ensureDatabaseAdapter(userLookup.context.coreDb, 'otp-account-core')
          : createAccountAuthContextFromHono(c, tenantId).coreAdapter;
      try {
        await assertGuestCredentialAuthenticationAllowed(accountCoreAdapter, tenantId, user.id);
        await timeAuthRequestDiagnosticOperation(c, 'auth_account_state_read', () =>
          ensureAccountAuthenticationState(c.env, tenantId, user.id, () =>
            findCanonicalAccountAuthenticationState(accountCoreAdapter, tenantId, user.id)
          )
        );
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'account_authentication_not_allowed') {
          return c.json(
            {
              error: 'temporarily_unavailable',
              error_description: 'Authentication state unavailable.',
            },
            503,
            { 'Retry-After': '1' }
          );
        }
        return createErrorResponse(c, AR_ERROR_CODES.USER_INVALID_CREDENTIALS);
      }
      // The account is proven now: no longer an unfinished sign-up's.
      await settleRegistrationPending(accountCoreAdapter, tenantId, user.id);
      const customFields = challengeData.metadata?.custom_fields;
      const groupedRegistrationWrite = Boolean(customFields);
      if (customFields) {
        await withGroupInputWrite(
          accountCoreAdapter,
          tenantId,
          challengeData.userId,
          'registration:email-code',
          async () => {
            const fieldsWrite = persistRegistrationFieldValuesFromEnv(
              c.env,
              tenantId,
              challengeData.userId,
              customFields
            );
            const emailWrite = (async () => {
              if (!tenantD1 || runtimeUser.email_verified !== 1) {
                if (userLookup.kind === 'tenant_d1')
                  await markOtpLoginEmailVerified(
                    accountCoreAdapter,
                    tenantId,
                    challengeData.userId,
                    now
                  );
                else if (runtimeUsers)
                  await runtimeUsers.markEmailVerifiedAndTouchLastLogin(challengeData.userId, now);
                else throw new Error('otp_runtime_user_store_unavailable');
              }
            })();
            const results = await Promise.allSettled([fieldsWrite, emailWrite]);
            const failed = results.find((result) => result.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          }
        ).catch((error: unknown) => {
          log.warn(
            'Failed to settle registration attributes',
            { action: 'registration_fields_persist' },
            error as Error
          );
        });
      }

      let profiled: Awaited<typeof sessionTtlPromise>;
      try {
        profiled = await sessionTtlPromise;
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
      let sessionId: string;
      try {
        const { stub: sessionStore, sessionId: newSessionId } =
          await timeAuthRequestDiagnosticOperation(c, 'auth_otp_session_route', () =>
            getSessionStoreForNewSession(c.env, getTenantIdFromContext(c))
          );
        sessionId = newSessionId;

        await timeAuthRequestDiagnosticOperation(c, 'auth_otp_session_create', () =>
          sessionStore.createSessionRpc(
            newSessionId,
            user.id,
            sessionTtl.seconds,
            {
              ...getSessionClientMetadata(c.req.raw),
              email: user.email,
              name: user.name,
              amr: ['otp'],
              acr: 'urn:mace:incommon:iap:bronze',
              authTime,
              // When the code was verified (milliseconds), for assurance step-ups.
              proven_at: now,
              ...profiled.snapshot,
            },
            tenantId,
            { kind: 'unchanged', path: 'email-code:verify' }
          )
        );
      } catch (error) {
        // PII Protection: Don't log full error
        log.error('Failed to create session', { action: 'session_create' }, error as Error);
        return createErrorResponse(c, AR_ERROR_CODES.SESSION_STORE_ERROR);
      }

      // Tenant-D1 sessions record last-login state while registering with the user-scoped
      // revocation DO. Only an actually unverified email still needs a Core write, and that
      // write updates the contact point directly without re-reading or rewriting account metadata.
      // Standard storage keeps the legacy metadata update for compatibility.
      if (!groupedRegistrationWrite && (!tenantD1 || runtimeUser.email_verified !== 1)) {
        const userUpdate = (
          userLookup.kind === 'tenant_d1'
            ? markOtpLoginEmailVerified(
                ensureDatabaseAdapter(userLookup.context.coreDb, 'otp-account-core'),
                tenantId,
                challengeData.userId,
                now
              )
            : runtimeUsers
              ? runtimeUsers.markEmailVerifiedAndTouchLastLogin(challengeData.userId, now)
              : Promise.reject(new Error('otp_runtime_user_store_unavailable'))
        ).catch((error: unknown) => {
          // PII Protection: Don't log full error
          log.error(
            'Failed to update user after OTP login',
            { action: 'user_update' },
            error as Error
          );
        });
        c.executionCtx.waitUntil(userUpdate);
      }

      // Clear OTP session cookie
      setCookie(c, OTP_SESSION_COOKIE, '', {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        maxAge: 0,
      });

      setCookie(c, 'authrim_session', sessionId, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: getSessionCookieSameSite(c.env),
        maxAge: sessionTtl.seconds,
      });

      // Set browser state cookie for OIDC Session Management (NOT HttpOnly so JS can read it)
      const browserState = await generateBrowserState(sessionId);
      setCookie(c, BROWSER_STATE_COOKIE_NAME, browserState, {
        path: '/',
        secure: true,
        sameSite: getBrowserStateCookieSameSite(c.env),
        maxAge: sessionTtl.seconds,
      });

      // Publish auth.email_code.succeeded event (non-blocking)
      publishEvent(c, {
        type: AUTH_EVENTS.EMAIL_CODE_SUCCEEDED,
        tenantId,
        data: {
          userId: user.id,
          method: 'email_code',
          clientId: 'email-auth', // Direct email auth has no OAuth client
          sessionId,
        } satisfies AuthEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish auth.email_code.succeeded event',
          { action: 'event_publish' },
          err as Error
        );
      });

      // Publish session.user.created event (non-blocking)
      publishEvent(c, {
        type: SESSION_EVENTS.USER_CREATED,
        tenantId,
        data: {
          sessionId,
          userId: user.id,
          ttlSeconds: sessionTtl.seconds,
        } satisfies SessionEventData,
      }).catch((err) => {
        log.error(
          'Failed to publish session.user.created event',
          { action: 'event_publish' },
          err as Error
        );
      });

      // Write audit log for email code login (non-blocking)
      const ipAddress =
        c.req.header('CF-Connecting-IP') ||
        c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
        c.req.header('X-Real-IP') ||
        'unknown';
      const userAgent = c.req.header('User-Agent') || 'unknown';

      // Schedule audit log with waitUntil to ensure it completes after response
      const auditPromise = createAuditLog(c.env, {
        tenantId,
        userId: user.id,
        action: 'user.login',
        resource: 'session',
        resourceId: sessionId,
        ipAddress,
        userAgent,
        metadata: JSON.stringify({
          method: 'email_code',
        }),
        severity: 'info',
      }).catch((err) => {
        log.error(
          'Failed to create audit log for email code login',
          {
            action: 'audit_log',
          },
          err as Error
        );
      });
      c.executionCtx?.waitUntil(auditPromise);

      return c.json({
        success: true,
        sessionId,
        userId: user.id,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          email_verified: 1,
        },
      });
    } catch (error) {
      const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, error);
      if (writeFenceResponse) return writeFenceResponse;
      const unavailableResponse = createDataTemporarilyUnavailableResponse(c, error);
      if (unavailableResponse) return unavailableResponse;
      // PII Protection: Don't log full error (may contain email/code data)
      log.error('Email code verify error', { action: 'verify' }, error as Error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  });
}
