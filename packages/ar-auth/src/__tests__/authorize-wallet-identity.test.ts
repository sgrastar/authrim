/**
 * Phase 1B, B1: the identity credential scope at /authorize, and the fail-closed guard.
 *
 * End-user HAIP issuance stays off: the scope is refused for a wallet and for an ordinary client.
 * With the availability switched on inside the test only (the scope views of ar-lib-core then
 * allow it) the identity scope alone goes to its own handler (C9); every other combination is still
 * refused before the end-user login or the PAR consume.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core/types/env';
import {
  DEFAULT_CLIENT,
  createAuthorizeApp,
  createMockEnv,
  createMockPARRequestStore,
  redirectedError,
  challengeMap,
  seedSession,
  sessionMap,
  SESSION_ID,
} from './helpers/mut-authorize-env';

const mocks = vi.hoisted(() => ({
  getClient: vi.fn<(env: unknown, clientId: string) => Promise<Record<string, unknown> | null>>(),
  adminHandler: vi.fn(),
  identityHandler: vi.fn(),
  availability: { endUser: false },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveAccountDataContextFromHono: vi.fn(async () => ({})),
    getClient: mocks.getClient,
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
// The switch of the one library module the wallet scope views ask (the built file ar-auth loads).
vi.mock('../../../ar-lib-core/dist/vc/credential-issuance-settings.js', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => mocks.availability.endUser };
});
vi.mock('../end-user-credential-authorize', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  handleEndUserCredentialAuthorize: mocks.identityHandler,
}));
vi.mock('../admin-credential-authorize', () => ({
  handleAdminCredentialAuthorize: mocks.adminHandler,
}));

const ADMIN_SCOPE = 'authrim_admin_credential';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const WALLET_ID = 'keyring-wallet';
const WALLET_REDIRECT = 'https://wallet.example.com/cb';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:par_wallet_2';

/** The virtual wallet client; its scope is what the registry enables (both, once end-user is on). */
const walletClient = (scope: string) => ({
  client_id: WALLET_ID,
  client_name: 'Keyring',
  redirect_uris: [WALLET_REDIRECT],
  grant_types: ['authorization_code'],
  response_types: ['code'],
  token_endpoint_auth_method: 'attest_jwt_client_auth',
  application_type: 'native',
  require_pkce: true,
  dpop_bound_access_tokens: true,
  scope,
  enabled: true,
  subject_type: 'public',
});

const pushedWallet = (scope: string) => ({
  client_id: WALLET_ID,
  response_type: 'code',
  redirect_uri: WALLET_REDIRECT,
  scope,
  state: 'wallet-state',
  resource: 'https://example.com',
  code_challenge: 'c'.repeat(43),
  code_challenge_method: 'S256',
  dpop_jkt: 'K'.repeat(43),
});

let app: Hono<{ Bindings: Env }>;
let env: Env;
let par: ReturnType<typeof createMockPARRequestStore>;

function usePar(stored: Record<string, unknown>) {
  par = createMockPARRequestStore(stored);
  env.PAR_REQUEST_STORE = par as unknown as Env['PAR_REQUEST_STORE'];
}

const viaPar = (clientId: string) =>
  app.request(
    `/authorize?request_uri=${encodeURIComponent(REQUEST_URI)}&client_id=${clientId}`,
    { method: 'GET' },
    env
  );

function expectRefusedAsScope(response: Response) {
  const { target, params } = redirectedError(response);
  expect(target).not.toContain('login.example.com');
  expect(params.get('error')).toBe('invalid_scope');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.availability.endUser = false;
  mocks.getClient.mockImplementation(async (_env, clientId) =>
    clientId === WALLET_ID
      ? walletClient(mocks.availability.endUser ? `${ADMIN_SCOPE} ${IDENTITY_SCOPE}` : ADMIN_SCOPE)
      : { ...DEFAULT_CLIENT, client_id: clientId }
  );
  mocks.adminHandler.mockImplementation(async () => new Response('admin-handler', { status: 200 }));
  app = createAuthorizeApp();
  env = createMockEnv();
});

