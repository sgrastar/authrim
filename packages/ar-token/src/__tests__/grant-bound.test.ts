/**
 * PR A0: the pure classifications of src/grant-bound.ts (code and family bound plans) and the
 * capability rules of the code authority client.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  codeBoundPlan,
  familyBoundPlan,
  handOffCodeObligations,
  persistLegacyFamilyClamp,
  readCodeAuthorityMode,
  registerCodeTokens,
  revokeExactRefreshFamily,
  settleCode,
} from '../grant-bound';

const NOT_IMPLEMENTED = new Error('The RPC receiver does not implement the method "x".');

describe('codeBoundPlan', () => {
  it.each([
    [
      { bound: { kind: 'bound', ms: 9, source: 'supplied' } },
      { kind: 'admit', boundMs: 9, clamp: false },
    ],
    [
      { bound: { kind: 'bound', ms: 9, source: 'store_assigned' } },
      { kind: 'admit', boundMs: 9, clamp: false },
    ],
    [{ bound: { kind: 'unbounded', source: 'tier2_unbounded' } }, { kind: 'tier2' }],
    [{ bound: { kind: 'unbounded', source: 'store_unbounded' } }, { kind: 'tier2' }],
    [{ bound: { kind: 'unbounded', source: 'non_account' } }, { kind: 'non_account' }],
    // Pre-A0 (no echo, or an echo that proves nothing): the raw authTime, else createdAt.
    [
      { authTime: 2, createdAt: 5 },
      { kind: 'admit', boundMs: 2_000, clamp: true },
    ],
    [
      { bound: { kind: 'bound', ms: 0, source: 'supplied' }, createdAt: 5 },
      { kind: 'admit', boundMs: 5, clamp: true },
    ],
    [
      { authTime: 0, createdAt: 5 },
      { kind: 'admit', boundMs: 5, clamp: true },
    ],
    [{}, { kind: 'missing' }],
  ])('%j → %j', (consumed, plan) => {
    expect(codeBoundPlan(consumed)).toEqual(plan);
  });
});

describe('familyBoundPlan', () => {
  it.each([
    [
      { family_bound_source: 'supplied', family_revocation_bound_at_ms: 7 },
      { kind: 'bound', ms: 7 },
    ],
    [
      { family_bound_source: 'legacy_clamped', family_revocation_bound_at_ms: 7 },
      { kind: 'bound', ms: 7 },
    ],
    [
      { family_bound_source: 'store_unbounded', family_revocation_bound_at_ms: 'none' },
      { kind: 'tier2' },
    ],
    [
      { family_bound_source: 'non_account', family_revocation_bound_at_ms: 'none' },
      { kind: 'non_account' },
    ],
    [{ family_revocation_bound_at_ms: 'malformed' }, { kind: 'malformed' }],
    [
      { family_bound_source: 'supplied', family_revocation_bound_at_ms: 'none' },
      { kind: 'malformed' },
    ],
    [
      { family_revocation_bound_at_ms: 'none', family_created_at: 3 },
      { kind: 'legacy_created_at', createdAt: 3 },
    ],
    [{ family_revocation_bound_at_ms: 'none' }, { kind: 'd13' }],
    // A refresh store that predates A0 exposes no bound fields at all.
    [{}, { kind: 'd13' }],
  ])('%j → %j', (family, plan) => {
    expect(familyBoundPlan(family)).toEqual(plan);
  });
});

describe('code authority capability', () => {
  it('reads the mode: proven, unsupported, unversioned, failed', async () => {
    const info = (impl: () => Promise<unknown>) => ({ authorityInfoRpc: vi.fn(impl) });
    expect(await readCodeAuthorityMode(info(async () => ({ authorityVersion: 1 })))).toBe(
      'authority'
    );
    expect(await readCodeAuthorityMode({})).toBe('legacy');
    expect(await readCodeAuthorityMode(info(async () => ({ authorityVersion: 2 })))).toBe('legacy');
    expect(
      await readCodeAuthorityMode(
        info(async () => {
          throw NOT_IMPLEMENTED;
        })
      )
    ).toBe('legacy');
    expect(
      await readCodeAuthorityMode(
        info(async () => {
          throw new Error('network');
        })
      )
    ).toBe('unavailable');
  });

  it('settles only on a versioned answer', async () => {
    const input = { tenantId: 't', code: 'c' };
    expect(await settleCode({ settleRpc: async () => ({ v: 1, result: 'pending' }) }, input)).toBe(
      'pending'
    );
    expect(await settleCode({ settleRpc: async () => ({ result: 'settled' }) }, input)).toBe(
      'unavailable'
    );
    expect(await settleCode({}, input)).toBe('unavailable');
  });

  it('legacy mode never calls V2; an old RPC error is `failed` (the legacy 500)', async () => {
    const v2 = vi.fn();
    const input = {
      tenantId: 't',
      code: 'c',
      redemptionId: 'r',
      accessTokenJti: 'a',
      accessTokenExpiresAtMs: 1,
    };
    expect(
      await registerCodeTokens(
        { registerIssuedTokensV2Rpc: v2, registerIssuedTokensRpc: async () => true },
        'legacy',
        input
      )
    ).toBe('registered');
    expect(v2).not.toHaveBeenCalled();
    expect(
      await registerCodeTokens(
        {
          registerIssuedTokensRpc: async () => {
            throw new Error('down');
          },
        },
        'legacy',
        input
      )
    ).toBe('failed');
  });
});

/**
 * A Durable Object stub as workerd hands it out: every property, and every property of a property
 * (`stub.method.bind`, `.call`, `.apply`), is a remote callable. Calling a method the object does
 * not implement rejects with workerd's exact message. `transport` fails every call as a broken
 * connection would.
 */
