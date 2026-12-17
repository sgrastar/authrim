/**
 * Phase 1C, C9-C11: the end user's identity credential chain, stage against stage, with the real
 * Durable Object classes where the stages hand records to each other (as the administrator chain
 * of `wallet-grant-chain.test.ts`):
 *
 *   PAR record (the administrator golden of ar-auth, with the identity scope) -> real
 *   PARRequestStore -> the code request the end-user handler builds (golden of ar-auth,
 *   `end-user-code-store-request.json`) -> real AuthorizationCodeStore -> the real token endpoint
 *   -> the access token claims (golden here, `end-user-grant-token-claims.json`).
 *
 * ar-vc reads that claims golden through the real `validateOpAccessToken`
 * (`wallet-token-golden.test.ts` there). End-user issuance is available only inside this test.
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

const availability = vi.hoisted(() => ({ endUser: true }));
vi.mock('../../../ar-lib-core/src/vc/credential-issuance-settings', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

const AUTH_GOLDEN = new URL('../../../ar-auth/src/__tests__/__golden__/', import.meta.url);
const readAuthGolden = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(name, AUTH_GOLDEN), 'utf8')) as Record<string, unknown>;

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
  codeRecord(): Record<string, unknown> {
    const entries = [...this.data].filter(([key]) => key.startsWith('code:'));
    expect(entries).toHaveLength(1);
    return entries[0]?.[1] as Record<string, unknown>;
  }
}

const ISSUER = 'https://op.example.com';
const REDIRECT = 'https://wallet.example.com/cb';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:par_end_user_1';
const CODE = 'end-user-chain-code';
const AUTH_TIME = 1_800_000_000;
const DPOP_KEY = 'A'.repeat(43);
const PAR_INSTANCE_KEY = 'T'.repeat(43);
const IDENTITY_SCOPE = 'authrim_identity_credential';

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

/** The wallet's pushed request for the identity scope, through the real PAR store. */
async function pushAndConsumePar(): Promise<Record<string, unknown>> {
  const store = new PARRequestStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
  const pushed: Record<string, unknown> = {
    ...readAuthGolden('par-wallet-record.json'),
    scope: IDENTITY_SCOPE,
  };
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

/** The code the end-user handler asks the store for (golden), as it maps the consumed request. */
async function storeIdentityCode(
  consumed: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await codeStore.storeCodeRpc({
    ...readAuthGolden('end-user-code-store-request.json'),
    state: consumed.state,
    dpopJkt: consumed.dpop_jkt,
    walletInstanceKeyThumbprint: consumed.wallet_instance_key_thumbprint,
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
  availability.endUser = true;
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
  mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: DPOP_KEY });
  walletAuth.authenticate.mockResolvedValue({
    ok: true,
    client: wallet,
    instanceKeyThumbprint: PAR_INSTANCE_KEY,
  });
  (env as unknown as Record<string, unknown>).ISSUER_URL = ISSUER;
});

describe('end user identity chain (goldens)', () => {
  it('turns the pushed record into the golden code, and the code into the golden token', async () => {
    const consumed = await pushAndConsumePar();
    expect(consumed).toMatchObject({ scope: IDENTITY_SCOPE, consumed: true });
    expect(consumed.wallet_instance_key_thumbprint).toBe(PAR_INSTANCE_KEY);

    // The golden of the handler's request and the consumed record describe one grant.
    expect(readAuthGolden('end-user-code-store-request.json')).toMatchObject({
      tenantId: consumed.tenant_id,
      clientId: consumed.client_id,
      redirectUri: consumed.redirect_uri,
      scope: consumed.scope,
      resource: consumed.resource,
      codeChallengeMethod: consumed.code_challenge_method,
      walletInstanceKeyThumbprint: consumed.wallet_instance_key_thumbprint,
    });

    await storeIdentityCode(consumed);
    expect(goldenView(codeState.codeRecord())).toEqual(readGolden('end-user-code-record.json'));

    const { response, body } = await postToken(env, tokenRequest(), attestationHeaders);
    expect(response.status).toBe(200);
    expect(goldenView(body)).toEqual(readGolden('end-user-grant-response.json'));
    expect(goldenView(accessTokenClaims())).toEqual(readGolden('end-user-grant-token-claims.json'));
    expect(codeState.codeRecord().used).toBe(true);
    // No claim value anywhere in what the token carries.
    expect(JSON.stringify(accessTokenClaims())).not.toMatch(
      /given_name|family_name|email|birthdate/u
    );
  });

  it('asks the real store for the identity grant and the instance key, with no subject type to narrow it', async () => {
    const consumed = await pushAndConsumePar();
    await storeIdentityCode(consumed);
    const consume = vi.spyOn(codeStore, 'consumeCodeRpc');
    await postToken(env, tokenRequest(), attestationHeaders);
    const request = consume.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(request.expectedAuthorizationServer).toBe('default');
    // With both grants enabled the two subject types differ, so the grants list decides alone.
    expect(request).not.toHaveProperty('expectedSubjectType');
    expect(request.presentedWalletInstanceKeyThumbprint).toBe(PAR_INSTANCE_KEY);
    expect(request.expectedGrants).toEqual(
      expect.arrayContaining([
        { scope: IDENTITY_SCOPE, subjectType: 'end_user', purpose: 'end_user_identity_credential' },
      ])
    );
  });

  it('refuses a wallet instance other than the one that pushed the request, keeping the code', async () => {
    const consumed = await pushAndConsumePar();
    await storeIdentityCode(consumed);
    walletAuth.authenticate.mockResolvedValue({
      ok: true,
      client: wallet,
      instanceKeyThumbprint: 'R'.repeat(43),
    });
    expectOAuthError(
      await postToken(env, tokenRequest(), attestationHeaders),
      400,
      'invalid_grant'
    );
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    expect(codeState.codeRecord().used).toBe(false);
  });

  it.each([
    ['no claims digest', { claimsDigest: undefined }],
    ['no consent id', { consentId: undefined }],
    ['no policy revision', { policyRevision: undefined }],
    ['no digest key generation', { claimsDigestKeyGeneration: undefined }],
  ])('does not store a code with %s (the store refuses it)', async (_label, extra) => {
    const consumed = await pushAndConsumePar();
    await expect(storeIdentityCode(consumed, extra)).rejects.toThrow();
  });

  it('spends the code once: a replay is refused and the first token revoked', async () => {
    const consumed = await pushAndConsumePar();
    await storeIdentityCode(consumed);
    expect((await postToken(env, tokenRequest(), attestationHeaders)).response.status).toBe(200);
    expectOAuthError(
      await postToken(env, tokenRequest(), attestationHeaders),
      400,
      'invalid_grant'
    );
    expect(mocks.revokeToken).toHaveBeenCalled();
  });

  it('does not redeem the code while end-user issuance is unavailable', async () => {
    const consumed = await pushAndConsumePar();
    await storeIdentityCode(consumed);
    availability.endUser = false;
    expectOAuthError(
      await postToken(env, tokenRequest(), attestationHeaders),
      400,
      'invalid_grant'
    );
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});
