/**
 * Phase 1B, B0: the /authorize dispatch for wallets (src/authorize.ts), which no test reached
 * before: the administrator credential handler was only ever called directly.
 *
 * A wallet's request goes to the administrator handler with the key and the resource its pushed
 * request carried; a wallet request no handler takes is refused, and an ordinary client never gets
 * a wallet scope. The identity scope for an ordinary client is characterised as it is today (B1
 * turns it into `invalid_scope`).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core/types/env';
import {
  DEFAULT_CLIENT,
  createAuthorizeApp,
  createMockEnv,
  createMockPARRequestStore,
  authorizeQuery,
  redirectedError,
} from './helpers/mut-authorize-env';

const mocks = vi.hoisted(() => ({
  getClient: vi.fn<(env: unknown, clientId: string) => Promise<Record<string, unknown> | null>>(),
  adminHandler: vi.fn(),
  loadEndUserIssuanceSetting: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getClient: mocks.getClient,
    loadEndUserIssuanceSetting: mocks.loadEndUserIssuanceSetting,
    getClientCached: vi.fn((_c: unknown, env: unknown, clientId: string) =>
      mocks.getClient(env, clientId)
    ),
    resolveAuthCorePersistenceAdapterFromEnv: vi.fn(
      async (env: { DB: unknown }, partition?: string) =>
        (
          actual as unknown as {
            ensureDatabaseAdapter: (db: unknown, partition?: string) => unknown;
          }
        ).ensureDatabaseAdapter(env.DB, partition)
    ),
  };
});
vi.mock('../admin-credential-authorize', () => ({
  handleAdminCredentialAuthorize: mocks.adminHandler,
}));

const ADMIN_SCOPE = 'authrim_admin_credential';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const WALLET_ID = 'keyring-wallet';
const WALLET_REDIRECT = 'https://wallet.example.com/cb';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:par_wallet_1';
const ISSUER = 'https://example.com';

/** The virtual client of an allowlisted wallet type (walletEntryToClient). */
const walletClient = {
  client_id: WALLET_ID,
  client_name: 'Keyring',
  redirect_uris: [WALLET_REDIRECT],
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'attest_jwt_client_auth',
  application_type: 'native',
  require_pkce: true,
  dpop_bound_access_tokens: true,
  scope: ADMIN_SCOPE,
  enabled: true,
  subject_type: 'public',
};

const pushedWallet = (overrides: Record<string, unknown> = {}) => ({
  client_id: WALLET_ID,
  response_type: 'code',
  redirect_uri: WALLET_REDIRECT,
  scope: ADMIN_SCOPE,
  state: 'wallet-state',
  resource: ISSUER,
  code_challenge: 'c'.repeat(43),
  code_challenge_method: 'S256',
  dpop_jkt: 'K'.repeat(43),
  ...overrides,
});

let app: Hono<{ Bindings: Env }>;
let env: Env;

function usePar(stored: Record<string, unknown>) {
  const store = createMockPARRequestStore(stored);
  env.PAR_REQUEST_STORE = store as unknown as Env['PAR_REQUEST_STORE'];
  return store;
}

const viaPar = (clientId: string) =>
  app.request(
    `/authorize?request_uri=${encodeURIComponent(REQUEST_URI)}&client_id=${clientId}`,
    { method: 'GET' },
    env
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClient.mockImplementation(async (_env, clientId) =>
    clientId === WALLET_ID ? { ...walletClient } : { ...DEFAULT_CLIENT, client_id: clientId }
  );
  mocks.adminHandler.mockImplementation(async () => new Response('admin-handler', { status: 200 }));
  app = createAuthorizeApp();
  env = createMockEnv();
});

