import type { Env } from '@authrim/ar-lib-core';
import app from './index';

/**
 * The first administrator's enrolment on a fresh AWS Admin database: check the setup token, then
 * start and finish registering the first passkey. Exposed by the AWS admin host only under the
 * `m0_setup` route profile, whose admin Env sets `ADMIN_API_READ_ONLY_SETUP_ENROLMENT=enabled` so
 * that the shared read-only gate lets exactly these three requests reach their handlers.
 *
 * The existing Hono app still owns request context, CSRF, origin checks, the token checks, WebAuthn
 * verification and the atomic token consumption. This entrypoint only narrows which of its routes
 * the AWS ingress can expose. Issuing a token (`setup-token/generate`) is not exposed: on AWS a
 * token is issued by the maintenance action `issue-admin-setup` only.
 *
 * Matching is on the pathname exactly as received: no decoding, case folding, or slash folding.
 */
const EXACT_ROUTES = new Set([
  'POST /api/admin/setup-token/verify',
  'POST /api/admin/setup-token/passkey/options',
  'POST /api/admin/setup-token/passkey/complete',
]);

export function isAwsAdminSetupRoute(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'OPTIONS') return EXACT_ROUTES.has(`POST ${pathname}`);
  return EXACT_ROUTES.has(`${upper} ${pathname}`);
}

/**
 * The caller supplies an Env backed by durable AWS services and a waitUntil context. Ingress must
 * pass the original HTTPS URL and trusted tenant host, and must already have refused the request
 * once the first administrator exists.
 */
export function fetchAwsAdminSetup(
  request: Request,
  env: Env,
  context: ExecutionContext
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsAdminSetupRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return app.fetch(request, env, context);
}
