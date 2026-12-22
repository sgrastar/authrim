/**
 * Phase 1B, B0: the exact request the administrator credential handler gives the authorization
 * code store (golden `admin-code-store-request.json`), and that it consumes the pushed request
 * whatever that request carries (a record from before the wallet fields existed included).
 *
 * B3 added `purpose` to this golden, and `walletInstanceKeyThumbprint` when the pushed record had one.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import { goldenView, readGolden } from './helpers/golden';

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  eligibility: vi.fn(),
  consumePar: vi.fn(),
  storeCode: vi.fn(),
  writeAudit: vi.fn(),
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
    isAdminRequestIpAllowedForTenant: vi.fn(() => Promise.resolve(true)),
    requireAdminDatabaseAdapter: vi.fn(() => ({})),
    getShardCount: vi.fn(() => Promise.resolve(0)),
    resolveEffectiveSettings: vi.fn(() =>
      Promise.resolve({ 'oauth.auth_code_ttl': 600, 'oauth.max_codes_per_user': 100 })
    ),
    parsePARRequestUri: vi.fn(() => ({ uuid: 'abc' })),
    getPARRequestStoreByUri: vi.fn(() => ({ stub: { consumeRequestRpc: mocks.consumePar } })),
  };
});
vi.mock('../issuer', () => ({ getRequestIssuer: vi.fn(() => 'https://op.example.com') }));
vi.mock('../admin-agent-login-handoff', () => ({ createAdminCredentialLoginHandoff: vi.fn() }));

import { handleAdminCredentialAuthorize } from '../admin-credential-authorize';

const AUTHENTICATED_AT_MS = Date.now() - 60_000;

const input = {
  tenantId: 'default',
  clientId: 'keyring-wallet',
  requestUri: 'urn:ietf:params:oauth:request_uri:abc',
  redirectUri: 'https://wallet.example.com/cb',
  state: 'st-1',
  responseType: 'code',
  responseMode: undefined,
  codeChallenge: 'c'.repeat(43),
  codeChallengeMethod: 'S256',
  dpopJkt: 'A'.repeat(43),
  scope: 'authrim_admin_credential',
  resource: 'https://op.example.com',
  pushedSignedRequest: false,
};

function admin(): AdminAuthContext {
  return {
    userId: 'admin-1',
    authMethod: 'session',
    roles: ['ar_super_admin'],
    permissions: [],
    tenantId: 'default',
    mfaVerified: true,
    authenticationTimeMs: AUTHENTICATED_AT_MS,
    sessionId: 'sess',
    sessionExpiresAt: Date.now() + 3_600_000,
  };
}

async function run(overrides: Partial<typeof input> = {}) {
  const authCodeStore = {
    get: vi.fn(() => ({ storeCodeRpc: mocks.storeCode })),
    idFromName: vi.fn((name: string) => name),
  };
  const app = new Hono<{ Bindings: Env }>();
  app.all('*', (c) => handleAdminCredentialAuthorize(c, { ...input, ...overrides }));
  const getResponse = await app.request(
    'https://op.example.com/authorize',
    { method: 'GET', headers: { Cookie: 'authrim_admin_session=sess' } },
    { AUTH_CODE_STORE: authCodeStore }
  );
  expect(getResponse.status).toBe(200);
  const html = await getResponse.text();
  const confirmCookie = (getResponse.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
  const csrfToken = html.match(/name="csrf_token"\s+value="([^"]+)"/u)?.[1] ?? '';
  const merged = { ...input, ...overrides };
  return app.request(
    'https://op.example.com/authorize',
    {
      method: 'POST',
      headers: {
        Cookie: `authrim_admin_session=sess; ${confirmCookie}`,
        Origin: 'https://op.example.com',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: merged.clientId,
        request_uri: merged.requestUri,
        csrf_token: csrfToken,
        decision: 'approve',
      }).toString(),
    },
    { AUTH_CODE_STORE: authCodeStore }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue(admin());
  mocks.eligibility.mockResolvedValue({ eligible: true, email: 'a@example.com' });
  mocks.consumePar.mockResolvedValue({});
  mocks.storeCode.mockResolvedValue({});
  mocks.writeAudit.mockResolvedValue(undefined);
});

function storedCodeRequest(): Record<string, unknown> {
  expect(mocks.storeCode).toHaveBeenCalledTimes(1);
  return mocks.storeCode.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe('administrator credential code request (golden)', () => {
  it('asks the code store for exactly the golden request', async () => {
    expect((await run()).status).toBe(302);
    const request = storedCodeRequest();
    // Derived from the sign-in time of the session, which a test cannot pin to a constant.
    expect(request.authTime).toBe(Math.floor(AUTHENTICATED_AT_MS / 1000));
    expect(request.code).toEqual(expect.any(String));
    expect(goldenView({ ...request, authTime: undefined })).toEqual(
      readGolden('admin-code-store-request.json')
    );
  });

  it('adds the signed pushed request marker, and only that, for a signed request', async () => {
    await run({ pushedSignedRequest: true });
    expect(goldenView({ ...storedCodeRequest(), authTime: undefined })).toEqual({
      ...(readGolden('admin-code-store-request.json') as Record<string, unknown>),
      pushedSignedRequest: true,
    });
  });

  it('adds the instance key of the pushed record to the code, and only that', async () => {
    mocks.consumePar.mockResolvedValue({
      tenant_id: 'default',
      client_id: 'keyring-wallet',
      wallet_authenticated: true,
      wallet_instance_key_thumbprint: 'T'.repeat(43),
    });
    await run();
    expect(goldenView({ ...storedCodeRequest(), authTime: undefined })).toEqual({
      ...(readGolden('admin-code-store-request.json') as Record<string, unknown>),
      walletInstanceKeyThumbprint: 'T'.repeat(43),
    });
  });

  it('ignores a malformed instance key in the pushed record', async () => {
    for (const bad of [42, '', null, { a: 1 }]) {
      mocks.storeCode.mockClear();
      mocks.consumePar.mockResolvedValue({ wallet_instance_key_thumbprint: bad });
      await run();
      expect(storedCodeRequest()).not.toHaveProperty('walletInstanceKeyThumbprint');
    }
  });

  it('consumes the pushed request for this client and the default authorization server', async () => {
    await run();
    expect(mocks.consumePar).toHaveBeenCalledWith({
      requestUri: input.requestUri,
      tenant_id: 'default',
      client_id: 'keyring-wallet',
      expected_authorization_server: 'default',
    });
  });

  it('issues the same code from a pushed record of any format (the record is consumed, not read)', async () => {
    // A record from before any wallet field existed, and one with unknown extra keys.
    for (const record of [
      { tenant_id: 'default', client_id: 'keyring-wallet', scope: 'authrim_admin_credential' },
      {
        tenant_id: 'default',
        client_id: 'keyring-wallet',
        scope: 'authrim_admin_credential',
        some_future_key: true,
      },
    ]) {
      mocks.storeCode.mockClear();
      mocks.consumePar.mockResolvedValue(record);
      expect((await run()).status).toBe(302);
      expect(goldenView({ ...storedCodeRequest(), authTime: undefined })).toEqual(
        readGolden('admin-code-store-request.json')
      );
    }
  });
});
