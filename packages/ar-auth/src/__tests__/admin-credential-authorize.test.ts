import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  eligibility: vi.fn(),
  ipAllowed: true,
  createLoginHandoff: vi.fn(),
  consumePar: vi.fn(),
  storeCode: vi.fn(),
  writeAudit: vi.fn(),
  shardCount: 0,
}));

vi.mock('@authrim/ar-agent-access/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-agent-access/core')>();
  return {
    ...actual,
    AdminAgentAccessRepository: class {
      writeAudit = mocks.writeAudit;
    },
  };
});
vi.mock('@authrim/ar-agent-access/platform/cloudflare/admin-agent-audit-writer', () => ({
  createCloudflareAdminAgentAuditWriter: vi.fn(() => ({})),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    authenticateAdminSessionForTenant: mocks.authenticate,
    evaluateAdminCredentialEligibility: mocks.eligibility,
    isAdminRequestIpAllowedForTenant: vi.fn(() => Promise.resolve(mocks.ipAllowed)),
    requireAdminDatabaseAdapter: vi.fn(() => ({})),
    getShardCount: vi.fn(() => Promise.resolve(mocks.shardCount)),
    resolveEffectiveSettings: vi.fn(() => Promise.resolve({})),
    parsePARRequestUri: vi.fn(() => ({ uuid: 'abc' })),
    getPARRequestStoreByUri: vi.fn(() => ({ stub: { consumeRequestRpc: mocks.consumePar } })),
  };
});
vi.mock('../issuer', () => ({ getRequestIssuer: vi.fn(() => 'https://tenant.example.com') }));
vi.mock('../admin-agent-login-handoff', () => ({
  createAdminCredentialLoginHandoff: mocks.createLoginHandoff,
}));

import { handleAdminCredentialAuthorize } from '../admin-credential-authorize';

const input = {
  tenantId: 'tenant-1',
  clientId: 'keyring-wallet',
  clientName: 'Keyring Wallet',
  requestUri: 'urn:ietf:params:oauth:request_uri:abc',
  redirectUri: 'https://wallet.example.com/cb',
  state: 'st',
  responseType: 'code',
  responseMode: undefined,
  codeChallenge: 'c'.repeat(43),
  codeChallengeMethod: 'S256',
  dpopJkt: 'jkt-1',
  scope: 'authrim_admin_credential',
  resource: 'https://tenant.example.com',
  pushedSignedRequest: false,
};

function admin(overrides: Partial<AdminAuthContext> = {}): AdminAuthContext {
  return {
    userId: 'admin-1',
    authMethod: 'session',
    roles: ['ar_super_admin'],
    permissions: [],
    tenantId: 'tenant-1',
    mfaVerified: true,
    authenticationTimeMs: Date.now() - 60_000,
    sessionId: 'sess',
    sessionExpiresAt: Date.now() + 3_600_000,
    ...overrides,
  };
}

function createApp(overrides: Partial<typeof input> = {}) {
  const authCodeStore = {
    get: vi.fn(() => ({ storeCodeRpc: mocks.storeCode })),
    idFromName: vi.fn((name: string) => name),
  };
  const app = new Hono<{ Bindings: Env }>();
  app.all('*', (c) => handleAdminCredentialAuthorize(c, { ...input, ...overrides }));
  return { app, env: { AUTH_CODE_STORE: authCodeStore } };
}

function runGet(overrides: Partial<typeof input> = {}, options: { cookie?: string | null } = {}) {
  const { app, env } = createApp(overrides);
  const cookie = options.cookie === undefined ? 'authrim_admin_session=sess' : options.cookie;
  return app.request(
    'https://tenant.example.com/authorize',
    { method: 'GET', headers: cookie ? { Cookie: cookie } : {} },
    env
  );
}

function extractConfirmCookieAndCsrf(response: Response, html: string) {
  const setCookie = response.headers.get('Set-Cookie') ?? '';
  const cookiePair = setCookie.split(';')[0] ?? '';
  const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/u);
  return {
    confirmCookie: cookiePair,
    csrfToken: csrfMatch?.[1] ?? '',
  };
}