function stubDouble(
  methods: Record<string, (...args: unknown[]) => Promise<unknown>>,
  options: { transport?: boolean } = {}
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const remote = (name: string): ((...args: unknown[]) => Promise<unknown>) =>
    new Proxy(() => undefined, {
      get: (_target, prop) => (typeof prop === 'string' ? remote(prop) : undefined),
      apply: (_target, _this, args: unknown[]) => {
        if (options.transport) return Promise.reject(new Error('Network connection lost.'));
        const method = methods[name];
        return method
          ? method(...args)
          : Promise.reject(new Error(`The RPC receiver does not implement the method "${name}".`));
      },
    }) as unknown as (...args: unknown[]) => Promise<unknown>;
  const target: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  return new Proxy(target, {
    get: (_target, prop) => (typeof prop === 'string' ? remote(prop) : undefined),
  });
}

describe('capability helpers against a workerd-like stub double', () => {
  const input = {
    tenantId: 't',
    code: 'c',
    redemptionId: 'r',
    accessTokenJti: 'a',
    accessTokenExpiresAtMs: 1,
    refresh: { jti: 'rt', owner: 'u', clientId: 'cl' },
  };

  it('the double refuses `bind` as a remote method, on the stub and on a method', async () => {
    const stub = stubDouble({ authorityInfoRpc: async () => ({ authorityVersion: 1 }) });
    await expect(stub.bind()).rejects.toThrow(
      'The RPC receiver does not implement the method "bind".'
    );
    const method = stub.authorityInfoRpc as unknown as { bind: (t: unknown) => Promise<unknown> };
    await expect(method.bind(stub)).rejects.toThrow(
      'The RPC receiver does not implement the method "bind".'
    );
  });

  it('new store: authority mode, V2 registration, settlement', async () => {
    const v2 = vi.fn(async () => ({ v: 1, result: 'registered' }));
    const old = vi.fn(async () => true);
    const store = stubDouble({
      authorityInfoRpc: async () => ({ authorityVersion: 1 }),
      registerIssuedTokensV2Rpc: v2,
      registerIssuedTokensRpc: old,
      settleRpc: async () => ({ v: 1, result: 'settled' }),
    });
    expect(await readCodeAuthorityMode(store)).toBe('authority');
    expect(await registerCodeTokens(store, 'authority', input)).toBe('registered');
    expect(v2).toHaveBeenCalledWith(input);
    expect(old).not.toHaveBeenCalled();
    expect(await settleCode(store, { tenantId: 't', code: 'c' })).toBe('settled');
  });

  it('old store: legacy mode, falls back to the old registration, settlement unavailable', async () => {
    const old = vi.fn(async () => true);
    const store = stubDouble({ registerIssuedTokensRpc: old });
    expect(await readCodeAuthorityMode(store)).toBe('legacy');
    expect(await registerCodeTokens(store, 'legacy', input)).toBe('registered');
    // An authority-mode caller against an object without V2 still reaches the old RPC.
    expect(await registerCodeTokens(store, 'authority', input)).toBe('registered');
    expect(old).toHaveBeenCalledWith('c', 'a', 'rt');
    expect(await settleCode(store, { tenantId: 't', code: 'c' })).toBe('unavailable');
  });

  it('transport failure: never legacy, never registered', async () => {
    const store = stubDouble({}, { transport: true });
    expect(await readCodeAuthorityMode(store)).toBe('unavailable');
    expect(await registerCodeTokens(store, 'authority', input)).toBe('unavailable');
    expect(await registerCodeTokens(store, 'legacy', input)).toBe('failed');
    expect(await settleCode(store, { tenantId: 't', code: 'c' })).toBe('unavailable');
  });

  describe('persistLegacyFamilyClamp', () => {
    const clampInput = {
      tenantId: 't',
      clientId: 'cl',
      userId: 'u',
      lastJti: 'rt_1',
      version: 1,
      boundMs: 5,
    };
    const envWith = (stub: unknown) =>
      ({
        REFRESH_TOKEN_ROTATOR: { idFromName: (name: string) => name, get: () => stub },
      }) as unknown as Parameters<typeof persistLegacyFamilyClamp>[0];

    it('new rotator: clamped', async () => {
      const clamp = vi.fn(async () => ({ v: 1, outcome: 'clamped', bound: { ms: 5 } }));
      const stub = stubDouble({ clampLegacyFamilyBoundRpc: clamp });
      expect(await persistLegacyFamilyClamp(envWith(stub), clampInput)).toEqual({
        kind: 'clamped',
        ms: 5,
      });
      expect(clamp).toHaveBeenCalledWith({ userId: 'u', lastJti: 'rt_1', version: 1, boundMs: 5 });
    });

    it('old rotator: unsupported', async () => {
      expect(await persistLegacyFamilyClamp(envWith(stubDouble({})), clampInput)).toEqual({
        kind: 'unsupported',
      });
    });

    it('transport failure: unavailable', async () => {
      expect(
        await persistLegacyFamilyClamp(envWith(stubDouble({}, { transport: true })), clampInput)
      ).toEqual({ kind: 'unavailable' });
    });
  });
});

