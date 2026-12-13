/**
 * Admin requests on the AWS runtime: the console's own host, routed to the admin Env.
 *
 * A request is an admin request when its host (from API Gateway's `requestContext.domainName`,
 * the same source the tenant routing uses) is the host of a tenant's `adminApi.origin`, or, in a
 * fresh environment (no restored tenant), the platform tenant's console host. On that host only
 * the AWS Admin API profile and Admin passkey sign-in are served; no tenant route is.
 * Before delegating, this boundary refuses an Origin other than the console's (the shared
 * CORS/CSRF middleware also accepts tenant-configured origins), refuses every Authorization
 * header (M0 is cookie-session only; machine and BFF tokens are not verified on AWS), and drops
 * the headers that would change trust, tenant or mode.
 *
 * Admin requests do not run inside the DR covered-operation wrapper: the admin Env carries no
 * replication writer and its writes stay in the Admin database and transient state.
 *
 * The entry points (and with them the whole ar-management app) are loaded on the first admin
 * request only, so a deployment without `adminApi` evaluates none of it.
 */
import { isIP } from 'node:net';
import type { AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminRuntime } from './admin-env';
import { sharesAwsAdminHost } from './admin-api-config';
import { PLATFORM_TENANT_ID } from './admin-setup-state';

type AwsAdminTenant = AwsTenantRuntime & { admin: AwsAdminRuntime };

/**
 * What an admin request is served for: the tenant id the admin Env runs as and its admin runtime.
 * A restored tenant with `adminApi`, or a fresh environment's platform tenant (`default`).
 */
export interface AwsAdminHost {
  readonly tenantId: string;
  readonly admin: AwsAdminRuntime;
}

/**
 * Anonymous sign-in POSTs (passkey options and verify together) per API Gateway source IP; each
 * options call writes a challenge. A code default for now: it becomes configurable with the admin
 * settings port.
 */
const SIGN_IN_RATE_LIMIT_MAX_REQUESTS = 20;
const SIGN_IN_RATE_LIMIT_WINDOW_SECONDS = 60;
/** Distinct from every other limiter key (`tenant:…:rate-limit…`, `rate-limit:…`, a bare IP). */
const SIGN_IN_RATE_LIMIT_KEY_PREFIX = 'aws-admin-sign-in:ip:';

/**
 * Setup-token enrolment POSTs (`m0_setup` only) per API Gateway source IP, counted apart from
 * sign-in. Each guesses a token or writes a challenge; an operator enrolling needs three. A code
 * default, like the sign-in limit.
 */
const SETUP_RATE_LIMIT_MAX_REQUESTS = 10;
const SETUP_RATE_LIMIT_WINDOW_SECONDS = 60;
const SETUP_RATE_LIMIT_KEY_PREFIX = 'aws-admin-setup:ip:';

/** The ar-management Admin API profile each route profile serves. */
const API_PROFILES = { m0: 'm0', m0_setup: 'm0' } as const;

type FailureStage =
  | 'load'
  | 'rate_limit'
  | 'ready'
  | 'env'
  | 'setup_state'
  | 'handler'
  | 'background';

/**
 * One structured line per failure, in the runtime's diagnostic format (see
 * rehearsal/browser-sp-diagnostics.ts). Only a safe identifier of the error: its name, and its
 * message only when it is a named error code. Never other messages, stacks, headers or URLs.
 */
function logFailure(stage: FailureStage, tenantId: string, error: unknown): void {
  const name = error instanceof Error ? error.name : undefined;
  const message = error instanceof Error ? error.message : undefined;
  try {
    process.stderr.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'ERROR',
        event: 'authrim.aws_admin_request_failure',
        stage,
        tenantId,
        errorName: name && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) ? name : 'unknown',
        ...(message && /^[a-z0-9_]{1,80}$/u.test(message) ? { errorCode: message } : {}),
      }) + '\n'
    );
  } catch {
    // A diagnostic failure must not change the response.
  }
}

/**
 * Dropped before the shared app sees the request. The first group is the tenant routing's own
 * list (keep in step with http-runtime.ts): the client IP comes from API Gateway only. The second
 * group selects the Admin UI BFF transport and its forwarded browser origin
 * (ar-lib-core admin-auth.ts, admin-webauthn-origin.ts); the console on AWS never sends them.
 */
