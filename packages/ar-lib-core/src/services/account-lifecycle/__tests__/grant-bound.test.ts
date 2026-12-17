import { describe, expect, it, vi } from 'vitest';
import { tier2BoundMs } from '../tier2-bound';
import { clampBound, mintBoundOptions } from '../mint-bound';
import { nextRevocationEpoch } from '../decide';
import type { Env } from '../../../types/env';

const env = {} as Pick<Env, 'SESSION_REVOCATION_STORE' | 'AUTH_RUNTIME_PORTS'>;
const who = { tenantId: 'tenant-a', userId: 'user-1' };

describe('tier2BoundMs', () => {
  it('is E + 1 for an epoch ahead of wall time, with no clock term', async () => {
    const ahead = Date.now() + 3_600_000;
    const read = vi.fn(async () => ({ revokedAfterMs: ahead }));
    await expect(tier2BoundMs(env, who, { readAuthenticationState: read })).resolves.toEqual({
      kind: 'bound',
      ms: ahead + 1,
    });
    expect(read).toHaveBeenCalledWith('tenant-a', 'user-1');
  });

  it('is 1 with no epoch (including an uninitialized state)', async () => {
    await expect(
      tier2BoundMs(env, who, { readAuthenticationState: async () => ({ revokedAfterMs: null }) })
    ).resolves.toEqual({ kind: 'bound', ms: 1 });
  });

  it('is unmarked on a read failure or an unusable epoch, and never throws', async () => {
    await expect(
      tier2BoundMs(env, who, {
        readAuthenticationState: async () => {
          throw new Error('session_revocation_store_unavailable');
        },
      })
    ).resolves.toEqual({ kind: 'unmarked' });
    for (const revokedAfterMs of [-1, 1.5, 'x', Number.MAX_SAFE_INTEGER]) {
      await expect(
        tier2BoundMs(env, who, {
          readAuthenticationState: async () => ({ revokedAfterMs: revokedAfterMs as number }),
        })
      ).resolves.toEqual({ kind: 'unmarked' });
    }
  });

  it('reads the authentication-state authority by default (not the Core gate reader)', async () => {
    const getAccountStateRpc = vi.fn(async () => ({
      revokedAfterMs: 500,
      lastLoginAtMs: 400,
      lifecycle: 'suspended',
      lifecycleVersionMs: 500,
      lifecycleOperationId: 'op',
    }));
    const doEnv = {
      SESSION_REVOCATION_STORE: {
        idFromName: (name: string) => name,
        get: () => ({ getAccountStateRpc }),
      },
    } as unknown as Pick<Env, 'SESSION_REVOCATION_STORE' | 'AUTH_RUNTIME_PORTS'>;
    // It refuses nothing: a suspended account still gets its read-only decision.
    await expect(tier2BoundMs(doEnv, who)).resolves.toEqual({ kind: 'bound', ms: 501 });
    expect(getAccountStateRpc).toHaveBeenCalledWith('tenant-a', 'user-1', 'account:user-1');
  });

  it('is overtaken by the next revoking move whatever the clocks', async () => {
    for (const epoch of [null, 10, Date.now() + 5_000]) {
      const decision = await tier2BoundMs(env, who, {
        readAuthenticationState: async () => ({ revokedAfterMs: epoch }),
      });
      if (decision.kind !== 'bound') throw new Error('expected a bound');
      // A revoking Worker 5 s behind still moves the epoch past the bound.
      const next = nextRevocationEpoch(
        { revokedAfterMs: epoch, lastLoginAtMs: null },
        Date.now() - 5_000
      );
      expect(decision.ms).toBeLessThanOrEqual(next);
    }
  });
});

describe('mintBoundOptions', () => {
  it('passes a bound, and gives nothing for unmarked and non-account decisions', () => {
    expect(mintBoundOptions({ kind: 'bound', ms: 1 })).toEqual({ grantBoundMs: 1 });
    expect(mintBoundOptions({ kind: 'unmarked' })).toEqual({});
    expect(mintBoundOptions({ kind: 'none_non_account' })).toEqual({});
  });

  it("never lets 'none' or a non-integer reach the signer", () => {
    expect(() => mintBoundOptions({ kind: 'bound', ms: 'none' as never })).toThrow(
      'grant_bound_invalid'
    );
    for (const ms of [0, -1, 1.5, Number.NaN]) {
      expect(() => mintBoundOptions({ kind: 'bound', ms })).toThrow('grant_bound_invalid');
    }
    expect(() => mintBoundOptions('none' as never)).toThrow('grant_bound_decision_invalid');
    expect(() => mintBoundOptions({ kind: 'other' } as never)).toThrow(
      'grant_bound_decision_invalid'
    );
  });
});

describe('clampBound', () => {
  it('carries min(b, E_admit + 1)', () => {
    expect(clampBound(1_700_000_005_000, 1_700_000_000_000)).toBe(1_700_000_000_001);
    expect(clampBound(1_700_000_005_000, null)).toBe(1);
    expect(clampBound(7, 100)).toBe(7);
    expect(clampBound(101, 100)).toBe(101);
  });

  it('keeps an admitted bound above the epoch and under the next revoking epoch', () => {
    const epoch = 1_000;
    const clamped = clampBound(9_999, epoch);
    expect(clamped).toBeGreaterThan(epoch);
    expect(clamped).toBeLessThan(
      nextRevocationEpoch({ revokedAfterMs: epoch, lastLoginAtMs: 0 }, 0)
    );
  });

  it('refuses invalid inputs', () => {
    expect(() => clampBound(0, 1)).toThrow('grant_bound_invalid');
    expect(() => clampBound(1.5, 1)).toThrow('grant_bound_invalid');
    expect(() => clampBound(5, -1)).toThrow('grant_bound_epoch_invalid');
    expect(() => clampBound(5, 1.5)).toThrow('grant_bound_epoch_invalid');
  });
});
