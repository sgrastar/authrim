/**
 * CSRF Protection Middleware
 *
 * Protects state-changing requests (POST, PUT, PATCH, DELETE) from
 * Cross-Site Request Forgery attacks.
 *
 * Even with httpOnly cookies, browsers automatically send cookies on
 * cross-origin requests when credentials: 'include' is used with fetch().
 * This middleware ensures that such requests can only originate from
 * allowed origins.
 *
 * Protection strategy:
 * 1. Safe methods (GET, HEAD, OPTIONS) are always allowed
 * 2. Requests with Bearer token authentication are skipped (server-to-server)
 * 3. Origin header is validated against the allowlist
 * 4. If Origin is absent, Referer header is validated as fallback
 * 5. If neither header is present, the request is rejected
 *    (legitimate browser requests always send at least one)
 *
 * This provides defense-in-depth alongside SameSite cookies and CORS.
 */

import type { Context, Next } from 'hono';
import type { Env } from '../types/env';
import { isAllowedOrigin, parseAllowedOrigins } from '../utils/origin-validator';
import { createLogger } from '../utils/logger';
import { getTenantIdFromContext } from './request-context';
import { getTenantSettingsDocument } from '../utils/tenant-settings';
import { redactSecretPathSegments } from '../utils/diagnostic-redaction';
import type { PresentedBrowserOrigin } from '../utils/login-ui-assertion';

const log = createLogger().module('CSRF');

interface DiagnosticTimingSpan {
  name: string;
  durationMs: number;
}

function isCsrfTimingEnabled(env: Env, path: string): boolean {
  if (path !== '/api/v1/login/interactions/start') {
    return false;
  }
  const value = env.AUTHRIM_FLOW_RUNTIME_TIMING?.trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

function roundDiagnosticDurationMs(value: number): number {
  return Math.round(value * 10) / 10;
}

async function timeDiagnosticSpan<T>(
  spans: DiagnosticTimingSpan[] | null,
  name: string,
  operation: () => Promise<T>
): Promise<T> {
  if (!spans) {
    return operation();
  }

  const startedAtMs = Date.now();
  try {
    return await operation();
  } finally {
    spans.push({
      name,
      durationMs: roundDiagnosticDurationMs(Date.now() - startedAtMs),
    });
  }
}

function appendServerTiming(c: Context<{ Bindings: Env }>, spans: DiagnosticTimingSpan[]): void {
  if (spans.length === 0) {
    return;
  }

  const value = spans.map((span) => `${span.name};dur=${span.durationMs.toFixed(1)}`).join(', ');
  const existing = c.res.headers.get('Server-Timing');
  c.res.headers.set('Server-Timing', existing ? `${existing}, ${value}` : value);
}

function finishCsrfTiming(
  c: Context<{ Bindings: Env }>,
  spans: DiagnosticTimingSpan[] | null,
  startedAtMs: number,
  result: string
): void {
  if (!spans) {
    return;
  }

  spans.push({
    name: 'csrf_total',
    durationMs: roundDiagnosticDurationMs(Date.now() - startedAtMs),
  });
  appendServerTiming(c, spans);
  log.info('CSRF timing', {
    path: redactSecretPathSegments(c.req.path),
    result,
    duration_ms: roundDiagnosticDurationMs(Date.now() - startedAtMs),
    spans_ms: Object.fromEntries(spans.map((span) => [span.name, span.durationMs])),
  });
}

/**
 * Options for CSRF protection middleware
 */
export interface CsrfProtectionOptions {
  /**
   * Paths to exclude from CSRF checking.
   * Use for server-to-server endpoints that use client credentials
   * (e.g., /token, /par, /introspect, /register).
   * Supports prefix matching (e.g., '/scim/v2' matches '/scim/v2/Users').
   */
  excludePaths?: string[];

  /**
   * Optional request-level exclusion for protocol endpoints whose dynamic path
   * segments cannot be represented safely by a broad prefix exclusion.
   */
  excludeRequest?: (request: Request) => boolean;

  /**
   * Skip CSRF check when Bearer token is present in Authorization header.
   * Server-to-server requests use Bearer tokens, not cookies, so they
   * are inherently not vulnerable to CSRF.
   * Default: true
   */
  skipForBearerToken?: boolean;

  /**
   * Custom function to resolve allowed origins.
   * If not provided, reads from env.ALLOWED_ORIGINS and env.ISSUER_URL.
   */
  resolveAllowedOrigins?: (c: Context<{ Bindings: Env }>) => Promise<string[]> | string[];
  /** Additional exact origins, resolved by a protocol Worker from its registered clients. */
  isAdditionalAllowedOrigin?: (c: Context<{ Bindings: Env }>, origin: string) => Promise<boolean>;
  /**
   * When supplied, the browser origin comes from this evidence instead of the request's own
   * Origin and Referer headers, and only it is checked: absent or not allowed is refused (403).
   */
  presentedOrigin?: (
    c: Context<{ Bindings: Env }>
  ) => PresentedBrowserOrigin | Promise<PresentedBrowserOrigin>;
}

/** The request header a non-Worker ingress sets with the origin evidence it observed (JSON). */
export const PRESENTED_ORIGIN_HEADER = 'x-authrim-presented-origin';

/**
 * Evidence read from the runtime-only presented-origin header. Use it only behind an ingress that
 * removes any client-sent copy of the header and sets its own; otherwise a client can forge it.
 * A missing or unreadable header is `absent`.
 */
export function awsPresentedOrigin(c: Context<{ Bindings: Env }>): PresentedBrowserOrigin {
  const raw = c.req.header(PRESENTED_ORIGIN_HEADER);
  if (!raw) return { kind: 'absent' };
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      value.kind === 'present' &&
      typeof value.origin === 'string' &&
      value.origin.length > 0 &&
      (value.source === 'origin' || value.source === 'referer')
    ) {
      return { kind: 'present', origin: value.origin, source: value.source };
    }
  } catch {
    // Unreadable evidence counts as absent.
  }
  return { kind: 'absent' };
}

