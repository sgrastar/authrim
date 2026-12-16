/**
 * SessionRevocationStore, PR A0: grant-bound reservation, exact-mode registration (expiry checked
 * separately from the bound) and the revoking-epoch rule (nextRevocationEpoch) in the lifecycle
 * apply and revoke-all, including the store-only part of M36 (clock skew, no epoch, clamped
 * unmarked sources, retry vs distinct, revoke-all after a bound ahead of wall time).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';
import { SessionRevocationStore } from '../SessionRevocationStore';
import { nextTransitionVersion } from '../../services/account-lifecycle/decide';
import { clampBound } from '../../services/account-lifecycle/mint-bound';

class MemoryState {
  readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async <T>(key: string): Promise<T | undefined> =>
      structuredClone(this.data.get(key)) as T | undefined,
    put: async (key: string, value: unknown): Promise<void> => {
      this.data.set(key, structuredClone(value));
    },
    delete: async (key: string | string[]): Promise<boolean | number> => {
      if (Array.isArray(key)) {
        let deleted = 0;
        for (const item of key) deleted += this.data.delete(item) ? 1 : 0;
        return deleted;
      }
      return this.data.delete(key);
    },
    list: async <T>(options?: {
      prefix?: string;
      limit?: number;
      startAfter?: string;
    }): Promise<Map<string, T>> =>
      new Map(
        [...this.data.entries()]
          .filter(([key]) => (options?.prefix ? key.startsWith(options.prefix) : true))
          .filter(([key]) => (options?.startAfter ? key > options.startAfter : true))
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .slice(0, options?.limit) as [string, T][]
      ),
    transaction: async <T>(closure: (txn: unknown) => Promise<T>): Promise<T> =>
      closure(this.storage),
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
}

const T = 'tenant-a';
const U = 'user-a';
const A = 'account:user-a';
const NOW = 1_700_000_000_000;

describe('SessionRevocationStore grant bounds (A0)', () => {
  let state: MemoryState;
  let store: SessionRevocationStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    state = new MemoryState();
    store = new SessionRevocationStore(state as unknown as DurableObjectState, {} as Env);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const initialize = () => store.initializeAccountStateRpc(T, U, A, 'active', 1_000);
  const epoch = async () => (await store.getAccountStateRpc(T, U, A)).revokedAfterMs;
  const watermark = () => store.getLastLoginAtRpc(T, U, A);
  /** A transition chosen as the shared service chooses it, on a Worker whose clock is `nowMs`. */
  const transition = async (
    lifecycle: 'suspended' | 'active' | 'locked',
    operationId: string,
    nowMs: number
  ) => {
    const current = await store.getAccountStateRpc(T, U, A);
    const version = nextTransitionVersion(nowMs, null, current.lifecycleVersionMs, current);
    return store.setAccountLifecycleRpc(
      T,
      U,
      A,
      lifecycle,
      version,
      operationId,
      lifecycle !== 'active'
    );
  };

  describe('reserveGrantBoundRpc', () => {
    it('reserves max(proof instant, epoch + 1), raises the watermark, and proves itself (v: 1)', async () => {
      await initialize();
      await expect(store.reserveGrantBoundRpc(T, U, A, NOW)).resolves.toEqual({
        v: 1,
        boundAtMs: NOW,
      });
      expect(await watermark()).toBe(NOW);
      // An epoch ahead of the proof instant: the bound moves past it (a fresh proof may).
      await store.revokeAllRpc(T, U, A, NOW + 60_000);
      const ahead = await epoch();
      await expect(store.reserveGrantBoundRpc(T, U, A, NOW)).resolves.toEqual({
        v: 1,
        boundAtMs: ahead! + 1,
      });
      expect(await watermark()).toBe(ahead! + 1);
    });

    it('refuses unless the account is active, and stores no session', async () => {
      await expect(store.reserveGrantBoundRpc(T, U, A, NOW)).rejects.toThrow(
        'account_auth_state_uninitialized'
      );
      await initialize();
      await transition('suspended', 'op-s', NOW);
      await expect(store.reserveGrantBoundRpc(T, U, A, NOW)).rejects.toThrow(
        'account_authentication_not_allowed'
      );
      expect([...state.data.keys()].filter((key) => key.startsWith('session-index:'))).toEqual([]);
      await expect(store.reserveGrantBoundRpc(T, U, A, 0)).rejects.toThrow(
        'grant_bound_reservation_timestamp_invalid'
      );
    });

    it('is overtaken by the next revoking move, even when reserved ahead of the transition version', async () => {
      await initialize();
      const { boundAtMs } = await store.reserveGrantBoundRpc(T, U, A, NOW + 30_000);
      // The suspending Worker's clock is behind the reservation.
      await store.setAccountLifecycleRpc(T, U, A, 'suspended', NOW, 'op-s', true);
      expect(await epoch()).toBeGreaterThanOrEqual(boundAtMs);
    });
  });

  describe('exact-mode registration', () => {
    const exact = { mode: 'exact' } as const;

    it('registers the requested bound unchanged, ahead of now and ahead of the expiry', async () => {
      await initialize();
      const expiresAt = NOW + 3_600_000;
      for (const [sessionId, bound] of [
        ['ahead-of-now', NOW + 60_000],
        ['ahead-of-expiry', expiresAt + 60_000],
      ] as const) {
        await expect(
          store.registerSessionRpc(T, U, A, bound, sessionId, expiresAt, undefined, exact)
        ).resolves.toEqual({ revokedAfterMs: null, revocationBoundAtMs: bound });
        const entry = state.data.get(`session-index:${sessionId}`) as Record<string, unknown>;
        // The index keeps the storage instant as the creation time; only the bound is exact.
        expect(entry).toMatchObject({
          createdAtMs: NOW,
          expiresAtMs: expiresAt,
          revocationBoundAtMs: bound,
        });
      }
      expect(await watermark()).toBe(expiresAt + 60_000);
    });

    it('checks the expiry against the storage instant, as an expiry refusal', async () => {
      await initialize();
      await expect(
        store.registerSessionRpc(T, U, A, NOW - 10_000, 's', NOW - 1, undefined, exact)
      ).rejects.toThrow('session_expiration_invalid');
      await expect(
        store.registerSessionRpc(T, U, A, NOW - 10_000, 's', NOW, undefined, exact)
      ).rejects.toThrow('session_expiration_invalid');
    });

    it('refuses a bound an epoch has reached (no max), leaving the watermark and index alone', async () => {
      await initialize();
      await store.revokeAllRpc(T, U, A, NOW + 5_000);
      const current = (await epoch())!;
      const before = await watermark();
      for (const bound of [current - 1, current]) {
        await expect(
          store.registerSessionRpc(T, U, A, bound, 's', NOW + 3_600_000, undefined, exact)
        ).rejects.toThrow('session_bound_refused');
      }
      expect(await watermark()).toBe(before);
      expect(state.data.has('session-index:s')).toBe(false);
      await expect(
        store.registerSessionRpc(T, U, A, current + 1, 's', NOW + 3_600_000, undefined, exact)
      ).resolves.toMatchObject({ revocationBoundAtMs: current + 1 });
    });

    it('keeps the default mode as today, and refuses an unknown mode', async () => {
      await initialize();
      await store.revokeAllRpc(T, U, A, NOW + 5_000);
      const current = (await epoch())!;
      await expect(
        store.registerSessionRpc(T, U, A, NOW, 'default', NOW + 3_600_000)
      ).resolves.toEqual({ revokedAfterMs: current, revocationBoundAtMs: current + 1 });
      await expect(
        store.registerSessionRpc(T, U, A, NOW, 'bad', NOW + 3_600_000, undefined, {
          mode: 'max',
        } as unknown as { mode: 'exact' })
      ).rejects.toThrow('session_registration_mode_invalid');
    });

    it('refuses an account that is not active', async () => {
      await initialize();
      await transition('locked', 'op-l', NOW);
      await expect(
        store.registerSessionRpc(T, U, A, NOW + 999_999, 's', NOW + 3_600_000, undefined, exact)
      ).rejects.toThrow('account_authentication_not_allowed');
    });
  });

  describe('revoking epoch (M36, store side)', () => {
    it.each([
      ['+5 s', 5_000],
      ['-5 s', -5_000],
    ])(
      'every bound handed out before a suspension is refused after it, minting clock %s',
      async (_label, skewMs) => {
        await initialize();
        // 1. An independently advanced epoch ahead of wall time.
        await store.revokeAllRpc(T, U, A, NOW + 120_000);
        const e = (await epoch())!;
        // 2. A Tier-2 bound: epoch-relative, no clock term.
        const tier2 = e + 1;
        // 4. An unmarked source minted on the skewed clock, clamped at admission.
        const unmarkedIat = NOW + skewMs;
        const clamped = clampBound(unmarkedIat, e);
        // 5. A session registered (bound ahead of wall time).
        const session = await store.registerSessionRpc(
          T,
          U,
          A,
          NOW + skewMs,
          's1',
          NOW + 3_600_000
        );
        // 6. Suspend, chosen on the revoking Worker's unskewed clock.
        const suspended = await transition('suspended', 'op-s', NOW);
        const suspendedEpoch = (await epoch())!;
        for (const bound of [tier2, clamped, session.revocationBoundAtMs]) {
          expect(bound).toBeLessThanOrEqual(suspendedEpoch);
        }
        // A retry of the same suspension (same version and operation) leaves the epoch alone.
        await store.setAccountLifecycleRpc(
          T,
          U,
          A,
          'suspended',
          suspended.lifecycleVersionMs!,
          'op-s',
          true
        );
        expect(await epoch()).toBe(suspendedEpoch);
        await transition('active', 'op-a', NOW);
        // A fresh sign-in after activation is accepted (bound past the epoch).
        const fresh = await store.registerSessionRpc(T, U, A, NOW, 's2', NOW + 3_600_000);
        expect(fresh.revocationBoundAtMs).toBeGreaterThan(suspendedEpoch);
        // A distinct later suspension moves the epoch past everything handed out since.
        await transition('suspended', 'op-s2', NOW - 10_000);
        expect((await epoch())!).toBeGreaterThanOrEqual(fresh.revocationBoundAtMs);
        expect((await epoch())!).toBeGreaterThanOrEqual(suspendedEpoch + 2);
      }
    );

    it('with no epoch, a Tier-2 bound of 1 is refused after the first suspend → activate', async () => {
      await initialize();
      expect(await epoch()).toBeNull();
      await transition('suspended', 'op-s', NOW);
      await transition('active', 'op-a', NOW);
      expect((await epoch())!).toBeGreaterThanOrEqual(2);
    });

    it('a retried transition does not move the epoch; a distinct one does', async () => {
      await initialize();
      const current = await store.getAccountStateRpc(T, U, A);
      const version = nextTransitionVersion(NOW, null, current.lifecycleVersionMs, current);
      await store.setAccountLifecycleRpc(T, U, A, 'suspended', version, 'op-s', true);
      const first = await epoch();
      await store.setAccountLifecycleRpc(T, U, A, 'suspended', version, 'op-s', true);
      expect(await epoch()).toBe(first);
      await transition('locked', 'op-l', NOW);
      expect((await epoch())!).toBeGreaterThanOrEqual(first! + 2);
    });

    it('revoke-all ends a session registered ahead of wall time', async () => {
      await initialize();
      await store.registerSessionRpc(T, U, A, NOW + 60_000, 'ahead', NOW + 3_600_000);
      const result = await store.revokeAllEndingSessionsRpc(T, U, A, NOW, NOW);
      expect(result.revokedAfterMs).toBe(NOW + 60_001);
      expect(result.endedSessions.map((entry) => entry.sessionId)).toEqual(['ahead']);
    });
  });
});
