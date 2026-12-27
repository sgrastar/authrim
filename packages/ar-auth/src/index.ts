import {
  loginRuntimeEmailSendHandler,
  loginRuntimeEmailVerifyHandler,
} from './flow-email-verification';
import { adminWalletLoginApp } from './admin-wallet-login';
import { adminSignInMethodsApp } from './admin-sign-in-methods';
import { AUTH_CORS_ALLOW_HEADERS } from './cors-headers';
import {
  flowAuthenticationMiddleware,
  loginRuntimeAuthenticateHandler,
  FLOW_SESSION_CONTEXT,
} from './flow-authentication';
import { runSamlDrCoveredFetch } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Hono, type Context, type Next } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '@authrim/ar-lib-core';
import {
  rateLimitMiddleware,
  getRateLimitProfileAsync,
  isAllowedOrigin,
  parseAllowedOrigins,
  requestContextMiddleware,
  diagnosticLoggingMiddleware,
  createErrorResponse,
  createTenantPlacementWriteFenceResponse,
  AR_ERROR_CODES,
  // UI Configuration
  getUIConfig,
  buildUIUrl,
  createConfigurationError,
  // Plugin Context (Phase 9 - Plugin Architecture)
  // CSRF Protection
  csrfProtectionMiddleware,
  // Logger
  getLogger,
  // Tenant-aware utilities
  getTenantIdFromContext,
  getTenantSettingsDocument,
  adminAuthMiddleware,
  adminApiReadOnlyMiddleware,
  isRegisteredClientOrigin,
  isRpBrowserEndpoint,
  isWebOrigin,
  getTenantMetadataContextFromHono,
  resolveAuthCorePersistenceAdapterFromEnv,
  ensureDatabaseAdapter,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { browserCsrfProtection } from './browser-csrf';

// Import handlers
import { authorizeHandler } from './authorize';
import { parHandler } from './par';
import { adminAgentAuthorizeHandler, adminAgentParHandler } from './admin-agent-oauth';
import {
  adminAgentLoginHandoffConsumeHandler,
  createAdminAgentLoginHandoff,
} from './admin-agent-login-handoff';
import {
  passkeyRegisterOptionsHandler,
  passkeyRegisterVerifyHandler,
  passkeyLoginOptionsHandler,
  passkeyLoginVerifyHandler,
} from './passkey';
import { emailCodeSendHandler, emailCodeVerifyHandler } from './email-code';
import { accountProvisioningStatusHandler } from './account-provisioning';
import {
  totpLoginStartHandler,
  totpLoginVerifyHandler,
  totpSignupActivateHandler,
  totpSignupOptionsHandler,
} from './totp';
import {
  directoryPasswordLoginHandler,
  directoryMigrationEmailCodeSendHandler,
  directoryMigrationEmailCodeVerifyHandler,
  directoryMigrationPasskeyOptionsHandler,
  directoryMigrationPasskeyVerifyHandler,
} from './directory-password-login';
import { directoryConnectorHeartbeatHandler } from './directory-connector-heartbeat';
import { directoryRelayConnectHandler } from './directory-relay-route';
import { consentGetHandler, consentPostHandler } from './consent';
import { loginChallengeGetHandler } from './login-challenge';
import {
  issueSessionTokenHandler,
  verifySessionTokenHandler,
  sessionStatusHandler,
  refreshSessionHandler,
  checkSessionIframeHandler,
} from './session-management';
import { frontChannelLogoutHandler, backChannelLogoutHandler } from './logout';
import { didAuthChallengeHandler, didAuthVerifyHandler } from './did-auth';
import {
  didRegisterChallengeHandler,
  didRegisterVerifyHandler,
  didListHandler,
  didUnlinkHandler,
} from './did-link';
import { guestLoginHandler } from './guest-login';
import { litePowChallengeHandler, liteTenantBudget, refuseForLiteTenant } from './lite-mode';

/** The atomic budget of endpoints a lite tenant reaches before human verification. */
const LITE_LEGACY_BUDGET = { perIpPerMinute: 20, perTenantPerMinute: 2000 };
import { setupApp } from './setup';
import { adminSetupApiApp } from './admin-setup-api';
import { adminInvitationEnrollmentApp } from './admin-invitation-enrollment';
import { flowApi } from './flow-engine';
import {
  directPasskeyLoginStartHandler,
  directPasskeyLoginFinishHandler,
  directPasskeySignupStartHandler,
  directPasskeySignupFinishHandler,
  directPasskeyRegisterStartHandler,
  directPasskeyRegisterFinishHandler,
  directEmailCodeSendHandler,
  directEmailCodeVerifyHandler,
  directSessionCreateHandler,
  directTokenHandler,
  directSessionHandler,
  directLogoutHandler,
} from './direct-auth';
import {
  sendInvitationEmailCodeHandler,
  validateInvitationHandler,
  verifyInvitationEmailCodeHandler,
} from './invitation-handlers';
import { registrationFieldsHandler } from './registration-fields';
import { publicConsentStatementHandler } from './public-consent-statements';
import { mountPasskeyEnrolmentRoutes, PASSKEY_ENROLMENT_PATH } from './passkey-enrolment';
import {
  loginRuntimeEmailVerificationChallengeHandler,
  loginRuntimeInteractionStartHandler,
  loginRuntimeInteractionSubmitHandler,
  loginRuntimeInteractionBackHandler,
  loginRuntimeInteractionCancelHandler,
} from './login-runtime-flow';
import { AUTH_REQUEST_DIAGNOSTIC_CONTEXT_KEY } from './request-diagnostics';

// Create Hono app with Cloudflare Workers types
const app = new Hono<{ Bindings: Env }>();

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function requestUsesHttp(c: Context<{ Bindings: Env }>): boolean {
  const requestUrl = new URL(c.req.url);
  if (requestUrl.protocol === 'http:') {
    return true;
  }

  return (c.req.header('x-forwarded-proto') ?? '').toLowerCase() === 'http';
}

async function redirectExternalHttpToHttps(c: Context<{ Bindings: Env }>, next: Next) {
  const requestUrl = new URL(c.req.url);
  if (!requestUsesHttp(c) || isLoopbackHost(requestUrl.hostname)) {
    return next();
  }

  requestUrl.protocol = 'https:';
  return c.redirect(requestUrl.toString(), 308);
}

const DIAGNOSTIC_SESSION_ID_HEADER = 'X-Diagnostic-Session-Id';
const MAX_DIAGNOSTIC_SESSION_ID_LENGTH = 128;
const PHASE0C_DIAGNOSTIC_SESSION = /^phase0c-(?:mail|totp)-[0-9]{14}-[a-f0-9]{6}$/u;
const TEST_ENVIRONMENT_NAME = /^test(?:[-_][a-z0-9][a-z0-9_-]*)?$/u;
const AUTH_REQUEST_DIAGNOSTIC_PATHS = [
  '/authorize',
  '/api/auth/email-codes/verify',
  '/api/auth/totp/login/start',
  '/api/auth/totp/login/verify',
  '/api/v1/login/interactions/start',
] as const;

interface MiddlewareDiagnosticSpan {
  name: string;
  durationMs: number;
}

interface MiddlewareDiagnosticState {
  sessionId: string;
  startedAt: number;
  lastMarkAt: number;
  spans: MiddlewareDiagnosticSpan[];
}

function sanitizeDiagnosticSessionId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, MAX_DIAGNOSTIC_SESSION_ID_LENGTH);
}

