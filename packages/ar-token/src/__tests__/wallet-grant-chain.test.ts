/**
 * Phase 1B, B0: the administrator wallet chain, stage against stage, with the real Durable Object
 * classes where the stages hand records to each other.
 *
 *   PAR record (golden of ar-auth) -> real PARRequestStore (store, consume)
 *   -> the code request the administrator handler builds (golden of ar-auth) -> real
 *   AuthorizationCodeStore -> the real token endpoint (its consume call, its wallet checks)
 *   -> the access token claims and the response body (goldens here).
 *
 * ar-vc reads the token claims golden to check the credential endpoint accepts exactly that token
 * (src/issuer/services/__tests__/wallet-token-golden.test.ts).
 *
 * The stage fixtures are the goldens of ar-auth, read from there on purpose: one source for what a
 * stage writes and what the next one reads. Later slices change a golden only by adding the keys
 * they name; a golden that must change otherwise is a regression to stop and look at. B3 added
 * `purpose` and `walletInstanceKeyThumbprint` to the code record golden, B5 the two grant claims to
 * the token claims golden; the code record of before B3 is kept as `admin-code-record-legacy.json`.
 */
import {
  mocks,
  walletAuth,
  resetHarness,
  postToken,
  expectOAuthError,
  accessTokenClaims,
  VERIFIER,
  pkceChallenge,
} from './helpers/mut-authcode-harness';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { AuthorizationCodeStore } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import { PARRequestStore } from '@authrim/ar-lib-core/durable-objects/PARRequestStore';
import { createPublicClient } from './helpers/fixtures';
import { goldenView, readGolden } from './helpers/golden';
import type { MockEnv } from './helpers/mocks';

const AUTH_GOLDEN = new URL('../../../ar-auth/src/__tests__/__golden__/', import.meta.url);
const readAuthGolden = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(name, AUTH_GOLDEN), 'utf8')) as Record<string, unknown>;

/** A Durable Object state over a Map (storage get/put/delete/list), as the DO tests use. */
class MemoryState {
  readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async (key: string) => this.data.get(key),
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') this.data.set(keyOrEntries, value);
      else for (const [k, v] of Object.entries(keyOrEntries)) this.data.set(k, v);
    },
    delete: async (keyOrKeys: string | string[]) =>
      typeof keyOrKeys === 'string'
        ? this.data.delete(keyOrKeys)
        : keyOrKeys.filter((key) => this.data.delete(key)).length,
    deleteAll: async () => this.data.clear(),
    list: async (options?: { prefix?: string }) =>
      new Map([...this.data].filter(([key]) => !options?.prefix || key.startsWith(options.prefix))),
    setAlarm: async () => undefined,
    getAlarm: async () => null,
    deleteAlarm: async () => undefined,
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
  waitUntil(): void {}
  /** The one stored code record. */
  codeRecord(): Record<string, unknown> {
    const entries = [...this.data].filter(([key]) => key.startsWith('code:'));
    expect(entries).toHaveLength(1);
    return entries[0]?.[1] as Record<string, unknown>;
  }
}

const ISSUER = 'https://op.example.com';
const REDIRECT = 'https://wallet.example.com/cb';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:par_chain_1';
const CODE = 'wallet-chain-code';
const AUTH_TIME = 1_800_000_000;
const PAR_INSTANCE_KEY = 'T'.repeat(43);

const wallet = createPublicClient({
  client_id: 'keyring-wallet',
  token_endpoint_auth_method: 'attest_jwt_client_auth',
  dpop_bound_access_tokens: true,
  grant_types: ['authorization_code'],
  redirect_uris: [REDIRECT],
  require_pkce: false,
});
const attestationHeaders = {
  'oauth-client-attestation': 'attestation.jwt.value',
  'oauth-client-attestation-pop': 'pop.jwt.value',
  DPoP: 'dpop-proof',
};

let env: MockEnv;
let codeState: MemoryState;
let codeStore: AuthorizationCodeStore;

