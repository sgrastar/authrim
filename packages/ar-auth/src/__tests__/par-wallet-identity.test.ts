/**
 * Phase 1B, B1 and B2: PAR for the wallet grant plumbing.
 *
 *  - the identity scope is refused for a wallet and an ordinary client while end-user issuance is
 *    unavailable (B1), and nothing is stored;
 *  - the wallet keys of the record (B2) come from the verified attestation only, never from the
 *    request; an ordinary request carries none;
 *  - with availability switched on inside the test only, the identity scope fixes `resource` to the
 *    issuer (B2, D4), while the administrator scope keeps its behaviour.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { systemSettingsPlatformDocuments } from '@authrim/ar-lib-core/utils/system-settings-fields';

const mocks = vi.hoisted(() => ({
  authenticateWalletClient: vi.fn(),
  getClientCached: vi.fn(),
  recordRefusedWalletAttempt: vi.fn(),
  storeRequestRpc: vi.fn(),
  availability: { endUser: false },
  gate: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    authenticateWalletClient: mocks.authenticateWalletClient,
    getClientCached: mocks.getClientCached,
    recordRefusedWalletAttempt: mocks.recordRefusedWalletAttempt,
    getPARRequestStoreForNewRequest: vi.fn(async () => ({
      requestUri: 'urn:ietf:params:oauth:request_uri:par_test',
      stub: { storeRequestRpc: mocks.storeRequestRpc },
    })),
  };
});
// The switch of the one library module the wallet scope views ask (the built file ar-auth loads).
vi.mock('../../../ar-lib-core/dist/vc/credential-issuance-settings.js', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => mocks.availability.endUser };
});
vi.mock('../end-user-issuance-gate', () => ({ readEndUserIssuanceGate: mocks.gate }));
vi.mock('../issuer', () => ({
  getRequestIssuer: vi.fn().mockReturnValue('https://op.example.com'),
}));

import { parHandler } from '../par';

const ISSUER = 'https://op.example.com';
const ADMIN_SCOPE = 'authrim_admin_credential';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const THUMBPRINT = 'T'.repeat(43);

const walletClient = {
  client_id: 'keyring-wallet',
  redirect_uris: ['https://wallet.example.com/cb'],
  token_endpoint_auth_method: 'attest_jwt_client_auth',
};
const walletHeaders: Record<string, string> = {
  'content-type': 'application/x-www-form-urlencoded',
  'oauth-client-attestation': 'attestation.jwt.value',
  'oauth-client-attestation-pop': 'pop.jwt.value',
};
const plainHeaders = { 'content-type': 'application/x-www-form-urlencoded' };

const walletBody = (
  scope: string,
  extra: Record<string, string | undefined> = {}
): Record<string, string | undefined> => ({
  client_id: 'keyring-wallet',
  response_type: 'code',
  redirect_uri: 'https://wallet.example.com/cb',
  scope,
  code_challenge: 'c'.repeat(43),
  code_challenge_method: 'S256',
  dpop_jkt: 'A'.repeat(43),
  ...extra,
});

async function push(
  body: Record<string, string | string[] | undefined>,
  headers: Record<string, string> = walletHeaders
): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: string) => void }).set('tenantId', 'default');
    await next();
  });
  app.post('/par', parHandler);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (Array.isArray(value)) value.forEach((entry) => form.append(key, entry));
    else if (value !== undefined) form.set(key, value);
  }
  const env = {
    ISSUER_URL: ISSUER,
    SETTINGS: {
      get: vi.fn(async (key: string) => {
        const documents = systemSettingsPlatformDocuments({});
        return key in documents ? JSON.stringify(documents[key]) : null;
      }),
    } as unknown as KVNamespace,
    PAR_REQUEST_STORE: {},
    DPOP_JTI_STORE: {},
  } as unknown as Env;
  return app.request('/par', { method: 'POST', headers, body: form.toString() }, env);
}

function storedData(): Record<string, unknown> {
  expect(mocks.storeRequestRpc).toHaveBeenCalledTimes(1);
  return (mocks.storeRequestRpc.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.availability.endUser = false;
  mocks.gate.mockResolvedValue('enabled');
  mocks.authenticateWalletClient.mockResolvedValue({
    ok: true,
    client: walletClient,
    instanceKeyThumbprint: THUMBPRINT,
    anchorSha256: 'a'.repeat(64),
  });
  mocks.getClientCached.mockResolvedValue(null);
  mocks.storeRequestRpc.mockResolvedValue(undefined);
});

describe('PAR wallet keys of the record (B2)', () => {
  it('records the attested instance key and the wallet marker for a wallet', async () => {
    expect((await push(walletBody(ADMIN_SCOPE))).status).toBe(201);
    const data = storedData();
    expect(data.wallet_authenticated).toBe(true);
    expect(data.wallet_instance_key_thumbprint).toBe(THUMBPRINT);
  });

  it('records only the marker when the attestation yields no thumbprint', async () => {
    mocks.authenticateWalletClient.mockResolvedValue({ ok: true, client: walletClient });
    expect((await push(walletBody(ADMIN_SCOPE))).status).toBe(201);
    const data = storedData();
    expect(data.wallet_authenticated).toBe(true);
    expect('wallet_instance_key_thumbprint' in data).toBe(false);
  });

  it('ignores request parameters named like the wallet keys, for a wallet', async () => {
    const response = await push(
      walletBody(ADMIN_SCOPE, {
        wallet_instance_key_thumbprint: 'E'.repeat(43),
        wallet_authenticated: 'false',
      })
    );
    expect(response.status).toBe(201);
    const data = storedData();
    expect(data.wallet_instance_key_thumbprint).toBe(THUMBPRINT);
    expect(data.wallet_authenticated).toBe(true);
  });

  it('never writes the wallet keys for an ordinary client, whatever it posts', async () => {
    mocks.getClientCached.mockResolvedValue({
      client_id: 'client-123',
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    const response = await push(
      {
        client_id: 'client-123',
        response_type: 'code',
        redirect_uri: 'https://client.example.com/callback',
        scope: 'openid',
        wallet_instance_key_thumbprint: 'E'.repeat(43),
        wallet_authenticated: 'true',
      },
      plainHeaders
    );
    expect(response.status).toBe(201);
    const data = storedData();
    expect('wallet_authenticated' in data).toBe(false);
    expect('wallet_instance_key_thumbprint' in data).toBe(false);
  });
});

describe('PAR identity scope with end-user issuance unavailable (B1)', () => {
  it('refuses a wallet and an ordinary client, and stores nothing', async () => {
    for (const scope of [IDENTITY_SCOPE, `${ADMIN_SCOPE} ${IDENTITY_SCOPE}`]) {
      const response = await push(walletBody(scope, { resource: ISSUER }));
      expect(response.status, scope).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    }
    mocks.getClientCached.mockResolvedValue({
      client_id: 'client-123',
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    const ordinary = await push(
      {
        client_id: 'client-123',
        response_type: 'code',
        redirect_uri: 'https://client.example.com/callback',
        scope: `openid ${IDENTITY_SCOPE}`,
      },
      plainHeaders
    );
    expect(ordinary.status).toBe(400);
    expect(await ordinary.json()).toMatchObject({ error: 'invalid_scope' });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });
});

describe('PAR wallet-only scopes split on any whitespace', () => {
  it('refuses an ordinary client a wallet scope behind a tab, newline or double space', async () => {
    mocks.getClientCached.mockResolvedValue({
      client_id: 'client-123',
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    for (const wallet of [ADMIN_SCOPE, IDENTITY_SCOPE]) {
      for (const separator of ['\t', '\n', '  ', ' \t ']) {
        const response = await push(
          {
            client_id: 'client-123',
            response_type: 'code',
            redirect_uri: 'https://client.example.com/callback',
            scope: `openid${separator}${wallet}`,
          },
          plainHeaders
        );
        expect(response.status, JSON.stringify(separator + wallet)).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
      }
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });
});

describe('PAR identity resource with end-user issuance on (test switch, B2)', () => {
  beforeEach(() => {
    mocks.availability.endUser = true;
  });

  it('still refuses an ordinary client the scope', async () => {
    mocks.getClientCached.mockResolvedValue({
      client_id: 'client-123',
      redirect_uris: ['https://client.example.com/callback'],
      token_endpoint_auth_method: 'none',
    });
    const response = await push(
      {
        client_id: 'client-123',
        response_type: 'code',
        redirect_uri: 'https://client.example.com/callback',
        scope: `openid ${IDENTITY_SCOPE}`,
      },
      plainHeaders
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('fixes an omitted resource to the issuer', async () => {
    expect((await push(walletBody(IDENTITY_SCOPE))).status).toBe(201);
    const data = storedData();
    expect(data.resource).toBe(ISSUER);
    expect(data.audience).toBeUndefined();
    expect(data.wallet_instance_key_thumbprint).toBe(THUMBPRINT);
  });

  it('keeps a resource equal to the issuer', async () => {
    expect((await push(walletBody(IDENTITY_SCOPE, { resource: ISSUER }))).status).toBe(201);
    expect(storedData().resource).toBe(ISSUER);
  });

  it('refuses any other resource, an audience, and several resources', async () => {
    for (const extra of [
      { resource: 'https://other.example.com' },
      { resource: `${ISSUER}/` },
      { audience: ISSUER },
      { audience: 'svc://other' },
      { resource: [ISSUER, ISSUER] },
    ] as Record<string, string | string[]>[]) {
      const response = await push({ ...walletBody(IDENTITY_SCOPE), ...extra });
      expect(response.status, JSON.stringify(extra)).toBe(400);
      expect(await response.json(), JSON.stringify(extra)).toMatchObject({
        error: 'invalid_target',
      });
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses the identity scope together with the administrator scope (the identity scope is alone)', async () => {
    for (const scope of [`${ADMIN_SCOPE} ${IDENTITY_SCOPE}`, `${IDENTITY_SCOPE} openid`]) {
      const response = await push(walletBody(scope, { resource: ISSUER }));
      expect(response.status, scope).toBe(400);
      expect(await response.json(), scope).toMatchObject({ error: 'invalid_scope' });
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('leaves the administrator scope as it was: a wrong or missing resource is stored as given', async () => {
    expect(
      (await push(walletBody(ADMIN_SCOPE, { resource: 'https://other.example.com' }))).status
    ).toBe(201);
    expect(storedData().resource).toBe('https://other.example.com');
    mocks.storeRequestRpc.mockClear();
    expect((await push(walletBody(ADMIN_SCOPE))).status).toBe(201);
    expect(storedData().resource).toBeUndefined();
    expect(storedData().audience).toBeUndefined();
  });
});

describe('PAR identity scope: the tenant setting, the request shape and the instance key (C9)', () => {
  beforeEach(() => {
    mocks.availability.endUser = true;
  });

  it('refuses an unset or disabled tenant setting as an invalid scope, storing nothing', async () => {
    for (const state of ['unset', 'disabled']) {
      mocks.gate.mockResolvedValue(state);
      const response = await push(walletBody(IDENTITY_SCOPE));
      expect(response.status, state).toBe(400);
      expect(await response.json(), state).toMatchObject({ error: 'invalid_scope' });
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('answers a setting that cannot be read as a retryable refusal, never as disabled', async () => {
    mocks.gate.mockResolvedValue('unreadable');
    const response = await push(walletBody(IDENTITY_SCOPE));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses a prompt other than login, an id_token_hint and a claims parameter', async () => {
    for (const extra of [
      { prompt: 'none' },
      { prompt: 'consent' },
      { prompt: 'login consent' },
      { id_token_hint: 'x.y.z' },
      { claims: '{"userinfo":{"email":null}}' },
    ]) {
      const response = await push(walletBody(IDENTITY_SCOPE, extra));
      expect(response.status, JSON.stringify(extra)).toBe(400);
      expect(await response.json(), JSON.stringify(extra)).toMatchObject({
        error: 'invalid_request',
      });
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses error_uri and cancel_uri: every error goes to the registered redirect_uri', async () => {
    for (const extra of [
      { error_uri: 'https://wallet.example.com/err' },
      { cancel_uri: 'https://wallet.example.com/cancel' },
    ]) {
      const response = await push(walletBody(IDENTITY_SCOPE, extra));
      expect(response.status, JSON.stringify(extra)).toBe(400);
      expect(await response.json(), JSON.stringify(extra)).toMatchObject({
        error: 'invalid_request',
      });
    }
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('leaves the administrator scope with its custom redirects as before', async () => {
    const response = await push(
      walletBody(ADMIN_SCOPE, { error_uri: 'https://wallet.example.com/err' })
    );
    expect(response.status).toBe(201);
  });

  it('accepts prompt=login', async () => {
    expect((await push(walletBody(IDENTITY_SCOPE, { prompt: 'login' }))).status).toBe(201);
  });

  it('requires the attested instance key', async () => {
    mocks.authenticateWalletClient.mockResolvedValue({ ok: true, client: walletClient });
    const response = await push(walletBody(IDENTITY_SCOPE));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('does not read the setting for the administrator scope', async () => {
    mocks.gate.mockResolvedValue('disabled');
    expect((await push(walletBody(ADMIN_SCOPE))).status).toBe(201);
    expect(mocks.gate).not.toHaveBeenCalled();
  });
});
