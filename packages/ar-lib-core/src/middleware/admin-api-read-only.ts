/**
 * Read-only Admin API: a standing property of a deployment, not a passing state.
 *
 * A deployment that is not the place where administrators change things (a copy kept for
 * disaster recovery, for example) sets `ADMIN_API_MODE=read_only`. Its Admin API then answers
 * reads and refuses every change, whoever asks and whatever their role.
 *
 * This is separate from the release rollout fence (`ADMIN_MUTATION_PAUSED_FOR_RELEASE`), which
 * pauses changes for the minutes an update takes and reports `available` whenever no rollout is
 * recorded. That one tells callers to try again; this one does not, because trying again here
 * never works.
 *
 * The rule is deny by default. GET, HEAD and OPTIONS pass. Any other method passes only for the
 * exact paths in `ADMIN_API_READ_ONLY_ALLOWED_WRITES`: signing in with a passkey and signing out. A new write
 * route is therefore refused without anyone having to remember this file.
 *
 * A few reads change something an administrator manages (they create a default on first read, or
 * finish an action a link started). Those are listed in `ADMIN_API_READ_ONLY_REFUSED_READS` and
 * refused as well, until each is made to read without writing. That list is the one part of the
 * rule that is not deny by default: a new read that writes has to be added to it.
 *
 * A deployment that is being given its first administrator on a fresh Admin database (the AWS
 * runtime's `m0_setup` profile) also sets `ADMIN_API_READ_ONLY_SETUP_ENROLMENT=enabled`. Its
 * read-only Admin API then also takes the three setup-token requests in
 * `ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES` (check the token, start and finish registering the
 * first passkey), and nothing else. Any other value, or none, leaves the rule as above. Issuing a
 * setup token (`setup-token/generate`) stays refused. The database role behind such a deployment
 * is what bounds the writes those requests make; this key only lets them reach their handlers.
 *
 * The mode comes from the deployment's environment only. It is deliberately not read from the
 * settings store: on a copy, that store holds the primary's settings, so a value kept there
 * would carry the primary's "changes allowed" over to the copy.
 */
import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from '../types/env';

export const ADMIN_API_READ_ONLY_ERROR = 'ADMIN_API_READ_ONLY';

export type AdminApiMode = 'read_write' | 'read_only';

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The only requests with a body-carrying method that a read-only Admin API takes. Each is an
 * exact method and path; none has a path parameter. They sign an administrator in or out and
 * change nothing an administrator manages.
 *
 * Wallet sign-in is not here: starting it can create a signing key when none exists yet.
 */
export const ADMIN_API_READ_ONLY_ALLOWED_WRITES: ReadonlySet<string> = new Set([
  'POST /api/admin/auth/passkey/options',
  'POST /api/admin/auth/passkey/verify',
  'POST /api/admin/logout',
]);

/**
 * Taken in addition only when `ADMIN_API_READ_ONLY_SETUP_ENROLMENT` is exactly `enabled`: the
 * first administrator's enrolment with a setup token. Exact method and path, as above.
 */
export const ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES: ReadonlySet<string> = new Set([
  'POST /api/admin/setup-token/verify',
  'POST /api/admin/setup-token/passkey/options',
  'POST /api/admin/setup-token/passkey/complete',
]);

const TENANT = '/api/admin/tenants/:tenantId';

/**
 * Reads (GET, HEAD) a read-only Admin API refuses, because the handler changes something an
 * administrator manages. Each pattern mirrors one registered route. Remove an entry when its
 * handler no longer writes.
 */
