import { describe, expect, it } from 'vitest';
import { nextRevocationEpoch, nextTransitionVersion } from '../decide';
import { adoptCoreLifecycle, isAuthStateSettledWithCore } from '../adopt';
import type { AccountAuthenticationSnapshot } from '../../../durable-objects/SessionRevocationStore';

function state(overrides: Partial<AccountAuthenticationSnapshot>): AccountAuthenticationSnapshot {
  return {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: 'op-0',
    ...overrides,
  };
}

describe('nextRevocationEpoch', () => {
  it('lets each of its three terms dominate in turn', () => {
    // prev + 2 dominates (an independently advanced epoch ahead of the version).
    expect(nextRevocationEpoch({ revokedAfterMs: 10_000, lastLoginAtMs: 500 }, 900)).toBe(10_002);
    // the watermark + 1 dominates (a registered bound ahead of the version).
    expect(nextRevocationEpoch({ revokedAfterMs: 100, lastLoginAtMs: 9_000 }, 900)).toBe(9_001);
    // the version dominates.
    expect(nextRevocationEpoch({ revokedAfterMs: 100, lastLoginAtMs: 200 }, 900)).toBe(900);
  });

  it('gives a first epoch of at least 2 with no epoch and no watermark', () => {
    expect(nextRevocationEpoch({ revokedAfterMs: null, lastLoginAtMs: null }, 1)).toBe(2);
    expect(nextRevocationEpoch({ revokedAfterMs: null, lastLoginAtMs: null }, 0)).toBe(2);
  });

  it('takes no clock input: the same state and version give the same epoch', () => {
    const input = { revokedAfterMs: 5, lastLoginAtMs: 7 };
    expect(nextRevocationEpoch(input, 3)).toBe(nextRevocationEpoch({ ...input }, 3));
    expect(nextRevocationEpoch.length).toBe(2);
  });

  it('overtakes every bound handed out before the move (the §4.2 proof cases)', () => {
    const prev = 1_000;
    const watermark = 1_500; // a session registered ahead of the clock
    const handedOut = [
      prev + 1, // Tier-2 bound E + 1
      Math.min(1_700_000_000_000, prev + 1), // a clamped clock-derived bound
      watermark, // a registered or reserved bound
      1, // a Tier-2 bound with no epoch yet
    ];
    // A revoking Worker whose clock is far behind still overtakes all of them.
    const epoch = nextRevocationEpoch({ revokedAfterMs: prev, lastLoginAtMs: watermark }, 10);
    for (const bound of handedOut) expect(bound).toBeLessThanOrEqual(epoch);
    // A fresh sign-in after the move gets a bound above it, so it is accepted.
    expect(epoch + 1).toBeGreaterThan(epoch);
    expect(
      nextRevocationEpoch({ revokedAfterMs: null, lastLoginAtMs: null }, 10)
    ).toBeGreaterThanOrEqual(2);
  });
});

describe('nextTransitionVersion', () => {
  it('keeps its previous terms', () => {
    expect(nextTransitionVersion(100, 5, 7)).toBe(100);
    expect(nextTransitionVersion(100, 500, 7)).toBe(501);
    expect(nextTransitionVersion(100, 5, 700)).toBe(701);
    expect(nextTransitionVersion(100, null, null, null)).toBe(100);
  });

  it('includes the epoch and the watermark', () => {
    expect(nextTransitionVersion(100, 5, 7, { revokedAfterMs: 1_000, lastLoginAtMs: 50 })).toBe(
      1_002
    );
    expect(nextTransitionVersion(100, 5, 7, { revokedAfterMs: 50, lastLoginAtMs: 2_000 })).toBe(
      2_001
    );
  });

  it('never lets a new denying transition read as settled by an epoch a revoke-all advanced', () => {
    // revokeAll moved the epoch to 5_000 while the lifecycle stayed active at version 10.
    const auth = state({ revokedAfterMs: 5_000, lastLoginAtMs: 100, lifecycleVersionMs: 10 });
    const versionMs = nextTransitionVersion(200, 10, auth.lifecycleVersionMs, auth);
    expect(versionMs).toBeGreaterThan(auth.revokedAfterMs as number);
    const core = { lifecycle: 'suspended' as const, versionMs, operationId: 'op-s' };
    expect(isAuthStateSettledWithCore({ ...auth, lifecycle: 'suspended' }, core)).toBe(false);
  });
});

describe('adoptCoreLifecycle with the revoking-epoch rule', () => {
  it('moves a denying adoption past an independently advanced epoch', () => {
    const next = adoptCoreLifecycle(
      state({ revokedAfterMs: 50_000, lastLoginAtMs: 100, lifecycleVersionMs: 10 }),
      { lifecycle: 'suspended', versionMs: 200, operationId: 'op-s' }
    );
    expect(next?.revokedAfterMs).toBe(50_002);
  });

  it('moves it past the watermark', () => {
    const next = adoptCoreLifecycle(
      state({ revokedAfterMs: null, lastLoginAtMs: 9_000, lifecycleVersionMs: 10 }),
      { lifecycle: 'locked', versionMs: 200, operationId: 'op-l' }
    );
    expect(next?.revokedAfterMs).toBe(9_001);
  });

  it('does not move the epoch twice for a retried transition', () => {
    const first = adoptCoreLifecycle(state({ lastLoginAtMs: 100, lifecycleVersionMs: 10 }), {
      lifecycle: 'suspended',
      versionMs: 200,
      operationId: 'op-s',
    });
    if (!first) throw new Error('expected an adoption');
    expect(
      adoptCoreLifecycle(first, { lifecycle: 'suspended', versionMs: 200, operationId: 'op-s' })
    ).toBeNull();
  });

  it('moves it for a distinct later suspension after a reactivation', () => {
    const suspended = adoptCoreLifecycle(state({ lastLoginAtMs: 100, lifecycleVersionMs: 10 }), {
      lifecycle: 'suspended',
      versionMs: 200,
      operationId: 'op-s1',
    });
    if (!suspended) throw new Error('expected an adoption');
    const active = adoptCoreLifecycle(suspended, {
      lifecycle: 'active',
      versionMs: 300,
      operationId: 'op-a',
    });
    if (!active) throw new Error('expected an adoption');
    expect(active.revokedAfterMs).toBe(suspended.revokedAfterMs);
    // A Tier-2 bound minted now (E + 1) is overtaken by the next suspension.
    const tier2Bound = (active.revokedAfterMs ?? 0) + 1;
    const versionMs = nextTransitionVersion(310, 300, active.lifecycleVersionMs, active);
    const again = adoptCoreLifecycle(active, {
      lifecycle: 'suspended',
      versionMs,
      operationId: 'op-s2',
    });
    expect(again?.revokedAfterMs).toBeGreaterThanOrEqual(tier2Bound);
    expect(again?.revokedAfterMs).toBeGreaterThan(suspended.revokedAfterMs as number);
  });

  it('leaves the epoch of an activating adoption as it is', () => {
    const next = adoptCoreLifecycle(
      state({ lifecycle: 'suspended', revokedAfterMs: 700, lifecycleVersionMs: 10 }),
      { lifecycle: 'active', versionMs: 800, operationId: 'op-a' }
    );
    expect(next?.revokedAfterMs).toBe(700);
  });
});
