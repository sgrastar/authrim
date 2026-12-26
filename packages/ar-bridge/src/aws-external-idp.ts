import {
  AR_ERROR_CODES,
  awsPresentedOrigin,
  buildIssuerUrl,
  createErrorResponse,
  csrfProtectionMiddleware,
  getLogger,
  getRateLimitProfileAsync,
  getTenantIdFromContext,
  isAllowedOrigin,
  parseAllowedOrigins,
  rateLimitMiddleware,
  requestContextMiddleware,
  type Env,
} from '@authrim/ar-lib-core';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import {
  callbackStartedElsewhere,
  handleExternalCallback,
  handleExternalProvisioningResume,
  handleExternalProvisioningStatus,
} from './handlers/callback';
import { handleHandoffFinalize, handleHandoffVerify } from './handlers/handoff';
import { handleLinkIdentity, handleListLinkedIdentities } from './handlers/link';
import { handleListProviders } from './handlers/list';
import { handleRequestObject } from './handlers/request-object';
import { handleExternalStart } from './handlers/start';
import { getEncryptionKeyOrUndefined } from './utils/crypto';
import { securityHeaders } from './utils/security-headers';

/**
 * External IdP sign-in as an AWS ingress may expose it: the provider list, the start, the
 * provider's answer, account creation still in progress, the handoff to the sign-in page, and
 * linking a provider to an account.
 *
 * Mounts the shared handlers without the rest of the Worker entry (`./index`). Not served, each
 * refused as not found: unlinking (its directory removal is finished by a job this runtime does
 * not run), upstream logout, Facebook's data deletion and deauthorize callbacks, and sign-in
 * started by a third party.
 */
const PARAM = '[A-Za-z0-9._~-]+';
/** What is registered beside `:provider`. */
const RESERVED = ['providers', 'links', 'handoff', 'provisioning'] as const;
const PREFIXES = ['/auth/external', '/api/external'] as const;

/** A provider's answer may carry an ID token and, from a FAPI provider, a signed response. */
const CALLBACK_BODY_MAX_BYTES = 256 * 1024;
const REQUEST_BODY_MAX_BYTES = 16 * 1024;

interface RouteShape {
  readonly method: 'GET' | 'POST';
  readonly route: string;
  readonly path: RegExp;
}

function shape(method: RouteShape['method'], route: string): RouteShape {
  const provider = `(?!(?:${RESERVED.join('|')})(?:/|$))${PARAM}`;
  return { method, route, path: new RegExp(`^${route.replace(':provider', provider)}$`, 'u') };
}

const ROUTES: readonly RouteShape[] = Object.freeze([
  ...PREFIXES.flatMap((prefix) => [
    shape('GET', `${prefix}/providers`),
    shape('GET', `${prefix}/:provider/start`),
    shape('GET', `${prefix}/:provider/request-object`),
    shape('GET', `${prefix}/:provider/callback`),
    shape('POST', `${prefix}/:provider/callback`),
    shape('POST', `${prefix}/provisioning/status`),
    shape('POST', `${prefix}/handoff/verify`),
    shape('POST', `${prefix}/handoff/finalize`),
    shape('GET', `${prefix}/links`),
    shape('POST', `${prefix}/links`),
  ]),
  shape('GET', '/auth/external/provisioning/resume'),
]);

export const AWS_EXTERNAL_IDP_ROUTES: readonly string[] = Object.freeze(
  ROUTES.map((item) => `${item.method} ${item.route}`)
);

export function isAwsExternalIdpRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') return ROUTES.some((item) => item.path.test(pathname));
  return ROUTES.some((item) => item.method === verb && item.path.test(pathname));
}

const PROVIDER_ANSWER = /^\/(?:api|auth)\/external\/[^/]+\/callback$/u;
const HANDOFF = /^\/(?:api|auth)\/external\/handoff\//u;

const app = new Hono<{ Bindings: Env }>();

app.use('*', requestContextMiddleware());
// The ingress names the login host for every request that arrived on it, whichever page sent it; a
// handoff is redeemed by a page, so there the page's own origin (the ingress's evidence) is named.
app.use('*', async (c: Context<{ Bindings: Env }>, next) => {
  if (HANDOFF.test(c.req.path) && c.req.header('X-Authrim-Ui-Proxy') === 'login-ui') {
    const presented = awsPresentedOrigin(c);
    const headers = new Headers(c.req.raw.headers);
    if (presented.kind === 'present') headers.set('X-Authrim-Browser-Origin', presented.origin);
    else headers.delete('X-Authrim-Browser-Origin');
    c.req.raw = new Request(c.req.raw, { headers });
  }
  await next();
});
app.use('*', securityHeaders);
app.use('*', (c, next) => {
  const allowedOrigins = parseAllowedOrigins(c.env.ALLOWED_ORIGINS || c.env.ISSUER_URL);
  return cors({
    origin: (origin) => {
      if (!origin) return buildIssuerUrl(c.env, getTenantIdFromContext(c));
      return isAllowedOrigin(origin, allowedOrigins) ? origin : '';
    },
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'DPoP'],
    exposeHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
    maxAge: 86400,
    credentials: true,
  })(c as never, next);
});
app.use('*', (c, next) =>
  bodyLimit({
    maxSize: PROVIDER_ANSWER.test(c.req.path) ? CALLBACK_BODY_MAX_BYTES : REQUEST_BODY_MAX_BYTES,
    onError: (ctx) => ctx.json({ error: 'payload_too_large' }, 413),
  })(c as never, next)
);
// The provider posts its answer from its own origin (the state cookie binds it to the browser),
// and a handoff checks its Origin against the client's redirect URIs and registered origins.
app.use(
  '*',
  csrfProtectionMiddleware({
    skipForBearerToken: false,
    excludeRequest: (request) => {
      const { pathname } = new URL(request.url);
      return PROVIDER_ANSWER.test(pathname) || HANDOFF.test(pathname);
    },
  })
);
// An answer that is only passed on to the host its sign-in started on is counted apart: the same
// answer is counted there, and one sign-in must not spend the limit twice. It is still limited,
// since what makes it one is read from the request alone.
app.use('*', async (c: Context<{ Bindings: Env }>, next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  const passedOn = PROVIDER_ANSWER.test(c.req.path) && (await callbackStartedElsewhere(c)) !== null;
  return rateLimitMiddleware({
    ...profile,
    endpoints: PREFIXES.map((prefix) => `${prefix}/*`),
    endpointClass: passedOn ? 'bridge_external_pass_on' : 'bridge_external',
  })(c as never, next);
});

