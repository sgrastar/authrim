/**
 * External IdP Worker
 * Handles authentication with external identity providers (Google, GitHub, etc.)
 *
 * Endpoints:
 * - GET  /api/external/providers                     - List available providers
 * - GET  /api/external/:provider/start              - Start external IdP login
 * - GET/POST /api/external/:provider/initiate-login - OIDC third-party initiated login
 * - GET  /api/external/:provider/callback           - Handle OAuth callback
 * - POST /api/external/:provider/backchannel-logout - Handle backchannel logout (OIDC Back-Channel Logout 1.0)
 * - POST /api/external/:provider/data-deletion      - Facebook Data Deletion Request Callback
 * - GET  /api/external/:provider/data-deletion/:code - The data deletion request's status
 * - POST /api/external/:provider/deauthorize        - Facebook Deauthorize Callback
 * - GET  /api/external/link                         - List linked identities (requires session)
 * - POST /api/external/link                         - Start linking flow (requires session)
 * - DELETE /api/external/link/:id                   - Unlink identity (requires session)
 *
 * Admin API:
 * - GET    /api/admin/external-providers     - List all providers
 * - POST   /api/admin/external-providers     - Create provider
 * - GET    /api/admin/external-providers/:id - Get provider details
 * - PUT    /api/admin/external-providers/:id - Update provider
 * - DELETE /api/admin/external-providers/:id - Delete provider
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  runSamlDrCoveredFetch,
  runSamlDrCoveredOperation,
} from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import type {
  Env,
  RevokeUserLinkedIdentityTokensInput,
  RevokeUserLinkedIdentityTokensResult,
} from '@authrim/ar-lib-core';
import {
  rateLimitMiddleware,
  RateLimitProfiles,
  isAllowedOrigin,
  parseAllowedOrigins,
  buildIssuerUrl,
  getTenantIdFromContext,
  requestContextMiddleware,
  pluginContextMiddleware,
  createErrorResponse,
  AR_ERROR_CODES,
  adminAuthMiddleware,
  adminApiReadOnlyMiddleware,
  // Health Check
  createHealthCheckHandlers,
  // Logger
  getLogger,
  createLogger,
  diagnosticLoggingMiddleware,
  redactingAccessLogPrinter,
} from '@authrim/ar-lib-core';

// Import handlers
import { revokeUserLinkedIdentityTokens } from './services/user-token-revocation';
import { handleListProviders } from './handlers/list';
import { handleExternalStart } from './handlers/start';
import { handleThirdPartyInitiatedLogin } from './handlers/initiate-login';
import { handleRequestObject } from './handlers/request-object';
import {
  handleExternalCallback,
  handleExternalProvisioningResume,
  handleExternalProvisioningStatus,
} from './handlers/callback';
import { handleBackchannelLogout } from './handlers/backchannel-logout';
import { handleFrontchannelLogout } from './handlers/frontchannel-logout';
import {
  handleFacebookDataDeletion,
  handleFacebookDataDeletionStatus,
  handleFacebookDeauthorize,
} from './handlers/facebook-data-deletion';
import {
  handleRpInitiatedLogout,
  handleRpInitiatedLogoutCallback,
} from './handlers/rp-initiated-logout';
import {
  handleLinkIdentity,
  handleUnlinkIdentity,
  handleListLinkedIdentities,
} from './handlers/link';
import { handleHandoffFinalize, handleHandoffVerify } from './handlers/handoff';

// Import admin handlers
import {
  handleAdminListProviders,
  handleAdminCreateProvider,
  handleAdminGetProvider,
  handleAdminRegisterProvider,
  handleAdminUpdateProvider,
  handleAdminDeleteProvider,
} from './admin/providers';
import {
  handleAdminGetTokenRefreshConfig,
  handleAdminListTokenRefreshRuns,
  handleAdminRunTokenRefresh,
  handleAdminUpdateTokenRefreshConfig,
} from './admin/token-refresh';

// Import maintenance utilities
import { cleanupExpiredStates } from './utils/state';
import { securityHeaders } from './utils/security-headers';
import { refreshExpiringTokensForScheduledTenants } from './services/token-refresh';

// Create Hono app with Cloudflare Workers types
const app = new Hono<{ Bindings: Env }>();

// Middleware
// Access log without the bearer secrets some paths carry (confirmation codes, offer codes).
app.use('*', logger(redactingAccessLogPrinter));
app.use('*', requestContextMiddleware());
app.use('*', pluginContextMiddleware());

// Capture semantic RP-side HTTP evidence for OIDF conformance testing. The
// middleware is tenant-scoped and remains disabled unless the tenant enables
// Diagnostic Logging. Health and Admin API traffic are intentionally excluded.
app.use('/api/external/*', diagnosticLoggingMiddleware({}));
app.use('/auth/external/*', diagnosticLoggingMiddleware({}));

// Enhanced security headers
app.use('*', async (c, next) => {
  if (c.req.path.endsWith('/frontchannel-logout')) {
    await next();
    c.res.headers.delete('X-Frame-Options');
    c.res.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors *");
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    return c.res;
  }
  return securityHeaders(c, next);
});

// CORS configuration with origin validation
app.use('*', async (c, next) => {
  const allowedOriginsEnv = c.env.ALLOWED_ORIGINS || c.env.ISSUER_URL;
  const allowedOrigins = parseAllowedOrigins(allowedOriginsEnv);

  const corsMiddleware = cors({
    origin: (origin) => {
      if (!origin) {
        return buildIssuerUrl(c.env, getTenantIdFromContext(c));
      }
      if (isAllowedOrigin(origin, allowedOrigins)) {
        return origin;
      }
      return '';
    },
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
    maxAge: 86400,
    credentials: true,
  });

  return corsMiddleware(c, next);
});

// Rate limiting for auth endpoints
app.use(
  '/api/external/*',
  rateLimitMiddleware({
    ...RateLimitProfiles.moderate,
    endpoints: ['/api/external/*'],
    endpointClass: 'bridge_external',
  })
);

// Health check endpoints
app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'ar-bridge',
    timestamp: new Date().toISOString(),
  });
});

// Kubernetes health probes
const healthHandlers = createHealthCheckHandlers({
  serviceName: 'ar-bridge',
  version: '0.1.0',
  checkDatabase: true,
  checkKV: true,
});
app.get('/health/live', healthHandlers.liveness);
app.get('/health/ready', healthHandlers.readiness);

// =============================================================================
// Public Endpoints (both /api/external and /auth/external paths for compatibility)
// =============================================================================

// List available providers for login UI
app.get('/api/external/providers', handleListProviders);
app.get('/auth/external/providers', handleListProviders);

// Start external IdP login flow
app.get('/api/external/:provider/start', handleExternalStart);
app.get('/auth/external/:provider/start', handleExternalStart);

// OpenID Connect Core 1.0 Third-Party Initiated Login. Both methods are
// required by the Dynamic Client Registration initiate_login_uri contract.
app.get('/api/external/:provider/initiate-login', handleThirdPartyInitiatedLogin);
app.post('/api/external/:provider/initiate-login', handleThirdPartyInitiatedLogin);
app.get('/auth/external/:provider/initiate-login', handleThirdPartyInitiatedLogin);
app.post('/auth/external/:provider/initiate-login', handleThirdPartyInitiatedLogin);

// HTTPS request_uri target for OIDC Request Objects by reference.
app.get('/api/external/:provider/request-object', handleRequestObject);
app.get('/auth/external/:provider/request-object', handleRequestObject);

// Handle OAuth callback from external IdP
// GET: Standard OAuth callback (most providers)
// POST: Apple Sign In with response_mode=form_post (required for name/email scope)
app.get('/api/external/:provider/callback', handleExternalCallback);
app.post('/api/external/:provider/callback', handleExternalCallback);
app.get('/auth/external/:provider/callback', handleExternalCallback);
app.post('/auth/external/:provider/callback', handleExternalCallback);

app.post('/api/external/provisioning/status', handleExternalProvisioningStatus);
app.post('/auth/external/provisioning/status', handleExternalProvisioningStatus);
app.get('/auth/external/provisioning/resume', handleExternalProvisioningResume);

// Handle backchannel logout from external IdP (OpenID Connect Back-Channel Logout 1.0)
app.post('/api/external/:provider/backchannel-logout', handleBackchannelLogout);
app.post('/auth/external/:provider/backchannel-logout', handleBackchannelLogout);

// Facebook Login callbacks (signed_request): data deletion, its status, and deauthorize.
// Unlinks the person's Facebook identity; the Authrim account is kept.
app.post('/api/external/:provider/data-deletion', handleFacebookDataDeletion);
app.post('/auth/external/:provider/data-deletion', handleFacebookDataDeletion);
app.get('/api/external/:provider/data-deletion/:code', handleFacebookDataDeletionStatus);
app.get('/auth/external/:provider/data-deletion/:code', handleFacebookDataDeletionStatus);
app.post('/api/external/:provider/deauthorize', handleFacebookDeauthorize);
app.post('/auth/external/:provider/deauthorize', handleFacebookDeauthorize);

// Upstream OpenID Connect logout endpoints.
app.get('/api/external/:provider/logout', handleRpInitiatedLogout);
app.get('/auth/external/:provider/logout', handleRpInitiatedLogout);
app.get('/api/external/:provider/logout/callback', handleRpInitiatedLogoutCallback);
app.get('/auth/external/:provider/logout/callback', handleRpInitiatedLogoutCallback);
app.get('/api/external/:provider/frontchannel-logout', handleFrontchannelLogout);
app.get('/auth/external/:provider/frontchannel-logout', handleFrontchannelLogout);

// Handoff token verification (for SSO across multiple RPs)
app.post('/handoff/verify', handleHandoffVerify);
app.post('/handoff/finalize', handleHandoffFinalize);
app.post('/auth/external/handoff/verify', handleHandoffVerify);
app.post('/api/external/handoff/verify', handleHandoffVerify); // Alternative path
app.post('/auth/external/handoff/finalize', handleHandoffFinalize);
app.post('/api/external/handoff/finalize', handleHandoffFinalize); // Alternative path

// =============================================================================
// Authenticated Endpoints (require session)
// =============================================================================

// List linked identities for current user
app.get('/api/external/links', handleListLinkedIdentities);
app.get('/auth/external/links', handleListLinkedIdentities);

// Start linking flow for existing account
app.post('/api/external/links', handleLinkIdentity);
app.post('/auth/external/links', handleLinkIdentity);

// Unlink identity from account
app.delete('/api/external/links/:id', handleUnlinkIdentity);
app.delete('/auth/external/links/:id', handleUnlinkIdentity);

// =============================================================================
// Admin API
// =============================================================================

// A read-only deployment (ADMIN_API_MODE=read_only) refuses every change before any credential is
// read. Ordinary deployments pass straight through.
app.use('/api/admin/*', adminApiReadOnlyMiddleware());
app.use('/api/admin/*', adminAuthMiddleware({ plane: 'tenant' }));

// List all providers (admin)
app.get('/api/admin/external-providers', handleAdminListProviders);

// Create new provider
app.post('/api/admin/external-providers', handleAdminCreateProvider);

// Get provider details
app.get('/api/admin/external-providers/:id', handleAdminGetProvider);

// Discover the OP and perform RFC 7591/OIDC Dynamic Client Registration.
app.post('/api/admin/external-providers/:id/register', handleAdminRegisterProvider);

// Update provider
app.put('/api/admin/external-providers/:id', handleAdminUpdateProvider);

// Delete provider
app.delete('/api/admin/external-providers/:id', handleAdminDeleteProvider);

// External IdP token refresh operations
app.get('/api/admin/external-token-refresh/config', handleAdminGetTokenRefreshConfig);
app.put('/api/admin/external-token-refresh/config', handleAdminUpdateTokenRefreshConfig);
app.get('/api/admin/external-token-refresh/runs', handleAdminListTokenRefreshRuns);
app.post('/api/admin/external-token-refresh/run', handleAdminRunTokenRefresh);

// Error Handlers
// =============================================================================

// 404 handler
app.notFound((c) => {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
});

// Error handler
app.onError((err, c) => {
  const log = getLogger(c).module('EXTERNAL-IDP');
  log.error('External IdP Worker Error', { err: err.message }, err);
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
});

// =============================================================================
// Scheduled Handler
// =============================================================================

/**
 * Scheduled handler for maintenance tasks
 * Configure in wrangler.toml:
 *   [triggers]
 *   crons = ["0 * * * *"]  # Run every hour
 */