function diagnosticFlagEnabled(env: Env): boolean {
  const value = env.AUTHRIM_DIAGNOSTIC_TIMING_ENABLED?.trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

export function isAuthRequestDiagnosticTimingEnabled(env: Env, sessionId: string | null): boolean {
  if (!sessionId) return false;
  return (
    diagnosticFlagEnabled(env) ||
    (TEST_ENVIRONMENT_NAME.test(env.AUTHRIM_ENVIRONMENT_NAME ?? '') &&
      PHASE0C_DIAGNOSTIC_SESSION.test(sessionId))
  );
}

function roundDiagnosticDurationMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function getMiddlewareDiagnosticState(
  c: Context<{ Bindings: Env }>
): MiddlewareDiagnosticState | null {
  return (
    ((c as unknown as { get(key: string): unknown }).get(AUTH_REQUEST_DIAGNOSTIC_CONTEXT_KEY) as
      | MiddlewareDiagnosticState
      | undefined) ?? null
  );
}

function setMiddlewareDiagnosticState(
  c: Context<{ Bindings: Env }>,
  state: MiddlewareDiagnosticState
): void {
  (c as unknown as { set(key: string, value: unknown): void }).set(
    AUTH_REQUEST_DIAGNOSTIC_CONTEXT_KEY,
    state
  );
}

function appendMiddlewareDiagnosticServerTiming(
  c: Context<{ Bindings: Env }>,
  spans: MiddlewareDiagnosticSpan[]
): void {
  if (spans.length === 0) return;
  const value = spans.map((span) => `${span.name};dur=${span.durationMs.toFixed(1)}`).join(', ');
  const existing = c.res.headers.get('Server-Timing');
  c.res.headers.set('Server-Timing', existing ? `${existing}, ${value}` : value);
}

function recordMiddlewareDiagnosticSpan(c: Context<{ Bindings: Env }>, name: string): void {
  const state = getMiddlewareDiagnosticState(c);
  if (!state) return;
  const now = performance.now();
  state.spans.push({
    name,
    durationMs: roundDiagnosticDurationMs(now - state.lastMarkAt),
  });
  state.lastMarkAt = now;
}

async function timeMiddlewareDiagnosticOperation<T>(
  c: Context<{ Bindings: Env }>,
  name: string,
  operation: () => Promise<T>
): Promise<T> {
  const state = getMiddlewareDiagnosticState(c);
  if (!state) {
    return operation();
  }
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    const now = performance.now();
    state.spans.push({
      name,
      durationMs: roundDiagnosticDurationMs(now - startedAt),
    });
    state.lastMarkAt = now;
  }
}