const UNTRUSTED_HEADERS = [
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'forwarded',
  'x-authrim-ui-proxy',
  'x-authrim-browser-origin',
  'x-authrim-forwarded-host',
  'x-authrim-admin-ui-api-mode',
  'x-authrim-forwarded-origin',
] as const;

/**
 * Index the tenants that set `adminApi` by the console's host. A console host must not be any
 * tenant's host (compared by hostname, as cookies and the WebAuthn rpID are) nor another
 * tenant's console host: a host is either a tenant host or an admin host, never both.
 */
export function indexAwsAdminHosts(
  tenants: ReadonlyMap<string, AwsTenantRuntime>
): Map<string, AwsAdminTenant> {
  const hosts = new Map<string, AwsAdminTenant>();
  for (const tenant of tenants.values()) {
    if (!tenant.admin) continue;
    const origin = tenant.admin.config.origin;
    const url = new URL(origin);
    if (
      url.protocol !== 'https:' ||
      url.origin !== origin ||
      [...hosts.values()].some((other) => sharesAwsAdminHost(origin, other.admin.config.origin)) ||
      [...tenants.values()].some((other) => sharesAwsAdminHost(origin, other.origin))
    ) {
      throw new Error('aws_tenant_inventory_invalid');
    }
    hosts.set(url.host, tenant as AwsAdminTenant);
  }
  return hosts;
}

function refuse(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/** Lambda must await background writes before the invocation ends (as for tenant requests). */
function trackedExecution() {
  const pending: Promise<PromiseSettledResult<unknown>>[] = [];
  const execution = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(
        promise.then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason: unknown) => ({ status: 'rejected' as const, reason })
        )
      );
    },
    passThroughOnException() {
      throw new Error('aws_pass_through_not_supported');
    },
    props: {},
  } as unknown as ExecutionContext;
  return { execution, pending };
}

/**
 * A fresh environment's console host: the only host it serves. Its tenant is the platform tenant,
 * so an `X-Tenant-Id` other than `default` is refused exactly as another tenant's id is refused
 * on a restored tenant's console host. The origin must be an HTTPS origin.
 */
export function indexAwsPlatformAdminHost(platform: AwsAdminHost): Map<string, AwsAdminHost> {
  const origin = platform.admin.config.origin;
  const url = new URL(origin);
  if (
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    platform.tenantId !== PLATFORM_TENANT_ID
  ) {
    throw new Error('aws_tenant_inventory_invalid');
  }
  return new Map([[url.host, platform]]);
}

/**
 * The same provenance checks as tenant requests: the gateway's host, no other Host header, and
 * no tenant other than this runtime's.
 */
function hasAdminProvenance(raw: Request, tenant: AwsAdminHost): boolean {
  const url = new URL(raw.url);
  const host = raw.headers.get('host');
  const requestedTenant = raw.headers.get('x-tenant-id');
  return (
    url.origin === tenant.admin.config.origin &&
    (host === null || host.toLowerCase() === url.host.toLowerCase()) &&
    (requestedTenant === null || requestedTenant === tenant.tenantId)
  );
}

/**
 * `GET /health/ready` on a fresh environment's console host (its only host): the admin side's
 * own readiness, asked on each call. A restored tenant answers readiness on its tenant host.
 */
export async function fetchAwsAdminReadiness(
  raw: Request,
  tenant: AwsAdminHost
): Promise<Response> {
  if (!hasAdminProvenance(raw, tenant)) return refuse('not_found', 404);
  try {
    await tenant.admin.assertReady();
  } catch (error) {
    logFailure('ready', tenant.tenantId, error);
    return refuse('temporarily_unavailable', 503);
  }
  return Response.json({ status: 'ready' });
}

