import type { Env } from '@authrim/ar-lib-core';
import app from './index';

/**
 * Public ar-auth routes required by Admin passkey sign-in: the options/verify pair and
 * the sign-in methods read the console uses to choose what to show.
 *
 * The existing Hono app still owns request context, CSRF, origin checks, rate limits,
 * WebAuthn verification, and admin session creation. This entrypoint only narrows which
 * of its routes the AWS ingress can expose. Other `/api/admin/auth/*` routes (wallet
 * login) and Admin setup, invitation, and agent-login routes are not exposed.
 *
 * Matching is on the pathname exactly as received: no decoding, case folding, or slash folding.
 */
const EXACT_ROUTES = new Set([
  'POST /api/admin/auth/passkey/options',
  'POST /api/admin/auth/passkey/verify',
  'GET /api/admin/auth/methods',
]);

const INVITATION_ENROLLMENT_ROUTES = new Set([
  'POST /api/admin/invitations/redeem',
  'POST /api/admin/invitations/passkey/options',
  'POST /api/admin/invitations/passkey/register',
  'POST /api/admin/invitations/activate',
]);

export interface AwsAdminSignInRouteOptions {
  allowInvitations?: boolean;
}

export function isAwsAdminSignInRoute(
  method: string,
  pathname: string,
  options?: AwsAdminSignInRouteOptions
): boolean {
  const upper = method.toUpperCase();
  const allowsInvitation = (entry: string) =>
    options?.allowInvitations === true && INVITATION_ENROLLMENT_ROUTES.has(entry);
  if (upper === 'OPTIONS') {
    return (
      EXACT_ROUTES.has(`GET ${pathname}`) ||
      EXACT_ROUTES.has(`POST ${pathname}`) ||
      allowsInvitation(`POST ${pathname}`)
    );
  }
  const key = `${upper} ${pathname}`;
  return EXACT_ROUTES.has(key) || allowsInvitation(key);
}

/**
 * The caller supplies an Env backed by durable AWS services and a waitUntil
 * context. Ingress must pass the original HTTPS URL and trusted tenant host.
 */
export function fetchAwsAdminSignIn(
  request: Request,
  env: Env,
  context: ExecutionContext,
  options?: AwsAdminSignInRouteOptions
): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsAdminSignInRoute(request.method, pathname, options)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return app.fetch(request, env, context);
}