/** The wallet's pushed request, through the real PAR store; what the handler consumes. */
async function pushAndConsumePar(): Promise<Record<string, unknown>> {
  const store = new PARRequestStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
  const pushed = readAuthGolden('par-wallet-record.json');
  await store.storeRequestRpc({
    requestUri: REQUEST_URI,
    data: pushed as unknown as Parameters<typeof store.storeRequestRpc>[0]['data'],
    ttl: 600,
  });
  return (await store.consumeRequestRpc({
    requestUri: REQUEST_URI,
    tenant_id: pushed.tenant_id as string,
    client_id: pushed.client_id as string,
    expected_authorization_server: 'default',
  })) as unknown as Record<string, unknown>;
}

/**
 * The code the administrator handler asks the store for (golden), with the PKCE challenge of
 * VERIFIER and, as the handler copies it from the consumed pushed request, the wallet instance key.
 */
async function storeAdminCode(extra: Record<string, unknown> = {}): Promise<void> {
  const request = readAuthGolden('admin-code-store-request.json');
  await codeStore.storeCodeRpc({
    ...request,
    walletInstanceKeyThumbprint:
      readAuthGolden('par-wallet-record.json').wallet_instance_key_thumbprint,
    ...extra,
    code: CODE,
    authTime: AUTH_TIME,
    codeChallenge: await pkceChallenge(VERIFIER),
  } as unknown as Parameters<typeof codeStore.storeCodeRpc>[0]);
}

const tokenRequest = () => ({
  grant_type: 'authorization_code',
  code: CODE,
  redirect_uri: REDIRECT,
  client_id: wallet.client_id,
  code_verifier: VERIFIER,
  resource: ISSUER,
});

beforeEach(() => {
  env = resetHarness();
  codeState = new MemoryState();
  codeStore = new AuthorizationCodeStore(codeState as unknown as DurableObjectState, {} as Env);
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
    consumeCodeRpc: (request: Parameters<typeof codeStore.consumeCodeRpc>[0]) =>
      codeStore.consumeCodeRpc(request),
    registerIssuedTokensRpc: (code: string, access: string, refresh?: string) =>
      codeStore.registerIssuedTokensRpc(code, access, refresh),
  });
  mocks.getClientCached.mockResolvedValue(wallet);
  mocks.extractDPoPProof.mockReturnValue('dpop-proof');
  mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'A'.repeat(43) });
  // The wallet attests with the instance key it pushed the request with.
  walletAuth.authenticate.mockResolvedValue({
    ok: true,
    client: wallet,
    instanceKeyThumbprint: PAR_INSTANCE_KEY,
  });
  (env as unknown as Record<string, unknown>).ISSUER_URL = ISSUER;
});

