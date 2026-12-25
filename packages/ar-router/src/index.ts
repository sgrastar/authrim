import {
  runSamlDrCoveredFetch,
  type SamlDrWriterEnv,
} from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Hono, type Context, type Next } from 'hono';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { logger } from 'hono/logger';
import {
  buildLoginUiEdgeContext,
  headerOrigin,
  forgetLoginUiEdge,
  LOGIN_UI_EDGE_CONTEXT_HEADER,
  loginUiEdgeAvailable,
  type LoginUiEdgeBinding,
} from './login-ui-edge';
import {
  createLogger,
  isAllowedOrigin,
  parseAllowedOrigins,
  csrfProtectionMiddleware,
  validateHostHeader,
  isValidTenantIdentifier,
  getDefaultTenantId,
  AUTHENTICATION_METHODS_RESPONSE_SHAPE_VERSION,
  readAuthenticationMethodsCacheRevision,
  SELF_SERVICE_DEFAULTS,
  validateAccountPagePath,
  BodyLimitExceededError,
  readRequestBytesWithLimit,
  redactSecretPathSegments,
  redactingAccessLogPrinter,
  publicLoginUiAssetResourcePolicy,
  isRpBrowserEndpoint,
  isWebOrigin,
  LOGIN_UI_PATHS,
  LOGIN_UI_ASSET_PREFIX,
  ADMIN_UI_ASSET_PREFIX,
} from '@authrim/ar-lib-core';

// Module-level logger for router (no Hono context available in error handler)
const log = createLogger().module('ROUTER');

/**
 * Environment bindings for the Router Worker
 * Service Bindings to other workers
 */
interface Env extends SamlDrWriterEnv {
  // Service Bindings to specialized workers
  OP_DISCOVERY: Fetcher;
  OP_VC?: Fetcher;
  OP_AUTH: Fetcher;
  OP_TOKEN: Fetcher;
  OP_USERINFO: Fetcher;
  OP_MANAGEMENT: Fetcher;
  OP_CONTROL: Fetcher;
  OP_AGENT_ACCESS?: Fetcher;
  OP_ASYNC?: Fetcher;
  OP_SAML?: Fetcher;
  EXTERNAL_IDP: Fetcher; // External IdP (social login, enterprise IdP)
  POLICY_SERVICE?: Fetcher; // ar-policy: the public Check API (/api/check)
  // KV Namespace for configuration (optional)
  // Used for dynamic configuration from Admin UI without redeployment
  AUTHRIM_CONFIG?: KVNamespace;
  SETTINGS?: KVNamespace;
  // CORS configuration (optional, fallback if KV not set)
  // Comma-separated list of allowed origins, e.g., "https://app.example.com,https://admin.example.com"
  // If not set, defaults to '*' with credentials disabled for security
  ALLOWED_ORIGINS?: string;
  // Multi-tenant configuration (optional)
  BASE_DOMAIN?: string;
  PRIMARY_TENANT_ID?: string;
  DEFAULT_TENANT_ID?: string;
  NAKED_DOMAIN_AS_ISSUER?: string;

  // UI Proxy configuration (optional)
  // When enabled, routes UI paths through the router for same-domain deployment
  /** Login UI Worker URL (e.g., https://login.example.com) */
  AR_LOGIN_UI_URL?: string;
  /** Admin UI Worker URL (e.g., https://admin.example.com) */
  AR_ADMIN_UI_URL?: string;
  /** Public Admin UI URL (e.g., https://admin.example.com) */
  ADMIN_UI_URL?: string;
  /** Public Login UI URL (e.g., https://login.example.com) */
  LOGIN_UI_URL?: string;
  /** Whether LOGIN_UI_URL is a dedicated UI host or shared with API/tenant protocol routes */
  LOGIN_UI_HOST_MODE?: 'dedicated' | 'shared';
  /** Login UI Worker service binding */
  LOGIN_UI_WORKER?: Fetcher;
  /**
   * The Login UI's edge entrypoint (`LoginUiEdgeEntrypoint`): when bound, Login UI requests go
   * through it with the Router's Origin and IP checks as RPC arguments (login-ui-edge.ts).
   */
  LOGIN_UI_EDGE?: LoginUiEdgeBinding;
  /**
   * ar-discovery's `TenantHostEntrypoint`: which tenant a custom domain belongs to. The Router
   * has no tenant database, so without it settings on a custom domain read as the default
   * tenant's.
   */
  TENANT_HOST?: TenantHostBinding;
  /** Admin UI Worker service binding */
  ADMIN_UI_WORKER?: Fetcher;
  /** User-owned service site Worker service binding */
  SERVICE_SITE?: Fetcher;
  /** Name of the user-owned service site Worker binding */
  SERVICE_SITE_BINDING?: string;
  /** Enable Login UI proxy (true/false) */
  ENABLE_LOGIN_UI_PROXY?: string;
  /** Enable Login UI paths on the issuer without proxying the API root (true/false) */
  ENABLE_LOGIN_UI_PATH_PROXY?: string;
  /** Enable Admin UI proxy (true/false) */
  ENABLE_ADMIN_UI_PROXY?: string;
  /** Allow header-gated Server-Timing diagnostics */
  AUTHRIM_DIAGNOSTIC_TIMING_ENABLED?: string;
  /** Router-side Cache API TTL for public authentication methods (seconds) */
  AUTHENTICATION_METHODS_ROUTER_CACHE_TTL?: string;
  /** Shared edge Cache API TTL for public authentication methods (seconds) */
  AUTHENTICATION_METHODS_EDGE_CACHE_TTL?: string;
  /**
   * Largest form body (bytes) the router buffers to look for an `access_token` field on
   * Bearer-token canonical paths. Larger form bodies are rejected with 413.
   */
  ROUTER_FORM_BODY_MAX_BYTES?: string;
}

const ACCOUNT_PAGE_INTERNAL_PATH = '/account';
const ACCOUNT_PAGE_SETTINGS_CACHE_TTL_MS = 5_000;
const SERVICE_SITE_SETTINGS_CACHE_TTL_MS = 5_000;
const DIAGNOSTIC_SESSION_ID_HEADER = 'X-Diagnostic-Session-Id';
const MAX_DIAGNOSTIC_SESSION_ID_LENGTH = 128;
const AUTHENTICATION_METHODS_ROUTER_CACHE_KEY_ORIGIN = 'https://authrim-router.internal';
const DEFAULT_AUTHENTICATION_METHODS_ROUTER_CACHE_TTL = 24 * 60 * 60;
const MAX_AUTHENTICATION_METHODS_ROUTER_CACHE_TTL = 7 * 24 * 60 * 60;
const AUTHENTICATION_METHODS_ROUTER_CACHE_STATUS_HEADER =
  'X-Authrim-Router-Authentication-Methods-Cache';
const DOWNSTREAM_AUTHENTICATION_METHODS_CACHE_STATUS_HEADER =
  'X-Authrim-Authentication-Methods-Cache';
const DIAGNOSTIC_RESPONSE_SESSION_ID_HEADER = 'X-Authrim-Diagnostic-Session-Id';
type AuthenticationMethodsRouterCacheStatus = 'hit' | 'miss' | 'bypass';
type AuthenticationMethodsRouterCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};
type WaitUntilExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

const BEARER_TOKEN_TRANSPORT_UNSUPPORTED = 'bearer_token_transport_unsupported';
const FORM_BODY_TOO_LARGE = 'request_body_too_large';

// The router reads a form body before authentication, rate limiting and CSRF to reject
// `access_token` form fields (RFC 6750 section 2.2), so the read must be bounded.
// Explicit downstream form limits found: ar-auth and ar-management /api/admin 100 KiB,
// ar-async device endpoints 64 KiB. Some paths (for example the /vp response form and /token)
// have no explicit downstream limit, so the router's limit is the only bound there. The default
// is above the explicit limits so the router is not the tighter bound for those requests, and is
// small enough that one unauthenticated request buffers only about this much.
const DEFAULT_ROUTER_FORM_BODY_MAX_BYTES = 256 * 1024;
const MIN_ROUTER_FORM_BODY_MAX_BYTES = 4 * 1024;
const MAX_ROUTER_FORM_BODY_MAX_BYTES = 1024 * 1024;
// Paths whose form body is legitimately larger. Keep in step with the downstream
// bodyLimit (ar-management: a 5 MiB picture, plus room for the multipart form around it, for the
// Login UI public asset upload and the platform launchers' background upload).
const IMAGE_UPLOAD_BODY_MAX_BYTES = 5 * 1024 * 1024 + 64 * 1024;
const ROUTER_FORM_BODY_UPLOAD_PATH_MAX_BYTES: Readonly<Record<string, number>> = {
  '/api/admin/assets/login-ui': IMAGE_UPLOAD_BODY_MAX_BYTES,
  '/api/admin/platform/launchers/assets': IMAGE_UPLOAD_BODY_MAX_BYTES,
};

const accountPageSettingsCache = new Map<
  string,
  { enabled: boolean; path: string; expiresAt: number }
>();
const serviceSiteSettingsCache = new Map<string, { enabled: boolean; expiresAt: number }>();

const BEARER_TOKEN_CANONICAL_PATHS = [
  '/authorize',
  '/token',
  '/userinfo',
  '/introspect',
  '/revoke',
  '/register',
  '/clients',
  '/par',
  '/oauth/admin-agent',
  '/device_authorization',
  '/bc-authorize',
  '/auth/step-up',
  '/me',
  '/api/admin',
  '/api/auth',
  '/api/ciba',
  '/api/devices',
  '/api/internal',
  '/api/v1/auth/direct',
  '/api/sessions',
  '/api/user',
  '/api/protected',
  '/api/check',
  '/mcp',
  '/vci',
  '/vp',
  '/scim/v2',
];

function isLoginUiBackendProxyRequest(request: Request): boolean {
  return request.headers.get('X-Authrim-Ui-Proxy') === 'login-ui';
}

const LOGIN_UI_INTERNAL_HEADERS = [
  'X-Authrim-Ui-Proxy',
  'X-Authrim-Original-Host',
  'X-Authrim-Forwarded-Host',
  'X-Authrim-Browser-Origin',
  'X-Authrim-Shared-Login-Host',
] as const;

function sanitizePublicRouterRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const header of LOGIN_UI_INTERNAL_HEADERS) {
    headers.delete(header);
  }
  return new Request(request, { headers });
}

