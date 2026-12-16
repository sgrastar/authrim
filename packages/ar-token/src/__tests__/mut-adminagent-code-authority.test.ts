/**
 * PR A0 (step 11): the Admin Agent authorization_code grant against an A0 code store: consume with
 * a redemption id (the provisional access JTI kept), V2 registration with the `agf_` family owner,
 * replay settlement after the immediate revocations, and 503 for an unreachable authority
 * (src/admin-agent-token.ts). Legacy mode is covered by the existing mut-adminagent-* tests.
 */
import {
  callArg,
  codeData,
  codeForm,
  environment,
  expectError,
  mocks,
  post,
  resetDefaults,
} from './helpers/mut-adminagent-setup';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

interface Store {
  authorityInfoRpc: Mock;
  consumeCodeRpc: Mock;
  registerIssuedTokensRpc: Mock;
  registerIssuedTokensV2Rpc: Mock;
  settleRpc: Mock;
  abandonIssuedTokensRpc: Mock;
}

let store: Store;

function authorityEnv(overrides: Partial<Store> = {}) {
  store = {
    authorityInfoRpc: vi.fn().mockResolvedValue({ authorityVersion: 1 }),
    consumeCodeRpc: mocks.consumeCodeRpc,
    registerIssuedTokensRpc: mocks.registerIssuedTokensRpc,
    registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'registered' }),
    settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'settled' }),
    abandonIssuedTokensRpc: vi
      .fn()
      .mockResolvedValue({ v: 1, result: 'held', pending: 2, settled: 0 }),
    ...overrides,
  };
  return environment({
    AUTH_CODE_STORE: {
      idFromName: vi.fn(() => ({}) as never),
      get: vi.fn(() => store),
    } as never,
  });
}

