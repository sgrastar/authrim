/**
 * A0 step 15: consumers admit marked tokens only (§4.1 (a), §4.3), end to end over the real
 * pieces: the authentication-state authority (SessionRevocationStore, in memory), the Tier-2
 * bound, createAccessToken / verifyToken, the protected-resource check behind /userinfo
 * (introspectToken), the admission /introspect runs (admitPresentedAccessToken on the verified
 * header) and the Token Exchange source admission (admitExchangeSource).
 *
 * M14 (marked tokens at old consumers), M32 (Worker rollback: unmarked tokens at new consumers),
 * M36 (clock-skew overtaking, through the consumers). Only Core is a stand-in: it always answers
 * active, so every refusal below comes from the revocation epoch.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  SessionRevocationStore,
  admitPresentedAccessToken,
  presentedAccountFromUserId,
  createAccessToken,
  introspectToken,
  nextTransitionVersion,
  tier2BoundMs,
  verifiedProtectedHeader,
  verifyToken,
  type Env,
} from '@authrim/ar-lib-core';
import { admitExchangeSource, sourceTokenBoundPlan } from '../grant-bound';

const ISSUER = 'https://issuer.example.com';
const T = 'tenant-a';
const U = 'user-a';
const A = `account:${U}`;
const NOW = 1_800_000_000_000;

class MemoryState {
  readonly data = new Map<string, unknown>();
  readonly storage = {
    get: async <V>(key: string): Promise<V | undefined> =>
      structuredClone(this.data.get(key)) as V | undefined,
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
    list: async <V>(options?: {
      prefix?: string;
      limit?: number;
      startAfter?: string;
    }): Promise<Map<string, V>> =>
      new Map(
        [...this.data.entries()]
          .filter(([key]) => (options?.prefix ? key.startsWith(options.prefix) : true))
          .filter(([key]) => (options?.startAfter ? key > options.startAfter : true))
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .slice(0, options?.limit) as [string, V][]
      ),
    transaction: async <V>(closure: (txn: unknown) => Promise<V>): Promise<V> =>
      closure(this.storage),
  };
  blockConcurrencyWhile<V>(callback: () => Promise<V>): Promise<V> {
    return callback();
  }
}

/** Core: the account is active (the epoch is what these tests are about). */
const activeCore = {
  query: async () => [],
  queryOne: async () => ({
    lifecycle_state: 'active',
    directory_publication_state: 'active',
    subject_lifecycle_state: 'active',
  }),
  execute: async () => {
    throw new Error('read only');
  },
  transaction: async () => {
    throw new Error('read only');
  },
  batch: async () => {
    throw new Error('read only');
  },
  isHealthy: async () => true,
  getType: () => 'sqlite',
  close: async () => undefined,
};

let privateKey: CryptoKey;
let publicKey: CryptoKey;
let publicJwkJson: string;

beforeAll(async () => {
  ({ privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true }));
  publicJwkJson = JSON.stringify(await exportJWK(publicKey));
});

let state: MemoryState;
let store: SessionRevocationStore;
let stateReads: MockInstance;
let storeReachable: boolean;
let env: Env;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  state = new MemoryState();
  store = new SessionRevocationStore(state as unknown as DurableObjectState, {} as Env);
  stateReads = vi.spyOn(store, 'getAccountStateRpc');
  storeReachable = true;
  const kv = {
    get: async () => null,
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [], list_complete: true }),
  };
  env = {
    ISSUER_URL: ISSUER,
    PUBLIC_JWK_JSON: publicJwkJson,
    KEY_ID: 'k',
    REVOKED_TOKENS: kv,
    NONCE_STORE: kv,
    SESSION_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => {
        if (!storeReachable) throw new Error('session revocation store unreachable');
        return store;
      },
    },
    RUNTIME_DATA_PORTS: { resolveAccountCoreForLifecycleGate: async () => activeCore },
  } as unknown as Env;
});

afterEach(() => {
  vi.useRealTimers();
});

const claims = { iss: ISSUER, aud: ISSUER, sub: U, client_id: 'app', scope: 'openid' };

/** Mints on a Worker whose clock is `clockMs`. */
async function mint(clockMs: number, grantBoundMs?: number): Promise<string> {
  vi.setSystemTime(clockMs);
  try {
    return (
      await createAccessToken(
        claims,
        privateKey,
        'k',
        3600,
        undefined,
        grantBoundMs === undefined ? {} : { grantBoundMs }
      )
    ).token;
  } finally {
    vi.setSystemTime(NOW);
  }
}

/** The protected-resource check behind /userinfo (introspectTokenFromContext). */
async function atUserinfo(token: string) {
  return introspectToken({
    method: 'GET',
    url: `${ISSUER}/userinfo`,
    headers: new Headers({ Authorization: `Bearer ${token}` }),
    env,
    tenantId: T,
  });
}