function validateLoginUiServiceBindingRequest(request: Request): Request | null {
  if (!isLoginUiBackendProxyRequest(request)) return null;

  const requestHost = new URL(request.url).host;
  const forwardedHost = normalizeForwardedHostHeader(
    request.headers.get('X-Authrim-Forwarded-Host')
  );
  const originalHost = normalizeForwardedHostHeader(request.headers.get('X-Authrim-Original-Host'));
  if (forwardedHost !== requestHost || originalHost !== requestHost) return null;

  const headers = new Headers(request.headers);
  headers.set('Host', requestHost);
  headers.set('X-Forwarded-Host', requestHost);
  headers.set('X-Authrim-Forwarded-Host', requestHost);
  headers.set('X-Authrim-Original-Host', requestHost);
  return new Request(request, { headers });
}

function isDedicatedLoginUiHostMode(env: Env): boolean {
  return env.LOGIN_UI_HOST_MODE !== 'shared';
}

function isLoginUiPathProxyEnabled(env: Env): boolean {
  // ENABLE_LOGIN_UI_PROXY is retained as the backwards-compatible fallback for
  // existing deployments. New setup output enables the path proxy separately so
  // an issuer can serve /login without changing the API response at /.
  return env.ENABLE_LOGIN_UI_PATH_PROXY === 'true' || env.ENABLE_LOGIN_UI_PROXY === 'true';
}

function normalizeForwardedHostHeader(value: string | null): string | null {
  const candidate = value?.split(',')[0]?.trim();
  if (!candidate) {
    return null;
  }

  try {
    return new URL(`https://${candidate}`).host;
  } catch {
    return null;
  }
}

function isBearerTokenCanonicalPath(path: string): boolean {
  return BEARER_TOKEN_CANONICAL_PATHS.some(
    (canonicalPath) => path === canonicalPath || path.startsWith(`${canonicalPath}/`)
  );
}

function matchesPathGroup(path: string, basePath: string): boolean {
  return path === basePath || path.startsWith(`${basePath}/`);
}

function isGakuNinShibbolethSAML2IdPPath(path: string): boolean {
  return (
    path === '/idp/profile/SAML2/POST/SSO' ||
    path === '/idp/profile/SAML2/Redirect/SSO' ||
    path === '/idp/profile/SAML2/POST/SLO' ||
    path === '/idp/profile/SAML2/Redirect/SLO'
  );
}

function bearerTokenTransportError(): Response {
  return Response.json(
    {
      error: 'invalid_request',
      error_description:
        'Bearer tokens must be sent in the Authorization header for this endpoint.',
      error_details: {
        code: BEARER_TOKEN_TRANSPORT_UNSUPPORTED,
      },
    },
    {
      status: 400,
      headers: {
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      },
    }
  );
}

function formBodyTooLargeError(): Response {
  return Response.json(
    {
      error: 'invalid_request',
      error_description: 'Request body exceeds the maximum allowed size for this endpoint.',
      error_details: {
        code: FORM_BODY_TOO_LARGE,
      },
    },
    {
      status: 413,
      headers: {
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      },
    }
  );
}

function createServiceBindingRequest(request: Request): Request {
  const targetUrl = new URL(request.url);
  const forwarded = new Request(request.url, request);
  const headers = new Headers(forwarded.headers);
  const originalHost = new URL(request.url).host;
  headers.set('X-Authrim-Forwarded-Host', originalHost);
  headers.set('X-Forwarded-Host', originalHost);
  headers.set('Host', originalHost);

  return new Request(new Request(targetUrl.toString(), forwarded), { headers });
}

function sanitizeDiagnosticSessionId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, MAX_DIAGNOSTIC_SESSION_ID_LENGTH);
}

