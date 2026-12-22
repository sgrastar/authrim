/**
 * /authorize for an administrator credential request.
 *
 * A wallet (attestation-authenticated PAR) asking for `authrim_admin_credential` does not get the
 * end-user login. The person at the browser must be an ADMINISTRATOR of this tenant, signed in to
 * the Admin console with a second factor within the last few minutes, eligible for the credential
 * (the same predicate ar-vc applies when it signs), and must explicitly approve issuance on the
 * confirmation screen. The authorization code then names the administrator (`userId` =
 * `admin_users.id`, `subjectType: 'admin_user'`), so the access token's `sub` is that id and the
 * credential endpoint's eligibility check applies unchanged.
 *
 * The console runs on another origin than the tenant's issuer, so a missing Admin session resumes
 * through the same browser-bound login handoff the Admin Agent flow uses (the pushed request is
 * not consumed until the administrator decides on POST).
 */

import { createCloudflareAdminAgentAuditWriter } from '@authrim/ar-agent-access/platform/cloudflare/admin-agent-audit-writer';
import { AdminAgentAccessRepository } from '@authrim/ar-agent-access/core';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  ADMIN_ROLE_GROUPS,
  authenticateAdminSessionForTenant,
  buildAuthCodeShardInstanceName,
  buildDOInstanceName,
  createLogger,
  createShardedAuthCode,
  evaluateAdminCredentialEligibility,
  generateSecureRandomString,
  getAuthCodeShardIndex,
  getPARRequestStoreByUri,
  getShardCount,
  isAdminRequestIpAllowedForTenant,
  parsePARRequestUri,
  requireAdminDatabaseAdapter,
  resolveEffectiveSettings,
  timingSafeEqual,
  type AdminCredentialEligibility,
  type Env,
} from '@authrim/ar-lib-core';
import { createAdminCredentialLoginHandoff } from './admin-agent-login-handoff';
import { getRequestIssuer } from './issuer';

const log = createLogger().module('ADMIN-CREDENTIAL-AUTHORIZE');

/** How recent the administrator's sign-in (a verified passkey) must be. */
export const ADMIN_CREDENTIAL_MAX_AUTHENTICATION_AGE_MS = 5 * 60 * 1000;

const ADMIN_SESSION_COOKIE = /(?:^|;\s*)authrim_admin_session=([^;]+)/u;
const CONFIRM_COOKIE_NAME = 'authrim_admin_cred_confirm';
const CONFIRM_COOKIE_PATH = '/authorize';
const CONFIRM_COOKIE_MAX_AGE_SECONDS = 300;

export interface AdminCredentialAuthorizeInput {
  tenantId: string;
  clientId: string;
  /** Human-readable wallet label from the allowlist, when known. */
  clientName?: string;
  /** The pushed request this authorization resumes. */
  requestUri: string;
  redirectUri: string;
  state: string | undefined;
  responseType: string;
  responseMode: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  /** The wallet key the PAR bound the grant to. */
  dpopJkt: string | undefined;
  scope: string;
  resource: string | undefined;
  /** The pushed request carried a signed request object (FAL3 evidence the token endpoint checks). */
  pushedSignedRequest: boolean;
  /** Form decision parsed by authorizeHandler on POST, when called through /authorize. */
  decision?: string;
  /** Confirmation CSRF token parsed by authorizeHandler on POST, when called through /authorize. */
  csrfToken?: string;
}

type Denial =
  | 'invalid_request'
  | 'session_invalid'
  | 'session_stale'
  | 'not_eligible'
  | 'ip_denied'
  | 'par_invalid'
  | 'csrf_invalid';

const DENIAL_TEXT: Record<Denial, { status: 400 | 403; message: string }> = {
  invalid_request: { status: 400, message: 'This authorization request is not valid.' },
  par_invalid: { status: 400, message: 'This authorization request is invalid or has expired.' },
  session_invalid: { status: 403, message: 'Sign in to the Admin console and try again.' },
  session_stale: {
    status: 403,
    message:
      'A sign-in within the last 5 minutes is required. Sign out of the Admin console, sign in again, and retry.',
  },
  not_eligible: {
    status: 403,
    message: 'This account cannot be issued an administrator credential for this tenant.',
  },
  ip_denied: { status: 403, message: 'Admin access is not allowed from this network.' },
  csrf_invalid: {
    status: 403,
    message:
      'This confirmation expired or did not come from the confirmation screen. Start again from your wallet.',
  },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function applyPageSecurityHeaders(c: Context<{ Bindings: Env }>, csp: string): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Content-Security-Policy', csp);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
}

