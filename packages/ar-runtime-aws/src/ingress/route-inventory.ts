/**
 * Every public path an AWS environment knows, with who answers it and from which stage on. The
 * same data (route-inventory.json) drives the API's host dispatch, the edge behaviours of each
 * public host and the route tests, so a path is added in one place.
 *
 * Pattern semantics:
 * - `exact`: the path equals the pattern.
 * - `prefix` with a pattern ending in `/*`: the path starts with the pattern without the `*`.
 * - `prefix` with any other pattern: the path equals the pattern or starts with it plus `/`
 *   (as the Cloudflare router registers its login UI paths).
 */
import inventoryJson from './route-inventory.json';
import { isServedAtStage, type AwsRouteServedFrom, type AwsRuntimeStage } from '../stage';

export type AwsRouteRole = 'admin' | 'login-ui' | 'api';
export type AwsRouteOrigin =
  | 'console-static'
  | 'console-lambda'
  | 'login-static'
  | 'login-lambda'
  | 'api';

export interface AwsRouteInventoryEntry {
  pattern: string;
  match: 'exact' | 'prefix';
  role: AwsRouteRole;
  origin: AwsRouteOrigin;
  /** The separate login host (login origin other than the issuer's) routes this path. */
  servedOnSeparateLoginHost: boolean;
  /**
   * A login UI path that only works on the tenant's login origin, because what it does is bound to
   * that origin (a passkey enrolment link). The issuer host has the other login UI paths in every
   * layout, but this one only when it is the login host too.
   */
  loginOriginOnly?: true;
  /**
   * A login UI path served only when the query carries this parameter with a value, and refused
   * otherwise: `/discover` opens an invitation link, but there is no tenant directory to choose
   * from without one. CloudFront cannot tell the two apart, so the login UI's gate does.
   */
  requiredQueryParameter?: string;
  servedFrom: AwsRouteServedFrom;
  /** The Cloudflare router list the path belongs to, when it is one of them. */
  cloudflareRouterList?: 'LOGIN_UI_PATHS' | 'ADMIN';
  aws: 'supported' | 'refused';
  /** For a refused path: the later stage of work it waits for. */
  refusedUntil?: 'F' | 'G';
}

const REQUIRED_KEYS = [
  'pattern',
  'match',
  'role',
  'origin',
  'servedOnSeparateLoginHost',
  'servedFrom',
  'aws',
] as const;
const OPTIONAL_KEYS = [
  'loginOriginOnly',
  'requiredQueryParameter',
  'cloudflareRouterList',
  'refusedUntil',
] as const;
const ROLES: readonly string[] = ['admin', 'login-ui', 'api'];
const ORIGINS: readonly string[] = [
  'console-static',
  'console-lambda',
  'login-static',
  'login-lambda',
  'api',
];
const SERVED_FROM: readonly string[] = ['existing', 'A', 'B1', 'B2', 'C', 'D'];

function invalid(): never {
  throw new Error('aws_route_inventory_invalid');
}

/** Validate one entry: exact keys, known values, a refused entry names what it waits for. */
function parseEntry(value: unknown): AwsRouteInventoryEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  const allowed = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);
  if (Object.keys(record).some((key) => !allowed.has(key))) invalid();
  if (REQUIRED_KEYS.some((key) => !(key in record))) invalid();
  const { pattern, match, role, origin, servedOnSeparateLoginHost, servedFrom, aws } = record;
  if (typeof pattern !== 'string' || !/^\/[A-Za-z0-9._\-/]*(?:\*)?$/u.test(pattern)) invalid();
  if (match !== 'exact' && match !== 'prefix') invalid();
  if (match === 'exact' && pattern.endsWith('*')) invalid();
  if (pattern.endsWith('*') && !pattern.endsWith('/*')) invalid();
  if (typeof role !== 'string' || !ROLES.includes(role)) invalid();
  if (typeof origin !== 'string' || !ORIGINS.includes(origin)) invalid();
  if (typeof servedOnSeparateLoginHost !== 'boolean') invalid();
  if (typeof servedFrom !== 'string' || !SERVED_FROM.includes(servedFrom)) invalid();
  if (aws !== 'supported' && aws !== 'refused') invalid();
  const { loginOriginOnly } = record;
  if ('loginOriginOnly' in record && (loginOriginOnly !== true || role !== 'login-ui')) invalid();
  const { requiredQueryParameter } = record;
  if (
    'requiredQueryParameter' in record &&
    (typeof requiredQueryParameter !== 'string' ||
      !/^[a-z][a-z_]*$/u.test(requiredQueryParameter) ||
      role !== 'login-ui' ||
      aws !== 'supported')
  )
    invalid();
  const list = record.cloudflareRouterList;
  if (list !== undefined && list !== 'LOGIN_UI_PATHS' && list !== 'ADMIN') invalid();
  const refusedUntil = record.refusedUntil;
  if (aws === 'refused' ? refusedUntil !== 'F' && refusedUntil !== 'G' : refusedUntil !== undefined)
    invalid();
  return {
    pattern,
    match,
    role: role as AwsRouteRole,
    origin: origin as AwsRouteOrigin,
    servedOnSeparateLoginHost,
    ...(loginOriginOnly === true ? { loginOriginOnly } : {}),
    ...(typeof requiredQueryParameter === 'string' ? { requiredQueryParameter } : {}),
    servedFrom: servedFrom as AwsRouteServedFrom,
    ...(list !== undefined ? { cloudflareRouterList: list } : {}),
    aws,
    ...(refusedUntil !== undefined ? { refusedUntil: refusedUntil as 'F' | 'G' } : {}),
  };
}

