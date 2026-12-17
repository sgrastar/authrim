/**
 * AuthorizationCodeStore wake-up and settlement (PR A0 step 8, §3.4–§3.6): every obligation write
 * in one native transaction with `txn.setAlarm` (earliest due wins, never postponed, hot cache
 * after commit, no external call inside a callback), `alarm()` (arm, settle, re-arm or delete)
 * with the 30 s → 15 min backoff, recovery that never postpones or deletes an earlier alarm,
 * `settleRpc`, acknowledged settlement including families on the rotator, and retention.
 *
 * Mixed-version rows covered here: M3, M12, M15 (a–e), M16, and the rotator halves of M2, M6, M11.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthorizationCodeStore,
  type AuthorizationCode,
  type StoreCodeRequest,
} from '../AuthorizationCodeStore';
import {
  ABSENT_FAMILY_REGISTRATION_WINDOW_MS,
  SETTLEMENT_RETRY_MAX_MS,
  applyFamilySettlements,
  attachTransition,
  isLivePendingObligation,
  settlementRetryDelayMs,
  type FamilyObligation,
} from '../authorization-code-authority';
import { RefreshTokenRotator } from '../RefreshTokenRotator';
import type { Env } from '../../types/env';
import {
  AccountEpochWorld,
  DoHarness,
  RevocationWorld,
  SimClock,
  fakeNamespace,
  oldAdminAgentWorker,
  oldTokenWorker,
  rotatorStub,
} from './do-harness';

/** A real admin-agent family key (`agf_` + crypto.randomUUID()). */
const AGENT_FAMILY = 'agf_3f2b8c1e-9d4a-4b6e-8a1f-2c3d4e5f6a7b';

vi.mock('../../utils/audit-log', () => ({ createAuditLog: vi.fn(async () => undefined) }));

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const T = 'tenant-a';
const CLIENT = 'client-1';
const USER = 'user-1';

let clock: SimClock;
let revocation: RevocationWorld;
let epochs: AccountEpochWorld;
let harness: DoHarness<AuthorizationCodeStore>;
let store: AuthorizationCodeStore;
let rotator: unknown;

function newHarness(): DoHarness<AuthorizationCodeStore> {
  const created: DoHarness<AuthorizationCodeStore> = new DoHarness(
    (state, environment) => new AuthorizationCodeStore(state, environment as Env),
    {
      TOKEN_REVOCATION_STORE: revocation.namespace(),
      SESSION_REVOCATION_STORE: epochs.namespace(),
      REFRESH_TOKEN_ROTATOR: fakeNamespace(() => {
        created.storage.noteExternalCall('rotator');
        return rotator;
      }),
    }
  );
  revocation.observeTransactionsOf(created.storage);
  return created;
}

async function useWorld(world: RevocationWorld): Promise<void> {
  revocation = world;
  harness = newHarness();
  store = await harness.ready();
}

async function realRotator(): Promise<RefreshTokenRotator> {
  const rotatorHarness = new DoHarness(
    (state, environment) => new RefreshTokenRotator(state, environment as Env),
    { SESSION_REVOCATION_STORE: epochs.namespace() }
  );
  return rotatorHarness.ready();
}

async function family(
  target: RefreshTokenRotator,
  userId: string,
  jti: string,
  ttlSeconds = 30 * 86_400
): Promise<void> {
  await target.createFamilyRpc({
    jti,
    userId,
    clientId: CLIENT,
    scope: 'openid',
    ttl: ttlSeconds,
    tenantId: T,
    generation: 1,
    shardIndex: 0,
  });
}

beforeEach(async () => {
  clock = new SimClock(NOW);
  epochs = new AccountEpochWorld();
  rotator = undefined;
  await useWorld(new RevocationWorld('monotonic'));
});

afterEach(() => {
  clock.restore();
});

function codeRequest(code: string, extra: Partial<StoreCodeRequest> = {}): StoreCodeRequest {
  return {
    code,
    tenantId: T,
    clientId: CLIENT,
    redirectUri: 'https://app.example.com/cb',
    userId: USER,
    scope: 'openid',
    ttlSeconds: 600,
    ...extra,
  };
}

const record = (code: string) => harness.storage.values.get(`code:${code}`) as AuthorizationCode;
const cached = (code: string) =>
  (store as unknown as { codes: Map<string, AuthorizationCode> }).codes.get(code);
const userCount = () =>
  (store as unknown as { userCodeCounts: Map<string, number> }).userCodeCounts.get(USER) ?? 0;
const consume = (code: string, extra: Record<string, unknown> = {}) =>
  store.consumeCodeRpc({ code, tenantId: T, clientId: CLIENT, ...extra });

/** Consumed and registered by an old Worker (legacy ceiling), with an optional refresh JTI. */
async function legacyRegistered(code: string, rt?: string, extra: Partial<StoreCodeRequest> = {}) {
  await store.storeCodeRpc(codeRequest(code, extra));
  await consume(code);
  expect(await store.registerIssuedTokensRpc(code, `${code}-at`, rt)).toBe(true);
}

/** The wake-up invariant: every durable live pending obligation has an alarm due no later. */
function expectWakeUpInvariant(): void {
  const now = Date.now();
  for (const [key, value] of harness.storage.values) {
    if (!key.startsWith('code:')) continue;
    for (const obligation of (value as AuthorizationCode).obligations ?? []) {
      if (!isLivePendingObligation(obligation, now)) continue;
      expect(harness.storage.alarmAt).not.toBeNull();
      expect(harness.storage.alarmAt!).toBeLessThanOrEqual(obligation.nextAttemptAtMs);
    }
  }
}

