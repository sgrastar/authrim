import type { Env } from '@authrim/ar-lib-core';
import worker from './index';
import { ADMIN_USER_CREATE_RESERVED_FIELDS } from './admin-shared';
import { createInProcessAccountDirectory } from './account-directory-service';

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

/** A single path parameter that is not one of the static segments registered beside it. */
function shapeExcept(
  method: string,
  prefix: string,
  statics: readonly string[]
): { method: string; path: RegExp } {
  return {
    method,
    path: new RegExp(`^${prefix}/(?!(?:${statics.join('|')})$)${PARAM}$`, 'u'),
  };
}

const ADMINS = '/api/admin/admins';
const ROLES = '/api/admin/admin-roles';
const GROUPS = '/api/admin/admin-groups';
const IP = '/api/admin/ip-allowlist';
const NOTICES = '/api/admin/notices';
const ME = '/api/admin/me';

/**
 * M2 (administrators): M1 plus managing the administrators themselves. Every write below commits
 * with its audit record in one transaction (admin-audited-mutation.ts) or, for the three that
 * write no audit record on any deployment (onboarding marks, dismissing a notice), writes one row
 * of the caller's own state.
 *
 * - Accounts: edit, suspend, activate, unlock, deactivate; direct role assignments.
 * - Custom roles and their assignments; groups, their members and role grants.
 * - The admin IP allowlist.
 * - The caller's own passkeys and WebAuthn second factor, re-authentication, and step-up receipts
 *   (role grants and revocations need one).
 * - Resolving and dismissing console notices; onboarding marks.
 *
 * Not here, each for a named reason: invitations (creating one sends an e-mail), TOTP (its rate
 * limiter and secret sealing key), Keyring factors and wallet credential revocation (the issuer
 * service and the Core database), second-factor recovery and notice channels (e-mail, an
 * encryption key), announcements, machine principals, and every tenant, client and user write.
 */
const M2_ADMIN: AwsAdminApiProfile = {
  exact: new Set([
    ...M1_SETTINGS.exact,
    // Roles and groups
    `GET ${ROLES}`,
    `GET ${ROLES}/permissions/list`,
    `POST ${ROLES}`,
    `GET ${GROUPS}`,
    `POST ${GROUPS}`,
    // IP allowlist
    `GET ${IP}`,
    `POST ${IP}`,
    `POST ${IP}/check`,
    // The caller's own credentials and step-up
    `GET ${ME}/passkeys`,
    `POST ${ME}/passkeys/options`,
    `POST ${ME}/passkeys/complete`,
    `GET ${ME}/second-factors`,
    `POST ${ME}/second-factors/webauthn/options`,
    `POST ${ME}/second-factors/webauthn/verify`,
    `POST ${ME}/reauth/passkey/options`,
    `POST ${ME}/reauth/passkey/verify`,
    `POST ${ME}/reauth/second-factor/options`,
    `POST ${ME}/reauth/second-factor/verify`,
    `GET ${ME}/step-up/requirements`,
    `POST ${ME}/step-up/receipts`,
    `GET ${ME}/onboarding`,
  ]),
  patterns: [
    ...M1_SETTINGS.patterns,
    // Accounts (`cross-tenant-exceptions` is another read, registered beside `:id`)
    shapeExcept('GET', ADMINS, ['cross-tenant-exceptions']),
    shapeExcept('PATCH', ADMINS, ['cross-tenant-exceptions']),
    shapeExcept('DELETE', ADMINS, ['cross-tenant-exceptions']),
    shape('POST', `${ADMINS}/:id/suspend`),
    shape('POST', `${ADMINS}/:id/activate`),
    shape('POST', `${ADMINS}/:id/unlock`),
    shape('POST', `${ADMINS}/:id/roles`),
    shape('DELETE', `${ADMINS}/:id/role-assignments/:assignment`),
    shape('DELETE', `${ADMINS}/:id/roles/:role`),
    // Roles
    shapeExcept('GET', ROLES, ['permissions']),
    shapeExcept('PATCH', ROLES, ['permissions']),
    shapeExcept('DELETE', ROLES, ['permissions']),
    shape('GET', `${ROLES}/:id/effective-permissions`),
    shape('GET', `${ROLES}/:id/assignments`),
    shape('POST', `${ROLES}/:id/assignments`),
    shape('PATCH', `${ROLES}/:id/assignments/:assignment`),
    shape('DELETE', `${ROLES}/:id/assignments/:assignment`),
    // Groups
    shape('GET', `${GROUPS}/:id`),
    shape('PATCH', `${GROUPS}/:id`),
    shape('DELETE', `${GROUPS}/:id`),
    shape('GET', `${GROUPS}/:id/members`),
    shape('PUT', `${GROUPS}/:id/members/:admin`),
    shape('DELETE', `${GROUPS}/:id/members/:admin`),
    shape('GET', `${GROUPS}/:id/role-grants`),
    shape('POST', `${GROUPS}/:id/role-grants`),
    shape('PATCH', `${GROUPS}/:id/role-grants/:grant`),
    shape('DELETE', `${GROUPS}/:id/role-grants/:grant`),
    // IP allowlist
    shapeExcept('GET', IP, ['check']),
    shapeExcept('PATCH', IP, ['check']),
    shapeExcept('DELETE', IP, ['check']),
    shape('POST', `${IP}/:id/enable`),
    shape('POST', `${IP}/:id/disable`),
    // The caller's own credentials
    shapeExcept('PATCH', `${ME}/passkeys`, ['options', 'complete']),
    shapeExcept('DELETE', `${ME}/passkeys`, ['options', 'complete']),
    shapeExcept('DELETE', `${ME}/second-factors`, ['totp', 'webauthn']),
    // Notices and onboarding
    shape('GET', `${NOTICES}/:id`),
    shape('POST', `${NOTICES}/:id/dismiss`),
    shape('POST', `${NOTICES}/:id/resolve`),
    shape('PUT', `${ME}/onboarding/:item`),
    shape('DELETE', `${ME}/onboarding/:item`),
  ],
};