function authRequestDiagnosticStartMiddleware() {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const sessionId = sanitizeDiagnosticSessionId(c.req.header(DIAGNOSTIC_SESSION_ID_HEADER));
    if (!sessionId || !isAuthRequestDiagnosticTimingEnabled(c.env, sessionId)) {
      return next();
    }

    const startedAt = performance.now();
    setMiddlewareDiagnosticState(c, {
      sessionId,
      startedAt,
      lastMarkAt: startedAt,
      spans: [],
    });

    try {
      await next();
    } finally {
      const state = getMiddlewareDiagnosticState(c);
      if (state) {
        recordMiddlewareDiagnosticSpan(c, 'auth_handler_downstream');
        state.spans.push({
          name: 'auth_total',
          durationMs: roundDiagnosticDurationMs(performance.now() - state.startedAt),
        });
        appendMiddlewareDiagnosticServerTiming(c, state.spans);
        c.res.headers.set('X-Authrim-Diagnostic-Session-Id', state.sessionId);
        getLogger(c)
          .module('AUTH-REQUEST-TIMING')
          .info('Auth request middleware diagnostics', {
            diagnosticSessionId: state.sessionId,
            method: c.req.method,
            path: c.req.path,
            status: c.res.status,
            timingMs: Object.fromEntries(state.spans.map((span) => [span.name, span.durationMs])),
          });
      }
    }
  };
}

function authRequestDiagnosticCheckpoint(name: string) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    recordMiddlewareDiagnosticSpan(c, name);
    await next();
  };
}

const AUTH_REQUEST_BODY_MAX_BYTES = 100 * 1024;

// Middleware
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticStartMiddleware());
}
app.use('*', redirectExternalHttpToHttps);
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_redirect_https'));
}
app.use('*', requestContextMiddleware());
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_request_context'));
}
app.use('*', (c, next) =>
  bodyLimit({
    maxSize: AUTH_REQUEST_BODY_MAX_BYTES,
    onError: (ctx) =>
      ctx.json(
        {
          error: 'payload_too_large',
          error_description: 'Request body exceeds maximum allowed size',
        },
        413
      ),
  })(c, next)
);
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_body_limit'));
}
app.use(
  '*',
  diagnosticLoggingMiddleware({
    excludePatterns: [/^\/api\/health/, /^\/health\//, /^\/admin-init-setup/],
  })
);
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_diagnostic_logging'));
}

// Enhanced security headers
// Skip for /session/check endpoint (OIDC Session Management iframe needs custom headers)
// Skip for /logout endpoint (OIDC Front-Channel Logout needs to embed iframes to call RPs)
// Skip for /setup endpoint (Initial admin setup needs external CDN for WebAuthn library)
app.use('*', async (c, next) => {
  // Skip secure headers for /session/check - it returns custom headers for iframe embedding
  // Skip secure headers for /logout - frontchannel logout embeds iframes to notify RPs
  // Skip secure headers for /admin-init-setup - needs unpkg.com CDN for WebAuthn library
  if (
    c.req.path === '/session/check' ||
    c.req.path === '/logout' ||
    c.req.path.startsWith('/admin-init-setup')
  ) {
    return next();
  }

  return secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
    strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    // An enrolment link's page must not pass its URL (which carries the token) on.
    referrerPolicy: c.req.path.startsWith(`${PASSKEY_ENROLMENT_PATH}/`)
      ? 'no-referrer'
      : 'strict-origin-when-cross-origin',
    permissionsPolicy: {
      camera: [],
      microphone: [],
      geolocation: [],
      payment: [],
    },
  })(c, next);
});
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_secure_headers'));
}

const rpOriginChecks = new WeakMap<Request, Map<string, Promise<boolean>>>();
async function registeredRpOrigin(c: Context<{ Bindings: Env }>, origin: string): Promise<boolean> {
  if (!isRpBrowserEndpoint(c.req.path) || !isWebOrigin(origin)) return false;
  let checks = rpOriginChecks.get(c.req.raw);
  if (!checks) {
    checks = new Map();
    rpOriginChecks.set(c.req.raw, checks);
  }
  let answer = checks.get(origin);
  if (!answer) {
    answer = (async () => {
      const tenantId = getTenantIdFromContext(c);
      const existing = getTenantMetadataContextFromHono(c);
      const adapter =
        existing?.tenantId === tenantId
          ? ensureDatabaseAdapter(existing.coreDb, 'client-origin')
          : await resolveAuthCorePersistenceAdapterFromEnv(c.env, 'client-origin', {
              tenantId,
              sideEffects: 'none',
            });
      return isRegisteredClientOrigin(adapter, tenantId, origin);
    })().catch(() => false);
    checks.set(origin, answer);
  }
  return answer;
}

