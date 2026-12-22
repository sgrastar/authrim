import {
  csrfProtectionMiddleware,
  getRateLimitProfileAsync,
  getTenantIdFromContext,
  getTenantSettingsDocument,
  isAllowedOrigin,
  parseAllowedOrigins,
  rateLimitMiddleware,
  requestContextMiddleware,
  type Env,
} from '@authrim/ar-lib-core';
import { Hono, type Context, type MiddlewareHandler, type Next } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { getAccountCapabilitiesHandler } from './account-capabilities';
import {
  listAccountConsentsHandler,
  withdrawAccountOAuthClientConsentHandler,
  withdrawAccountSamlConsentHandler,
  withdrawAccountStatementConsentHandler,
} from './account-consents';
import { createInProcessAccountDirectory } from './account-directory-service';
import { listAccountOperationsHandler } from './account-operations';
import {
  getAccountProfileHandler,
  getAccountReauthStatusHandler,
  updateAccountProfileHandler,
} from './account-page';
import {
  completeAccountEmailCodeReauthHandler,
  completeAccountPasskeyReauthHandler,
  completeAccountPasskeyRegistrationHandler,
  createAccountPasskeyOptionsHandler,
  createAccountPasskeyReauthOptionsHandler,
  deleteAccountPasskeyHandler,
  listAccountPasskeysHandler,
  sendAccountEmailCodeReauthHandler,
  updateAccountPasskeyHandler,
} from './account-passkeys';
import { consumeAccountReturnHandler, createAccountReturnHandler } from './account-return';
import { deleteAccountSessionHandler, listAccountSessionsHandler } from './account-sessions';
import { publicBodyLimitMiddleware } from './admin-body-limit';
import {
  getAccountLaunchersHandler,
  launchAccountLauncherHandler,
  setAccountLauncherFavoriteHandler,
} from './launchers';
import { LOG_READ_COST_HEADERS } from './log-read-adapter';
import { stepUpRouter } from './routes/step-up';
import {
  deleteMyDeviceHandler,
  listMyDevicesHandler,
  updateMyDeviceHandler,
} from './self-service-devices';
import { userConsentRevokeHandler, userConsentsListHandler } from './user-consents';

/**
 * End-user Account Self-Service Portal (`/api/account/*`), device management (`/me/devices*`),
 * end-user consent management (`/api/user/consents*`) and out-of-band step-up challenges
 * (`/auth/step-up/*`) as an AWS ingress may expose them.
 *
 * Mounts the shared self-service handlers and middleware directly without pulling in the rest of
 * the Management Worker entry (`./index`), so static AWS binding reachability inspects every
 * reachable self-service handler without disturbing `aws-token-management.ts` narrowing.
 */
const PARAM = '[A-Za-z0-9._~-]+';

interface RouteShape {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly route: string;
  readonly path: RegExp;
}

function shape(
  method: RouteShape['method'],
  route: string,
  reserved: readonly string[] = []
): RouteShape {
  const param = reserved.length > 0 ? `(?!(?:${reserved.join('|')})(?:/|$))${PARAM}` : PARAM;
  return {
    method,
    route,
    path: new RegExp(`^${route.replace(/:[A-Za-z0-9_]+/gu, param)}$`, 'u'),
  };
}

