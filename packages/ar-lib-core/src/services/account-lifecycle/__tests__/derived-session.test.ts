/**
 * PR A0 step 9, store side of the Tier-1 producers and session creators: reserveGrantBound (M19),
 * createDerivedSession against a real SessionStore and SessionRevocationStore (M23, M24, M26 at the
 * store boundary, the same-second and epoch-ahead cases), and against an old SessionStore (M27).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../types/env';
import { SessionRevocationStore } from '../../../durable-objects/SessionRevocationStore';
import { SessionStore } from '../../../durable-objects/SessionStore';
import { nextTransitionVersion } from '../decide';
import { createDerivedSession, type DerivedSessionStore } from '../derived-session';
import { reserveGrantBound, tier2CodeBound } from '../producer-bound';
import type { AccountLifecycleGateReader } from '../gate-reader';

const gate = vi.hoisted(() => ({ read: vi.fn(), settle: vi.fn() }));
vi.mock('../gate-reader', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCoreAccountLifecycleGateReader: () => gate,
}));

class MemoryState {
  readonly data = new Map<string, unknown>();
  id = { toString: () => 'memory' } as DurableObjectId;
  readonly storage = {
    get: async <T>(key: string): Promise<T | undefined> =>
      structuredClone(this.data.get(key)) as T | undefined,
    put: async (key: string | Record<string, unknown>, value?: unknown): Promise<void> => {
      if (typeof key === 'string') this.data.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) this.data.set(k, structuredClone(v));
    },
    delete: async (key: string | string[]): Promise<boolean | number> => {
      if (Array.isArray(key)) {
        let deleted = 0;
        for (const item of key) deleted += this.data.delete(item) ? 1 : 0;
        return deleted;
      }
      return this.data.delete(key);
    },
    list: async <T>(options?: { prefix?: string }): Promise<Map<string, T>> =>
      new Map(
        [...this.data.entries()].filter(([key]) =>
          options?.prefix ? key.startsWith(options.prefix) : true
        ) as [string, T][]
      ),
    transaction: async <T>(closure: (txn: unknown) => Promise<T>): Promise<T> =>
      closure(this.storage),
    getAlarm: async () => null,
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
  waitUntil(): void {}
}

const T = 'tenant-a';
const U = 'user-a';
const A = `account:${U}`;
const NOW = 1_700_000_000_000;
const ACTIVE_CORE = {
  lifecycleState: 'active',
  subjectLifecycleState: 'active',
  directoryPublicationState: 'active',
};

describe('Tier-1 producers and derived sessions (A0 step 9)', () => {
  let revocation: SessionRevocationStore;
  /** What the SessionStore and the producers reach as the revocation store. */
  let revocationStub: Record<string, unknown>;
  let env: Env;
  let sessions: SessionStore;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    gate.read.mockReset().mockResolvedValue(ACTIVE_CORE);
    gate.settle.mockReset().mockResolvedValue(undefined);
    revocation = new SessionRevocationStore(
      new MemoryState() as unknown as DurableObjectState,
      {} as Env
    );
    revocationStub = revocation as unknown as Record<string, unknown>;
    env = {
      SESSION_REVOCATION_STORE: {
        idFromName: (name: string) => name,
        get: () => revocationStub,
      },
    } as unknown as Env;
    sessions = new SessionStore(new MemoryState() as unknown as DurableObjectState, env);
    await revocation.initializeAccountStateRpc(T, U, A, 'active', 1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** suspend → activate, versions chosen as the shared service chooses them on a clock `nowMs`. */
  const suspendThenActivate = async (nowMs: number, op: string) => {
    for (const lifecycle of ['suspended', 'active'] as const) {
      const current = await revocation.getAccountStateRpc(T, U, A);
      const version = nextTransitionVersion(nowMs, null, current.lifecycleVersionMs, current);
      await revocation.setAccountLifecycleRpc(
        T,
        U,
        A,
        lifecycle,
        version,
        `${op}-${lifecycle}`,
        lifecycle !== 'active'
      );
    }
    return (await revocation.getAccountStateRpc(T, U, A)).revokedAfterMs!;
  };

  const derive = (store: DerivedSessionStore, id: string, boundAtMs: number) =>
    createDerivedSession(store, {
      sessionId: id,
      userId: U,
      ttlSeconds: 3600,
      data: undefined,
      tenantId: T,
      boundAtMs,
      source: 'artifact',
    });

  describe('reserveGrantBound', () => {
    it('reserves on the authority (registered bound, raises the watermark)', async () => {
      await expect(
        reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW })
      ).resolves.toEqual({ outcome: 'bound', boundAtMs: NOW, source: 'reserved' });
      expect(await revocation.getLastLoginAtRpc(T, U, A)).toBe(NOW);
    });

    it('moves past an epoch ahead of the clock on a fresh proof', async () => {
      await revocation.revokeAllRpc(T, U, A, NOW + 60_000);
      const epoch = (await revocation.getAccountStateRpc(T, U, A)).revokedAfterMs!;
      await expect(
        reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW })
      ).resolves.toMatchObject({ outcome: 'bound', boundAtMs: epoch + 1 });
    });

    it('refuses an account that is not active', async () => {
      const current = await revocation.getAccountStateRpc(T, U, A);
      await revocation.setAccountLifecycleRpc(
        T,
        U,
        A,
        'suspended',
        nextTransitionVersion(NOW, null, current.lifecycleVersionMs, current),
        'op-suspend',
        true
      );
      await expect(
        reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW })
      ).resolves.toEqual({ outcome: 'deny', reason: 'account_not_active' });
    });

    it('answers unavailable on a transport failure, never a bound', async () => {
      revocationStub = {
        reserveGrantBoundRpc: vi.fn(async () => {
          throw new Error('Network connection lost.');
        }),
      };
      await expect(
        reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW })
      ).resolves.toEqual({ outcome: 'unavailable' });
    });

    describe('M19: an old SessionRevocationStore (reserveGrantBoundRpc missing)', () => {
      const admission = (epoch: number | null) => ({
        readAuthenticationState: vi.fn(async () => ({
          revokedAfterMs: epoch,
          lifecycle: 'active' as const,
        })),
        gate: { read: vi.fn(async () => ACTIVE_CORE) } as unknown as AccountLifecycleGateReader,
      });

      it.each([
        ['the runtime error for a missing RPC method', 'throws'],
        ['a store object without the method', 'absent'],
        ['an unversioned answer', 'unversioned'],
      ])(
        'falls back to the proof instant, clamped to the admitted epoch (%s)',
        async (_l, kind) => {
          revocationStub =
            kind === 'throws'
              ? {
                  reserveGrantBoundRpc: async () => {
                    throw new Error(
                      'The RPC receiver does not implement the method "reserveGrantBoundRpc".'
                    );
                  },
                }
              : kind === 'absent'
                ? {}
                : { reserveGrantBoundRpc: async () => ({ boundAtMs: NOW }) };
          await expect(
            reserveGrantBound(
              env,
              { tenantId: T, userId: U, provenAtMs: NOW },
              { admission: admission(NOW - 5_000) }
            )
          ).resolves.toEqual({ outcome: 'bound', boundAtMs: NOW - 4_999, source: 'proof_clamped' });
          // No epoch yet: the clamp is 1.
          await expect(
            reserveGrantBound(
              env,
              { tenantId: T, userId: U, provenAtMs: NOW },
              { admission: admission(null) }
            )
          ).resolves.toEqual({ outcome: 'bound', boundAtMs: 1, source: 'proof_clamped' });
        }
      );

      it('refuses a proof instant at or below an epoch ahead of the clock', async () => {
        revocationStub = {};
        await expect(
          reserveGrantBound(
            env,
            { tenantId: T, userId: U, provenAtMs: NOW },
            { admission: admission(NOW + 60_000) }
          )
        ).resolves.toEqual({ outcome: 'deny', reason: 'grant_revoked' });
      });
    });
  });

  describe('tier2CodeBound', () => {
    it('stores E + 1, 1 without an epoch, and tier2_unbounded on a read failure', async () => {
      const read = (value: number | null | Error) => ({
        readAuthenticationState: async () => {
          if (value instanceof Error) throw value;
          return { revokedAfterMs: value };
        },
      });
      await expect(
        tier2CodeBound(env, { tenantId: T, userId: U }, read(NOW + 60_000))
      ).resolves.toEqual({ kind: 'bound', ms: NOW + 60_001 });
      await expect(tier2CodeBound(env, { tenantId: T, userId: U }, read(null))).resolves.toEqual({
        kind: 'bound',
        ms: 1,
      });
      await expect(
        tier2CodeBound(env, { tenantId: T, userId: U }, read(new Error('down')))
      ).resolves.toEqual({ kind: 'tier2_unbounded' });
    });
  });

  describe('createDerivedSession on the real stores', () => {
    it('positive control: no transition, the session bound is the proof bound B, not now', async () => {
      const reserved = await reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW });
      const B = (reserved as { boundAtMs: number }).boundAtMs;
      vi.setSystemTime(NOW + 30_000);
      const outcome = await derive(sessions, '0_session_b', B);
      expect(outcome).toMatchObject({
        outcome: 'created',
        session: { revocationBoundAtMs: B, boundContract: 'v1' },
      });
    });

    it.each([
      ['an epoch at the wall clock', 0],
      ['an epoch ahead of the wall clock', 3_600_000],
    ])(
      'M24/M26: a bound B overtaken by suspend → activate (%s) refuses the derivation; nothing is stored',
      async (_label, ahead) => {
        const reserved = await reserveGrantBound(env, {
          tenantId: T,
          userId: U,
          provenAtMs: NOW,
        });
        const B = (reserved as { boundAtMs: number }).boundAtMs;
        const epoch = await suspendThenActivate(NOW + ahead, 'op');
        expect(epoch).toBeGreaterThanOrEqual(B);
        await expect(derive(sessions, '0_session_refused', B)).resolves.toEqual({
          outcome: 'refused',
          reason: 'grant_revoked',
        });
        await expect(sessions.getSessionRpc('0_session_refused')).resolves.toBeNull();
        expect(await revocation.listActiveSessionsRpc(T, U, A, Date.now())).toEqual([]);
      }
    );

    it('same second: suspend → activate, then a fresh proof in the same second derives a session', async () => {
      await suspendThenActivate(NOW, 'op');
      const reserved = await reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW });
      expect(reserved).toMatchObject({ outcome: 'bound', source: 'reserved' });
      const B = (reserved as { boundAtMs: number }).boundAtMs;
      await expect(derive(sessions, '0_session_same_second', B)).resolves.toMatchObject({
        outcome: 'created',
        session: { revocationBoundAtMs: B },
      });
    });

    it('an epoch ahead of the clock: a fresh proof derives a session whose bound is ahead of now', async () => {
      await revocation.revokeAllRpc(T, U, A, NOW + 3_600_000);
      const reserved = await reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW });
      const B = (reserved as { boundAtMs: number }).boundAtMs;
      expect(B).toBeGreaterThan(NOW + 3_600_000);
      await expect(derive(sessions, '0_session_ahead', B)).resolves.toMatchObject({
        outcome: 'created',
        session: { revocationBoundAtMs: B, createdAt: NOW, expiresAt: NOW + 3_600_000 },
      });
    });

    it('M23: an old SessionRevocationStore (mode ignored, max applied) after an epoch: compensated and refused', async () => {
      const reserved = await reserveGrantBound(env, { tenantId: T, userId: U, provenAtMs: NOW });
      const B = (reserved as { boundAtMs: number }).boundAtMs;
      await suspendThenActivate(NOW, 'op');
      // The pre-A0 registration: no mode argument, `max(requested, epoch + 1)`.
      const register = revocation.registerSessionRpc.bind(revocation);
      revocationStub = new Proxy(revocation as unknown as Record<string, unknown>, {
        get: (target, name) => {
          if (name === 'registerSessionRpc') {
            return (...args: Parameters<typeof register>) =>
              register(...(args.slice(0, 7) as Parameters<typeof register>));
          }
          const value: unknown = target[name as string];
          return typeof value === 'function'
            ? ((value as (...args: unknown[]) => unknown).bind(revocation) as unknown)
            : value;
        },
      });
      await expect(derive(sessions, '0_session_old_srs', B)).resolves.toEqual({
        outcome: 'refused',
        reason: 'grant_revoked',
      });
      expect(await revocation.listActiveSessionsRpc(T, U, A, Date.now())).toEqual([]);
      await expect(sessions.getSessionRpc('0_session_old_srs')).resolves.toBeNull();
    });
  });

  describe('M27: a new Worker against an old SessionStore', () => {
    /** A pre-A0 SessionStore: ignores the bound argument, registers at its own clock. */
    const oldSessionStore = () => {
      const invalidated: string[] = [];
      const store: DerivedSessionStore = {
        createSessionRpc: vi.fn(async (id: string, userId: string, ttl: number) => ({
          id,
          userId,
          accountId: `account:${userId}`,
          createdAt: Date.now(),
          expiresAt: Date.now() + ttl * 1000,
          revocationAuthority: 'user-session-do-v1',
          revocationBoundAtMs: Date.now(),
        })),
        invalidateSessionRpc: vi.fn(async (id: string) => {
          invalidated.push(id);
          return true;
        }),
      };
      return { store, invalidated };
    };

    it('withdraws the session and answers unavailable; nothing may be published', async () => {
      const { store, invalidated } = oldSessionStore();
      await expect(derive(store, '0_old_store', NOW - 10_000)).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'session_bound_contract_unsupported',
      });
      expect(invalidated).toEqual(['0_old_store']);
    });

    it('also withdraws when the contract is claimed but the bound differs', async () => {
      const store: DerivedSessionStore = {
        createSessionRpc: vi.fn(async (id: string) => ({
          id,
          revocationBoundAtMs: NOW + 1,
          boundContract: 'v1',
        })),
        invalidateSessionRpc: vi.fn(async () => true),
      };
      await expect(derive(store, '0_moved', NOW)).resolves.toMatchObject({
        outcome: 'unavailable',
      });
      expect(store.invalidateSessionRpc).toHaveBeenCalledWith('0_moved');
    });

    it('maps the account gate to account_not_active and passes other errors through', async () => {
      const denied: DerivedSessionStore = {
        createSessionRpc: vi.fn(async () => {
          throw new Error('account_authentication_not_allowed');
        }),
        invalidateSessionRpc: vi.fn(),
      };
      await expect(derive(denied, '0_denied', NOW)).resolves.toEqual({
        outcome: 'refused',
        reason: 'account_not_active',
      });
      expect(denied.invalidateSessionRpc).not.toHaveBeenCalled();
      const broken: DerivedSessionStore = {
        createSessionRpc: vi.fn(async () => {
          throw new Error('session_storage_write_failed');
        }),
        invalidateSessionRpc: vi.fn(),
      };
      await expect(derive(broken, '0_broken', NOW)).rejects.toThrow('session_storage_write_failed');
    });
  });
});