// CORS configuration with origin validation
// Priority: env (ALLOWED_ORIGINS) > KV (tenant.allowed_origins) > ISSUER_URL
app.use('*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  // Try to get allowed origins from KV (Settings Manager format)
  let allowedOriginsValue: string | undefined;

  const tenantSettings = await getTenantSettingsDocument(
    c.env,
    getTenantIdFromContext(c),
    'tenant',
    {
      // Without the tenant's settings the fallback is at least as strict.
      onUnreadable: 'empty',
    }
  );
  if (tenantSettings && typeof tenantSettings['tenant.allowed_origins'] === 'string') {
    allowedOriginsValue = tenantSettings['tenant.allowed_origins'];
  }

  // Explicit origins remain available alongside live registered RP callback origins.
  const allowedOriginsEnv = c.env.ALLOWED_ORIGINS || allowedOriginsValue || c.env.ISSUER_URL;
  const allowedOrigins = parseAllowedOrigins(allowedOriginsEnv);
  const origin = c.req.header('Origin') ?? '';
  const registered =
    !isAllowedOrigin(origin, allowedOrigins) && (await registeredRpOrigin(c, origin));

  const corsMiddleware = cors({
    origin: (origin) => {
      // Allow requests without Origin header (same-origin or non-browser)
      if (!origin) {
        return getRequestIssuer(c);
      }

      // Validate against allowlist
      if (registered || isAllowedOrigin(origin, allowedOrigins)) {
        return origin;
      }

      // Reject unauthorized origins
      return '';
    },
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: [...AUTH_CORS_ALLOW_HEADERS],
    exposeHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
    maxAge: 86400,
    credentials: true,
  });

  return corsMiddleware(c, next);
});
for (const path of AUTH_REQUEST_DIAGNOSTIC_PATHS) {
  app.use(path, authRequestDiagnosticCheckpoint('auth_cors'));
}

// Each protocol stage has its own fixed tenant/IP bucket. Sharing the unclassified bucket
// lets authorization and native-auth traffic exhaust the stricter token/email budget.
// Rate limiting for sensitive endpoints
// Configurable via KV (rate_limit_{profile}_max_requests, rate_limit_{profile}_window_seconds)
// or RATE_LIMIT_PROFILE env var for profile selection
app.use('/authorize', async (c, next) => {
  const profile = await timeMiddlewareDiagnosticOperation(c, 'auth_rate_limit_profile', () =>
    getRateLimitProfileAsync(c.env, 'moderate')
  );
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/authorize'],
    endpointClass: 'oauth_authorize',
    // Fail closed rather than count in eventually consistent KV.
    requireAtomic: true,
  })(c, next);
});
app.use('/authorize', authRequestDiagnosticCheckpoint('auth_rate_limit'));

app.use('/par', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/par'],
    endpointClass: 'oauth_par',
    // Fail closed rather than count in eventually consistent KV.
    requireAtomic: true,
  })(c, next);
});

app.use('/oauth/admin-agent/par', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/oauth/admin-agent/par'],
    // Fail closed rather than count in eventually consistent KV.
    requireAtomic: true,
  })(c, next);
});

app.use('/oauth/admin-agent/authorize', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/oauth/admin-agent/authorize'],
    // Fail closed rather than count in eventually consistent KV.
    requireAtomic: true,
  })(c, next);
});

app.use('/oauth/admin-agent/login-handoff/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/oauth/admin-agent/login-handoff/consume'],
    // Fail closed rather than count in eventually consistent KV.
    requireAtomic: true,
  })(c, next);
});

app.use(
  '/oauth/admin-agent/authorize',
  adminAuthMiddleware({
    plane: 'tenant',
    sessionOnly: true,
    unauthenticatedRedirect: async (c) => {
      if (c.req.method !== 'GET') return undefined;
      return createAdminAgentLoginHandoff(c);
    },
  })
);
app.use('/oauth/admin-agent/authorize', csrfProtectionMiddleware());

// The public statement page reads one statement's text: a cheap read, counted on its own.
app.use('/api/v1/consent-statements/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/consent-statements/*'],
    endpointClass: 'public_consent_statement',
    nonBlockingRead: true,
  })(c, next);
});

// Rate limiting for browser guest login.
app.use('/api/auth/guest/login', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({ ...profile, endpoints: ['/api/auth/guest/login'] })(c, next);
});

// Rate limiting for the older anonymous entry points that create state before any proof, matching
// the Direct Auth routes that do the same (/api/v1/auth/direct/*). Each has its own counter
// (endpointClass), so none spends the budget of another route or of the class-less limiters.
// The older passkey registration creates an unproven account; Direct Auth's passkey sign-up start
// is moderate, and that counter is shared with all other Direct Auth traffic, so a dedicated
// moderate counter here is no looser than what a sign-up through Direct Auth already gets.
app.use(
  '/api/auth/passkeys/register/options',
  async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({
      ...profile,
      endpoints: ['/api/auth/passkeys/register/options'],
      endpointClass: 'legacy_passkey_register_options',
    })(c, next);
  }
);
// Sends an email and may create an unproven account: strict, like Direct Auth's email-code send.
// The per-address budget in the handler stays as it is.
app.use('/api/auth/email-codes/send', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/email-codes/send'],
    endpointClass: 'legacy_email_code_send',
  })(c, next);
});
// Anonymous: resolves the DID (an outbound request for some methods) and stores a challenge.
app.use('/api/auth/dids/challenge', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/dids/challenge'],
    endpointClass: 'did_auth_challenge',
  })(c, next);
});
app.use('/api/auth/totp/signup/options', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/totp/signup/options'],
    endpointClass: 'totp_signup_options',
  })(c, next);
});
// Writes Durable Object state for every call.
app.use('/api/flow/init', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/flow/init'],
    endpointClass: 'flow_init',
  })(c, next);
});

