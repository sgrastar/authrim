/**
 * One line per request the API function answers, whatever answered it: joined to API Gateway's
 * access log (which has no path, since paths carry user and client ids) by the request id.
 *
 * The line's route is a template. A path segment is written only where a known route has that very
 * literal at that position; every other segment is `:id`. A path no known route matches is masked
 * whole: a word that is a route's literal elsewhere may be somebody's identifier here.
 */
import type { LambdaEvent } from 'hono/aws-lambda';
import { AWS_ROUTE_INVENTORY } from '../ingress/route-inventory';
import { SERVING_LAMBDA_LOG_LEVEL } from './application-log-level';

/** Which side answered; `none`: refused before one was chosen, or the function is not loaded. */
export type AwsRequestSide = 'admin' | 'tenant' | 'ui-public' | 'none';

const MASK = ':id';
const MAX_TEMPLATE_LENGTH = 200;
const LITERAL = /^[a-z.-]{1,64}$/u;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

interface KnownRoute {
  /** Undefined: any method. */
  method: string | undefined;
  /** Null: a parameter. */
  segments: ReadonlyArray<string | null>;
  /** Also matches deeper paths, whose further segments are masked. */
  prefix: boolean;
  /** The route's own test, where its shape alone says too little (a parameter excludes names). */
  path?: RegExp;
}

/** A route as `METHOD /path/:param`, with its own test of the path where it has one. */
export type AwsRouteEntry = string | { readonly route: string; readonly path: RegExp };

function segmentsOf(path: string): string[] {
  return path.split('/').slice(1);
}

/** `METHOD /path/:param`, as the entry points list their routes. */
function parseRoute(entry: AwsRouteEntry): KnownRoute {
  const route = typeof entry === 'string' ? entry : entry.route;
  const space = route.indexOf(' ');
  return {
    ...(typeof entry === 'string' ? {} : { path: entry.path }),
    method: route.slice(0, space),
    segments: segmentsOf(route.slice(space + 1)).map((part) =>
      part.startsWith(':') ? null : part
    ),
    prefix: false,
  };
}

/**
 * The console's sign-in, invitation and setup routes (`@authrim/ar-auth`, which does not export
 * its lists). All are literal; one missing here is only masked.
 */
export const ADMIN_SIGN_IN_ROUTES = [
  'POST /api/admin/auth/passkey/options',
  'POST /api/admin/auth/passkey/verify',
  'GET /api/admin/auth/methods',
  'POST /api/admin/invitations/redeem',
  'POST /api/admin/invitations/passkey/options',
  'POST /api/admin/invitations/passkey/register',
  'POST /api/admin/invitations/activate',
  'POST /api/admin/setup-token/verify',
  'POST /api/admin/setup-token/passkey/options',
  'POST /api/admin/setup-token/passkey/complete',
] as const;

const knownRoutes: KnownRoute[] = [
  ...AWS_ROUTE_INVENTORY.map((entry) => {
    const wildcard = entry.pattern.endsWith('/*');
    return {
      method: undefined,
      segments: [
        ...segmentsOf(wildcard ? entry.pattern.slice(0, -2) : entry.pattern),
        ...(wildcard ? [null] : []),
      ],
      prefix: entry.match === 'prefix',
    };
  }),
  ...ADMIN_SIGN_IN_ROUTES.map(parseRoute),
];
const notedSources = new Set<string>();

/**
 * Add an entry point's route list, once per `source`. Given by whoever loaded the entry point: this
 * module loads none, so a request that needs none of them does not pay for one.
 */
export function noteAwsRoutes(source: string, routes: () => readonly AwsRouteEntry[]): void {
  if (notedSources.has(source)) return;
  try {
    knownRoutes.push(...routes().map(parseRoute));
    notedSources.add(source);
  } catch {
    // Without the list its paths are masked; the request itself must not fail.
  }
}

/** What `AWS_ADMIN_API_PROFILES` of the Admin API package holds. */
export type AdminRouteProfiles = Readonly<
  Record<
    string,
    {
      readonly exact: ReadonlySet<string>;
      readonly patterns: ReadonlyArray<{ readonly method: string; readonly path: RegExp }>;
    }
  >
>;