async function scheduled(
  _controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> {
  const log = createLogger().module('EXTERNAL-IDP');
  log.info('Running scheduled maintenance tasks...');

  // 1. Clean up expired and consumed auth states. A failure here is logged and does not stop the
  // refresh: the tokens would otherwise expire unseen while the cleanup keeps failing.
  try {
    const statesDeleted = await cleanupExpiredStates(env);
    log.info('Cleaned up expired/consumed auth states', { statesDeleted });
  } catch (error) {
    log.error('Auth state cleanup failed', {}, error as Error);
  }

  try {
    // 2. Refresh tokens for a bounded batch of active tenants.
    const tokenRefresh = await refreshExpiringTokensForScheduledTenants(env);
    log.info('Refreshed expiring tokens for scheduled tenant batch', {
      selected_tenants: tokenRefresh.selectedTenants.length,
      processed_tenants: tokenRefresh.processedTenants,
      failed_tenants: tokenRefresh.failedTenants,
      tokens_refreshed: tokenRefresh.tokensRefreshed,
      cursor: tokenRefresh.cursor,
    });
  } catch (error) {
    log.error('Scheduled maintenance failed', {}, error as Error);
    // Don't throw - we don't want to fail the entire scheduled run
  }
}

// Export for Cloudflare Workers
export const SAML_DR_WRITER_SURFACES = [
  'fetch',
  'scheduled',
  'rpc:ExternalIdpAdminEntrypoint.fetch',
] as const;

/**
 * The admin routes are reachable only through the named ExternalIdpAdminEntrypoint, which only
 * ar-management binds (with step-up enforced there). The public fetch must never serve them, or
 * a request to the Worker's public URL would skip that gate.
 */
const ADMIN_API_PREFIX = '/api/admin/';
const EXTERNAL_IDP_ADMIN_ALLOWED_PATHS = [
  '/api/admin/external-providers',
  '/api/admin/external-token-refresh',
] as const;
export const EXTERNAL_IDP_ADMIN_AUDIENCE = 'authrim-external-idp-admin-v1';

/**
 * Whether a path would reach an admin route. Judged on the path as a router may see it: percent
 * escapes decoded, repeated slashes collapsed and case folded, so `/api/%61dmin/...` or
 * `//api/admin/...` is refused too. A path that cannot be decoded is treated as admin (refused).
 */
function isAdminApiPath(pathname: string): boolean {
  let normalized: string;
  try {
    normalized = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  normalized = normalized.replace(/\/{2,}/g, '/').toLowerCase();
  return normalized === ADMIN_API_PREFIX.slice(0, -1) || normalized.startsWith(ADMIN_API_PREFIX);
}

function isAllowedExternalIdpAdminPath(pathname: string): boolean {
  return EXTERNAL_IDP_ADMIN_ALLOWED_PATHS.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404 });
}

