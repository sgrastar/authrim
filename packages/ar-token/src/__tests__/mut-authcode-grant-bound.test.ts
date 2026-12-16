/**
 * PR A0 (step 11): the authorization code grant with the code authority (authority, legacy and
 * 503 modes), the code's grant bound (admission before the mint, recheck before publication), the
 * versioned registration, and the administrator wallet grant on V2 (src/token.ts).
 */
import {
  mocks,
  walletAuth,
  resetHarness,
  postClient,
  postToken,
  codeRequest,
  expectOAuthError,
} from './helpers/mut-authcode-harness';
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { createAuthCodeData, createPublicClient } from './helpers/fixtures';
import { createMockContext, type MockEnv } from './helpers/mocks';

let env: MockEnv;
const client = postClient();
const GRANT_INVALID = 'The provided authorization grant is invalid, expired, or revoked';
const NOT_IMPLEMENTED = (name: string) =>
  new Error(`The RPC receiver does not implement the method "${name}".`);

interface AuthorityStore {
  authorityInfoRpc: Mock;
  consumeCodeRpc: Mock;
  registerIssuedTokensV2Rpc: Mock;
  registerIssuedTokensRpc: Mock;
  settleRpc: Mock;
  abandonIssuedTokensRpc: Mock;
}

/** An A0 code store: proves the authority, registers through V2 and settles replays. */
function authorityStore(data: object | Error, overrides: Partial<AuthorityStore> = {}) {
  const store: AuthorityStore = {
    authorityInfoRpc: vi.fn().mockResolvedValue({ authorityVersion: 1 }),
    consumeCodeRpc:
      data instanceof Error ? vi.fn().mockRejectedValue(data) : vi.fn().mockResolvedValue(data),
    registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'registered' }),
    registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
    settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'settled' }),
    abandonIssuedTokensRpc: vi
      .fn()
      .mockResolvedValue({ v: 1, result: 'held', pending: 2, settled: 0 }),
    ...overrides,
  };
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue(store);
  // An A0 rotator: it echoes the bound it stored.
  rotatorStub().createFamilyRpc.mockImplementation((request: { bound?: { ms: number } }) =>
    Promise.resolve({
      version: 1,
      newJti: 'mock-refresh-jti',
      expiresIn: 2592000,
      allowedScope: 'openid profile',
      bound: request.bound
        ? { kind: 'bound', ms: request.bound.ms, source: 'supplied' }
        : { kind: 'bound', ms: 1, source: 'store_assigned' },
    })
  );
  return store;
}

function rotatorStub() {
  return env.REFRESH_TOKEN_ROTATOR.get({} as never) as unknown as {
    createFamilyRpc: Mock;
    revokeFamilyIfFirstJtiRpc?: Mock;
    revokeFamilyRpc?: Mock;
  };
}

/** A rotator that predates A0: no bound echo. */
function oldRotator() {
  rotatorStub().createFamilyRpc.mockResolvedValue({
    version: 1,
    newJti: 'mock-refresh-jti',
    expiresIn: 2592000,
    allowedScope: 'openid profile',
  });
}

/** The rotator revokes a family by its first JWT ID (A0 and pre-A0 rotators alike). */
function revokingRotator(impl?: Mock) {
  const revoke = impl ?? vi.fn().mockResolvedValue(true);
  rotatorStub().revokeFamilyIfFirstJtiRpc = revoke;
  rotatorStub().revokeFamilyRpc = vi.fn();
  return revoke;
}

/** The options the access token was signed with. */
function accessOptions(): Record<string, unknown> {
  return (mocks.createAccessToken.mock.calls.at(-1) ?? [])[5] as Record<string, unknown>;
}

const code = (overrides: object = {}) => createAuthCodeData({ scope: 'api:read', ...overrides });

async function exchange(data: object) {
  return postToken(env, codeRequest(client, data as { redirectUri: string }));
}

beforeEach(() => {
  env = resetHarness();
  mocks.getClientCached.mockResolvedValue(client);
});