async function runConfirmed(
  overrides: Partial<typeof input> = {},
  postOptions: {
    decision?: string;
    origin?: string | null;
    referer?: string | null;
    cookie?: string | null;
    csrfToken?: string;
    postOverrides?: Partial<typeof input>;
  } = {}
) {
  const getRes = await runGet(overrides);
  expect(getRes.status).toBe(200);
  const html = await getRes.text();
  const { confirmCookie, csrfToken } = extractConfirmCookieAndCsrf(getRes, html);
  expect(confirmCookie).toContain('authrim_admin_cred_confirm=');
  expect(csrfToken).toBeTruthy();

  const { app, env } = createApp({ ...overrides, ...postOptions.postOverrides });
  const cookie =
    postOptions.cookie === undefined
      ? `authrim_admin_session=sess; ${confirmCookie}`
      : postOptions.cookie;
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (cookie) headers.Cookie = cookie;
  const origin =
    postOptions.origin === undefined ? 'https://tenant.example.com' : postOptions.origin;
  if (origin) headers.Origin = origin;
  if (postOptions.referer) headers.Referer = postOptions.referer;

  const form = new URLSearchParams({
    client_id: postOptions.postOverrides?.clientId ?? overrides.clientId ?? input.clientId,
    request_uri: postOptions.postOverrides?.requestUri ?? overrides.requestUri ?? input.requestUri,
    csrf_token: postOptions.csrfToken ?? csrfToken,
    decision: postOptions.decision ?? 'approve',
  });

  return app.request(
    'https://tenant.example.com/authorize',
    { method: 'POST', headers, body: form.toString() },
    env
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ipAllowed = true;
  mocks.shardCount = 0;
  mocks.authenticate.mockResolvedValue(admin());
  mocks.eligibility.mockResolvedValue({
    eligible: true,
    email: 'a@example.com',
    name: 'Alice Admin',
  });
  mocks.consumePar.mockResolvedValue({});
  mocks.storeCode.mockResolvedValue({});
  mocks.writeAudit.mockResolvedValue(undefined);
  mocks.createLoginHandoff.mockResolvedValue(
    'https://admin.example.com/admin/login?agent_handoff=x'
  );
});