export interface ExternalIdpAdminProps {
  caller: string;
  audience: string;
  environmentId: string;
}

/** Private admin entrypoint bound only by ar-management (authenticated by binding props). */
export class ExternalIdpAdminEntrypoint extends WorkerEntrypoint<Env, ExternalIdpAdminProps> {
  private callerAuthorized(): boolean {
    const props = this.ctx.props;
    return (
      props?.caller === 'ar-management' &&
      props.audience === EXTERNAL_IDP_ADMIN_AUDIENCE &&
      Boolean(this.env.AUTHRIM_ENVIRONMENT_NAME) &&
      props.environmentId === this.env.AUTHRIM_ENVIRONMENT_NAME
    );
  }

  fetch(request: Request): Promise<Response> {
    if (!this.callerAuthorized()) {
      return Promise.resolve(Response.json({ error: 'access_denied' }, { status: 403 }));
    }
    if (!isAllowedExternalIdpAdminPath(new URL(request.url).pathname)) {
      return Promise.resolve(notFound());
    }
    return runSamlDrCoveredFetch(this.env, this.ctx, (coveredEnv, coveredContext) =>
      Promise.resolve(app.fetch(request, coveredEnv, coveredContext))
    );
  }

  /**
   * Revoke the user's stored upstream tokens at their providers, before a PII-only deletion
   * erases them. Takes the tenant and the user only: the tokens are read and decrypted here and
   * never cross the binding. Read-only for the stores (DR contract: read-only).
   */
  async revokeUserLinkedIdentityTokens(
    input: RevokeUserLinkedIdentityTokensInput
  ): Promise<RevokeUserLinkedIdentityTokensResult> {
    if (!this.callerAuthorized()) throw new Error('access_denied');
    return revokeUserLinkedIdentityTokens(this.env, input);
  }
}

