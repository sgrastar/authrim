/**
 * /authorize for an administrator credential request.
 *
 * A wallet (attestation-authenticated PAR) asking for `authrim_admin_credential` does not get the
 * end-user login. The person at the browser must be an ADMINISTRATOR of this tenant, signed in to
 * the Admin console with a second factor within the last few minutes, and eligible for the
 * credential (the same predicate ar-vc applies when it signs). The authorization code then names
 * the administrator (`userId` = `admin_users.id`, `subjectType: 'admin_user'`), so the access
 * token's `sub` is that id and the credential endpoint's eligibility check applies unchanged.
 *
 * The console runs on another origin than the tenant's issuer, so a missing Admin session resumes
 * through the same browser-bound login handoff the Admin Agent flow uses (the pushed request is
 * not consumed until the code is issued).
 */

import { createCloudflareAdminAgentAuditWriter } from '@authrim/ar-agent-access/platform/cloudflare/admin-agent-audit-writer';
import { AdminAgentAccessRepository } from '@authrim/ar-agent-access/core';
import type { Context } from 'hono';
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
  type Env,
} from '@authrim/ar-lib-core';
import { createAdminCredentialLoginHandoff } from './admin-agent-login-handoff';
import { getRequestIssuer } from './issuer';

const log = createLogger().module('ADMIN-CREDENTIAL-AUTHORIZE');

/** How recent the administrator's sign-in (a verified passkey) must be. */
export const ADMIN_CREDENTIAL_MAX_AUTHENTICATION_AGE_MS = 5 * 60 * 1000;

const ADMIN_SESSION_COOKIE = /(?:^|;\s*)authrim_admin_session=([^;]+)/u;

export interface AdminCredentialAuthorizeInput {
  tenantId: string;
  clientId: string;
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
}

type Denial =
  | 'invalid_request'
  | 'session_invalid'
  | 'session_stale'
  | 'not_eligible'
  | 'ip_denied'
  | 'par_invalid';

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
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

function refusalPage(c: Context<{ Bindings: Env }>, denial: Denial): Response {
  const { status, message } = DENIAL_TEXT[denial];
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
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

export async function handleAdminCredentialAuthorize(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialAuthorizeInput
): Promise<Response> {
  const { tenantId } = input;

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

  if (!admin) {
    // No usable Admin session here: sign in on the Admin console and resume this request.
    if (c.req.method !== 'GET') return deny(c, input, 'session_invalid');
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
  let eligible = false;
  try {
    eligible = (
      await evaluateAdminCredentialEligibility(
        requireAdminDatabaseAdapter(c.env, 'admin-credential-authorize'),
        { tenantId, adminUserId: admin.userId, now: Date.now() }
      )
    ).eligible;
  } catch (error) {
    log.error('Admin credential eligibility could not be read', {}, error as Error);
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  if (!eligible) return deny(c, input, 'not_eligible', admin.userId);

  // One use of the pushed request: consumed only now, with everything else settled.
  // The instance key the wallet's attestation carried at PAR; only a record written after the
  // field existed has it.
  let walletInstanceKeyThumbprint: string | undefined;
  try {
    const parsedPar = parsePARRequestUri(input.requestUri);
    const stub = parsedPar
      ? getPARRequestStoreByUri(c.env, input.requestUri, tenantId).stub
      : c.env.PAR_REQUEST_STORE.get(c.env.PAR_REQUEST_STORE.idFromName(input.clientId));
    const consumed = await stub.consumeRequestRpc({
      requestUri: input.requestUri,
      tenant_id: tenantId,
      client_id: input.clientId,
      expected_authorization_server: 'default',
    });
    const thumbprint = (consumed as { wallet_instance_key_thumbprint?: unknown } | undefined)
      ?.wallet_instance_key_thumbprint;
    if (typeof thumbprint === 'string' && thumbprint !== '') {
      walletInstanceKeyThumbprint = thumbprint;
    }
  } catch {
    return deny(c, input, 'par_invalid', admin.userId);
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
