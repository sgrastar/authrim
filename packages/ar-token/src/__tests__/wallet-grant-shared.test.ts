/**
 * Phase 1B, B5: the shared wallet grant at the token endpoint. The administrator grant is the
 * same as before plus two claims; the end-user identity grant (reachable only with the
 * availability switch on, inside this test) is redeemed only by the wallet instance that pushed
 * the request, and only for the identity scope. Real code store class where the store decides,
 * a store stub where an older store is simulated.
 */
import {
  mocks,
  walletAuth,
  resetHarness,
  useCodeStore,
  postToken,
  expectOAuthError,
  accessTokenClaims,
  VERIFIER,
  pkceChallenge,
} from './helpers/mut-authcode-harness';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { AuthorizationCodeStore } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

const availability = vi.hoisted(() => ({ endUser: true }));
vi.mock('../../../ar-lib-core/src/vc/credential-issuance-settings', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

const ADMIN_SCOPE = 'authrim_admin_credential';
const IDENTITY_SCOPE = 'authrim_identity_credential';
const REDIRECT = 'https://wallet.example.com/cb';
const ISSUER = 'https://op.example.com';
const CODE = 'wallet-shared-code';
const INSTANCE_KEY = 'I'.repeat(43);
const OTHER_KEY = 'O'.repeat(43);
const DPOP_KEY = 'A'.repeat(43);
const attestation = {
  'oauth-client-attestation': 'attestation.jwt.value',
  'oauth-client-attestation-pop': 'pop.jwt.value',
  DPoP: 'dpop-proof',
};

const wallet = createPublicClient({
  client_id: 'keyring-wallet',
  token_endpoint_auth_method: 'attest_jwt_client_auth',
  dpop_bound_access_tokens: true,
  grant_types: ['authorization_code'],
  redirect_uris: [REDIRECT],
  require_pkce: false,
});

class MemoryState {
  readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async (key: string) => this.data.get(key),
    put: async (key: string, value: unknown) => void this.data.set(key, value),
    delete: async (key: string | string[]) =>
      typeof key === 'string'
        ? this.data.delete(key)
        : key.filter((k) => this.data.delete(k)).length,
    deleteAll: async () => this.data.clear(),
    list: async () => new Map(this.data),
    setAlarm: async () => undefined,
    getAlarm: async () => null,
    deleteAlarm: async () => undefined,
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
  waitUntil(): void {}
  code(): Record<string, unknown> {
    return this.data.get(`code:${CODE}`) as Record<string, unknown>;
  }
}

let env: MockEnv;
let state: MemoryState;
let store: AuthorizationCodeStore;

const identityCode = (extra: Record<string, unknown> = {}) => ({
  code: CODE,
  tenantId: 'default',
  clientId: wallet.client_id,
  redirectUri: REDIRECT,
  userId: 'account-1',
  scope: IDENTITY_SCOPE,
  dpopJkt: DPOP_KEY,
  resource: ISSUER,
  authorizationServer: 'default',
  subjectType: 'end_user',
  purpose: 'end_user_identity_credential',
  walletInstanceKeyThumbprint: INSTANCE_KEY,
  claimsDigest: 'ab'.repeat(32),
  claimsDigestKeyGeneration: 1,
  policyRevision: 2,
  consentId: 'consent-1',
  ...extra,
});

async function put(request: Record<string, unknown>): Promise<void> {
  await store.storeCodeRpc({
    codeChallengeMethod: 'S256',
    codeChallenge: await pkceChallenge(VERIFIER),
    ...request,
  } as never);
}

const tokenRequest = (extra: Record<string, string> = {}) => ({
  grant_type: 'authorization_code',
  code: CODE,
  redirect_uri: REDIRECT,
  client_id: wallet.client_id,
  code_verifier: VERIFIER,
  resource: ISSUER,
  ...extra,
});

function attestWith(instanceKeyThumbprint: string | undefined): void {
  walletAuth.authenticate.mockResolvedValue({
    ok: true,
    client: wallet,
    ...(instanceKeyThumbprint ? { instanceKeyThumbprint } : {}),
  });
}

beforeEach(() => {
  availability.endUser = true;
  env = resetHarness();
  state = new MemoryState();
  store = new AuthorizationCodeStore(state as unknown as DurableObjectState, {} as Env);
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
    consumeCodeRpc: (request: Parameters<typeof store.consumeCodeRpc>[0]) =>
      store.consumeCodeRpc(request),
    registerIssuedTokensRpc: (code: string, access: string, refresh?: string) =>
      store.registerIssuedTokensRpc(code, access, refresh),
  });
  mocks.getClientCached.mockResolvedValue(wallet);
  mocks.extractDPoPProof.mockReturnValue('dpop-proof');
  mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: DPOP_KEY });
  attestWith(INSTANCE_KEY);
  (env as unknown as Record<string, unknown>).ISSUER_URL = ISSUER;
});