/**
 * M3 (directory): M2 plus three writes of the tenant and client directory in the Core database,
 * each recorded as an intent in the Admin database before the Core change, a marker committed with
 * the Core change and an outcome after it (admin-directory-audited-mutation.ts):
 *
 * - `PATCH /api/admin/tenants/:id`: a tenant's name, code and description.
 * - `PUT /api/admin/clients/:id`: a client's settings.
 * - `POST /api/admin/clients/:id/regenerate-secret`: a client secret rotation.
 *
 * Not here: creating or deleting a tenant or a client, every user write, admin invitations, and
 * every other tenant or client route (each reads or writes more than these three have been checked
 * for on AWS). `bulk` is registered beside `/api/admin/clients/:id` (only for DELETE, but kept out
 * of the PUT shape so that no static segment can ever be taken for a client id).
 */
const M3_DIRECTORY: AwsAdminApiProfile = {
  exact: M2_ADMIN.exact,
  patterns: [
    ...M2_ADMIN.patterns,
    shape('PATCH', '/api/admin/tenants/:id'),
    shapeExcept('PUT', '/api/admin/clients', ['bulk']),
    shape('POST', '/api/admin/clients/:id/regenerate-secret'),
  ],
};

/**
 * M4 (clients): M3 plus creating and deleting a client, each recorded the same way (intent,
 * marker committed with the Core change, outcome), with the client's discovery alias written
 * through the deployment's tenant alias directory before (pending, or disabled on delete) and after
 * (active) the Core change:
 *
 * - `POST /api/admin/clients`: a client create.
 * - `DELETE /api/admin/clients/:id`: a client delete (never `bulk`, registered beside it).
 * - `GET /api/admin/clients` and `GET /api/admin/clients/:id`: the client list and detail, so a
 *   created client can be seen. Both read the Core database only (the client rows, and the
 *   detail's web origin rows; no client cache is composed on AWS).
 *
 * Not here: bulk delete, the client's usage, service flow and every other route M3 leaves out.
 */
const M4_CLIENTS: AwsAdminApiProfile = {
  exact: new Set([...M3_DIRECTORY.exact, 'POST /api/admin/clients', 'GET /api/admin/clients']),
  patterns: [
    ...M3_DIRECTORY.patterns,
    shapeExcept('DELETE', '/api/admin/clients', ['bulk']),
    shapeExcept('GET', '/api/admin/clients', ['bulk']),
  ],
};

/**
 * M5 (users): M4 plus creating and deleting an end user, through the shared handlers (the durable
 * creation operation and the shared deletion runner), and reading a creation that answered 202:
 *
 * - `POST /api/admin/users`: create, with an `Idempotency-Key` (201, or 202 while the account's
 *   directory publication is still pending).
 * - `DELETE /api/admin/users/:id`: delete (200 when it completed, 202 when accepted).
 * - `GET /api/admin/users/operations/:operationId`: a pending creation's state.
 *
 * The create is narrower than on Cloudflare, refused before the handler (awsUsersRequestRefusal):
 * no custom claim field (the deployment grants none of their writes) and no `user_type` other than
 * `end_user` (the delete and the list cover end users only). Not here: profile update, suspend,
 * resume, anonymize, PII-only erasure and every other user route.
 */
