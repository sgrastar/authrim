import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  getRateLimitProfileAsync,
  protocolSurface,
  rateLimitMiddleware,
} from '@authrim/ar-lib-core';
import app from './index';

/**
 * The public discovery routes an AWS ingress can expose: the two metadata documents, the key set
 * and WebFinger (and the CORS preflight of the same paths).
 *
 * The discovery handlers themselves are the ones Cloudflare runs. This entrypoint only narrows
 * which routes reach them, refuses to run without the ports and surface that make the answer
 * correct for this runtime, and puts the shared read rate limit in front.
 */
const GET_PATHS = new Set([
  '/.well-known/openid-configuration',
  '/.well-known/oauth-authorization-server',
  '/.well-known/jwks.json',
  '/.well-known/webfinger',
]);

/** The surface endpoint that must be mounted for each route. */
const ENDPOINT_OF_PATH: Readonly<Record<string, 'discovery' | 'jwks' | 'webfinger'>> = {
  '/.well-known/openid-configuration': 'discovery',
  '/.well-known/oauth-authorization-server': 'discovery',
  '/.well-known/jwks.json': 'jwks',
  '/.well-known/webfinger': 'webfinger',
};

export function isAwsDiscoveryRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  return (verb === 'GET' || verb === 'OPTIONS') && GET_PATHS.has(pathname);
}

/** The shared limit of public reads, counted through the runtime's rate limit port. */
const guarded = new Hono<{ Bindings: Env }>();
guarded.use('*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'lenient');
  return rateLimitMiddleware({
    ...profile,
    keyScope: 'global',
    endpointClass: 'well_known',
  })(c, next);
});
guarded.all('*', (c) => app.fetch(c.req.raw, c.env, c.executionCtx));

function unavailable(reason: string): Response {
  return Response.json(
    { error: 'temporarily_unavailable', error_description: reason },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  );
}

/**
 * The caller supplies an Env with the key, sign-in state and protocol surface ports of this
 * runtime. Without them the answer would come from the Cloudflare paths (environment keys, the
 * unfiltered document), so every route refuses instead.
 */
export function fetchAwsDiscovery(
  request: Request,
  env: Env,
  context: ExecutionContext
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsDiscoveryRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (!env.KEY_RUNTIME_PORTS) return unavailable('key_runtime_ports_unavailable');
  if (!env.AUTH_RUNTIME_PORTS) return unavailable('auth_runtime_ports_unavailable');
  if (!env.OIDC_PROTOCOL_SURFACE) return unavailable('oidc_protocol_surface_required');
  const surface = protocolSurface(env);
  if (surface === 'malformed') return unavailable('oidc_protocol_surface_invalid');
  if (surface === null || !surface.endpoints.includes(ENDPOINT_OF_PATH[pathname])) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return guarded.fetch(request, env, context);
}
