import { Hono } from 'hono';
import { handle, type LambdaEvent, type LambdaContext } from 'hono/aws-lambda';
import { isIP } from 'node:net';
import { LOGIN_UI_ASSERTION_HEADER, PRESENTED_ORIGIN_HEADER, type Env } from '@authrim/ar-lib-core';
import { SAML_LOGIN_CANCEL_PATH } from '@authrim/ar-lib-core/services/saml-login-cancel';
import { createSAMLIdPApp } from '@authrim/ar-saml/idp-app';
import { fetchAwsPasskeyIdpAuth, isAwsPasskeyIdpAuthRoute } from '@authrim/ar-auth/aws-passkey-idp';
import { normalizeAwsRuntimeUiConfig, type AwsRuntimeUiConfig } from './ui/runtime-ui-config';
import type { AwsAdminRuntime } from './admin/admin-env';
import {
  ADMIN_ORIGIN_VERIFY_HEADER,
  ADMIN_ORIGIN_VERIFY_SECRET,
  VIEWER_ADDRESS_HEADER,
  fetchAwsAdminReadiness,
  fetchAwsAdminRequest,
  indexAwsAdminHosts,
  indexAwsPlatformAdminHost,
  parseViewerAddress,
  verifyOriginSecret,
  type AwsAdminHost,
} from './admin/admin-http';
import { PLATFORM_TENANT_ID } from './admin/admin-setup-state';
import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { logRequestFailure } from './logging/diagnostics';
import { noteAwsRequestSide, noteAwsRoutes, type AwsRequestSide } from './logging/request-log';
import { AWS_RUNTIME_STAGE } from './stage';
import {
  buildAwsHostMap,
  dispatchAwsRequest,
  lookupAwsPublicHost,
  type AwsHostLayout,
  type AwsPublicHost,
} from './ingress/host-map';
import {
  rebuildTenantRequest,
  resolveAwsBrowserContext,
  stripIngressHeaders,
} from './ingress/browser-context';
import {
  TENANT_BOOTSTRAP_INCOMPLETE,
  isTenantEnabled,
  type TenantPhaseReader,
} from './tenant/tenant-phase';

declare const AUTHRIM_AWS_EMBEDDED_UI: boolean;

export interface AwsTenantRuntime {
  tenantId: string;
  /** Canonical public HTTPS origin, also used by the imported SAML/WebAuthn configuration. */
  origin: string;
  env: Env;
  /** Undefined retains compatibility with the original embedded rehearsal profile. */
  ui?: AwsRuntimeUiConfig;
  /** Present only when the deployment set `adminApi`; serves its console host (admin-http.ts). */
  admin?: AwsAdminRuntime;
  /** Verify imported data/key generations and database availability before serving traffic. */
  assertReady(this: void): Promise<void>;
  /**
   * Set on the tenant a fresh environment creates (tenant `default`), as opposed to a restored
   * tenant. It is served only together with `platformAdmin` and `freshIngress`.
   */
  fresh?: true;
  /**
   * A fresh tenant's preparation phase (tenant/tenant-phase.ts). Where set, its routes answer
   * 503 `tenant_bootstrap_incomplete` until the phase is `enabled`, before anything else runs.
   */
  phase?: TenantPhaseReader;
}

/**
 * A fresh environment's only served component (no restored tenant): the Admin API's console host
 * for the platform tenant `default` (startup/load-fresh-environment.ts).
 */
export type AwsPlatformAdminRuntime = AwsAdminHost;

export interface AwsSamlRuntimeOptions {
  /** Restored tenants. At least one, unless `platformAdmin` is given; then exactly none. */
  tenants: readonly AwsTenantRuntime[];
  /**
   * Fresh environment only. The runtime then serves the console host (its Admin routes and
   * `GET /health/ready`) and nothing else: every other host is refused as an unknown host is.
   */
  platformAdmin?: AwsPlatformAdminRuntime;
  /**
   * Fresh environment with its tenant only (one `fresh` tenant in `tenants`, and `platformAdmin`):
   * the public hosts and the login UI's shared secret. Every request then goes through the
   * CloudFront provenance check and the host map (see `fetchFreshEnvironment`).
   */
  freshIngress?: AwsFreshIngressOptions;
}