/** The admission /introspect runs, on the header and payload its verification parsed. */
async function atIntrospect(token: string) {
  const payload = await verifyToken(token, publicKey, ISSUER, { audience: ISSUER });
  return admitPresentedAccessToken(env, {
    tenantId: T,
    header: verifiedProtectedHeader(payload),
    payload,
    account: { kind: 'user', userId: U },
  });
}

/** A Token Exchange with this token as its subject: the bound its descendant would carry. */
async function exchangeFrom(token: string) {
  const payload = await verifyToken(token, publicKey, ISSUER, { audience: ISSUER });
  const header = verifiedProtectedHeader(payload)!;
  return admitExchangeSource(env, T, { kind: 'account', userId: U }, () =>
    sourceTokenBoundPlan(header, payload, { idToken: false })
  );
}

async function epoch(): Promise<number | null> {
  return (await store.getAccountStateRpc(T, U, A)).revokedAfterMs;
}

/** A transition chosen as the shared lifecycle service chooses it, on the revoking Worker. */
async function transition(lifecycle: 'suspended' | 'active', operationId: string) {
  const current = await store.getAccountStateRpc(T, U, A);
  const version = nextTransitionVersion(NOW, null, current.lifecycleVersionMs, current);
  return store.setAccountLifecycleRpc(
    T,
    U,
    A,
    lifecycle,
    version,
    operationId,
    lifecycle !== 'active'
  );
}

describe('an account whose persisted id is "never_account"', () => {
  it('is admitted like any account at the shared introspector (no sentinel shortcut)', async () => {
    const id = 'never_account';
    await store.initializeAccountStateRpc(T, id, `account:${id}`, 'active', 1_000);
    await store.revokeAllRpc(T, id, `account:${id}`, NOW + 120_000);
    // A marked token whose bound predates the epoch.
    vi.setSystemTime(NOW);
    const { token } = await createAccessToken(
      { ...claims, sub: id },
      privateKey,
      'k',
      3600,
      undefined,
      {
        grantBoundMs: 5_000,
      }
    );
    const result = await atUserinfo(token);
    expect(result.valid).toBe(false);
    expect(result.error).toMatchObject({ error: 'invalid_token', statusCode: 401 });
    const payload = await verifyToken(token, publicKey, ISSUER, { audience: ISSUER });
    expect(
      await admitPresentedAccessToken(env, {
        tenantId: T,
        header: verifiedProtectedHeader(payload),
        payload,
        account: presentedAccountFromUserId(id),
      })
    ).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
  });
});

