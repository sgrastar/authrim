/**
 * Phase 1B, B0: characterisation of PAR for wallets, written against the code before the wallet
 * grant plumbing (B1, B2) changes it. It pins:
 *
 *  - the exact record a wallet's pushed request is stored as (golden `par-wallet-record.json`), and
 *    that an ordinary client's record has no wallet keys (golden `par-ordinary-record.json`);
 *  - what a wallet may ask for, and which scopes an ordinary client is refused.
 *
 * The identity scope is the one scope whose handling the later slices change on purpose: it is
 * characterised here so that the change shows as a deliberate flip, not as an accident.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { systemSettingsPlatformDocuments } from '@authrim/ar-lib-core/utils/system-settings-fields';
import { goldenView, readGolden } from './helpers/golden';

const mocks = vi.hoisted(() => ({
  authenticateWalletClient: vi.fn(),
  getClientCached: vi.fn(),
  recordRefusedWalletAttempt: vi.fn(),
  storeRequestRpc: vi.fn(),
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

vi.mock('../issuer', () => ({
  getRequestIssuer: vi.fn().mockReturnValue('https://op.example.com'),
}));

import { parHandler } from '../par';

const ISSUER = 'https://op.example.com';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const ADMIN_SCOPE = 'authrim_admin_credential';

const walletClient = {
  client_id: 'keyring-wallet',
  redirect_uris: ['https://wallet.example.com/cb'],
  token_endpoint_auth_method: 'attest_jwt_client_auth',
};
const ordinaryClient = {
  client_id: 'client-123',
  redirect_uris: ['https://client.example.com/callback'],
  token_endpoint_auth_method: 'none',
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
  state: 'st-1',
  resource: ISSUER,
  code_challenge: 'c'.repeat(43),
  code_challenge_method: 'S256',
  dpop_jkt: 'A'.repeat(43),
  ...extra,
});

const ordinaryBody = (scope: string): Record<string, string | undefined> => ({
  client_id: 'client-123',
  response_type: 'code',
  redirect_uri: 'https://client.example.com/callback',
  scope,
  state: 'st-2',
  code_challenge: 'd'.repeat(43),
  code_challenge_method: 'S256',
});

async function push(
  body: Record<string, string | undefined>,
  headers: Record<string, string> = walletHeaders
): Promise<Response> {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: string) => void }).set('tenantId', 'default');
    await next();
  });
  app.post('/par', parHandler);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) if (value !== undefined) form.set(key, value);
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

/** The `data` of the one stored request. */
function storedData(): Record<string, unknown> {
  expect(mocks.storeRequestRpc).toHaveBeenCalledTimes(1);
  const call = mocks.storeRequestRpc.mock.calls[0]?.[0] as {
    requestUri: string;
    data: Record<string, unknown>;
    ttl: number;
  };
  expect(call.requestUri).toBe('urn:ietf:params:oauth:request_uri:par_test');
  expect(call.ttl).toBe(600);
  return call.data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticateWalletClient.mockResolvedValue({
    ok: true,
    client: walletClient,
    // What a verified attestation yields; B2 keeps the instance key thumbprint in the record.
    instanceKeyThumbprint: 'T'.repeat(43),
    anchorSha256: 'a'.repeat(64),
  });
  mocks.getClientCached.mockResolvedValue(null);
  mocks.storeRequestRpc.mockResolvedValue(undefined);
});

describe('PAR record golden (B0; B2 added the two wallet keys to the wallet golden, nothing else)', () => {
  it('stores a wallet request exactly as the golden says', async () => {
    const response = await push(walletBody(ADMIN_SCOPE));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      request_uri: 'urn:ietf:params:oauth:request_uri:par_test',
      expires_in: 600,
    });
    expect(goldenView(storedData())).toEqual(readGolden('par-wallet-record.json'));
  });

  it('stores an ordinary request without any wallet key (golden)', async () => {
    mocks.getClientCached.mockResolvedValue(ordinaryClient);
    const response = await push(ordinaryBody('openid profile'), plainHeaders);
    expect(response.status).toBe(201);
    expect(mocks.authenticateWalletClient).not.toHaveBeenCalled();
    expect(goldenView(storedData())).toEqual(readGolden('par-ordinary-record.json'));
  });

  it('keeps a wallet resource as given (it is compared with the issuer at the token endpoint)', async () => {
    const response = await push(walletBody(ADMIN_SCOPE, { resource: 'https://other.example.com' }));
    expect(response.status).toBe(201);
    expect(storedData().resource).toBe('https://other.example.com');
  });

  it('keeps an omitted wallet resource omitted (the authorize handler refuses it later)', async () => {
    const response = await push(walletBody(ADMIN_SCOPE, { resource: undefined }));
    expect(response.status).toBe(201);
    const data = storedData();
    expect(data.resource).toBeUndefined();
    expect(data.audience).toBeUndefined();
  });
});

describe('PAR identity scope (B0 characterisation; the first test is flipped by B1 on purpose)', () => {
  it('refuses the identity scope for an ordinary client (B1: it was accepted before)', async () => {
    mocks.getClientCached.mockResolvedValue(ordinaryClient);
    const response = await push(ordinaryBody(`openid ${IDENTITY_SCOPE}`), plainHeaders);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'invalid_scope',
      error_description: 'Scope not allowed for this client',
    });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses the administrator scope for an ordinary client', async () => {
    mocks.getClientCached.mockResolvedValue(ordinaryClient);
    const response = await push(ordinaryBody(`openid ${ADMIN_SCOPE}`), plainHeaders);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'invalid_scope',
      error_description: 'Scope not allowed for this client',
    });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('refuses the identity scope together with the administrator scope', async () => {
    const response = await push(walletBody(`${ADMIN_SCOPE} ${IDENTITY_SCOPE}`));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });

  it('answers 503 for the identity scope alone when the tenant setting cannot be read', async () => {
    // This file configures no tenant metadata database; the enabled and disabled answers are in
    // the identity PAR tests.
    const response = await push(walletBody(IDENTITY_SCOPE));
    expect(response.status).toBe(503);
    expect(mocks.storeRequestRpc).not.toHaveBeenCalled();
  });
});