/** What answers `GET /health/ready` on a host with the issuer role in a fresh environment. */
export type AwsFreshReadiness = (input: {
  /** The request with tenant headers removed; the CloudFront hop's headers are kept. */
  request: Request;
  host: AwsPublicHost;
  tenant: AwsTenantRuntime;
  platformAdmin: AwsPlatformAdminRuntime;
}) => Promise<Response>;

export interface AwsFreshIngressOptions {
  layout: AwsHostLayout;
  /** Verifies the login UI server's signed statements (base64url, 256 bits or more). */
  loginUiProxySecret: string;
  /** Readiness on the issuer host. Default: `defaultFreshReadiness`. */
  readiness?: AwsFreshReadiness;
  /**
   * Optional dynamic tenant resolver for `<tenant>.<IssuerHost>` requests in multi-tenant fresh
   * environments. Returns `undefined` when no active tenant with that id exists (answered 404).
   */
  resolveDynamicTenant?: (
    tenantId: string
  ) => Promise<
    (AwsTenantRuntime & { layout: AwsHostLayout; readiness?: AwsFreshReadiness }) | undefined
  >;
}

type TenantFailureStage =
  | 'resolve_tenant'
  | 'load'
  | 'phase'
  | 'ready'
  /** The handler, or the background work it registered. */
  | 'handler';

function logTenantFailure(
  stage: TenantFailureStage,
  tenantId: string | undefined,
  error: unknown
): void {
  logRequestFailure('authrim.aws_tenant_request_failure', stage, tenantId, error);
}

