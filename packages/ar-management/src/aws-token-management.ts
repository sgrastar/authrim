import type { Env } from '@authrim/ar-lib-core';
import { app } from './index';

/**
 * Token revocation (RFC 7009, `POST /revoke`), its batch form (`POST /revoke/batch`) and token
 * introspection (RFC 7662, `POST /introspect`) as an AWS ingress may expose them, plus the CORS
 * preflight of the same paths.
 *
 * The handlers, their middleware (request context, rate limits, security headers, CORS) and their
 * answers are the ones Cloudflare runs; on a runtime with ports they read every state through the
 * ports and answer a store that cannot be read with 503. This entrypoint only narrows what reaches
 * them: other paths and methods are not found, a body of another media type or past its size
 * limit is refused before the app runs, and the entrypoint refuses to run without the runtime
 * ports these handlers read (without them they would fall back to Cloudflare bindings that do not
 * exist on AWS).
 *
 * Matching is on the pathname exactly as received: no decoding, no trailing-slash folding.
 */
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';
const JSON_MEDIA_TYPE = 'application/json';

/** Each path with the one media type its body is read as, and the largest body it accepts. */
const ROUTES: ReadonlyMap<string, { mediaType: string; maxBytes: number }> = new Map([
  // A token and a client assertion are a few kilobytes each.
  ['/revoke', { mediaType: FORM_MEDIA_TYPE, maxBytes: 64 * 1024 }],
  ['/introspect', { mediaType: FORM_MEDIA_TYPE, maxBytes: 64 * 1024 }],
  // Up to the batch's token limit (100 by default) of tokens of a few kilobytes each.
  ['/revoke/batch', { mediaType: JSON_MEDIA_TYPE, maxBytes: 1024 * 1024 }],
]);

/** The routes of this entrypoint, as `METHOD /path` (for route tests). */
export const AWS_TOKEN_MANAGEMENT_ROUTES: readonly string[] = Object.freeze(
  [...ROUTES.keys()].map((path) => `POST ${path}`)
);

export function isAwsTokenManagementRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  return (verb === 'POST' || verb === 'OPTIONS') && ROUTES.has(pathname);
}

function answer(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

/** The ports these endpoints read on AWS, each named when missing. */
function missingPort(env: Env): string | null {
  if (!env.RUNTIME_DATA_PORTS) return 'runtime_data_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS) return 'auth_runtime_ports_unavailable';
  if (!env.KEY_RUNTIME_PORTS) return 'key_runtime_ports_unavailable';
  // An access token is revoked, and read as revoked, in the revocation store.
  if (!env.AUTH_RUNTIME_PORTS.tokenRevocation) return 'token_revocation_state_unavailable';
  // A refresh token is revoked, and read as live, in its family store.
  if (!env.AUTH_RUNTIME_PORTS.refreshTokens) return 'refresh_family_store_unavailable';
  // An introspected token issued under a sign-in is admitted against the account's state.
  if (!env.AUTH_RUNTIME_PORTS.sessionRevocation) return 'session_revocation_state_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.rateLimit && env.ENABLE_RATE_LIMIT !== 'false') {
    return 'auth_runtime_rate_limit_unavailable';
  }
  return null;
}

/** Whether the body is larger than `maxBytes` (it is read from a copy; the original is kept). */
async function bodyTooLarge(request: Request, maxBytes: number): Promise<boolean | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) return true;
  try {
    const bytes = await request.clone().arrayBuffer();
    return bytes.byteLength > maxBytes;
  } catch {
    return null;
  }
}

/**
 * The caller supplies the tenant's Env with its data ports (clients and accounts are read through
 * them), its auth ports (revocation, refresh families, authentication state, assertion replay,
 * rate limits) and its key ports (verification).
 */
export async function fetchAwsTokenManagement(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsTokenManagementRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const missing = missingPort(env);
  if (missing) return answer(503, 'temporarily_unavailable', missing);
  if (request.method.toUpperCase() === 'OPTIONS') return app.fetch(request, env, context);

  const route = ROUTES.get(pathname)!;
  // Only a body whose media type is exactly the one the handler reads goes on: the handlers
  // accept any media type that merely mentions it.
  const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== route.mediaType) {
    return answer(400, 'invalid_request', `Content-Type must be ${route.mediaType}`);
  }
  const tooLarge = await bodyTooLarge(request, route.maxBytes);
  if (tooLarge === null) return answer(400, 'invalid_request', 'Failed to parse request body');
  if (tooLarge) return answer(413, 'invalid_request', 'Request body is too large');
  return app.fetch(request, env, context);
}