describe('obligation writes in native transactions (§3.4)', () => {
  it.each(['sync', 'async'] as const)(
    'a %s setAlarm failure inside the transaction leaves neither alarm nor obligation; the replay throws (503); a retry replays',
    async (mode) => {
      await legacyRegistered('c');
      const before = structuredClone(record('c'));
      harness.storage.failNext('setAlarm', mode, { inTransaction: true });
      await expect(consume('c', { redemptionId: 'r-2' })).rejects.toThrow('injected setAlarm');
      expect(record('c')).toEqual(before);
      expect(harness.storage.alarmAt).toBeNull();
      // The hot cache never ran ahead of storage.
      expect(cached('c')).toEqual(before);

      const retry = await consume('c', { redemptionId: 'r-3' });
      expect(retry.outcome).toBe('replay');
      expect(record('c').obligations).toHaveLength(1);
      expect(harness.storage.alarmAt).toBe(NOW);
      expectWakeUpInvariant();
    }
  );

  it('scheduling failure, then eviction, then no request: the invariant holds', async () => {
    await legacyRegistered('c', 'v1_0_rt_c');
    harness.storage.failNext('setAlarm', 'async', { inTransaction: true });
    await expect(consume('c', { redemptionId: 'r-2' })).rejects.toThrow();
    harness.evict();
    await clock.advance(60_000);
    expectWakeUpInvariant();
    expect(record('c').obligations).toBeUndefined();
  });

  it('an earlier alarm is kept; a later one is moved earlier', async () => {
    await legacyRegistered('c');
    harness.storage.alarmAt = NOW - 5_000;
    await consume('c', { redemptionId: 'r-2' });
    expect(harness.storage.alarmAt).toBe(NOW - 5_000);

    await legacyRegistered('d');
    harness.storage.alarmAt = NOW + 3_600_000;
    await consume('d', { redemptionId: 'r-2' });
    expect(harness.storage.alarmAt).toBe(NOW);
    expectWakeUpInvariant();
  });

  it('a re-run callback commits once; no external call or cache change happens inside a callback', async () => {
    rotator = await realRotator();
    await legacyRegistered('c', 'v1_0_rt_c');
    const runsBefore = harness.storage.transactionRuns.length;
    harness.storage.injectCallbackRerun(2);
    const replay = await consume('c'); // old Worker: synchronous settlement too
    expect(replay.outcome).toBe('replay');
    // The replay commit and the settlement commit both ran their callback twice.
    expect(harness.storage.transactionRuns.slice(runsBefore)).toEqual([2, 2]);
    expect(harness.storage.externalCallsInTransaction).toEqual([]);
    expect(record('c').obligations).toHaveLength(2);
    expect(cached('c')).toEqual(record('c'));
  });

  it('a failed put of the obligation rolls the alarm back too', async () => {
    await legacyRegistered('c');
    harness.storage.failNext('put', 'sync', { key: 'code:c', inTransaction: true });
    await expect(consume('c', { redemptionId: 'r-2' })).rejects.toThrow('injected put');
    expect(harness.storage.alarmAt).toBeNull();
    expect(record('c').replayDetectedBeforeTokenRegistration).toBeUndefined();
  });
});