/** An http(s) origin of a header value, or null when it names none. */
function webOriginOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * The origins the request itself was addressed to: its URL's origin and the hosts the login UI's
 * proxy and the edge forward (https, and http for a loopback host).
 */
function requestOwnOrigins(c: Context<{ Bindings: Env }>): Set<string> {
  const origins = new Set<string>();
  const own = webOriginOf(c.req.url);
  if (own) origins.add(own);
  for (const name of ['x-authrim-forwarded-host', 'x-forwarded-host', 'host']) {
    const host = c.req.header(name)?.split(',')[0]?.trim().toLowerCase();
    if (!host) continue;
    origins.add(`https://${host}`);
    if (isLoopbackHostname(host.split(':')[0] ?? '')) origins.add(`http://${host}`);
  }
  return origins;
}

/**
 * The browser origin of a request that reached a Worker directly (Cloudflare), in order:
 *
 * 1. the Origin header, unless it is the request's own origin: the login UI's proxy rewrites the
 *    browser's Origin to the host it forwards to, so an Origin equal to the request's own origin
 *    is not taken as the browser's;
 * 2. for exactly that rewrite (the proxy marker present and the Origin the request's own), the
 *    browser origin the proxy recorded;
 * 3. the Referer's origin, only when the request carries no Origin header at all;
 * 4. otherwise absent.
 *
 * The runtime-only presented-origin header is never read: on Cloudflare a client can send it.
 */
