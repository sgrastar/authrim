import { protocolSurface, type Env, type OidcProtocolSurface } from '@authrim/ar-lib-core';
import app from './index';

/**
 * The ar-auth routes of an end user's sign-in that an AWS ingress may expose: an OpenID Connect
 * authorization code sign-in with a passkey, and the calls the login UI makes for it.
 *
 * - `/authorize` (GET and POST), and the consent screen's read and answer (`/auth/consent`);
 * - the login challenge read and the session status read the login UI makes;
 * - the sign-in Flow's interaction calls (start, submit, back, cancel, authenticate);
 * - the Direct Auth passkey sign-in (start, finish) and the managed session it ends with;
 * - the public consent statement read and the passkey enrolment link's three calls;
 * - an invitation's three calls: what the sign-up page reads of it, and the code that proves its
 *   email address;
 * - RP-initiated logout (`/logout`, GET and POST) and the login UI's Direct Auth logout.
 *
 * Back-channel logout from an app (`/logout/backchannel`) and the session management iframe
 * (`/session/check`) are not among them: the runtime's surface does not mount logout
 * propagation or session management.
 *
 * The existing Hono app still owns request context, CSRF, rate limits and the handlers. This
 * entrypoint only narrows which of its routes reach it, refuses to run without the runtime ports
 * the routes read on AWS, and refuses an authorization request that asks for something the
 * runtime's declared protocol surface does not mount (see `refuseUnmounted`) before the app runs,
 * so nothing is stored for it.
 *
 * A route shape has path parameters of unreserved URL characters: a percent-encoded or
 * multi-segment value, a trailing slash or another method is refused here rather than reasoned
 * about.
 */
const PARAM = '[A-Za-z0-9._~-]+';

interface RouteShape {
  readonly method: 'GET' | 'POST';
  /** The route as the app registers it, for route tests. */
  readonly route: string;
  readonly path: RegExp;
}

function shape(method: RouteShape['method'], route: string): RouteShape {
  return { method, route, path: new RegExp(`^${route.replace(/:[a-z_]+/gu, PARAM)}$`, 'u') };
}

const AUTHORIZE_PATH = '/authorize';
const LOGOUT_PATH = '/logout';