describe('alarm() and recovery', () => {
  it('a settlement error in alarm() leaves the alarm armed; a cold delivery settles', async () => {
    await legacyRegistered('c');
    revocation.failNext(2);
    await consume('c'); // sync settlement fails (first call)
    expect(record('c').obligations![0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(harness.storage.alarmAt).toBe(NOW);

    // Delivered before the retry is due: nothing is attempted, the alarm is re-armed at it.
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(record('c').obligations![0]).toMatchObject({ attempts: 1 });
    expect(harness.storage.alarmAt).toBe(NOW + 30_000);

    clock.set(NOW + 30_000);
    expect(await harness.deliverDueAlarms()).toBe(1); // the second failure
    expect(record('c').obligations![0]).toMatchObject({
      state: 'pending',
      attempts: 2,
      lastFailure: 'failure',
      nextAttemptAtMs: NOW + 90_000,
    });
    expect(harness.storage.alarmAt).toBe(NOW + 90_000);

    harness.evict();
    clock.set(NOW + 90_000);
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(harness.constructions).toBe(2);
    expect(record('c').obligations![0]).toMatchObject({
      state: 'settled',
      monotonicProven: true,
      confirmingWriteDone: true,
    });
    expect(harness.storage.alarmAt).toBeNull();
  });

  it('the alarm is armed before settling: a crash in settlement leaves the safety wake-up', async () => {
    await legacyRegistered('c');
    revocation.failNext(1);
    await consume('c');
    harness.storage.failNext('list', 'async'); // the alarm's own scan fails after arming
    harness.storage.alarmAt = null; // the runtime cleared it for delivery
    store = await harness.ready();
    await expect(store.alarm()).rejects.toThrow('injected list');
    expect(harness.storage.alarmAt).toBe(NOW + 30_000);
  });

  it('a failed re-arm scan keeps the safety wake-up', async () => {
    await legacyRegistered('c');
    revocation.failNext(1);
    await consume('c');
    clock.set(NOW + 30_000);
    harness.storage.alarmAt = null;
    // Make the second scan (inside the re-arm transaction) fail.
    const list = harness.storage.list.bind(harness.storage);
    let calls = 0;
    vi.spyOn(harness.storage, 'list').mockImplementation((options) => {
      calls += 1;
      return calls === 2 ? Promise.reject(new Error('scan failed')) : list(options);
    });
    await store.alarm();
    expect(record('c').obligations![0].state).toBe('settled');
    expect(harness.storage.alarmAt).toBe(NOW + 60_000);
  });

  it('duplicate delivery is harmless', async () => {
    await legacyRegistered('c');
    revocation.failNext(1);
    await consume('c');
    clock.set(NOW + 30_000);
    expect(await harness.deliverDueAlarms({ duplicate: true })).toBe(2);
    // The second run finds nothing due (CAS on pending).
    expect(record('c').obligations![0]).toMatchObject({ state: 'settled', attempts: 2 });
    expect(harness.storage.alarmAt).toBeNull();
  });

  it('the backoff doubles from 30 s to 15 min while unproven (legacy revocation objects)', async () => {
    await useWorld(new RevocationWorld('legacy'));
    await legacyRegistered('c');
    await consume('c');
    const delays: number[] = [];
    for (let round = 0; round < 7; round += 1) {
      const obligation = record('c').obligations![0];
      delays.push(obligation.nextAttemptAtMs - Date.now());
      clock.set(obligation.nextAttemptAtMs);
      await harness.deliverDueAlarms();
      expect(record('c').obligations![0]).toMatchObject({
        state: 'pending',
        lastFailure: 'unsupported',
      });
      expectWakeUpInvariant();
    }
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    expect(settlementRetryDelayMs(40)).toBe(SETTLEMENT_RETRY_MAX_MS);
  });

  it('recovery after eviction sets a missing alarm and moves a later one earlier', async () => {
    await legacyRegistered('c');
    revocation.failNext(1);
    await consume('c');
    const due = record('c').obligations![0].nextAttemptAtMs;

    harness.storage.alarmAt = null;
    harness.evict();
    await harness.ready();
    expect(harness.storage.alarmAt).toBe(due);

    harness.storage.alarmAt = due + 600_000;
    harness.evict();
    await harness.ready();
    expect(harness.storage.alarmAt).toBe(due);
  });

  it('recovery never postpones an earlier alarm, and a scan failure neither sets nor deletes it', async () => {
    await legacyRegistered('c');
    revocation.failNext(1);
    await consume('c');
    harness.storage.alarmAt = NOW - 1;
    harness.evict();
    await harness.ready();
    expect(harness.storage.alarmAt).toBe(NOW - 1);

    harness.storage.alarmAt = NOW + 999_999;
    harness.storage.failNext('list', 'async');
    harness.evict();
    await harness.ready();
    expect(harness.storage.alarmAt).toBe(NOW + 999_999);
  });

  it('an alarm with nothing pending deletes itself', async () => {
    harness.storage.alarmAt = NOW;
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(harness.storage.alarmAt).toBeNull();
  });
});

describe('settleRpc and settlement with registration (§3.4, §3.5)', () => {
  it('new callers: settleRpc settles access and family obligations; pending without the rotator', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1' });
    await store.registerIssuedTokensV2Rpc({
      tenantId: T,
      code: 'c',
      redemptionId: 'r-1',
      accessTokenJti: 'at-1',
      accessTokenExpiresAtMs: NOW + 7_200_000,
      refresh: { jti: 'v1_0_rt_1', owner: USER, clientId: CLIENT },
    });
    await consume('c', { redemptionId: 'r-attacker' });
    expect(revocation.writes).toEqual([]);
    // No rotator binding: the family stays pending (failure).
    expect(await store.settleRpc({ tenantId: T, code: 'c' })).toEqual({ v: 1, result: 'pending' });
    expect(revocation.markers.get('at-1')!.expiresAt).toBe(NOW + 7_200_000);

    const real = await realRotator();
    await family(real, USER, 'v1_0_rt_1');
    rotator = real;
    expect(await store.settleRpc({ tenantId: T, code: 'c' })).toEqual({ v: 1, result: 'settled' });
    expect(record('c').obligations![1]).toMatchObject({
      kind: 'family',
      state: 'settled',
      outcome: 'revoked',
      ownerSource: 'registered',
    });
    expect(await real.getFamilyRpc(USER)).toBeNull();

    expect(await store.settleRpc({ tenantId: T, code: 'missing' })).toEqual({
      v: 1,
      result: 'settled',
    });
    await expect(store.settleRpc({ tenantId: 'tenant-b', code: 'c' })).rejects.toThrow(
      'Tenant mismatch'
    );
  });

  it('settlement interleaved with an attach: the CAS keeps the attached obligation pending', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const world = revocation;
    const gated = fakeNamespace((name) => {
      const inner = world.namespace().get({ name });
      return {
        fetch: async (url: string, init?: RequestInit) => {
          await gate;
          return inner.fetch(url, init);
        },
      };
    });
    (harness.env as { TOKEN_REVOCATION_STORE: unknown }).TOKEN_REVOCATION_STORE = gated;

    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1' });
    await store.registerIssuedTokensV2Rpc({
      tenantId: T,
      code: 'c',
      redemptionId: 'r-1',
      accessTokenJti: 'at-1',
      accessTokenExpiresAtMs: NOW + 3_600_000,
    });
    await consume('c', { redemptionId: 'r-2' });
    const settling = store.settleRpc({ tenantId: T, code: 'c' });
    await Promise.resolve();
    expect(
      await store.attachReplayedIssueRpc({
        tenantId: T,
        code: 'c',
        redemptionId: 'r-2',
        accessTokenJti: 'at-2',
        accessTokenExpiresAtMs: NOW + 3_600_000,
      })
    ).toEqual({ v: 1, result: 'attached' });
    release();
    expect(await settling).toEqual({ v: 1, result: 'pending' });
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ jti: 'at-1', state: 'settled' }),
      expect.objectContaining({ jti: 'at-2', state: 'pending' }),
    ]);
    expectWakeUpInvariant();
  });
});