/** Parse a whole inventory document (`{ entries: [...] }`); patterns are unique. */
export function parseAwsRouteInventory(value: unknown): readonly AwsRouteInventoryEntry[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !Array.isArray(record.entries)) invalid();
  const entries = record.entries.map(parseEntry);
  if (new Set(entries.map((entry) => entry.pattern)).size !== entries.length) invalid();
  return Object.freeze(entries.map((entry) => Object.freeze(entry)));
}

export const AWS_ROUTE_INVENTORY: readonly AwsRouteInventoryEntry[] =
  parseAwsRouteInventory(inventoryJson);

/** Whether `path` (a URL pathname, as the URL parser gives it) falls under `entry`. */
export function matchesInventoryEntry(entry: AwsRouteInventoryEntry, path: string): boolean {
  if (entry.match === 'exact') return path === entry.pattern;
  if (entry.pattern.endsWith('/*')) return path.startsWith(entry.pattern.slice(0, -1));
  return path === entry.pattern || path.startsWith(`${entry.pattern}/`);
}

/** The entries a stage serves: supported and reached by `stage`. */
export function inventoryForStage(stage: AwsRuntimeStage): readonly AwsRouteInventoryEntry[] {
  return AWS_ROUTE_INVENTORY.filter(
    (entry) => entry.aws === 'supported' && isServedAtStage(entry.servedFrom, stage)
  );
}

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * An API path the tenant runtime serves at `stage`. The method is only checked to be an HTTP
 * method: which methods a route answers is decided by the handler mounted for it.
 */
export function isServedApiPath(method: string, path: string, stage: AwsRuntimeStage): boolean {
  if (!HTTP_METHODS.has(method.toUpperCase())) return false;
  return inventoryForStage(stage).some(
    (entry) => entry.role === 'api' && matchesInventoryEntry(entry, path)
  );
}

/** The API entry a tenant path falls under at `stage`, if any. */
export function servedApiEntry(
  path: string,
  stage: AwsRuntimeStage
): AwsRouteInventoryEntry | undefined {
  return inventoryForStage(stage).find(
    (entry) => entry.role === 'api' && matchesInventoryEntry(entry, path)
  );
}

/** A path of the admin console or the Admin API. */
export function isAdminPath(path: string): boolean {
  return AWS_ROUTE_INVENTORY.some(
    (entry) => entry.role === 'admin' && matchesInventoryEntry(entry, path)
  );
}

/** A path the login UI answers (whether AWS supports it yet or not). */
export function isLoginUiPath(path: string): boolean {
  return AWS_ROUTE_INVENTORY.some(
    (entry) => entry.role === 'login-ui' && matchesInventoryEntry(entry, path)
  );
}

const hasRequiredQuery = (entry: AwsRouteInventoryEntry, query?: URLSearchParams): boolean =>
  entry.requiredQueryParameter === undefined || !!query?.get(entry.requiredQueryParameter);

/**
 * A path the login UI answers at `stage`: supported, and reached by it. `onLoginOrigin` is whether
 * the host asked is a login origin: false for an issuer host apart from the login host, which has
 * no path bound to the login origin. `query` is the request's query; without one, a path that needs
 * a parameter is not served.
 */
export function isServedLoginUiPath(
  path: string,
  stage: AwsRuntimeStage,
  onLoginOrigin = true,
  query?: URLSearchParams
): boolean {
  return inventoryForStage(stage).some(
    (entry) =>
      entry.role === 'login-ui' &&
      (onLoginOrigin || !entry.loginOriginOnly) &&
      hasRequiredQuery(entry, query) &&
      matchesInventoryEntry(entry, path)
  );
}

/**
 * The API paths a separate login host forwards to the API: the only paths where a request may
 * arrive with the login UI's signed statement.
 */
export function isLoginApiPath(path: string): boolean {
  return AWS_ROUTE_INVENTORY.some(
    (entry) =>
      entry.role === 'api' && entry.servedOnSeparateLoginHost && matchesInventoryEntry(entry, path)
  );
}

/**
 * The refused login UI entry `path` falls under, for the login host to answer 404 with: one AWS does
 * not support, or one asked for without the query parameter it needs.
 */
export function loginUiRefusedPath(
  path: string,
  query?: URLSearchParams
): AwsRouteInventoryEntry | undefined {
  return AWS_ROUTE_INVENTORY.find(
    (entry) =>
      entry.role === 'login-ui' &&
      (entry.aws === 'refused' || !hasRequiredQuery(entry, query)) &&
      matchesInventoryEntry(entry, path)
  );
}

/**
 * The inventory against the Cloudflare router's lists: every login UI path classified exactly once,
 * and the admin entries equal to the admin UI patterns. Throws the first difference found.
 */
export function assertInventoryMatchesRouter(router: {
  loginUiPaths: readonly string[];
  adminUiRoutePatterns: readonly string[];
}): void {
  const login = AWS_ROUTE_INVENTORY.filter(
    (entry) => entry.cloudflareRouterList === 'LOGIN_UI_PATHS'
  );
  for (const path of router.loginUiPaths) {
    const matches = login.filter((entry) => entry.pattern === path);
    if (matches.length !== 1)
      throw new Error(`aws_route_inventory_login_path_unclassified:${path}`);
  }
  for (const entry of login) {
    if (!router.loginUiPaths.includes(entry.pattern))
      throw new Error(`aws_route_inventory_login_path_unknown:${entry.pattern}`);
  }
  const admin = AWS_ROUTE_INVENTORY.filter((entry) => entry.cloudflareRouterList === 'ADMIN')
    .map((entry) => entry.pattern)
    .sort();
  const expected = [...router.adminUiRoutePatterns].sort();
  if (admin.length !== expected.length || admin.some((pattern, i) => pattern !== expected[i]))
    throw new Error('aws_route_inventory_admin_paths_differ');
}