export function cloudflarePresentedOrigin(c: Context<{ Bindings: Env }>): PresentedBrowserOrigin {
  const originHeader = c.req.header('Origin');
  if (originHeader !== undefined) {
    const origin = webOriginOf(originHeader);
    if (!origin) return { kind: 'absent' };
    if (!requestOwnOrigins(c).has(origin)) return { kind: 'present', origin, source: 'origin' };
    if (c.req.header('x-authrim-ui-proxy') === 'login-ui') {
      const browserOrigin = webOriginOf(c.req.header('x-authrim-browser-origin'));
      if (browserOrigin) return { kind: 'present', origin: browserOrigin, source: 'origin' };
      // The proxy rewrote Origin and left nothing to say what the browser sent.
      return { kind: 'absent' };
    }
    // No proxy in between: the browser itself is on this host (the login UI and the API share
    // it), and a browser never lets a page choose its Origin.
    return { kind: 'present', origin, source: 'origin' };
  }
  const refererOrigin = webOriginOf(c.req.header('Referer'));
  if (refererOrigin) return { kind: 'present', origin: refererOrigin, source: 'referer' };
  return { kind: 'absent' };
}

/**
 * Default function to resolve allowed origins from environment
 */
async function defaultResolveAllowedOrigins(c: Context<{ Bindings: Env }>): Promise<string[]> {
  const origins: string[] = [];

  // 1. Try KV (tenant-aware settings) for dynamic configuration
  const tenantSettings = await getTenantSettingsDocument(
    c.env,
    getTenantIdFromContext(c),
    'tenant',
    {
      // Without the tenant's settings the fallback is at least as strict.
      onUnreadable: 'empty',
    }
  );
  if (tenantSettings) {
    const kvValue = tenantSettings['tenant.allowed_origins'];
    if (typeof kvValue === 'string' && kvValue.length > 0) {
      origins.push(...parseAllowedOrigins(kvValue));
    }
  }

  // 2. Environment variable fallbacks
  if (c.env.ALLOWED_ORIGINS) origins.push(...parseAllowedOrigins(c.env.ALLOWED_ORIGINS));
  if (c.env.ISSUER_URL) origins.push(...parseAllowedOrigins(c.env.ISSUER_URL));

  // 3. Multi-tenant mode: derive allowed origin from the request URL's hostname.
  // The router worker does not run requestContextMiddleware so the tenant cannot
  // be read from Hono context. Using the URL hostname (rather than the Host header)
  // is more reliable across runtimes and test environments, and matches the same
  // subdomain-extraction logic as validateHostHeader in issuer.ts.
  if (c.env.BASE_DOMAIN) {
    try {
      const hostname = new URL(c.req.url).hostname.toLowerCase();
      const baseDomain = c.env.BASE_DOMAIN;

      if (hostname === baseDomain) {
        // Naked domain: allow the base domain itself as an origin
        origins.push(`https://${baseDomain}`);
      } else if (hostname.endsWith(`.${baseDomain}`)) {
        const subdomain = hostname.slice(0, -(baseDomain.length + 1));
        // Only single-level subdomains (e.g. first.authrim.com, not a.b.authrim.com)
        if (subdomain && !subdomain.includes('.')) {
          origins.push(`https://${subdomain}.${baseDomain}`);
        }
      }
    } catch {
      // Malformed URL — skip multi-tenant origin resolution
    }
  }

  return [...new Set(origins)];
}

/**
 * Check if a request path matches any excluded path prefix
 */
function isExcludedPath(requestPath: string, excludePaths: string[]): boolean {
  for (const excluded of excludePaths) {
    if (requestPath === excluded || requestPath.startsWith(excluded + '/')) {
      return true;
    }
  }
  return false;
}

/**
 * CSRF Protection Middleware
 *
 * Validates that state-changing requests originate from allowed origins.
 * Must be applied BEFORE route handlers.
 *
 * @param options - Configuration options
 * @returns Hono middleware function
 *
 * @example
 * // Apply to all admin API routes
 * app.use('/api/admin/*', csrfProtectionMiddleware());
 *
 * @example
 * // Apply with custom excluded paths
 * app.use('*', csrfProtectionMiddleware({
 *   excludePaths: ['/token', '/par', '/introspect'],
 * }));
 */