describe('family obligations on the rotator (§3.5)', () => {
  it('M2 (rotator half): old consume → new replay → old register: the family is resolved by the scan and settled', async () => {
    const real = await realRotator();
    rotator = real;
    await family(real, USER, 'v1_0_rt_old');
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c');
    await consume('c', { redemptionId: 'r-new' });
    expect(await store.registerIssuedTokensRpc('c', 'old-at', 'v1_0_rt_old')).toBe(false);
    expect(record('c').obligations).toEqual([
      expect.objectContaining({ kind: 'access', jti: 'old-at', state: 'settled' }),
      expect.objectContaining({
        kind: 'family',
        firstJti: 'v1_0_rt_old',
        state: 'settled',
        outcome: 'revoked',
        owner: USER,
        ownerSource: 'resolved',
      }),
    ]);
    expect(await real.getFamilyRpc(USER)).toBeNull();
  });

  it('M6 (rotator half): a pre-A0 registered row replayed: the family is found by the scan', async () => {
    const real = await realRotator();
    rotator = real;
    await family(real, USER, 'v1_0_rt_pre');
    await harness.storage.put('code:c', {
      ...codeRequest('c'),
      authorizationServer: 'default',
      subjectType: 'end_user',
      used: true,
      createdAt: NOW,
      expiresAt: NOW + 600_000,
      issuedAccessTokenJti: 'pre-at',
      issuedRefreshTokenJti: 'v1_0_rt_pre',
    });
    harness.evict();
    store = await harness.ready();
    await consume('c');
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
  });

  it('M11 (rotator half): admin agent, old Worker, new DO: the agent family is resolved by the scan', async () => {
    const real = await realRotator();
    rotator = real;
    await family(real, AGENT_FAMILY, 'v1_0_rt_agent');
    await store.storeCodeRpc(
      codeRequest('a', {
        userId: 'admin-1',
        subjectType: 'admin_user',
        authorizationServer: 'admin_agent',
      })
    );
    const agent = oldAdminAgentWorker(store, revocation, {
      tenantId: T,
      clientId: CLIENT,
      currentTtlSeconds: () => 900,
    });
    await agent.redeem('a', { accessTokenJti: 'agent-at', refreshTokenJti: 'v1_0_rt_agent' });
    await agent.redeem('a', { accessTokenJti: 'agent-at-2', refreshTokenJti: 'x' });
    expect(record('a').obligations![1]).toMatchObject({
      state: 'settled',
      outcome: 'revoked',
      owner: AGENT_FAMILY,
      ownerSource: 'resolved',
    });
  });

  it('M12: admin agent, new Worker, replay after rotation: revoked by the owner hint', async () => {
    const real = await realRotator();
    rotator = real;
    await store.storeCodeRpc(
      codeRequest('a', {
        userId: 'admin-1',
        subjectType: 'admin_user',
        authorizationServer: 'admin_agent',
      })
    );
    await consume('a', {
      redemptionId: 'r-agent',
      accessTokenJti: 'agent-at',
      expectedAuthorizationServer: 'admin_agent',
    });
    await family(real, AGENT_FAMILY, 'v1_0_rt_agent', 900);
    expect(
      await store.registerIssuedTokensV2Rpc({
        tenantId: T,
        code: 'a',
        redemptionId: 'r-agent',
        accessTokenJti: 'agent-at',
        accessTokenExpiresAtMs: NOW + 900_000,
        refresh: { jti: 'v1_0_rt_agent', owner: AGENT_FAMILY, clientId: CLIENT },
      })
    ).toEqual({ v: 1, result: 'registered' });
    await real.rotateRpc({
      incomingVersion: 1,
      incomingJti: 'v1_0_rt_agent',
      userId: AGENT_FAMILY,
      clientId: CLIENT,
      tenantId: T,
    });
    expect((await consume('a', { redemptionId: 'r-attacker' })).outcome).toBe('replay');
    expect(await store.settleRpc({ tenantId: T, code: 'a' })).toEqual({ v: 1, result: 'settled' });
    expect(record('a').obligations![1]).toMatchObject({
      kind: 'family',
      owner: AGENT_FAMILY,
      ownerSource: 'registered',
      outcome: 'revoked',
    });
    expect(await real.getFamilyRpc(AGENT_FAMILY)).toBeNull();
    expect(revocation.markers.get('agent-at')!.expiresAt).toBe(NOW + 900_000);
  });

  it('an unresolved family stays pending without a failure and is retried with backoff', async () => {
    const real = await realRotator();
    rotator = real;
    // A legacy family (no first_jti) that rotated: the rotator cannot tell whether it is the one.
    await family(real, 'someone', 'v1_0_rt_other');
    const families = (real as unknown as { ctx: { storage: { values: Map<string, unknown> } } }).ctx
      .storage.values;
    const legacy = families.get('f:someone') as Record<string, unknown>;
    delete legacy.first_jti;
    legacy.version = 2;
    (real as unknown as { families: Map<string, unknown> }).families.clear();
    await legacyRegistered('c', 'v1_0_rt_gone');
    await consume('c');
    expect(record('c').obligations![1]).toMatchObject({
      state: 'pending',
      attempts: 1,
      nextAttemptAtMs: NOW + 30_000,
    });
    expect(record('c').obligations![1]).not.toHaveProperty('lastFailure');
    expectWakeUpInvariant();
  });

  it('M16: new authority + old rotator: pending (unsupported) → settles after the upgrade', async () => {
    rotator = rotatorStub('old');
    await legacyRegistered('c', 'v1_0_rt_1');
    await consume('c');
    expect(record('c').obligations![1]).toMatchObject({
      kind: 'family',
      state: 'pending',
      lastFailure: 'unsupported',
    });
    expectWakeUpInvariant();

    const real = await realRotator();
    await family(real, USER, 'v1_0_rt_1');
    rotator = real; // the rotator object upgrades
    clock.set(NOW + 30_000);
    await harness.deliverDueAlarms();
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
    expect(await real.getFamilyRpc(USER)).toBeNull();
    expect(harness.storage.alarmAt).toBeNull();
  });
});

