import type { Env } from '@authrim/ar-lib-core';
import app from './index';

/**
 * The UserInfo endpoint as an AWS ingress may expose it: `GET /userinfo`, `POST /userinfo` (the
 * access token in the form body) and the CORS preflight of the same path.
 *
 * The handler, its middleware (request context, rate limit, security headers, CORS) and its
 * answers are the ones Cloudflare runs. This entrypoint only narrows what reaches them, and it
 * refuses to run without the runtime ports the handler reads (without them it would fall back to
 * Cloudflare bindings that do not exist on AWS).
 *
 * Matching is on the pathname exactly as received: no decoding, no trailing-slash folding. The
 * app's other routes (health, the protected resource and customer profile routes) are not served.
 */
const USERINFO_PATH = '/userinfo';
const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'OPTIONS']);

/** The routes of this entrypoint, as `METHOD /path` (for route tests). */
export const AWS_USERINFO_ROUTES: readonly string[] = Object.freeze([
  `GET ${USERINFO_PATH}`,
  `POST ${USERINFO_PATH}`,
]);

export function isAwsUserinfoRoute(method: string, pathname: string): boolean {
  return METHODS.has(method.toUpperCase()) && pathname === USERINFO_PATH;
}

function answer(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

/** The ports UserInfo reads on AWS, each named when missing. */
function missingPort(env: Env): string | null {
  if (!env.RUNTIME_DATA_PORTS) return 'runtime_data_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS) return 'auth_runtime_ports_unavailable';
  if (!env.KEY_RUNTIME_PORTS) return 'key_runtime_ports_unavailable';
  // A token whose revocation cannot be read is not accepted, so the store must exist.
  if (!env.AUTH_RUNTIME_PORTS.tokenRevocation) return 'token_revocation_state_unavailable';
  // A token issued under a sign-in is admitted against the account's authentication state.
  if (!env.AUTH_RUNTIME_PORTS.sessionRevocation) return 'session_revocation_state_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.rateLimit && env.ENABLE_RATE_LIMIT !== 'false') {
    return 'auth_runtime_rate_limit_unavailable';
  }
  return null;
}

/**
 * The caller supplies the tenant's Env with its data ports (clients and accounts are read through
 * them), its auth ports (revocation, authentication state, rate limits) and its key ports
 * (verification and signing).
 */
export async function fetchAwsUserinfo(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsUserinfoRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const missing = missingPort(env);
  if (missing) return answer(503, 'temporarily_unavailable', missing);
  return app.fetch(request, env, context);
}
