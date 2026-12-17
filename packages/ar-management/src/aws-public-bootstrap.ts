import type { Env } from '@authrim/ar-lib-core';
import { app } from './index';

/**
 * The public reads the login UI makes before anyone signs in, as an AWS ingress may expose them:
 * the enabled authentication methods, the tenant status and the tenant discovery entry (GET only,
 * plus the CORS preflight of the same paths).
 *
 * The handlers, their middleware (request context, rate limits, security headers, CORS) and their
 * answers are the ones Cloudflare runs. This entrypoint only narrows which routes reach them, and
 * refuses to run without the runtime ports these handlers read on AWS: without them they would
 * fall back to Cloudflare bindings that do not exist there.
 *
 * Matching is on the pathname exactly as received: no decoding, no trailing-slash folding. The
 * discovery sub-paths (e-mail, grant) and the discovery POST are not part of this set.
 */
const GET_PATHS = new Set([
  '/api/auth/authentication-methods',
  '/api/auth/tenant-status',
  '/api/auth/discovery',
]);

/** The routes of this entrypoint, as `METHOD /path` (for route tests). */
export const AWS_PUBLIC_BOOTSTRAP_ROUTES: readonly string[] = Object.freeze(
  [...GET_PATHS].map((path) => `GET ${path}`)
);

export function isAwsPublicBootstrapRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  return (verb === 'GET' || verb === 'OPTIONS') && GET_PATHS.has(pathname);
}

function unavailable(reason: string): Response {
  return Response.json(
    { error: 'temporarily_unavailable', error_description: reason },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}

/**
 * The caller supplies the tenant's Env with its data ports (the discovery entry reads the tenant
 * row through them) and its auth ports (the rate limit of these reads counts through them).
 */
export function fetchAwsPublicBootstrap(
  request: Request,
  env: Env,
  context: ExecutionContext
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsPublicBootstrapRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (!env.RUNTIME_DATA_PORTS) return unavailable('runtime_data_ports_unavailable');
  if (!env.AUTH_RUNTIME_PORTS) return unavailable('auth_runtime_ports_unavailable');
  return app.fetch(request, env, context);
}