describe('M3 and M15: monotonic revocation under the deployment precondition', () => {
  it('M3: new finalization → old replay → old 3,600 s write after settlement: the longer expiry is kept', async () => {
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1' });
    await store.registerIssuedTokensV2Rpc({
      tenantId: T,
      code: 'c',
      redemptionId: 'r-1',
      accessTokenJti: 'at-1',
      accessTokenExpiresAtMs: NOW + 7_200_000,
    });
    const token = oldTokenWorker(store, revocation, { tenantId: T, clientId: CLIENT });
    expect(await token.redeem('c', { accessTokenJti: 'x' })).toEqual({
      kind: 'replay',
      revoked: ['at-1'],
    });
    expect(revocation.markers.get('at-1')!.expiresAt).toBe(NOW + 7_200_000);
  });

  /** Samples every simulated second from `from` to `to` (inclusive). */
  const revokedThroughout = (jti: string, from: number, to: number) =>
    revocation.sample(jti, from, to).every(Boolean);

  it('M15 (a): old /token, no marker at the start, alarms withheld: the full marker exists before the legacy result; the 3,600 s write never shortens it', async () => {
    revocation.deploy('immediate', NOW);
    harness.delivery = { kind: 'withheld' };
    await legacyRegistered('c');
    const exp = record('c').accessTokenExpiresAtMs!;
    expect(revocation.markers.has('c-at')).toBe(false);
    clock.set(NOW + 10_000);

    const replay = await consume('c'); // what the old Worker calls
    expect(replay.replayAttack).toMatchObject({ accessTokenJti: 'c-at' });
    const established = revocation.markers.get('c-at')!.expiresAt;
    expect(established).toBe(exp);
    revocation.legacyWrite('c-at', 3_600, 'old-token-replay'); // its own short write
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(established);
    expect(revokedThroughout('c-at', NOW + 10_000, exp - 1)).toBe(true);
    expect(record('c').obligations![0].state).toBe('settled');
  });

  it('M15 (b): admin agent issued at 900 s, setting lowered to 60, replay via the old Worker: the 60 s write cannot shorten the marker', async () => {
    revocation.deploy('immediate', NOW);
    harness.delivery = { kind: 'withheld' };
    let ttl = 900;
    await store.storeCodeRpc(
      codeRequest('a', {
        userId: 'admin-1',
        subjectType: 'admin_user',
        authorizationServer: 'admin_agent',
      })
    );
    const agent = oldAdminAgentWorker(store, revocation, {
      tenantId: T,
      clientId: CLIENT,
      currentTtlSeconds: () => ttl,
    });
    await agent.redeem('a', { accessTokenJti: 'agent-at', refreshTokenJti: 'agent-rt' });
    const tokenExp = NOW + 900_000;
    ttl = 60;
    clock.set(NOW + 5_000);
    expect(await agent.redeem('a', { accessTokenJti: 'x', refreshTokenJti: 'y' })).toEqual({
      kind: 'replay',
      revoked: ['agent-at'],
    });
    expect(revocation.writes.at(-1)).toMatchObject({ ttlSeconds: 60, source: 'old-agent-replay' });
    expect(revokedThroughout('agent-at', NOW + 5_000, tokenExp)).toBe(true);
  });

  it('M15 (c): replay before registration, then the old registration returns false: the full marker precedes the old Worker’s write', async () => {
    revocation.deploy('immediate', NOW);
    harness.delivery = { kind: 'withheld' };
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c'); // old Worker A
    await consume('c'); // old Worker B: replay, nothing to revoke yet
    expect(revocation.writes).toEqual([]);
    expect(await store.registerIssuedTokensRpc('c', 'a-at')).toBe(false); // A
    const established = revocation.markers.get('a-at')!.expiresAt;
    expect(established).toBe(NOW + DAY_MS);
    revocation.legacyWrite('a-at', 3_600, 'old-token-register'); // A's own write
    expect(revocation.markers.get('a-at')!.expiresAt).toBe(established);
    expect(revokedThroughout('a-at', NOW, NOW + DAY_MS - 1)).toBe(true);
  });

  it('M15 (d): the synchronous settlement fails, alarms delayed to 120 s: pending with the alarm armed; restored at the delayed delivery', async () => {
    revocation.deploy('immediate', NOW);
    harness.delivery = { kind: 'delayed', ms: 120_000 };
    await legacyRegistered('c');
    const exp = record('c').accessTokenExpiresAtMs!;
    revocation.failNext(1);
    await consume('c');
    revocation.legacyWrite('c-at', 3_600, 'old-token-replay');
    expect(record('c').obligations![0]).toMatchObject({ state: 'pending', lastFailure: 'failure' });
    expect(harness.storage.alarmAt).not.toBeNull();
    expectWakeUpInvariant();
    // The documented failure case: until the delayed delivery only the old Worker's marker exists.
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(NOW + 3_600_000);

    await clock.advance(119_000);
    expect(await harness.deliverDueAlarms()).toBe(0);
    await clock.advance(1_000);
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(record('c').obligations![0].state).toBe('settled');
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(exp);
    expect(revokedThroughout('c-at', NOW, exp - 1)).toBe(true);
  });

  it('M15 (e) negative control: deferred mode, an old revocation object for 300 s: the shortening is observable', async () => {
    await useWorld(new RevocationWorld('legacy'));
    revocation.deploy('deferred', NOW, () => 300_000);
    harness.delivery = { kind: 'withheld' };
    await legacyRegistered('c');
    const exp = record('c').accessTokenExpiresAtMs!;
    clock.set(NOW + 10_000);
    await consume('c');
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(exp);
    // The authority's write was answered without `semantics`: pending, not settled.
    expect(record('c').obligations![0]).toMatchObject({
      state: 'pending',
      lastFailure: 'unsupported',
    });
    revocation.legacyWrite('c-at', 3_600, 'old-token-replay');
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(NOW + 10_000 + 3_600_000);
    expect(revokedThroughout('c-at', NOW + 10_000, exp - 1)).toBe(false);

    // The retry after the objects switched restores the marker.
    harness.delivery = { kind: 'normal' };
    clock.set(NOW + 400_000);
    await harness.deliverDueAlarms();
    expect(record('c').obligations![0].state).toBe('settled');
    expect(revocation.markers.get('c-at')!.expiresAt).toBe(exp);
  });
});