// Rate limiting for directory password login. This endpoint reaches an external connector
// and verifies reusable credentials, so keep it stricter than ordinary session reads.
app.use('/api/auth/directory-password/login', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/directory-password/login'],
  })(c, next);
});
app.use('/api/auth/directory-password/migration/passkey/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/directory-password/migration/passkey'],
  })(c, next);
});
app.use('/api/auth/directory-relay/connect/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/directory-relay/connect'],
  })(c, next);
});
// A read-only deployment (ADMIN_API_MODE=read_only) refuses every change before any credential is
// read: the first-administrator setup, setup tokens and invitations. Signing in stays open.
app.use('/api/admin/*', adminApiReadOnlyMiddleware());
app.use('/api/admin-init-setup/*', adminApiReadOnlyMiddleware());
app.use('/api/admin/invitations/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/admin/invitations'],
    keyScope: 'global',
    requireAtomic: true,
  })(c, next);
});
function globalStrictAtomicRateLimit(endpoint: string, endpointClass: string) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'strict');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [endpoint],
      endpointClass,
      keyScope: 'global',
      requireAtomic: true,
    })(c, next);
  };
}

app.use(
  '/api/admin/auth/passkey/*',
  globalStrictAtomicRateLimit('/api/admin/auth/passkey', 'admin_passkey_auth')
);
app.use(
  '/api/admin/setup-token/*',
  globalStrictAtomicRateLimit('/api/admin/setup-token', 'admin_setup_token')
);
app.use(
  '/api/admin-init-setup/*',
  globalStrictAtomicRateLimit('/api/admin-init-setup', 'admin_init_setup')
);
// Sends codes (to the invited email only); also limited per invitation by the handler.
app.use('/api/v1/invitations/email-verification/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/invitations/email-verification'],
  })(c, next);
});
app.use('/api/auth/directory-connectors/heartbeat/*', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/auth/directory-connectors/heartbeat'],
  })(c, next);
});

// CSRF protection for browser-facing API endpoints
// Validates Origin/Referer on state-changing requests (POST/PUT/PATCH/DELETE)
// Skips Bearer token requests (server-to-server calls are not vulnerable to CSRF)
//
// Note: /authorize is NOT CSRF-protected here because:
// - /authorize POST can receive form_post responses from RPs (cross-origin HTML form auto-submit)
// - /authorize has its own CSRF protection via the state parameter (RFC 6749 §10.12)
//
// Note: /par, /logout/backchannel are server-to-server endpoints (use client auth, not cookies)
app.use(
  '/api/auth/*',
  csrfProtectionMiddleware({
    isAdditionalAllowedOrigin: registeredRpOrigin,
    excludePaths: ['/api/auth/directory-connectors/heartbeat'],
  })
);
app.use('/api/auth/email-codes/verify', authRequestDiagnosticCheckpoint('auth_csrf'));
// `issuerOrigin`: the issuer host serves the login UI too, also when sign-in runs on another host.
app.use(
  '/api/sessions/*',
  browserCsrfProtection({ additionalOrigin: registeredRpOrigin, issuerOrigin: true })
);
app.use(
  '/api/v1/auth/direct/*',
  browserCsrfProtection({ additionalOrigin: registeredRpOrigin, issuerOrigin: true })
);
app.use('/api/v1/login/interactions/*', flowAuthenticationMiddleware);
const interactionCsrf = browserCsrfProtection({
  additionalOrigin: registeredRpOrigin,
  issuerOrigin: true,
});
app.use('/api/v1/login/interactions/*', async (c, next) =>
  c.get(FLOW_SESSION_CONTEXT) ? next() : interactionCsrf(c, next)
);
app.use('/api/v1/login/interactions/start', authRequestDiagnosticCheckpoint('auth_csrf'));
// A lite tenant's Flow interactions and their email verification challenges are written before
// any human verification: counted atomically.
app.use(
  '/api/v1/login/interactions/start',
  liteTenantBudget('liteFlowStart', { perIpPerMinute: 30, perTenantPerMinute: 3000 })
);
app.use(
  '/api/v1/login/interactions/:interaction_id/email-verification/challenge',
  liteTenantBudget('liteFlowEmailChallenge', { perIpPerMinute: 30, perTenantPerMinute: 3000 })
);
app.use('/auth/consent', browserCsrfProtection({ issuerOrigin: true }));
// RP-initiated logout: its POST is either an app's own form (which only shows the confirmation
// page) or the confirmation page posting back with its double-submit token. Behind the AWS ingress
// the browser's origin is checked as well: the login UI's, the issuer's (the confirmation page) or
// a registered app's. Elsewhere nothing is added to the confirmation token it has always relied on.
app.use(
  '/logout',
  browserCsrfProtection({
    additionalOrigin: registeredRpOrigin,
    issuerOrigin: true,
    ingressOnly: true,
  })
);
app.use('/api/flow/*', csrfProtectionMiddleware());
app.use('/api/v1/invitations/email-verification/*', csrfProtectionMiddleware());