describe('handOffCodeObligations against a workerd-like stub double', () => {
  const input = {
    tenantId: 't',
    code: 'c',
    redemptionId: 'r',
    accessTokenJti: 'a',
    accessTokenExpiresAtMs: 1,
    refresh: { jti: 'rt', owner: 'u', clientId: 'cl' },
  };

  it('held only when every presented token is pending or settled at the store', async () => {
    const abandon = vi.fn(async () => ({ v: 1, result: 'held', pending: 2, settled: 0 }));
    expect(
      await handOffCodeObligations(stubDouble({ abandonIssuedTokensRpc: abandon }), input)
    ).toBe('held');
    expect(abandon).toHaveBeenCalledWith(input);
    expect(
      await handOffCodeObligations(
        stubDouble({
          abandonIssuedTokensRpc: async () => ({ v: 1, result: 'held', pending: 0, settled: 2 }),
        }),
        input
      )
    ).toBe('held');
  });

  it.each([
    ['an invalid answer', { v: 1, result: 'invalid', pending: 0, settled: 0 }],
    ['a short count', { v: 1, result: 'held', pending: 1, settled: 0 }],
    ['an unversioned answer', { result: 'held', pending: 2, settled: 0 }],
  ])('not held on %s', async (_label, answer) => {
    expect(
      await handOffCodeObligations(
        stubDouble({ abandonIssuedTokensRpc: async () => answer }),
        input
      )
    ).toBe('not_held');
  });

  it('a registration is never a hand-off; an old store or a transport failure is not held', async () => {
    const v2 = vi.fn(async () => ({ v: 1, result: 'registered' }));
    expect(await handOffCodeObligations(stubDouble({ registerIssuedTokensV2Rpc: v2 }), input)).toBe(
      'not_held'
    );
    expect(v2).not.toHaveBeenCalled();
    expect(await handOffCodeObligations(stubDouble({}, { transport: true }), input)).toBe(
      'not_held'
    );
  });
});