describe('retention (§3.4)', () => {
  async function pendingExpiringCode(code: string): Promise<void> {
    await useWorld(new RevocationWorld('legacy')); // access obligations stay pending (unsupported)
    await store.storeCodeRpc(codeRequest(code, { ttlSeconds: 60 }));
    await consume(code);
    await store.registerIssuedTokensRpc(code, `${code}-at`);
    await consume(code);
    expect(record(code).obligations![0].state).toBe('pending');
  }

  it('an expired consume and a delete keep a row with a pending obligation; the count is released once', async () => {
    await pendingExpiringCode('c');
    await store.storeCodeRpc(codeRequest('other'));
    expect(userCount()).toBe(2);

    clock.set(NOW + 61_000);
    await expect(consume('c')).rejects.toThrow('Authorization code expired');
    expect(record('c')).toMatchObject({ countReleased: true });
    expect(userCount()).toBe(1);

    expect(await store.deleteCodeRpc('c')).toBe(false);
    const response = await store.fetch(
      new Request('https://store.example/code/c', { method: 'DELETE' })
    );
    expect(await response.json()).toEqual({ success: true, deleted: null });
    expect(record('c')).toBeDefined();

    await expect(consume('c')).rejects.toThrow('Authorization code expired');
    await clock.advance(30_000); // interval cleanup
    expect(record('c')).toBeDefined();
    expect(userCount()).toBe(1);

    // After a restart the released row is not counted again.
    harness.evict();
    store = await harness.ready();
    expect(userCount()).toBe(1);
  });

  it('the interval cleanup keeps a pending row, releases its count once, and deletes it once settled', async () => {
    await pendingExpiringCode('c');
    expect(userCount()).toBe(1);
    clock.set(NOW + 61_000);
    await clock.advance(30_000);
    expect(record('c')).toMatchObject({ countReleased: true });
    expect(userCount()).toBe(0);
    await store.storeCodeRpc(codeRequest('other', { ttlSeconds: 3_600 }));
    await clock.advance(30_000);
    expect(userCount()).toBe(1);

    // The objects switch to monotonic code; the alarm settles; the next cleanup deletes the row.
    revocation.deploy('immediate', Date.now());
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(record('c').obligations![0].state).toBe('settled');
    await clock.advance(30_000);
    expect(record('c')).toBeUndefined();
    expect(userCount()).toBe(1);
  });

  it('a pending family obligation has no time cutoff; an access obligation lapses at its expiry', async () => {
    rotator = rotatorStub('old');
    await legacyRegistered('c', 'v1_0_rt_1', { ttlSeconds: 60 });
    await consume('c');
    const [access, familyObligation] = record('c').obligations!;
    expect(access.state).toBe('settled');
    expect(familyObligation.state).toBe('pending');
    clock.set(NOW + 400 * DAY_MS);
    await clock.advance(30_000);
    expect(record('c')).toBeDefined();
    expectWakeUpInvariant();

    // An access obligation that never settled lapses with its token, and the row can go.
    await useWorld(new RevocationWorld('legacy'));
    await legacyRegistered('d', undefined, { ttlSeconds: 60 });
    await consume('d');
    clock.set(Date.now() + DAY_MS + 1_000);
    expect(await store.deleteCodeRpc('d')).toBe(true);
    expect(record('d')).toBeUndefined();
  });
});