// Health check endpoint (accessible via /api/auth/health due to route pattern)
app.get('/api/auth/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'ar-auth',
    version: '0.1.0',
    codeVersion: c.env.CODE_VERSION_UUID?.substring(0, 8) || 'not-set',
    deployTime: c.env.DEPLOY_TIME_UTC || 'not-set',
    timestamp: new Date().toISOString(),
  });
});

// Authorization endpoint
// OIDC Core 3.1.2.1: MUST support both GET and POST methods
app.get('/authorize', authorizeHandler);
app.post('/authorize', authorizeHandler);

// PAR (Pushed Authorization Request) endpoint - RFC 9126
app.post('/par', parHandler);

// Dedicated Admin Agent authorization journey. It never shares PAR state with end-user OAuth.
app.post('/oauth/admin-agent/par', adminAgentParHandler);
app.get('/oauth/admin-agent/authorize', adminAgentAuthorizeHandler);
app.post('/oauth/admin-agent/authorize', adminAgentAuthorizeHandler);
app.get('/oauth/admin-agent/login-handoff/consume', adminAgentLoginHandoffConsumeHandler);

// PAR endpoint should reject non-POST methods
app.get('/par', (c) => {
  return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_METHOD_NOT_ALLOWED);
});

// Passkey/WebAuthn endpoints
// The older registration and email-code endpoints create accounts without human verification:
// a tenant in lite mode refuses them (lite-mode.ts). Passkey sign-in stays for the admin console
// (passkey.ts limits it to administrators there); its challenges are counted atomically.
app.post(
  '/api/auth/passkeys/register/options',
  refuseForLiteTenant(),
  passkeyRegisterOptionsHandler
);
app.post('/api/auth/passkeys/register/verify', refuseForLiteTenant(), passkeyRegisterVerifyHandler);
app.post(
  '/api/auth/passkeys/login/options',
  liteTenantBudget('litePasskeyOptions', LITE_LEGACY_BUDGET),
  passkeyLoginOptionsHandler
);
app.post('/api/auth/passkeys/login/verify', passkeyLoginVerifyHandler);

// Email Code (OTP) endpoints
app.post('/api/auth/email-codes/send', refuseForLiteTenant(), emailCodeSendHandler);
app.post('/api/auth/email-codes/verify', refuseForLiteTenant(), emailCodeVerifyHandler);

// TOTP endpoints
app.post('/api/auth/totp/login/start', totpLoginStartHandler);
app.post('/api/auth/totp/login/verify', totpLoginVerifyHandler);
app.post('/api/auth/totp/signup/options', totpSignupOptionsHandler);
app.post('/api/auth/totp/signup/activate', totpSignupActivateHandler);

// Directory Password endpoint (not in the lite Login UI)
app.use('/api/auth/directory-password/*', refuseForLiteTenant());
app.post('/api/auth/directory-password/login', directoryPasswordLoginHandler);
app.post(
  '/api/auth/directory-password/migration/passkey/options',
  directoryMigrationPasskeyOptionsHandler
);
app.post(
  '/api/auth/directory-password/migration/passkey/verify',
  directoryMigrationPasskeyVerifyHandler
);
app.post(
  '/api/auth/directory-password/migration/email-code/send',
  directoryMigrationEmailCodeSendHandler
);
app.post(
  '/api/auth/directory-password/migration/email-code/verify',
  directoryMigrationEmailCodeVerifyHandler
);
app.post(
  '/api/auth/directory-connectors/heartbeat/:tenantId/:connectorId',
  directoryConnectorHeartbeatHandler
);
app.get('/api/auth/directory-relay/connect/:tenantId/:connectorId', directoryRelayConnectHandler);

// DID Authentication endpoints (Phase 9)
// Challenge-response pattern for DID-based authentication
// DID sign-in is not in the lite Login UI.
app.post('/api/auth/dids/challenge', refuseForLiteTenant(), didAuthChallengeHandler);
app.post('/api/auth/dids/verify', refuseForLiteTenant(), didAuthVerifyHandler);

// DID Link Management endpoints (Phase 9)
// Register new DID to existing account (requires authenticated session)
app.post('/api/auth/dids/register/challenge', didRegisterChallengeHandler);
app.post('/api/auth/dids/register/verify', didRegisterVerifyHandler);
// List linked DIDs (GET /api/auth/dids = list)
app.get('/api/auth/dids', didListHandler);
// Unlink a DID (DELETE /api/auth/dids/:did)
app.delete('/api/auth/dids/:did', didUnlinkHandler);

