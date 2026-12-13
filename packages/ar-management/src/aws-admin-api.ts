import type { Env } from '@authrim/ar-lib-core';
import worker from './index';

/**
 * Which Admin API routes the AWS ingress may expose, as named profiles.
 *
 * The existing Hono app still owns authentication, CSRF, tenant resolution, permissions and the
 * `ADMIN_API_MODE=read_only` gate. A profile only narrows which of its routes reach it: it is an
 * outer allowlist, not a second authorisation layer. A later, wider profile (AWS as the primary,
 * writable side) is added as another entry of `AWS_ADMIN_API_PROFILES`; callers keep calling the
 * same two functions.
 *
 * Allowed requests go to the worker's own `fetch` (the default export of `./index`), so they take
 * the same path as on Cloudflare, wrappers included.
 *
 * Matching is on the URL pathname exactly as received: no decoding, no case folding, no
 * trailing-slash or double-slash folding. A variant of an allowed path is therefore not allowed,
 * even where the app might route it the same way.
 */
export interface AwsAdminApiProfile {
  /** `METHOD /path` entries without path parameters. */
  readonly exact: ReadonlySet<string>;
  /** One anchored pattern per route shape with path parameters. */
  readonly patterns: ReadonlyArray<{ readonly method: string; readonly path: RegExp }>;
}

/**
 * A path parameter: unreserved URL characters only. A percent-encoded parameter (which the app
 * would decode before routing) is refused rather than reasoned about.
 */
const PARAM = '[A-Za-z0-9._~-]+';

/**
 * `reserved` names static segments the app registers where this shape has its parameter
 * (`/api/admin/users/operations/:operationId` beside `/api/admin/users/:id/profile`): the app
 * would route such a path to that other handler, so the shape must not match it.
 */
function shape(
  method: string,
  path: string,
  reserved: readonly string[] = []
): { method: string; path: RegExp } {
  const param = reserved.length > 0 ? `(?!(?:${reserved.join('|')})/)${PARAM}` : PARAM;
  return { method, path: new RegExp(`^${path.replace(/:[a-z]+/gu, param)}$`, 'u') };
}

/** Static segments registered directly under `/api/admin/users/` with further segments below. */
const USERS_STATIC = ['operations'] as const;

/**
 * M0: the read-only admin console's shell, users list and user detail, Settings → General, and
 * the team's administrator list; plus signing out. Passkey sign-in itself
 * (`/api/admin/auth/*`) is served by ar-auth, not by this app.
 */
const M0: AwsAdminApiProfile = {
  exact: new Set([
    // Console shell
    'GET /api/admin/me/session',
    'POST /api/admin/logout',
    'GET /api/admin/tenants',
    'GET /api/admin/notices',
    // Users list and user detail
    'GET /api/admin/users',
    'GET /api/admin/sessions',
    'GET /api/admin/roles',
    // Settings → General (the environment banner section is read at platform scope)
    'GET /api/admin/platform/settings/environment-banner',
    // Team: the administrators list
    'GET /api/admin/admins',
  ]),
  patterns: [
    // User detail
    shape('GET', '/api/admin/users/:id'),
    shape('GET', '/api/admin/users/:id/profile', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/activity-log', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/groups', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/roles', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/effective-permissions', USERS_STATIC),
    shape('GET', '/api/admin/groups/:id'),
    // Settings → General
    shape('GET', '/api/admin/tenants/:id/info'),
  ],
};

/**
 * M1 (settings): M0 plus saving the one platform settings category the M0 console shows, the
 * environment banner. Only that exact path: each further category is added here on purpose once
 * what its save touches has been checked on AWS. Its preflight follows from the GET above.
 *
 * Plus the admin audit list, where that save's record is read back (the deployment composes the
 * admin audit log store with this profile only; without it the list answers an error). Not the
 * entry detail: it writes a sensitive-read audit record after the read, whose failure is
 * tolerated, so it would read without its own record on AWS. Composed with mode `read_write`,
 * this allowlist is the only thing between the console and every other write route.
 */
const M1_SETTINGS: AwsAdminApiProfile = {
  exact: new Set([
    ...M0.exact,
    'PATCH /api/admin/platform/settings/environment-banner',
    'GET /api/admin/admin-audit-log',
  ]),
  patterns: M0.patterns,
};

export const AWS_ADMIN_API_PROFILES = {
  m0: M0,
  m1_settings: M1_SETTINGS,
} as const satisfies Record<string, AwsAdminApiProfile>;

export type AwsAdminApiProfileName = keyof typeof AWS_ADMIN_API_PROFILES;

export const DEFAULT_AWS_ADMIN_API_PROFILE: AwsAdminApiProfileName = 'm0';

function allows(profile: AwsAdminApiProfile, method: string, pathname: string): boolean {
  if (profile.exact.has(`${method} ${pathname}`)) return true;
  return profile.patterns.some((route) => route.method === method && route.path.test(pathname));
}

/**
 * Whether the AWS ingress exposes this request. OPTIONS (a browser preflight) is exposed only
 * for a path the profile exposes with some method.
 */
export function isAwsAdminApiRoute(
  method: string,
  pathname: string,
  profileName: AwsAdminApiProfileName = DEFAULT_AWS_ADMIN_API_PROFILE
): boolean {
  const profile = AWS_ADMIN_API_PROFILES[profileName];
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') {
    return (
      [...profile.exact].some((entry) => entry.slice(entry.indexOf(' ') + 1) === pathname) ||
      profile.patterns.some((route) => route.path.test(pathname))
    );
  }
  return allows(profile, verb, pathname);
}

/**
 * The caller supplies an Env backed by durable AWS services and a waitUntil context. Ingress
 * must pass the original HTTPS URL and trusted tenant host. Anything outside the profile is
 * answered 404 before the app runs.
 */
export function fetchAwsAdminApi(
  request: Request,
  env: Env,
  context: ExecutionContext,
  profileName: AwsAdminApiProfileName = DEFAULT_AWS_ADMIN_API_PROFILE
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsAdminApiRoute(request.method, pathname, profileName)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return worker.fetch(request, env, context);
}