const ROUTES: readonly RouteShape[] = Object.freeze([
  // Account profile & return handoff
  shape('GET', '/api/account/profile'),
  shape('PATCH', '/api/account/profile'),
  shape('POST', '/api/account/return'),
  shape('POST', '/api/account/return/:id/consume'),
  // Capabilities & application launchers
  shape('GET', '/api/account/capabilities'),
  shape('GET', '/api/account/launchers'),
  shape('GET', '/api/account/launchers/:id/launch'),
  shape('PUT', '/api/account/launchers/:id/favorite'),
  // Re-authentication (passkey and email OTP)
  shape('GET', '/api/account/reauth/status'),
  shape('POST', '/api/account/reauth/passkey/options'),
  shape('POST', '/api/account/reauth/passkey/complete'),
  shape('POST', '/api/account/reauth/email-code/send'),
  shape('POST', '/api/account/reauth/email-code/complete'),
  // Consents & recent operations
  shape('GET', '/api/account/consents'),
  shape('DELETE', '/api/account/consents/oauth-client'),
  shape('DELETE', '/api/account/consents/saml-sp'),
  shape('DELETE', '/api/account/consents/statements/:statementId'),
  shape('GET', '/api/account/operations'),
  // Active browser sessions
  shape('GET', '/api/account/sessions'),
  shape('DELETE', '/api/account/sessions/:id'),
  // Passkey management
  shape('GET', '/api/account/passkeys'),
  shape('POST', '/api/account/passkeys/options'),
  shape('POST', '/api/account/passkeys/complete'),
  shape('PATCH', '/api/account/passkeys/:id', ['options', 'complete']),
  shape('DELETE', '/api/account/passkeys/:id', ['options', 'complete']),
  // Self-service device inventory (cookie & Bearer forms)
  shape('GET', '/api/account/devices'),
  shape('PATCH', '/api/account/devices/:id'),
  shape('DELETE', '/api/account/devices/:id'),
  shape('GET', '/me/devices'),
  shape('PATCH', '/me/devices/:id'),
  shape('DELETE', '/me/devices/:id'),
  // User consents API
  shape('GET', '/api/user/consents'),
  shape('DELETE', '/api/user/consents/:clientId'),
  // Step-up challenge flows
  shape('POST', '/auth/step-up/start'),
  shape('GET', '/auth/step-up/actions/:actionId'),
  shape('POST', '/auth/step-up/actions/:actionId/complete'),
  shape('POST', '/auth/step-up/actions/:actionId/resend'),
  shape('DELETE', '/auth/step-up/actions/:actionId'),
]);

export const AWS_ACCOUNT_SELF_SERVICE_ROUTES: readonly string[] = Object.freeze(
  ROUTES.map((item) => `${item.method} ${item.route}`)
);

export const AWS_ACCOUNT_SELF_SERVICE_DIRECTORY_BUDGET_MS = 20_000;

export function isAwsAccountSelfServiceRoute(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') return ROUTES.some((item) => item.path.test(pathname));
  return ROUTES.some((item) => item.method === verb && item.path.test(pathname));
}

const selfServiceApp = new Hono<{ Bindings: Env }>();

selfServiceApp.use('*', requestContextMiddleware());
selfServiceApp.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
    strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
  })
);

selfServiceApp.use('*', async (c: Context<{ Bindings: Env }, string>, next: Next) => {
  let allowedOriginsStr: string | null = null;
  const tenantSettings = await getTenantSettingsDocument(
    c.env,
    getTenantIdFromContext(c),
    'tenant'
  );
  if (tenantSettings) {
    const kvValue = tenantSettings['tenant.allowed_origins'];
    if (typeof kvValue === 'string' && kvValue.length > 0) {
      allowedOriginsStr = kvValue;
    }
  }
  if (c.env.ALLOWED_ORIGINS) {
    allowedOriginsStr = allowedOriginsStr
      ? `${allowedOriginsStr},${c.env.ALLOWED_ORIGINS}`
      : c.env.ALLOWED_ORIGINS;
  }
  const allowedOrigins = allowedOriginsStr ? parseAllowedOrigins(allowedOriginsStr) : null;
  const allowCredentials = !!allowedOrigins && allowedOrigins.length > 0;
  const validateOrigin = (origin: string): string | undefined | null => {
    if (!allowedOrigins || allowedOrigins.length === 0) return origin;
    return isAllowedOrigin(origin, allowedOrigins) ? origin : null;
  };
  const corsHandler: MiddlewareHandler<{ Bindings: Env }> = cors({
    origin: validateOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'DPoP',
      'If-Match',
      'If-None-Match',
      'X-Tenant-Id',
      'X-Diagnostic-Session-Id',
    ],
    exposeHeaders: [
      'X-Authrim-Log-Consistency',
      'X-Authrim-Log-Pending-Deliveries',
      'X-Authrim-Log-Complete',
      ...LOG_READ_COST_HEADERS,
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'ETag',
      'Location',
    ],
    maxAge: 86400,
    credentials: allowCredentials,
  });
  return corsHandler(c, next);
});