describe('authority mode', () => {
  it('consumes with a redemption id and registers through V2 with the family owner', async () => {
    const data = code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
    const store = authorityStore(data);
    const { response } = await exchange(data);
    expect(response.status).toBe(200);
    const consume = store.consumeCodeRpc.mock.calls[0][0] as { redemptionId?: string };
    expect(consume.redemptionId).toMatch(/^[0-9a-f-]{36}$/u);
    const family = rotatorStub().createFamilyRpc.mock.calls[0][0] as { jti: string };
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledWith({
      tenantId: 'default',
      code: 'valid-auth-code',
      redemptionId: consume.redemptionId,
      accessTokenJti: 'at-jti-001',
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
      refresh: { jti: family.jti, owner: 'user-001', clientId: client.client_id },
    });
    expect(store.registerIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it('signs every token of the grant with the deployment token family', async () => {
    const data = code({
      scope: 'openid api:read',
      bound: { kind: 'bound', ms: 5_001, source: 'supplied' },
    });
    authorityStore(data);
    expect((await exchange(data)).response.status).toBe(200);
    const family = {
      tokenFamily: expect.objectContaining({ ISSUER_URL: env.ISSUER_URL }) as unknown,
    };
    expect(accessOptions()).toMatchObject(family);
    expect(mocks.createIDToken.mock.calls[0][5]).toEqual(family);
    // A grant that gets a refresh token (no openid scope here).
    const refreshing = code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
    authorityStore(refreshing);
    expect((await exchange(refreshing)).response.status).toBe(200);
    expect(mocks.createRefreshToken.mock.calls[0][6]).toEqual(family);
  });

  it('M29 /token: a store-assigned bound E+1 is admitted, minted marked and given to the family', async () => {
    const data = code({ bound: { kind: 'bound', ms: 7_001, source: 'store_assigned' } });
    authorityStore(data);
    expect((await exchange(data)).response.status).toBe(200);
    expect(mocks.admitGrant).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'default',
      userId: 'user-001',
      boundAtMs: 7_001,
    });
    // Admitted before the mint, and again before publication.
    expect(mocks.admitGrant).toHaveBeenCalledTimes(2);
    expect(accessOptions().grantBoundMs).toBe(7_001);
    expect(rotatorStub().createFamilyRpc.mock.calls[0][0]).toMatchObject({
      bound: { kind: 'bound', ms: 7_001 },
    });
  });

  it('M29 /token: a store-unbounded code is not admitted and mints the Tier-2 decision', async () => {
    const data = code({ bound: { kind: 'unbounded', source: 'store_unbounded' } });
    authorityStore(data);
    mocks.tier2BoundMs.mockResolvedValue({ kind: 'unmarked' });
    expect((await exchange(data)).response.status).toBe(200);
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(accessOptions()).not.toHaveProperty('grantBoundMs');
    // The family takes the rotator's own Tier-2 bound.
    expect(rotatorStub().createFamilyRpc.mock.calls[0][0]).not.toHaveProperty('bound');

    mocks.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: 42 });
    authorityStore(data);
    expect((await exchange(data)).response.status).toBe(200);
    expect(accessOptions().grantBoundMs).toBe(42);
  });

  it('admits a pre-A0 code with its raw authTime and mints the clamped bound', async () => {
    const authTime = 1_700_000_000;
    const data = code({ authTime });
    authorityStore(data);
    const epoch = authTime * 1000 - 10;
    mocks.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: epoch });
    expect((await exchange(data)).response.status).toBe(200);
    expect(mocks.admitGrant.mock.calls[0][1]).toEqual({
      tenantId: 'default',
      userId: 'user-001',
      boundAtMs: authTime * 1000,
    });
    expect(accessOptions().grantBoundMs).toBe(epoch + 1);
    expect(mocks.admitGrant.mock.calls[1][1]).toMatchObject({ boundAtMs: epoch + 1 });
  });

  it('falls back to createdAt for a pre-A0 code without authTime, and refuses one with neither', async () => {
    const created = code({ authTime: undefined, createdAt: 1_234 });
    authorityStore(created);
    expect((await exchange(created)).response.status).toBe(200);
    expect(mocks.admitGrant.mock.calls[0][1]).toMatchObject({ boundAtMs: 1_234 });
    // Clamped against the admitted epoch (none): min(1234, 0 + 1).
    expect(accessOptions().grantBoundMs).toBe(1);

    mocks.createAccessToken.mockClear();
    const neither = code({ authTime: undefined, createdAt: undefined });
    authorityStore(neither);
    expectOAuthError(await exchange(neither), 400, 'invalid_grant', GRANT_INVALID);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a revoked grant before the mint, and answers 503 when admission cannot decide', async () => {
    const data = code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
    authorityStore(data);
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    expectOAuthError(await exchange(data), 400, 'invalid_grant', GRANT_INVALID);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();

    authorityStore(data);
    mocks.admitGrant.mockResolvedValue({ outcome: 'unavailable', source: 'core' });
    expectOAuthError(await exchange(data), 503, 'temporarily_unavailable');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('recheck refused: before any family exists; revokes the access token, answers invalid_grant', async () => {
    const data = code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
    const store = authorityStore(data);
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await exchange(data);
    expectOAuthError(result, 400, 'invalid_grant', GRANT_INVALID);
    expect(result.body).not.toHaveProperty('access_token');
    expect(rotatorStub().createFamilyRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledTimes(1);
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      3600,
      'Authorization grant revoked during token issuance',
      'default'
    );
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
  });

  it('recheck undecided: before any family exists; revokes the access token, answers 503', async () => {
    const data = code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
    const store = authorityStore(data);
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'unavailable', source: 'authentication_state' });
    expectOAuthError(await exchange(data), 503, 'temporarily_unavailable');
    expect(rotatorStub().createFamilyRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledTimes(1);
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
  });

  it('settles a replay through the store and writes no short-lived markers itself', async () => {
    const data = code({
      bound: { kind: 'bound', ms: 5_001, source: 'supplied' },
      replayAttack: { accessTokenJti: 'at-first', refreshTokenJti: 'rt-first' },
      outcome: 'replay',
    });
    const store = authorityStore(data);
    expectOAuthError(await exchange(data), 400, 'invalid_grant', GRANT_INVALID);
    expect(store.settleRpc).toHaveBeenCalledWith({ tenantId: 'default', code: 'valid-auth-code' });
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    expect(mocks.createAccessToken).not.toHaveBeenCalled();

    // `pending`: the alarm owns the obligations; still invalid_grant.
    authorityStore(data, { settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'pending' }) });
    expectOAuthError(await exchange(data), 400, 'invalid_grant', GRANT_INVALID);
  });

  it('answers 503 when the replay cannot be settled', async () => {
    const data = code({
      replayAttack: { accessTokenJti: 'at-first' },
      outcome: 'replay',
    });
    authorityStore(data, { settleRpc: vi.fn().mockRejectedValue(new Error('storage down')) });
    expectOAuthError(await exchange(data), 503, 'temporarily_unavailable');
    authorityStore(data, { settleRpc: vi.fn().mockResolvedValue({ result: 'settled' }) });
    expectOAuthError(await exchange(data), 503, 'temporarily_unavailable');
  });

  it('answers an overlapping redemption with invalid_grant (being consumed)', async () => {
    authorityStore(new Error('invalid_grant: Authorization code is already being consumed'));
    expectOAuthError(
      await exchange(code()),
      400,
      'invalid_grant',
      'Authorization code is already being consumed'
    );
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a code whose stored bound is malformed (never a 503)', async () => {
    authorityStore(new Error('invalid_grant: Authorization code grant bound malformed'));
    expectOAuthError(await exchange(code()), 400, 'invalid_grant');
  });

  it('refuses a non-account code on the end-user path', async () => {
    const data = code({ bound: { kind: 'unbounded', source: 'non_account' } });
    authorityStore(data);
    expectOAuthError(await exchange(data), 400, 'invalid_grant');
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});