const M5_USERS: AwsAdminApiProfile = {
  exact: new Set([...M4_CLIENTS.exact, 'POST /api/admin/users']),
  patterns: [
    ...M4_CLIENTS.patterns,
    shape('DELETE', '/api/admin/users/:id'),
    shape('GET', '/api/admin/users/operations/:operation'),
  ],
};

export const AWS_ADMIN_API_PROFILES = {
  m0: M0,
  m1_settings: M1_SETTINGS,
  m2_admin: M2_ADMIN,
  m3_directory: M3_DIRECTORY,
  m4_clients: M4_CLIENTS,
  m5_users: M5_USERS,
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

/** The profiles that create and delete end users (and need the in-process account directory). */
const USER_WRITE_PROFILES: ReadonlySet<AwsAdminApiProfileName> = new Set(['m5_users']);

/** How long a request may wait for the in-process account directory (publish or remove). */
export const AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS = 20_000;

export interface AwsAdminApiRequestOptions {
  /**
   * A profile that writes users (`m5_users`): the Env the in-process account directory publishes
   * and removes with, over its own Core connection (so a publication the request stopped waiting
   * for cannot hold the connection the handler goes on with). Required there; ignored otherwise.
   */
  accountDirectoryEnv?: Env;
  /**
   * When the request arrived (epoch milliseconds), for the directory's deadline; the time of this
   * call otherwise.
   */
  startedAtMs?: number;
  /** Test seam: the clock of the directory's deadline; `Date.now` otherwise. */
  nowMs?: () => number;
}

function invalidRequest(description: string): Response {
  return Response.json(
    { error: 'invalid_request', error_description: description },
    { status: 400 }
  );
}

/**
 * The user create's AWS-only refusals, decided on the body before the handler runs: any key the
 * create does not reserve is a custom claim field, refused by its presence (an empty string or
 * null still names a field, which the handler would write or delete); `user_type` other than
 * `end_user` is refused. A body that is not a JSON object is left to the handler, which refuses it
 * before any write as it does on Cloudflare.
 */
async function awsUsersRequestRefusal(request: Request): Promise<Response | null> {
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((key) => !ADMIN_USER_CREATE_RESERVED_FIELDS.has(key)))
    return invalidRequest('aws_admin_user_custom_fields_unsupported');
  if (
    Object.hasOwn(body, 'user_type') &&
    (body as { user_type?: unknown }).user_type !== 'end_user'
  )
    return invalidRequest('aws_admin_user_type_unsupported');
  return null;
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
  profileName: AwsAdminApiProfileName = DEFAULT_AWS_ADMIN_API_PROFILE,
  options: AwsAdminApiRequestOptions = {}
): Response | Promise<Response> {
  const startedAt = options.startedAtMs ?? (options.nowMs ?? Date.now)();
  const pathname = new URL(request.url).pathname;
  if (!isAwsAdminApiRoute(request.method, pathname, profileName)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (!USER_WRITE_PROFILES.has(profileName)) return worker.fetch(request, env, context);
  return fetchWithAccountDirectory(request, env, context, pathname, startedAt, options);
}

async function fetchWithAccountDirectory(
  request: Request,
  env: Env,
  context: ExecutionContext,
  pathname: string,
  startedAt: number,
  options: AwsAdminApiRequestOptions
): Promise<Response> {
  if (request.method.toUpperCase() === 'POST' && pathname === '/api/admin/users') {
    const refusal = await awsUsersRequestRefusal(request);
    if (refusal) return refusal;
  }
  const directoryEnv = options.accountDirectoryEnv;
  if (!directoryEnv?.ACCOUNT_STORES) throw new Error('aws_admin_api_account_directory_unavailable');
  // Per request: the directory's deadline is this request's.
  const requestEnv: Env = {
    ...env,
    ACCOUNT_DIRECTORY: createInProcessAccountDirectory(
      { resolver: directoryEnv.ACCOUNT_STORES, env: directoryEnv },
      {
        deadlineMs: startedAt + AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      }
    ),
  };
  return worker.fetch(request, requestEnv, context);
}

export {
  AWS_ADMIN_TASK_BOUNDS_MS,
  AWS_ADMIN_TASK_EVENT,
  AWS_ADMIN_TASK_UNIT_KEY,
  isAwsAdminTaskEvent,
  runAwsAdminTaskTick,
  type AwsAdminTaskLogger,
  type AwsAdminTaskStateStore,
  type AwsAdminTaskTickInput,
  type AwsAdminTaskTickResult,
} from './aws-admin-task';