describe('administrator credential /authorize', () => {
  it('renders an explicit confirmation screen on GET without consuming PAR or issuing a code', async () => {
    const response = await runGet();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const html = await response.text();
    expect(html).toContain('Issue administrator credential?');
    expect(html).toContain('Alice Admin (a@example.com)');
    expect(html).toContain('tenant-1');
    expect(html).toContain('Keyring Wallet');
    expect(html).toContain('keyring-wallet');
    expect(html).toContain('https://wallet.example.com/cb');
    expect(mocks.consumePar).not.toHaveBeenCalled();
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('issues a code naming the administrator only after explicit POST approval', async () => {
    const response = await runConfirmed();
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get('Location') as string);
    expect(target.origin + target.pathname).toBe('https://wallet.example.com/cb');
    expect(target.searchParams.get('code')).toBeTruthy();
    expect(target.searchParams.get('state')).toBe('st');
    expect(target.searchParams.get('iss')).toBe('https://tenant.example.com');
    expect(mocks.storeCode).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        subjectType: 'admin_user',
        authorizationServer: 'default',
        scope: 'authrim_admin_credential',
        dpopJkt: 'jkt-1',
        codeChallengeMethod: 'S256',
        clientId: 'keyring-wallet',
      })
    );
    expect(mocks.consumePar).toHaveBeenCalledTimes(1);
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_credential.authorize.issued',
        adminUserId: 'admin-1',
        result: 'success',
      })
    );
  });

  it('consumes PAR, records user_denied, and redirects access_denied when the administrator clicks Deny', async () => {
    const response = await runConfirmed({}, { decision: 'deny' });
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get('Location') as string);
    expect(target.origin + target.pathname).toBe('https://wallet.example.com/cb');
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('state')).toBe('st');
    expect(target.searchParams.get('iss')).toBe('https://tenant.example.com');
    expect(mocks.consumePar).toHaveBeenCalledTimes(1);
    expect(mocks.storeCode).not.toHaveBeenCalled();
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_credential.authorize.denied',
        adminUserId: 'admin-1',
        metadata: expect.objectContaining({ reason: 'user_denied' }) as object,
      })
    );
  });

  it('refuses cross-origin, headerless, cookie-less, or mismatched-parameter POST submissions', async () => {
    // Cross-origin Origin header
    expect((await runConfirmed({}, { origin: 'https://evil.example' })).status).toBe(403);
    // Missing Origin and Referer
    expect((await runConfirmed({}, { origin: null })).status).toBe(403);
    // Missing confirmation cookie
    expect((await runConfirmed({}, { cookie: 'authrim_admin_session=sess' })).status).toBe(403);
    // Tampered csrf_token
    expect((await runConfirmed({}, { csrfToken: 'forged-token' })).status).toBe(403);
    // Token minted for one redirectUri/clientId replayed against another
    expect(
      (
        await runConfirmed(
          {},
          { postOverrides: { redirectUri: 'https://attacker.example.com/cb' } }
        )
      ).status
    ).toBe(403);
    expect(mocks.consumePar).not.toHaveBeenCalled();
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('records a signed pushed request on the code (FAL3 evidence)', async () => {
    await runConfirmed({ pushedSignedRequest: true });
    expect(mocks.storeCode).toHaveBeenCalledWith(
      expect.objectContaining({ pushedSignedRequest: true })
    );
  });

  it('starts the Admin login handoff when there is no Admin session, without consuming the PAR', async () => {
    mocks.authenticate.mockResolvedValue(null);
    const response = await runGet({}, { cookie: null });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toContain('agent_handoff=');
    expect(mocks.createLoginHandoff).toHaveBeenCalledWith(
      expect.anything(),
      input.requestUri,
      input.clientId
    );
    expect(mocks.consumePar).not.toHaveBeenCalled();
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('does not start a handoff on POST', async () => {
    const { app, env } = createApp();
    const response = await app.request(
      'https://tenant.example.com/authorize',
      { method: 'POST' },
      env
    );
    expect(response.status).toBe(403);
    expect(mocks.createLoginHandoff).not.toHaveBeenCalled();
  });

  it('refuses in the browser, and records it, when the sign-in is older than five minutes', async () => {
    mocks.authenticate.mockResolvedValue(admin({ authenticationTimeMs: Date.now() - 6 * 60_000 }));
    const response = await runGet();
    expect(response.status).toBe(403);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_credential.authorize.denied',
        metadata: expect.objectContaining({ reason: 'session_stale' }) as object,
      })
    );
    expect(mocks.storeCode).not.toHaveBeenCalled();
    expect(mocks.consumePar).not.toHaveBeenCalled();
  });

  it('refuses a session without a second factor', async () => {
    mocks.authenticate.mockResolvedValue(admin({ mfaVerified: false }));
    expect((await runGet()).status).toBe(403);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses an administrator who is not eligible in this tenant', async () => {
    mocks.eligibility.mockResolvedValue({ eligible: false });
    const response = await runGet();
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('cannot be issued');
    expect(mocks.consumePar).not.toHaveBeenCalled();
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses a request from a network the tenant does not allow', async () => {
    mocks.ipAllowed = false;
    expect((await runGet()).status).toBe(403);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses a pushed request that is already used or expired upon POST approval', async () => {
    mocks.consumePar.mockRejectedValue(new Error('consumed'));
    expect((await runConfirmed()).status).toBe(400);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses anything that is not a PKCE S256 code request', async () => {
    for (const overrides of [
      { responseType: 'token' },
      { responseMode: 'fragment' },
      { codeChallenge: undefined },
      { codeChallengeMethod: 'plain' },
    ] as Partial<typeof input>[]) {
      expect((await runGet(overrides)).status, JSON.stringify(overrides)).toBe(400);
    }
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('issues no code when its audit record cannot be written', async () => {
    mocks.writeAudit.mockRejectedValue(new Error('audit down'));
    const response = await runConfirmed();
    expect(response.status).toBe(500);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });
});