describe('authorize: wallet dispatch', () => {
  it('hands a wallet request for the administrator scope to the administrator handler', async () => {
    usePar(pushedWallet());
    const response = await viaPar(WALLET_ID);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('admin-handler');
    expect(mocks.adminHandler).toHaveBeenCalledTimes(1);
    const [, input] = mocks.adminHandler.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(input).toEqual({
      tenantId: 'default',
      clientId: WALLET_ID,
      clientName: 'Keyring',
      requestUri: REQUEST_URI,
      redirectUri: WALLET_REDIRECT,
      state: 'wallet-state',
      responseType: 'code',
      responseMode: undefined,
      codeChallenge: 'c'.repeat(43),
      codeChallengeMethod: 'S256',
      // The key and the resource the PAR carried reach the handler (it refuses without them).
      dpopJkt: 'K'.repeat(43),
      scope: ADMIN_SCOPE,
      resource: ISSUER,
      pushedSignedRequest: false,
    });
  });

  it('forwards POST confirmation fields (decision, csrfToken) to the administrator handler', async () => {
    usePar(pushedWallet());
    const response = await app.request(
      '/authorize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: WALLET_ID,
          request_uri: REQUEST_URI,
          decision: 'approve',
          csrf_token: 'csrf-123',
        }).toString(),
      },
      env
    );
    expect(response.status).toBe(200);
    expect(mocks.adminHandler).toHaveBeenCalledTimes(1);
    const [, input] = mocks.adminHandler.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(input).toMatchObject({
      clientId: WALLET_ID,
      clientName: 'Keyring',
      requestUri: REQUEST_URI,
      decision: 'approve',
      csrfToken: 'csrf-123',
    });
  });

  it('never reads the end-user issuance setting for an administrator wallet request (1C C0)', async () => {
    usePar(pushedWallet());
    const response = await viaPar(WALLET_ID);
    expect(response.status).toBe(200);
    expect(mocks.adminHandler).toHaveBeenCalledTimes(1);
    expect(mocks.loadEndUserIssuanceSetting).not.toHaveBeenCalled();
  });

  it('does not consume the pushed request before the handler decides', async () => {
    const store = usePar(pushedWallet());
    await viaPar(WALLET_ID);
    expect(store._consumeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses a wallet request that is not a pushed one', async () => {
    usePar(pushedWallet());
    const response = await app.request(
      authorizeQuery({
        client_id: WALLET_ID,
        redirect_uri: WALLET_REDIRECT,
        scope: ADMIN_SCOPE,
        code_challenge: 'c'.repeat(43),
        code_challenge_method: 'S256',
      }),
      { method: 'GET' },
      env
    );
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(mocks.adminHandler).not.toHaveBeenCalled();
    const { target, params } = redirectedError(response);
    expect(target).toBe(WALLET_REDIRECT);
    expect(params.get('error')).toBe('invalid_request');
    expect(params.get('error_description')).toBe('A pushed authorization request is required');
  });

  it('refuses a wallet asking for anything but the credential scope', async () => {
    for (const scope of [
      'openid',
      `openid ${ADMIN_SCOPE}`,
      `${ADMIN_SCOPE} profile`,
      IDENTITY_SCOPE,
      `${ADMIN_SCOPE} ${IDENTITY_SCOPE}`,
    ]) {
      usePar(pushedWallet({ scope }));
      const response = await viaPar(WALLET_ID);
      expect(redirectedError(response).params.get('error'), scope).toBe('invalid_scope');
    }
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it('refuses the administrator scope for an ordinary client', async () => {
    mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: `openid ${ADMIN_SCOPE}` });
    usePar({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: 'https://example.com/callback',
      scope: `openid ${ADMIN_SCOPE}`,
      state: 's',
    });
    const response = await viaPar('test-client');
    expect(redirectedError(response).params.get('error')).toBe('invalid_scope');
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it('refuses the administrator scope for an ordinary client without a pushed request', async () => {
    mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: `openid ${ADMIN_SCOPE}` });
    const response = await app.request(
      authorizeQuery({ scope: `openid ${ADMIN_SCOPE}` }),
      { method: 'GET' },
      env
    );
    expect(redirectedError(response).params.get('error')).toBe('invalid_scope');
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });
});

describe('authorize: identity scope for an ordinary client (B0 characterisation, flipped by B1)', () => {
  it('refuses an ordinary client the scope even when it is registered for it (B1: it logged in before)', async () => {
    mocks.getClient.mockResolvedValue({
      ...DEFAULT_CLIENT,
      scope: `openid ${IDENTITY_SCOPE}`,
    });
    usePar({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: 'https://example.com/callback',
      scope: `openid ${IDENTITY_SCOPE}`,
      state: 's',
    });
    const response = await viaPar('test-client');
    expect(redirectedError(response).params.get('error')).toBe('invalid_scope');
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });
});