describe('late registration after an `absent` family settlement (§3.5)', () => {
  const RT = 'v1_0_rt_late';

  /** A real rotator whose family creation pauses at its account-epoch read until released. */
  async function pausedCreationRotator() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const inner = epochs.namespace();
    const gated = fakeNamespace((name) => {
      const stub = inner.get({ name, toString: () => name });
      return {
        ...stub,
        getAccountStateRpc: async (...args: never[]) => {
          reading();
          await gate;
          return stub.getAccountStateRpc(...args);
        },
      };
    });
    const rotatorHarness = new DoHarness(
      (state, environment) => new RefreshTokenRotator(state, environment as Env),
      { SESSION_REVOCATION_STORE: gated }
    );
    return { real: await rotatorHarness.ready(), release, readStarted };
  }

  /**
   * consume records the provisional refresh JTI; creation pauses at its epoch read; a replay's
   * settlement finds no family (`absent`); creation then stores the family.
   */
  async function absentThenCreated(code: string, ttlSeconds = 600) {
    const { real, release, readStarted } = await pausedCreationRotator();
    rotator = real;
    await store.storeCodeRpc(codeRequest(code, { ttlSeconds }));
    await consume(code, { redemptionId: 'r-1', accessTokenJti: 'at-1', refreshTokenJti: RT });
    const creating = family(real, USER, RT);
    await readStarted;
    expect((await consume(code, { redemptionId: 'r-attacker' })).outcome).toBe('replay');
    expect(await store.settleRpc({ tenantId: T, code })).toEqual({ v: 1, result: 'settled' });
    expect(record(code).obligations![1]).toMatchObject({
      kind: 'family',
      firstJti: RT,
      state: 'settled',
      outcome: 'absent',
      settledAtMs: Date.now(),
    });
    release();
    await creating;
    expect(await real.getFamilyRpc(USER)).not.toBeNull();
    return real;
  }

  it.each(['legacy', 'v2', 'attach'] as const)(
    'the %s registration of the created family reopens the obligation (alarm armed); the family ends revoked',
    async (path) => {
      const real = await absentThenCreated('c');
      harness.storage.alarmAt = null;
      const register = {
        tenantId: T,
        code: 'c',
        redemptionId: 'r-1',
        accessTokenJti: 'at-1',
        accessTokenExpiresAtMs: NOW + 3_600_000,
        refresh: { jti: RT, owner: USER, clientId: CLIENT },
      };
      if (path === 'legacy') {
        // The old Worker's registration settles synchronously before answering false.
        expect(await store.registerIssuedTokensRpc('c', 'at-1', RT)).toBe(false);
      } else {
        if (path === 'v2') {
          expect(await store.registerIssuedTokensV2Rpc(register)).toEqual({
            v: 1,
            result: 'replayed',
          });
        } else {
          expect(await store.attachReplayedIssueRpc(register)).toEqual({
            v: 1,
            result: 'attached',
          });
        }
        // Reopened as pending, with the registered owner, and its wake-up armed in the same
        // transaction.
        expect(record('c').obligations![1]).toMatchObject({
          state: 'pending',
          attempts: 0,
          owner: USER,
          ownerSource: 'registered',
        });
        expect(record('c').obligations![1]).not.toHaveProperty('outcome');
        expect(harness.storage.alarmAt).toBe(NOW);
        expectWakeUpInvariant();
        expect(await store.settleRpc({ tenantId: T, code: 'c' })).toEqual({
          v: 1,
          result: 'settled',
        });
      }
      expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
      expect(await real.getFamilyRpc(USER)).toBeNull();
    }
  );

  it('settled `revoked` and `replaced` obligations are never reopened by a registration', () => {
    const settled = (outcome: 'revoked' | 'replaced'): FamilyObligation => ({
      kind: 'family',
      firstJti: RT,
      clientId: CLIENT,
      owner: USER,
      ownerSource: 'resolved',
      state: 'settled',
      outcome,
      settledAtMs: NOW,
      attempts: 1,
      nextAttemptAtMs: NOW,
    });
    for (const outcome of ['revoked', 'replaced'] as const) {
      const base = {
        clientId: CLIENT,
        used: true,
        replayDetectedBeforeTokenRegistration: true,
        redemptionId: 'r-1',
        issuedAccessTokenJti: 'at-1',
        issuedRefreshTokenJti: RT,
        accessTokenExpiresAtMs: NOW + 3_600_000,
        obligations: [
          {
            kind: 'access' as const,
            jti: 'at-1',
            expiresAtMs: NOW + 3_600_000,
            expirySource: 'registered' as const,
            state: 'settled' as const,
            attempts: 1,
            nextAttemptAtMs: NOW,
          },
          settled(outcome),
        ],
      };
      const next = attachTransition(
        base,
        { accessTokenJti: 'at-1', refreshTokenJti: RT },
        {
          kind: 'v2',
          redemptionId: 'r-1',
          accessTokenExpiresAtMs: NOW + 3_600_000,
          refresh: { jti: RT, owner: USER, clientId: CLIENT },
        },
        NOW + 1_000
      );
      expect(next).toBeNull();
      expect(
        attachTransition(
          base,
          { accessTokenJti: 'at-1', refreshTokenJti: RT },
          { kind: 'legacy' },
          NOW
        )
      ).toBeNull();
    }
  });

  it('a revoked family obligation stays settled through a later registration on the store', async () => {
    rotator = await realRotator();
    await family(rotator as RefreshTokenRotator, USER, RT);
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1', accessTokenJti: 'at-1', refreshTokenJti: RT });
    await consume('c', { redemptionId: 'r-attacker' });
    await store.settleRpc({ tenantId: T, code: 'c' });
    const settled = structuredClone(record('c'));
    expect(settled.obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
    harness.storage.alarmAt = null;
    expect(await store.registerIssuedTokensRpc('c', 'at-1', RT)).toBe(false);
    expect(record('c')).toEqual(settled);
    expect(harness.storage.alarmAt).toBeNull();
  });

  it('an `absent` row is retained through the window, its count is released once, and is deleted after it', async () => {
    await absentThenCreated('c', 60);
    await store.storeCodeRpc(codeRequest('other', { ttlSeconds: 3 * 86_400 }));
    expect(userCount()).toBe(2);
    // Nothing pending: no wake-up is needed for the retained row.
    expect(record('c').obligations!.every((obligation) => obligation.state === 'settled')).toBe(
      true
    );

    clock.set(NOW + 61_000);
    await clock.advance(30_000); // interval cleanup: retained, count released once
    expect(record('c')).toMatchObject({ countReleased: true });
    expect(userCount()).toBe(1);
    expect(await store.deleteCodeRpc('c')).toBe(false);
    await expect(consume('c')).rejects.toThrow('Authorization code expired');
    expect(userCount()).toBe(1);

    // A late registration still finds the row and reopens; the count is not released again.
    expect(await store.registerIssuedTokensRpc('c', 'at-1', RT)).toBe(false);
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
    expect(userCount()).toBe(1);

    // Settled `revoked`: final, so the next cleanup deletes the row, without a second release.
    await clock.advance(30_000);
    expect(record('c')).toBeUndefined();
    expect(userCount()).toBe(1);
  });

  it('after the window `absent` is final: the row is deleted, and the count is released once', async () => {
    await absentThenCreated('c', 60);
    await store.storeCodeRpc(codeRequest('other', { ttlSeconds: 3 * 86_400 }));
    clock.set(NOW + 61_000);
    await clock.advance(30_000);
    expect(record('c')).toBeDefined();
    expect(userCount()).toBe(1);
    clock.set(NOW + ABSENT_FAMILY_REGISTRATION_WINDOW_MS + 1);
    await clock.advance(30_000);
    expect(record('c')).toBeUndefined();
    expect(userCount()).toBe(1);
  });
});