describe('versioned registration', () => {
  const data = () => code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });

  it.each([['replayed'], ['invalid']])(
    'V2 %s: revokes the minted tokens and answers invalid_grant',
    async (result) => {
      authorityStore(data(), {
        registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result }),
      });
      expectOAuthError(await exchange(data()), 400, 'invalid_grant', GRANT_INVALID);
      expect(mocks.revokeToken).toHaveBeenCalledTimes(2);
    }
  );

  it('V2 failure: revokes the minted tokens and answers 503 (never the old RPC)', async () => {
    const store = authorityStore(data(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    expectOAuthError(await exchange(data()), 503, 'temporarily_unavailable');
    expect(mocks.revokeToken).toHaveBeenCalledTimes(2);
    expect(store.registerIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the method is missing',
      vi.fn().mockRejectedValue(NOT_IMPLEMENTED('registerIssuedTokensV2Rpc')),
    ],
    ['the answer is unversioned', vi.fn().mockResolvedValue({ result: 'registered' })],
  ])('V2 unsupported (%s): falls back to the old RPC', async (_label, v2) => {
    const store = authorityStore(data(), { registerIssuedTokensV2Rpc: v2 });
    expect((await exchange(data())).response.status).toBe(200);
    const family = rotatorStub().createFamilyRpc.mock.calls[0][0] as { jti: string };
    expect(store.registerIssuedTokensRpc).toHaveBeenCalledWith(
      'valid-auth-code',
      'at-jti-001',
      family.jti
    );

    // The old RPC's `false` is a replay.
    authorityStore(data(), {
      registerIssuedTokensV2Rpc: v2,
      registerIssuedTokensRpc: vi.fn().mockResolvedValue(false),
    });
    expectOAuthError(await exchange(data()), 400, 'invalid_grant', GRANT_INVALID);
  });
});

