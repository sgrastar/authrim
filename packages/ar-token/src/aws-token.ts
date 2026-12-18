import type { Env } from '@authrim/ar-lib-core';
import { authorizationCodeAuthorityPort } from '@authrim/ar-lib-core';
import app from './index';

/**
 * The token endpoint as an AWS ingress may expose it: `POST /token` (and the CORS preflight of the
 * same path) for the authorization code and refresh token grants only.
 *
 * The handler, its middleware (request context, rate limit, security headers, CORS) and its
 * answers are the ones Cloudflare runs. This entrypoint only narrows what reaches them: any other
 * grant type is answered `unsupported_grant_type` here, before the app, its rate limit or any store
 * is touched, and the entrypoint refuses to run without the runtime ports the grant uses (without
 * them the handler would fall back to Cloudflare bindings that do not exist on AWS).
 *
 * Matching is on the pathname exactly as received: no decoding, no trailing-slash folding.
 */
const TOKEN_PATH = '/token';
const SUPPORTED_GRANT_TYPES: readonly string[] = ['authorization_code', 'refresh_token'];
/** Far above any form a token request carries (a client assertion is a few kilobytes). */
const MAX_FORM_BYTES = 64 * 1024;

/** The routes of this entrypoint, as `METHOD /path` (for route tests). */
export const AWS_TOKEN_ROUTES: readonly string[] = Object.freeze([`POST ${TOKEN_PATH}`]);

/** The grant types this entrypoint hands to the token handler. */
export const AWS_TOKEN_GRANT_TYPES: readonly string[] = Object.freeze([...SUPPORTED_GRANT_TYPES]);

export function isAwsTokenRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  return (verb === 'POST' || verb === 'OPTIONS') && pathname === TOKEN_PATH;
}

function answer(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

/**
 * The ports the code and refresh grants read on AWS, each named when missing. The refresh store is
 * required for both: a code grant with offline access issues a refresh token into it.
 */
function missingPort(env: Env): string | null {
  if (!env.RUNTIME_DATA_PORTS) return 'runtime_data_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS) return 'auth_runtime_ports_unavailable';
  if (!env.KEY_RUNTIME_PORTS) return 'key_runtime_ports_unavailable';
  try {
    if (!authorizationCodeAuthorityPort(env)) return 'authorization_code_authority_unavailable';
  } catch {
    return 'authorization_code_authority_unavailable';
  }
  if (!env.AUTH_RUNTIME_PORTS.tokenRevocation) return 'token_revocation_state_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.sessionClients) return 'session_client_store_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.refreshTokens) return 'refresh_family_store_unavailable';
  return null;
}

const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';

/**
 * The form's grant type, or `null` for a body too large or unreadable. A grant type sent more
 * than once is not one grant type. The caller has checked that the body is a URL-encoded form.
 */
async function formGrantType(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) return null;
  let body: string;
  try {
    body = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(body).byteLength > MAX_FORM_BYTES) return null;
  const values = new URLSearchParams(body).getAll('grant_type');
  return values.length === 1 ? values[0] : '';
}

/**
 * The caller supplies the tenant's Env with its data ports (clients and accounts are read through
 * them), its auth ports (code authority, revocation, session clients, refresh families, rate
 * limits) and its key ports (signing).
 */
export async function fetchAwsToken(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsTokenRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const missing = missingPort(env);
  if (missing) return answer(503, 'temporarily_unavailable', missing);
  if (request.method.toUpperCase() === 'OPTIONS') return app.fetch(request, env, context);

  // Only a body whose media type is exactly a URL-encoded form goes on: the handler would also
  // parse another media type that merely mentions it (multipart), and that body could carry a
  // different grant type than the one read here.
  const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== FORM_MEDIA_TYPE) {
    return answer(400, 'invalid_request', `Content-Type must be ${FORM_MEDIA_TYPE}`);
  }
  // The body is read once here and handed on unchanged.
  const forwarded = request.clone();
  const grantType = await formGrantType(request);
  if (grantType === null) return answer(400, 'invalid_request', 'Failed to parse request body');
  if (!SUPPORTED_GRANT_TYPES.includes(grantType)) {
    return answer(
      400,
      'unsupported_grant_type',
      grantType ? `Grant type '${grantType}' is not supported` : 'grant_type is required'
    );
  }
  return app.fetch(forwarded, env, context);
}