function refusalPage(c: Context<{ Bindings: Env }>, denial: Denial): Response {
  const { status, message } = DENIAL_TEXT[denial];
  applyPageSecurityHeaders(
    c,
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
  );
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>Administrator credential</title>` +
      `<style>body{font-family:system-ui,sans-serif;margin:0;padding:48px 24px;line-height:1.6;color:#17191c}` +
      `main{max-width:32rem;margin:0 auto}h1{font-size:1.4rem}</style></head><body><main>` +
      `<h1>Administrator credential</h1><p>${escapeHtml(message)}</p>` +
      `<p>You can close this window and return to the app.</p></main></body></html>`,
    status
  );
}

function clearConfirmCookie(c: Context<{ Bindings: Env }>): void {
  deleteCookie(c, CONFIRM_COOKIE_NAME, {
    path: CONFIRM_COOKIE_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
  });
}

async function computeConfirmationToken(params: {
  cookieSecret: string;
  sessionId: string;
  adminUserId: string;
  tenantId: string;
  clientId: string;
  requestUri: string;
  redirectUri: string;
}): Promise<string> {
  const payload = [
    'authrim-admin-credential-confirm-v1',
    params.cookieSecret,
    params.sessionId,
    params.adminUserId,
    params.tenantId,
    params.clientId,
    params.requestUri,
    params.redirectUri,
  ].join('\n');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  );
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function isSameOriginConfirmationPost(c: Context<{ Bindings: Env }>): boolean {
  const allowedOrigins = new Set<string>();
  try {
    allowedOrigins.add(new URL(c.req.url).origin);
  } catch {
    // Ignore malformed raw request URL.
  }
  try {
    allowedOrigins.add(new URL(getRequestIssuer(c)).origin);
  } catch {
    // Ignore malformed issuer URL.
  }
  if (allowedOrigins.size === 0) return false;

  const origin = c.req.header('Origin');
  if (origin) {
    return allowedOrigins.has(origin);
  }
  const referer = c.req.header('Referer');
  if (!referer) return false;
  try {
    return allowedOrigins.has(new URL(referer).origin);
  } catch {
    return false;
  }
}