describe('revokeExactRefreshFamily against a workerd-like stub double', () => {
  const envWith = (stub: unknown) =>
    ({
      REFRESH_TOKEN_ROTATOR: { idFromName: (name: string) => name, get: () => stub },
    }) as unknown as Parameters<typeof revokeExactRefreshFamily>[0];
  const base = {
    tenantId: 't',
    clientId: 'cl',
    userId: 'u',
    locatorJti: 'rt_1',
    reason: 'grant_revoked',
  };

  it('A0 rotator: the current-token form decides', async () => {
    const ifCurrent = vi.fn(async () => ({ v: 1, outcome: 'not_current' }));
    const firstJti = vi.fn(async () => true);
    const stub = stubDouble({
      revokeFamilyIfCurrentRpc: ifCurrent,
      revokeFamilyIfFirstJtiRpc: firstJti,
    });
    expect(
      await revokeExactRefreshFamily(envWith(stub), {
        ...base,
        current: { lastJti: 'rt_1', version: 2 },
        firstJti: 'rt_0',
      })
    ).toBe('not_current');
    expect(ifCurrent).toHaveBeenCalledWith('u', 'rt_1', 2, 'grant_revoked');
    expect(firstJti).not.toHaveBeenCalled();
  });

  it('old rotator: A cleanup by first JTI leaves the family B issued since', async () => {
    const families = new Map([['u', 'rt_b']]);
    const revokeByUser = vi.fn(async () => undefined);
    const stub = stubDouble({
      revokeFamilyIfFirstJtiRpc: async (...args: unknown[]) => {
        const [userId, first] = args as [string, string];
        if (families.get(userId) !== first) return false;
        families.delete(userId);
        return true;
      },
      revokeFamilyRpc: revokeByUser,
    });
    expect(
      await revokeExactRefreshFamily(envWith(stub), {
        ...base,
        current: { lastJti: 'rt_a2', version: 2 },
        firstJti: 'rt_a',
      })
    ).toBe('absent');
    expect(families.get('u')).toBe('rt_b');
    expect(await revokeExactRefreshFamily(envWith(stub), { ...base, firstJti: 'rt_b' })).toBe(
      'revoked'
    );
    expect(families.has('u')).toBe(false);
    expect(revokeByUser).not.toHaveBeenCalled();
  });

  it('old rotator without a first JTI: skipped, never by user', async () => {
    const revokeByUser = vi.fn(async () => undefined);
    expect(
      await revokeExactRefreshFamily(envWith(stubDouble({ revokeFamilyRpc: revokeByUser })), {
        ...base,
        current: { lastJti: 'rt_1', version: 1 },
      })
    ).toBe('skipped');
    expect(revokeByUser).not.toHaveBeenCalled();
  });

  it('a transport failure throws', async () => {
    await expect(
      revokeExactRefreshFamily(envWith(stubDouble({}, { transport: true })), {
        ...base,
        current: { lastJti: 'rt_1', version: 1 },
        firstJti: 'rt_0',
      })
    ).rejects.toThrow('refresh_token_family_revocation_failed');
  });
});