/** The Admin API's profiles as `METHOD /path/:id`. */
export function adminProfileRoutes(profiles: AdminRouteProfiles): string[] {
  return adminProfileRouteEntries(profiles).map((entry) =>
    typeof entry === 'string' ? entry : entry.route
  );
}

/**
 * The same, each pattern with its own test: a shape such as `/users/:id/profile` also fits a path
 * the pattern refuses (`/users/operations/profile`, another route's), whose last word is then an
 * identifier.
 */
export function adminProfileRouteEntries(profiles: AdminRouteProfiles): AwsRouteEntry[] {
  const routes = new Map<string, AwsRouteEntry>();
  for (const profile of Object.values(profiles)) {
    for (const entry of profile.exact) routes.set(entry, entry);
    for (const { method, path } of profile.patterns) {
      const parts = path.source
        // The names a parameter excludes; the only groups in these patterns, and one holds a slash.
        .replace(/\(\?!\(\?:[^()]*\)(?:\\?\/|\$)\)/gu, '')
        .replace(/^\^|\$$/gu, '')
        .split(/\\?\//u)
        .slice(1)
        .map((part) => (LITERAL.test(part) ? part : MASK));
      const route = `${method} /${parts.join('/')}`;
      routes.set(`${route} ${path.source}`, { route, path });
    }
  }
  return [...routes.values()];
}

function matches(
  route: KnownRoute,
  method: string,
  path: string,
  segments: readonly string[]
): boolean {
  if (route.method !== undefined && route.method !== method && method !== 'OPTIONS') return false;
  if (route.path && !route.path.test(path)) return false;
  if (
    route.prefix
      ? segments.length < route.segments.length
      : segments.length !== route.segments.length
  )
    return false;
  return route.segments.every((part, index) => part === null || part === segments[index]);
}

/** The route of a request with everything that could identify anyone masked; see above. */
export function awsRouteTemplate(method: string, path: string): string {
  const segments = segmentsOf(path);
  let best: KnownRoute | undefined;
  let bestLiterals = 0;
  for (const route of knownRoutes) {
    if (!matches(route, method, path, segments)) continue;
    const literals = route.segments.filter((part) => part !== null).length;
    if (best && literals <= bestLiterals) continue;
    best = route;
    bestLiterals = literals;
  }
  if (path === '/') return '/';
  const template = segments
    .map((segment, index) =>
      best?.segments[index] === segment && LITERAL.test(segment) ? segment : MASK
    )
    .join('/');
  return `/${template}`.slice(0, MAX_TEMPLATE_LENGTH);
}

const sides = new WeakMap<object, AwsRequestSide>();

/** Record which side answers the request of this Lambda event. */
export function noteAwsRequestSide(event: object | undefined, side: AwsRequestSide): void {
  if (event) sides.set(event, side);
}

function writeRequestLine(event: LambdaEvent, status: number | undefined, startedAt: number): void {
  try {
    const context = event.requestContext as {
      requestId?: unknown;
      http?: { method?: unknown };
    };
    const method = typeof context.http?.method === 'string' ? context.http.method : '';
    const path = 'rawPath' in event && typeof event.rawPath === 'string' ? event.rawPath : '';
    const requestId = context.requestId;
    process.stdout.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: SERVING_LAMBDA_LOG_LEVEL,
        event: 'authrim.aws_request',
        ...(typeof requestId === 'string' && /^[A-Za-z0-9_=+/-]{1,128}$/u.test(requestId)
          ? { requestId }
          : {}),
        method: METHODS.has(method) ? method : 'OTHER',
        route: awsRouteTemplate(method, path),
        ...(status !== undefined ? { status } : {}),
        durationMs: Date.now() - startedAt,
        side: sides.get(event) ?? 'none',
      }) + '\n'
    );
  } catch {
    // A diagnostic failure must not change the response.
  }
}

/** Log each request `handler` answers, after it answered (loading failures' 503 included). */
export function withAwsRequestLog<Rest extends unknown[], Result extends { statusCode: number }>(
  handler: (event: LambdaEvent, ...rest: Rest) => Promise<Result>
): (event: LambdaEvent, ...rest: Rest) => Promise<Result> {
  return async (event, ...rest) => {
    const startedAt = Date.now();
    let status: number | undefined;
    try {
      const result = await handler(event, ...rest);
      status = result.statusCode;
      return result;
    } finally {
      writeRequestLine(event, status, startedAt);
    }
  };
}
