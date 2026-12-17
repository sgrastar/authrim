/**
 * The path lists the router sends to the login UI and to the admin UI. They live here so a
 * runtime that serves the same paths from another ingress can be checked against them.
 */

/** Login UI paths proxied when the login UI path proxy is enabled. */
export const LOGIN_UI_PATHS: readonly string[] = [
  '/discover',
  '/invite',
  '/login',
  '/signup',
  '/consent',
  '/device',
  '/ciba',
  '/reauth',
  '/verify-email-code',
  '/error',
  '/logged-out',
  '/logout-complete',
  '/api/set-language',
  '/callback',
  '/statements',
  '/enroll',
];

/** Login UI SvelteKit static assets use a dedicated namespace to avoid /_app collisions. */
export const LOGIN_UI_ASSET_PREFIX = '/_authrim_login';

/** Admin UI SvelteKit static assets use a dedicated namespace. */
export const ADMIN_UI_ASSET_PREFIX = '/_authrim_admin';

/** Route patterns the admin UI answers. */
export const ADMIN_UI_ROUTE_PATTERNS: readonly string[] = [
  '/admin',
  '/admin/*',
  '/setup/*',
  '/geo/*',
  `${ADMIN_UI_ASSET_PREFIX}/*`,
];
