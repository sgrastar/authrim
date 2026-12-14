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
  } as AdminAuthContext;
}

function run(
  overrides: Partial<typeof input> = {},
  options: { cookie?: string | null; method?: 'GET' | 'POST' } = {}
) {
  const authCodeStore = {
    get: vi.fn(() => ({ storeCodeRpc: mocks.storeCode })),
    idFromName: vi.fn((name: string) => name),
  };
  const app = new Hono<{ Bindings: Env }>();
  app.all('*', (c) => handleAdminCredentialAuthorize(c, { ...input, ...overrides }));
  const cookie = options.cookie === undefined ? 'authrim_admin_session=sess' : options.cookie;
  return app.request(
    '/authorize',
    { method: options.method ?? 'GET', headers: cookie ? { Cookie: cookie } : {} },
    { AUTH_CODE_STORE: authCodeStore } as unknown as Env
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ipAllowed = true;
  mocks.shardCount = 0;
  mocks.authenticate.mockResolvedValue(admin());
  mocks.eligibility.mockResolvedValue({ eligible: true, email: 'a@example.com' });
  mocks.consumePar.mockResolvedValue({});
  mocks.storeCode.mockResolvedValue({});
  mocks.writeAudit.mockResolvedValue(undefined);
  mocks.createLoginHandoff.mockResolvedValue(
    'https://admin.example.com/admin/login?agent_handoff=x'
  );
});

describe('administrator credential /authorize', () => {
  it('issues a code that names the administrator, for an eligible fresh session', async () => {
    const response = await run();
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
    expect(mocks.eligibility).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-1',
      adminUserId: 'admin-1',
      now: expect.any(Number),
    });
    expect(mocks.consumePar).toHaveBeenCalledTimes(1);
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_credential.authorize.issued',
        adminUserId: 'admin-1',
        result: 'success',
      })
    );
  });

  it('records a signed pushed request on the code (FAL3 evidence)', async () => {
    await run({ pushedSignedRequest: true });
    expect(mocks.storeCode).toHaveBeenCalledWith(
      expect.objectContaining({ pushedSignedRequest: true })
    );
  });

  it('starts the Admin login handoff when there is no Admin session, without consuming the PAR', async () => {
    mocks.authenticate.mockResolvedValue(null);
    const response = await run({}, { cookie: null });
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
    const response = await run({}, { cookie: null, method: 'POST' });
    expect(response.status).toBe(403);
    expect(mocks.createLoginHandoff).not.toHaveBeenCalled();
  });

  it('refuses in the browser, and records it, when the sign-in is older than five minutes', async () => {
    mocks.authenticate.mockResolvedValue(admin({ authenticationTimeMs: Date.now() - 6 * 60_000 }));
    const response = await run();
    expect(response.status).toBe(403);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_credential.authorize.denied',
        metadata: expect.objectContaining({ reason: 'session_stale' }),
      })
    );
    expect(mocks.storeCode).not.toHaveBeenCalled();
    expect(mocks.consumePar).not.toHaveBeenCalled();
  });

  it('refuses a session without a second factor', async () => {
    mocks.authenticate.mockResolvedValue(admin({ mfaVerified: false }));
    expect((await run()).status).toBe(403);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses an administrator who is not eligible in this tenant', async () => {
    mocks.eligibility.mockResolvedValue({ eligible: false });
    const response = await run();
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('cannot be issued');
    expect(mocks.consumePar).not.toHaveBeenCalled();
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses a request from a network the tenant does not allow', async () => {
    mocks.ipAllowed = false;
    expect((await run()).status).toBe(403);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses a pushed request that is already used or expired', async () => {
    mocks.consumePar.mockRejectedValue(new Error('consumed'));
    expect((await run()).status).toBe(400);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('refuses anything that is not a PKCE, DPoP-bound code request', async () => {
    for (const overrides of [
      { responseType: 'token' },
      { responseMode: 'fragment' },
      { codeChallenge: undefined },
      { codeChallengeMethod: 'plain' },
      { dpopJkt: undefined },
    ] as Partial<typeof input>[]) {
      expect((await run(overrides)).status, JSON.stringify(overrides)).toBe(400);
    }
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });

  it('issues no code when its audit record cannot be written', async () => {
    mocks.writeAudit.mockRejectedValue(new Error('audit down'));
    const response = await run();
    expect(response.status).toBe(500);
    expect(mocks.storeCode).not.toHaveBeenCalled();
  });
});