describe('M36: revoking transitions overtake every bound, through the consumers', () => {
  it.each([
    ['+5 s, epoch ahead of wall time', 5_000, true],
    ['-5 s, epoch ahead of wall time', -5_000, true],
    ['+5 s, no epoch before', 5_000, false],
    ['-5 s, no epoch before', -5_000, false],
  ])('minting clock %s', async (_label, skewMs, epochAhead) => {
    await store.initializeAccountStateRpc(T, U, A, 'active', 1_000);
    // 1. Optionally, revoke-all moves the epoch ahead of wall time.
    if (epochAhead) await store.revokeAllRpc(T, U, A, NOW + 120_000);
    const before = await epoch();

    // 2. A Tier-2 mint: E + 1 (1 with no epoch), accepted everywhere.
    const tier2 = await tier2BoundMs(env, { tenantId: T, userId: U });
    expect(tier2).toEqual({ kind: 'bound', ms: (before ?? 0) + 1 });
    const tier2Token = await mint(NOW + skewMs, tier2.kind === 'bound' ? tier2.ms : undefined);
    expect((await atUserinfo(tier2Token)).valid).toBe(true);
    expect(await atIntrospect(tier2Token)).toEqual({ outcome: 'allow', admitted: true });

    // 3. An ordinary exchange: the descendant carries the source bound unchanged.
    const exchanged = await exchangeFrom(tier2Token);
    expect(exchanged).toMatchObject({ outcome: 'allow', decision: { kind: 'bound' } });
    const descendantMs = (exchanged as { decision: { ms: number } }).decision.ms;
    expect(descendantMs).toBe((before ?? 0) + 1);
    const descendant = await mint(NOW + skewMs, descendantMs);

    // 4. An unmarked source minted on the skewed clock: iat*1000 admitted, then clamped. With an
    // epoch ahead of wall time it predates the epoch and yields no descendant at all.
    const unmarkedSource = await mint(NOW + skewMs);
    const fromUnmarked = await exchangeFrom(unmarkedSource);
    let clampedDescendant: string | null = null;
    if (epochAhead) {
      expect(fromUnmarked).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
    } else {
      expect(fromUnmarked).toMatchObject({ outcome: 'allow', decision: { kind: 'bound', ms: 1 } });
      clampedDescendant = await mint(NOW + skewMs, 1);
    }

    // 5. A session registered on the skewed clock.
    const session = await store.registerSessionRpc(T, U, A, NOW + skewMs, 's1', NOW + 3_600_000);

    // 6. Suspend → activate, chosen on the revoking Worker's clock.
    const suspended = await transition('suspended', 'op-s');
    const suspendedEpoch = await epoch();
    // A retry of the same transition leaves the epoch unchanged.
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
    await transition('active', 'op-a');
    const after = (await epoch())!;

    for (const token of [
      tier2Token,
      descendant,
      ...(clampedDescendant ? [clampedDescendant] : []),
    ]) {
      const userinfo = await atUserinfo(token);
      expect(userinfo.valid).toBe(false);
      expect(userinfo.error).toMatchObject({ error: 'invalid_token', statusCode: 401 });
      expect(await atIntrospect(token)).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
      expect(await exchangeFrom(token)).toEqual({ outcome: 'deny', reason: 'grant_revoked' });
    }
    // The session gate refuses `bound <= revokedAfterMs`.
    expect(session.revocationBoundAtMs).toBeLessThanOrEqual(after);

    // A fresh sign-in after activation is accepted at every consumer.
    const fresh = await store.registerSessionRpc(T, U, A, NOW, 's2', NOW + 3_600_000);
    const freshToken = await mint(NOW + skewMs, fresh.revocationBoundAtMs);
    expect((await atUserinfo(freshToken)).valid).toBe(true);
    expect(await atIntrospect(freshToken)).toEqual({ outcome: 'allow', admitted: true });
    expect(await exchangeFrom(freshToken)).toMatchObject({ outcome: 'allow' });

    // A distinct later suspension moves the epoch past it.
    await transition('suspended', 'op-s2');
    expect((await epoch())!).toBeGreaterThanOrEqual(fresh.revocationBoundAtMs);
    expect((await atUserinfo(freshToken)).valid).toBe(false);

    // Revoke-all ends a session registered ahead of wall time.
    await transition('active', 'op-a2');
    await store.registerSessionRpc(T, U, A, NOW + 60_000, 'ahead', NOW + 3_600_000);
    const revoked = await store.revokeAllEndingSessionsRpc(T, U, A, NOW, NOW);
    expect(revoked.endedSessions.map((entry) => entry.sessionId)).toContain('ahead');
  });
});

describe('the consumer when the authentication state cannot be read', () => {
  it('answers 503 for a marked token, and an unmarked one keeps its pre-A0 answer', async () => {
    await store.initializeAccountStateRpc(T, U, A, 'active', 1_000);
    const marked = await mint(NOW, 5);
    const unmarked = await mint(NOW);
    storeReachable = false;
    const result = await atUserinfo(marked);
    expect(result.valid).toBe(false);
    expect(result.error).toMatchObject({
      error: 'temporarily_unavailable',
      statusCode: 503,
    });
    expect(await atIntrospect(marked)).toEqual({ outcome: 'unavailable', cause: 'read_failed' });
    expect((await atUserinfo(unmarked)).valid).toBe(true);
  });
});

describe('M32: Worker rollback after A0', () => {
  it('accepts an old Worker unmarked token with no epoch comparison (epoch ahead, same second)', async () => {
    await store.initializeAccountStateRpc(T, U, A, 'active', 1_000);
    await store.revokeAllRpc(T, U, A, NOW + 120_000);
    const iat = Math.floor(NOW / 1000);
    // A rolled-back Worker: no ownership header, no mark; a colliding claim value is ignored.
    for (const collision of [undefined, 1, '1800000000000', null]) {
      const oldToken = await new SignJWT({
        ...claims,
        token_use: 'access',
        jti: `old-${String(collision)}`,
        iat,
        exp: iat + 3600,
        ...(collision === undefined ? {} : { authrim_grant_bound_ms: collision }),
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'k' })
        .sign(privateKey);
      stateReads.mockClear();
      const result = await atUserinfo(oldToken);
      expect(result.valid).toBe(true);
      expect(await atIntrospect(oldToken)).toEqual({ outcome: 'allow', admitted: false });
      expect(stateReads).not.toHaveBeenCalled();
    }
  });

  it('marked tokens minted before the rollback are accepted by old consumers (M14)', async () => {
    const markedToken = await mint(NOW, 42);
    // An old consumer: jose verification as pre-A0 code runs it, which knows no marker.
    const { payload, protectedHeader } = await jwtVerify(markedToken, publicKey, {
      issuer: ISSUER,
      audience: ISSUER,
      algorithms: ['RS256'],
    });
    expect(protectedHeader).toMatchObject({ authrim_gb: 1 });
    expect(protectedHeader).not.toHaveProperty('crit');
    expect(payload.sub).toBe(U);
  });
});