describe('Admin Agent code grant, authority mode', () => {
  beforeEach(() => {
    resetDefaults();
  });

  it('consumes with a redemption id and registers through V2 with the agf_ owner', async () => {
    const response = await post('token', codeForm(), {}, authorityEnv());
    expect(response.status).toBe(200);
    const consume = callArg<{ redemptionId?: string; accessTokenJti: string }>(
      mocks.consumeCodeRpc,
      0
    );
    expect(consume.redemptionId).toMatch(/^[0-9a-f-]{36}$/u);
    const familyId = callArg<{ userId: string }>(mocks.createRefreshTokenFamily, 1).userId;
    expect(familyId).toMatch(/^agf_/u);
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      code: 'aac_valid-code',
      redemptionId: consume.redemptionId,
      accessTokenJti: consume.accessTokenJti,
      accessTokenExpiresAtMs: expect.any(Number) as unknown,
      refresh: { jti: 'rt_1_0_initial', owner: familyId, clientId: 'mcp-client' },
    });
    expect(mocks.registerIssuedTokensRpc).not.toHaveBeenCalled();
    // Not an account subject: no bound option, only the token family.
    expect(mocks.createAccessToken.mock.calls[0][5]).toEqual({
      tokenFamily: expect.anything() as unknown,
    });
  });

  it('a refused or failed V2 registration revokes the family and answers 503', async () => {
    for (const v2 of [
      vi.fn().mockResolvedValue({ v: 1, result: 'replayed' }),
      vi.fn().mockRejectedValue(new Error('storage down')),
    ]) {
      mocks.revokeFamilyRpc.mockClear();
      const response = await post(
        'token',
        codeForm(),
        {},
        authorityEnv({ registerIssuedTokensV2Rpc: v2 })
      );
      await expectError(response, 503, 'temporarily_unavailable');
      expect(mocks.revokeFamilyRpc).toHaveBeenCalledWith(
        expect.stringMatching(/^agf_/u),
        'initialization_failed'
      );
    }
  });

  it('a V2 failure abandons the JTIs and the agf_ owner to the store, with or without the rotator', async () => {
    for (const rotatorDown of [false, true]) {
      mocks.revokeFamilyRpc.mockReset();
      if (rotatorDown) mocks.revokeFamilyRpc.mockRejectedValue(new Error('rotator down'));
      const v2 = vi.fn().mockRejectedValue(new Error('storage down'));
      const response = await post(
        'token',
        codeForm(),
        {},
        authorityEnv({ registerIssuedTokensV2Rpc: v2 })
      );
      await expectError(response, 503, 'temporarily_unavailable');
      expect(mocks.revokeFamilyRpc).toHaveBeenCalledTimes(1);
      expect(v2).toHaveBeenCalledTimes(1);
      expect(store.abandonIssuedTokensRpc).toHaveBeenCalledWith(v2.mock.calls[0][0]);
      expect(store.abandonIssuedTokensRpc.mock.calls[0][0]).toMatchObject({
        refresh: { jti: 'rt_1_0_initial', owner: expect.stringMatching(/^agf_/u) as unknown },
      });
    }
    mocks.revokeFamilyRpc.mockReset();
    mocks.revokeFamilyRpc.mockResolvedValue(undefined);
  });

  it('a registered code whose family cannot be finalized is still abandoned (registration holds nothing)', async () => {
    mocks.finalizeTokenFamily.mockResolvedValueOnce(false);
    const response = await post('token', codeForm(), {}, authorityEnv());
    await expectError(response, 503, 'temporarily_unavailable');
    expect(store.registerIssuedTokensV2Rpc).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('a replayed V2 registration is abandoned too (idempotent at the store)', async () => {
    const v2 = vi.fn().mockResolvedValue({ v: 1, result: 'replayed' });
    const response = await post(
      'token',
      codeForm(),
      {},
      authorityEnv({ registerIssuedTokensV2Rpc: v2 })
    );
    await expectError(response, 503, 'temporarily_unavailable');
    expect(v2).toHaveBeenCalledTimes(1);
    expect(store.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('family creation failing: access only to the store, the same 503', async () => {
    mocks.createRefreshTokenFamily.mockRejectedValueOnce(new Error('rotator down'));
    const response = await post('token', codeForm(), {}, authorityEnv());
    await expectError(response, 503, 'temporarily_unavailable');
    const abandoned = store.abandonIssuedTokensRpc.mock.calls[0][0] as Record<string, unknown>;
    expect(abandoned).toMatchObject({ code: 'aac_valid-code', tenantId: 'tenant-1' });
    expect(abandoned).not.toHaveProperty('refresh');
    expect(mocks.revokeFamilyRpc).not.toHaveBeenCalled();
  });

  it('a thrown error after the family is finalized: abandoned with the family, error propagates', async () => {
    mocks.writeAudit.mockRejectedValueOnce(new Error('audit down'));
    // The app's error handler answers 500; the handler itself threw.
    const response = await post('token', codeForm(), {}, authorityEnv());
    expect(response.status).toBe(500);
    expect(mocks.revokeFamilyRpc).toHaveBeenCalledWith(
      expect.stringMatching(/^agf_/u),
      'issuance_failed'
    );
    expect(store.abandonIssuedTokensRpc.mock.calls[0][0]).toMatchObject({
      refresh: { jti: 'rt_1_0_initial', owner: expect.stringMatching(/^agf_/u) as unknown },
    });
  });

  it('a successful response never abandons', async () => {
    const response = await post('token', codeForm(), {}, authorityEnv());
    expect(response.status).toBe(200);
    expect(store.abandonIssuedTokensRpc).not.toHaveBeenCalled();
    expect(mocks.revokeFamilyRpc).not.toHaveBeenCalled();
  });

  it('falls back to the old registration when V2 is unsupported', async () => {
    const response = await post(
      'token',
      codeForm(),
      {},
      authorityEnv({
        registerIssuedTokensV2Rpc: vi
          .fn()
          .mockRejectedValue(
            new Error('The RPC receiver does not implement the method "registerIssuedTokensV2Rpc".')
          ),
      })
    );
    expect(response.status).toBe(200);
    expect(mocks.registerIssuedTokensRpc).toHaveBeenCalledWith(
      'aac_valid-code',
      expect.any(String),
      'rt_1_0_initial'
    );
  });

  it('keeps the immediate replay revocations, then settles through the store', async () => {
    mocks.consumeCodeRpc.mockResolvedValue(
      codeData({ replayAttack: { accessTokenJti: 'at-old', refreshTokenJti: 'rt-old' } })
    );
    const response = await post('token', codeForm(), {}, authorityEnv());
    await expectError(response, 400, 'invalid_grant', 'Authorization code replay detected');
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-old',
      expect.any(Number),
      'Admin Agent authorization code replay',
      'tenant-1'
    );
    expect(mocks.revokeByJtiRpc).toHaveBeenCalledWith(
      'rt-old',
      'Admin Agent authorization code replay'
    );
    expect(store.settleRpc).toHaveBeenCalledWith({ tenantId: 'tenant-1', code: 'aac_valid-code' });

    const unsettled = await post(
      'token',
      codeForm(),
      {},
      authorityEnv({ settleRpc: vi.fn().mockRejectedValue(new Error('storage down')) })
    );
    await expectError(unsettled, 503, 'temporarily_unavailable');
  });

  it('answers 503 when the authority cannot be read, without consuming', async () => {
    const response = await post(
      'token',
      codeForm(),
      {},
      authorityEnv({ authorityInfoRpc: vi.fn().mockRejectedValue(new Error('network')) })
    );
    await expectError(response, 503, 'temporarily_unavailable');
    expect(mocks.consumeCodeRpc).not.toHaveBeenCalled();
  });
});