/** Serve one request that arrived on `tenant`'s console host. */
export async function fetchAwsAdminRequest(
  raw: Request,
  tenant: AwsAdminHost,
  sourceIp: string | undefined
): Promise<Response> {
  const admin = tenant.admin;
  const url = new URL(raw.url);
  if (!hasAdminProvenance(raw, tenant)) {
    return refuse('not_found', 404);
  }

  const routeProfile = admin.config.profile;
  const profile = API_PROFILES[routeProfile];
  let entries;
  try {
    const [api, signIn, setup] = await Promise.all([
      import('@authrim/ar-management/aws-admin-api'),
      import('@authrim/ar-auth/aws-admin-sign-in'),
      // Loaded only while the deployment is in its setup profile.
      routeProfile === 'm0_setup' ? import('@authrim/ar-auth/aws-admin-setup') : undefined,
    ]);
    entries = { api, signIn, setup };
  } catch (error) {
    logFailure('load', tenant.tenantId, error);
    return refuse('temporarily_unavailable', 503);
  }

  // The pathname exactly as the URL parser gives it; the entry points do no folding either.
  const method = raw.method.toUpperCase();
  const isSetup = entries.setup?.isAwsAdminSetupRoute(method, url.pathname) === true;
  const isSignIn = !isSetup && entries.signIn.isAwsAdminSignInRoute(method, url.pathname);
  if (!isSetup && !isSignIn && !entries.api.isAwsAdminApiRoute(method, url.pathname, profile)) {
    return refuse('not_found', 404);
  }

  // Browsers send Origin on every non-GET fetch, same-origin included, and on every preflight.
  const origin = raw.headers.get('origin');
  if (origin !== null ? origin !== admin.config.origin : method !== 'GET') {
    return refuse('access_denied', 403);
  }
  if (raw.headers.has('authorization')) return refuse('invalid_token', 401);

  if (!sourceIp || !isIP(sourceIp)) return refuse('untrusted_ingress', 400);
  const headers = new Headers(raw.headers);
  for (const header of UNTRUSTED_HEADERS) headers.delete(header);
  headers.set('x-forwarded-for', sourceIp);
  headers.set('x-forwarded-proto', 'https');
  const request = new Request(raw, { headers });

  if ((isSignIn || isSetup) && method === 'POST') {
    const windowSeconds = isSetup
      ? SETUP_RATE_LIMIT_WINDOW_SECONDS
      : SIGN_IN_RATE_LIMIT_WINDOW_SECONDS;
    let limit;
    try {
      limit = await admin.rateLimit.check({
        tenantId: tenant.tenantId,
        key: `${isSetup ? SETUP_RATE_LIMIT_KEY_PREFIX : SIGN_IN_RATE_LIMIT_KEY_PREFIX}${sourceIp}`,
        windowSeconds,
        maxRequests: isSetup ? SETUP_RATE_LIMIT_MAX_REQUESTS : SIGN_IN_RATE_LIMIT_MAX_REQUESTS,
      });
    } catch (error) {
      logFailure('rate_limit', tenant.tenantId, error);
      return refuse('temporarily_unavailable', 503);
    }
    if (!limit.allowed) {
      // resetAt is epoch seconds from the store's clock; bounded by the window against skew.
      const retryAfter = Math.min(
        windowSeconds,
        Math.max(1, Math.ceil(limit.resetAt - Date.now() / 1000))
      );
      return Response.json(
        { error: 'rate_limit_exceeded' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }
  }

  const { execution, pending } = trackedExecution();
  let stage: FailureStage = 'ready';
  try {
    await admin.assertReady();
    stage = 'env';
    const env = admin.env();
    if (isSetup) {
      // Asked on every setup request; once the first administrator exists the routes are gone.
      stage = 'setup_state';
      if (await admin.isSetupClosed()) return refuse('not_found', 404);
    }
    stage = 'handler';
    const response = await (isSetup && entries.setup
      ? entries.setup.fetchAwsAdminSetup(request, env, execution)
      : isSignIn
        ? entries.signIn.fetchAwsAdminSignIn(request, env, execution)
        : entries.api.fetchAwsAdminApi(request, env, execution, profile));
    stage = 'background';
    for (let index = 0; index < pending.length; index += 1) {
      const result = await pending[index];
      if (result.status === 'rejected') throw result.reason;
    }
    return response;
  } catch (error) {
    logFailure(stage, tenant.tenantId, error);
    await Promise.allSettled(pending);
    return refuse('temporarily_unavailable', 503);
  }
}