export function csrfProtectionMiddleware(options: CsrfProtectionOptions = {}) {
  const { excludePaths = [], excludeRequest, skipForBearerToken = true } = options;

  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const path = new URL(c.req.url).pathname;
    const timingSpans: DiagnosticTimingSpan[] | null = isCsrfTimingEnabled(c.env, path) ? [] : null;
    const timingStartedAtMs = Date.now();
    const method = c.req.method;

    // 1. Skip safe methods (no state change)
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      await next();
      finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'safe_method');
      return;
    }

    if (excludeRequest?.(c.req.raw)) {
      await next();
      finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'excluded_request');
      return;
    }

    // 2. Skip excluded paths (server-to-server endpoints)
    if (excludePaths.length > 0) {
      if (isExcludedPath(path, excludePaths)) {
        await next();
        finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'excluded_path');
        return;
      }
    }

    // 3. Skip for Bearer token authentication (server-to-server)
    if (skipForBearerToken) {
      const authHeader = c.req.header('Authorization');
      if (authHeader?.startsWith('Bearer ')) {
        await next();
        finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'bearer_token');
        return;
      }
    }

    // 4. Resolve allowed origins
    const resolveOrigins = options.resolveAllowedOrigins || defaultResolveAllowedOrigins;
    const allowedOrigins = await timeDiagnosticSpan(timingSpans, 'csrf_allowed_origins', () =>
      Promise.resolve(resolveOrigins(c))
    );

    // 4b. Evidence supplied by the runtime replaces the Origin/Referer checks below.
    if (options.presentedOrigin) {
      const presented = await options.presentedOrigin(c);
      if (presented.kind === 'present') {
        if (
          isAllowedOrigin(presented.origin, allowedOrigins) ||
          (await options.isAdditionalAllowedOrigin?.(c, presented.origin))
        ) {
          await next();
          finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'origin_allowed');
          return;
        }
        log.warn('CSRF: Presented origin not allowed', {
          origin: presented.origin,
          method,
          path: new URL(c.req.url).pathname,
        });
        return c.json(
          { error: 'csrf_validation_failed', error_description: 'Origin not allowed' },
          403
        );
      }
      log.warn('CSRF: Presented origin missing', {
        method,
        path: new URL(c.req.url).pathname,
      });
      return c.json({ error: 'csrf_validation_failed', error_description: 'Origin required' }, 403);
    }

    // 5. Validate Origin header (primary check)
    const origin = c.req.header('Origin');
    if (origin) {
      if (
        isAllowedOrigin(origin, allowedOrigins) ||
        (await options.isAdditionalAllowedOrigin?.(c, origin))
      ) {
        await next();
        finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'origin_allowed');
        return;
      }

      log.warn('CSRF: Origin not allowed', {
        origin,
        method,
        path: new URL(c.req.url).pathname,
      });

      return c.json(
        {
          error: 'csrf_validation_failed',
          error_description: 'Origin not allowed',
        },
        403
      );
    }

    // 6. Fallback: validate Referer header
    const referer = c.req.header('Referer');
    if (referer) {
      try {
        const refererOrigin = new URL(referer).origin;
        if (
          isAllowedOrigin(refererOrigin, allowedOrigins) ||
          (await options.isAdditionalAllowedOrigin?.(c, refererOrigin))
        ) {
          await next();
          finishCsrfTiming(c, timingSpans, timingStartedAtMs, 'referer_allowed');
          return;
        }
      } catch {
        // Invalid Referer URL - fall through to rejection
      }

      log.warn('CSRF: Referer origin not allowed', {
        referer,
        method,
        path: new URL(c.req.url).pathname,
      });

      return c.json(
        {
          error: 'csrf_validation_failed',
          error_description: 'Referer origin not allowed',
        },
        403
      );
    }

    // 7. Neither Origin nor Referer present - reject
    // Legitimate browser requests always send at least one of these headers
    // on state-changing requests (POST/PUT/PATCH/DELETE).
    log.warn('CSRF: Missing Origin and Referer headers', {
      method,
      path: new URL(c.req.url).pathname,
    });

    return c.json(
      {
        error: 'csrf_validation_failed',
        error_description: 'Origin or Referer header is required for state-changing requests',
      },
      403
    );
  };
}