// Self-service device inventory (`/me/devices*`)
for (const devicePath of ['/me/devices', '/me/devices/*']) {
  selfServiceApp.use(devicePath, async (c: Context<{ Bindings: Env }>, next: Next) => {
    const profile = await getRateLimitProfileAsync(c.env, 'moderate');
    return rateLimitMiddleware({
      ...profile,
      endpoints: [devicePath],
      endpointClass: 'mgmt_me_devices',
    })(c, next);
  });
}
selfServiceApp.use('/me/devices/*', publicBodyLimitMiddleware());
selfServiceApp.get('/me/devices', listMyDevicesHandler);
selfServiceApp.patch('/me/devices/:id', updateMyDeviceHandler);
selfServiceApp.delete('/me/devices/:id', deleteMyDeviceHandler);

// Account Self-Service Portal (`/api/account/*`)
selfServiceApp.use('/api/account/*', publicBodyLimitMiddleware());
selfServiceApp.use('/api/account/*', csrfProtectionMiddleware({ skipForBearerToken: false }));
selfServiceApp.use('/api/account/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/account/*'],
    endpointClass: 'mgmt_account',
  })(c, next);
});
selfServiceApp.get('/api/account/profile', getAccountProfileHandler);
selfServiceApp.patch('/api/account/profile', updateAccountProfileHandler);
selfServiceApp.post('/api/account/return', createAccountReturnHandler);
selfServiceApp.post('/api/account/return/:id/consume', consumeAccountReturnHandler);
selfServiceApp.get('/api/account/capabilities', getAccountCapabilitiesHandler);
selfServiceApp.get('/api/account/launchers', getAccountLaunchersHandler);
selfServiceApp.get('/api/account/launchers/:id/launch', launchAccountLauncherHandler);
selfServiceApp.put('/api/account/launchers/:id/favorite', setAccountLauncherFavoriteHandler);
selfServiceApp.get('/api/account/reauth/status', getAccountReauthStatusHandler);
selfServiceApp.post(
  '/api/account/reauth/passkey/options',
  createAccountPasskeyReauthOptionsHandler
);
selfServiceApp.post('/api/account/reauth/passkey/complete', completeAccountPasskeyReauthHandler);
selfServiceApp.post('/api/account/reauth/email-code/send', sendAccountEmailCodeReauthHandler);
selfServiceApp.post(
  '/api/account/reauth/email-code/complete',
  completeAccountEmailCodeReauthHandler
);
selfServiceApp.get('/api/account/consents', listAccountConsentsHandler);
selfServiceApp.delete('/api/account/consents/saml-sp', withdrawAccountSamlConsentHandler);
selfServiceApp.delete(
  '/api/account/consents/oauth-client',
  withdrawAccountOAuthClientConsentHandler
);
selfServiceApp.delete(
  '/api/account/consents/statements/:statementId',
  withdrawAccountStatementConsentHandler
);
selfServiceApp.get('/api/account/operations', listAccountOperationsHandler);
selfServiceApp.get('/api/account/sessions', listAccountSessionsHandler);
selfServiceApp.delete('/api/account/sessions/:id', deleteAccountSessionHandler);
selfServiceApp.get('/api/account/passkeys', listAccountPasskeysHandler);
selfServiceApp.post('/api/account/passkeys/options', createAccountPasskeyOptionsHandler);
selfServiceApp.post('/api/account/passkeys/complete', completeAccountPasskeyRegistrationHandler);
selfServiceApp.patch('/api/account/passkeys/:id', updateAccountPasskeyHandler);
selfServiceApp.delete('/api/account/passkeys/:id', deleteAccountPasskeyHandler);
selfServiceApp.get('/api/account/devices', listMyDevicesHandler);
selfServiceApp.patch('/api/account/devices/:id', updateMyDeviceHandler);
selfServiceApp.delete('/api/account/devices/:id', deleteMyDeviceHandler);