describe('a signed access token without a family, not returned', () => {
  const data = () => code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
  const accessOnly = {
    tenantId: 'default',
    code: 'valid-auth-code',
    redemptionId: expect.any(String) as unknown,
    accessTokenJti: 'at-jti-001',
    accessTokenExpiresAtMs: expect.any(Number) as unknown,
  };

  it.each([
    ['unavailable', { outcome: 'unavailable', source: 'authentication_state' }, 503],
    ['deny', { outcome: 'deny', reason: 'grant_revoked' }, 400],
  ] as const)(
    'recheck %s and the revocation failing: abandoned to the store, access only',
    async (_label, outcome, status) => {
      const store = authorityStore(data());
      mocks.admitGrant
        .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
        .mockResolvedValueOnce(outcome);
      mocks.revokeToken.mockRejectedValue(new Error('revocation store down'));
      const result = await exchange(data());
      expect(result.response.status).toBe(status);
      expect(result.body).not.toHaveProperty('access_token');
      expect(rotatorStub().createFamilyRpc).not.toHaveBeenCalled();
      expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
      expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(accessOnly);
    }
  );

  it('legacy store: the direct revocation only, as before', async () => {
    const store = authorityStore(data(), {
      authorityInfoRpc: vi.fn().mockRejectedValue(NOT_IMPLEMENTED('authorityInfoRpc')),
    });
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'unavailable', source: 'authentication_state' });
    expectOAuthError(await exchange(data()), 503, 'temporarily_unavailable');
    expect(mocks.revokeToken).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it('another early exit after the mint (ID token creation fails): abandoned to the store', async () => {
    const withOpenId = code({
      scope: 'openid api:read',
      bound: { kind: 'bound', ms: 5_001, source: 'supplied' },
    });
    const store = authorityStore(withOpenId);
    mocks.createIDToken.mockRejectedValueOnce(new Error('signing failed'));
    const result = await exchange(withOpenId);
    expect(result.response.status).toBe(500);
    expect(result.body).not.toHaveProperty('access_token');
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(accessOnly);
  });
});

