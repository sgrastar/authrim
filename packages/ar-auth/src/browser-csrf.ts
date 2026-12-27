import type { Context, Next } from 'hono';
import {
  awsPresentedOrigin,
  csrfProtectionMiddleware,
  getTenantIdFromContext,
  resolveTenantLoginOrigin,
  type Env,
} from '@authrim/ar-lib-core';

type C = Context<{ Bindings: Env }>;
type OriginCheck = (c: C, origin: string) => Promise<boolean>;

/**
 * Whether the request came through an ingress that removes any client-sent presented-origin
 * evidence and sets its own (the AWS public-host ingress of a tenant that declares its protocol
 * surface). Only there may the browser origin be read from that evidence; anywhere else a client
 * could send it.
 */
export function hasIngressOriginEvidence(env: Env): boolean {
  return Boolean(env.AUTH_RUNTIME_PORTS && env.OIDC_PROTOCOL_SURFACE);
}

/** The https origin of the configured issuer, or null when there is none. */
function issuerOriginOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * CSRF protection for a state-changing browser route of an end user's sign-in.
 *
 * On Cloudflare (and on an AWS runtime without the public-host ingress) this is exactly the
 * check the route has always had: the request's own Origin, else its Referer, against the
 * tenant's allowed origins and, where given, the origins of its registered clients.
 *
 * Behind the AWS ingress the Origin header the handler sees has been rebuilt for the issuer, so
 * it says nothing about the browser. There the check reads the browser's own evidence and
 * accepts only the tenant's login page origin (and, where given, the issuer's own origin or a
 * registered client's origin):
 * absent or any other origin is refused with 403 before the handler runs.
 */
export function browserCsrfProtection(
  options: {
    additionalOrigin?: OriginCheck;
    /**
     * Also accept the issuer's own origin behind the ingress: for a route called from a page the
     * issuer host itself serves (the login UI, and the logout confirmation page that posts back to
     * `/logout`).
     */
    issuerOrigin?: boolean;
    /**
     * Check only behind the ingress. Elsewhere the route keeps what it has always relied on (for
     * `/logout`, its double-submit confirmation token) and no origin check is added.
     */
    ingressOnly?: boolean;
  } = {}
) {
  const today = csrfProtectionMiddleware(
    options.additionalOrigin ? { isAdditionalAllowedOrigin: options.additionalOrigin } : {}
  );
  return async (c: C, next: Next) => {
    if (!hasIngressOriginEvidence(c.env)) return options.ingressOnly ? next() : today(c, next);
    const method = c.req.method.toUpperCase();
    // Safe methods change nothing; the login origin is not resolved for them.
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    let loginOrigin: string;
    try {
      loginOrigin = await resolveTenantLoginOrigin(c.env, getTenantIdFromContext(c));
    } catch {
      return c.json(
        { error: 'temporarily_unavailable', error_description: 'login_origin_unavailable' },
        503,
        { 'Cache-Control': 'no-store' }
      );
    }
    const allowed = [loginOrigin];
    if (options.issuerOrigin) {
      const issuer = issuerOriginOf(c.env.ISSUER_URL);
      if (issuer && issuer !== loginOrigin) allowed.push(issuer);
    }
    return csrfProtectionMiddleware({
      resolveAllowedOrigins: () => allowed,
      isAdditionalAllowedOrigin: options.additionalOrigin ?? (async () => false),
      presentedOrigin: awsPresentedOrigin,
    })(c, next);
  };
}