function refuseFresh(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * A failure answered on a fresh environment is never stored by a cache: a response other than
 * 2xx gets `Cache-Control: no-store` unless whoever answered it already chose a Cache-Control.
 * A successful response is returned as it is.
 */
function noStoreUnlessSuccessful(response: Response): Response {
  if (response.ok || response.headers.has('Cache-Control')) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Readiness as a fresh environment has answered it so far: the console's own readiness where the
 * host is also the console's, otherwise the tenant's.
 */
export const defaultFreshReadiness: AwsFreshReadiness = async ({
  request,
  host,
  tenant,
  platformAdmin,
}) => {
  if (host.roles.has('admin')) return fetchAwsAdminReadiness(request, platformAdmin);
  try {
    await tenant.assertReady();
  } catch (error) {
    logTenantFailure('ready', tenant.tenantId, error);
    return refuseFresh('temporarily_unavailable', 503);
  }
  return Response.json({ status: 'ready' }, { headers: { 'Cache-Control': 'no-store' } });
};

/** The ports a fresh tenant serves with (SAML is not one of them) and its identity. */
function assertFreshTenantEnvironment(
  tenant: AwsTenantRuntime,
  platformAdmin: AwsPlatformAdminRuntime,
  ingress: AwsFreshIngressOptions
): void {
  const env = tenant.env;
  if (
    !env.AUTH_RUNTIME_PORTS ||
    !env.RUNTIME_DATA_PORTS ||
    !env.AUDIT_RUNTIME_PORTS ||
    !env.EVENT_RUNTIME_PORTS ||
    !env.KEY_RUNTIME_PORTS ||
    !env.OIDC_PROTOCOL_SURFACE
  ) {
    throw new Error('aws_runtime_ports_required');
  }
  if (
    env.SAML_RUNTIME_PORTS ||
    tenant.tenantId !== PLATFORM_TENANT_ID ||
    tenant.origin !== ingress.layout.issuerOrigin ||
    env.DEFAULT_TENANT_ID !== tenant.tenantId ||
    env.ISSUER_URL !== tenant.origin ||
    platformAdmin.admin.config.origin !== ingress.layout.adminUiOrigin
  ) {
    throw new Error('aws_tenant_environment_conflict');
  }
  if (!ADMIN_ORIGIN_VERIFY_SECRET.test(ingress.loginUiProxySecret)) {
    throw new Error('aws_tenant_inventory_invalid');
  }
}

/**
 * Run a tenant handler inside the DR covered operation. Lambda must await background writes
 * before the invocation ends: each `waitUntil` promise gets its rejection handler when it is
 * registered, and all of them are awaited before the response is returned.
 */
async function runTenantOperation(
  tenantId: string,
  env: Env,
  operation: (env: Env, context: ExecutionContext) => Response | Promise<Response>
): Promise<Response> {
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
  try {
    return await runSamlDrCoveredOperation(env, execution, async (covered, tracked) => {
      try {
        if (!tracked) throw new Error('aws_execution_context_missing');
        const response = await operation(covered, tracked);
        for (let index = 0; index < pending.length; index += 1) {
          const result = await pending[index];
          if (result.status === 'rejected') throw result.reason;
        }
        return response;
      } finally {
        await Promise.allSettled(pending);
      }
    });
  } catch (error) {
    logTenantFailure('handler', tenantId, error);
    await Promise.allSettled(pending);
    return refuseFresh('temporarily_unavailable', 503);
  }
}

type TenantHandler = (
  request: Request,
  env: Env,
  context: ExecutionContext
) => Response | Promise<Response>;

interface TenantEntry {
  serve: TenantHandler;
  side: AwsRequestSide;
}

/**
 * The entrypoint that answers a tenant route, chosen by each entrypoint's own allow-set: the
 * discovery documents, the login UI's public reads of the Admin API package, or the end-user
 * routes of ar-auth. Each is loaded on the first request that may need it only, as the admin
 * entry points are. None: the route is not mounted (404).
 */
async function tenantHandlerFor(
  method: string,
  pathname: string
): Promise<TenantEntry | undefined> {
  const discovery = await import('@authrim/ar-discovery/aws-discovery');
  if (discovery.isAwsDiscoveryRoute(method, pathname))
    return { serve: discovery.fetchAwsDiscovery, side: 'tenant' };
  const endUser = await import('@authrim/ar-auth/aws-oidc-end-user');
  if (endUser.isAwsOidcEndUserRoute(method, pathname)) {
    noteAwsRoutes('end-user', () => endUser.AWS_OIDC_END_USER_ROUTES);
    return { serve: endUser.fetchAwsOidcEndUser, side: 'tenant' };
  }
  const bootstrap = await import('@authrim/ar-management/aws-public-bootstrap');
  if (bootstrap.isAwsPublicBootstrapRoute(method, pathname))
    return { serve: bootstrap.fetchAwsPublicBootstrap, side: 'ui-public' };
  const token = await import('@authrim/ar-token/aws-token');
  if (token.isAwsTokenRoute(method, pathname))
    return { serve: token.fetchAwsToken, side: 'tenant' };
  const userinfo = await import('@authrim/ar-userinfo/aws-userinfo');
  if (userinfo.isAwsUserinfoRoute(method, pathname))
    return { serve: userinfo.fetchAwsUserinfo, side: 'tenant' };
  const tokenManagement = await import('@authrim/ar-management/aws-token-management');
  if (tokenManagement.isAwsTokenManagementRoute(method, pathname))
    return { serve: tokenManagement.fetchAwsTokenManagement, side: 'tenant' };
  if (pathname.startsWith('/auth/external/') || pathname.startsWith('/api/external/')) {
    const externalIdp = await import('@authrim/ar-bridge/aws-external-idp');
    if (externalIdp.isAwsExternalIdpRoute(method, pathname)) {
      noteAwsRoutes('external-idp', () => externalIdp.AWS_EXTERNAL_IDP_ROUTES);
      return { serve: externalIdp.fetchAwsExternalIdp, side: 'tenant' };
    }
  }
  if (
    pathname.startsWith('/api/account/') ||
    pathname.startsWith('/me/devices') ||
    pathname.startsWith('/api/user/consents') ||
    pathname.startsWith('/auth/step-up/')
  ) {
    const selfService = await import('@authrim/ar-management/aws-account-self-service');
    if (selfService.isAwsAccountSelfServiceRoute(method, pathname)) {
      noteAwsRoutes('self-service', () => selfService.AWS_ACCOUNT_SELF_SERVICE_ROUTES);
      return { serve: selfService.fetchAwsAccountSelfService, side: 'tenant' };
    }
  }
  return undefined;
}

const TENANT_SUBDOMAIN_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const TENANT_SUBDOMAIN_ROLES: ReadonlySet<'issuer' | 'login'> = new Set(['issuer', 'login']);

function extractTenantSubdomain(requestHost: string, issuerHost: string): string | undefined {
  const lower = requestHost.toLowerCase();
  const suffix = `.${issuerHost.toLowerCase()}`;
  if (!lower.endsWith(suffix)) return undefined;
  const label = lower.slice(0, lower.length - suffix.length);
  if (!TENANT_SUBDOMAIN_SHAPE.test(label) || label === PLATFORM_TENANT_ID) return undefined;
  return label;
}

/** `note` is told which side answers, once that is decided. */
type FreshFetch = (raw: Request, note: (side: AwsRequestSide) => void) => Promise<Response>;

/**
 * A fresh environment with its tenant, in this order: the CloudFront provenance check (before any
 * other header is read), the viewer address, the browser context (from the raw headers, before
 * anything is removed), the host map, then the admin side with the original request or the
 * tenant side with the request rebuilt from the context.
 */
function fetchFreshEnvironment(
  tenant: AwsTenantRuntime,
  platformAdmin: AwsPlatformAdminRuntime,
  ingress: AwsFreshIngressOptions
): FreshFetch {
  const hosts = buildAwsHostMap(ingress.layout);
  const issuerHost = new URL(ingress.layout.issuerOrigin).host;
  const verify = platformAdmin.ingress;
  if (!verify) throw new Error('aws_tenant_inventory_invalid');
  const readiness = ingress.readiness ?? defaultFreshReadiness;
  const answer: FreshFetch = async (raw, note) => {
    if (!verifyOriginSecret(raw, verify)) return refuseFresh('untrusted_ingress', 403);
    const viewerIp = parseViewerAddress(raw.headers.get(VIEWER_ADDRESS_HEADER));
    if (!viewerIp) return refuseFresh('untrusted_ingress', 400);
    const url = new URL(raw.url);
    const hostHeader = raw.headers.get('host');
    if (hostHeader !== null && hostHeader.toLowerCase() !== url.host) {
      return refuseFresh('not_found', 404);
    }
    let host = lookupAwsPublicHost(hosts, url.host);
    let activeTenant: AwsTenantRuntime = tenant;
    let activeLayout: AwsHostLayout = ingress.layout;
    let activeReadiness: AwsFreshReadiness = readiness;
    if (!host && ingress.resolveDynamicTenant) {
      const subdomainTenantId = extractTenantSubdomain(url.host, issuerHost);
      if (subdomainTenantId) {
        let dynamicTenant:
          | (AwsTenantRuntime & { layout: AwsHostLayout; readiness?: AwsFreshReadiness })
          | undefined;
        try {
          dynamicTenant = await ingress.resolveDynamicTenant(subdomainTenantId);
        } catch (error) {
          // The host's label names no tenant yet, and anyone can ask for any label: not logged.
          logTenantFailure('resolve_tenant', undefined, error);
          return refuseFresh('temporarily_unavailable', 503);
        }
        if (dynamicTenant) {
          host = {
            host: url.host.toLowerCase(),
            origin: dynamicTenant.origin,
            roles: TENANT_SUBDOMAIN_ROLES,
          };
          activeTenant = dynamicTenant;
          activeLayout = dynamicTenant.layout;
          activeReadiness = dynamicTenant.readiness ?? defaultFreshReadiness;
        }
      }
    }
    if (!host || url.origin !== host.origin) {
      return refuseFresh('not_found', 404);
    }
    const context = await resolveAwsBrowserContext({
      raw,
      host,
      layout: activeLayout,
      clientIp: viewerIp,
      captured: { origin: raw.headers.get('origin'), referer: raw.headers.get('referer') },
      loginUiProxySecret: ingress.loginUiProxySecret,
      nowMs: Date.now(),
    });
    const route = dispatchAwsRequest(host, raw.method, url.pathname, AWS_RUNTIME_STAGE);
    if (route === 'not_found') return refuseFresh('not_found', 404);
    const isReadyRoute = url.pathname === '/health/ready';
    note(route);
    if (route === 'admin' || isReadyRoute) {
      // The admin side checks the CloudFront hop and `X-Tenant-Id` itself, so
      // those headers stay on `admin` routes; non-admin readiness still drops `X-Tenant-Id`.
      const adminRequest = new Request(raw, {
        headers: stripIngressHeaders(
          raw.headers,
          route === 'admin'
            ? [ADMIN_ORIGIN_VERIFY_HEADER, VIEWER_ADDRESS_HEADER, 'x-tenant-id']
            : [ADMIN_ORIGIN_VERIFY_HEADER, VIEWER_ADDRESS_HEADER]
        ),
      });
      if (isReadyRoute) {
        if (raw.method !== 'GET') return refuseFresh('not_found', 404);
        return route === 'admin'
          ? fetchAwsAdminReadiness(adminRequest, platformAdmin)
          : activeReadiness({
              request: adminRequest,
              host,
              tenant: activeTenant,
              platformAdmin,
            });
      }
      return fetchAwsAdminRequest(adminRequest, platformAdmin, undefined);
    }
    let entry: TenantEntry | undefined;
    try {
      entry = await tenantHandlerFor(raw.method, url.pathname);
    } catch (error) {
      logTenantFailure('load', activeTenant.tenantId, error);
      return refuseFresh('temporarily_unavailable', 503);
    }
    if (!entry) return refuseFresh('not_found', 404);
    note(entry.side);
    // The phase gate: before the tenant's readiness, rate limit, keys or data are touched. A
    // phase that cannot be read is not `enabled`.
    const logPhase = (error: unknown) => logTenantFailure('phase', activeTenant.tenantId, error);
    if (activeTenant.phase && !(await isTenantEnabled(activeTenant.phase, logPhase))) {
      return Response.json(
        { error: 'temporarily_unavailable', error_description: TENANT_BOOTSTRAP_INCOMPLETE },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    try {
      await activeTenant.assertReady();
    } catch (error) {
      logTenantFailure('ready', activeTenant.tenantId, error);
      return refuseFresh('temporarily_unavailable', 503);
    }
    const request = rebuildTenantRequest(raw, context, activeLayout);
    const { serve } = entry;
    return runTenantOperation(activeTenant.tenantId, activeTenant.env, (env, execution) =>
      serve(request, env, execution)
    );
  };
  return async (raw, note) => noStoreUnlessSuccessful(await answer(raw, note));
}

/** A copy of `headers` without the browser-origin evidence and the login UI's statement. */
function withoutClientEvidence(headers: Headers): Headers {
  const result = new Headers(headers);
  result.delete(PRESENTED_ORIGIN_HEADER);
  result.delete(LOGIN_UI_ASSERTION_HEADER);
  return result;
}

const PROTOCOL_PATHS = new Set([
  '/saml/idp/metadata',
  '/saml/idp/sso',
  // Answers the SP for a sign-in the person cancelled (handed over by the Flow cancel).
  SAML_LOGIN_CANCEL_PATH,
  '/idp/profile/SAML2/Redirect/SSO',
  '/idp/profile/SAML2/POST/SSO',
]);

/** Compose real handlers; this factory does not create or seed authenticated sessions. */
export function createAwsSamlRuntime(options: AwsSamlRuntimeOptions) {
  const freshTenants = options.tenants.filter((tenant) => tenant.fresh === true);
  const restoredTenants = options.tenants.filter((tenant) => tenant.fresh !== true);
  if (options.platformAdmin !== undefined) {
    if (restoredTenants.length !== 0 || freshTenants.length > 1)
      throw new Error('aws_tenant_inventory_invalid');
  } else if (options.tenants.length === 0) {
    throw new Error('aws_tenant_inventory_required');
  } else if (freshTenants.length !== 0) {
    throw new Error('aws_tenant_inventory_invalid');
  }
  if ((freshTenants.length === 1) !== (options.freshIngress !== undefined)) {
    throw new Error('aws_tenant_inventory_invalid');
  }
  const tenants = new Map<string, AwsTenantRuntime>();
  for (const tenant of restoredTenants) {
    const ui = normalizeAwsRuntimeUiConfig(tenant.ui);
    if (
      typeof AUTHRIM_AWS_EMBEDDED_UI !== 'undefined' &&
      !AUTHRIM_AWS_EMBEDDED_UI &&
      ui.ui.login.mode === 'embedded-rehearsal'
    ) {
      throw new Error('aws_embedded_ui_not_packaged');
    }
    const url = new URL(tenant.origin);
    if (
      url.protocol !== 'https:' ||
      url.origin !== tenant.origin ||
      url.username ||
      url.password ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(tenant.tenantId) ||
      tenants.has(url.host)
    ) {
      throw new Error('aws_tenant_inventory_invalid');
    }
    if (
      !tenant.env.SAML_RUNTIME_PORTS ||
      !tenant.env.AUTH_RUNTIME_PORTS ||
      !tenant.env.RUNTIME_DATA_PORTS ||
      !tenant.env.AUDIT_RUNTIME_PORTS ||
      !tenant.env.EVENT_RUNTIME_PORTS
    ) {
      throw new Error('aws_runtime_ports_required');
    }
    if (tenant.env.DEFAULT_TENANT_ID !== tenant.tenantId || tenant.env.ISSUER_URL !== url.origin) {
      throw new Error('aws_tenant_environment_conflict');
    }
    tenants.set(url.host, tenant);
  }
  const platformAdmin = options.platformAdmin;
  const adminHosts: ReadonlyMap<string, AwsAdminHost> =
    platformAdmin === undefined
      ? indexAwsAdminHosts(tenants)
      : indexAwsPlatformAdminHost(platformAdmin);
  let fresh: FreshFetch | undefined;
  if (platformAdmin !== undefined && freshTenants.length === 1 && options.freshIngress) {
    assertFreshTenantEnvironment(freshTenants[0], platformAdmin, options.freshIngress);
    fresh = fetchFreshEnvironment(freshTenants[0], platformAdmin, options.freshIngress);
  }

  const idp = createSAMLIdPApp({
    tenantMiddleware: async (c, next) => {
      const tenant = tenants.get(new URL(c.req.url).host);
      if (!tenant) return c.json({ error: 'not_found' }, 404);
      // The outer app verified this origin against deployment-owned inventory.
      const data = tenant.env.RUNTIME_DATA_PORTS;
      if (!data) return c.json({ error: 'temporarily_unavailable' }, 503);
      const metadata = await data.resolveTenant(tenant.tenantId);
      if (metadata.tenantId !== tenant.tenantId || metadata.runtimeKind !== 'portable') {
        return c.json({ error: 'temporarily_unavailable' }, 503);
      }
      const context = c as unknown as { set(key: string, value: unknown): void };
      context.set('tenantId', tenant.tenantId);
      context.set('tenantMetadataContext', metadata);
      await next();
    },
  });

  const app = new Hono<{
    Bindings: { event?: object; requestContext?: { http?: { sourceIp?: string } } };
  }>();
  app.all('*', async (c) => {
    const note = (side: AwsRequestSide) => noteAwsRequestSide(c.env?.event, side);
    if (fresh) return fresh(c.req.raw, note);
    const url = new URL(c.req.url);
    const adminTenant = adminHosts.get(url.host);
    if (adminTenant) {
      note('admin');
      // The console's handlers never see browser-origin evidence or a login UI statement a client
      // sent: only the fresh environment's ingress sets them, and not on this path.
      const adminRaw = new Request(c.req.raw, {
        headers: withoutClientEvidence(c.req.raw.headers),
      });
      // A fresh environment has no tenant host to answer readiness on: its console host does.
      if (platformAdmin && c.req.method === 'GET' && url.pathname === '/health/ready') {
        return fetchAwsAdminReadiness(adminRaw, adminTenant, c.env?.requestContext?.http?.sourceIp);
      }
      return fetchAwsAdminRequest(adminRaw, adminTenant, c.env?.requestContext?.http?.sourceIp);
    }
    const tenant = tenants.get(url.host);
    const host = c.req.header('host');
    const requestedTenant = c.req.header('x-tenant-id');
    if (
      !tenant ||
      url.origin !== tenant.origin ||
      (host !== undefined && host.toLowerCase() !== url.host.toLowerCase()) ||
      (requestedTenant !== undefined && requestedTenant !== tenant.tenantId)
    ) {
      return c.json({ error: 'not_found' }, 404);
    }
    const isReadyRoute = c.req.method === 'GET' && url.pathname === '/health/ready';
    const login = normalizeAwsRuntimeUiConfig(tenant.ui).ui.login;
    const isLoginRoute =
      login.mode === 'embedded-rehearsal' &&
      c.req.method === 'GET' &&
      ['/login', '/reauth'].includes(url.pathname);
    const isAuthRoute =
      login.mode !== 'disabled' && isAwsPasskeyIdpAuthRoute(c.req.method, url.pathname);
    const isProtocolRoute = PROTOCOL_PATHS.has(url.pathname);
    if (!isReadyRoute && !isLoginRoute && !isAuthRoute && !isProtocolRoute) {
      return c.json({ error: 'not_found' }, 404);
    }
    note('tenant');
    try {
      await tenant.assertReady();
    } catch (error) {
      logTenantFailure('ready', tenant.tenantId, error);
      return c.json({ error: 'temporarily_unavailable' }, 503);
    }
    if (isReadyRoute) return c.json({ status: 'ready' });
    if (
      isLoginRoute &&
      (typeof AUTHRIM_AWS_EMBEDDED_UI === 'undefined' || AUTHRIM_AWS_EMBEDDED_UI)
    ) {
      const { renderAwsPasskeyLoginPage } = await import('./ui/passkey-login');
      return renderAwsPasskeyLoginPage(c.req.raw);
    }

    const sourceIp = c.env?.requestContext?.http?.sourceIp;
    if (!sourceIp || !isIP(sourceIp)) {
      return c.json({ error: 'untrusted_ingress' }, 400);
    }
    // Only API Gateway's integration context supplies the IP used by auth/rate limiting. Every
    // header an ingress alone may set goes, the browser-origin evidence included: no ingress on
    // this path sets it, so any copy of it came from the client.
    const headers = stripIngressHeaders(c.req.raw.headers);
    headers.set('x-forwarded-for', sourceIp);
    headers.set('x-forwarded-proto', 'https');
    const request = new Request(c.req.raw, { headers });

    // Lambda must await background auth/audit writes before the invocation ends.
    const pending: Promise<PromiseSettledResult<unknown>>[] = [];
    const execution = {
      waitUntil(promise: Promise<unknown>) {
        // Attach the rejection handler immediately: Node must not treat an early rejection
        // as unhandled while the main handler is still doing database work.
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
    try {
      return await runSamlDrCoveredOperation(tenant.env, execution, async (covered, tracked) => {
        try {
          if (!tracked) throw new Error('aws_execution_context_missing');
          const response = await (isAuthRoute
            ? fetchAwsPasskeyIdpAuth(request, covered, tracked)
            : idp.fetch(request, covered, tracked));
          for (let index = 0; index < pending.length; index += 1) {
            const result = await pending[index];
            if (result.status === 'rejected') throw result.reason;
          }
          return response;
        } finally {
          await Promise.allSettled(pending);
        }
      });
    } catch (error) {
      logTenantFailure('handler', tenant.tenantId, error);
      await Promise.allSettled(pending);
      return c.json({ error: 'temporarily_unavailable' }, 503);
    }
  });
  const invoke = handle(app);
  const handler = async (event: LambdaEvent, context?: LambdaContext) => {
    if (
      !('version' in event) ||
      event.version !== '2.0' ||
      !('rawPath' in event) ||
      !('http' in event.requestContext) ||
      typeof event.requestContext.domainName !== 'string' ||
      event.requestContext.domainName.length === 0 ||
      !isIP(event.requestContext.http.sourceIp)
    ) {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'untrusted_ingress' }),
        isBase64Encoded: false,
      };
    }
    return invoke(event, context);
  };
  return { app, handler };
}