const ROUTES: readonly RouteShape[] = Object.freeze([
  shape('GET', '/api/v1/consent-statements/:slug'),
  shape('GET', '/api/v1/registration-fields'),
  shape('GET', '/api/v1/invitations/validate'),
  shape('POST', '/api/v1/invitations/email-verification/send'),
  shape('POST', '/api/v1/invitations/email-verification/verify'),
  shape('POST', '/api/v1/auth/passkey-enrolment/options'),
  shape('POST', '/api/v1/auth/passkey-enrolment/verify'),
  shape('POST', '/api/v1/auth/passkey-enrolment/status'),
  shape('GET', AUTHORIZE_PATH),
  shape('POST', AUTHORIZE_PATH),
  shape('GET', '/auth/login-challenge'),
  shape('GET', '/api/sessions/status'),
  shape('POST', '/api/v1/login/interactions/start'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/submit'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/back'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/cancel'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/authenticate'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/email-verification/send'),
  shape('POST', '/api/v1/login/interactions/:interaction_id/email-verification/verify'),
  shape('POST', '/api/v1/auth/direct/passkey/login/start'),
  shape('POST', '/api/v1/auth/direct/passkey/login/finish'),
  shape('POST', '/api/v1/auth/direct/passkey/signup/start'),
  shape('POST', '/api/v1/auth/direct/passkey/signup/finish'),
  shape('POST', '/api/v1/auth/direct/email-code/send'),
  shape('POST', '/api/v1/auth/direct/email-code/verify'),
  shape('POST', '/api/v1/auth/account-provisioning/status'),
  shape('POST', '/api/v1/auth/direct/session'),
  shape('GET', '/auth/consent'),
  shape('POST', '/auth/consent'),
  shape('GET', LOGOUT_PATH),
  shape('POST', LOGOUT_PATH),
  shape('POST', '/api/v1/auth/direct/logout'),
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

function json(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

function unavailable(reason: string): Response {
  return json(503, 'temporarily_unavailable', reason);
}

/** Far above any authorization request a browser posts (a signed request object included). */
const MAX_AUTHORIZE_FORM_BYTES = 64 * 1024;
const PAR_REQUEST_URI_PREFIX = 'urn:ietf:params:oauth:request_uri:';

function decodeBase64Url(value: string): string {
  const base64 = value.replace(/-/gu, '+').replace(/_/gu, '/');
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='));
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
}

/** A request object's claims, decoded without verification: used only to refuse, never to admit. */
function requestObjectClaims(value: string): Record<string, unknown> | null {
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(decodeBase64Url(parts[1])) as unknown;
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The authorization request's parameters: the query, or the form of a POST; null: unreadable. */
async function authorizationParameters(request: Request): Promise<URLSearchParams | null> {
  if (request.method.toUpperCase() !== 'POST') return new URL(request.url).searchParams;
  const contentType = request.headers.get('content-type') ?? '';
  // Not a form: the handler answers it as it always does.
  if (!contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
    return new URLSearchParams();
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_AUTHORIZE_FORM_BYTES) return null;
  let body: string;
  try {
    body = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(body).byteLength > MAX_AUTHORIZE_FORM_BYTES) return null;
  return new URLSearchParams(body);
}

/** Space-separated values in a stable order, so `id_token code` and `code id_token` compare equal. */
function normalizedSet(value: string): string {
  return value.split(' ').filter(Boolean).sort().join(' ');
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export interface AuthorizationRefusal {
  status: number;
  error: string;
  code: string;
}

/**
 * The refusal of an authorization request that asks for something the surface does not mount,
 * or null. Checked on the request's own parameters and on those of a request object by value
 * (which the handler would merge over them): a refusal never depends on that object's signature,
 * so an unverified object can only cause a refusal, never an admission.
 */
export function refuseUnmounted(
  surface: OidcProtocolSurface,
  params: URLSearchParams
): AuthorizationRefusal | null {
  const requestUri = params.get('request_uri');
  if (present(requestUri)) {
    const isPar = (requestUri ?? '').startsWith(PAR_REQUEST_URI_PREFIX);
    const mounted = surface.features.includes(isPar ? 'par' : 'request_uri_https');
    if (!mounted) {
      return {
        status: 400,
        error: 'invalid_request_uri',
        code: isPar ? 'par_unavailable' : 'request_uri_unavailable',
      };
    }
  }
  const requestObject = params.get('request');
  let inner: Record<string, unknown> = {};
  if (present(requestObject)) {
    const value = requestObject ?? '';
    if (value.split('.').length === 5 && !surface.features.includes('request_object_encryption')) {
      return {
        status: 400,
        error: 'invalid_request_object',
        code: 'request_object_encryption_unavailable',
      };
    }
    if (!surface.requestObjects.byValue) {
      return { status: 400, error: 'request_not_supported', code: 'request_object_unavailable' };
    }
    inner = requestObjectClaims(value) ?? {};
    if (present(inner.request_uri) && !surface.features.includes('request_uri_https')) {
      return { status: 400, error: 'invalid_request_object', code: 'request_uri_unavailable' };
    }
  }
  const read = (name: string): string[] => {
    const values: string[] = [];
    const outer = params.get(name);
    if (present(outer)) values.push(outer as string);
    const nested = inner[name];
    if (typeof nested === 'string') {
      if (nested !== '') values.push(nested);
    } else if (present(nested)) {
      values.push(JSON.stringify(nested));
    }
    return values;
  };
  const responseTypes = new Set(surface.responseTypes.map(normalizedSet));
  if (read('response_type').some((value) => !responseTypes.has(normalizedSet(value)))) {
    return { status: 400, error: 'unsupported_response_type', code: 'response_type_unavailable' };
  }
  if (read('response_mode').some((value) => !surface.responseModes.includes(value))) {
    return { status: 400, error: 'invalid_request', code: 'response_mode_unavailable' };
  }
  if (
    read('prompt').some((value) => value.split(' ').includes('create')) &&
    !surface.features.includes('prompt_create')
  ) {
    return { status: 400, error: 'invalid_request', code: 'prompt_create_unavailable' };
  }
  const byFeature: ReadonlyArray<
    readonly [string, OidcProtocolSurface['features'][number], string]
  > = [
    ['claims', 'claims_parameter', 'invalid_request'],
    ['authorization_details', 'rar', 'invalid_authorization_details'],
    ['dpop_jkt', 'dpop', 'invalid_request'],
    ['resource', 'resource_indicators', 'invalid_target'],
    // The handler reads `audience` as the same target as `resource`.
    ['audience', 'resource_indicators', 'invalid_target'],
  ];
  for (const [name, feature, error] of byFeature) {
    if (read(name).length > 0 && !surface.features.includes(feature)) {
      return { status: 400, error, code: `${feature}_unavailable` };
    }
  }
  return null;
}

/**
 * The caller supplies the tenant's Env with its data ports (tenant metadata and Core reads go
 * through them), its auth ports (challenges, sessions, codes and rate limits), its key ports and
 * its declared protocol surface.
 */
export async function fetchAwsOidcEndUser(
  request: Request,
  env: Env,
  context: ExecutionContext
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsOidcEndUserRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (!env.RUNTIME_DATA_PORTS) return unavailable('runtime_data_ports_unavailable');
  if (!env.AUTH_RUNTIME_PORTS) return unavailable('auth_runtime_ports_unavailable');
  const isLogout = pathname === LOGOUT_PATH;
  if ((pathname !== AUTHORIZE_PATH && !isLogout) || request.method.toUpperCase() === 'OPTIONS') {
    return app.fetch(request, env, context);
  }
  // The authorization request and logout both verify what the tenant's keys signed (a request
  // object, an id_token_hint) and are served only where the surface mounts their endpoint.
  if (!env.KEY_RUNTIME_PORTS) return unavailable('key_runtime_ports_unavailable');
  const surface = protocolSurface(env);
  if (surface === null || surface === 'malformed') {
    return unavailable('oidc_protocol_surface_unavailable');
  }
  if (!surface.endpoints.includes(isLogout ? 'end_session' : 'authorization')) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  // Logout finds an app's session by the sid its ID token carries, and the session's apps, in
  // this store: without it no session could be found to end.
  if (isLogout) {
    if (!env.AUTH_RUNTIME_PORTS.sessionClients)
      return unavailable('session_client_store_unavailable');
    return app.fetch(request, env, context);
  }
  // The body is read once here; the handler gets an unread copy.
  const forwarded =
    request.method.toUpperCase() === 'POST'
      ? // The clone's type differs only in the platform's request metadata typings, which some
        // packages compiling this file see and others do not.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        (request.clone() as unknown as Request)
      : request;
  const params = await authorizationParameters(request);
  if (params === null) return json(400, 'invalid_request', 'Failed to parse request body');
  const refusal = refuseUnmounted(surface, params);
  if (refusal) return json(refusal.status, refusal.error, refusal.code);
  return app.fetch(forwarded, env, context);
}