function confirmationPage(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput,
  adminUserId: string,
  eligibility: AdminCredentialEligibility,
  csrfToken: string
): Response {
  const styleNonce = generateSecureRandomString(24);
  const walletLabel = input.clientName?.trim() || input.clientId;
  let redirectHost = input.redirectUri;
  try {
    redirectHost = new URL(input.redirectUri).origin;
  } catch {
    // Validated upstream; fall back to full URI string if unparseable.
  }
  const accountDisplay = eligibility.email
    ? eligibility.name
      ? `${eligibility.name} (${eligibility.email})`
      : eligibility.email
    : adminUserId;

  applyPageSecurityHeaders(
    c,
    [
      "default-src 'none'",
      `style-src 'nonce-${styleNonce}'`,
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; ')
  );

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Issue administrator credential — Authrim</title>
  <style nonce="${styleNonce}">
    :root { color-scheme: light dark; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      margin: 0;
      padding: 40px 20px;
      line-height: 1.55;
      background: #f5f6f8;
      color: #17191c;
    }
    main {
      max-width: 34rem;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #d9dde3;
      border-radius: 12px;
      padding: 28px 24px;
      box-shadow: 0 12px 32px rgb(0 0 0 / 8%);
    }
    h1 { font-size: 1.3rem; margin: 0 0 8px; }
    p { margin: 0 0 16px; }
    .warning {
      background: #fff8e6;
      border: 1px solid #e6c46a;
      color: #5c4300;
      border-radius: 8px;
      padding: 12px 14px;
      font-size: 0.92rem;
      margin-bottom: 18px;
    }
    dl {
      margin: 0 0 20px;
      border: 1px solid #e3e6eb;
      border-radius: 8px;
      padding: 12px 14px;
      background: #fafbfc;
    }
    .row { padding: 6px 0; border-bottom: 1px solid #eceff3; }
    .row:last-child { border-bottom: 0; }
    dt { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: #5b6470; }
    dd { margin: 2px 0 0; font-weight: 500; word-break: break-all; }
    code { font-size: 0.88em; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-top: 20px;
    }
    button {
      appearance: none;
      font: inherit;
      font-weight: 600;
      padding: 11px 16px;
      border-radius: 8px;
      cursor: pointer;
      border: 1px solid #c9cfd8;
    }
    .deny { background: transparent; color: inherit; }
    .approve { background: #17191c; color: #ffffff; border-color: #17191c; }
    @media (prefers-color-scheme: dark) {
      body { background: #111317; color: #edf0f4; }
      main { background: #181c22; border-color: #2e3540; }
      .warning { background: #2c230d; border-color: #6b5319; color: #f4d98c; }
      dl { background: #13171c; border-color: #2a303a; }
      .row { border-bottom-color: #252b34; }
      dt { color: #9da6b2; }
      .approve { background: #83a9ff; color: #111826; border-color: #83a9ff; }
    }
  </style>
</head>
<body>
  <main>
    <h1>Issue administrator credential?</h1>
    <p>A wallet is requesting an Authrim administrator credential bound to your administrator account.</p>
    <p class="warning">Only approve this request if you started administrator credential enrollment yourself in a wallet you control. This credential can be used to prove your administrator identity for this tenant.</p>
    <dl>
      <div class="row"><dt>Administrator</dt><dd>${escapeHtml(accountDisplay)}</dd></div>
      <div class="row"><dt>Tenant</dt><dd><code>${escapeHtml(input.tenantId)}</code></dd></div>
      <div class="row"><dt>Requesting wallet</dt><dd>${escapeHtml(walletLabel)} (<code>${escapeHtml(input.clientId)}</code>)</dd></div>
      <div class="row"><dt>Callback destination</dt><dd>${escapeHtml(redirectHost)}<br><code>${escapeHtml(input.redirectUri)}</code></dd></div>
      <div class="row"><dt>Purpose</dt><dd>Administrator credential issuance (<code>${escapeHtml(input.scope)}</code>)</dd></div>
    </dl>
    <form method="post" action="/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(input.clientId)}">
      <input type="hidden" name="request_uri" value="${escapeHtml(input.requestUri)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Issue credential</button>
      </div>
    </form>
  </main>
</body>
</html>`;
  return c.html(html, 200);
}

function readAdminSessionId(c: Context<{ Bindings: Env }>): string | null {
  const raw = c.req.header('Cookie')?.match(ADMIN_SESSION_COOKIE)?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function requestIdOf(c: Context<{ Bindings: Env }>): string {
  const value = (c as unknown as { get(key: string): unknown }).get('requestId');
  return typeof value === 'string' && value ? value : 'unknown';
}

async function audit(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput,
  action: 'admin_credential.authorize.issued' | 'admin_credential.authorize.denied',
  adminUserId: string | undefined,
  metadata: Record<string, string | number | boolean>
): Promise<void> {
  const repository = new AdminAgentAccessRepository(
    requireAdminDatabaseAdapter(c.env, 'admin-credential-authorize'),
    createCloudflareAdminAgentAuditWriter(c.env)
  );
  await repository.writeAudit({
    id: `audit_${crypto.randomUUID()}`,
    tenantId: input.tenantId,
    adminUserId,
    action,
    resourceType: 'admin_credential_authorization',
    resourceId: input.clientId,
    result: action.endsWith('.issued') ? 'success' : 'failure',
    severity: action.endsWith('.issued') ? 'info' : 'warn',
    requestId: requestIdOf(c),
    actorType: adminUserId ? 'admin_user' : 'system',
    actorSub: adminUserId ?? 'admin-credential-authorize',
    metadata: { client_id: input.clientId, ...metadata },
    createdAt: Date.now(),
  });
}

async function deny(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput,
  denial: Denial,
  adminUserId?: string
): Promise<Response> {
  try {
    await audit(c, input, 'admin_credential.authorize.denied', adminUserId, { reason: denial });
  } catch (error) {
    // The refusal stands whether or not its record could be written.
    log.error('Admin credential denial could not be recorded', { reason: denial }, error as Error);
  }
  return refusalPage(c, denial);
}

function consumeParRequest(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput
): Promise<unknown> {
  const parsedPar = parsePARRequestUri(input.requestUri);
  const stub = parsedPar
    ? getPARRequestStoreByUri(c.env, input.requestUri, input.tenantId).stub
    : c.env.PAR_REQUEST_STORE.get(c.env.PAR_REQUEST_STORE.idFromName(input.clientId));
  return stub.consumeRequestRpc({
    requestUri: input.requestUri,
    tenant_id: input.tenantId,
    client_id: input.clientId,
    expected_authorization_server: 'default',
  });
}

export async function handleAdminCredentialAuthorize(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput
): Promise<Response> {
  const { tenantId } = input;
  const method = c.req.method;
  if (method !== 'GET' && method !== 'POST') {
    return deny(c, input, 'invalid_request');
  }

  // The request must be what a wallet pushes: a code flow and PKCE S256 (DPoP binding at PAR is
  // optional per RFC 9449 §10 / FAPI 2.0 / HAIP 1.0; the token endpoint still enforces DPoP).
  if (
    input.responseType !== 'code' ||
    (input.responseMode !== undefined && input.responseMode !== 'query') ||
    input.codeChallengeMethod !== 'S256' ||
    !input.codeChallenge ||
    !input.resource
  ) {
    return deny(c, input, 'invalid_request');
  }

  const sessionId = readAdminSessionId(c);
  const admin = sessionId
    ? await authenticateAdminSessionForTenant(
        c,
        sessionId,
        [...ADMIN_ROLE_GROUPS.anyAdmin],
        tenantId
      )
    : null;

  if (!admin || !sessionId) {
    // No usable Admin session here: sign in on the Admin console and resume this request.
    if (method !== 'GET') return deny(c, input, 'session_invalid');
    try {
      const loginUrl = await createAdminCredentialLoginHandoff(c, input.requestUri, input.clientId);
      return c.redirect(loginUrl, 302);
    } catch (error) {
      log.error('Admin credential login handoff failed', {}, error as Error);
      return deny(c, input, 'session_invalid');
    }
  }

  if (
    admin.authMethod !== 'session' ||
    !admin.mfaVerified ||
    !admin.sessionExpiresAt ||
    admin.sessionExpiresAt <= Date.now()
  ) {
    return deny(c, input, 'session_invalid', admin.userId);
  }
  const authenticatedAt = admin.authenticationTimeMs;
  if (
    typeof authenticatedAt !== 'number' ||
    Date.now() - authenticatedAt > ADMIN_CREDENTIAL_MAX_AUTHENTICATION_AGE_MS ||
    authenticatedAt > Date.now() + 60_000
  ) {
    return deny(c, input, 'session_stale', admin.userId);
  }
  if (!(await isAdminRequestIpAllowedForTenant(c, tenantId))) {
    return deny(c, input, 'ip_denied', admin.userId);
  }

  // The credential's own predicate: an active, unlocked administrator whose HOME tenant is this
  // one with a role in it (a console session derived from another tenant never passes).
  let eligibility: AdminCredentialEligibility;
  try {
    eligibility = await evaluateAdminCredentialEligibility(
      requireAdminDatabaseAdapter(c.env, 'admin-credential-authorize'),
      { tenantId, adminUserId: admin.userId, now: Date.now() }
    );
  } catch (error) {
    log.error('Admin credential eligibility could not be read', {}, error as Error);
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  if (!eligibility.eligible) return deny(c, input, 'not_eligible', admin.userId);

  if (method === 'GET') {
    const cookieSecret = generateSecureRandomString(32);
    const csrfToken = await computeConfirmationToken({
      cookieSecret,
      sessionId,
      adminUserId: admin.userId,
      tenantId,
      clientId: input.clientId,
      requestUri: input.requestUri,
      redirectUri: input.redirectUri,
    });
    setCookie(c, CONFIRM_COOKIE_NAME, cookieSecret, {
      path: CONFIRM_COOKIE_PATH,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: CONFIRM_COOKIE_MAX_AGE_SECONDS,
    });
    return confirmationPage(c, input, admin.userId, eligibility, csrfToken);
  }

  // POST: explicit user decision from the confirmation screen.
  let decision = input.decision;
  let submittedCsrfToken = input.csrfToken;
  if (decision === undefined && submittedCsrfToken === undefined) {
    try {
      const body = await c.req.parseBody();
      decision = typeof body.decision === 'string' ? body.decision : undefined;
      submittedCsrfToken = typeof body.csrf_token === 'string' ? body.csrf_token : undefined;
    } catch {
      clearConfirmCookie(c);
      return deny(c, input, 'invalid_request', admin.userId);
    }
  }

  const cookieSecret = getCookie(c, CONFIRM_COOKIE_NAME);
  clearConfirmCookie(c);
  if (!isSameOriginConfirmationPost(c) || !cookieSecret || !submittedCsrfToken) {
    return deny(c, input, 'csrf_invalid', admin.userId);
  }
  const expectedCsrfToken = await computeConfirmationToken({
    cookieSecret,
    sessionId,
    adminUserId: admin.userId,
    tenantId,
    clientId: input.clientId,
    requestUri: input.requestUri,
    redirectUri: input.redirectUri,
  });
  if (!timingSafeEqual(submittedCsrfToken, expectedCsrfToken)) {
    return deny(c, input, 'csrf_invalid', admin.userId);
  }
  if (decision !== 'approve' && decision !== 'deny') {
    return deny(c, input, 'invalid_request', admin.userId);
  }

  // One use of the pushed request: consumed only on the administrator's explicit decision.
  // The instance key the wallet's attestation carried at PAR; only a record written after the
  // field existed has it.
  let walletInstanceKeyThumbprint: string | undefined;
  try {
    const consumed = await consumeParRequest(c, input);
    const thumbprint = (consumed as { wallet_instance_key_thumbprint?: unknown } | undefined)
      ?.wallet_instance_key_thumbprint;
    if (typeof thumbprint === 'string' && thumbprint !== '') {
      walletInstanceKeyThumbprint = thumbprint;
    }
  } catch {
    return deny(c, input, 'par_invalid', admin.userId);
  }

  if (decision === 'deny') {
    try {
      await audit(c, input, 'admin_credential.authorize.denied', admin.userId, {
        reason: 'user_denied',
      });
    } catch (error) {
      log.error('Admin credential user denial could not be recorded', {}, error as Error);
    }
    const callback = new URL(input.redirectUri);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set(
      'error_description',
      'The administrator denied the credential issuance request'
    );
    if (input.state) callback.searchParams.set('state', input.state);
    callback.searchParams.set('iss', getRequestIssuer(c));
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(callback.toString(), 302);
  }

  // The code, on the shard the token endpoint will look at.
  const randomCode = generateSecureRandomString(96);
  const shardCount = await getShardCount(c.env);
  let code: string;
  let codeStoreName: string;
  if (shardCount > 0) {
    const shardIndex = getAuthCodeShardIndex(admin.userId, input.clientId, shardCount);
    code = createShardedAuthCode(shardIndex, randomCode);
    codeStoreName = buildAuthCodeShardInstanceName(shardIndex, tenantId);
  } else {
    code = randomCode;
    codeStoreName = buildDOInstanceName('auth-code', tenantId);
  }

  try {
    // Recorded before the code exists: a grant that cannot be traced is not issued.
    await audit(c, input, 'admin_credential.authorize.issued', admin.userId, {
      scope: input.scope,
      authentication_age_seconds: Math.floor((Date.now() - authenticatedAt) / 1000),
    });
    const oauthSettings = await resolveEffectiveSettings(c.env, 'oauth', {
      tenantId,
      clientId: input.clientId,
    });
    const ttl = oauthSettings['oauth.auth_code_ttl'];
    const maxCodes = oauthSettings['oauth.max_codes_per_user'];
    const store = c.env.AUTH_CODE_STORE.get(c.env.AUTH_CODE_STORE.idFromName(codeStoreName));
    await store.storeCodeRpc({
      code,
      tenantId,
      clientId: input.clientId,
      ttlSeconds: typeof ttl === 'number' ? ttl : undefined,
      maxCodesPerUser: typeof maxCodes === 'number' ? maxCodes : undefined,
      redirectUri: input.redirectUri,
      userId: admin.userId,
      scope: input.scope,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      state: input.state,
      authTime: Math.floor(authenticatedAt / 1000),
      dpopJkt: input.dpopJkt,
      resource: input.resource,
      authorizationServer: 'default',
      subjectType: 'admin_user',
      purpose: 'admin_credential',
      ...(walletInstanceKeyThumbprint ? { walletInstanceKeyThumbprint } : {}),
      ...(input.pushedSignedRequest ? { pushedSignedRequest: true } : {}),
    });
  } catch (error) {
    log.error('Admin credential authorization code could not be issued', {}, error as Error);
    return c.json({ error: 'server_error' }, 500);
  }

  const callback = new URL(input.redirectUri);
  callback.searchParams.set('code', code);
  if (input.state) callback.searchParams.set('state', input.state);
  callback.searchParams.set('iss', getRequestIssuer(c));
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  return c.redirect(callback.toString(), 302);
}