describe('administrator wallet chain (goldens)', () => {
  it('turns the pushed record into the golden code, and the code into the golden token', async () => {
    // Stage 1: the PAR store gives the handler back what the wallet pushed (plus its own keys).
    const consumed = await pushAndConsumePar();
    expect(consumed).toMatchObject({
      ...readAuthGolden('par-wallet-record.json'),
      authorization_server: 'default',
      consumed: true,
    });
    expect(goldenView(consumed)).toEqual({
      ...readAuthGolden('par-wallet-record.json'),
      authorization_server: 'default',
      consumed: true,
    });

    // Stage 2: the handler's code request is the pushed request, mapped (the ar-auth golden of the
    // request is the proof of the mapping; this pins that the two goldens describe one grant).
    const request = readAuthGolden('admin-code-store-request.json');
    expect(request).toMatchObject({
      tenantId: consumed.tenant_id,
      clientId: consumed.client_id,
      redirectUri: consumed.redirect_uri,
      scope: consumed.scope,
      dpopJkt: consumed.dpop_jkt,
      resource: consumed.resource,
      state: consumed.state,
      codeChallengeMethod: consumed.code_challenge_method,
    });

    // Stage 3: the real code store writes the golden record.
    await storeAdminCode();
    const record = codeState.codeRecord();
    expect(record.code).toBe(CODE);
    expect(goldenView(record)).toEqual(readGolden('admin-code-record.json'));

    // Stage 4: the token endpoint redeems it with the wallet's attestation and key.
    const { response, body } = await postToken(env, tokenRequest(), attestationHeaders);
    expect(response.status).toBe(200);
    expect(goldenView(body)).toEqual(readGolden('admin-grant-response.json'));
    expect(goldenView(accessTokenClaims())).toEqual(readGolden('admin-grant-token-claims.json'));
    expect(codeState.codeRecord().used).toBe(true);
  });

  it('redeems a code record exactly as the code store of today writes it (legacy format)', async () => {
    // The legacy fixture is the golden record of before B3 (no purpose, no instance key), with only
    // the keys a run changes added back.
    const legacy = {
      ...(readGolden('admin-code-record-legacy.json') as Record<string, unknown>),
      code: CODE,
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    };
    codeState.data.set(`code:${CODE}`, legacy);
    // A store started after the record was written (a restarted Durable Object) loads it.
    codeStore = new AuthorizationCodeStore(codeState as unknown as DurableObjectState, {} as Env);
    const { response, body } = await postToken(env, tokenRequest(), attestationHeaders);
    expect(response.status).toBe(200);
    expect(goldenView(body)).toEqual(readGolden('admin-grant-response.json'));
    expect(goldenView(accessTokenClaims())).toEqual(readGolden('admin-grant-token-claims.json'));
  });

  it('spends the code once: a replay is refused and the first token is revoked', async () => {
    await storeAdminCode();
    expect((await postToken(env, tokenRequest(), attestationHeaders)).response.status).toBe(200);
    const replay = await postToken(env, tokenRequest(), attestationHeaders);
    expectOAuthError(replay, 400, 'invalid_grant');
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-jti-001',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('asks the real store for an administrator code and a default authorization server', async () => {
    await storeAdminCode();
    const consume = vi.spyOn(codeStore, 'consumeCodeRpc');
    await postToken(env, tokenRequest(), attestationHeaders);
    expect(consume.mock.calls[0]?.[0]).toEqual({
      code: CODE,
      tenantId: 'default',
      clientId: 'keyring-wallet',
      codeVerifier: VERIFIER,
      expectedAuthorizationServer: 'default',
      expectedGrants: [
        {
          scope: 'authrim_admin_credential',
          subjectType: 'admin_user',
          purpose: 'admin_credential',
        },
        {
          scope: 'authrim_identity_credential',
          subjectType: 'end_user',
          purpose: 'end_user_identity_credential',
        },
        {
          scope: 'authrim_mdl_credential',
          subjectType: 'end_user',
          purpose: 'end_user_identity_credential',
        },
      ],
      presentedWalletInstanceKeyThumbprint: PAR_INSTANCE_KEY,
      expectedResource: ISSUER,
      expectedRedirectUri: REDIRECT,
      enforceDpopBinding: true,
      expectedDpopJkt: 'A'.repeat(43),
    });
  });

  it('issues for a wallet whose instance key changed since the pushed request (administrator: logged, not refused)', async () => {
    await storeAdminCode();
    walletAuth.authenticate.mockResolvedValue({
      ok: true,
      client: wallet,
      instanceKeyThumbprint: 'R'.repeat(43),
    });
    const { response, body } = await postToken(env, tokenRequest(), attestationHeaders);
    expect(response.status).toBe(200);
    expect(goldenView(body)).toEqual(readGolden('admin-grant-response.json'));
    expect(goldenView(accessTokenClaims())).toEqual(readGolden('admin-grant-token-claims.json'));
  });

  it('issues for a pushed request that had no instance key (a code without one)', async () => {
    await storeAdminCode({ walletInstanceKeyThumbprint: undefined });
    expect((await postToken(env, tokenRequest(), attestationHeaders)).response.status).toBe(200);
    expect(goldenView(accessTokenClaims())).toEqual(readGolden('admin-grant-token-claims.json'));
  });

  it('keeps an administrator code from an ordinary client, without consuming it', async () => {
    await storeAdminCode();
    const ordinary = createPublicClient({
      client_id: 'keyring-wallet',
      redirect_uris: [REDIRECT],
      require_pkce: false,
    });
    mocks.getClientCached.mockResolvedValue(ordinary);
    const refused = await postToken(env, tokenRequest(), { DPoP: 'dpop-proof' });
    expect(refused.response.status).toBe(400);
    expect(codeState.codeRecord().used).toBe(false);
    // The wallet can still redeem it afterwards.
    mocks.getClientCached.mockResolvedValue(wallet);
    expect((await postToken(env, tokenRequest(), attestationHeaders)).response.status).toBe(200);
  });
});
