/** /bc-authorize refuses the wallet-only credential scopes (phase 1C, C11): a wallet's alone. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { cibaAuthorizationHandler } from '../ciba-authorization';

const mockGetClient = vi.hoisted(() => vi.fn<(env: unknown, clientId: string) => unknown>());
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn().mockReturnThis(),
  module: vi.fn().mockReturnThis(),
  startTimer: vi.fn().mockReturnValue(() => {}),
}));
vi.mock('@authrim/ar-lib-core', async () => {
  const actual = await vi.importActual('@authrim/ar-lib-core');
  return {
    ...actual,
    getClientCached: vi.fn((_c: unknown, env: unknown, clientId: string) =>
      mockGetClient(env, clientId)
    ),
    getLogger: () => mockLogger,
    publishEvent: vi.fn().mockResolvedValue(undefined),
  };
});

const CLIENT_SECRET_HASH = '3269ad7c6e3e2fe0a25f942328a6099e42978ee9c3d4f55bc222f7520a40d044';

async function post(scope: string, registeredScope: string) {
  mockGetClient.mockResolvedValue({
    client_id: 'ciba-client',
    grant_types: ['urn:openid:params:grant-type:ciba'],
    backchannel_token_delivery_mode: 'poll',
    client_secret_hash: CLIENT_SECRET_HASH,
    token_endpoint_auth_method: 'client_secret_post',
    scope: registeredScope,
  });
  const storeFetch = vi.fn(async () => new Response(JSON.stringify({ success: true })));
  const c = {
    req: {
      parseBody: vi.fn().mockResolvedValue({
        client_id: 'ciba-client',
        client_secret: 'ciba-secret',
        scope,
        login_hint: 'user@example.com',
      }),
      header: vi.fn().mockReturnValue(undefined),
    },
    json: vi.fn(
      (data: unknown, status: number = 200) => new Response(JSON.stringify(data), { status })
    ),
    env: {
      ISSUER_URL: 'https://auth.example.com',
      SETTINGS: { get: vi.fn(async () => null) } as unknown as KVNamespace,
      CIBA_REQUEST_STORE: {
        idFromName: vi.fn().mockReturnValue('store-id'),
        get: vi.fn().mockReturnValue({ fetch: storeFetch }),
      },
    } as unknown as Env,
  } as never;
  const response = await cibaAuthorizationHandler(c);
  return {
    response,
    body: JSON.parse(await response.text()) as Record<string, unknown>,
    storeFetch,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('/bc-authorize and the wallet-only scopes', () => {
  it.each([
    ['authrim_identity_credential'],
    ['authrim_admin_credential'],
    ['openid authrim_identity_credential'],
    ['openid\tauthrim_admin_credential'],
  ])('refuses %j even for a client registered for it, storing nothing', async (scope) => {
    const { response, body, storeFetch } = await post(scope, `openid ${scope}`);
    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_scope');
    expect(storeFetch).not.toHaveBeenCalled();
  });

  it('still accepts an ordinary scope', async () => {
    const { response } = await post('openid', 'openid');
    expect(response.status).toBe(200);
  });
});