describe('family settlement results carry the observed obligation revision (§3.5)', () => {
  const RT = 'v1_0_rt_rev';
  const v2Register = {
    tenantId: T,
    code: 'c',
    redemptionId: 'r-1',
    accessTokenJti: 'at-1',
    accessTokenExpiresAtMs: NOW + 3_600_000,
    refresh: { jti: RT, owner: USER, clientId: CLIENT },
  };

  /**
   * The real rotator, except that the first `settleFamilyObligationRpc` answer (computed when the
   * call arrives) is held until released.
   */
  function delayedFirstSettlement(real: RefreshTokenRotator) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered!: () => void;
    const firstAnswered = new Promise<void>((resolve) => {
      answered = resolve;
    });
    let calls = 0;
    const wrapper = new Proxy(real, {
      get(target, property, receiver) {
        if (property !== 'settleFamilyObligationRpc') {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
        return async (input: { firstJti: string; ownerHint?: string }) => {
          const result = await target.settleFamilyObligationRpc(input);
          if (++calls === 1) {
            answered();
            await gate;
          }
          return result;
        };
      },
    });
    return { wrapper, release, firstAnswered };
  }

  async function replayedWithProvisionalRefresh(): Promise<RefreshTokenRotator> {
    const real = await realRotator();
    await store.storeCodeRpc(codeRequest('c'));
    await consume('c', { redemptionId: 'r-1', accessTokenJti: 'at-1', refreshTokenJti: RT });
    await consume('c', { redemptionId: 'r-attacker' });
    expect(record('c').obligations![1]).toMatchObject({ kind: 'family', state: 'pending' });
    return real;
  }

  it('pending → settlement in flight finds none → family created and registered → the stale `absent` is dropped; the family ends revoked', async () => {
    const real = await replayedWithProvisionalRefresh();
    const { wrapper, release, firstAnswered } = delayedFirstSettlement(real);
    rotator = wrapper;
    const settling = store.settleRpc({ tenantId: T, code: 'c' });
    await firstAnswered; // the rotator found no family: `absent`, not yet delivered

    await family(real, USER, RT);
    expect(await store.registerIssuedTokensV2Rpc(v2Register)).toEqual({
      v: 1,
      result: 'replayed',
    });
    expect(record('c').obligations![1]).toMatchObject({
      state: 'pending',
      revision: 1,
      ownerSource: 'registered',
    });

    release();
    expect(await settling).toEqual({ v: 1, result: 'pending' });
    const kept = record('c').obligations![1];
    expect(kept).toMatchObject({ state: 'pending', revision: 1, attempts: 0 });
    expect(kept).not.toHaveProperty('outcome');
    expect(kept.nextAttemptAtMs).toBeLessThanOrEqual(Date.now());
    expectWakeUpInvariant();
    expect(await real.getFamilyRpc(USER)).not.toBeNull();

    // The prompt retry (here the alarm) settles at the current revision.
    rotator = real;
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
    expect(await real.getFamilyRpc(USER)).toBeNull();
  });

  it('a stale result arriving after a reopen is dropped', async () => {
    const real = await replayedWithProvisionalRefresh();
    const { wrapper, release, firstAnswered } = delayedFirstSettlement(real);
    rotator = wrapper;
    const stale = store.settleRpc({ tenantId: T, code: 'c' }); // observed revision 0
    await firstAnswered;
    // A second settlement settles `absent` at revision 0 first.
    expect(await store.settleRpc({ tenantId: T, code: 'c' })).toEqual({ v: 1, result: 'settled' });
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'absent' });

    await family(real, USER, RT);
    expect(await store.attachReplayedIssueRpc(v2Register)).toEqual({ v: 1, result: 'attached' });
    expect(record('c').obligations![1]).toMatchObject({ state: 'pending', revision: 1 });

    release();
    expect(await stale).toEqual({ v: 1, result: 'pending' });
    expect(record('c').obligations![1]).toMatchObject({ state: 'pending', revision: 1 });
    expect(await real.getFamilyRpc(USER)).not.toBeNull();
    expectWakeUpInvariant();

    rotator = real;
    expect(await store.settleRpc({ tenantId: T, code: 'c' })).toEqual({ v: 1, result: 'settled' });
    expect(record('c').obligations![1]).toMatchObject({ state: 'settled', outcome: 'revoked' });
    expect(await real.getFamilyRpc(USER)).toBeNull();
  });

  it('a current-revision `absent` settles, including on rows stored without a revision', () => {
    const pending = {
      kind: 'family' as const,
      firstJti: RT,
      clientId: CLIENT,
      ownerSource: 'unknown' as const,
      state: 'pending' as const,
      attempts: 0,
      nextAttemptAtMs: NOW,
    };
    const absentAt = (revision: number) =>
      new Map([[RT, { firstJti: RT, revision, outcome: 'absent' as const }]]);
    const row = (obligation: FamilyObligation) => ({
      clientId: CLIENT,
      used: true,
      obligations: [obligation],
    });

    // Stored without the field: revision 0.
    expect(applyFamilySettlements(row(pending), absentAt(0), NOW)!.obligations[0]).toMatchObject({
      state: 'settled',
      outcome: 'absent',
    });
    expect(
      applyFamilySettlements(row({ ...pending, revision: 2 }), absentAt(2), NOW)!.obligations[0]
    ).toMatchObject({ state: 'settled', outcome: 'absent', revision: 2 });
    // An older revision is dropped for every outcome: pending, due now, attempts unchanged.
    for (const outcome of ['absent', 'revoked', 'replaced'] as const) {
      const dropped = applyFamilySettlements(
        row({ ...pending, revision: 2, nextAttemptAtMs: NOW + 60_000 }),
        new Map([[RT, { firstJti: RT, revision: 1, outcome }]]),
        NOW
      )!.obligations[0];
      expect(dropped).toEqual({ ...pending, revision: 2, nextAttemptAtMs: NOW });
    }
  });
});