for (const prefix of PREFIXES) {
  app.get(`${prefix}/providers`, handleListProviders);
  app.post(`${prefix}/provisioning/status`, handleExternalProvisioningStatus);
  app.post(`${prefix}/handoff/verify`, handleHandoffVerify);
  app.post(`${prefix}/handoff/finalize`, handleHandoffFinalize);
  app.get(`${prefix}/links`, handleListLinkedIdentities);
  app.post(`${prefix}/links`, handleLinkIdentity);
  app.get(`${prefix}/:provider/start`, handleExternalStart);
  app.get(`${prefix}/:provider/request-object`, handleRequestObject);
  app.get(`${prefix}/:provider/callback`, handleExternalCallback);
  app.post(`${prefix}/:provider/callback`, handleExternalCallback);
}
app.get('/auth/external/provisioning/resume', handleExternalProvisioningResume);

app.notFound((c) => createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND));
app.onError((error, c) => {
  getLogger(c).module('EXTERNAL-IDP').error('External IdP request failed', {}, error);
  return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
});

/**
 * The provider list for this runtime's own callers (the sign-in methods and the login flow ask
 * `EXTERNAL_IDP` for it), without the browser-facing middleware: they have no client address to
 * count a rate limit by. Any other request is refused.
 */
export function createAwsExternalIdpListing(
  getEnv: () => Env,
  tenantId: string
): NonNullable<Env['EXTERNAL_IDP']> {
  const listing = new Hono<{ Bindings: Env; Variables: { tenantId: string } }>();
  listing.use('*', async (c, next) => {
    c.set('tenantId', tenantId);
    await next();
  });
  listing.get('/api/external/providers', (c) => handleListProviders(c as never));
  listing.notFound((c) => c.json({ error: 'not_found' }, 404));
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(listing.fetch(new Request(input as RequestInfo, init), getEnv())),
  } as unknown as NonNullable<Env['EXTERNAL_IDP']>;
}

/**
 * The Env external sign-in runs with, where it differs from the tenant's: writer-backed stores
 * (it creates accounts and links), the account provisioner, the way out to providers and the key
 * that seals their secrets and tokens.
 */
export interface AwsExternalIdpOverlay {
  getExternalIdpEnv(tenantEnv: Env): Promise<Env>;
}

export const AWS_EXTERNAL_IDP_OVERLAY_KEY = 'AWS_EXTERNAL_IDP_OVERLAY' as const;

function missingPort(env: Env): string | null {
  if (!env.RUNTIME_DATA_PORTS) return 'runtime_data_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS) return 'auth_runtime_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.rateLimit) return 'auth_runtime_rate_limit_unavailable';
  if (!env.EXTERNAL_IDP_HTTP_PORT) return 'external_idp_http_port_unavailable';
  if (!env.EXTERNAL_IDP_ACCOUNT_PROVISIONER) return 'external_idp_account_provisioner_unavailable';
  if (!getEncryptionKeyOrUndefined(env)) return 'external_idp_encryption_key_unavailable';
  return null;
}

function unavailable(reason: string): Response {
  return Response.json(
    { error: 'temporarily_unavailable', error_description: reason },
    { status: 503, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

export async function fetchAwsExternalIdp(
  request: Request,
  tenantEnv: Env,
  context: ExecutionContext
): Promise<Response> {
  if (!isAwsExternalIdpRoute(request.method, new URL(request.url).pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const overlay = (
    tenantEnv as unknown as { [AWS_EXTERNAL_IDP_OVERLAY_KEY]?: AwsExternalIdpOverlay }
  )[AWS_EXTERNAL_IDP_OVERLAY_KEY];
  let env: Env;
  try {
    env = overlay ? await overlay.getExternalIdpEnv(tenantEnv) : tenantEnv;
  } catch {
    return unavailable('external_idp_environment_unavailable');
  }
  const missing = missingPort(env);
  return missing ? unavailable(missing) : app.fetch(request, env, context);
}