export const ADMIN_API_READ_ONLY_REFUSED_READS: ReadonlyArray<{ route: string; why: string }> = [
  // First read creates defaults.
  { route: '/api/admin/screens', why: 'creates or rewrites the default screens' },
  { route: '/api/admin/screens/:id', why: 'creates or rewrites the default screens' },
  { route: '/api/admin/identity-mapping/oidc-scopes', why: 'creates the default scopes' },
  { route: '/api/admin/tenant-policy', why: 'saves a default tenant contract' },
  { route: `${TENANT}/directory-auth/overview`, why: 'creates default policies and a campaign' },
  {
    route: `${TENANT}/directory-auth/migration/campaigns`,
    why: 'creates default policies and a campaign',
  },
  { route: `${TENANT}/directory-auth/policy`, why: 'creates the default policy' },
  {
    route: `${TENANT}/directory-auth/compliance/retention`,
    why: 'creates the default retention policy',
  },
  { route: '/api/admin/plugins', why: 'registers the built-in plugins' },
  { route: '/api/admin/platform/plugins', why: 'registers the built-in plugins' },
  { route: `${TENANT}/email-settings`, why: 'registers the built-in plugins' },
  {
    route: '/api/admin/signing-keys/status',
    why: 'first use stores the default key rotation settings',
  },
  {
    route: '/api/admin/test/signing-key',
    why: 'first use stores the default key rotation settings',
  },
  // The read finishes an action.
  {
    route: `${TENANT}/directory-auth/compliance/evidence-exports/:exportId/download`,
    why: 'may delete the export once downloaded',
  },
  { route: '/api/admin/me/keyring/enroll/:id', why: 'enrols a second factor' },
  { route: '/api/admin/me/keyring/step-up/:id', why: 'raises the session' },
];

const REFUSED_READ_PATTERNS: readonly RegExp[] = ADMIN_API_READ_ONLY_REFUSED_READS.map(
  ({ route }) =>
    new RegExp(
      `^${route
        .split('/')
        .map((part) =>
          part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
        )
        .join('/')}$`,
      'u'
    )
);

/**
 * The deployment's Admin API mode. Unset or empty means changes are allowed (the ordinary
 * deployment). `read_only` means they are not. Any other value is a mistake in the deployment's
 * settings and is taken as read-only, so a typo never opens a copy to changes.
 */
export function resolveAdminApiMode(env: Pick<Env, 'ADMIN_API_MODE'>): AdminApiMode {
  const raw = env.ADMIN_API_MODE;
  if (raw === undefined || raw === null) return 'read_write';
  const value = String(raw).trim();
  if (value === '' || value === 'read_write') return 'read_write';
  return 'read_only';
}

/**
 * Whether a read-only Admin API also takes the setup-token enrolment requests. Only the exact
 * value `enabled` turns it on (no trimming or case folding); anything else leaves it off.
 */
export function isReadOnlySetupEnrolmentEnabled(
  env: Pick<Env, 'ADMIN_API_READ_ONLY_SETUP_ENROLMENT'>
): boolean {
  return env.ADMIN_API_READ_ONLY_SETUP_ENROLMENT === 'enabled';
}

/** Whether a read-only Admin API takes this request. `path` is the routed path (`c.req.path`). */
export function isAllowedOnReadOnlyAdminApi(
  method: string,
  path: string,
  options: { setupEnrolment?: boolean } = {}
): boolean {
  const verb = method.toUpperCase();
  if (READ_METHODS.has(verb)) {
    return verb === 'OPTIONS' || !REFUSED_READ_PATTERNS.some((pattern) => pattern.test(path));
  }
  const request = `${verb} ${path}`;
  return (
    ADMIN_API_READ_ONLY_ALLOWED_WRITES.has(request) ||
    (options.setupEnrolment === true && ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES.has(request))
  );
}

function refuse(c: Context): Response {
  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      error: ADMIN_API_READ_ONLY_ERROR,
      message:
        'This deployment serves the Admin API read-only and this request changes data. Use the primary deployment.',
    },
    403
  );
}

/**
 * Refuses changes on a read-only deployment. Mount it on every path an administrator can change
 * something through, ahead of authentication: the answer depends on the deployment alone, and a
 * refused request then reads no credential and no database.
 *
 * `mode` fixes the mode in code, for a composition that must be read-only whatever its
 * environment says. Without it the mode is read from the environment on each request. The setup
 * enrolment opt-in is always read from the environment.
 */
export function adminApiReadOnlyMiddleware(
  options: { mode?: AdminApiMode } = {}
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const env = c.env ?? {};
    const mode = options.mode ?? resolveAdminApiMode(env);
    if (
      mode === 'read_write' ||
      isAllowedOnReadOnlyAdminApi(c.req.method, c.req.path, {
        setupEnrolment: isReadOnlySetupEnrolmentEnabled(env),
      })
    ) {
      return next();
    }
    return refuse(c);
  };
}