// Browser guest login. The private resume credential is stored only in an HttpOnly cookie.
app.post('/api/auth/guest/login', guestLoginHandler);

// The lite Login UI's proof of work (a tenant in lite mode only; 404 otherwise).
app.get('/api/auth/human-verification/pow-challenge', litePowChallengeHandler);

// OAuth Consent endpoints (API)
app.get('/api/auth/consents', consentGetHandler);
app.post('/api/auth/consents', consentPostHandler);

// OAuth Consent endpoints (JSON consent API, proxied by the Login UI)
app.get('/auth/consent', consentGetHandler);
app.post('/auth/consent', consentPostHandler);

// Login Challenge endpoints (for OIDC Dynamic OP conformance - logo_uri, policy_uri, tos_uri display)
app.get('/api/auth/login-challenges', loginChallengeGetHandler);
app.get('/auth/login-challenge', loginChallengeGetHandler);

// Session Management endpoints (RESTful naming)
app.post('/api/sessions', issueSessionTokenHandler); // Issue new session token
app.post('/api/sessions/verify', verifySessionTokenHandler); // Verify session token
app.get('/api/sessions/status', sessionStatusHandler); // Check session status
app.post('/api/sessions/refresh', refreshSessionHandler); // Refresh session expiration

// OIDC Session Management 1.0 - Check Session Iframe
app.get('/session/check', checkSessionIframeHandler); // Check session iframe for RPs

// Logout endpoints
app.get('/logout', frontChannelLogoutHandler);
app.post('/logout', frontChannelLogoutHandler);
app.post('/logout/backchannel', backChannelLogoutHandler);

// Logged out page - displayed after successful logout when no valid post_logout_redirect_uri
// UI configured: redirect to external UI's logged-out page
// Not configured: return configuration error
app.get('/logged-out', async (c) => {
  // Check UI configuration
  const uiConfig = await getUIConfig(c.env, getTenantIdFromContext(c));
  if (uiConfig?.baseUrl) {
    const url = buildUIUrl(uiConfig, 'loggedOut');
    return c.redirect(url, 302);
  }

  // No UI configured
  return c.json(createConfigurationError(), 500);
});

// ===== Direct Authentication API v1 =====
// BetterAuth-style API for custom login pages
// Uses Authorization Code + PKCE pattern for security

// Rate limiting for Direct Auth endpoints
// Strict profile for send endpoints (prevent abuse)
app.use('/api/v1/auth/direct/email-code/send', async (c, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'strict');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/auth/direct/email-code/send'],
    endpointClass: 'direct_email_code_send',
  })(c, next);
});

// Moderate profile for other Direct Auth endpoints
app.use('/api/v1/auth/direct/*', async (c, next) => {
  // Skip if already handled by strict profile
  if (c.req.path === '/api/v1/auth/direct/email-code/send') {
    return next();
  }
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/auth/direct'],
    endpointClass: 'direct_auth',
  })(c, next);
});

app.use('/api/v1/login/interactions/start', async (c, next) => {
  const profile = await timeMiddlewareDiagnosticOperation(c, 'auth_rate_limit_profile', () =>
    getRateLimitProfileAsync(c.env, 'loginStart', c.executionCtx)
  );
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/login/interactions/start'],
    endpointClass: 'loginStart',
  })(c, next);
});
app.use('/api/v1/login/interactions/*', async (c, next) => {
  if (c.req.path === '/api/v1/login/interactions/start') {
    return next();
  }
  const profile = await getRateLimitProfileAsync(c.env, 'moderate', c.executionCtx);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/v1/login/interactions'],
    endpointClass: 'loginInteraction',
  })(c, next);
});
app.use('/api/v1/login/interactions/start', authRequestDiagnosticCheckpoint('auth_rate_limit'));

app.post('/api/v1/login/interactions/start', loginRuntimeInteractionStartHandler);
app.post(
  '/api/v1/login/interactions/:interaction_id/email-verification/challenge',
  loginRuntimeEmailVerificationChallengeHandler
);
app.post('/api/v1/login/interactions/:interaction_id/submit', loginRuntimeInteractionSubmitHandler);
app.post(
  '/api/v1/login/interactions/:interaction_id/authenticate',
  loginRuntimeAuthenticateHandler
);
app.post(
  '/api/v1/login/interactions/:interaction_id/email-verification/send',
  loginRuntimeEmailSendHandler
);
app.post(
  '/api/v1/login/interactions/:interaction_id/email-verification/verify',
  loginRuntimeEmailVerifyHandler
);
app.post('/api/v1/login/interactions/:interaction_id/back', loginRuntimeInteractionBackHandler);
app.post('/api/v1/login/interactions/:interaction_id/cancel', loginRuntimeInteractionCancelHandler);

// Passkey Login endpoints
app.post('/api/v1/auth/direct/passkey/login/start', directPasskeyLoginStartHandler);
app.post('/api/v1/auth/direct/passkey/login/finish', directPasskeyLoginFinishHandler);

