/**
 * The public hosts of an AWS environment and what each one answers.
 *
 * An environment has three public origins: the issuer, the login UI and the admin console. Any of
 * them may share a host, except that the login UI and the console may not share a host the
 * issuer is not on (the login UI calls the API through its own host, and a console-only host
 * forwards no tenant path). Hosts are looked up by their exact lower-case `host` (with the port,
 * if the origin has one); there is no suffix or wildcard match.
 */
import type { AwsRuntimeStage } from '../stage';
import { isAdminPath, isLoginUiPath, isServedApiPath, servedApiEntry } from './route-inventory';

export type AwsHostRole = 'issuer' | 'login' | 'admin';

export interface AwsHostLayout {
  issuerOrigin: string;
  loginUiOrigin: string;
  adminUiOrigin: string;
}

export interface AwsPublicHost {
  /** `URL.host` of the origin: lower case, with the port only when the origin has one. */
  host: string;
  origin: string;
  roles: ReadonlySet<AwsHostRole>;
}

const READINESS_PATH = '/health/ready';

/** An HTTPS origin exactly as `URL.origin` writes it (no path, query, credentials). */
function canonicalOrigin(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('aws_host_layout_invalid');
  }
  if (url.protocol !== 'https:' || url.origin !== value) throw new Error('aws_host_layout_invalid');
  return url;
}

export function buildAwsHostMap(layout: AwsHostLayout): ReadonlyMap<string, AwsPublicHost> {
  const issuer = canonicalOrigin(layout.issuerOrigin);
  const login = canonicalOrigin(layout.loginUiOrigin);
  const admin = canonicalOrigin(layout.adminUiOrigin);
  if (login.host === admin.host && login.host !== issuer.host) {
    throw new Error('aws_setup_guided_hosts_ui_without_issuer');
  }
  const roles = new Map<string, { origin: string; roles: Set<AwsHostRole> }>();
  for (const [url, role] of [
    [issuer, 'issuer'],
    [login, 'login'],
    [admin, 'admin'],
  ] as const) {
    const entry = roles.get(url.host) ?? { origin: url.origin, roles: new Set<AwsHostRole>() };
    entry.roles.add(role);
    roles.set(url.host, entry);
  }
  const hosts = new Map<string, AwsPublicHost>();
  for (const [host, entry] of roles) {
    hosts.set(host, Object.freeze({ host, origin: entry.origin, roles: entry.roles }));
  }
  return hosts;
}

/**
 * The public host a request arrived on: its URL host taken exactly (lower case). Unknown → none.
 */
export function lookupAwsPublicHost(
  hosts: ReadonlyMap<string, AwsPublicHost>,
  host: string
): AwsPublicHost | undefined {
  return hosts.get(host.toLowerCase());
}

/**
 * Which side of the runtime answers `path` on `host` at `stage`:
 * - admin paths go to the admin side, and only on a host with the admin role;
 * - login UI paths are never answered by the API;
 * - readiness goes to the tenant side on a host with the issuer role, and to the admin side on a
 *   console-only host (where it is the console's own readiness, as before);
 * - other tenant paths go to the tenant side when the stage serves them, on the issuer host, or
 *   on a login host for the API paths the login host forwards;
 * - anything else is not found.
 */
export function dispatchAwsRequest(
  host: AwsPublicHost,
  method: string,
  path: string,
  stage: AwsRuntimeStage
): 'admin' | 'tenant' | 'not_found' {
  if (isAdminPath(path)) return host.roles.has('admin') ? 'admin' : 'not_found';
  if (isLoginUiPath(path)) return 'not_found';
  if (path === READINESS_PATH) {
    if (host.roles.has('issuer')) return 'tenant';
    return host.roles.has('admin') ? 'admin' : 'not_found';
  }
  const entry = isServedApiPath(method, path, stage) ? servedApiEntry(path, stage) : undefined;
  if (!entry) return 'not_found';
  if (host.roles.has('issuer')) return 'tenant';
  if (host.roles.has('login') && entry.servedOnSeparateLoginHost) return 'tenant';
  return 'not_found';
}