describe('unpublished tokens are abandoned in one place', () => {
  const bound = { bound: { kind: 'bound', ms: 5_001, source: 'supplied' } };
  const accessOnly = {
    tenantId: 'default',
    code: 'valid-auth-code',
    redemptionId: expect.any(String) as unknown,
    accessTokenJti: 'at-jti-001',
    accessTokenExpiresAtMs: expect.any(Number) as unknown,
  };

  beforeEach(() => {
    mocks.revokeToken.mockRejectedValue(new Error('revocation store down'));
  });

  it('no refresh token and the V2 registration failing: access only', async () => {
    const data = code({ scope: 'openid api:read', ...bound });
    const store = authorityStore(data, {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    const result = await exchange(data);
    expectOAuthError(result, 503, 'temporarily_unavailable');
    expect(result.body).not.toHaveProperty('access_token');
    expect(rotatorStub().createFamilyRpc).not.toHaveBeenCalled();
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(accessOnly);
  });

  it('family creation failing: the same 500, access only', async () => {
    const data = code(bound);
    const store = authorityStore(data);
    rotatorStub().createFamilyRpc.mockRejectedValue(new Error('rotator down'));
    const result = await exchange(data);
    expectOAuthError(result, 500, 'server_error', 'Failed to register refresh token');
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(accessOnly);
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      3600,
      'token_issuance_failed',
      'default'
    );
  });

  it('consent withdrawn while the family was created: the same 400, access and family', async () => {
    const data = code(bound);
    const store = authorityStore(data);
    mocks.findConsentRevocation
      .mockResolvedValueOnce({ generation: 0, revokedAt: null })
      .mockResolvedValue({ generation: 1, revokedAt: Date.now() });
    const result = await exchange(data);
    expect(result.response.status).toBe(400);
    expect(result.body).not.toHaveProperty('access_token');
    const familyJti = (rotatorStub().createFamilyRpc.mock.calls[0][0] as { jti: string }).jti;
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith({
      ...accessOnly,
      refresh: { jti: familyJti, owner: 'user-001', clientId: client.client_id },
    });
  });

  it('a thrown error inside the region: abandoned, the error still propagates', async () => {
    const data = code({ scope: 'openid api:read', ...bound });
    const store = authorityStore(data);
    const ctx = createMockContext({
      method: 'POST',
      body: codeRequest(client, data),
      env,
    });
    (ctx.executionCtx.waitUntil as Mock).mockImplementation(() => {
      throw new Error('waitUntil failed');
    });
    const { tokenHandler } = await import('../token');
    await expect(tokenHandler(ctx)).rejects.toThrow('waitUntil failed');
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(accessOnly);
  });

  it('a successful response never abandons', async () => {
    mocks.revokeToken.mockResolvedValue(undefined);
    const data = code(bound);
    const store = authorityStore(data);
    expect((await exchange(data)).response.status).toBe(200);
    expect(store.abandonIssuedTokensRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    const withOpenId = code({ scope: 'openid api:read', ...bound });
    authorityStore(withOpenId);
    expect((await exchange(withOpenId)).response.status).toBe(200);
    expect(mocks.revokeToken).not.toHaveBeenCalled();
  });

  it('legacy store: these exits keep today’s behaviour (no hand-off, no new revocation)', async () => {
    const data = code(bound);
    const store = authorityStore(data, {
      authorityInfoRpc: vi.fn().mockRejectedValue(NOT_IMPLEMENTED('authorityInfoRpc')),
    });
    rotatorStub().createFamilyRpc.mockRejectedValue(new Error('rotator down'));
    expectOAuthError(await exchange(data), 500, 'server_error', 'Failed to register refresh token');
    expect(store.abandonIssuedTokensRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).not.toHaveBeenCalled();
  });
});

describe('a created family whose tokens are not returned', () => {
  const data = () => code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });
  const familyJti = () => (rotatorStub().createFamilyRpc.mock.calls[0][0] as { jti: string }).jti;
  const noTokens = (body: Record<string, unknown>) => {
    expect(body).not.toHaveProperty('access_token');
    expect(body).not.toHaveProperty('refresh_token');
  };

  it('V2 failure: the exact family is revoked by its first JTI and abandoned to the store', async () => {
    const store = authorityStore(data(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    const revoke = revokingRotator();
    const result = await exchange(data());
    expectOAuthError(result, 503, 'temporarily_unavailable');
    noTokens(result.body);
    expect(revoke).toHaveBeenCalledWith('user-001', familyJti(), 'registration_failed');
    expect(rotatorStub().revokeFamilyRpc).not.toHaveBeenCalled();
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith({
      tenantId: 'default',
      code: 'valid-auth-code',
      redemptionId: expect.any(String) as unknown,
      accessTokenJti: 'at-jti-001',
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
      refresh: { jti: familyJti(), owner: 'user-001', clientId: client.client_id },
    });
    expect(store.registerIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it('the exact failing sequence: registration fails, the rotator fails, the store holds a pending obligation', async () => {
    const store = authorityStore(data(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    const revoke = revokingRotator(vi.fn().mockRejectedValue(new Error('rotator down')));
    const result = await exchange(data());
    expectOAuthError(result, 503, 'temporarily_unavailable');
    noTokens(result.body);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc.mock.calls[0][0]).toMatchObject({
      accessTokenJti: 'at-jti-001',
      refresh: { jti: familyJti(), owner: 'user-001', clientId: client.client_id },
    });
  });

  it('a plain registration is never taken as a hand-off', async () => {
    const v2 = vi.fn().mockRejectedValueOnce(new Error('storage down'));
    const store = authorityStore(data(), { registerIssuedTokensV2Rpc: v2 });
    revokingRotator();
    expectOAuthError(await exchange(data()), 503, 'temporarily_unavailable');
    expect(v2).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it.each([['replayed'], ['invalid']])(
    'V2 %s: the family is revoked by its first JTI and abandoned to the store',
    async (result) => {
      const store = authorityStore(data(), {
        registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result }),
      });
      const revoke = revokingRotator();
      expectOAuthError(await exchange(data()), 400, 'invalid_grant', GRANT_INVALID);
      expect(revoke).toHaveBeenCalledWith('user-001', familyJti(), 'code_replay');
      expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    }
  );

  it('refresh token signing failure: the family is revoked and abandoned to the store', async () => {
    const store = authorityStore(data());
    const revoke = revokingRotator();
    mocks.createRefreshToken.mockRejectedValueOnce(new Error('signing failed'));
    const result = await exchange(data());
    expect(result.response.status).toBe(500);
    noTokens(result.body);
    expect(revoke).toHaveBeenCalledWith('user-001', familyJti(), 'initialization_failed');
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(store.abandonIssuedTokensRpc.mock.calls[0][0]).toMatchObject({
      refresh: { jti: familyJti() },
    });
  });

  it('an old store (no abandonment) still gets the rotator revocation', async () => {
    const store = authorityStore(data(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
      abandonIssuedTokensRpc: vi.fn().mockRejectedValue(NOT_IMPLEMENTED('abandonIssuedTokensRpc')),
    });
    const revoke = revokingRotator();
    expectOAuthError(await exchange(data()), 503, 'temporarily_unavailable');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('legacy mode: the family is revoked by its first JTI, nothing versioned is called', async () => {
    const store = authorityStore(data(), {
      authorityInfoRpc: vi.fn().mockRejectedValue(NOT_IMPLEMENTED('authorityInfoRpc')),
      registerIssuedTokensRpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    const revoke = revokingRotator();
    expect((await exchange(data())).response.status).toBe(500);
    expect(revoke).toHaveBeenCalledWith('user-001', familyJti(), 'registration_failed');
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(store.abandonIssuedTokensRpc).not.toHaveBeenCalled();
  });
});

describe('the family keeps the admitted bound', () => {
  const data = () => code({ bound: { kind: 'bound', ms: 5_001, source: 'supplied' } });

  it('an A0 rotator echoing the bound: no extra check', async () => {
    authorityStore(data());
    expect((await exchange(data())).response.status).toBe(200);
    expect(mocks.admitGrant).toHaveBeenCalledTimes(2);
  });

  it('an old rotator, no revocation: one more check of the original bound, then issued', async () => {
    authorityStore(data());
    oldRotator();
    expect((await exchange(data())).response.status).toBe(200);
    expect(mocks.admitGrant).toHaveBeenCalledTimes(3);
    expect(mocks.admitGrant.mock.calls[2][1]).toMatchObject({ boundAtMs: 5_001 });
  });

  it('an old rotator and a revocation between the recheck and the creation: abandoned, nothing returned', async () => {
    const store = authorityStore(data());
    oldRotator();
    const revoke = revokingRotator();
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await exchange(data());
    expectOAuthError(result, 400, 'invalid_grant', GRANT_INVALID);
    expect(result.body).not.toHaveProperty('access_token');
    const familyJti = (rotatorStub().createFamilyRpc.mock.calls[0][0] as { jti: string }).jti;
    expect(revoke).toHaveBeenCalledWith('user-001', familyJti, 'grant_revoked');
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      3600,
      'Authorization grant revoked during token issuance',
      'default'
    );
  });

  it('an old rotator and an undecided check: 503, abandoned', async () => {
    const store = authorityStore(data());
    oldRotator();
    revokingRotator();
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'unavailable', source: 'authentication_state' });
    expectOAuthError(await exchange(data()), 503, 'temporarily_unavailable');
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('a rotator echoing another bound: checked like an old one', async () => {
    authorityStore(data());
    rotatorStub().createFamilyRpc.mockResolvedValue({
      version: 1,
      newJti: 'mock-refresh-jti',
      expiresIn: 2592000,
      allowedScope: 'openid profile',
      bound: { kind: 'bound', ms: 9_999, source: 'store_assigned' },
    });
    expect((await exchange(data())).response.status).toBe(200);
    expect(mocks.admitGrant).toHaveBeenCalledTimes(3);
  });
});

describe('authority detection', () => {
  it('answers 503 when the authority cannot be read, never falling back to legacy', async () => {
    const store = authorityStore(code(), {
      authorityInfoRpc: vi.fn().mockRejectedValue(new Error('network')),
    });
    expectOAuthError(await exchange(code()), 503, 'temporarily_unavailable');
    expect(store.consumeCodeRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['the method is missing', vi.fn().mockRejectedValue(NOT_IMPLEMENTED('authorityInfoRpc'))],
    ['the version is not proven', vi.fn().mockResolvedValue({})],
  ])('legacy mode when %s: today’s consume, registration and replay', async (_label, info) => {
    const data = code();
    const store = authorityStore(data, { authorityInfoRpc: info });
    expect((await exchange(data)).response.status).toBe(200);
    expect(store.consumeCodeRpc.mock.calls[0][0]).not.toHaveProperty('redemptionId');
    expect(store.registerIssuedTokensRpc).toHaveBeenCalled();
    expect(store.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();

    const replay = code({ replayAttack: { accessTokenJti: 'at-first' } });
    const replayed = authorityStore(replay, { authorityInfoRpc: info });
    expectOAuthError(await exchange(replay), 400, 'invalid_grant', GRANT_INVALID);
    expect(replayed.settleRpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-first',
      3600,
      'Authorization code replay attack',
      'default'
    );
  });
});

describe('administrator wallet grant', () => {
  const REDIRECT = 'https://wallet.example.com/cb';
  const wallet = createPublicClient({
    client_id: 'keyring-wallet',
    token_endpoint_auth_method: 'attest_jwt_client_auth',
    dpop_bound_access_tokens: true,
    grant_types: ['authorization_code'],
    redirect_uris: [REDIRECT],
    require_pkce: false,
  });
  const adminCode = (overrides: object = {}) =>
    createAuthCodeData({
      scope: 'authrim_admin_credential',
      redirectUri: REDIRECT,
      dpopJkt: 'jkt-1',
      subjectType: 'admin_user',
      authorizationServer: 'default',
      ...{ bound: { kind: 'unbounded', source: 'non_account' } },
      ...overrides,
    });
  const request = {
    grant_type: 'authorization_code',
    code: 'valid-auth-code',
    redirect_uri: REDIRECT,
    client_id: wallet.client_id,
  };
  const attestation = {
    'oauth-client-attestation': 'attestation.jwt.value',
    'oauth-client-attestation-pop': 'pop.jwt.value',
    DPoP: 'dpop-proof',
  };

  beforeEach(() => {
    mocks.getClientCached.mockResolvedValue(wallet);
    mocks.extractDPoPProof.mockReturnValue('dpop-proof');
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'jkt-1' });
    walletAuth.authenticate.mockResolvedValue({ ok: true, client: wallet });
  });

  it('mints unmarked (not an account) and registers the access token alone through V2', async () => {
    const store = authorityStore(adminCode());
    const { response } = await postToken(env, request, attestation);
    expect(response.status).toBe(200);
    expect(mocks.admitGrant).not.toHaveBeenCalled();
    expect(accessOptions()).toEqual({
      tokenFamily: expect.objectContaining({ ISSUER_URL: env.ISSUER_URL }) as unknown,
    });
    const consume = store.consumeCodeRpc.mock.calls[0][0] as { redemptionId?: string };
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledWith({
      tenantId: 'default',
      code: 'valid-auth-code',
      redemptionId: consume.redemptionId,
      accessTokenJti: 'at-jti-001',
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
    });
    expect(store.registerIssuedTokensRpc).not.toHaveBeenCalled();
  });

  it('V2 replayed: revokes the token and refuses; V2 failure: 503', async () => {
    authorityStore(adminCode(), {
      registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'replayed' }),
    });
    expectOAuthError(await postToken(env, request, attestation), 400, 'invalid_grant');
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      expect.any(Number),
      expect.any(String),
      'default'
    );

    mocks.revokeToken.mockClear();
    authorityStore(adminCode(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    expectOAuthError(await postToken(env, request, attestation), 503, 'temporarily_unavailable');
    expect(mocks.revokeToken).toHaveBeenCalledTimes(1);
  });

  it('V2 failure and the revocation failing: the token is abandoned to the store, access only', async () => {
    const store = authorityStore(adminCode(), {
      registerIssuedTokensV2Rpc: vi.fn().mockRejectedValue(new Error('storage down')),
    });
    mocks.revokeToken.mockRejectedValue(new Error('revocation store down'));
    const result = await postToken(env, request, attestation);
    expectOAuthError(result, 503, 'temporarily_unavailable');
    expect(result.body).not.toHaveProperty('access_token');
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith({
      tenantId: 'default',
      code: 'valid-auth-code',
      redemptionId: expect.any(String) as unknown,
      accessTokenJti: 'at-jti-001',
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
    });
  });
});