// Passkey Signup endpoints
app.post('/api/v1/auth/direct/passkey/signup/start', directPasskeySignupStartHandler);
app.post('/api/v1/auth/direct/passkey/signup/finish', directPasskeySignupFinishHandler);

// Passkey Register endpoints (authenticated user adds additional passkey)
app.post('/api/v1/auth/direct/passkey/register/start', directPasskeyRegisterStartHandler);
app.post('/api/v1/auth/direct/passkey/register/finish', directPasskeyRegisterFinishHandler);

// Email Code endpoints
app.post('/api/v1/auth/direct/email-code/send', directEmailCodeSendHandler);
app.post('/api/v1/auth/direct/email-code/verify', directEmailCodeVerifyHandler);
app.post('/api/v1/auth/account-provisioning/status', accountProvisioningStatusHandler);

// Token Exchange endpoint
app.post('/api/v1/auth/direct/token', directTokenHandler);

// Session endpoint
app.post('/api/v1/auth/direct/session', directSessionCreateHandler);
app.get('/api/v1/auth/direct/session', directSessionHandler);

// Logout endpoint
app.post('/api/v1/auth/direct/logout', directLogoutHandler);

// Invitation API (public)
// - GET  /api/v1/invitations/validate?token=xxx  - Validate token
// - POST /api/v1/invitations/email-verification/{send,verify} - Prove the invited email
// An invitation is used only by the sign-up that creates the account (Direct Auth passkey and
// email-code sign-up record it on their challenge), never by a request naming a user.
app.get('/api/v1/invitations/validate', validateInvitationHandler);
app.post('/api/v1/invitations/email-verification/send', sendInvitationEmailCodeHandler);
app.post('/api/v1/invitations/email-verification/verify', verifyInvitationEmailCodeHandler);

// Registration fields (public)
// - GET /api/v1/registration-fields  - Fields visible on signup form
app.get('/api/v1/registration-fields', registrationFieldsHandler);

// Consent statement text (public), for the Login UI's statement page
// - GET /api/v1/consent-statements/:slug[?version=YYYYMMDD&lang=xx]
app.get('/api/v1/consent-statements/:slug', publicConsentStatementHandler);

// Passkey enrolment through an administrator's link (public; the link's token is the credential)
// - POST /api/v1/auth/passkey-enrolment/options
// - POST /api/v1/auth/passkey-enrolment/verify
// - POST /api/v1/auth/passkey-enrolment/status
mountPasskeyEnrolmentRoutes(app);

// Flow Engine API
// Track C: Flow-based authentication with UIContract
// Legacy Flow API: scheduled for removal. Admin Console and current SDKs use
// /api/v1/login/interactions/* above, backed by published flow_versions/flow_assignments.
app.route('/api/flow', flowApi);

// Initial Admin Setup routes
// Mounted at /setup and /api/setup/*
// Permanently disabled after first admin account is created
app.route('/', setupApp);

// Admin UI Setup API routes
// Used by Admin UI for passkey registration after initial setup
// Endpoints: /api/admin/setup-token/*
app.route('/', adminSetupApiApp);
app.route('/', adminInvitationEnrollmentApp);
app.route('/', adminWalletLoginApp);
app.route('/', adminSignInMethodsApp);

// Logout error page - displayed when logout validation fails
// Per OIDC RP-Initiated Logout spec, OP SHOULD display an error page when:
// - post_logout_redirect_uri is not registered
// - id_token_hint is invalid or missing (when required)
// UI configured: redirect to external UI's logout-error page
// Not configured: return configuration error
app.get('/logout-error', async (c) => {
  const error = c.req.query('error') || 'unknown_error';

  // Check UI configuration
  const uiConfig = await getUIConfig(c.env, getTenantIdFromContext(c));
  if (uiConfig?.baseUrl) {
    const url = buildUIUrl(uiConfig, 'error', { error });
    return c.redirect(url, 302);
  }

  // No UI configured
  return c.json(createConfigurationError(), 500);
});

// 404 handler
app.notFound((c) => {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
});

// Error handler
app.onError((err, c) => {
  const writeFenceResponse = createTenantPlacementWriteFenceResponse(c, err);
  if (writeFenceResponse) return writeFenceResponse;
  const log = getLogger(c).module('AR-AUTH');
  log.error('Unhandled error', { action: 'error_handler' }, err);
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
});

// Preserve Hono's request helper and the default path when the opt-in flag is absent.
const unguardedFetch = app.fetch.bind(app);
app.fetch = (request, env, context) =>
  runSamlDrCoveredFetch(env, context, (coveredEnv, coveredContext) =>
    Promise.resolve(unguardedFetch(request, coveredEnv, coveredContext))
  );
export default app;
export { DirectoryConnectorRelay } from './directory-connector-relay';
export { RuntimeSmokeEntrypoint } from '@authrim/ar-lib-core';
export { LiteTxnEntrypoint } from './lite-txn-entrypoint';