// The first token of a run builds the signing key: allow for it.
describe('identity grant (availability on inside the test)', { timeout: 30_000 }, () => {
  it('issues the identity token: purpose, subject type, account as sub, DPoP-bound, 600 s cap, no refresh or ID token', async () => {
    await put(identityCode());
    const { response, body } = await postToken(env, tokenRequest(), attestation);
    expect(response.status).toBe(200);
    expect(body.token_type).toBe('DPoP');
    expect(body.scope).toBe(IDENTITY_SCOPE);
    expect(Number(body.expires_in)).toBeLessThanOrEqual(600);
    expect(body.id_token).toBeUndefined();
    expect(body.refresh_token).toBeUndefined();
    expect(accessTokenClaims()).toMatchObject({
      sub: 'account-1',
      scope: IDENTITY_SCOPE,
      client_id: 'keyring-wallet',
      attestation_authenticated: true,
      authrim_grant_purpose: 'end_user_identity_credential',
      authrim_grant_subject_type: 'end_user',
      cnf: { jkt: DPOP_KEY },
    });
    expect(mocks.createIDToken).not.toHaveBeenCalled();
    expect(mocks.createRefreshToken).not.toHaveBeenCalled();
  });

  it('refuses another instance key, or none, without spending the code; the right key then succeeds', async () => {
    await put(identityCode());
    for (const presented of [OTHER_KEY, undefined]) {
      attestWith(presented);
      expectOAuthError(await postToken(env, tokenRequest(), attestation), 400, 'invalid_grant');
      expect(state.code().used).toBe(false);
    }
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    attestWith(INSTANCE_KEY);
    expect((await postToken(env, tokenRequest(), attestation)).response.status).toBe(200);
  });

  it('refuses an old end-user code (no purpose) with the identity scope, without spending it', async () => {
    await put(
      identityCode({
        purpose: undefined,
        walletInstanceKeyThumbprint: undefined,
        claimsDigest: undefined,
        claimsDigestKeyGeneration: undefined,
        policyRevision: undefined,
        consentId: undefined,
      })
    );
    expectOAuthError(await postToken(env, tokenRequest(), attestation), 400, 'invalid_grant');
    expect(state.code().used).toBe(false);
  });

  it('keeps an identity code from an ordinary client, without spending it', async () => {
    await put(identityCode());
    const ordinary = createPublicClient({
      client_id: wallet.client_id,
      redirect_uris: [REDIRECT],
      require_pkce: false,
    });
    mocks.getClientCached.mockResolvedValue(ordinary);
    const result = await postToken(env, tokenRequest(), { DPoP: 'dpop-proof' });
    expect(result.response.status).toBe(400);
    expect(state.code().used).toBe(false);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('still issues an administrator code with the administrator claims when both grants are enabled', async () => {
    await put({
      code: CODE,
      tenantId: 'default',
      clientId: wallet.client_id,
      redirectUri: REDIRECT,
      userId: 'admin-1',
      scope: ADMIN_SCOPE,
      dpopJkt: DPOP_KEY,
      resource: ISSUER,
      authorizationServer: 'default',
      subjectType: 'admin_user',
    });
    attestWith(undefined);
    expect((await postToken(env, tokenRequest(), attestation)).response.status).toBe(200);
    expect(accessTokenClaims()).toMatchObject({
      sub: 'admin-1',
      scope: ADMIN_SCOPE,
      authrim_grant_purpose: 'admin_credential',
      authrim_grant_subject_type: 'admin_user',
    });
  });
});

describe('a code store that predates the grant fields (D9: the token endpoint checks again)', () => {
  const reported = (extra: Record<string, unknown> = {}) =>
    createAuthCodeData({
      userId: 'account-1',
      scope: IDENTITY_SCOPE,
      redirectUri: REDIRECT,
      dpopJkt: DPOP_KEY,
      subjectType: 'end_user',
      authorizationServer: 'default',
      purpose: 'end_user_identity_credential',
      walletInstanceKeyThumbprint: INSTANCE_KEY,
      // What the consent recorded (C10): the token carries it as the end-user grant claim.
      claimsDigest: 'd'.repeat(64),
      claimsDigestKeyGeneration: 1,
      policyRevision: 3,
      consentId: 'consent-1',
      ...extra,
    });

  it('issues the administrator token with the new claims for a code a store without them reports (legacy record)', async () => {
    attestWith(undefined);
    useCodeStore(
      env,
      createAuthCodeData({
        userId: 'admin-1',
        scope: ADMIN_SCOPE,
        redirectUri: REDIRECT,
        dpopJkt: DPOP_KEY,
        subjectType: 'admin_user',
        authorizationServer: 'default',
      })
    );
    expect((await postToken(env, tokenRequest(), attestation)).response.status).toBe(200);
    expect(accessTokenClaims()).toMatchObject({
      sub: 'admin-1',
      authrim_grant_purpose: 'admin_credential',
      authrim_grant_subject_type: 'admin_user',
    });
  });

  it('accepts what a conforming store reports (control)', async () => {
    useCodeStore(env, reported());
    expect((await postToken(env, tokenRequest(), attestation)).response.status).toBe(200);
  });

  it.each([
    ['a different instance key', { walletInstanceKeyThumbprint: OTHER_KEY }],
    ['no stored instance key', { walletInstanceKeyThumbprint: undefined }],
    ['no purpose', { purpose: undefined }],
    ['the administrator purpose with the identity scope', { purpose: 'admin_credential' }],
    ['an administrator subject with the identity scope', { subjectType: 'admin_user' }],
    ['no subject type', { subjectType: undefined }],
    ['an extra scope', { scope: `${IDENTITY_SCOPE} openid` }],
    ['no consent record on the code', { consentId: undefined }],
    ['no claims digest on the code', { claimsDigest: undefined }],
    ['no policy revision on the code', { policyRevision: undefined }],
    ['no digest key generation on the code', { claimsDigestKeyGeneration: undefined }],
  ])('refuses %s', async (_name, extra) => {
    useCodeStore(env, reported(extra));
    expectOAuthError(await postToken(env, tokenRequest(), attestation), 400, 'invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an end user subject with the administrator scope',
      { scope: ADMIN_SCOPE, subjectType: 'end_user', purpose: undefined },
    ],
    [
      'the identity purpose with the administrator scope',
      { scope: ADMIN_SCOPE, subjectType: 'admin_user' },
    ],
    [
      'the Admin Agent server',
      {
        scope: ADMIN_SCOPE,
        subjectType: 'admin_user',
        purpose: undefined,
        authorizationServer: 'admin_agent',
      },
    ],
  ])('refuses %s', async (_name, extra) => {
    useCodeStore(env, reported(extra));
    expectOAuthError(await postToken(env, tokenRequest(), attestation), 400, 'invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('signs the identity token with the end-user grant claim (and the administrator token without it)', async () => {
    useCodeStore(env, reported());
    expect((await postToken(env, tokenRequest(), attestation)).response.status).toBe(200);
    expect(accessTokenClaims()).toMatchObject({
      authrim_end_user_grant: {
        consent_id: 'consent-1',
        claims_digest: 'd'.repeat(64),
        claims_digest_key_generation: 1,
        policy_revision: 3,
        wallet_instance_key_thumbprint: INSTANCE_KEY,
      },
    });
  });

  it('does not offer the identity grant when end-user issuance is not available', async () => {
    availability.endUser = false;
    useCodeStore(env, reported());
    expectOAuthError(await postToken(env, tokenRequest(), attestation), 400, 'invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});

describe('the consume call', () => {
  it('sends an ordinary client the end-user subject and no grants', async () => {
    const ordinary = createPublicClient({
      client_id: wallet.client_id,
      redirect_uris: [REDIRECT],
      require_pkce: false,
    });
    mocks.getClientCached.mockResolvedValue(ordinary);
    const spy = vi.spyOn(store, 'consumeCodeRpc');
    await postToken(env, tokenRequest(), { DPoP: 'dpop-proof' });
    const request = spy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(request.expectedSubjectType).toBe('end_user');
    expect(request).not.toHaveProperty('expectedGrants');
    expect(request).not.toHaveProperty('presentedWalletInstanceKeyThumbprint');
  });

  it('sends a wallet only the administrator grant while end-user issuance is off, with the subject type of today', async () => {
    availability.endUser = false;
    const spy = vi.spyOn(store, 'consumeCodeRpc');
    await postToken(env, tokenRequest(), attestation);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      expectedSubjectType: 'admin_user',
      expectedGrants: [
        { scope: ADMIN_SCOPE, subjectType: 'admin_user', purpose: 'admin_credential' },
      ],
      presentedWalletInstanceKeyThumbprint: INSTANCE_KEY,
    });
  });
});