const EXTERNAL_IDP_FORWARD_AUDIENCE = 'authrim-external-idp-forward-v1';
const FORWARDING_CALLERS = ['ar-router', 'ar-auth', 'ar-management'];

/** What only the services in front of this one may say about a request. */
const FORWARDED_BY_SERVICE_HEADERS = [
  'X-Authrim-Ui-Proxy',
  'X-Authrim-Browser-Origin',
  'X-Authrim-Forwarded-Host',
] as const;

/**
 * The request as the app may believe it. This entry answers both the services bound to it, which
 * their binding's props name, and (with a workers.dev address) the network, which has no props: a
 * visitor's own copy of the internal headers is removed.
 */
function withTrustedHeadersOnly(request: Request, env: Env, context: ExecutionContext): Request {
  const props = (context as { props?: Partial<ExternalIdpAdminProps> | null }).props;
  if (
    props?.audience === EXTERNAL_IDP_FORWARD_AUDIENCE &&
    FORWARDING_CALLERS.includes(props.caller ?? '') &&
    Boolean(env.AUTHRIM_ENVIRONMENT_NAME) &&
    props.environmentId === env.AUTHRIM_ENVIRONMENT_NAME
  ) {
    return request;
  }
  if (!FORWARDED_BY_SERVICE_HEADERS.some((name) => request.headers.has(name))) return request;
  const headers = new Headers(request.headers);
  for (const name of FORWARDED_BY_SERVICE_HEADERS) headers.delete(name);
  return new Request(request, { headers });
}

export default {
  fetch(request: Request, env: Env, context: ExecutionContext) {
    if (isAdminApiPath(new URL(request.url).pathname)) {
      return Promise.resolve(notFound());
    }
    const believed = withTrustedHeadersOnly(request, env, context);
    return runSamlDrCoveredFetch(env, context, (coveredEnv, coveredContext) =>
      Promise.resolve(app.fetch(believed, coveredEnv, coveredContext))
    );
  },
  scheduled(controller: ScheduledController, env: Env, context: ExecutionContext) {
    return runSamlDrCoveredOperation(env, context, (coveredEnv, coveredContext) =>
      scheduled(controller, coveredEnv, coveredContext ?? context)
    );
  },
};
export { RuntimeSmokeEntrypoint } from '@authrim/ar-lib-core';