describe('authorize: identity scope with end-user issuance unavailable', () => {
  it('refuses a wallet asking for it, alone or with the administrator scope', async () => {
    for (const scope of [IDENTITY_SCOPE, `${ADMIN_SCOPE} ${IDENTITY_SCOPE}`]) {
      usePar(pushedWallet(scope));
      expectRefusedAsScope(await viaPar(WALLET_ID));
      expect(par._consumeRequestRpc, scope).not.toHaveBeenCalled();
    }
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it('refuses an ordinary client asking for it, with or without a registration for it', async () => {
    for (const registered of ['openid', `openid ${IDENTITY_SCOPE}`]) {
      mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: registered });
      usePar({
        client_id: 'test-client',
        response_type: 'code',
        redirect_uri: 'https://example.com/callback',
        scope: `openid ${IDENTITY_SCOPE}`,
        state: 's',
      });
      expectRefusedAsScope(await viaPar('test-client'));
    }
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it('still hands the administrator scope to the administrator handler', async () => {
    usePar(pushedWallet(ADMIN_SCOPE));
    const response = await viaPar(WALLET_ID);
    expect(await response.text()).toBe('admin-handler');
    expect(mocks.adminHandler).toHaveBeenCalledTimes(1);
  });
});

describe('authorize: the identity request’s login challenge carries the sign-in floor (O1)', () => {
  beforeEach(() => {
    mocks.availability.endUser = true;
  });

  async function loginChallengeFor(extra: Record<string, unknown>, sso: boolean) {
    await (env.SETTINGS as unknown as { put(k: string, v: string): Promise<void> }).put(
      `settings:client:default:${WALLET_ID}:client`,
      JSON.stringify({ 'client.sso_enabled': sso })
    );
    usePar({ ...pushedWallet(IDENTITY_SCOPE), ...extra });
    const before = Date.now();
    const response = await viaPar(WALLET_ID);
    expect(response.headers.get('Location')).toContain('login.example.com');
    const challenges = [...challengeMap(env).values()];
    expect(challenges).toHaveLength(1);
    const metadata = (challenges[0] as { metadata: Record<string, unknown> }).metadata;
    return { metadata, before, after: Date.now() };
  }

  it('does not let the Login UI answer with a session older than 15 minutes (SSO on, no session cookie)', async () => {
    const { metadata, before, after } = await loginChallengeFor({}, true);
    const floor = metadata.fresh_sign_in_after as number;
    expect(floor).toBeGreaterThanOrEqual(before - 900_000);
    expect(floor).toBeLessThanOrEqual(after - 900_000);
    expect(metadata.max_age).toBe('900');
  });

  it('uses a smaller request max_age', async () => {
    const { metadata, before, after } = await loginChallengeFor({ max_age: 60 }, true);
    const floor = metadata.fresh_sign_in_after as number;
    expect(floor).toBeGreaterThanOrEqual(before - 60_000);
    expect(floor).toBeLessThanOrEqual(after - 60_000);
  });

  it('asks for a sign-in after the challenge for prompt=login and for max_age=0', async () => {
    for (const extra of [{ prompt: 'login' }, { max_age: 0 }]) {
      challengeMap(env).clear();
      const { metadata, before, after } = await loginChallengeFor(extra, true);
      const floor = metadata.fresh_sign_in_after as number;
      expect(floor, JSON.stringify(extra)).toBeGreaterThanOrEqual(before);
      expect(floor, JSON.stringify(extra)).toBeLessThanOrEqual(after);
    }
  });

  it('keeps the stricter of the SSO-off floor and the max_age floor', async () => {
    const { metadata, before, after } = await loginChallengeFor({}, false);
    const floor = metadata.fresh_sign_in_after as number;
    expect(floor).toBeGreaterThanOrEqual(before);
    expect(floor).toBeLessThanOrEqual(after);
  });

  it('puts no floor on an ordinary client’s login challenge when SSO is on', async () => {
    mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT });
    usePar({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: 'https://example.com/callback',
      scope: 'openid',
      state: 's',
    });
    await (env.SETTINGS as unknown as { put(k: string, v: string): Promise<void> }).put(
      'settings:client:default:test-client:client',
      JSON.stringify({ 'client.sso_enabled': true })
    );
    await viaPar('test-client');
    const challenges = [...challengeMap(env).values()];
    expect(
      (challenges[0] as { metadata: Record<string, unknown> }).metadata.fresh_sign_in_after
    ).toBeUndefined();
  });
});

describe('authorize: wallet-only scopes split on any whitespace', () => {
  it('refuses an ordinary client registered for the scope when a tab or newline separates it', async () => {
    for (const wallet of [ADMIN_SCOPE, IDENTITY_SCOPE]) {
      for (const separator of ['\t', '\n', '  ']) {
        const scope = `openid${separator}${wallet}`;
        mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: `openid ${wallet}` });
        usePar({
          client_id: 'test-client',
          response_type: 'code',
          redirect_uri: 'https://example.com/callback',
          scope,
          state: 's',
        });
        expectRefusedAsScope(await viaPar('test-client'));
      }
    }
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it('refuses it for a direct (non-PAR) request too', async () => {
    mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: `openid ${ADMIN_SCOPE}` });
    const response = await app.request(
      `/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('https://example.com/callback')}&scope=${encodeURIComponent(`openid\t${ADMIN_SCOPE}`)}&state=s`,
      { method: 'GET' },
      env
    );
    expectRefusedAsScope(response);
  });
});

describe('authorize: pushed records of both formats (B2)', () => {
  it('gives the administrator handler the same input for a record with and without the wallet keys', async () => {
    const inputs: unknown[] = [];
    for (const extra of [
      {},
      { wallet_authenticated: true, wallet_instance_key_thumbprint: 'T'.repeat(43) },
    ]) {
      mocks.adminHandler.mockClear();
      usePar({ ...pushedWallet(ADMIN_SCOPE), ...extra });
      expect(await (await viaPar(WALLET_ID)).text()).toBe('admin-handler');
      inputs.push((mocks.adminHandler.mock.calls[0] as unknown[])[1]);
    }
    expect(inputs[1]).toEqual(inputs[0]);
    expect(JSON.stringify(inputs[1])).not.toContain('T'.repeat(43));
  });
});

