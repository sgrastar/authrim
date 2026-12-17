import type { Env } from '@authrim/ar-lib-core';
import app from './index';

/**
 * The ar-auth routes of an end user's sign-in that an AWS ingress may expose, grown stage by
 * stage. For now: the public consent statement read the login UI's statement page makes (GET, and
 * the CORS preflight of the same path), and the passkey enrolment link's three calls (POST).
 *
 * The existing Hono app still owns request context, rate limits and the handler itself. This
 * entrypoint only narrows which of its routes reach it, and refuses to run without the runtime
 * ports the routes read on AWS.
 *
 * A route shape has one path parameter of unreserved URL characters: a percent-encoded or
 * multi-segment value is refused here rather than reasoned about.
 */
const PARAM = '[A-Za-z0-9._~-]+';

interface RouteShape {
  readonly method: 'GET' | 'POST';
  /** The route as the app registers it, for route tests. */
  readonly route: string;
  readonly path: RegExp;
}

function shape(method: RouteShape['method'], route: string): RouteShape {
  return { method, route, path: new RegExp(`^${route.replace(/:[a-z]+/gu, PARAM)}$`, 'u') };
}

const ROUTES: readonly RouteShape[] = Object.freeze([
  shape('GET', '/api/v1/consent-statements/:slug'),
  shape('POST', '/api/v1/auth/passkey-enrolment/options'),
  shape('POST', '/api/v1/auth/passkey-enrolment/verify'),
  shape('POST', '/api/v1/auth/passkey-enrolment/status'),
]);

/** The routes of this entrypoint, as `METHOD /path` with the app's parameter names. */
export const AWS_OIDC_END_USER_ROUTES: readonly string[] = Object.freeze(
  ROUTES.map((item) => `${item.method} ${item.route}`)
);

export function isAwsOidcEndUserRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  // A preflight is allowed for any path one of the routes answers, whatever its method.
  if (verb === 'OPTIONS') return ROUTES.some((item) => item.path.test(pathname));
  return ROUTES.some((item) => item.method === verb && item.path.test(pathname));
}

function unavailable(reason: string): Response {
  return Response.json(
    { error: 'temporarily_unavailable', error_description: reason },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}

/**
 * The caller supplies the tenant's Env with its data ports (tenant metadata and Core reads go
 * through them) and its auth ports (rate limits count through them).
 */
export function fetchAwsOidcEndUser(
  request: Request,
  env: Env,
  context: ExecutionContext
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsOidcEndUserRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (!env.RUNTIME_DATA_PORTS) return unavailable('runtime_data_ports_unavailable');
  if (!env.AUTH_RUNTIME_PORTS) return unavailable('auth_runtime_ports_unavailable');
  return app.fetch(request, env, context);
}
