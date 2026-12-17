/**
 * PR A0 on the end user's identity credential grant at /token (1C C9-C11 merged): with an A0 code
 * store (authority mode), the code's stored bound is admitted before the mint, the token is marked
 * with it and carries the end-user grant claim, the admission is checked again before the
 * registration (V2), and a token that will not be returned is abandoned. A code without a stored
 * bound (no Tier-2 path for this purpose) is refused before anything is signed.
 */
import {
  mocks,
  walletAuth,
  resetHarness,
  postToken,
  expectOAuthError,
  accessTokenClaims,
} from './helpers/mut-authcode-harness';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

const availability = vi.hoisted(() => ({ endUser: true }));
vi.mock('../../../ar-lib-core/src/vc/credential-issuance-settings', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

const IDENTITY_SCOPE = 'authrim_identity_credential';
const REDIRECT = 'https://wallet.example.com/cb';
const ISSUER = 'https://op.example.com';
const INSTANCE_KEY = 'I'.repeat(43);
const DPOP_KEY = 'A'.repeat(43);
const BOUND_MS = 5_001;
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
const request = {
  grant_type: 'authorization_code',
  code: 'valid-auth-code',
  redirect_uri: REDIRECT,
  client_id: wallet.client_id,
  resource: ISSUER,
};

let env: MockEnv;

const identityCode = (overrides: object = {}) =>
  createAuthCodeData({
    userId: 'account-1',
    scope: IDENTITY_SCOPE,
    redirectUri: REDIRECT,
    dpopJkt: DPOP_KEY,
    subjectType: 'end_user',
    authorizationServer: 'default',
    purpose: 'end_user_identity_credential',
    walletInstanceKeyThumbprint: INSTANCE_KEY,
    claimsDigest: 'd'.repeat(64),
    claimsDigestKeyGeneration: 1,
    policyRevision: 3,
    consentId: 'consent-1',
    bound: { kind: 'bound', ms: BOUND_MS, source: 'supplied' },
    ...overrides,
  } as never);

interface AuthorityStore {
  authorityInfoRpc: Mock;
  consumeCodeRpc: Mock;
  registerIssuedTokensV2Rpc: Mock;
  registerIssuedTokensRpc: Mock;
  settleRpc: Mock;
  abandonIssuedTokensRpc: Mock;
}

function authorityStore(data: object, overrides: Partial<AuthorityStore> = {}): AuthorityStore {
  const store: AuthorityStore = {
    authorityInfoRpc: vi.fn().mockResolvedValue({ authorityVersion: 1 }),
    consumeCodeRpc: vi.fn().mockResolvedValue(data),
    registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'registered' }),
    registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
    settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'settled' }),
    abandonIssuedTokensRpc: vi
      .fn()
      .mockResolvedValue({ v: 1, result: 'held', pending: 1, settled: 0 }),
    ...overrides,
  };
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue(store);
  return store;
}

const accessOptions = (): Record<string, unknown> =>
  (mocks.createAccessToken.mock.calls.at(-1) ?? [])[5] as Record<string, unknown>;

beforeEach(() => {
  availability.endUser = true;
  env = resetHarness();
  mocks.getClientCached.mockResolvedValue(wallet);
  mocks.extractDPoPProof.mockReturnValue('dpop-proof');
  mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: DPOP_KEY });
  walletAuth.authenticate.mockResolvedValue({
    ok: true,
    client: wallet,
    instanceKeyThumbprint: INSTANCE_KEY,
  });
  (env as unknown as Record<string, unknown>).ISSUER_URL = ISSUER;
});

describe('end user identity grant on an A0 code store', () => {
  it('admits the stored bound before the mint, marks the token, rechecks, registers through V2', async () => {
    const order: string[] = [];
    mocks.admitGrant.mockImplementation(async () => {
      order.push('admit');
      return { outcome: 'allow', revokedAfterMs: null };
    });
    const sign = mocks.createAccessToken.getMockImplementation();
    mocks.createAccessToken.mockImplementation(async (...args: unknown[]) => {
      order.push('mint');
      return (sign as (...a: unknown[]) => unknown)(...args);
    });
    const store = authorityStore(identityCode());
    store.registerIssuedTokensV2Rpc.mockImplementation(async () => {
      order.push('register');
      return { v: 1, result: 'registered' };
    });

    const { response, body } = await postToken(env, request, attestation);
    expect(response.status).toBe(200);
    expect(body.access_token).toBeDefined();
    expect(order).toEqual(['admit', 'mint', 'admit', 'register']);
    expect(mocks.admitGrant.mock.calls[0]?.[1]).toEqual({
      tenantId: 'default',
      userId: 'account-1',
      boundAtMs: BOUND_MS,
    });
    expect(accessOptions()).toEqual({
      grantBoundMs: BOUND_MS,
      tokenFamily: expect.objectContaining({ ISSUER_URL: ISSUER }) as unknown,
    });
    expect(accessTokenClaims()).toMatchObject({
      authrim_grant_purpose: 'end_user_identity_credential',
      authrim_grant_subject_type: 'end_user',
      authrim_end_user_grant: { consent_id: 'consent-1', policy_revision: 3 },
    });
    const consume = store.consumeCodeRpc.mock.calls[0]?.[0] as { redemptionId?: string };
    expect(consume.redemptionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledWith({
      tenantId: 'default',
      code: 'valid-auth-code',
      redemptionId: consume.redemptionId,
      accessTokenJti: 'at-jti-001',
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
    });
    expect(store.registerIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['no stored bound', { bound: undefined }],
    ['a Tier-2 (store-assigned unbounded) code', { bound: { kind: 'unbounded', source: 'store' } }],
  ])('refuses a code with %s before any admission or mint', async (_name, extra) => {
    authorityStore(identityCode(extra));
    expectOAuthError(await postToken(env, request, attestation), 400, 'invalid_grant');
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('a revoked grant (admission deny) is invalid_grant; an unreadable state is 503; nothing is signed', async () => {
    authorityStore(identityCode());
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    expectOAuthError(await postToken(env, request, attestation), 400, 'invalid_grant');
    authorityStore(identityCode());
    mocks.admitGrant.mockResolvedValue({ outcome: 'unavailable' });
    expectOAuthError(await postToken(env, request, attestation), 503, 'temporarily_unavailable');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('a recheck that denies after the mint abandons the token (revoke + hand-off) and refuses', async () => {
    const store = authorityStore(identityCode());
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await postToken(env, request, attestation);
    expectOAuthError(result, 400, 'invalid_grant');
    expect(result.body).not.toHaveProperty('access_token');
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      expect.any(Number),
      expect.any(String),
      'default'
    );
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'valid-auth-code', accessTokenJti: 'at-jti-001' })
    );
  });

  it('keeps the end-user grant checks: an incomplete consent record is refused unsigned', async () => {
    authorityStore(identityCode({ consentId: undefined }));
    expectOAuthError(await postToken(env, request, attestation), 400, 'invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});