describe('authorize: the fail-closed guard (availability on in the test, no handler)', () => {
  beforeEach(() => {
    mocks.availability.endUser = true;
  });

  it('sends a wallet request for the identity scope alone to the login first, consuming nothing', async () => {
    usePar(pushedWallet(IDENTITY_SCOPE));
    const response = await viaPar(WALLET_ID);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toContain('login.example.com');
    expect(mocks.identityHandler).not.toHaveBeenCalled();
    expect(mocks.adminHandler).not.toHaveBeenCalled();
    expect(par._consumeRequestRpc).not.toHaveBeenCalled();
  });

  it('gives a signed-in wallet request for the identity scope alone to the identity handler, with the default max_age', async () => {
    mocks.identityHandler.mockImplementation(async () => new Response('identity-handler'));
    seedSession(env);
    await (env.SETTINGS as unknown as { put(k: string, v: string): Promise<void> }).put(
      `settings:client:default:${WALLET_ID}:client`,
      JSON.stringify({ 'client.sso_enabled': true })
    );
    usePar(pushedWallet(IDENTITY_SCOPE));
    const response = await app.request(
      `/authorize?request_uri=${encodeURIComponent(REQUEST_URI)}&client_id=${WALLET_ID}`,
      { method: 'GET', headers: { Cookie: `authrim_session=${encodeURIComponent(SESSION_ID)}` } },
      env
    );
    expect(await response.text()).toBe('identity-handler');
    expect(mocks.identityHandler).toHaveBeenCalledTimes(1);
    const input = (mocks.identityHandler.mock.calls[0] as unknown[])[1] as {
      scope: string;
      userId: string;
      continuation: { max_age?: string };
    };
    expect(input.scope).toBe(IDENTITY_SCOPE);
    expect(input.userId).toBe('test-user');
    // The handler is given the request before the PAR is consumed (it consumes it last itself).
    expect(par._consumeRequestRpc).not.toHaveBeenCalled();
    expect(input.continuation.max_age).toBe('900');
    expect(mocks.adminHandler).not.toHaveBeenCalled();
  });

  it("hands the identity handler the signed-in session's grant bound (A0 Tier 1), none without one", async () => {
    mocks.identityHandler.mockImplementation(async () => new Response('identity-handler'));
    seedSession(env);
    const session = sessionMap(env).get(SESSION_ID) as Record<string, unknown>;
    session.revocationBoundAtMs = 9_001;
    await (env.SETTINGS as unknown as { put(k: string, v: string): Promise<void> }).put(
      `settings:client:default:${WALLET_ID}:client`,
      JSON.stringify({ 'client.sso_enabled': true })
    );
    usePar(pushedWallet(IDENTITY_SCOPE));
    const request = () =>
      app.request(
        `/authorize?request_uri=${encodeURIComponent(REQUEST_URI)}&client_id=${WALLET_ID}`,
        { method: 'GET', headers: { Cookie: `authrim_session=${encodeURIComponent(SESSION_ID)}` } },
        env
      );
    await request();
    const bound = (call: number) =>
      ((mocks.identityHandler.mock.calls[call] as unknown[])[1] as { sessionGrantBound?: number })
        .sessionGrantBound;
    expect(bound(0)).toBe(9_001);
    delete session.revocationBoundAtMs;
    usePar(pushedWallet(IDENTITY_SCOPE));
    await request();
    expect(bound(1)).toBeUndefined();
  });

  it('does not give the administrator handler a request that also asks for the identity scope', async () => {
    usePar(pushedWallet(`${ADMIN_SCOPE} ${IDENTITY_SCOPE}`));
    expectRefusedAsScope(await viaPar(WALLET_ID));
    expect(mocks.adminHandler).not.toHaveBeenCalled();
    expect(mocks.identityHandler).not.toHaveBeenCalled();
    expect(par._consumeRequestRpc).not.toHaveBeenCalled();
  });

  it('still refuses an ordinary client the identity scope', async () => {
    mocks.getClient.mockResolvedValue({ ...DEFAULT_CLIENT, scope: `openid ${IDENTITY_SCOPE}` });
    usePar({
      client_id: 'test-client',
      response_type: 'code',
      redirect_uri: 'https://example.com/callback',
      scope: `openid ${IDENTITY_SCOPE}`,
      state: 's',
    });
    expectRefusedAsScope(await viaPar('test-client'));
    expect(mocks.identityHandler).not.toHaveBeenCalled();
  });

  it('leaves the administrator scope with the administrator handler', async () => {
    usePar(pushedWallet(ADMIN_SCOPE));
    expect(await (await viaPar(WALLET_ID)).text()).toBe('admin-handler');
  });
});