function isDiagnosticTimingEnabled(env: Env): boolean {
  const value = env.AUTHRIM_DIAGNOSTIC_TIMING_ENABLED?.trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

function roundDiagnosticDurationMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function appendServerTimingHeader(headers: Headers, spans: Record<string, number>): void {
  const value = Object.entries(spans)
    .map(([name, durationMs]) => `${name};dur=${durationMs.toFixed(1)}`)
    .join(', ');
  if (!value) return;
  const existing = headers.get('Server-Timing');
  headers.set('Server-Timing', existing ? `${existing}, ${value}` : value);
}

async function fetchServiceBindingWithDiagnostics(
  c: Context<{ Bindings: Env }>,
  target: 'OP_AUTH' | 'OP_MANAGEMENT',
  fetcher: Fetcher
): Promise<Response> {
  const diagnosticSessionId = sanitizeDiagnosticSessionId(
    c.req.header(DIAGNOSTIC_SESSION_ID_HEADER)
  );
  const totalStartedAt = performance.now();
  const prepareStartedAt = performance.now();
  const request = createServiceBindingRequest(c.req.raw);
  const prepareDurationMs = roundDiagnosticDurationMs(performance.now() - prepareStartedAt);
  const fetchStartedAt = performance.now();
  const response = await fetcher.fetch(request);
  const fetchDurationMs = roundDiagnosticDurationMs(performance.now() - fetchStartedAt);

  if (!diagnosticSessionId || !isDiagnosticTimingEnabled(c.env)) {
    return response;
  }

  const totalDurationMs = roundDiagnosticDurationMs(performance.now() - totalStartedAt);
  const spans = {
    router_prepare_request: prepareDurationMs,
    router_service_fetch: fetchDurationMs,
    router_total: totalDurationMs,
  };
  const headers = new Headers(response.headers);
  appendServerTimingHeader(headers, spans);
  headers.set('X-Authrim-Diagnostic-Session-Id', diagnosticSessionId);

  log.info('Router service binding diagnostics', {
    diagnosticSessionId,
    target,
    method: c.req.method,
    path: c.req.path,
    status: response.status,
    timingMs: spans,
  });

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function readBoundedIntegerEnvValue(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
}

function resolveAuthenticationMethodsRouterCacheTTL(env: Env): number {
  return readBoundedIntegerEnvValue(
    env.AUTHENTICATION_METHODS_ROUTER_CACHE_TTL ?? env.AUTHENTICATION_METHODS_EDGE_CACHE_TTL,
    DEFAULT_AUTHENTICATION_METHODS_ROUTER_CACHE_TTL,
    0,
    MAX_AUTHENTICATION_METHODS_ROUTER_CACHE_TTL
  );
}

function getDefaultRouterCache(): AuthenticationMethodsRouterCache | null {
  const candidate = (
    globalThis as unknown as {
      caches?: { default?: AuthenticationMethodsRouterCache };
    }
  ).caches?.default;
  return candidate ?? null;
}

function getWaitUntilExecutionContext(
  c: Context<{ Bindings: Env }>
): WaitUntilExecutionContext | null {
  try {
    return (c as unknown as { executionCtx?: WaitUntilExecutionContext }).executionCtx ?? null;
  } catch {
    return null;
  }
}

function normalizeRouterCacheKeyPart(value: string | null | undefined, fallback: string): string {
  const normalized = value?.trim().toLowerCase();
  return normalized || fallback;
}

function resolveAuthenticationMethodsRouterTenantId(
  c: Context<{ Bindings: Env }>,
  serviceRequest: Request
): string | null {
  const serviceHost = serviceRequest.headers.get('Host') ?? new URL(serviceRequest.url).host;
  const hostResult = validateHostHeader(serviceHost, c.env);
  return hostResult.valid && hostResult.tenantId ? hostResult.tenantId : null;
}

function buildAuthenticationMethodsRouterCacheRequest(input: {
  tenantId: string;
  serviceRequest: Request;
  revision: string;
}): Request {
  const serviceUrl = new URL(input.serviceRequest.url);
  const url = new URL(
    `/cache/authentication-methods/v3/shape-${AUTHENTICATION_METHODS_RESPONSE_SHAPE_VERSION}`,
    AUTHENTICATION_METHODS_ROUTER_CACHE_KEY_ORIGIN
  );
  url.searchParams.set('tenant', input.tenantId);
  url.searchParams.set('host', normalizeRouterCacheKeyPart(serviceUrl.host, '__unknown_host__'));
  url.searchParams.set('path', serviceUrl.pathname);
  url.searchParams.set('query', serviceUrl.search);
  url.searchParams.set('revision', input.revision);
  return new Request(url.toString(), { method: 'GET' });
}

function hasExplicitCacheBypassHeader(request: Request): boolean {
  const cacheControl = request.headers.get('Cache-Control')?.toLowerCase() ?? '';
  const pragma = request.headers.get('Pragma')?.toLowerCase() ?? '';
  return (
    cacheControl.includes('no-cache') ||
    cacheControl.includes('no-store') ||
    pragma.includes('no-cache')
  );
}

function isAuthenticationMethodsRouterCacheEligible(request: Request): boolean {
  return (
    request.method === 'GET' &&
    !request.headers.has('Authorization') &&
    !hasExplicitCacheBypassHeader(request)
  );
}

function isCacheableAuthenticationMethodsResponse(response: Response): boolean {
  const contentType = response.headers.get('Content-Type')?.toLowerCase() ?? '';
  const cacheControl = response.headers.get('Cache-Control')?.toLowerCase() ?? '';
  return (
    response.status === 200 &&
    contentType.includes('application/json') &&
    !response.headers.has('Set-Cookie') &&
    !cacheControl.includes('no-store') &&
    !cacheControl.includes('private')
  );
}

function stripRequestScopedCacheHeaders(headers: Headers): void {
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Access-Control-Allow-Credentials');
  headers.delete('Access-Control-Expose-Headers');
  headers.delete('Access-Control-Allow-Methods');
  headers.delete('Access-Control-Allow-Headers');
  headers.delete('Access-Control-Max-Age');
  headers.delete('Vary');
  headers.delete('Server-Timing');
  headers.delete(DIAGNOSTIC_RESPONSE_SESSION_ID_HEADER);
  headers.delete(DOWNSTREAM_AUTHENTICATION_METHODS_CACHE_STATUS_HEADER);
}

function withAuthenticationMethodsRouterCacheStatus(
  response: Response,
  status: AuthenticationMethodsRouterCacheStatus
): Response {
  const headers = new Headers(response.headers);
  headers.set(AUTHENTICATION_METHODS_ROUTER_CACHE_STATUS_HEADER, status);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function finalizeAuthenticationMethodsRouterResponse(input: {
  c: Context<{ Bindings: Env }>;
  response: Response;
  diagnosticSessionId: string | null;
  totalStartedAt: number;
  spans: Record<string, number>;
  cacheStatus: AuthenticationMethodsRouterCacheStatus;
  tenantId: string | null;
  cacheEnabled: boolean;
}): Response {
  if (!input.diagnosticSessionId || !isDiagnosticTimingEnabled(input.c.env)) {
    return input.response;
  }

  input.spans.router_total = roundDiagnosticDurationMs(performance.now() - input.totalStartedAt);
  const headers = new Headers(input.response.headers);
  appendServerTimingHeader(headers, input.spans);
  headers.set('X-Authrim-Diagnostic-Session-Id', input.diagnosticSessionId);

  log.info('Router authentication methods diagnostics', {
    diagnosticSessionId: input.diagnosticSessionId,
    method: input.c.req.method,
    path: input.c.req.path,
    status: input.response.status,
    tenantId: input.tenantId ?? undefined,
    cacheStatus: input.cacheStatus,
    cacheEnabled: input.cacheEnabled,
    timingMs: input.spans,
  });

  return new Response(input.response.body, {
    status: input.response.status,
    statusText: input.response.statusText,
    headers,
  });
}

async function putAuthenticationMethodsRouterCache(
  c: Context<{ Bindings: Env }>,
  cache: AuthenticationMethodsRouterCache,
  request: Request,
  response: Response,
  cacheTTL: number
): Promise<void> {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${cacheTTL}`);
  headers.delete('Set-Cookie');
  stripRequestScopedCacheHeaders(headers);
  const cacheable = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  const put = cache.put(request, cacheable).catch((error) => {
    log.warn('Failed to store authentication methods router cache', {
      error: error instanceof Error ? error.message : 'unknown_error',
    });
  });
  const executionCtx = getWaitUntilExecutionContext(c);
  if (executionCtx) {
    executionCtx.waitUntil(put);
    return;
  }
  await put;
}

async function fetchAuthenticationMethodsWithRouterCache(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  const diagnosticSessionId = sanitizeDiagnosticSessionId(
    c.req.header(DIAGNOSTIC_SESSION_ID_HEADER)
  );
  const totalStartedAt = performance.now();
  const spans: Record<string, number> = {};

  const prepareStartedAt = performance.now();
  const serviceRequest = createServiceBindingRequest(c.req.raw);
  spans.router_prepare_request = roundDiagnosticDurationMs(performance.now() - prepareStartedAt);

  const cacheTTL = resolveAuthenticationMethodsRouterCacheTTL(c.env);
  const cache = cacheTTL > 0 ? getDefaultRouterCache() : null;
  const tenantId = resolveAuthenticationMethodsRouterTenantId(c, serviceRequest);
  const cacheEnabled =
    Boolean(cache) &&
    Boolean(c.env.SETTINGS) &&
    Boolean(tenantId) &&
    cacheTTL > 0 &&
    isAuthenticationMethodsRouterCacheEligible(c.req.raw);
  let cacheStatus: AuthenticationMethodsRouterCacheStatus = 'bypass';
  let cacheRequest: Request | null = null;

  if (cacheEnabled && cache && tenantId) {
    try {
      const revisionStartedAt = performance.now();
      const revision = await readAuthenticationMethodsCacheRevision(c.env, tenantId);
      spans.router_revision_read = roundDiagnosticDurationMs(performance.now() - revisionStartedAt);

      cacheRequest = buildAuthenticationMethodsRouterCacheRequest({
        tenantId,
        serviceRequest,
        revision,
      });

      const cacheStartedAt = performance.now();
      const cached = await cache.match(cacheRequest);
      spans.router_cache_match = roundDiagnosticDurationMs(performance.now() - cacheStartedAt);

      if (cached) {
        cacheStatus = 'hit';
        const response = withAuthenticationMethodsRouterCacheStatus(cached, cacheStatus);
        return finalizeAuthenticationMethodsRouterResponse({
          c,
          response,
          diagnosticSessionId,
          totalStartedAt,
          spans,
          cacheStatus,
          tenantId,
          cacheEnabled: true,
        });
      }

      cacheStatus = 'miss';
    } catch (error) {
      cacheRequest = null;
      cacheStatus = 'bypass';
      log.warn('Authentication methods router cache lookup failed', {
        error: error instanceof Error ? error.message : 'unknown_error',
      });
    }
  }

  const fetchStartedAt = performance.now();
  const upstreamResponse = await c.env.OP_MANAGEMENT.fetch(serviceRequest);
  spans.router_service_fetch = roundDiagnosticDurationMs(performance.now() - fetchStartedAt);

  if (cache && cacheRequest && cacheStatus === 'miss') {
    if (isCacheableAuthenticationMethodsResponse(upstreamResponse)) {
      const putStartedAt = performance.now();
      await putAuthenticationMethodsRouterCache(
        c,
        cache,
        cacheRequest,
        upstreamResponse.clone(),
        cacheTTL
      );
      spans.router_cache_put = roundDiagnosticDurationMs(performance.now() - putStartedAt);
    } else {
      cacheStatus = 'bypass';
    }
  }

  const response = withAuthenticationMethodsRouterCacheStatus(upstreamResponse, cacheStatus);
  return finalizeAuthenticationMethodsRouterResponse({
    c,
    response,
    diagnosticSessionId,
    totalStartedAt,
    spans,
    cacheStatus,
    tenantId,
    cacheEnabled,
  });
}

type FormBearerTokenInspection = 'absent' | 'present' | 'too_large';

function resolveFormBodyMaxBytes(env: Env, path: string): number {
  const uploadLimit = ROUTER_FORM_BODY_UPLOAD_PATH_MAX_BYTES[path];
  if (uploadLimit !== undefined) {
    return uploadLimit;
  }
  return readBoundedIntegerEnvValue(
    env.ROUTER_FORM_BODY_MAX_BYTES,
    DEFAULT_ROUTER_FORM_BODY_MAX_BYTES,
    MIN_ROUTER_FORM_BODY_MAX_BYTES,
    MAX_ROUTER_FORM_BODY_MAX_BYTES
  );
}

function discardRequestBody(request: Request): void {
  try {
    void request.body?.cancel().catch(() => {});
  } catch {
    // The body may already be locked or released; there is nothing left to free.
  }
}

/**
 * Looks for an `access_token` field in a form body without reading much more than the limit.
 *
 * The inspection reads a clone, so the original request keeps its body for the downstream
 * worker. The body is parsed with `Response.formData()` and the request's own Content-Type
 * header, the same parser and media type handling the downstream worker uses, so a crafted
 * Content-Type cannot make the router and the downstream read the body differently. The
 * decision to inspect uses the same loose `includes()` match the downstream workers use, so it
 * never skips a body they would treat as a form.
 *
 * Bytes are counted as they arrive (Content-Length is only an early hint) and the stream is
 * cancelled once the limit is crossed. What is held is the limit plus the chunk that crossed
 * it plus any chunks the stream had already prefetched (a few chunks, tens of KiB), and the
 * clone's tee keeps a copy of the same bytes for the original branch. A body over the limit is
 * never passed on.
 */
async function inspectFormBodyForBearerToken(
  request: Request,
  maxBytes: number
): Promise<FormBearerTokenInspection> {
  const contentTypeHeader = request.headers.get('Content-Type') ?? '';
  const contentType = contentTypeHeader.toLowerCase();
  if (
    !contentType.includes('application/x-www-form-urlencoded') &&
    !contentType.includes('multipart/form-data')
  ) {
    return 'absent';
  }

  const inspected = request.clone();
  try {
    const bytes = await readRequestBytesWithLimit(inspected, maxBytes);
    const formData = await new Response(bytes, {
      headers: { 'Content-Type': contentTypeHeader },
    }).formData();
    return formData.has('access_token') ? 'present' : 'absent';
  } catch (error) {
    if (error instanceof BodyLimitExceededError) {
      discardRequestBody(inspected);
      discardRequestBody(request);
      return 'too_large';
    }
    // Unparseable or interrupted bodies are left to the downstream parser, which sees the
    // same bytes and fails the same way.
    return 'absent';
  }
}

function getConfiguredUrlHostname(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

interface TenantHostBinding {
  resolveTenantForHost(host: string): Promise<{ tenantId: string | null }>;
  isRegisteredClientOrigin?: (tenantId: string, origin: string) => Promise<boolean>;
}

const rpOriginChecks = new WeakMap<Request, Map<string, Promise<boolean>>>();
async function registeredRpOrigin(c: Context<{ Bindings: Env }>, origin: string): Promise<boolean> {
  const binding = c.env.TENANT_HOST;
  if (
    !isRpBrowserEndpoint(c.req.path) ||
    !isWebOrigin(origin) ||
    !binding?.isRegisteredClientOrigin
  )
    return false;
  let checks = rpOriginChecks.get(c.req.raw);
  if (!checks) {
    checks = new Map();
    rpOriginChecks.set(c.req.raw, checks);
  }
  let answer = checks.get(origin);
  if (!answer) {
    answer = (async () => {
      const tenantId = await getRequestTenantId(c);
      if (!tenantId) return false;
      return (await binding.isRegisteredClientOrigin?.(tenantId, origin)) === true;
    })().catch(() => false);
    checks.set(origin, answer);
  }
  return answer;
}

/** Custom domain -> tenant answers from TENANT_HOST, per isolate. */
const vanityHostTenantCache = new Map<string, { tenantId: string | null; expiresAt: number }>();
const VANITY_HOST_TENANT_CACHE_TTL_MS = 60_000;
const VANITY_HOST_NO_TENANT_CACHE_TTL_MS = 30_000;
const VANITY_HOST_TENANT_CACHE_MAX_ENTRIES = 1_000;

/**
 * The tenant whose settings apply to this request: from the host name (tenant subdomain or the
 * primary tenant), or, in multi-tenant mode on a host outside BASE_DOMAIN, the tenant that owns
 * that custom domain (asked of ar-discovery).
 *
 * Null for a custom domain no tenant owns, or one that could not be resolved: host-scoped
 * features then stay off instead of applying another tenant's settings. The configured UI hosts
 * and deployments without TENANT_HOST keep the default tenant, as before.
 */
/** One answer per request: the account page and service site checks both ask. */
const requestTenantIds = new WeakMap<Request, Promise<string | null>>();

function getRequestTenantId(c: Context<{ Bindings: Env }>): Promise<string | null> {
  let tenantId = requestTenantIds.get(c.req.raw);
  if (!tenantId) {
    tenantId = resolveRequestTenantId(c);
    requestTenantIds.set(c.req.raw, tenantId);
  }
  return tenantId;
}

async function resolveRequestTenantId(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const host = c.req.header('Host');
  const hostResult = validateHostHeader(host, c.env);
  if (hostResult.valid && hostResult.tenantId) return hostResult.tenantId;

  const defaultTenantId = getDefaultTenantId(c.env);
  const baseDomain = c.env.BASE_DOMAIN?.toLowerCase();
  const hostname = (host ?? new URL(c.req.url).host).split(':')[0]?.trim().toLowerCase();
  if (
    !baseDomain ||
    !hostname ||
    hostname === baseDomain ||
    hostname.endsWith(`.${baseDomain}`) ||
    !c.env.TENANT_HOST ||
    isConfiguredUiHostname(c.env, hostname)
  ) {
    return defaultTenantId;
  }

  const now = Date.now();
  const cached = vanityHostTenantCache.get(hostname);
  if (cached && cached.expiresAt > now) return cached.tenantId;

  let tenantId: string | null;
  try {
    const result = await c.env.TENANT_HOST.resolveTenantForHost(hostname);
    tenantId =
      typeof result?.tenantId === 'string' && isValidTenantIdentifier(result.tenantId)
        ? result.tenantId
        : null;
  } catch (error) {
    // Not cached: the next request asks again.
    log.warn('Failed to resolve tenant for custom domain', { hostname, error: String(error) });
    return null;
  }
  if (vanityHostTenantCache.size >= VANITY_HOST_TENANT_CACHE_MAX_ENTRIES) {
    vanityHostTenantCache.clear();
  }
  vanityHostTenantCache.set(hostname, {
    tenantId,
    expiresAt:
      now + (tenantId ? VANITY_HOST_TENANT_CACHE_TTL_MS : VANITY_HOST_NO_TENANT_CACHE_TTL_MS),
  });
  return tenantId;
}

/** The configured public Login UI / Admin UI hosts, which belong to the deployment. */
function isConfiguredUiHostname(env: Env, hostname: string): boolean {
  return [env.LOGIN_UI_URL, env.ADMIN_UI_URL].some(
    (url) => getConfiguredUrlHostname(url) === hostname
  );
}

function hasCookie(request: Request, cookieName: string): boolean {
  const cookie = request.headers.get('Cookie');
  if (!cookie) {
    return false;
  }
  return cookie
    .split(';')
    .some((part) => part.trim().toLowerCase().startsWith(`${cookieName.toLowerCase()}=`));
}

function isBaseDomainTenantHost(env: Env, requestHost: string): boolean {
  const baseDomain = env.BASE_DOMAIN?.toLowerCase();
  if (!baseDomain) {
    return false;
  }
  return requestHost.endsWith(`.${baseDomain}`) && requestHost !== baseDomain;
}

function getServiceSiteBinding(env: Env): Fetcher | undefined {
  const bindingName = env.SERVICE_SITE_BINDING?.trim() || 'SERVICE_SITE';
  const candidate = (env as unknown as Record<string, unknown>)[bindingName];
  return candidate && typeof (candidate as { fetch?: unknown }).fetch === 'function'
    ? (candidate as Fetcher)
    : undefined;
}

function parseSettingsRecord(raw: string | null): Record<string, unknown> {
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function resolveAccountPageSettings(c: Context<{ Bindings: Env }>) {
  const tenantId = await getRequestTenantId(c);
  if (tenantId === null) {
    // A custom domain no tenant owns (or that could not be resolved): no account page here.
    return {
      enabled: false,
      path: SELF_SERVICE_DEFAULTS['self-service.account_page_path'],
      expiresAt: 0,
    };
  }
  const cached = accountPageSettingsCache.get(tenantId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const kv = c.env.SETTINGS ?? c.env.AUTHRIM_CONFIG;
  const raw = kv
    ? await kv.get(`settings:tenant:${tenantId}:self-service`).catch(() => null)
    : null;
  const record = parseSettingsRecord(raw);
  const configuredPath = record['self-service.account_page_path'];
  const accountPath = validateAccountPagePath(configuredPath)
    ? configuredPath.trim() // validateAccountPagePath trims before validating; store the same value
    : SELF_SERVICE_DEFAULTS['self-service.account_page_path'];
  const settings = {
    enabled:
      typeof record['self-service.account_page_enabled'] === 'boolean'
        ? record['self-service.account_page_enabled']
        : SELF_SERVICE_DEFAULTS['self-service.account_page_enabled'],
    path: accountPath,
    expiresAt: Date.now() + ACCOUNT_PAGE_SETTINGS_CACHE_TTL_MS,
  };
  accountPageSettingsCache.set(tenantId, settings);
  return settings;
}

async function resolveServiceSiteFallbackSettings(c: Context<{ Bindings: Env }>) {
  const tenantId = await getRequestTenantId(c);
  if (tenantId === null) return { enabled: false, expiresAt: 0 };
  const cached = serviceSiteSettingsCache.get(tenantId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const kv = c.env.SETTINGS ?? c.env.AUTHRIM_CONFIG;
  const raw = kv
    ? await kv.get(`settings:tenant:${tenantId}:service-site`).catch(() => null)
    : null;
  const record = parseSettingsRecord(raw);
  const settings = {
    enabled: record['service-site.fallback_enabled'] === true,
    expiresAt: Date.now() + SERVICE_SITE_SETTINGS_CACHE_TTL_MS,
  };
  serviceSiteSettingsCache.set(tenantId, settings);
  return settings;
}

function getAccountPageInternalPath(requestPath: string, accountPagePath: string): string | null {
  if (requestPath !== accountPagePath && !requestPath.startsWith(`${accountPagePath}/`)) {
    return null;
  }
  const suffix = requestPath.slice(accountPagePath.length);
  return `${ACCOUNT_PAGE_INTERNAL_PATH}${suffix}`;
}

/**
 * Proxy request to a UI Worker.
 * Maintains all headers, query params, and body.
 * Rewrites a same-origin Origin/Referer to match the UI Worker target so that
 * SvelteKit CSRF protection (which compares Origin vs event.url.origin)
 * does not reject proxied state-changing requests; cross-origin ones stay as sent.
 */
async function proxyToUiWorker(
  request: Request,
  baseUrl: string,
  path: string,
  serviceBinding?: Fetcher,
  sharedLoginHost = false,
  loginUiEdge?: LoginUiEdgeBinding
): Promise<Response> {
  if (!/^\/(?!\/)[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*$/u.test(path)) {
    return Response.json(
      {
        error: 'invalid_request',
        message: 'Invalid UI proxy path',
      },
      { status: 400 }
    );
  }

  const targetUrl = new URL(baseUrl);
  // Treat the validated request path strictly as a pathname so the configured UI host is fixed.
  targetUrl.pathname = path;
  targetUrl.search = new URL(request.url).search;

  const headers = new Headers(request.headers);
  headers.set('X-Authrim-Original-Host', new URL(request.url).host);
  headers.delete('X-Authrim-Shared-Login-Host');
  headers.delete(LOGIN_UI_EDGE_CONTEXT_HEADER);
  if (sharedLoginHost) headers.set('X-Authrim-Shared-Login-Host', 'true');
  const targetOrigin = targetUrl.origin;

  // Rewrite a same-origin Origin/Referer to the UI's origin so the UI's same-origin checks see
  // what the browser saw. A cross-origin one is passed unchanged: rewriting it would turn a
  // cross-site request into a same-origin one for the UI (and for the backends it calls).
  const publicOrigin = new URL(request.url).origin;
  const browserOrigin = headerOrigin(headers.get('origin'));
  if (headers.has('origin') && browserOrigin === publicOrigin) {
    headers.set('origin', targetOrigin);
  } else if (browserOrigin !== null && browserOrigin === targetOrigin) {
    // A page on the UI's own origin posting through the Router is cross-origin here, but would
    // look same-origin to the UI: pass it as an opaque origin instead.
    headers.set('origin', 'null');
  }
  const refererValue = headers.get('referer');
  if (refererValue !== null && headerOrigin(refererValue) === publicOrigin) {
    const referer = new URL(refererValue);
    referer.host = targetUrl.host;
    referer.protocol = targetUrl.protocol;
    headers.set('referer', referer.toString());
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;

  const proxyRequest = new Request(targetUrl.toString(), {
    method: request.method,
    headers,
    body: request.body,
    ...(hasBody ? { duplex: 'half' as const } : {}),
    redirect: 'manual',
  });

  // The edge context is computed from the request as the browser sent it, before the rewrite.
  if (loginUiEdge && (await loginUiEdgeAvailable(loginUiEdge))) {
    try {
      return await loginUiEdge.handle(proxyRequest, buildLoginUiEdgeContext(request));
    } catch (error) {
      // The entrypoint failed (a rollback to a Login UI without it, or a failed call): ask again
      // on the next request. Only a GET or HEAD is sent again, the plain way: any other request
      // may have been carried out before the call failed.
      forgetLoginUiEdge(loginUiEdge);
      if (request.method !== 'GET' && request.method !== 'HEAD') throw error;
      const retry = new Request(targetUrl.toString(), {
        method: request.method,
        headers,
        redirect: 'manual',
      });
      return serviceBinding ? serviceBinding.fetch(retry) : fetch(retry);
    }
  }
  return serviceBinding ? serviceBinding.fetch(proxyRequest) : fetch(proxyRequest);
}

/** Proxy a request to the Login UI, through its edge entrypoint when that is bound. */
function proxyToLoginUi(
  env: Env,
  request: Request,
  baseUrl: string,
  path: string,
  sharedLoginHost = false
): Promise<Response> {
  return proxyToUiWorker(
    request,
    baseUrl,
    path,
    env.LOGIN_UI_WORKER,
    sharedLoginHost,
    env.LOGIN_UI_EDGE
  );
}

// Create Hono app with Cloudflare Workers types
const app = new Hono<{ Bindings: Env }>();

function isLoopbackHost(hostname: string): boolean {
  // URL.hostname keeps the brackets of an IPv6 literal ('[::1]'); accept both spellings.
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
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

function notFoundResponse(): Response {
  return Response.json(
    {
      error: 'not_found',
      message: 'The requested resource was not found',
    },
    { status: 404 }
  );
}

// Middleware
app.use('*', redirectExternalHttpToHttps);
// Access log without the bearer secrets some paths carry (confirmation codes, offer codes).
app.use('*', logger(redactingAccessLogPrinter));

app.use('*', async (c, next) => {
  const loginUiHost = getConfiguredUrlHostname(c.env.LOGIN_UI_URL);
  const requestHost = new URL(c.req.url).hostname.toLowerCase();
  if (
    c.env.ENABLE_LOGIN_UI_PROXY === 'true' &&
    c.env.AR_LOGIN_UI_URL &&
    isDedicatedLoginUiHostMode(c.env) &&
    loginUiHost &&
    requestHost === loginUiHost &&
    !isLoginUiBackendProxyRequest(c.req.raw)
  ) {
    return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, c.req.path, true);
  }

  return next();
});

// Public Login UI images may be shown by other origins (the admin console served apart from the
// API, vanity domains). Registered before the security headers so it has the last word on CORP.
app.use('/api/assets/*', publicLoginUiAssetResourcePolicy());

// Enhanced security headers
// Skip for /authorize endpoint to allow form_post response mode with nonce-based CSP
// Skip for /session/check to allow iframe embedding (OIDC Session Management)
// Skip for /logout to allow frontchannel logout iframes (OIDC Front-Channel Logout 1.0)
app.use('*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  // Skip secure headers for /authorize (handled by op-auth worker with nonce-based CSP)
  // Skip for /session/check endpoint (OIDC Session Management iframe needs custom headers)
  // Skip for /logout endpoint (OIDC Front-Channel Logout needs to embed iframes)
  // Skip for /logged-out (a Login UI page when the Login UI path proxy is enabled)
  // Skip for /admin-init-setup (needs unpkg.com CDN for WebAuthn library)
  // Skip for /api/ciba/test (development test page with inline scripts/styles)
  // Skip for UI proxy paths (SvelteKit uses inline styles/scripts and CDN fonts)
  const path = c.req.path;
  if (
    path === '/authorize' ||
    path.startsWith('/authorize/') ||
    path === '/oauth/admin-agent/authorize' ||
    path === '/session/check' ||
    path === '/logout' ||
    path.endsWith('/frontchannel-logout') ||
    path === '/logged-out' ||
    path === '/logout-complete' ||
    path.startsWith('/admin-init-setup') ||
    path === '/api/ciba/test' ||
    path.startsWith('/saml/') ||
    isGakuNinShibbolethSAML2IdPPath(path) ||
    // UI proxy paths - UI Workers handle their own headers
    path.startsWith('/setup') ||
    path.startsWith('/admin') ||
    path.startsWith('/discover') ||
    path.startsWith('/invite') ||
    path.startsWith('/login') ||
    path.startsWith('/signup') ||
    path.startsWith('/consent') ||
    path.startsWith('/device') ||
    path.startsWith('/ciba') ||
    path.startsWith('/reauth') ||
    path.startsWith('/verify-email-code') ||
    path.startsWith('/error') ||
    path.startsWith('/api/set-language') ||
    path.startsWith('/callback') ||
    path.startsWith('/statements/') ||
    path === '/enroll' ||
    path.startsWith('/enroll/') ||
    path.startsWith(`${LOGIN_UI_ASSET_PREFIX}/`) || // Login UI SvelteKit static assets
    path.startsWith(`${ADMIN_UI_ASSET_PREFIX}/`) || // Admin UI SvelteKit static assets
    path === '/' // Root path for Login UI (external auth callbacks)
  ) {
    return next();
  }

  if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
    const accountPageSettings = await resolveAccountPageSettings(c);
    if (
      accountPageSettings.enabled &&
      getAccountPageInternalPath(path, accountPageSettings.path) !== null
    ) {
      return next();
    }
  }

  return secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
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
    referrerPolicy: 'strict-origin-when-cross-origin',
  })(c, next);
});

/**
 * CORS configuration with dynamic origin validation
 *
 * Configuration priority:
 * 1. KV (tenant.allowed_origins) - Dynamic configuration from Admin UI
 * 2. Environment variable (ALLOWED_ORIGINS) - Deploy-time fallback
 * 3. Default (empty) - Allow all without credentials
 *
 * Security considerations:
 * - Per CORS spec, when credentials: true, origin cannot be '*'
 * - If ALLOWED_ORIGINS is set, validates against whitelist with credentials enabled
 * - If not set, uses '*' with credentials disabled (safe default for public APIs)
 * - Supports wildcards (e.g., https://*.example.com)
 */
app.use('*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  // MCP Streamable HTTP owns its stricter Origin/CORS contract in ar-agent-access.
  if (c.req.path === '/mcp') return next();
  let allowedOriginsStr: string | null = null;

  // 1. Try to get from KV (tenant-aware settings)
  if (c.env.AUTHRIM_CONFIG) {
    try {
      // Resolve tenant from Host header for multi-tenant CORS settings
      const hostResult = validateHostHeader(c.req.header('Host'), c.env);
      const tenantId =
        hostResult.valid && hostResult.tenantId ? hostResult.tenantId : getDefaultTenantId(c.env);

      // SETTINGS holds what the Settings API saves; AUTHRIM_CONFIG only the copy written when
      // the tenant was created, which later edits do not update.
      const kvData =
        (await c.env.SETTINGS?.get(`settings:tenant:${tenantId}:tenant`)) ??
        (await c.env.AUTHRIM_CONFIG.get(`settings:tenant:${tenantId}:tenant`));
      if (kvData) {
        const parsed = JSON.parse(kvData) as Record<string, unknown>;
        const kvValue = parsed['tenant.allowed_origins'];
        if (typeof kvValue === 'string' && kvValue.length > 0) {
          allowedOriginsStr = kvValue;
        }
      }
    } catch {
      // KV read error - continue with env fallback
      // fail-safe: don't block requests due to KV issues
    }
  }

  // 2. Fallback to environment variable
  if (!allowedOriginsStr && c.env.ALLOWED_ORIGINS) {
    allowedOriginsStr = c.env.ALLOWED_ORIGINS;
  }

  // 3. Parse allowed origins (supports wildcards)
  const allowedOrigins = allowedOriginsStr ? parseAllowedOrigins(allowedOriginsStr) : null;

  // Determine if credentials should be allowed
  // Only allow credentials when specific origins are configured
  const origin = c.req.header('Origin') ?? '';
  const registered =
    !(allowedOrigins && isAllowedOrigin(origin, allowedOrigins)) &&
    (await registeredRpOrigin(c, origin));
  const allowCredentials = registered || (!!allowedOrigins && allowedOrigins.length > 0);

  // Origin validation function (supports wildcards)
  const validateOrigin = (origin: string): string | undefined | null => {
    if (registered) return origin;
    if (!allowedOrigins || allowedOrigins.length === 0) {
      // No whitelist configured: allow all origins but without credentials
      return origin;
    }
    // Check against whitelist with wildcard support
    if (isAllowedOrigin(origin, allowedOrigins)) {
      return origin;
    }
    // Origin not in whitelist
    return null;
  };

  const result = await cors({
    origin: validateOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'DPoP',
      'If-Match',
      'If-None-Match',
      'X-Tenant-Id',
      'X-Diagnostic-Session-Id',
      'X-Authrim-Human-Verification-Action',
      // The Flow interaction a sign-in attempt belongs to (its failures are recorded with it).
      'X-Authrim-Interaction-Id',
      'X-Authrim-Flow-Authorization',
      'Idempotency-Key',
      'Authrim-Step-Up-Receipt',
    ],
    exposeHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'ETag',
      'Location',
      // The server's clock, which the console sets its countdowns by (an approval's time left).
      'Date',
      // Log list coverage and read-cost headers (ar-management). Without these the
      // Admin UI cannot read them from a cross-origin response.
      'X-Authrim-Log-Consistency',
      'X-Authrim-Log-Pending-Deliveries',
      'X-Authrim-Log-Complete',
      'X-Authrim-Log-Read-Rounds',
      'X-Authrim-Log-Read-Requests',
      'X-Authrim-Log-Read-Bytes',
      'X-Authrim-Log-Read-Files-Total',
      'X-Authrim-Log-Read-Files-Read',
      'X-Authrim-Log-Read-Files-Skipped',
      'X-Authrim-Log-Read-Files-Dictionary-Skipped',
      'X-Authrim-Log-Read-Dictionary-Fallbacks',
      'X-Authrim-Log-Read-Summary-Cache-Hits',
      'X-Authrim-Log-Read-Summary-Lane-Ms',
      'X-Authrim-Log-Read-Dictionary-Lane-Ms',
    ],
    maxAge: 86400,
    credentials: allowCredentials,
  })(c, next);

  // Backend Workers may return their own credentialed CORS header. When this
  // router has no explicit origin allowlist, strip it after downstream handling
  // so reflecting a public Origin can never become credentialed CORS.
  if (registered || (allowedOrigins && allowedOrigins.length > 0)) {
    const origin = c.req.header('Origin');
    const accepted = origin && validateOrigin(origin);
    if (accepted) {
      c.res.headers.set('Access-Control-Allow-Origin', accepted);
      c.res.headers.set('Access-Control-Allow-Credentials', 'true');
    } else {
      c.res.headers.delete('Access-Control-Allow-Origin');
      c.res.headers.delete('Access-Control-Allow-Credentials');
    }
  } else if (!allowCredentials) {
    c.res.headers.delete('Access-Control-Allow-Credentials');
  }
  return result;
});

app.use('*', async (c, next) => {
  if (!isBearerTokenCanonicalPath(c.req.path)) {
    return next();
  }

  // Canonical Authrim endpoints only accept bearer tokens via Authorization headers.
  // Query/form token transport is deferred to explicit outbound legacy adapters, not inbound APIs.
  const url = new URL(c.req.url);
  if (url.searchParams.has('access_token')) {
    return bearerTokenTransportError();
  }
  // The Check API (its WebSocket subscription included) takes credentials in the Authorization
  // header only: the older `?token=` form would put a credential in URLs and logs.
  if (matchesPathGroup(c.req.path, '/api/check') && url.searchParams.has('token')) {
    return bearerTokenTransportError();
  }

  const formInspection = await inspectFormBodyForBearerToken(
    c.req.raw,
    resolveFormBodyMaxBytes(c.env, c.req.path)
  );
  if (formInspection === 'present') {
    return bearerTokenTransportError();
  }
  if (formInspection === 'too_large') {
    return formBodyTooLargeError();
  }

  return next();
});

function isExternalProviderProtocolPost(method: string, pathname: string): boolean {
  if (method !== 'POST') return false;
  return /^\/(?:api|auth)\/external\/[^/]+\/(?:callback|backchannel-logout|data-deletion|deauthorize)$/.test(
    pathname
  );
}

// CSRF protection (defense-in-depth at the router level)
// Validates Origin/Referer on state-changing requests before forwarding to workers.
// Each worker also has its own CSRF protection for additional security.
// Excluded paths: server-to-server OAuth protocol endpoints that use client credentials,
// not cookies, and may be called from server environments without Origin headers.
app.use(
  '*',
  csrfProtectionMiddleware({
    isAdditionalAllowedOrigin: (c, origin) =>
      registeredRpOrigin(c as unknown as Context<{ Bindings: Env }>, origin),
    excludePaths: [
      '/authorize', // OAuth authorization endpoint (form_post from login UI or RP redirects)
      '/token', // OAuth token endpoint (client_secret auth)
      '/par', // Pushed Authorization Request (client auth)
      '/oauth/admin-agent/par', // Dedicated Agent PAR (client auth)
      '/oauth/admin-agent/token', // Dedicated Agent token endpoint (client auth)
      '/oauth/admin-agent/delegation', // Mode B machine delegation (DPoP-bound machine auth)
      '/mcp', // MCP Streamable HTTP (Bearer/DPoP, Origin validated by the owner Worker)
      '/introspect', // Token introspection (client auth)
      '/revoke', // Token revocation (client auth)
      '/register', // Dynamic Client Registration (initial access token)
      '/clients', // RFC 7592 client configuration endpoints (registration_access_token)
      '/userinfo', // UserInfo endpoint (Bearer token auth, not cookies)
      '/api/check', // Check API (Bearer API key or access token, never cookies)
      '/logout/backchannel', // Back-channel logout (RP server-to-server)
      '/device_authorization', // Device flow (client auth)
      '/device', // Device verification page (form submission, CSRF handled by device code)
      '/bc-authorize', // CIBA (client auth)
      // Short-lived capability-authenticated OIDF automation endpoint. Keep the regular
      // browser/user CIBA approval routes behind CSRF validation.
      '/api/ciba/conformance-action',
      '/api/auth/discovery', // Public discovery + discovery-grant endpoints used by Login UI server-side fetches
      '/auth/step-up', // Step-up orchestration (Bearer/receipt/idempotency-key based)
      '/me', // Self-service API (Bearer token auth, not cookie CSRF)
      '/api/admin-init-setup', // Initial admin setup has its own CSRF token + origin validation
      '/vci', // OpenID4VCI endpoints (bearer/proof-based, not cookie CSRF)
      '/vp', // OpenID4VP endpoints (protocol callbacks)
      '/did', // DID resolution endpoints (read-only protocol API)
      '/scim/v2', // SCIM provisioning (Bearer token)
      '/api/internal', // Internal API (Bearer token)
      '/saml', // SAML endpoints (XML-based protocol, not browser fetch)
      '/api/admin/saml', // SAML admin APIs are served by the SAML worker
      '/.well-known', // Discovery endpoints (read-only, GET only)
      '/jwks.json', // JWKS endpoint (read-only)
    ],
    // OIDC response_mode=form_post originates at the external OP, not at an
    // Authrim UI origin. The callback validates a one-time, browser-bound state
    // value. Back-channel logout independently validates its signed logout token.
    // Keep link, unlink, handoff, and Admin mutations behind normal CSRF checks.
    excludeRequest: (request) => {
      const pathname = new URL(request.url).pathname;
      return (
        (request.method === 'POST' && pathname === '/oauth/admin-agent/register') ||
        isExternalProviderProtocolPost(request.method, pathname)
      );
    },
  })
);

// Health check endpoints
app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'authrim-router',
    timestamp: new Date().toISOString(),
  });
});

// Initial setup acceleration is authenticated and state-gated by Control. Router only preserves
// the proof-bearing request across the private service binding; Control remains the authority.
app.post('/api/internal/control/bootstrap/advance', async (c) => {
  return c.env.OP_CONTROL.fetch(createServiceBindingRequest(c.req.raw));
});

// Kubernetes health probes (router has no DB/KV, just routes to other services)
app.get('/health/live', (c) => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

app.get('/health/ready', (c) => {
  return c.json({
    status: 'ready',
    checks: {},
    timestamp: new Date().toISOString(),
  });
});

/**
 * VC well-known endpoints - Route to OP_VC worker when enabled
 */
app.get('/.well-known/openid-credential-issuer', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

app.get('/.well-known/openid-credential-verifier', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

/**
 * SD-JWT VC issuer key metadata and the RFC 8414 metadata of the VCI authorization server
 * (issuer `<origin>/vci`, so the well-known suffix is `/vci`). Registered before the
 * `/.well-known/*` catch-all so the suffixless oauth-authorization-server stays on OP_DISCOVERY.
 */
app.get('/.well-known/jwt-vc-issuer', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

app.get('/.well-known/oauth-authorization-server/vci', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

app.get('/.well-known/did.json', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

/**
 * W3C passkey endpoints: OP_DISCOVERY builds the response, but both URLs point at the account
 * page, which only this Worker serves. Not published (404) unless the account page is served on
 * this host: the Login UI path proxy is on and the tenant's account page is enabled.
 */
app.get('/.well-known/passkey-endpoints', async (c) => {
  // Not cached: a 404 here must not outlive turning the account page or the proxy on.
  const notPublished = () => {
    const response = notFoundResponse();
    response.headers.set('Cache-Control', 'no-store');
    return response;
  };
  if (!isLoginUiPathProxyEnabled(c.env) || !c.env.AR_LOGIN_UI_URL) {
    return notPublished();
  }
  const accountPage = await resolveAccountPageSettings(c);
  if (!accountPage.enabled) {
    return notPublished();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_DISCOVERY.fetch(request);
});

/**
 * Discovery endpoints - Route to OP_DISCOVERY worker
 * - /.well-known/openid-configuration
 * - /.well-known/oauth-authorization-server
 * - /.well-known/jwks.json
 * - /.well-known/webfinger
 */
app.get('/.well-known/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_DISCOVERY.fetch(request);
});

/** MCP Streamable HTTP endpoint. Its owner Worker enforces Origin, version, and token admission. */
app.all('/mcp', async (c) => {
  if (!c.env.OP_AGENT_ACCESS) return notFoundResponse();
  const request = createServiceBindingRequest(c.req.raw);
  const response = await c.env.OP_AGENT_ACCESS.fetch(request);
  // Service Binding responses can carry an immutable header guard. Hono's outer
  // security middleware adds response headers after the route returns, so keep
  // the body stream and copy the response metadata onto a mutable Response.
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
});

/**
 * Authorization endpoints - Route to OP_AUTH worker
 * - /authorize (GET/POST)
 * - /par (POST) - Pushed Authorization Request
 */
app.all('/authorize/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/authorize', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/authorize', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

// PAR endpoint (RFC 9126)
app.post('/par', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/par', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

// Dedicated Admin Agent OAuth authorization and PAR endpoints.
app.get('/oauth/admin-agent/authorize', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/oauth/admin-agent/authorize', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/oauth/admin-agent/login-handoff/consume', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/oauth/admin-agent/par', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/oauth/admin-agent/register', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * Token endpoint - Route to OP_TOKEN worker
 * - /token (POST)
 */
app.post('/token', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_TOKEN.fetch(request);
});

app.post('/oauth/admin-agent/token', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_TOKEN.fetch(request);
});

app.post('/oauth/admin-agent/delegation', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_TOKEN.fetch(request);
});

/**
 * UserInfo endpoint - Route to OP_USERINFO worker
 * - /userinfo (GET/POST)
 */
app.get('/userinfo', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_USERINFO.fetch(request);
});

app.post('/userinfo', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_USERINFO.fetch(request);
});

app.get('/api/protected/fapi-resource', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_USERINFO.fetch(request);
});

app.all('/api/protected/customer-profiles/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_USERINFO.fetch(request);
});

/**
 * Check API - Route to POLICY_SERVICE (ar-policy)
 * - POST /api/check, POST /api/check/batch: permission checks (server contract with a chk_ API
 *   key, self contract with an end-user access token; ar-policy decides which)
 * - GET /api/check/subscribe: permission-change WebSocket (server credentials, in the
 *   Authorization header; `?token=` is refused here)
 * - PUT / DELETE /api/check/resources/:type/:id, POST /api/check/resources/batch: the resource
 *   registry self-contract checks resolve from (a chk_ API key allowed `resources`)
 *
 * Bearer-authenticated, never cookie-authenticated: excluded from the router's CSRF check, and the
 * token is accepted only in the Authorization header (no access_token query or form field). The
 * public URL is the tenant's issuer host: ar-policy binds an access token to that host's tenant.
 */
async function forwardToPolicyService(c: Context<{ Bindings: Env }>): Promise<Response> {
  if (!c.env.POLICY_SERVICE) return notFoundResponse();
  const response = await c.env.POLICY_SERVICE.fetch(createServiceBindingRequest(c.req.raw));
  // Service Binding responses can carry an immutable header guard, and the router's security
  // header middleware sets headers after the route returns: copy the metadata onto a mutable
  // Response (keeping a WebSocket upgrade's socket).
  const webSocket = response.webSocket;
  if (response.status === 101 && webSocket) {
    return new Response(null, {
      status: 101,
      statusText: response.statusText,
      headers: new Headers(response.headers),
      webSocket,
    });
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
}

app.post('/api/check', (c) => forwardToPolicyService(c));
app.post('/api/check/batch', (c) => forwardToPolicyService(c));
app.get('/api/check/subscribe', (c) => forwardToPolicyService(c));
// The resource registry of self-contract checks (a chk_ API key with the `resources` operation)
app.put('/api/check/resources/:type/:id', (c) => forwardToPolicyService(c));
app.delete('/api/check/resources/:type/:id', (c) => forwardToPolicyService(c));
app.post('/api/check/resources/batch', (c) => forwardToPolicyService(c));

/**
 * Direct Authentication API v1 - Route to OP_AUTH worker
 * BetterAuth-style API for custom login pages
 * - /api/v1/auth/direct/passkey/login/start - Start passkey login
 * - /api/v1/auth/direct/passkey/login/finish - Finish passkey login
 * - /api/v1/auth/direct/passkey/signup/start - Start passkey signup
 * - /api/v1/auth/direct/passkey/signup/finish - Finish passkey signup
 * - /api/v1/auth/direct/passkey/register/start - Start passkey registration (requires auth)
 * - /api/v1/auth/direct/passkey/register/finish - Finish passkey registration (requires auth)
 * - /api/v1/auth/direct/email-code/send - Send email verification code
 * - /api/v1/auth/direct/email-code/verify - Verify email code
 * - /api/v1/auth/direct/token - Exchange auth_code for session/tokens
 */
app.all('/api/v1/auth/direct/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * Passkey enrolment through an administrator's link - Route to OP_AUTH worker
 * - POST /api/v1/auth/passkey-enrolment/options - Registration options for the link holder
 * - POST /api/v1/auth/passkey-enrolment/verify - Register the passkey and consume the link
 * - POST /api/v1/auth/passkey-enrolment/status - The link's state
 */
app.post('/api/v1/auth/passkey-enrolment/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/api/v1/auth/account-provisioning/status', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/api/v1/invitations/validate', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/api/v1/invitations/email-verification/send', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/api/v1/invitations/email-verification/verify', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.all('/api/v1/login/interactions/*', async (c) => {
  return fetchServiceBindingWithDiagnostics(c, 'OP_AUTH', c.env.OP_AUTH);
});

app.get('/api/v1/registration-fields', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/api/v1/consent-statements/:slug', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * Diagnostic Logs API v1 - Route to OP_MANAGEMENT worker
 * - /api/v1/diagnostic-logs/ingest
 */
app.post('/api/v1/diagnostic-logs/ingest', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * Authentication methods endpoint - Route to OP_MANAGEMENT worker
 * Must be registered BEFORE /api/auth/* to take priority.
 * - /api/auth/authentication-methods - Public endpoint for available authentication methods + UI config
 */
app.get('/api/auth/authentication-methods', async (c) => {
  return fetchAuthenticationMethodsWithRouterCache(c);
});
// Tenant status (whether this host's tenant was deleted) is answered by OP_MANAGEMENT.
// Registered before /api/auth/* to take priority.
// A call relayed by the Login UI is never answered: on a shared login host the Login UI picks the
// tenant from a parameter or a cookie, so the answer would not be about the browser's own host.
app.get('/api/auth/tenant-status', async (c) => {
  if (isLoginUiBackendProxyRequest(c.req.raw)) {
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'unavailable' });
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});
app.all('/api/auth/discovery', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});
app.all('/api/auth/discovery/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * Authentication endpoints - Route to OP_AUTH worker
 * - /api/auth/passkey/* - WebAuthn/Passkey authentication
 * - /api/auth/email-code/* - Email code (OTP) authentication
 * - /api/auth/consent - OAuth consent screen
 * - /api/auth/session/* - ITP-compliant session management (deprecated, use /api/sessions/*)
 */
app.all('/api/auth/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/auth/login-challenge', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/auth/consent', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/auth/consent', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * Session endpoints - Route to OP_AUTH worker
 * - /api/sessions/status - Check session validity
 * - /api/sessions/refresh - Extend session expiration
 * - /api/sessions/issue - Issue session token
 * - /api/sessions/verify - Verify session token
 */
app.all('/api/sessions/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * OIDC Session Management 1.0 - Check Session Iframe
 * - /session/check - Iframe for RPs to monitor session state
 */
app.get('/session/check', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * Logout endpoints - Route to OP_AUTH worker
 * - /logout (GET/POST) - RP-Initiated Logout: confirmation page (GET) and confirmed logout (POST)
 * - /logout/backchannel - Back-channel logout (RFC 8725)
 * - /logged-out - Post-logout landing page (success)
 * - /logout-error - Post-logout landing page (validation error)
 */
app.get('/logout', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

// The confirmation form rendered by GET /logout submits with POST /logout (confirmation token +
// SameSite=Strict cookie), and OIDC RP-Initiated Logout 1.0 also lets an RP start logout with a
// form POST. Unlike the back-channel endpoint this is browser-facing, so it stays behind the
// router CSRF Origin/Referer check above.
app.post('/logout', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.post('/logout/backchannel', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/logged-out', async (c) => {
  if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
    return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, c.req.path);
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.get('/logout-error', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * Device Flow endpoints - Route to OP_ASYNC worker
 * - /device_authorization (POST) - RFC 8628: Device Authorization Grant
 * - /device (GET/POST) - User verification page (minimal HTML for OIDC conformance)
 * - /api/devices/* - Headless JSON APIs for the Login UI and WebSDK (lookup, verify)
 */
app.post('/device_authorization', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

app.get('/device', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

app.post('/device', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

app.all('/api/devices/*', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

/**
 * CIBA (Client Initiated Backchannel Authentication) endpoints - Route to OP_ASYNC worker
 * - /bc-authorize (POST) - OIDC CIBA: Backchannel Authentication Request
 * - /api/ciba/* - Headless JSON APIs for CIBA approval UI
 */
app.post('/bc-authorize', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

app.all('/api/ciba/*', async (c) => {
  if (!c.env.OP_ASYNC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_ASYNC.fetch(request);
});

/**
 * Management endpoints - Route to OP_MANAGEMENT worker
 * - /register (POST) - Dynamic Client Registration (OIDC standard)
 * - /clients/:client_id (GET/PUT/DELETE) - Client Configuration Management (RFC 7592)
 * - /introspect (POST) - Token Introspection (OAuth 2.0 standard)
 * - /revoke (POST) - Token Revocation (OAuth 2.0 standard)
 * - /api/admin/* - Admin API (users, clients, stats)
 * - /api/avatars/* - Avatar images
 * - /scim/v2/* - SCIM 2.0 User Provisioning (RFC 7643, 7644)
 */
app.post('/register', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.get('/clients/:client_id', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.put('/clients/:client_id', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.delete('/clients/:client_id', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

// Public client configuration for SDK initialization (no authentication; OpenAPI `security: []`).
// Read-only, so only GET is forwarded. The management Worker applies its own rate limit.
app.get('/clients/:client_id/config', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * User self-service API (OP_MANAGEMENT): consent list/revocation and data export (GDPR Art. 7, 20).
 * Authenticated by Bearer token or session cookie inside the handlers. The router CSRF check
 * applies to cookie-authenticated requests (Bearer requests are skipped there, as everywhere).
 * - /api/user/consents, /api/user/consents/:clientId
 * - /api/user/data-export, /api/user/data-export/:id[/download], /api/user/data-export/artifacts/*
 */
for (const userSelfServicePath of [
  '/api/user/consents',
  '/api/user/consents/*',
  '/api/user/data-export',
  '/api/user/data-export/*',
]) {
  app.all(userSelfServicePath, async (c) => {
    const request = createServiceBindingRequest(c.req.raw);
    return c.env.OP_MANAGEMENT.fetch(request);
  });
}

app.post('/introspect', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.post('/revoke', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

// Batch Token Revocation endpoint (RFC 7009 extension)
app.post('/revoke/batch', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * Admin API routing - conditionally route to OP_AUTH or OP_MANAGEMENT
 *
 * /api/admin/auth/* - Route to OP_AUTH worker (admin passkey login endpoints)
 * /api/admin/setup-token/* - Route to OP_AUTH worker (admin setup token endpoints)
 * /api/admin/invitations/* - Route to OP_AUTH worker (admin invitation enrollment endpoints)
 * /api/admin/* - Route to OP_MANAGEMENT worker (admin management endpoints)
 *
 * Note: Using conditional routing instead of separate route registrations
 * because Hono's wildcard pattern matching doesn't guarantee more specific
 * patterns are matched first when using app.all().
 */
app.all('/api/replication-backups/*', (c) => forwardReplicationExportControl(c.req.raw, c.env));
app.all('/api/replication-environments/*', (c) =>
  forwardReplicationExportControl(c.req.raw, c.env)
);

app.all('/api/admin/*', async (c) => {
  const path = c.req.path;
  const request = createServiceBindingRequest(c.req.raw);

  // Route admin auth endpoints to OP_AUTH
  if (path.startsWith('/api/admin/auth/')) {
    return c.env.OP_AUTH.fetch(request);
  }

  // Route admin setup token endpoints to OP_AUTH
  if (path.startsWith('/api/admin/setup-token/')) {
    return c.env.OP_AUTH.fetch(request);
  }

  if (path.startsWith('/api/admin/invitations/')) {
    return c.env.OP_AUTH.fetch(request);
  }

  // Route SAML admin endpoints to OP_SAML.
  if (
    matchesPathGroup(path, '/api/admin/saml-providers') ||
    matchesPathGroup(path, '/api/admin/saml-settings') ||
    matchesPathGroup(path, '/api/admin/saml-attribute-presets') ||
    matchesPathGroup(path, '/api/admin/saml-metadata') ||
    matchesPathGroup(path, '/api/admin/saml-federation-sources')
  ) {
    if (!c.env.OP_SAML) {
      return notFoundResponse();
    }
    return c.env.OP_SAML.fetch(request);
  }

  // Route all other admin endpoints to OP_MANAGEMENT
  try {
    return await c.env.OP_MANAGEMENT.fetch(request);
  } catch {
    log.warn('Admin Management service binding is temporarily unavailable', {
      path: c.req.path,
      method: c.req.method,
    });
    c.header('Cache-Control', 'no-store');
    c.header('Retry-After', '5');
    return c.json(
      {
        error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
        error_description: 'Admin Management is temporarily unavailable during rollout',
      },
      503
    );
  }
});

app.all('/api/approval-artifacts/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.all('/api/approval-receipts/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.all('/auth/step-up/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.all('/me/devices', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.all('/me/devices/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.all('/api/account/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.get('/api/avatars/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

app.get('/api/assets/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

// SCIM 2.0 endpoints - RFC 7643, 7644
app.all('/scim/v2/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * Internal API endpoints - Route to OP_MANAGEMENT worker
 * - /api/internal/version/:workerName - Register deployed code version
 * - /api/internal/version-manager/status - Get all registered versions
 *
 * Used by deploy scripts to register new code versions for PoP version forcing.
 * This ensures all Cloudflare PoPs serve the latest deployed Worker bundle.
 */
app.all('/api/internal/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_MANAGEMENT.fetch(request);
});

/**
 * SAML 2.0 endpoints - Route to OP_SAML worker
 * - /saml/idp/* - IdP endpoints (metadata, SSO, SLO, IdP-initiated)
 * - /saml/sp/* - SP endpoints (metadata, ACS, login, SLO)
 * - /saml/admin/* - Admin API for SAML provider management
 * - /idp/profile/SAML2/* - GakuNin/Shibboleth SAML2 IdP compatibility aliases
 */
app.all('/saml/*', async (c) => {
  if (!c.env.OP_SAML) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_SAML.fetch(request);
});

app.all('/idp/profile/SAML2/*', async (c) => {
  if (!isGakuNinShibbolethSAML2IdPPath(c.req.path)) {
    return notFoundResponse();
  }
  if (!c.env.OP_SAML) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_SAML.fetch(request);
});

/**
 * VC / DID endpoints - Route to OP_VC worker when enabled
 */
app.all('/vci/*', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

app.all('/vp/*', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

app.all('/did/*', async (c) => {
  if (!c.env.OP_VC) {
    return notFoundResponse();
  }
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_VC.fetch(request);
});

/**
 * External IdP endpoints - Route to EXTERNAL_IDP worker
 * - /auth/external/providers - List available external IdP providers
 * - /auth/external/:provider/start - Start external IdP login
 * - /auth/external/:provider/callback - Handle OAuth callback
 * - /auth/external/link - Link/unlink external identities
 * - /api/external/* - Backward-compatible external IdP path
 * - /external-idp/admin/* - Admin API for external IdP management
 */
app.all('/auth/external/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.EXTERNAL_IDP.fetch(request);
});

app.all('/api/external/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.EXTERNAL_IDP.fetch(request);
});

app.all('/handoff/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.EXTERNAL_IDP.fetch(request);
});

app.all('/external-idp/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.EXTERNAL_IDP.fetch(request);
});

/**
 * Initial Admin Setup endpoints - Route to OP_AUTH worker
 * - /admin-init-setup - Initial admin setup page (one-time use, expires in 1 hour)
 * - /api/admin-init-setup/* - Setup API endpoints
 */
app.get('/admin-init-setup', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

app.all('/api/admin-init-setup/*', async (c) => {
  const request = createServiceBindingRequest(c.req.raw);
  return c.env.OP_AUTH.fetch(request);
});

/**
 * UI Proxy endpoints - proxy to UI Workers
 * When enabled, serves UI from the same domain as the API
 *
 * Admin UI Proxy (ENABLE_ADMIN_UI_PROXY=true):
 * - /admin/* - Admin dashboard pages
 *
 * Login UI path proxy (ENABLE_LOGIN_UI_PATH_PROXY=true):
 * - /discover, /invite, /login, /signup, /consent, /device, /ciba, /reauth, /verify-email-code, /error
 */

// Admin UI proxy - /admin/*
app.all('/admin/*', async (c) => {
  if (c.env.ENABLE_ADMIN_UI_PROXY === 'true' && c.env.AR_ADMIN_UI_URL) {
    const path = c.req.path;
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, path, c.env.ADMIN_UI_WORKER);
  }
  // If proxy not enabled, return 404
  return c.json(
    {
      error: 'not_found',
      message: 'Admin UI proxy is not enabled',
      hint: 'Set ENABLE_ADMIN_UI_PROXY=true and AR_ADMIN_UI_URL to enable the admin UI proxy.',
    },
    404
  );
});

// Admin UI proxy - /setup/* (initial admin setup completion flow)
// After passkey registration, ar-auth redirects to /setup/complete
app.all('/setup/*', async (c) => {
  if (c.env.ENABLE_ADMIN_UI_PROXY === 'true' && c.env.AR_ADMIN_UI_URL) {
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, c.req.path, c.env.ADMIN_UI_WORKER);
  }
  return c.json({ error: 'not_found', message: 'Admin UI proxy is not enabled' }, 404);
});

// Admin UI proxy - exact /admin path (redirect to /admin/)
app.get('/admin', async (c) => {
  if (c.env.ENABLE_ADMIN_UI_PROXY === 'true' && c.env.AR_ADMIN_UI_URL) {
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, '/admin', c.env.ADMIN_UI_WORKER);
  }
  return c.json(
    {
      error: 'not_found',
      message: 'Admin UI proxy is not enabled',
    },
    404
  );
});

// Login UI proxy routes
for (const uiPath of LOGIN_UI_PATHS) {
  // Handle exact path
  app.all(uiPath, async (c) => {
    if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
      return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, c.req.path);
    }
    return c.json(
      {
        error: 'not_found',
        message: 'Login UI proxy is not enabled',
        hint: 'Set ENABLE_LOGIN_UI_PROXY=true and AR_LOGIN_UI_URL to enable the login UI proxy.',
      },
      404
    );
  });

  // Handle paths with trailing content (e.g., /login/*, /signup/*)
  app.all(`${uiPath}/*`, async (c) => {
    if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
      return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, c.req.path);
    }
    return c.json(
      {
        error: 'not_found',
        message: 'Login UI proxy is not enabled',
      },
      404
    );
  });
}

// This handles /geo/* paths for WorldMap GeoJSON data (Admin UI only)
app.get('/geo/*', async (c) => {
  if (c.env.ENABLE_ADMIN_UI_PROXY === 'true' && c.env.AR_ADMIN_UI_URL) {
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, c.req.path, c.env.ADMIN_UI_WORKER);
  }
  return c.json({ error: 'not_found', message: 'Admin UI proxy is not enabled' }, 404);
});

// Login UI SvelteKit static assets use a dedicated namespace to avoid /_app collisions.
app.all(`${LOGIN_UI_ASSET_PREFIX}/*`, async (c) => {
  if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
    return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, c.req.path);
  }
  return c.json({ error: 'not_found', message: 'Login UI proxy is not enabled' }, 404);
});

// Admin UI SvelteKit static assets use a dedicated namespace to avoid /_app collisions.
app.all(`${ADMIN_UI_ASSET_PREFIX}/*`, async (c) => {
  if (c.env.ENABLE_ADMIN_UI_PROXY === 'true' && c.env.AR_ADMIN_UI_URL) {
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, c.req.path, c.env.ADMIN_UI_WORKER);
  }
  return c.json({ error: 'not_found', message: 'Admin UI proxy is not enabled' }, 404);
});

// Root Admin UI custom domains are covered by the wildcard host route without a path suffix.
app.get('/', async (c) => {
  const serviceSite = getServiceSiteBinding(c.env);
  if (serviceSite) {
    const serviceSiteFallback = await resolveServiceSiteFallbackSettings(c);
    if (serviceSiteFallback.enabled) {
      return serviceSite.fetch(c.req.raw);
    }
  }

  const requestHost = new URL(c.req.url).hostname.toLowerCase();
  const loginUiHost = getConfiguredUrlHostname(c.env.LOGIN_UI_URL);
  const adminUiHost =
    getConfiguredUrlHostname(c.env.ADMIN_UI_URL) ||
    (c.env.BASE_DOMAIN ? `admin.${c.env.BASE_DOMAIN.toLowerCase()}` : null);
  const loginEnabled = c.env.ENABLE_LOGIN_UI_PROXY === 'true' && !!c.env.AR_LOGIN_UI_URL;
  const requestIsLoginUiHost = loginEnabled && loginUiHost !== null && requestHost === loginUiHost;
  if (
    adminUiHost &&
    requestHost === adminUiHost &&
    !requestIsLoginUiHost &&
    c.env.ENABLE_ADMIN_UI_PROXY === 'true' &&
    c.env.AR_ADMIN_UI_URL
  ) {
    return proxyToUiWorker(c.req.raw, c.env.AR_ADMIN_UI_URL, '/', c.env.ADMIN_UI_WORKER);
  }

  if (loginEnabled) {
    const requestUrl = new URL(c.req.url);
    if (
      requestUrl.search === '' &&
      isBaseDomainTenantHost(c.env, requestHost) &&
      !hasCookie(c.req.raw, 'authrim_session')
    ) {
      return c.redirect('/login', 303);
    }
    return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL!, '/');
  }

  // Return basic API info when Login UI proxy is not enabled.
  return c.json({
    name: 'Authrim OIDC Provider',
    version: '1.0.0',
    endpoints: {
      discovery: '/.well-known/openid-configuration',
      authorize: '/authorize',
      token: '/token',
      userinfo: '/userinfo',
    },
  });
});

// Configured Account Page prefixes are public URLs but served by Login UI's /account route.
app.all('*', async (c, next) => {
  const settings = await resolveAccountPageSettings(c);
  if (!settings.enabled) {
    return next();
  }

  const internalPath = getAccountPageInternalPath(c.req.path, settings.path);
  if (!internalPath) {
    return next();
  }

  if (isLoginUiPathProxyEnabled(c.env) && c.env.AR_LOGIN_UI_URL) {
    return proxyToLoginUi(c.env, c.req.raw, c.env.AR_LOGIN_UI_URL, internalPath);
  }
  return c.json({ error: 'not_found', message: 'Login UI proxy is not enabled' }, 404);
});

// Optional service-site fallback. Authrim-owned routes are registered above, so only unknown
// non-reserved paths reach this point.
app.all('*', async (c, next) => {
  const serviceSite = getServiceSiteBinding(c.env);
  if (!serviceSite) {
    return next();
  }
  const settings = await resolveServiceSiteFallbackSettings(c);
  if (!settings.enabled) {
    return next();
  }
  return serviceSite.fetch(c.req.raw);
});

// 404 handler
app.notFound((c) => {
  return c.json(
    {
      error: 'not_found',
      message: 'The requested resource was not found',
      hint: 'This is the Authrim Router Worker. Ensure the requested path matches a valid OpenID Connect endpoint.',
    },
    404
  );
});

// Error handler
app.onError((err, c) => {
  log.error(
    'Router error occurred',
    { path: redactSecretPathSegments(c.req.path), method: c.req.method },
    err
  );
  return c.json(
    {
      error: 'server_error',
      error_description: 'An unexpected error occurred in the router',
    },
    500
  );
});

/** Private fetch entrypoint bound only by the Login UI Worker. */
export class LoginUiBackendEntrypoint extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
    return runSamlDrCoveredFetch(this.env, this.ctx, async (env, context) => {
      const trustedRequest = validateLoginUiServiceBindingRequest(request);
      if (!trustedRequest) {
        return Promise.resolve(
          Response.json(
            {
              error: 'access_denied',
              error_description: 'Trusted Login UI service-binding request required.',
            },
            { status: 403 }
          )
        );
      }
      return Promise.resolve(app.fetch(trustedRequest, env, context));
    });
  }
}

/** Export control has no Router business-data effects; Management authenticates the scoped grant. */
function isReplicationExportControlRequest(request: Request): boolean {
  const path = new URL(request.url).pathname;
  const id = '[A-Za-z0-9_.:-]{1,128}';
  const base = `/api/replication-backups/${id}/exports`;
  if (
    request.method === 'GET' &&
    new RegExp(`^/api/replication-environments/${id}/inventory$`).test(path)
  )
    return true;
  return request.method === 'GET'
    ? new RegExp(`^${base}/${id}(?:/export-receipt|/download)?$`).test(path)
    : request.method === 'POST' &&
        new RegExp(
          `^${base}(?:/${id}/(?:key-challenges|start|key-challenges/${id}/accept))?$`
        ).test(path);
}

async function forwardReplicationExportControl(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const denied = (status: number) =>
    Response.json(
      { error: 'backup_replication_request_denied' },
      { status, headers: { 'Cache-Control': 'no-store' } }
    );
  if (
    !isReplicationExportControlRequest(request) ||
    url.protocol !== 'https:' ||
    url.search ||
    !/^Bearer [a-f0-9]{64}$/.test(request.headers.get('Authorization') ?? '') ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(request.headers.get('X-Tenant-Id') ?? '')
  )
    return denied(403);
  try {
    const body =
      request.method === 'POST' ? await readRequestBytesWithLimit(request, 4096) : undefined;
    const headers = new Headers(request.headers);
    headers.delete('Cookie');
    const forward = sanitizePublicRouterRequest(
      new Request(request.url, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
        signal: request.signal,
      })
    );
    return await env.OP_MANAGEMENT.fetch(createServiceBindingRequest(forward));
  } catch (error) {
    return denied(error instanceof BodyLimitExceededError ? 413 : 503);
  }
}

// Public HTTP entrypoint: internal Login UI trust headers are never accepted from the network.
export default {
  fetch(
    request: Request,
    env: unknown,
    executionCtx?: ExecutionContext
  ): Response | Promise<Response> {
    if (isReplicationExportControlRequest(request))
      return forwardReplicationExportControl(request, env as Env);
    return runSamlDrCoveredFetch(env as Env, executionCtx, (coveredEnv, coveredContext) =>
      Promise.resolve(app.fetch(sanitizePublicRouterRequest(request), coveredEnv, coveredContext))
    );
  },
};

export const SAML_DR_WRITER_SURFACES = ['fetch', 'rpc:LoginUiBackendEntrypoint.fetch'] as const;
export const SAML_DR_COORDINATOR_SURFACES = ['fetch.replication-export-control'] as const;
export { RuntimeSmokeEntrypoint } from '@authrim/ar-lib-core';