// User consents API (`/api/user/consents*`)
selfServiceApp.use('/api/user/*', csrfProtectionMiddleware());
selfServiceApp.use('/api/user/consents', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/consents'],
    endpointClass: 'mgmt_user_consents',
  })(c, next);
});
selfServiceApp.use('/api/user/consents/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const profile = await getRateLimitProfileAsync(c.env, 'moderate');
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/api/user/consents/*'],
    endpointClass: 'mgmt_user_consents',
  })(c, next);
});
selfServiceApp.get('/api/user/consents', userConsentsListHandler);
selfServiceApp.delete('/api/user/consents/:clientId', userConsentRevokeHandler);

// Step-up challenge flows (`/auth/step-up/*`)
selfServiceApp.use('/auth/step-up/*', publicBodyLimitMiddleware());
selfServiceApp.use('/auth/step-up/*', async (c: Context<{ Bindings: Env }>, next: Next) => {
  const tier =
    c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS'
      ? 'moderate'
      : 'strict';
  const profile = await getRateLimitProfileAsync(c.env, tier);
  return rateLimitMiddleware({
    ...profile,
    endpoints: ['/auth/step-up/*'],
    endpointClass: 'mgmt_step_up',
  })(c, next);
});
selfServiceApp.route('/auth/step-up', stepUpRouter);

function answer(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
  );
}

/**
 * Optional writer-backed data environment overlay attached to a tenant's Env on AWS so self-service
 * writes execute over the user-writer database connections while `ar-auth` keeps its read-mostly
 * end-user role connections.
 */
export interface AwsAccountSelfServiceOverlay {
  getSelfServiceEnv(tenantEnv: Env): Env;
  getDirectoryEnv?(tenantEnv: Env): Env;
}

export const AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY = 'AWS_ACCOUNT_SELF_SERVICE_OVERLAY' as const;

function resolveSelfServiceEnv(baseEnv: Env): { env: Env; directoryEnv: Env } {
  const overlay = (
    baseEnv as unknown as {
      [AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY]?: AwsAccountSelfServiceOverlay;
    }
  )[AWS_ACCOUNT_SELF_SERVICE_OVERLAY_KEY];
  if (!overlay) return { env: baseEnv, directoryEnv: baseEnv };
  const env = overlay.getSelfServiceEnv(baseEnv);
  const directoryEnv = overlay.getDirectoryEnv ? overlay.getDirectoryEnv(baseEnv) : env;
  return { env, directoryEnv };
}

function missingPort(env: Env): string | null {
  if (!env.RUNTIME_DATA_PORTS) return 'runtime_data_ports_unavailable';
  if (!env.AUTH_RUNTIME_PORTS) return 'auth_runtime_ports_unavailable';
  if (!env.KEY_RUNTIME_PORTS) return 'key_runtime_ports_unavailable';
  if (!env.ACCOUNT_STORES) return 'account_stores_unavailable';
  if (!env.LOOKUP_HMAC_KEYS) return 'lookup_hmac_keys_unavailable';
  if (!env.AUTH_RUNTIME_PORTS.rateLimit && env.ENABLE_RATE_LIMIT !== 'false') {
    return 'auth_runtime_rate_limit_unavailable';
  }
  return null;
}

export async function fetchAwsAccountSelfService(
  request: Request,
  baseEnv: Env,
  context: ExecutionContext
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (!isAwsAccountSelfServiceRoute(request.method, pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const { env, directoryEnv } = resolveSelfServiceEnv(baseEnv);
  const missing = missingPort(env);
  if (missing) return answer(503, 'temporarily_unavailable', missing);
  const composedEnv: Env =
    env.ACCOUNT_DIRECTORY || !directoryEnv.ACCOUNT_STORES
      ? env
      : {
          ...env,
          ACCOUNT_DIRECTORY: createInProcessAccountDirectory(
            { env: directoryEnv, resolver: directoryEnv.ACCOUNT_STORES },
            { deadlineMs: Date.now() + AWS_ACCOUNT_SELF_SERVICE_DIRECTORY_BUDGET_MS }
          ),
        };
  return selfServiceApp.fetch(request, composedEnv, context);
}
